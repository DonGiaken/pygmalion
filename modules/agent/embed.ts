/**
 * Embedding 客户端 —— OpenAI 兼容的 /embeddings 接口 + 测试专用确定性向量。
 *
 * 设计依据（与用户讨论确定）：
 *   - 云端 embedding（OpenAI 兼容接口），向量存储本机
 *   - 测试模式（PYGMALION_TEST=1）→ 测试向量：二元组哈希向量。
 *     质量不如云端模型，但**零依赖、零外传、可复现**，仅供单元测试使用；
 *     生产缺配置时不会退化为该向量，而是让检索明确报错。
 *
 * ★ 向量统一 L2 归一化：归一化后余弦相似度 = 点积。
 *
 * ★ 换模型 = 换向量空间。每条记忆记录自己的 embedding_model，
 *   检索时只对同模型同维度的向量做点积；没有可比向量就不检索（见 src/memory.ts）。
 */

import { logWarn } from "../shared/log.ts";
import { isTestMode } from "../shared/paths.ts";

/** 测试向量模型的标识；云模型的标识用配置里的 EMBED_MODEL 原名 */
export const TEST_EMBEDDING_MODEL = "local-bigram-v1";
export const TEST_EMBEDDING_DIM = 384;

export interface Embedder {
  /** 该 embedder 产出的向量空间的唯一标识，会随每条记忆一起存盘 */
  readonly model: string;
  embed(texts: string[]): Promise<Float32Array[]>;
  /**
   * 图像批（base64 或 data URL）。云端多模态模型（如 Qwen3-VL-Embedding）
   * 把图映射进与文本**同一个语义空间**；测试 embedder 返回 null 占位
   * （记忆行向量置空，不参与语义检索）。
   */
  embedImages(images: string[]): Promise<(Float32Array | null)[]>;
}

// ---------------------------------------------------------------- 向量工具

/** L2 归一化（原地）。零向量保持为零向量。 */
export function normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sum);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / norm;
  }
  return vec;
}

/** 两个已归一化向量的点积；禁止把不同维度静默当成同一向量空间。 */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) throw new Error("Incompatible embedding dimensions");
  if (!a.every(Number.isFinite) || !b.every(Number.isFinite)) throw new Error("Non-finite embedding");
  const n = a.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

// ---------------------------------------------------------------- 测试专用向量

/**
 * 二元组哈希向量。
 *
 * 中文按字符二元组、ASCII 词整体保留（与 src/memory.ts 的 tokenize 同口径，
 * 但这里独立实现，避免模块环依赖）。每个 token 撒到 3 个维度上，
 * 符号由哈希位决定 —— 共享的 token 越多，余弦相似度越高。
 * 确定性：同一文本永远得到同一个向量。
 */
export function bigramVector(text: string, dim = TEST_EMBEDDING_DIM): Float32Array {
  const normalized = text
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();

  const tokens: string[] = [];
  for (const chunk of normalized.split(" ")) {
    if (!chunk) continue;
    if (/^[a-z0-9]+$/.test(chunk)) {
      tokens.push(chunk);
      continue;
    }
    if (chunk.length === 1) {
      tokens.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i++) {
      tokens.push(chunk.slice(i, i + 2));
    }
  }

  const vec = new Float32Array(dim);
  for (const token of tokens) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let k = 0; k < 3; k++) {
      const hk = Math.imul(h + k * 0x9e3779b9, 0x9e3779b1);
      const idx = ((hk % dim) + dim) % dim;
      vec[idx] = (vec[idx] ?? 0) + (((hk >>> 1) & 1) === 1 ? 1 : -1);
    }
  }

  return normalize(vec);
}

export function testEmbedder(): Embedder {
  return {
    model: TEST_EMBEDDING_MODEL,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((text) => bigramVector(text));
    },
    async embedImages(images: string[]): Promise<(Float32Array | null)[]> {
      // 测试专用（冒烟设 PYGMALION_TEST_IMAGE_EMBED=1）：给确定性伪向量，
      // 让"检测→裁剪→要素 embedding→图查要素"整条链路无 key 也能验证。
      // 测试向量看不懂图 → null（要素层不产生，图不参与语义检索）。
      const testVec = process.env["PYGMALION_TEST_IMAGE_EMBED"] === "1";
      return images.map((img) =>
        testVec ? bigramVector("img:" + img.slice(0, 128)) : null,
      );
    },
  };
}

// ---------------------------------------------------------------- 云端客户端

export interface EmbedConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function readEmbedConfig(): EmbedConfig | null {
  const baseUrl = process.env["EMBED_BASE_URL"];
  const apiKey = process.env["EMBED_API_KEY"];
  const model = process.env["EMBED_MODEL"];
  if (!baseUrl || !apiKey || !model) return null;
  return { baseUrl, apiKey, model };
}

/** 单次调用最多 embed 多少条（多数兼容服务的默认限制内） */
export const EMBED_BATCH_LIMIT = 64;

function cloudEmbedder(cfg: EmbedConfig): Embedder {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/embeddings`;
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${cfg.apiKey}`,
  };

  /** 发请求并把响应解析成已归一化的向量列表（条数必须与输入一致） */
  async function requestVectors(input: unknown, timeoutMs: number): Promise<Float32Array[]> {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: cfg.model, input }),
      // 检索路径等不起无限挂起：超时直接失败，由上层明确报错
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const body = await response.text().catch((error) => { logWarn("embed/errorBody", error); return ""; });
      throw new Error(
        `Embedding 请求失败 ${response.status} ${response.statusText}\n${body.slice(0, 500)}`,
      );
    }

    const data = (await response.json()) as {
      data?: Array<{ embedding?: number[] }>;
    };
    const list = data.data ?? [];
    const expected = Array.isArray(input) ? input.length : 1;
    if (list.length !== expected) {
      throw new Error(
        `Embedding 返回条数不符：期望 ${expected}，实际 ${list.length}`,
      );
    }

    return list.map((item) => {
      if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new Error(`Embedding 响应里没有向量：${JSON.stringify(data).slice(0, 300)}`);
      }
      return normalize(Float32Array.from(item.embedding));
    });
  }

  return {
    model: cfg.model,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return requestVectors(texts, 15_000);
    },
    async embedImages(images: string[]): Promise<(Float32Array | null)[]> {
      // 契约：硅基流动 VL Embedding 的 input 支持 {"image": base64或URL} 与文本混合。
      // 图片较大（base64 上传 + 视觉 token 化），超时放宽到 30s。
      // 失败时向上抛出；上层记录错误，不在这里吞，也不做文字兜底。
      const vecs = await requestVectors(
        images.map((img) => ({ image: img })),
        30_000,
      );
      return vecs;
    },
  };
}

// ---------------------------------------------------------------- 选择与告警

let warned = false;

function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(message);
}

/**
 * 生产环境没配 key 时的 embedder：**不生成任何向量**。
 *
 * ★ 测试向量与云端向量不同空间，不能以同一模型标识混写。
 *   生产缺配置 → 行保持 NULL（诚实的不存在），查询向量生成失败会直接报错；
 *   配好 key 后 reindex 自动补算。测试向量只留给测试模式（PYGMALION_TEST=1）。
 */
function unconfiguredEmbedder(): Embedder {
  return {
    model: "unconfigured",
    async embed(): Promise<Float32Array[]> {
      throw new Error("EMBED_API_KEY 未配置，不生成向量");
    },
    async embedImages(): Promise<(Float32Array | null)[]> {
      return [];
    },
  };
}

/**
 * 当前进程用的 embedder。
 *
 * 测试模式（PYGMALION_TEST=1）→ 测试向量（绝不打网络、绝不需要 key）；
 * 生产配齐 EMBED_* → 云端（图/文看 EMBED_MODEL 是否多模态）；
 * 生产缺配置 → unconfigured（不生成向量，一次性告警），不写脏向量。
 */
export function getEmbedder(): Embedder {
  const cfg = readEmbedConfig();
  if (isTestMode()) return testEmbedder();
  if (cfg) return cloudEmbedder(cfg);
  warnOnce(
    "[memory] 未配置 EMBED_BASE_URL / EMBED_API_KEY / EMBED_MODEL：不生成向量，" +
      "检索会明确报错。配置后旧记忆会自动补算。",
  );
  return unconfiguredEmbedder();
}

/** 测试 embedder 的 embed 是纯本地计算，可以同步完成 */
export function isTestEmbedder(embedder: Embedder): boolean {
  return embedder.model === TEST_EMBEDDING_MODEL;
}
