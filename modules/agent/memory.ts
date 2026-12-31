/**
 * Associative memory, first incremental implementation (docs/feature-associative-memory.md).
 * Evidence/episodes, mutable representations and transient activations are distinct.
 * SurrealDB is authoritative; repository commits publish isolated domain drafts only after acknowledgement.
 * Retrieval is read-only. Explicit successful-turn activation affects accessibility/stability,
 * never truth confidence. Legacy data remains unbound until an explicit migration is approved.
 * Only embeddings from the same model and dimensions are comparable; missing or failed
 * embeddings are errors, never a hidden lexical fallback.
 */

import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";

import {
  bigramVector,
  cosine,
  EMBED_BATCH_LIMIT,
  getEmbedder,
  isTestEmbedder,
  type Embedder,
} from "./embed.ts";
import { rngFromEnv } from "../shared/rng.ts";
import { assertNotRealData } from "../shared/paths.ts";
import type { Fact } from "./types.ts";
import { MemoryGraph, memoryIdentity } from "./memory/graph.ts";
import { createMemoryRepository } from "./memory/surreal.ts";
import { logError, logWarn } from "../shared/log.ts";
import { traceEnabled, traceEvent } from "../shared/llm.ts";
import { CANONICAL_SCOPE_ID, MemoryConflictError, sameMemoryValue, type MemoryRepository, type MemoryRecord, type MemorySnapshot, type MemoryChange } from "./memory/repository.ts";
import type { MemoryActivation, MemoryBinding, MemoryLink, MemoryRelation, MemoryTrace, MemoryWriteContext, RecallOptions } from "./memory/model.ts";
import type { MemorySearchHit, MemorySearchInput } from "./memory/repository.ts";
export type { MemoryWriteContext, RecallOptions } from "./memory/model.ts";

export interface ChatMessageRecallHit {
  id: string;
  chatMessageId: string;
  senderId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  score: number;
}

// ---------------------------------------------------------------- 文本工具

/**
 * 中文没有空格，用**字符二元组**做轻量分词。
 * 只用于生成记忆关键词（行为调制 / 面板展示），不参与任何相似度或检索判断。
 */
export function tokenize(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();

  const tokens: string[] = [];

  for (const chunk of normalized.split(" ")) {
    if (!chunk) continue;
    // ASCII 词整体保留
    if (/^[a-z0-9]+$/.test(chunk)) {
      tokens.push(chunk);
      continue;
    }
    // 中文按二元组切分；单字也保留，便于短词匹配
    if (chunk.length === 1) {
      tokens.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i++) {
      tokens.push(chunk.slice(i, i + 2));
    }
  }

  return tokens;
}

export function daysSince(iso: string, now: Date): number {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 0;
  return Math.max(0, (now.getTime() - then) / 86_400_000);
}

let warned = false;
function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(message);
}

// ---------------------------------------------------------------- 相似度阈值

/** Engineering defaults for associative candidates; not empirically calibrated truth boundaries. */
const SIM_ASSOC = 0.65; // Candidate association threshold, not a truth/contradiction boundary.
/** Minimum same-space cosine for a memory to be a semantic retrieval hit. */
const RETRIEVAL_MIN_SIM = 0.25;
/** HNSW KNN 候选数；最终还会按 scope/source/可及性重排。 */
const DATABASE_SEARCH_LIMIT = 300;
/** 图查要素的 KNN 候选上限：要素行远少于此，留足余量避免近似检索漏掉高分要素。 */
const ELEMENT_SEARCH_LIMIT = 200;
/** 每条记忆最多带几条联觉联想（避免资料块膨胀） */
const LINK_LIMIT = 3;

// ---------------------------------------------------------------- 印象动力学（可调整的工程初值）

/** Explicit direct activation boost, bounded and cooldown-gated. */
const RECALL_BOOST = 0.08;
/** 被联想"带出"的强化量 —— 间接想起，比直接回忆弱一半 */
const ASSOC_BOOST = 0.04;
/** 扩散一跳的权重衰减 */
const HOP_DECAY = 0.5;
/** 扩散阈值（同空间余弦） */
const SPREAD_THRESHOLD = 0.45;
/** 扩散总上限与每跳上限（联想是受限的，不能把全库串进 prompt） */
const SPREAD_MAX = 6;
const HOP1_MAX = 4;
const HOP2_MAX = 3;

/**
 * Initial stability / true half-life (days), an engineering heuristic rather than a neuroscience claim.
 * Importance ≥0.7 → 90 days; ≥0.4 → 30 days; otherwise 7 days.
 * R(t) = strength × 2^(-days/stability); meaningful spaced activations may extend stability.
 */
export function halfLifeDays(importance: number): number {
  if (importance >= 0.7) return 90;
  if (importance >= 0.4) return 30;
  return 7;
}

/**
 * Legacy text utility; ingestion no longer concatenates records by semantic similarity.
 * 互不包含 → "旧；新"追加；新文本更完整 → 用新的；旧更完整 → 不动。
 */
export function mergeText(oldText: string, nextText: string): string {
  if (!oldText.includes(nextText) && !nextText.includes(oldText)) {
    return `${oldText}；${nextText}`;
  }
  if (nextText.length > oldText.length) return nextText;
  return oldText;
}

/** 按权重无放回抽样（权重即"被联想到的概率"，印象分越高越容易被带出） */
function weightedSample<T extends { weight: number }>(
  pool: readonly T[],
  take: number,
  rng: () => number,
): T[] {
  const items = [...pool];
  const out: T[] = [];
  while (out.length < take && items.length > 0) {
    const total = items.reduce((sum, it) => sum + it.weight, 0);
    if (total <= 0) break;
    let roll = rng() * total;
    let index = 0;
    for (let i = 0; i < items.length; i++) {
      roll -= items[i]!.weight;
      if (roll <= 0) {
        index = i;
        break;
      }
    }
    const chosen = items.splice(index, 1)[0];
    if (chosen) out.push(chosen);
  }
  return out;
}

// ---------------------------------------------------------------- 存储行

interface Row extends Omit<MemoryTrace, "embedding"> {
  embedding: Float32Array | null;
}

export interface NewFactInput {
  text: string;
  confidence?: number;
  importance?: number;
  keywords?: string[];
  valence?: number | null;
  intensity?: number | null;
  /**
   * 来源（默认 "user"）。见 types.ts Fact.source。
   *
   * 外部见闻允许进 representations；当前实现将 browse 的 confidence/importance
   * 夹在低档。这是可调整的工程策略，不是已确认的产品定律。
   */
  source?: "user" | "inference" | "browse";
  /**
   * 原始发生时间（epoch 秒）。
   *
   * ★ 只有"历史重放重建"会传：把聊天记录里那条消息的时间作为记忆的
   *   发生时间，衰减与 recall 的时间加权才按**真实过去**计算，
   *   而不是按"重建当天"算 —— 否则旧记忆会被当成昨天刚发生的。
   *   日常抽取不传，默认取写入时刻。
   */
  createdAt?: number;
  updatedAt?: number;
  /**
   * 现实有效期（epoch 秒）。validFrom/validTo 是"这件事什么时候成立"，
   * 不是"她什么时候知道的"（后者是 createdAt）。
   * null/缺省 = 未知。validTo 一旦过去，这条记忆就不再代表现状。
   */
  validFrom?: number | null;
  validTo?: number | null;
}

/**
 * 浏览见闻的置信度 / 重要性硬区间。
 *
 * ★ 无论 LLM 输出什么，落库时都被夹在这里（写入与合并都夹）：
 *   "相对清楚的可以不高，但要有" —— 有，但永远是低权重。
 */
export const BROWSE_CONF_RANGE: readonly [number, number] = [0.3, 0.6];
export const BROWSE_IMP_RANGE: readonly [number, number] = [0.2, 0.5];

/** 图查要素的一次命中（docs/feature-image-memory.md §11.3） */
export interface ElementMatch {
  elementId: string;
  imageId: string;
  caption: string;
  label: string;
  sim: number;
}

function toIso(epoch: number): string {
  return new Date(epoch * 1000).toISOString();
}

// ---------------------------------------------------------------- MemoryStore

/**
 * 远程回填的节流参数。
 * ★ 服务器两次教训（都写死在这里，改参数前先读）：
 *   ① 64 条/批 + 失败即重试的紧循环 → 数据库被压到 WS 握手失败（2026-12-22 事故）；
 *   ② 每批 32 条 + 批间 3s + 每次写入都触发 → 回填变成常驻循环，把自托管嵌入
 *      服务打满，宿主机卡死、SSH 失联（2026-12-29 事故）。
 *   定稿节奏：批 8 + 批间冷却 5 分钟 + 交互期间暂停 + 交互后延迟 1 分钟，
 *   一轮最多补一批、永不连轴转——回填永远"慢但无害"。
 *   （批 8 是聊天 flush 等待在途批的最坏时间减半：单次嵌入调用 ≤15s 超时。）
 */
const BACKFILL_BATCH_LIMIT = 8;
/** 批间冷却：一轮最多补一批，即使完全空闲也至少隔这么久。 */
const BACKFILL_COOLDOWN_MS = 5 * 60_000;
/** 交互结束后的空闲等待：聊天余波过去才允许下一批（避免在途批和下一轮消息抢嵌入服务）。 */
const BACKFILL_IDLE_REQUIRED_MS = 60_000;
/** 空闲等待轮询间隔。 */
const BACKFILL_POLL_MS = 10_000;
/** 空闲等待轮询上限：连续聊天时轮询绝不永久挂着，到点放弃本轮（下次写入/load 再触发）。 */
const BACKFILL_IDLE_WAIT_MAX_MS = 30 * 60_000;

/**
 * 交互优先信号（接口）：聊天层在处理用户消息时调用 enterInteractiveTurn /
 * leaveInteractiveTurn，计数 > 0 表示交互进行中。后台补算（回填）在此期间
 * 暂停让路——嵌入 API 与数据库都让给前台聊天（多个聊天并发用计数器）。
 */
/** 回填全局收敛：busy 的 storeId（同一 store 全局只允许一路回填循环）。 */
const backfillBusyStores = new Set<string>();
let interactiveTurns = 0;
let lastInteractiveAt = 0;
/** 聊天层在开始处理一条用户消息时调用。 */
export function enterInteractiveTurn(): void { interactiveTurns++; lastInteractiveAt = Date.now(); }
/** 聊天层在处理完一条用户消息后调用。 */
export function leaveInteractiveTurn(): void { interactiveTurns--; }

export class MemoryStore {
  dir: string;

  private graph = new MemoryGraph();
  private readonly repository: MemoryRepository;
  private revision = 0;
  private loaded = false;
  private writeBlocked = false;
  private mutationChain: Promise<void> = Promise.resolve();
  private embeddingError: unknown = null;
  private draftEmbeddings: string[] = [];
  private rows: Row[] = [];
  /** 当前快照的行索引；数据库只返回 id，不再全表扫描。 */
  private rowById = new Map<string, Row>();
  /** prepareRetrieval 的结果：query+scope/source -> 带余弦距离的候选 id。 */
  private querySearchCache = new Map<string, Array<{ id: string; relevance: number }>>();
  /** Local mutation between prepare and retrieve must not invalidate the in-flight cache. */
  private searchCacheDirty = false;
  /** Same options mapping; used by spread so it does not fall back to scanning every row. */
  private searchPools = new Map<string, Set<string>>();
  private embedder: Embedder;
  private embedChain: Promise<void> = Promise.resolve();
  private lastQueryText = "";
  private lastQueryVec: Float32Array | null = null;
  /** 同轮多个查询（当前消息 + 当前话题）各自的向量；有界缓存。 */
  private queryVectors = new Map<string, Float32Array>();
  /** 联觉链接（fact ↔ image），内存镜像，写时同步 */
  private linkRows: MemoryLink[] = [];
  /** 联想扩散的采样随机源（测试注入确定性种子） */
  private assocRng: () => number;

  constructor(dir: string, embedder?: Embedder, rng?: () => number, repository?: MemoryRepository) {
    assertNotRealData(dir);
    this.dir = dir;
    // 可注入（测试用假云端 embedder，验证异步补算链路）
    this.embedder = embedder ?? getEmbedder();
    this.assocRng = rng ?? rngFromEnv();
    this.repository = repository ?? createMemoryRepository(dir);
  }

  /** 是否已完成 load()（会话视图路径用：没加载就绝不为展示触发重载）。 */
  /** 远程模式（SurrealDB 仓库带图 SQL 操作）——不再全量下载图谱，图操作下推数据库。 */
  get isRemote(): boolean {
    return typeof (this.repository as unknown as { fetchTracesByIds?: unknown }).fetchTracesByIds === "function";
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** Pure reads use the last acknowledged snapshot; only async boundaries talk to storage. */
  private assertLoaded(): void {
    if (!this.loaded) throw new Error("MemoryStore.load() must be awaited before use");
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.mutationChain.then(fn);
    this.mutationChain = task.then(() => {}, () => {});
    return task;
  }

  private install(snapshot: MemorySnapshot): void {
    const rows: Row[] = [];
    const links: MemoryLink[] = [];
    for (const record of snapshot.records) {
      if (record.table === "memory_trace") {
        const data = structuredClone(record.data) as unknown as MemoryTrace;
        if (data.id !== record.id || typeof data.text !== "string" ||
            !Number.isFinite(data.createdAt) || !Number.isFinite(data.updatedAt) ||
            (data.embedding !== null && (!Array.isArray(data.embedding) || !data.embedding.length || !data.embedding.every(Number.isFinite)))) {
          throw new Error(`Invalid memory trace record: ${record.id}`);
        }
        rows.push({ ...data, embedding: data.embedding === null ? null : new Float32Array(data.embedding),
          stability: data.stability ?? halfLifeDays(data.importance) });
      } else if (record.table === "memory_link") {
        links.push(structuredClone(record.data) as unknown as MemoryLink);
      }
    }
    const graph = new MemoryGraph(snapshot.records);
    this.rows = rows;
    this.rowById = new Map(rows.map((row) => [row.id, row]));
    this.querySearchCache.clear();
    this.searchCacheDirty = false;
    this.searchPools.clear();
    this.linkRows = links;
    this.graph = graph;
    this.revision = snapshot.revision;
    this.loaded = true;
  }

  private async reload(): Promise<void> {
    if (this.isRemote) {
      // ★ 远程模式：reload 也只读 revision（对账跨会话变更），绝不下载全量图谱。
      const revision = await this.repository.getRevision?.() ?? 0;
      this.install({ revision, records: [] });
      this.writeBlocked = false;
      this.refreshRemoteFactCount();
      return;
    }
    const snapshot = await this.repository.load();
    // Legacy files are neither consulted nor migrated here. An empty authoritative
    // store can be rebuilt from chat evidence without reading/deleting old memory.
    this.install(snapshot);
    this.writeBlocked = false;
  }

  async load(): Promise<void> {
    await this.serial(async () => {
      if (this.isRemote) {
        // ★ 远程模式不再全量下载图谱：只确认 revision 与可用性。
        //   召回/关联/排序全部走数据库端 SQL（recall* 方法），本地图保持为空，
        //   仅写路径按需注入个别 binding（seedBinding）。
        const revision = await this.repository.getRevision?.() ?? 0;
        this.install({ revision, records: [] });
        this.writeBlocked = false;
        mkdirSync(this.dir, { recursive: true });
        this.refreshRemoteFactCount();
        await this.refreshRemoteImages();
        this.trackRemoteEmbedBackfill();
        return;
      }
      await this.reload();
      mkdirSync(this.dir, { recursive: true });
    });
    if (!this.isRemote) this.reindexMissing();
  }

  /**
   * 远程补算缺失向量（分页批次，后台链式；一次只补一批，不整库重嵌入）。
   * ★ 远程模式内存里没有 rows：不能走 embedIds（它从 this.rows 过滤）。
   *   正确路径：unembeddedBatch 拿 (id,text) → 云嵌入 text → writeEmbeddings 写回向量；
   *   写完一批自续下一批，直到 unembeddedBatch 返回空。
   */
  private remoteEmbedBusy = false;
  /** 排期去重：已有一个冷却定时器在跑时不再叠加（每轮写入会不断触发 scheduleNextBackfill）。 */
  private backfillScheduled = false;
  private trackRemoteEmbedBackfill(): void {
    if (this.remoteEmbedBusy) return;
    // ★ 全局收敛：多会话各持一个 MemoryStore 但指向同一 storeId——此前各自有
    //   busy 标志和循环，同一批 unembeddedBatch 行被并行重复嵌入（trace 实测
    //   两个 batch 一秒内连发）。模块级标志保证同一 store 全局只有一路回填。
    const storeKey = String(this.repository.storeId);
    if (backfillBusyStores.has(storeKey)) return;
    backfillBusyStores.add(storeKey);
    this.remoteEmbedBusy = true;
    this.embedChain = this.embedChain.then(async () => {
      try {
        const repo = this.repository as unknown as {
          unembeddedBatch(limit: number): Promise<Array<{ id: string; text: string }>>;
          writeEmbeddings?(entries: Array<{ id: string; vector: number[]; model: string }>): Promise<void>;
        };
        const batch = await repo.unembeddedBatch(BACKFILL_BATCH_LIMIT);
        if (batch.length > 0) {
          const vectors = await this.embedder.embed(batch.map((row) => row.text));
          if (vectors.length !== batch.length) {
            throw new Error(`Embedding returned ${vectors.length} vectors for ${batch.length} memories`);
          }
          if (repo.writeEmbeddings) {
            await repo.writeEmbeddings(batch.map((row, i) => ({
              id: row.id, vector: Array.from(vectors[i]!), model: this.embedder.model,
            })));
          }
          traceEvent("embed-backfill", { batch: batch.length });
        }
        this.remoteEmbedBusy = false;
        backfillBusyStores.delete(storeKey);
        // ★ 链里只补一批就结束；批间冷却与交互让路在链外排期——
        //   flushEmbeddings() 会 await embedChain，冷却睡眠若留在链内，
        //   聊天中的 flush 会被堵住几分钟（服务器 12-29 实测整轮回复卡死）。
        if (batch.length > 0) this.scheduleNextBackfill();
      } catch (error) {
        // ★ 失败即停：不再热循环重试。嵌入 API 超时/数据库繁忙时持续重试
        //   = 持续制造负载（这次服务器日志里的死循环：embedChain 超时 →
        //   DB 被压 → WS 断开 → 匿名风暴）。下一次写入/ready()/load() 自然再触发。
        if (!this.embeddingError) {
          this.embeddingError = error;
          logError("memory/embedChain", error);
        }
        this.remoteEmbedBusy = false;
        backfillBusyStores.delete(storeKey);
      }
    });
  }

  /**
   * 下一批回填的排期（链外）：批间冷却 + 交互空闲等待（有上限）。
   * 回填是低优先级后台任务，一轮最多补一批、永不连轴转
   * （宿主机被自托管嵌入服务打满的事故教训）；busy 守卫防重复排期。
   * ★ 空闲等待轮询有上限：连续聊天时绝不永久挂着，到点放弃本轮，
   *   等下次写入/load 自然再触发。
   */
  private scheduleNextBackfill(): void {
    if (this.backfillScheduled) return;
    this.backfillScheduled = true;
    setTimeout(async () => {
      let waited = 0;
      while ((interactiveTurns > 0 || Date.now() - lastInteractiveAt < BACKFILL_IDLE_REQUIRED_MS)
        && waited < BACKFILL_IDLE_WAIT_MAX_MS) {
        await new Promise((resolve) => setTimeout(resolve, BACKFILL_POLL_MS));
        waited += BACKFILL_POLL_MS;
      }
      this.backfillScheduled = false;
      if (interactiveTurns > 0 || Date.now() - lastInteractiveAt < BACKFILL_IDLE_REQUIRED_MS) return;
      this.trackRemoteEmbedBackfill();
    }, BACKFILL_COOLDOWN_MS).unref?.();
  }

  /** 远程图片行快照（本地镜像恒空；image/detail/element 按 id 与 groupId 直读）。 */
  private remoteImageRows = new Map<string, { id: string; data: Record<string, unknown> }>();
  /** 工作记忆文档缓存：load 后按需读库并缓存，避免 loadGlobal 每轮一条网络查询。 */
  private remoteWorkingDocs = new Map<string, unknown>();
  /** 拉取图片行快照（失败记日志，图片功能降级为占位 caption，不阻断）。 */
  private async refreshRemoteImages(): Promise<void> {
    const repo = this.repository as unknown as {
      imageRecords?(): Promise<Array<{ sourceId: string; data: Record<string, unknown> }>>;
    };
    if (!repo.imageRecords) return;
    try {
      const rows = await repo.imageRecords();
      const map = new Map<string, { id: string; data: Record<string, unknown> }>();
      for (const row of rows) map.set(row.sourceId, { id: row.sourceId, data: row.data });
      this.remoteImageRows = map;
    } catch (error) {
      logWarn("memory/remote-images", error);
    }
  }

  private cachedFactCount = -1;
  private refreshRemoteFactCount(): void {
    if (!this.isRemote) return;
    const repo = this.repository as unknown as { factCount(): Promise<number> };
    void repo.factCount().then((count) => { this.cachedFactCount = count; })
      .catch((error: unknown) => { logWarn("memory/fact-count", error); });
  }

  /** Explicit cross-session/reconciliation boundary; never schedules embeddings or recall writes. */
  async refresh(): Promise<void> {
    await this.serial(async () => {
      // Many callers (front-end state polling, arrival of every message) call refresh as a
      // sync point. When the repository can cheaply confirm the revision, avoid downloading
      // the entire owner snapshot (including every vector) just to discover nothing changed.
      if (!this.writeBlocked && this.repository.getRevision) {
        try {
          const remote = await this.repository.getRevision();
          if (remote === this.revision) return;
        } catch (error) {
          // 轻量探测失败（数据库抖动）：记日志后**跳过本次重载**直接返回。
          // 不能回退到完整 reload —— 全量快照下载是重活，数据库抖动时每条
          // 消息都触发一次会把快速连发的对话队列拖死。writeBlocked 状态下的
          // 对账恢复走下面既有的 reload 路径，不受影响。
          logWarn("memory/refresh-revision", error);
          return;
        }
      }
      await this.reload();
    });
  }

  private traceRecord(row: Row): MemoryRecord {
    return { table: "memory_trace", id: row.id,
      data: { ...row, keywords: [...row.keywords], embedding: row.embedding ? Array.from(row.embedding) : null } };
  }

  /** One logical mutation, one CAS transaction. Nothing on the live object is changed before ACK. */
  private mutate<T>(fn: (draft: MemoryStore) => T): Promise<T> {
    return this.serial(async () => {
      this.assertLoaded();
      if (this.writeBlocked) throw new Error("Memory commit is unconfirmed; refresh/reconcile before further writes.");
      const draft = Object.assign(Object.create(MemoryStore.prototype) as MemoryStore, this);
      draft.rows = structuredClone(this.rows);
      draft.linkRows = structuredClone(this.linkRows);
      draft.graph = this.graph.clone();
      draft.draftEmbeddings = [];
      const result = fn(draft); // synchronous domain work cannot leak while awaiting storage
      // Diff by field rather than JSON.stringify of every record: the old path copied every
      // Float32Array into a JS number array and serialized all records twice on every write.
      const originalRows = new Map(this.rows.map((row) => [row.id, row]));
      const currentRows = new Set(draft.rows.map((row) => row.id));
      const changes: MemoryChange[] = [];
      for (const row of draft.rows) {
        if (!sameMemoryValue(originalRows.get(row.id), row)) {
          changes.push(this.traceRecord(row));
        }
      }
      for (const row of this.rows) if (!currentRows.has(row.id)) {
        changes.push({ table: "memory_trace", id: row.id, data: null });
      }
      const originalLinks = new Map(this.linkRows.map((link) => [memoryIdentity([link.aId, link.bId]), link]));
      const currentLinks = new Map(draft.linkRows.map((link) => [memoryIdentity([link.aId, link.bId]), link]));
      for (const [id, link] of currentLinks) {
        const before = originalLinks.get(id);
        if (!before || !sameMemoryValue(before, link)) changes.push({ table: "memory_link", id, data: { ...link } });
      }
      for (const id of originalLinks.keys()) if (!currentLinks.has(id)) {
        changes.push({ table: "memory_link", id, data: null });
      }
      changes.push(...draft.graph.changesFrom(this.graph));
      if (!changes.length) return result;
      let revision: number;
      try {
        revision = await this.repository.commit({ expectedRevision: this.revision, operationId: randomUUID(), changes });
      } catch (error) {
        if (error instanceof MemoryConflictError) {
          // ★ 远程乐观锁冲突：重载最新快照后自动重试一次（与内存仓库
          //   "reload before retrying" 同款语义；数据语句按 (storeId, sourceId)
          //   幂等，重放安全）。并发写者（多联系人会话/后台任务）由此自愈，
          //   不再依赖上层重试风暴；重试仍冲突则保持原行为向上抛。
          //   非远程（测试替身）沿用旧路径：由上层重新执行整个 mutation。
          if (!this.isRemote) {
            try { await this.reload(); } catch (reloadError) { logError("memory/conflict-reload", reloadError); this.writeBlocked = true; }
            throw error;
          }
          try {
            await this.reload();
            revision = await this.repository.commit({ expectedRevision: this.revision, operationId: randomUUID(), changes });
          } catch (retryError) {
            if (retryError instanceof MemoryConflictError) {
              logWarn("memory/conflict-retry", retryError);
            } else {
              // Transport rejection may mean a committed transaction with a lost ACK.
              // No blind retry: writes stay blocked until the caller refreshes/reconciles.
              this.writeBlocked = true;
            }
            throw error;
          }
        } else {
          // Transport rejection may mean a committed transaction with a lost ACK. No blind retry:
          // writes stay blocked until the caller explicitly refreshes/reconciles.
          this.writeBlocked = true;
          throw error;
        }
      }
      this.rows = draft.rows;
      this.rowById = new Map(draft.rows.map((row) => [row.id, row]));
      // Do not clear here: another task may be between prepareRetrieval() and
      // retrieve(). Mark dirty and clear/refresh at the next preparation.
      this.searchCacheDirty = true;
      this.linkRows = draft.linkRows;
      this.graph = draft.graph;
      this.revision = revision;
      this.queueEmbed(draft.draftEmbeddings);
      return result;
    });
  }

  // ------------------------------------------------------------ 事实写入

  private insertRow(
    input: {
      id?: string;
      kind?: string;
      text: string;
      strength?: number;
      importance?: number;
      confidence?: number;
      valence?: number | null;
      intensity?: number | null;
      keywords?: string[];
      source?: string;
      revision?: number;
      supersededBy?: string | null;
      meta?: string | null;
      groupId?: string | null;
      validFrom?: number | null;
      validTo?: number | null;
      createdAt: number;
      updatedAt: number;
    },
  ): Row {
    const now = Date.now() / 1000;
    const id = input.id ?? randomUUID();
    const text = input.text.trim();
    const bounded = (value: number | undefined, fallback: number, min = 0, max = 1) =>
      Math.max(min, Math.min(max, value !== undefined && Number.isFinite(value) ? value : fallback));
    const importance = bounded(input.importance, 0.5);
    const row: Row = {
      id,
      kind: input.kind ?? "fact",
      text,
      embedding: null,
      embeddingModel: null,
      strength: bounded(input.strength, 1),
      importance,
      confidence: bounded(input.confidence, 0.7),
      valence: input.valence == null ? null : bounded(input.valence, 0, -1, 1),
      intensity: input.intensity == null ? null : bounded(input.intensity, 0),
      keywords: input.keywords?.length ? input.keywords : tokenize(text).slice(0, 6),
      source: input.source ?? "user",
      revision: input.revision ?? 1,
      supersededBy: input.supersededBy ?? null,
      validFrom: input.validFrom !== undefined && Number.isFinite(input.validFrom) ? input.validFrom : null,
      validTo: input.validTo !== undefined && Number.isFinite(input.validTo) ? input.validTo : null,
      meta: input.meta ?? null,
      groupId: input.groupId ?? null,
      archivedAt: null,
      createdAt: input.createdAt !== undefined && Number.isFinite(input.createdAt) ? input.createdAt : now,
      updatedAt: input.updatedAt !== undefined && Number.isFinite(input.updatedAt) ? input.updatedAt : now,
      lastAccessedAt: null,
      accessCount: 0,
      strengthAt: null,
      stability: halfLifeDays(importance),
    };
    this.rows.push(row);
    return row;
  }

  /** 测试 embedder 可以同步给向量；云端只能异步，先返回 null */
  private syncEmbed(text: string): Float32Array | null {
    if (isTestEmbedder(this.embedder)) return bigramVector(text);
    return null;
  }

  private setVector(row: Row, vec: Float32Array): void {
    if (vec.length === 0 || !vec.every(Number.isFinite)) throw new Error("Invalid memory vector");
    row.embedding = new Float32Array(vec);
    row.embeddingModel = this.embedder.model;
  }

  /** Exact deduplication only: similarity is a retrieval signal, not identity or truth. */
  async addFacts(inputs: readonly NewFactInput[], context?: MemoryWriteContext): Promise<{ added: number; merged: number }> {
    const args = structuredClone({ inputs, context });
    // 远程模式：本地图谱为空，去重匹配与既有 binding 从库里批量取。
    // ★ 集合查询替代逐条 findFactByText/getBinding 的 2N+1 循环：按 source 分组，
    //   每个 source 一次 text IN $texts 回查 + 命中 id 一次批量取 binding，共 2~4 次查询。
    let remoteMatches: Map<string, { id: string; binding: MemoryBinding | null }> | undefined;
    if (this.isRemote) {
      const repo = this.repository as unknown as {
        matchFactsByTexts(texts: readonly string[], source: string): Promise<Array<{ id: string; text: string; source: string }>>;
        getBindings(ids: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
      };
      remoteMatches = new Map();
      const textsBySource = new Map<string, Set<string>>();
      for (const input of args.inputs) {
        const text = input.text.trim();
        if (!text) continue;
        const source = input.source ?? "user";
        const texts = textsBySource.get(source) ?? new Set<string>();
        texts.add(text);
        textsBySource.set(source, texts);
      }
      const matchedIds: string[] = [];
      for (const [source, texts] of textsBySource) {
        const rows = await repo.matchFactsByTexts([...texts], source);
        for (const row of rows) {
          const key = `${row.text}\u0000${row.source}`;
          if (!remoteMatches.has(key)) {
            remoteMatches.set(key, { id: row.id, binding: null });
            matchedIds.push(row.id);
          }
        }
      }
      if (matchedIds.length > 0) {
        const bindings = await repo.getBindings(matchedIds);
        for (const [key, match] of remoteMatches) {
          const binding = bindings.get(match.id);
          if (binding) remoteMatches.set(key, { id: match.id, binding: binding as unknown as MemoryBinding });
        }
        // ★ 跨 scope 去重误匹配过滤：text 相同但属于别的 scope/observer 的 fact
        //   不得当作本 context 的既有事实（否则 graph.bind 抛
        //   "Cannot merge memories across scopes or observers"，整次写入失败）。
        if (args.context) {
          for (const [key, match] of [...remoteMatches]) {
            if (match.binding && (
              match.binding.scopeId !== args.context.evidence.scopeId ||
              match.binding.observerId !== args.context.evidence.observerId
            )) {
              remoteMatches.delete(key);
            }
          }
        }
      }
    }
    return this.mutate((draft) => draft.addFactsDraft(args.inputs, args.context, remoteMatches));
  }

  /**
   * 结束已经不再成立的事实：只把 validTo 设到"不再成立"的时间。
   *
   * ★ 不删、不改文本、不改强度。旧事实仍然可以被回忆（"我以前是做什么的"），
   *   只是不再代表现在。必须带 context，且只允许改同一 scope/observer 下的
   *   未归档、未被取代的事实，避免模型凭一段话关掉别的联系人的记忆。
   */
  async closeFacts(
    inputs: readonly { id: string; validTo: number }[],
    context?: MemoryWriteContext,
  ): Promise<number> {
    const args = structuredClone({ inputs, context });
    if (this.isRemote && args.context) {
      // 远程：本地镜像恒空，此前恒返回 0（"不再成立"无效化完全失效）。
      // ★ 字段级 validTo UPDATE（不整条回写向量）+ serial 串行化 + 冲突重试一次。
      if (args.inputs.length === 0) return 0;
      const ctx = args.context;
      return this.serial(async () => {
        const repo = this.repository as unknown as {
          fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
          getBindings?(ids: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
          updateTraceFields?(entries: Array<{ id: string; fields: Record<string, unknown> }>, expectedRevision: number): Promise<number>;
        };
        const ids = [...new Set(args.inputs.map((i) => i.id))];
        const records = await repo.fetchTracesByIds(ids, {
          scopeId: ctx.evidence.scopeId, includeLegacy: true,
        });
        const byId = new Map(records.map((r) => [r.id, r]));
        const bindings = await repo.getBindings?.(ids) ?? new Map();
        const entries: Array<{ id: string; fields: Record<string, unknown> }> = [];
        let closed = 0;
        for (const input of args.inputs) {
          if (!Number.isFinite(input.validTo)) continue;
          const record = byId.get(input.id);
          if (!record) continue;
          const data = record.data as Record<string, unknown>;
          if (data["kind"] !== "fact" || data["archivedAt"] != null || data["supersededBy"] != null) continue;
          const binding = bindings.get(input.id);
          if (!binding ||
              binding["scopeId"] !== ctx.evidence.scopeId ||
              binding["observerId"] !== ctx.evidence.observerId) continue;
          const subjects = new Set(ctx.subjectIds ?? []);
          const bound = Array.isArray(binding["subjectIds"]) ? binding["subjectIds"] as string[] : [];
          if (bound.length > 0 && !bound.some((id) => subjects.has(id))) continue;
          const at = input.validTo;
          const validFrom = data["validFrom"] == null ? null : Number(data["validFrom"]);
          if (validFrom != null && at <= validFrom) continue;
          const currentValidTo = data["validTo"] == null ? null : Number(data["validTo"]);
          const next = currentValidTo == null ? at : Math.min(currentValidTo, at);
          if (next === currentValidTo) continue;
          entries.push({ id: input.id, fields: { validTo: next } });
          closed++;
        }
        if (entries.length === 0) return 0;
        const write = async (): Promise<void> => {
          const revision = await this.repository.getRevision?.() ?? this.revision;
          if (repo.updateTraceFields) {
            const next = await repo.updateTraceFields(entries, revision);
            this.revision = next;
            return;
          }
          const changes: MemoryChange[] = entries.map((e) => ({
            table: "memory_trace" as const, id: e.id, data: { ...(byId.get(e.id)?.data ?? {}), ...e.fields },
          }));
          const next = await this.repository.commit({ expectedRevision: revision, operationId: randomUUID(), changes });
          this.revision = next;
        };
        try {
          await write();
        } catch (error) {
          if (error instanceof MemoryConflictError) {
            try { await this.reload(); } catch (reloadError) { logError("memory/close-facts-reload", reloadError); throw error; }
            try {
              await write();
            } catch (retryError) {
              logWarn("memory/close-facts-retry", retryError);
              throw error;
            }
          } else {
            throw error;
          }
        }
        return closed;
      });
    }
    return this.mutate((draft) => {
      if (!args.context) return 0;
      let closed = 0;
      for (const input of args.inputs) {
        if (!Number.isFinite(input.validTo)) continue;
        const row = draft.rows.find((r) =>
          r.id === input.id && r.kind === "fact" && !r.archivedAt && !r.supersededBy);
        if (!row) continue;
        const binding = draft.graph.binding(row.id);
        if (!binding ||
            binding.scopeId !== args.context.evidence.scopeId ||
            binding.observerId !== args.context.evidence.observerId) continue;
        // 只允许结束这句话主语自己的事实（不能借"他"改口关掉小林的事）
        const subjects = new Set(args.context.subjectIds ?? []);
        if (binding.subjectIds.length > 0 && !binding.subjectIds.some((id) => subjects.has(id))) continue;
        const at = input.validTo;
        // 倒挂或零长度区间不接受（validFrom 之后必须还有一段成立时间）
        if (row.validFrom != null && at <= row.validFrom) continue;
        const next = row.validTo == null ? at : Math.min(row.validTo, at);
        if (next === row.validTo) continue;
        row.validTo = next;
        closed++;
      }
      return closed;
    });
  }

  private addFactsDraft(inputs: readonly NewFactInput[], context?: MemoryWriteContext,
    remoteMatches?: Map<string, { id: string; binding: MemoryBinding | null }>): { added: number; merged: number } {
    if (context) this.graph.register(context);
    let added = 0;
    let merged = 0;
    const now = context?.evidence.occurredAt ?? Date.now() / 1000;
    for (const input of inputs) {
      const text = input.text.trim();
      if (!text) continue;
      const source = input.source ?? "user";
      const remoteMatch = remoteMatches?.get(`${text}\u0000${source}`);
      const match = remoteMatch
        ? remoteMatch
        : this.rows.find((r) => r.kind === "fact" &&
          r.text === text && r.source === source && this.sameIdentity(r.id, context) &&
          ((!r.supersededBy && !r.archivedAt) ||
            (context && this.graph.binding(r.id)?.evidenceIds.includes(context.evidence.id))));
      if (match) {
        if (context) {
          if (remoteMatch?.binding && !this.graph.binding(remoteMatch.id)) {
            this.graph.seedBinding(remoteMatch.id, remoteMatch.binding);
          }
          this.graph.bind(remoteMatch ? remoteMatch.id : (match as { id: string }).id, context);
        }
        // Replays and paraphrases are not independent evidence. No confidence/time/strength inflation.

        merged++;
        continue;
      }
      const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
      const row = this.insertRow({
        text, source,
        confidence: source === "browse"
          ? clamp(input.confidence ?? 0.5, ...BROWSE_CONF_RANGE) : clamp(input.confidence ?? 0.7),
        importance: source === "browse"
          ? clamp(input.importance ?? 0.3, ...BROWSE_IMP_RANGE) : clamp(input.importance ?? 0.5),
        keywords: input.keywords, valence: input.valence, intensity: input.intensity,
        validFrom: input.validFrom, validTo: input.validTo,
        createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now,
      });
      if (context) this.graph.bind(row.id, context);
      const vector = this.syncEmbed(text);
      if (vector) this.setVector(row, vector);
      else this.draftEmbeddings.push(row.id);

      this.linkFactToImagesDraft(row.id);
      added++;
    }
    return { added, merged };
  }

  /** Raw utterances have event identity, never semantic/text identity. Commit before any model call. */
  async addConversationMessage(input: { text: string; rawText: string; role: "user" | "assistant" },
    context: MemoryWriteContext): Promise<{ id: string; created: boolean; fact: Fact }> {
    const args = structuredClone({ input, context });
    return this.mutate((draft) => {
      const { input, context } = args;
      draft.graph.register(context);
      const id = memoryIdentity(["conversation-message", context.evidence.id]);
      const old = draft.rows.find((row) => row.id === id);
      if (old) {
        if (old.text !== input.text.trim() || JSON.parse(old.meta ?? "{}").rawText !== input.rawText ||
            !draft.sameIdentity(id, context)) {
          throw new Error("Chat message evidence is immutable; use a new message ID");
        }
        return { id, created: false, fact: draft.rowToFact(old) };
      }
      const row = draft.insertRow({
        id, text: input.text, source: input.role === "user" ? "user" : "inference",
        // Confidence concerns the occurrence of an utterance, not the truth of its content.
        confidence: 1, strength: 0.3, importance: 0.3,
        keywords: tokenize(input.rawText).slice(0, 6),
        createdAt: context.evidence.occurredAt, updatedAt: context.evidence.occurredAt,
        meta: JSON.stringify({ chatMessageId: context.evidence.sourceRef, rawText: input.rawText,
          role: input.role, initialStrengthRating: "pending" }),
      });
      draft.graph.bind(id, context);
      const vector = draft.syncEmbed(row.text);
      if (vector) draft.setVector(row, vector);
      else draft.draftEmbeddings.push(id);
      draft.linkFactToImagesDraft(id);
      return { id, created: true, fact: draft.rowToFact(row) };
    });
  }

  /** Optional one-time annotation: never refresh occurrence/decay clocks or rerate a replay. */
  async rateConversationMessage(id: string, strength: number, failed = false): Promise<Fact> {
    return this.mutate((draft) => {
      const row = draft.rows.find((candidate) => candidate.id === id);
      if (!row?.meta) throw new Error("Missing conversation message");
      const meta = JSON.parse(row.meta) as Record<string, unknown>;
      if (meta["initialStrengthRating"] === "pending") {
        const initial = Math.max(0.05, Math.min(1, Number.isFinite(strength) ? strength : 0.3));
        // If an explicit activation already occurred, do not overwrite its newer dynamics.
        if (row.accessCount === 0 && row.strengthAt === null) {
          row.strength = initial;
          row.importance = initial; // compatibility: chooses half-life; not another decay multiplier
          row.stability = halfLifeDays(initial);
        }
        row.meta = JSON.stringify({ ...meta, initialStrength: initial,
          initialStrengthRating: failed ? "failed" : "rated" });
      }
      return draft.rowToFact(row);
    });
  }

  private sameIdentity(id: string, context?: MemoryWriteContext): boolean {
    const b = this.graph.binding(id);
    if (!context) return !b;
    return !!b && b.scopeId === context.evidence.scopeId && b.observerId === context.evidence.observerId &&
      b.epistemic === (context.epistemic ?? (context.evidence.source === "user" ? "reported" : "inferred")) &&
      b.representation === (context.representation ?? "semantic") &&
      JSON.stringify(b.subjectIds) === JSON.stringify([...new Set(context.subjectIds ?? [])].sort());
  }

  /** Explicit, evidence-backed reinterpretation. Keeps the old version and source references. */
  async reviseFact(id: string, input: NewFactInput, context: MemoryWriteContext): Promise<Fact> {
    const args = structuredClone({ input, context });
    return this.mutate((draft) => draft.reviseFactDraft(id, args.input, args.context));
  }

  private reviseFactDraft(id: string, input: NewFactInput, context: MemoryWriteContext): Fact {
    const old = this.rows.find((r) => r.id === id && r.kind === "fact" && !r.supersededBy);
    if (!old || !this.sameIdentity(id, context)) throw new Error("Revision identity/scope mismatch");
    if (!input.text.trim() || input.text.trim() === old.text) throw new Error("Revision needs a changed representation");
    this.graph.register(context);
    // A revision is a fresh version, not a merge into an unrelated existing representation.
    const next = this.insertRow({
      text: input.text, source: old.source,
      confidence: Math.max(0, Math.min(1, input.confidence ?? old.confidence)),
      importance: Math.max(0, Math.min(1, input.importance ?? old.importance)),
      keywords: input.keywords, valence: input.valence ?? old.valence, intensity: input.intensity ?? old.intensity,
      createdAt: context.evidence.occurredAt, updatedAt: context.evidence.occurredAt,
      revision: old.revision + 1,
    });
    this.graph.bind(next.id, context);
    const vector = this.syncEmbed(next.text);
    if (vector) this.setVector(next, vector);
    else this.draftEmbeddings.push(next.id);
    old.supersededBy = next.id;
    this.graph.link(next.id, id, "revises", context.evidence.scopeId);


    this.linkFactToImagesDraft(next.id);
    return this.rowToFact(next);
  }

  // ------------------------------------------------------------ 图像记忆写入

  /**
   * 写入一条图像记忆：主行（kind='image'，图向量）+ 概念行（kind='image-detail'）。
   *
   * 与文字事实的差异（见 docs/feature-image-memory.md）：
   *   - 主行 embedding 是**图向量**，在编码时算好、这里一次落库；
   *     MemoryStore 不保存原始像素；没有图向量就不参与语义检索，不用 caption 冒充图向量。
   *   - 概念行是文字，逐行独立 importance（细节先忘），group_id 挂到主行；
   *     回想时只聚合"还活着"的概念 → 生成图自动失真。
   *
   * @returns 主行 id
   */
  async addImageMemory(input: {
    caption: string;
    concepts?: Array<{ text: string; importance?: number }>;
    vImage?: Float32Array | null;
    meta?: Record<string, unknown>;
    confidence?: number;
    importance?: number;
  }, context?: MemoryWriteContext): Promise<string> {
    const args = structuredClone({ input, context });
    const id = await this.mutate((draft) => draft.addImageMemoryDraft(args.input, args.context));
    if (this.isRemote) void this.refreshRemoteImages();
    return id;
  }

  private addImageMemoryDraft(input: Parameters<MemoryStore["addImageMemory"]>[0], context?: MemoryWriteContext): string {
    if (context) {
      this.graph.register(context);
      const existing = this.rows.find((r) => r.kind === "image" && this.sameIdentity(r.id, context) &&
        this.graph.binding(r.id)?.evidenceIds.includes(context.evidence.id));
      if (existing) return existing.id;
    }
    const now = context?.evidence.occurredAt ?? Date.now() / 1000;
    const main = this.insertRow({
      kind: "image",
      text: input.caption,
      confidence: input.confidence ?? 0.7,
      importance: input.importance ?? 0.6,
      meta: input.meta ? JSON.stringify(input.meta) : null,
      createdAt: now,
      updatedAt: now,
    });
    if (context) this.graph.bind(main.id, context);
    if (input.vImage) {
      this.setVector(main, input.vImage);
    }

    // Missing image vectors never enter the TEXT queue; raw uploads have a separate retention policy.
    // Vectors are not reconstructed from captions: an image without a vector is simply not
    // semantically comparable, and failures surface through flushEmbeddings().

    for (const concept of input.concepts ?? []) {
      const text = concept.text.trim();
      if (!text) continue;
      const detail = this.insertRow({
        kind: "image-detail",
        text,
        importance: concept.importance ?? 0.3,
        confidence: input.confidence ?? 0.7,
        groupId: main.id,
        createdAt: now,
        updatedAt: now,
      });
      this.graph.inherit(detail.id, main.id);

      const vec = this.syncEmbed(detail.text);
      if (vec) {
        this.setVector(detail, vec);
      } else {
        this.draftEmbeddings.push(detail.id);
      }
    }
    // 联觉：新图自动关联最相关的文字事实
    this.linkImageToFactsDraft(main.id);
    return main.id;
  }

  /**
   * 回想一张图：主行 + 还活着的细节概念。
   * 已归档的概念 = 她已经忘了的细节，不返回（回想时生成图会变简单）。
   */
  recallImage(id: string, options: RecallOptions = {}): {
    main: Fact | null;
    details: string[];
    meta: Record<string, unknown> | null;
    elements: Array<{ label: string; box: number[] | null; weight: number | null }>;
  } {
    this.assertLoaded();
    if (this.isRemote) {
      // 远程：本地镜像恒空；读 load() 拉取的图片行快照（caption 链路的最后一段）。
      const mainRow = this.remoteImageRows.get(id);
      if (!mainRow || mainRow.data["kind"] !== "image") {
        return { main: null, details: [], meta: null, elements: [] };
      }
      if (mainRow.data["archivedAt"] != null || mainRow.data["supersededBy"] != null) {
        return { main: null, details: [], meta: null, elements: [] };
      }
      const details = [...this.remoteImageRows.values()]
        .filter((r) => r.data["kind"] === "image-detail" && r.data["groupId"] === id &&
          r.data["archivedAt"] == null && r.data["supersededBy"] == null)
        .map((r) => String(r.data["text"] ?? ""));
      const elements = [...this.remoteImageRows.values()]
        .filter((r) => r.data["kind"] === "image-element" && r.data["groupId"] === id &&
          r.data["archivedAt"] == null && r.data["supersededBy"] == null)
        .map((r) => {
          let box: number[] | null = null;
          let weight: number | null = null;
          if (typeof r.data["meta"] === "string") {
            try {
              const m = JSON.parse(r.data["meta"]) as Record<string, unknown>;
              if (Array.isArray(m["box"])) box = m["box"].map(Number);
              if (typeof m["weight"] === "number") weight = m["weight"];
            } catch (error) {
              logWarn("memory/image-meta", error);
            }
          }
          return { label: String(r.data["text"] ?? ""), box, weight };
        });
      let meta: Record<string, unknown> | null = null;
      if (typeof mainRow.data["meta"] === "string") {
        try {
          meta = JSON.parse(mainRow.data["meta"]) as Record<string, unknown>;
        } catch (error) {
          logWarn("memory/main-meta", error);
          meta = null;
        }
      }
      const main = this.remoteRecordToFact({ id, data: mainRow.data });
      return { main, details, meta, elements };
    }
    const main = this.rows.find(
      (row) => row.id === id && row.kind === "image" && this.eligible(row, options),
    );
    if (!main) return { main: null, details: [], meta: null, elements: [] };
    const details = this.rows
      .filter(
        (row) =>
          row.kind === "image-detail" &&
          row.groupId === id &&
          !row.archivedAt &&
          !row.supersededBy,
      )
      .map((row) => row.text);
    // 要素级：还活着的要素（label + 包围框 + 显著度），回想时可见
    const elements = this.rows
      .filter(
        (row) =>
          row.kind === "image-element" &&
          row.groupId === id &&
          !row.archivedAt &&
          !row.supersededBy,
      )
      .map((row) => {
        let box: number[] | null = null;
        let weight: number | null = null;
        if (row.meta) {
          try {
            const m = JSON.parse(row.meta) as Record<string, unknown>;
            if (Array.isArray(m["box"])) box = m["box"].map(Number);
            if (typeof m["weight"] === "number") weight = m["weight"];
          } catch (error) {
            logWarn("memory/image-meta", error);
            /* 坏 meta 忽略 */
          }
        }
        return { label: row.text, box, weight };
      });
    let meta: Record<string, unknown> | null = null;
    if (main?.meta) {
      try {
        meta = JSON.parse(main.meta) as Record<string, unknown>;
      } catch (error) {
        logWarn("memory/main-meta", error);
        meta = null;
      }
    }
    return { main: main ? this.rowToFact(main) : null, details, meta, elements };
  }

  /** 按聊天消息 id 反查图像记忆行（meta.chatMessageId 在编码时挂上） */
  findImageByMessageId(messageId: string, options: RecallOptions = {}): string | null {
    this.assertLoaded();
    if (this.isRemote) {
      // 远程：读 load() 时拉取的图片行快照（本地镜像恒空，caption 此前永远回退占位符）。
      for (const row of this.remoteImageRows.values()) {
        const d = row.data;
        if (d["kind"] !== "image" || typeof d["meta"] !== "string") continue;
        if (d["archivedAt"] != null || d["supersededBy"] != null) continue;
        try {
          const meta = JSON.parse(d["meta"]) as Record<string, unknown>;
          if (meta["chatMessageId"] === messageId) return row.id;
        } catch (error) {
          logWarn("memory/findImageByMessageId", error);
        }
      }
      return null;
    }
    for (const row of this.rows) {
      if (row.kind !== "image" || !row.meta || !this.eligible(row, options)) continue;
      try {
        const meta = JSON.parse(row.meta) as Record<string, unknown>;
        if (meta["chatMessageId"] === messageId) return row.id;
      } catch (error) {
        logWarn("memory/findImageByMessageId", error);
        /* 坏 meta 跳过 */
      }
    }
    return null;
  }

  // ------------------------------------------------------------ 联觉链接

  /**
   * 文字事实 ↔ 图像记忆的关联（docs/feature-image-memory.md §10）。
   *
   * 人类回忆是跨感官的：说到"团子"会闪过它蹲在窗台的照片，
   * 想起那张照片又会带出"他住在上海"。链接在写入时自动建立：
   *   - 新图落库 → 找最相关的 3 条事实
   *   - 新事实落库 → 找最相关的 3 张图
   * 只用同模型同维度的余弦（阈值 SIM_ASSOC）；没有可比向量就不建立语义关联。
   */

  private insertLink(factId: string, imageId: string, strength: number): void {
    const existing = this.linkRows.find((l) => l.aId === factId && l.bId === imageId);
    if (existing) existing.strength = Math.max(existing.strength, strength);
    else this.linkRows.push({ aId: factId, bId: imageId, strength, kind: "fact-image",
      createdAt: Date.now() / 1000, lastAccessedAt: null, accessCount: 0 });
    const binding = this.graph.binding(factId);
    if (binding && this.sameScope(factId, imageId)) {
      this.graph.link(factId, imageId, "associated", binding.scopeId, existing?.strength ?? strength);
    }
  }

  /** 图行 ↔ 事实行的相似度：只比较同模型同维度的向量；不可比较时返回 null。 */
  private crossSim(image: Row, fact: Row): number | null {
    if (!image.embedding || !fact.embedding ||
        image.embeddingModel !== fact.embeddingModel ||
        image.embedding.length !== fact.embedding.length) {
      return null;
    }
    return Math.max(0, cosine(image.embedding, fact.embedding));
  }

  /** 一张图 → 最相关的事实（最多 LINK_LIMIT 条）。返回建立的链接数 */
  async linkImageToFacts(imageId: string): Promise<number> {
    return this.mutate((draft) => draft.linkImageToFactsDraft(imageId));
  }

  private linkImageToFactsDraft(imageId: string): number {
    const image = this.rows.find((r) => r.id === imageId && r.kind === "image" && !r.archivedAt);
    if (!image) return 0;
    const sims: Array<{ fact: Row; sim: number }> = [];
    for (const fact of this.rows) {
      if (fact.kind !== "fact" || fact.supersededBy || fact.archivedAt) continue;
      if (!this.sameScope(image.id, fact.id)) continue;
      const sim = this.crossSim(image, fact);
      if (sim !== null && sim >= SIM_ASSOC) sims.push({ fact, sim });
    }
    sims.sort((a, b) => b.sim - a.sim);
    let n = 0;
    for (const { fact, sim } of sims.slice(0, LINK_LIMIT)) {
      this.insertLink(fact.id, imageId, sim);
      n++;
    }
    return n;
  }

  /** 一条事实 → 最相关的图（最多 LINK_LIMIT 张）。返回建立的链接数 */
  async linkFactToImages(factId: string): Promise<number> {
    return this.mutate((draft) => draft.linkFactToImagesDraft(factId));
  }

  private linkFactToImagesDraft(factId: string): number {
    const fact = this.rows.find((r) => r.id === factId && r.kind === "fact" && !r.archivedAt);
    if (!fact) return 0;
    const sims: Array<{ image: Row; sim: number }> = [];
    for (const image of this.rows) {
      if (image.kind !== "image" || image.archivedAt) continue;
      if (!this.sameScope(image.id, fact.id)) continue;
      const sim = this.crossSim(image, fact);
      if (sim !== null && sim >= SIM_ASSOC) sims.push({ image, sim });
    }
    sims.sort((a, b) => b.sim - a.sim);
    let n = 0;
    for (const { image, sim } of sims.slice(0, LINK_LIMIT)) {
      this.insertLink(fact.id, image.id, sim);
      n++;
    }
    return n;
  }

  /**
   * 查一批记忆的联觉联想。返回 Map：记忆 id → 关联的另一边。
   * 已归档/已删除的关联不返回（她忘了的东西不会"闪过"）。
   * Pure read: candidate lookup never writes access counts or reinforces memories.
   */
  associationsOf(ids: readonly string[], options: RecallOptions = {}):
    Map<string, Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string; validFrom?: string | null; validTo?: string | null }>> {
    this.assertLoaded();
    const out = new Map<string, Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string; validFrom?: string | null; validTo?: string | null }>>();
    const byId = this.rowById;
    for (const id of new Set(ids)) {
      const seed = byId.get(id);
      if (!seed || !this.eligible(seed, options)) continue;
      const neighbors = this.graph.neighbors(id, options);
      for (const link of this.linkRows) {
        if (link.aId === id) neighbors.push({ id: link.bId, weight: link.strength });
        if (link.bId === id) neighbors.push({ id: link.aId, weight: link.strength });
      }
      const seen = new Set<string>();
      const list: Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string; validFrom?: string | null; validTo?: string | null }> = [];
      for (const n of neighbors.sort((a, b) => b.weight - a.weight)) {
        const row = byId.get(n.id);
        if (!row || seen.has(row.id) || !this.eligible(row, options) || !this.sameScope(id, row.id)) continue;
        if (row.kind !== "fact" && row.kind !== "image") continue;
        seen.add(row.id);
        list.push({ id: row.id, text: row.text, kind: row.kind, strength: n.weight,
          binding: this.graph.binding(row.id), source: row.source,
          validFrom: row.validFrom == null ? null : toIso(row.validFrom),
          validTo: row.validTo == null ? null : toIso(row.validTo) });
        if (list.length === LINK_LIMIT) break;
      }
      if (list.length) out.set(id, list);
    }
    return out;
  }

  private sameScope(a: string, b: string): boolean {
    const left = this.graph.binding(a);
    const right = this.graph.binding(b);
    return left?.scopeId === right?.scopeId && left?.observerId === right?.observerId;
  }

  // ─────────────────────────────── 远程召回（下推数据库，不下载全量图谱） ──

  /** 把远程 trace 记录转成 Fact（与 rowToFact 同形）。 */
  private remoteRecordToFact(record: { id: string; data: Record<string, unknown> }): Fact {
    const d = record.data;
    return {
      id: record.id,
      kind: (d["kind"] as Fact["kind"]) ?? "fact",
      text: String(d["text"] ?? ""),
      confidence: Number(d["confidence"] ?? 0),
      importance: Number(d["importance"] ?? 0),
      keywords: Array.isArray(d["keywords"]) ? d["keywords"].map(String) : [],
      source: (d["source"] as "user" | "inference" | "browse") ?? "user",
      createdAt: toIso(Number(d["createdAt"] ?? 0)),
      updatedAt: toIso(Number(d["updatedAt"] ?? 0)),
      validFrom: d["validFrom"] == null ? null : toIso(Number(d["validFrom"])),
      validTo: d["validTo"] == null ? null : toIso(Number(d["validTo"])),
      supersededBy: d["supersededBy"] == null ? undefined : String(d["supersededBy"]),
      revision: Number(d["revision"] ?? 0),
      strength: Number(d["strength"] ?? 0),
      valence: typeof d["valence"] === "number" ? d["valence"] : null,
      intensity: typeof d["intensity"] === "number" ? d["intensity"] : null,
      accessCount: Number(d["accessCount"] ?? 0),
      embeddingModel: d["embeddingModel"] == null ? null : String(d["embeddingModel"]),
      stability: Number(d["stability"] ?? 30),
      binding: undefined,
    };
  }

  /** 远程按 id 取活跃事实（话题来源记忆用；id 数为上界）。 */
  async remoteTraceByIds(ids: readonly string[], options: RecallOptions = {}): Promise<Fact[]> {
    if (!this.isRemote) return Promise.resolve(this.getByIds(ids, options));
    const repo = this.repository as unknown as {
      fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
    };
    const records = await repo.fetchTracesByIds([...ids], {
      scopeId: options.scopeId ?? "avatar", includeLegacy: options.includeLegacy === true,
    });
    return records
      .filter((r) => r.data["kind"] === "fact" && r.data["supersededBy"] == null && r.data["archivedAt"] == null)
      .map((r) => this.remoteRecordToFact({ id: r.id, data: r.data }));
  }

  /** 远程 KNN 检索（查询向量由本地 embedder 生成；结果集以 limit 为上界）。 */
  async recallRetrieve(query: string, limit: number, now: Date, options: RecallOptions = {}): Promise<Fact[]> {
    if (!this.isRemote) return Promise.resolve(this.retrieve(query, limit, now, options));
    const queryText = query.trim();
    if (limit <= 0 || (!queryText && !options.allowUncued)) return [];
    const repo = this.repository as unknown as {
      search?(input: MemorySearchInput): Promise<MemorySearchHit[]>;
      fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
    };
    if (!repo.search || !repo.fetchTracesByIds) return [];
    let queryVector: Float32Array | null = null;
    if (queryText) {
      try {
        const vectors = await this.embedder.embed([queryText]);
        queryVector = vectors.length > 0 ? vectors[0]! : null;
      } catch (error) {
        logWarn("memory/remote-recall-embed", error);
        return [];
      }
    }
    // ★ scope 缺省值不得是空串——surreal.ts 里 falsy scopeId 会完全禁用 scope 过滤
    //   （= 跨 scope 检索）；默认用像级 scope。
    const scopeId = options.scopeId ?? "avatar";
    const hits = await repo.search({
      queryVector: queryVector ? Array.from(queryVector) : [],
      dimension: queryVector?.length ?? 0,
      model: this.embedder.model,
      limit: Math.max(1, Math.min(limit, 100)),
      kinds: ["fact", "image"],
      sources: options.sources,
      scopeId,
      includeLegacy: options.includeLegacy === true,
      // ★ 规划器的日期范围必须传下去（此前静默丢弃，时间过滤形同虚设）。
      ...(options.createdFrom !== undefined ? { createdFrom: options.createdFrom } : {}),
      ...(options.createdTo !== undefined ? { createdTo: options.createdTo } : {}),
    });
    if (hits.length === 0) return [];
    const records = await repo.fetchTracesByIds(hits.map((hit) => hit.id), {
      scopeId, includeLegacy: options.includeLegacy === true,
    });
    const byId = new Map(records.map((r) => [r.id, r]));
    return hits
      .map((hit) => ({
        hit,
        fact: this.remoteRecordToFact({ id: hit.id, data: byId.get(hit.id)?.data ?? {} }),
      }))
      // ★ 相似度阈值：KNN 能返回 distance≈0.95 的无关结果，必须与本地路径同款过滤。
      .filter(({ hit, fact }) => fact.text !== "" && Math.max(0, 1 - hit.distance) >= RETRIEVAL_MIN_SIM)
      .map(({ fact }) => fact);
  }

  /** 远程一跳联想（同 associationsOf 形状）。 */
  async recallAssociations(ids: readonly string[], options: RecallOptions = {}):
    Promise<Map<string, Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string; validFrom?: string | null; validTo?: string | null }>>> {
    if (!this.isRemote) return Promise.resolve(this.associationsOf(ids, options));
    const repo = this.repository as unknown as {
      relatedIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRelation[]>;
      fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
    };
    const out = new Map<string, Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string; validFrom?: string | null; validTo?: string | null }>>();
    if (ids.length === 0) return out;
    const scopeId = options.scopeId ?? "avatar";
    const relations = await repo.relatedIds([...new Set(ids)], { scopeId, includeLegacy: options.includeLegacy === true });
    const neighborIds = new Set<string>();
    for (const rel of relations) {
      neighborIds.add(rel.from);
      neighborIds.add(rel.to);
    }
    neighborIds.forEach((id) => { if ((ids as string[]).includes(id)) neighborIds.delete(id); });
    if (neighborIds.size === 0) return out;
    const records = await repo.fetchTracesByIds([...neighborIds], { scopeId, includeLegacy: options.includeLegacy === true });
    const byId = new Map(records.map((r) => [r.id, r]));
    const weightOf = new Map<string, number>();
    for (const rel of relations) {
      const other = rel.from === rel.to ? null : (rel.from === rel.to ? null : (ids as string[]).includes(rel.from) ? rel.to : rel.from);
      if (other == null) continue;
      const prev = weightOf.get(other) ?? 0;
      weightOf.set(other, Math.max(prev, rel.weight));
    }
    for (const id of [...new Set(ids)] as string[]) {
      const list: Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string; validFrom?: string | null; validTo?: string | null }> = [];
      for (const [other, weight] of weightOf) {
        const record = byId.get(other);
        if (!record) continue;
        const d = record.data;
        if (d["kind"] !== "fact" && d["kind"] !== "image") continue;
        // ★ 已归档/已被取代的记忆不得通过联想复活。
        if (d["archivedAt"] != null || d["supersededBy"] != null) continue;
        list.push({
          id: other, text: String(d["text"] ?? ""), kind: String(d["kind"] ?? "fact"),
          strength: weight,
          source: typeof d["source"] === "string" ? d["source"] : undefined,
          validFrom: d["validFrom"] == null ? null : toIso(Number(d["validFrom"])),
          validTo: d["validTo"] == null ? null : toIso(Number(d["validTo"])),
        });
      }
      if (list.length) out.set(id, list);
    }
    return out;
  }

  /** 远程两跳扩散（同 spread 形状：返回 Fact[]）。 */
  async recallSpread(ids: readonly string[], now: Date, options: RecallOptions & { limit?: number } = {}): Promise<Fact[]> {
    if (!this.isRemote) return Promise.resolve(this.spread(ids, now, options));
    const repo = this.repository as unknown as {
      relatedIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRelation[]>;
      fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
    };
    const scopeId = options.scopeId ?? "avatar";
    const includeLegacy = options.includeLegacy === true;
    const first = await repo.relatedIds([...new Set(ids)], { scopeId, includeLegacy });
    const mid = new Set<string>();
    for (const rel of first) { mid.add(rel.from); mid.add(rel.to); }
    (ids as string[]).forEach((id) => mid.delete(id));
    if (mid.size === 0) return [];
    const second = await repo.relatedIds([...mid], { scopeId, includeLegacy });
    const candidates = new Set<string>();
    for (const rel of second) {
      if (!mid.has(rel.from)) candidates.add(rel.from);
      if (!mid.has(rel.to)) candidates.add(rel.to);
    }
    (ids as string[]).forEach((id) => candidates.delete(id));
    mid.forEach((id) => candidates.delete(id));
    if (candidates.size === 0) return [];
    const records = await repo.fetchTracesByIds([...candidates], { scopeId, includeLegacy });
    const limit = options.limit ?? 24;
    return records
      .filter((r) => r.data["kind"] === "fact" && r.data["supersededBy"] == null && r.data["archivedAt"] == null)
      .map((r) => this.remoteRecordToFact({ id: r.id, data: r.data }))
      .slice(0, limit);
  }

  /** 远程 top 记忆（DB 端排序）。 */
  async recallTop(limit: number, sources: readonly string[] = ["user", "inference"], options: RecallOptions = {}): Promise<Fact[]> {
    if (!this.isRemote) return Promise.resolve(this.topByImportance(limit, sources, options));
    const repo = this.repository as unknown as {
      topFacts(options: { limit: number; sources: string[]; scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
    };
    const records = await repo.topFacts({
      limit, sources: [...sources], scopeId: options.scopeId ?? "avatar", includeLegacy: options.includeLegacy === true,
    });
    return records.map((r) => this.remoteRecordToFact({ id: r.id, data: r.data }));
  }

  // ────────────────────────────────────────────────────────────────────────

  /** 联觉链接总数（诊断/测试用） */
  /** 联觉链接总数（诊断/测试用） */
  get linkCount(): number {
    return this.linkRows.length;
  }

  /** Current-model image vector for semantic comparison, not a measure of reconstruction fidelity. */
  imageVector(id: string, options: RecallOptions = {}): Float32Array | null {
    this.assertLoaded();
    const row = this.rows.find((r) => r.id === id && r.kind === "image" && this.eligible(r, options));
    return row?.embeddingModel === this.embedder.model && row.embedding ? new Float32Array(row.embedding) : null;
  }

  /**
   * 图 → 记忆向量（编码路径，只在收到图的那一轮调用）。
   *
   * ★ 本层不持有原始像素，失败后不自动读取上传档案补算；上传保留是另一层策略。
   *   请求内重试一次；4xx（当前 EMBED_MODEL 不是多模态模型）不重试，
   *   直接放弃并一次性说明 —— 换 Qwen3-VL-Embedding 后下次发图自动恢复。
   */
  async embedImageForMemory(dataUrl: string): Promise<Float32Array | null> {
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const [vec] = await this.embedder.embedImages([dataUrl]);
        return vec ?? null;
      } catch (error) {
        lastError = (error as Error).message;
        const status = /失败 (\d{3})/.exec(lastError)?.[1];
        if (status && status.startsWith("4")) break; // 模型不支持图输入，重试无意义
      }
    }
    if (lastError.includes("失败 4")) {
      warnOnce(
        `[memory] 图向量编码失败：当前 EMBED_MODEL 可能不支持图像输入（需要多模态模型，` +
          `如 Qwen/Qwen3-VL-Embedding-8B）。\n  图像记忆仍会落库，但有图向量前不参与语义检索。`,
      );
    }
    return null;
  }

  /** 要素编码路径用：直接批量 embed 裁片（与 embedImageForMemory 同款语义） */
  embedImages(images: string[]): Promise<(Float32Array | null)[]> {
    return this.embedder.embedImages(images);
  }

  // ------------------------------------------------------------ 要素级特征

  /**
   * 写入要素行（docs/feature-image-memory.md §11）：
   * kind='image-element'，text=label，embedding=裁片向量，group 挂主行。
   * ★ 只有拿到裁片向量的要素才落库；本层没有自动从原始资料重算的路径。
   * @returns 实际落库的要素行数
   */
  async addImageElements(
    imageId: string,
    elements: readonly {
      label: string;
      box: [number, number, number, number];
      weight: number;
      vec: Float32Array;
    }[],
  ): Promise<number> {
    const copy = structuredClone(elements);
    return this.mutate((draft) => draft.addImageElementsDraft(imageId, copy));
  }

  private addImageElementsDraft(imageId: string, elements: Parameters<MemoryStore["addImageElements"]>[1]): number {
    if (!this.rows.some((r) => r.id === imageId && r.kind === "image" && !r.archivedAt && !r.supersededBy)) return 0;
    const now = Date.now() / 1000;
    let n = 0;
    for (const el of elements) {
      const label = el.label.trim().slice(0, 40);
      if (!label || !el.vec) continue;
      const meta = JSON.stringify({ box: el.box, weight: el.weight });
      if (this.rows.some((r) => r.kind === "image-element" && r.groupId === imageId && r.text === label && r.meta === meta)) continue;
      const row = this.insertRow({
        kind: "image-element",
        text: label,
        importance: Math.max(0.15, Math.min(0.8, el.weight)),
        confidence: 0.7,
        groupId: imageId,
        meta: JSON.stringify({ box: el.box, weight: el.weight }),
        createdAt: now,
        updatedAt: now,
      });
      this.graph.inherit(row.id, imageId);
      this.setVector(row, el.vec);
      n++;
    }
    return n;
  }

  /**
   * 图查要素（docs/feature-image-memory.md §11.3）：
   * 查询裁片向量 vs 库内全部存活的要素行（同空间余弦）。
   * 生产走 SurrealDB HNSW KNN（按 kind 过滤），不再把全表拉进内存逐行算余弦；
   * 测试仓储没有数据库检索时才保留纯内存路径。
   * 同一张图只报最像的一个要素，按相似度排序。
   */
  async searchElements(queryVec: Float32Array, limit = 5, minSim = SIM_ASSOC, options: RecallOptions = {}): Promise<ElementMatch[]> {
    this.assertLoaded();
    const candidates: Array<{ id: string; sim: number }> = [];
    if (this.repository.search) {
      const hits = await this.repository.search({
        queryVector: Array.from(queryVec),
        limit: ELEMENT_SEARCH_LIMIT,
        model: this.embedder.model,
        dimension: queryVec.length,
        kinds: ["image-element"],
        scopeId: options.scopeId,
        includeLegacy: options.includeLegacy,
      });
      for (const hit of hits) candidates.push({ id: hit.id, sim: Math.max(0, 1 - hit.distance) });
    } else {
      // 测试替身：无数据库检索，保留有界的纯内存扫描（仅测试环境触发）。
      for (const row of this.rows) {
        if (row.kind !== "image-element" || row.archivedAt || row.supersededBy) continue;
        if (!this.eligible(row, options) || !row.embedding || row.embeddingModel !== this.embedder.model ||
            row.embedding.length !== queryVec.length) continue;
        candidates.push({ id: row.id, sim: Math.max(0, cosine(queryVec, row.embedding)) });
      }
    }
    const matches: ElementMatch[] = [];
    if (candidates.length > 0 && this.isRemote) {
      // 远程：本地镜像恒空，元素行与主图行都从库取（find-similar 此前恒空）。
      const repo2 = this.repository as unknown as {
        fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
      };
      const fetchOptions = { scopeId: options.scopeId ?? "avatar", includeLegacy: options.includeLegacy === true };
      const elementRecords = await repo2.fetchTracesByIds(candidates.map((c) => c.id), fetchOptions);
      const byId = new Map(elementRecords.map((r) => [r.id, r]));
      const groupIds = new Set(
        elementRecords.map((r) => String((r.data as Record<string, unknown>)["groupId"] ?? "")).filter((g) => g !== ""),
      );
      const mainRecords = groupIds.size > 0
        ? await repo2.fetchTracesByIds([...groupIds], { ...fetchOptions, includeLegacy: true })
        : [];
      const mainById = new Map(mainRecords.map((r) => [r.id, r]));
      for (const { id, sim } of candidates) {
        if (sim < minSim) continue;
        const record = byId.get(id);
        if (!record) continue;
        const d = record.data as Record<string, unknown>;
        const main = mainById.get(String(d["groupId"] ?? ""));
        if (!main || (main.data as Record<string, unknown>)["archivedAt"] != null) continue;
        matches.push({
          elementId: id,
          imageId: main.id,
          caption: String((main.data as Record<string, unknown>)["text"] ?? ""),
          label: String(d["text"] ?? ""),
          sim,
        });
      }
    } else {
      for (const { id, sim } of candidates) {
        if (sim < minSim) continue;
        const row = this.rowById.get(id);
        if (!row) continue;
        const main = this.rows.find((r) => r.id === row.groupId && r.kind === "image");
        if (!main || main.archivedAt) continue;
        matches.push({
          elementId: row.id,
          imageId: main.id,
          caption: main.text,
          label: row.text,
          sim,
        });
      }
    }
    matches.sort((a, b) => b.sim - a.sim);
    const seen = new Set<string>();
    const out: ElementMatch[] = [];
    for (const m of matches) {
      if (seen.has(m.imageId)) continue;
      seen.add(m.imageId);
      out.push(m);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Delete a representation and image descendants/links. Not a full source/chatlog privacy erasure. */
  async forget(id: string): Promise<boolean> {
    if (!this.isRemote) return this.mutate((draft) => draft.forgetDraft(id));
    // 远程：删除记录及其图像衍生组、绑定与关联（与本地 forgetDraft 的 fixed-point 同语义）。
    try {
      const repo = this.repository as unknown as {
        getTrace?(id: string): Promise<Record<string, unknown> | null>;
        traceIdsByGroup?(groups: readonly string[]): Promise<string[]>;
        deleteTraces?(ids: readonly string[], expectedRevision: number): Promise<number>;
      };
      const record = await repo.getTrace?.(id);
      if (!record) return false;
      const ids = new Set<string>([id]);
      // fixed-point 展开图像衍生组
      for (let changed = true; changed && ids.size < 500;) {
        changed = false;
        const more = await repo.traceIdsByGroup?.([...ids]) ?? [];
        for (const extra of more) if (!ids.has(extra)) { ids.add(extra); changed = true; }
      }
      const revision = await this.repository.getRevision?.() ?? this.revision;
      const next = await repo.deleteTraces?.([...ids], revision);
      if (next !== undefined) this.revision = next;
      return true;
    } catch (error) {
      if (error instanceof MemoryConflictError) {
        // 冲突：重载后重试一次（同 commit 语义）
        try { await this.reload(); } catch (reloadError) { logError("memory/forget-reload", reloadError); }
        throw error;
      }
      throw error;
    }
  }

  private forgetDraft(id: string): boolean {
    if (!this.rows.some((r) => r.id === id)) return false;
    const ids = new Set([id]);
    // Fixed point also handles future nested image derivatives.
    for (let changed = true; changed;) {
      changed = false;
      for (const row of this.rows) if (row.groupId && ids.has(row.groupId) && !ids.has(row.id)) {
        ids.add(row.id); changed = true;
      }
    }
    for (const target of ids) {
      this.graph.remove(target);
    }
    this.rows = this.rows.filter((r) => !ids.has(r.id));
    this.linkRows = this.linkRows.filter((l) => !ids.has(l.aId) && !ids.has(l.bId));
    return true;
  }

  /** Similarity alone cannot establish contradiction. A future verifier must supply explicit evidence. */
  detectConflicts(_facts: readonly Fact[]): Array<[Fact, Fact]> {
    return [];
  }

  // ------------------------------------------------------------ 印象动力学

  /**
   * Current accessibility: strength decayed to now with a true, adaptive half-life.
   * 锚点 = strength_at（每次强化时刷新）；旧库没有该列 → 用 updated_at。
   */
  effectiveStrength(row: Row, now: Date): number {
    const anchor = row.strengthAt ?? row.updatedAt;
    const days = Math.max(0, (now.getTime() / 1000 - anchor) / 86400);
    return Math.max(0, Math.min(1, row.strength * Math.pow(2, -days / row.stability)));
  }

  /** 公开版：按 id 查印象分（调试 / 测试 / 面板用） */
  strengthOf(id: string, now: Date = new Date(), options: RecallOptions = {}): number | null {
    this.assertLoaded();
    const row = this.rows.find((r) => r.id === id);
    return row && this.graph.visible(id, options) ? this.effectiveStrength(row, now) : null;
  }

  /**
   * Explicit meaningful activation: decay first, then bounded strength/stability gain.
   * An engineering model with one-hour cooldown; no confidence or evidence inflation.
   */
  private reinforce(row: Row, alpha: number, now: Date): void {
    const stamp = now.getTime() / 1000;
    // One-hour refractory period across turns; never move the decay anchor backwards.
    if (stamp < (row.strengthAt ?? row.createdAt) ||
        (row.lastAccessedAt !== null && stamp - row.lastAccessedAt < 3600)) return;
    const eff = this.effectiveStrength(row, now);
    const spacing = Math.min(1, Math.max(0, (stamp - (row.strengthAt ?? row.createdAt)) / 86400));
    row.strength = Math.min(1, eff + alpha);
    row.stability = Math.min(3650, row.stability * (1 + spacing * alpha * 2));
    row.strengthAt = stamp;
    row.lastAccessedAt = stamp;
    row.accessCount += 1;

  }

  /** The only recall write-back entry point: candidate retrieval and UI previews are read-only. */
  async recordActivation(event: MemoryActivation): Promise<number> {
    if (!this.isRemote) {
      const copy = structuredClone(event);
      return this.mutate((draft) => draft.recordActivationDraft(copy));
    }
    // 远程：本地镜像恒空，此前强化完全失效（强度只衰减不回升，"想不起来"的放大器）。
    // 从库取回当前行（轻投影）→ 本地同款可见性/一小时不应期/强化公式 →
    // ★ 字段级 UPDATE 写回：绝不整条读回写（一条 fact ≈88KB 含向量，整条 UPSERT
    //   触发 HNSW 重建；archiveTraces 同款教训）。走 serial() 串行化，冲突重试一次。
    if (!event.turnId.trim() || !Number.isFinite(event.now.getTime())) throw new Error("Invalid activation event");
    return this.serial(async () => {
      const ids = [...new Set(event.ids)];
      if (ids.length === 0) return 0;
      const repo = this.repository as unknown as {
        fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
        getBindings?(ids: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
        activateTraces?(activations: Array<{ id: string; data: Record<string, unknown> }>, reinforcements: Array<{ id: string; fields: Record<string, unknown> }>, expectedRevision: number): Promise<number>;
      };
      const records = await repo.fetchTracesByIds(ids, {
        scopeId: event.scopeId ?? "avatar", includeLegacy: event.includeLegacy === true,
      });
      const byId = new Map(records.map((r) => [r.id, r]));
      const bindings = await repo.getBindings?.(ids) ?? new Map();
      const stamp = event.now.getTime() / 1000;
      const activations: Array<{ id: string; data: Record<string, unknown> }> = [];
      const reinforcements: Array<{ id: string; fields: Record<string, unknown> }> = [];
      let count = 0;
      for (const id of ids) {
        const record = byId.get(id);
        if (!record) continue;
        const data = record.data as Record<string, unknown>;
        if (data["archivedAt"] != null || data["supersededBy"] != null) continue;
        const binding = bindings.get(id);
        const visible = binding
          ? binding["scopeId"] === (event.scopeId ?? "avatar") || binding["scopeId"] === CANONICAL_SCOPE_ID
          : event.includeLegacy === true;
        if (!visible) continue;
        activations.push({
          id: memoryIdentity([event.turnId, id]),
          data: { turnId: event.turnId, memoryId: id, mode: event.mode, at: stamp },
        });
        // 与本地 reinforce() 完全同款：一小时不应期 + 指数衰减后加 alpha。
        const strength = Number(data["strength"] ?? 0);
        const stability = Number(data["stability"] ?? 30);
        const strengthAt = data["strengthAt"] == null ? null : Number(data["strengthAt"]);
        const lastAccessedAt = data["lastAccessedAt"] == null ? null : Number(data["lastAccessedAt"]);
        const anchor = strengthAt ?? Number(data["createdAt"] ?? stamp);
        if (stamp < anchor || (lastAccessedAt !== null && stamp - lastAccessedAt < 3600)) continue;
        const alpha = event.mode === "recalled" ? RECALL_BOOST : ASSOC_BOOST;
        const days = Math.max(0, (stamp - anchor) / 86400);
        const eff = Math.max(0, Math.min(1, strength * Math.pow(2, -days / (stability || 30))));
        const spacing = Math.min(1, Math.max(0, (stamp - anchor) / 86400));
        reinforcements.push({
          id,
          fields: {
            strength: Math.min(1, eff + alpha),
            stability: Math.min(3650, stability * (1 + spacing * alpha * 2)),
            strengthAt: stamp,
            lastAccessedAt: stamp,
            accessCount: Number(data["accessCount"] ?? 0) + 1,
          },
        });
        count++;
      }
      if (activations.length === 0 && reinforcements.length === 0) return 0;
      const write = async (): Promise<number> => {
        const revision = await this.repository.getRevision?.() ?? this.revision;
        if (!repo.activateTraces) {
          // 兜底（理论不走到）：退回 commit 整条路径
          const changes: MemoryChange[] = [
            ...activations.map((a) => ({ table: "memory_activation" as const, id: a.id, data: a.data })),
            ...reinforcements.map((r) => ({ table: "memory_trace" as const, id: r.id, data: { ...(byId.get(r.id)?.data ?? {}), ...r.fields } })),
          ];
          const next = await this.repository.commit({ expectedRevision: revision, operationId: randomUUID(), changes });
          this.revision = next;
          return next;
        }
        const next = await repo.activateTraces(activations, reinforcements, revision);
        this.revision = next;
        return next;
      };
      try {
        await write();
      } catch (error) {
        if (error instanceof MemoryConflictError) {
          try { await this.reload(); } catch (reloadError) { logError("memory/activation-reload", reloadError); throw error; }
          try {
            await write();
          } catch (retryError) {
            logWarn("memory/activation-retry", retryError);
            throw error;
          }
        } else {
          throw error;
        }
      }
      return count;
    });
  }

  private recordActivationDraft(event: MemoryActivation): number {
    if (!event.turnId.trim() || !Number.isFinite(event.now.getTime())) throw new Error("Invalid activation event");
    let count = 0;
    for (const id of new Set(event.ids)) {
      const row = this.rows.find((r) => r.id === id && !r.archivedAt && !r.supersededBy);
      if (!row || !this.graph.visible(id, event)) continue;
      if (!this.graph.activate({ turnId: event.turnId, memoryId: id, mode: event.mode, at: event.now.getTime() / 1000 })) continue;
      const previous = row.accessCount;
      this.reinforce(row, event.mode === "recalled" ? RECALL_BOOST : ASSOC_BOOST, event.now);
      if (row.accessCount > previous) count++;
    }
    return count;
  }

  private eligible(row: Row, options: RecallOptions): boolean {
    return !row.archivedAt && !row.supersededBy &&
      (!options.sources || options.sources.includes(row.source)) &&
      (options.createdFrom === undefined || row.createdAt >= options.createdFrom) &&
      (options.createdTo === undefined || row.createdAt < options.createdTo) &&
      this.graph.visible(row.id, options);
  }

  /**
   * 联想扩散（1~2 跳，概率采样）。
   *
   * 机制（docs/feature-vector-memory.md 关联方案 A）：
   *   主记忆当激活源 → 与全库算同空间余弦（≥0.45），没有可比向量就不扩散
   *   → 权重 = 相似度 × 0.5^跳数 × 源印象分 × 候选印象分
   *   → 按权重**概率抽样**（印象分越高越容易被联想到，像人）
   *   第 1 跳最多 4 条、第 2 跳最多 3 条、总共最多 6 条。
   * Pure candidate read. A later associated activation may apply ASSOC_BOOST.
   * 返回 Fact[]（含 kind，image 主行也算"眼前闪过"的那张）。
   */
  spread(ids: readonly string[], now: Date = new Date(), options: RecallOptions & { limit?: number } = {}): Fact[] {
    this.assertLoaded();
    const limit = Math.max(0, Math.min(SPREAD_MAX, options.limit ?? SPREAD_MAX));
    const mains = ids
      .map((id) => this.rowById.get(id))
      .filter((r): r is Row => !!r && this.eligible(r, options));
    if (mains.length === 0) return [];

    const pool = this.searchPools.get(this.searchPoolKey(options));
    const candidateRows = pool
      ? [...pool].map((id) => this.rowById.get(id)).filter((row): row is Row => !!row)
      : this.repository.search
        // 生产路径绝不回退到全表扫描：语义扩散只在本轮 HNSW 候选池里算。
        ? []
        // 测试替身（无数据库检索）才保留纯内存路径。
        : this.rows;
    const seen = new Set<string>(ids);
    const picked: Row[] = [];
    let sources = mains;
    const hopCaps = [0, HOP1_MAX, HOP2_MAX];

    for (let hop = 1; hop <= 2 && picked.length < limit; hop++) {
      const best = new Map<string, { row: Row; weight: number }>();
      for (const src of sources) {
        const srcStrength = this.effectiveStrength(src, now);
        const linked = new Map(this.graph.neighbors(src.id, options).map((n) => [n.id, n.weight]));
        for (const link of this.linkRows) {
          if (link.aId === src.id) linked.set(link.bId, link.strength);
          if (link.bId === src.id) linked.set(link.aId, link.strength);
        }
        // 语义扩散只在这一轮 HNSW 候选池里算；图邻居即使不在池里也补进来。
        const local = new Map(candidateRows.map((row) => [row.id, row]));
        for (const id of linked.keys()) {
          const row = this.rowById.get(id);
          if (row) local.set(row.id, row);
        }
        for (const row of local.values()) {
          if (seen.has(row.id) || !this.eligible(row, options) || !this.sameScope(src.id, row.id)) continue;
          // 与召回同一池：文字事实 + 图像主行（概念行随主行聚合）
          if (row.kind !== "fact" && row.kind !== "image") continue;
          const sameSpace = !!src.embedding && !!row.embedding &&
            src.embeddingModel === row.embeddingModel && src.embedding.length === row.embedding.length;
          const sim = sameSpace ? Math.max(0, cosine(src.embedding!, row.embedding!)) : 0;
          const semantic = sameSpace && sim >= SPREAD_THRESHOLD ? sim : 0;
          const association = Math.max(semantic, linked.get(row.id) ?? 0);
          if (association <= 0) continue;
          const weight = association * Math.pow(HOP_DECAY, hop) * srcStrength * this.effectiveStrength(row, now);
          if (weight <= 0) continue;
          const prev = best.get(row.id);
          if (!prev || weight > prev.weight) best.set(row.id, { row, weight });
        }
      }
      const take = Math.min(hopCaps[hop]!, limit - picked.length);
      const chosen = weightedSample([...best.values()], take, this.assocRng);
      for (const c of chosen) {
        seen.add(c.row.id);
        picked.push(c.row);
      }
      sources = chosen.map((c) => c.row);
      if (sources.length === 0) break;
    }

    return picked.map((r) => this.rowToFact(r));
  }

  // ------------------------------------------------------------ 检索

  /**
   * 准备好当前查询的向量（云端模式下需要一次异步 embed）。
   *
   * ★ 必须在 buildSystemPrompt 之前 await：
   *   检索本身保持同步（buildSystemPrompt 是纯函数），
   *   查询向量在这里提前算好并缓存。
   * 失败直接抛出并记录日志：没有查询向量就不做检索，不用词法相似度伪装成记忆。
   */
  async prepareQuery(query: string): Promise<void> {
    await this.refresh();
    const text = query.trim();
    if (!text) {
      this.lastQueryText = "";
      this.lastQueryVec = null;
      return;
    }
    const cached = this.queryVectors.get(text);
    if (cached) {
      this.lastQueryText = text;
      this.lastQueryVec = cached;
      return;
    }
    if (text === this.lastQueryText && this.lastQueryVec) {
      this.queryVectors.set(text, this.lastQueryVec);
      return;
    }

    const remember = (vec: Float32Array) => {
      this.queryVectors.set(text, vec);
      // 有界：同一会话里不需要无限保留查询向量
      while (this.queryVectors.size > 16) {
        const oldest = this.queryVectors.keys().next().value;
        if (oldest === undefined) break;
        this.queryVectors.delete(oldest);
      }
      this.lastQueryText = text;
      this.lastQueryVec = vec;
    };

    if (isTestEmbedder(this.embedder)) {
      remember(bigramVector(text));
      return;
    }
    try {
      const [vec] = await this.embedder.embed([text]);
      if (!vec || vec.length === 0 || !vec.every(Number.isFinite)) {
        throw new Error("Embedding returned no usable vector");
      }
      remember(vec);
    } catch (error) {
      logError("memory/prepareQuery", error);
      throw error;
    }
  }

  /**
   * 先算查询向量，再向 SurrealDB 发 HNSW KNN 查询，缓存候选 id 和余弦距离。
   * 后续同步的 retrieve() 只重排这 300 条候选，不再遍历全库。
   * 测试仓储没有数据库搜索时保留纯内存路径。
   */
  async prepareRetrieval(query: string, options: RecallOptions = {}): Promise<void> {
    await this.prepareQuery(query);
    if (!this.repository.search) return;
    const text = query.trim();
    if (!text) return;
    // On a local mutation, refresh the next prepared query instead of clearing
    // every cache entry: another caller may already be between prepare and
    // retrieve, and clearing its entry would recreate the race we are fixing.
    const stale = this.searchCacheDirty;
    if (stale) this.searchCacheDirty = false;
    const cacheKey = this.searchCacheKey(text, options);
    if (!stale && this.querySearchCache.has(cacheKey)) return;
    const vec = this.queryVectors.get(text) ?? (this.lastQueryText === text ? this.lastQueryVec : null);
    if (!vec) throw new Error("No query embedding available for database retrieval");
    const hits = await this.repository.search({
      queryVector: Array.from(vec),
      limit: DATABASE_SEARCH_LIMIT,
      model: this.embedder.model,
      dimension: vec.length,
      scopeId: options.scopeId,
      includeLegacy: options.includeLegacy,
      sources: options.sources,
      createdFrom: options.createdFrom,
      createdTo: options.createdTo,
    });
    this.querySearchCache.set(cacheKey, hits.map((hit) => ({
      id: hit.id,
      relevance: Math.max(0, 1 - hit.distance),
    })));
    const poolKey = this.searchPoolKey(options);
    let pool = this.searchPools.get(poolKey);
    if (!pool) {
      pool = new Set();
      this.searchPools.set(poolKey, pool);
    }
    for (const hit of hits) pool.add(hit.id);
  }

  private searchPoolKey(options: RecallOptions): string {
    const sources = options.sources ? [...options.sources].sort() : null;
    return JSON.stringify([
      options.scopeId ?? null, options.includeLegacy === true, sources,
      options.createdFrom ?? null, options.createdTo ?? null,
    ]);
  }

  private searchCacheKey(query: string, options: RecallOptions): string {
    const sources = options.sources ? [...options.sources].sort() : null;
    return JSON.stringify([
      query, options.scopeId ?? null, options.includeLegacy === true, sources,
      options.createdFrom ?? null, options.createdTo ?? null,
    ]);
  }

  /**
   * 检索与当前输入相关的事实 —— **全局匹配**。
   *
   * 每条未归档的事实都参与打分（人类的回忆是所有痕迹同时被激活，
   * 而不是只翻库里的前几条）：
   *   score = relevance × (0.55 + 0.30 × accessibility + 0.15 × importance)
   *   Apply a relevance floor first; never fill a blank/unrelated cue with arbitrary facts.
   * 语义相似 = 与查询向量的余弦（同模型同维度）。缺少查询向量直接报错；
   * 缺少存储向量或模型不一致的行不参与语义比较，不做词法回退。
   *
   * @param sources 只在这些来源里检索（默认全部）。
   *   prompt 组装用它把"关于他的事"与"她在外面看到的事"分开召回。
   */
  retrieve(
    query: string,
    limit: number,
    now: Date,
    options: RecallOptions = {},
  ): Fact[] {
    this.assertLoaded();
    const queryText = query.trim();
    if (limit <= 0 || (!queryText && !options.allowUncued)) return [];
    const queryVec = queryText
      ? (this.queryVectors.get(queryText) ??
          (queryText === this.lastQueryText
            ? this.lastQueryVec
            : (isTestEmbedder(this.embedder) ? bigramVector(queryText) : null)))
      : null;
    if (queryText && !queryVec) {
      throw new Error("No query embedding available; prepareQuery() must succeed before retrieve()");
    }
    if (queryVec && queryVec.length === 0) {
      throw new Error("Query embedding is empty; cannot retrieve memories");
    }
    const scored: Array<{ row: Row; score: number }> = [];
    const cached = queryText ? this.querySearchCache.get(this.searchCacheKey(queryText, options)) : undefined;
    if (cached) {
      for (const hit of cached) {
        const row = this.rowById.get(hit.id);
        if (!row || (row.kind !== "fact" && row.kind !== "image") || row.supersededBy || row.archivedAt) continue;
        if (!this.eligible(row, options)) continue;
        const relevance = Math.max(0, hit.relevance);
        if (relevance < RETRIEVAL_MIN_SIM) continue;
        const accessibility = this.effectiveStrength(row, now);
        scored.push({ row, score: relevance * (0.55 + 0.30 * accessibility + 0.15 * row.importance) });
      }
    } else if (this.repository.search && queryText) {
      throw new Error("No database retrieval prepared; await prepareRetrieval() before retrieve()");
    } else {
      for (const row of this.rows) {
        // 文字事实与图像主行都参与召回；图像概念行（image-detail）随主行聚合，不单独出池
        if ((row.kind !== "fact" && row.kind !== "image") || row.supersededBy || row.archivedAt) continue;
        if (!this.eligible(row, options)) continue;
        let relevance = 1;
        if (queryText) {
          if (!row.embedding || row.embeddingModel !== this.embedder.model ||
              queryVec!.length !== row.embedding.length) continue;
          relevance = Math.max(0, cosine(queryVec!, row.embedding));
          // Conservative engineering defaults, not calibrated neuroscience/model truth thresholds.
          if (relevance < RETRIEVAL_MIN_SIM) continue;
        }
        const accessibility = this.effectiveStrength(row, now);
        const score = relevance * (0.55 + 0.30 * accessibility + 0.15 * row.importance);
        scored.push({ row, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);

    if (traceEnabled()) {
      traceEvent("memory-retrieve", {
        query: queryText,
        scopeId: options.scopeId,
        sources: options.sources,
        includeLegacy: options.includeLegacy,
        limit,
        queryVectorLength: queryVec?.length,
        candidateCount: scored.length,
        returned: top.map(({ row, score }) => ({
          id: row.id,
          text: row.text.slice(0, 500),
          source: row.source,
          kind: row.kind,
          representation: this.graph.binding(row.id)?.representation,
          score: Number(score.toFixed(4)),
        })),
        ranked: scored.slice(0, 50).map(({ row, score }, rank) => ({
          rank,
          id: row.id,
          text: row.text.slice(0, 500),
          source: row.source,
          kind: row.kind,
          representation: this.graph.binding(row.id)?.representation,
          score: Number(score.toFixed(4)),
        })),
      });
    }

    return top.map(({ row }) => this.rowToFact(row));
  }


  /**
   * 语义翻旧消息：只在当前 scope、指定时间之前的原始聊天记忆里做向量检索。
   * raw messages 的 embedding 与普通事实同一模型空间；没有可比向量就不命中，
   * 不做字面匹配。归档的原文也允许被主动翻出来，但不会修改它的访问强度。
   */
  async recallMessages(
    query: string,
    options: { scopeId: string; beforeAt?: number; limit?: number; createdFrom?: number; createdTo?: number },
  ): Promise<ChatMessageRecallHit[]> {
    this.assertLoaded();
    const text = query.trim();
    if (!text) return [];
    await this.prepareQuery(text);
    const queryVec = this.queryVectors.get(text);
    if (!queryVec) throw new Error("No query embedding available for recall");
    const beforeSec = options.beforeAt === undefined ? undefined : options.beforeAt / 1000;
    const limit = Math.max(1, Math.min(200, options.limit ?? 12));
    const hits: ChatMessageRecallHit[] = [];
    const pushHit = (row: Row, similarity: number): void => {
      let meta: Record<string, unknown> | null = null;
      if (row.meta) {
        try {
          const parsed = JSON.parse(row.meta) as unknown;
          if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
        } catch (error) { logWarn("memory/recallMessages-meta", error); /* malformed non-message rows are ignored */ }
      }
      const rawText = meta && typeof meta["rawText"] === "string" ? meta["rawText"] : "";
      if (!rawText) return;
      const binding = this.graph.binding(row.id);
      if (!binding || binding.scopeId !== options.scopeId) return;
      if (beforeSec !== undefined && row.createdAt >= beforeSec) return;
      if (options.createdFrom !== undefined && row.createdAt < options.createdFrom) return;
      if (options.createdTo !== undefined && row.createdAt >= options.createdTo) return;
      if (similarity < RETRIEVAL_MIN_SIM) return;
      const role = meta && meta["role"] === "assistant" ? "assistant" : "user";
      hits.push({
        id: row.id,
        chatMessageId: meta && typeof meta["chatMessageId"] === "string" ? meta["chatMessageId"] : "",
        senderId: binding.subjectIds[0] ?? "",
        role,
        text: rawText,
        createdAt: row.createdAt,
        score: similarity,
      });
    };
    if (this.repository.searchMessages) {
      // KNN 在 SurrealDB 的 HNSW 索引上做；只取回 id/distance。
      const candidateLimit = Math.min(500, Math.max(200, limit * 4));
      const found = await this.repository.searchMessages({
        queryVector: Array.from(queryVec),
        limit: candidateLimit,
        model: this.embedder.model,
        dimension: queryVec.length,
        scopeId: options.scopeId,
        beforeAt: options.beforeAt,
        createdFrom: options.createdFrom,
        createdTo: options.createdTo,
      });
      // ★ 远程模式本地镜像恒空：rowById 永远 miss，recall 工具此前恒 0 命中。
      //   改为从库取回记录与绑定，再按与本地 pushHit 完全相同的规则过滤。
      if (found.length > 0) {
        const repo = this.repository as unknown as {
          fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]>;
          getBindings?(ids: readonly string[]): Promise<Map<string, Record<string, unknown>>>;
        };
        const records = await repo.fetchTracesByIds(found.map((hit) => hit.id), {
          scopeId: options.scopeId, includeLegacy: false,
        });
        const byId = new Map(records.map((r) => [r.id, r]));
        const bindings = await repo.getBindings?.(found.map((hit) => hit.id)) ?? new Map();
        const beforeSec = options.beforeAt === undefined ? undefined : options.beforeAt / 1000;
        for (const hit of found) {
          const record = byId.get(hit.id);
          if (!record) continue;
          const data = record.data as Record<string, unknown>;
          if (data["kind"] !== "fact" || data["meta"] == null) continue;
          let meta: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(String(data["meta"])) as unknown;
            if (parsed && typeof parsed === "object") meta = parsed as Record<string, unknown>;
          } catch (error) { logWarn("memory/recallMessages-meta", error); }
          const rawText = meta && typeof meta["rawText"] === "string" ? meta["rawText"] : "";
          if (!rawText) continue;
          const binding = bindings.get(hit.id);
          if (!binding || binding["scopeId"] !== options.scopeId) continue;
          const createdAt = Number(data["createdAt"] ?? 0);
          if (beforeSec !== undefined && createdAt >= beforeSec) continue;
          if (options.createdFrom !== undefined && createdAt < options.createdFrom) continue;
          if (options.createdTo !== undefined && createdAt >= options.createdTo) continue;
          const similarity = Math.max(0, 1 - hit.distance);
          if (similarity < RETRIEVAL_MIN_SIM) continue;
          const role = meta && meta["role"] === "assistant" ? "assistant" : "user";
          const subjects = Array.isArray(binding["subjectIds"]) ? binding["subjectIds"] as string[] : [];
          hits.push({
            id: hit.id,
            chatMessageId: meta && typeof meta["chatMessageId"] === "string" ? meta["chatMessageId"] : "",
            senderId: subjects[0] ?? "",
            role,
            text: rawText,
            createdAt,
            score: similarity,
          });
        }
      }
    } else {
      for (const row of this.rows) {
        if (row.kind !== "fact") continue;
        if (!row.embedding || row.embeddingModel !== this.embedder.model ||
            queryVec.length !== row.embedding.length) continue;
        pushHit(row, Math.max(0, cosine(queryVec, row.embedding)));
      }
    }
    hits.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
    const top = hits.slice(0, limit);
    if (traceEnabled()) {
      traceEvent("memory-recall", {
        query: text,
        scopeId: options.scopeId,
        beforeAt: options.beforeAt,
        limit,
        candidateCount: hits.length,
        returned: top.map((hit) => ({
          id: hit.id,
          chatMessageId: hit.chatMessageId,
          role: hit.role,
          text: hit.text.slice(0, 500),
          score: Number(hit.score.toFixed(4)),
        })),
      });
    }
    return top;
  }

  /**
   * 按重要性取事实（用于自我描述的涌现 / 行为调节的"在意话题"）。
   *
   * ★ 默认排除浏览见闻：她在意的是**他**的事，网络见闻不该参与
   *   行为概率调制（否则刷到的热点会改她的行为倾向）。
   */
  topByImportance(limit: number, sources: readonly string[] = ["user", "inference"], options: RecallOptions = {}): Fact[] {
    this.assertLoaded();
    const allowed = new Set(sources);
    const now = new Date();
    return [...this.rows]
      .filter(
        (row) =>
          row.kind === "fact" &&
          !row.supersededBy &&
          !row.archivedAt &&
          allowed.has(row.source) && this.eligible(row, options),
      )
      .sort((a, b) => b.importance * this.effectiveStrength(b, now) - a.importance * this.effectiveStrength(a, now))
      .slice(0, limit)
      .map((row) => this.rowToFact(row));
  }

  /**
   * 按 id 取当前 scope 下的活跃事实（用于当前话题的来源记忆）。
   * 只读、按 options 过滤 scope/source，不写激活。
   */
  getByIds(ids: readonly string[], options: RecallOptions = {}): Fact[] {
    this.assertLoaded();
    const wanted = new Set(ids);
    if (wanted.size === 0) return [];
    return this.rows
      .filter((row) => wanted.has(row.id) && row.kind === "fact" && this.eligible(row, options))
      .map((row) => this.rowToFact(row));
  }

  /**
   * 短时工作记忆文档。
   *
   * ★ 用独立的 working owner（WorkingMemoryStore）指向同一个 SurrealDB 时，
   *   它只是 owner 内的一条 kind="working" 记录；不会进入 facts/retrieve/遗忘。
   *   这样工作记忆和长期记忆共享数据库，但查询、语义检索、衰减完全分开。
   */
  async getWorkingDocument(id: string): Promise<unknown | null> {
    this.assertLoaded();
    if (this.isRemote) {
      // ★ 远程模式本地镜像恒空：直接按 id 读库（带缓存）。
      //   ★ 读失败必须抛出而不是返回 null——null 会被调用方当成"没有文档"，
      //     用迁移值/默认值覆盖真实工作记忆（12-31 审计：一次 20s 超时就清空 drives/virgoState）。
      if (this.remoteWorkingDocs.has(id)) return this.remoteWorkingDocs.get(id) ?? null;
      const repo = this.repository as unknown as {
        getTrace?(id: string): Promise<Record<string, unknown> | null>;
      };
      if (!repo.getTrace) return null;
      const data = await repo.getTrace(id);
      if (!data) return null;
      if (data["kind"] !== "working" || typeof data["meta"] !== "string") return null;
      try {
        const doc = JSON.parse(data["meta"]) as unknown;
        this.remoteWorkingDocs.set(id, doc);
        return doc;
      } catch (error) {
        logWarn("memory/working-document", error);
        return null;
      }
    }
    const row = this.rowById.get(id);
    if (!row || row.kind !== "working" || !row.meta) return null;
    try {
      return JSON.parse(row.meta) as unknown;
    } catch (error) {
      logWarn("memory/working-document", error);
      return null;
    }
  }

  async setWorkingDocument(id: string, value: unknown): Promise<void> {
    const payload = JSON.stringify(value);
    this.remoteWorkingDocs.set(id, value);
    if (typeof payload !== "string") {
      throw new Error("Working memory document must be JSON-serializable.");
    }
    await this.mutate((draft) => {
      const now = Date.now() / 1000;
      const row = draft.rows.find((candidate) => candidate.id === id && candidate.kind === "working");
      if (row) {
        row.meta = payload;
        row.updatedAt = now;
        return;
      }
      draft.insertRow({
        id,
        kind: "working",
        text: "working-memory",
        source: "working",
        confidence: 1,
        importance: 0.5,
        strength: 1,
        keywords: [],
        meta: payload,
        createdAt: now,
        updatedAt: now,
      });
    });
  }

  private rowToFact(row: Row): Fact {
    return {
      id: row.id,
      kind: row.kind,
      text: row.text,
      confidence: row.confidence,
      importance: row.importance,
      keywords: [...row.keywords],
      source: row.source as "user" | "inference" | "browse",
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      validFrom: row.validFrom == null ? null : toIso(row.validFrom),
      validTo: row.validTo == null ? null : toIso(row.validTo),
      supersededBy: row.supersededBy ?? undefined,
      revision: row.revision,
      strength: row.strength,
      valence: row.valence,
      intensity: row.intensity,
      accessCount: row.accessCount,
      embeddingModel: row.embeddingModel,
      stability: row.stability,
      binding: this.graph.binding(row.id),
    };
  }

  get facts(): Fact[] {
    this.assertLoaded();
    return this.rows
      .filter((row) => row.kind === "fact" && !row.supersededBy && !row.archivedAt)
      .map((row) => this.rowToFact(row));
  }

  // ------------------------------------------------------------ 遗忘

  /**
   * 归档已经很旧、且不重要的记忆。
   *
   * 见 docs/spec-subject.md：**归档而非删除**。
   * 归档 = 打 archived_at 标记：退出默认检索，但行还在，可查可救。
   */
  async applyForgetting(now: Date): Promise<number> {
    const stamp = now.getTime() / 1000;
    if (!Number.isFinite(stamp)) throw new Error("Invalid forgetting time");
    if (this.isRemote) {
      // 远程：只拉轻字段候选（时间有界），逐条算衰减，归档走集合 UPDATE（单字段），
      // ★ 不再逐批 fetch 整条记录（含向量）再整条回写——旧路径每 64 条一轮
      //   fetch+getRevision+commit，向量 30KB/条在网络上白跑两趟，还放大写放大。
      const repo = this.repository as unknown as {
        forgetCandidates(now: number, lookbackSec: number): Promise<Array<{ id: string; strength: number; stability: number; strengthAt: number | null; updatedAt: number; source: string }>>;
        archiveTraces(ids: readonly string[], stamp: number, expectedRevision: number): Promise<number>;
      };
      const candidates = await repo.forgetCandidates(stamp, 86400);
      const toArchive: string[] = [];
      for (const c of candidates) {
        // ★ 衰减锚点是 strengthAt（回想强化更新它）；此前用 updatedAt 导致
        //   强化过的记忆仍从创建时刻衰减、按原计划被归档。
        const anchorSec = c.strengthAt ?? c.updatedAt;
        const days = Math.max(0, (stamp - anchorSec) / 86400);
        const effective = Math.max(0, Math.min(1, c.strength * Math.pow(2, -days / (c.stability || 30))));
        if (effective < 0.02) toArchive.push(c.id);
      }
      if (toArchive.length === 0) return 0;
      let revision = await this.repository.getRevision?.() ?? 0;
      try {
        await repo.archiveTraces(toArchive, stamp, revision);
      } catch (error) {
        // 冲突（与并发写者撞车）：重载 revision 后重试一次；UPDATE 单字段幂等，重放安全。
        if (!(error instanceof MemoryConflictError)) throw error;
        revision = await this.repository.getRevision?.() ?? 0;
        await repo.archiveTraces(toArchive, stamp, revision);
      }
      return toArchive.length;
    }
    // 每次只归档一小批：历史上全量聊天重建后可能有大量旧消息同时过期，
    // 一次 commit 会带着每条记录的完整向量，容易超过 SurrealDB 单次 RPC 请求体上限，
    // 导致启动即失败并反复重启。分批后单次提交有界，失败的只是这一小批。
    let archived = 0;
    for (;;) {
      const batch = await this.mutate((draft) => {
        let count = 0;
        for (const row of draft.rows) {
          if (count >= 64) break;
          if (!["fact", "image", "image-detail", "image-element"].includes(row.kind) || row.archivedAt) continue;
          // ★ 出厂记忆（人格协议，source=canonical）豁免寿命归档：人格基底不遗忘。
          //   手动 /forget 仍可用于纠正记错的内容（豁免只针对时间衰减）。
          if (row.source === "canonical") continue;
          if (draft.effectiveStrength(row, new Date(stamp * 1000)) < 0.02) {
            row.archivedAt = stamp;
            count++;
          }
        }
        return count;
      });
      archived += batch;
      if (batch < 64) break;
    }
    return archived;
  }

  get factCount(): number {
    if (this.isRemote) return Math.max(0, this.cachedFactCount);
    return this.rows.filter(
      (row) => row.kind === "fact" && !row.supersededBy && !row.archivedAt,
    ).length;
  }

  // ------------------------------------------------------------ 向量后台任务

  /**
   * 云端 embedder 的写后补算。
   *
   * 行先落库（embedding 为空），再串成一条链批量补算 ——
   * 失败不阻塞聊天，下次触发（新写入 / load / flushEmbeddings）再补。
   */
  private queueEmbed(ids: readonly string[]): void {
    if (!ids.length) return;
    if (this.isRemote) {
      // ★ 远程模式本地没有 rows，embedIds 是空操作——新事实的向量只能由回填循环补。
      //   每次写入走排期器（冷却 + 空闲等待统一生效），不再立即开跑——
      //   立即触发会绕过批间冷却，多轮聊天 = 连续打嵌入服务（12-29 事故同款）。
      this.scheduleNextBackfill();
      return;
    }
    // Always handle background rejection immediately. flushEmbeddings surfaces it to the owner.
    this.embedChain = this.embedChain.then(() => this.embedIds([...ids])).catch((error: unknown) => {
      if (!this.embeddingError) {
        this.embeddingError = error;
        logError("memory/embedChain", error);
      }
    });
  }

  private async embedIds(ids: string[]): Promise<void> {
    const wanted = new Set(ids);
    const pending = this.rows.filter((row) => wanted.has(row.id) &&
      ["fact", "image-detail"].includes(row.kind) && !row.archivedAt && !row.supersededBy &&
      (!row.embedding || row.embeddingModel !== this.embedder.model));
    for (let i = 0; i < pending.length; i += EMBED_BATCH_LIMIT) {
      const batch = pending.slice(i, i + EMBED_BATCH_LIMIT).map((row) => ({ id: row.id, text: row.text }));
      // Do not swallow encoder failures: a missing vector is a real failure and must
      // surface through flushEmbeddings() instead of silently degrading retrieval.
      const vectors = await this.embedder.embed(batch.map((row) => row.text));
      if (vectors.length !== batch.length) {
        throw new Error(`Embedding returned ${vectors.length} vectors for ${batch.length} memories`);
      }
      await this.mutate((draft) => {
        for (let k = 0; k < batch.length; k++) {
          const input = batch[k]!;
          const row = draft.rows.find((candidate) => candidate.id === input.id);
          const vector = vectors[k];
          if (!vector || !row || row.text !== input.text || row.archivedAt || row.supersededBy) continue;
          if (row.embedding && row.embeddingModel === draft.embedder.model) continue;
          draft.setVector(row, vector);
          if (row.kind === "fact") draft.linkFactToImagesDraft(row.id);
        }
      });
    }
  }

  private reindexMissing(): void {
    this.assertLoaded();
    // 每次只补一批（最多 EMBED_BATCH_LIMIT 条）：换模型后历史行会分批重算，
    // 单次 flush/响应只多等一批，不会把整库重嵌入卡在一次聊天上。
    const missing = this.rows.filter((row) => ["fact", "image-detail"].includes(row.kind) &&
      !row.archivedAt && !row.supersededBy && (!row.embedding || row.embeddingModel !== this.embedder.model)).map((row) => row.id);
    this.queueEmbed(missing.slice(0, EMBED_BATCH_LIMIT));
    this.warnMissingImageVectors();
  }

  /** 缺失图向量不会被文字补算队列悄悄替换；原始图片重算需另行确认。 */
  private warnMissingImageVectors(): void {
    const missing = this.rows.filter(
      (row) => row.kind === "image" && !row.embedding && !row.archivedAt,
    ).length;
    if (missing === 0) return;
    warnOnce(
      `[memory] ${missing} 条图像记忆没有图向量；当前不自动读取原图重算。\n` +
        "  这些图像记忆不会参与语义检索，直到重新计算出图向量（不再使用文字兜底）。",
    );
  }

  /** 等所有在途的向量补算落地（会话退出前调用，别让新记忆丢向量） */
  async flushEmbeddings(): Promise<void> {
    await this.mutationChain;
    if (!this.embeddingError && !this.writeBlocked) this.reindexMissing();
    await this.embedChain;
    await this.mutationChain;
    if (this.embeddingError) {
      const error = this.embeddingError;
      this.embeddingError = null;
      // ★ 远程模式的 embeddingError 几乎都来自后台回填（嵌入 API 故障/限流/密钥失效）：
      //   失败即停已记日志，不得让每轮聊天的 flush 都抛同一个外部错误——
      //   否则嵌入 key 失效期间每发一条消息就失败一次（12-31 实测 401 连发）。
      //   本地（测试替身）保留显式失败契约。
      if (!this.isRemote) throw error;
      logWarn("memory/embed-backfill-surfaced", error);
    }
    // mutationChain keeps running after failures; draining it alone is not proof of persistence.
    // A caught direct commit failure remains unconfirmed even when no vectors need writing.
    if (this.writeBlocked) throw new Error("Memory commit is unconfirmed; refresh/reconcile before confirming persistence.");
  }

  saveFacts(): void {
    // 兼容旧调用：每次异步 mutation 已经持久化，这里无需整文件回写。
    // （向量补算的落盘用 flushEmbeddings，由会话退出路径负责。）
  }
}
