/**
 * 文生图客户端 —— 回想时把"存活概念"重绘成图。
 *
 * 设计依据（docs/feature-image-memory.md §5）：
 *   记忆本体是向量，重绘的原料是概念清单；生成模型完全可插拔 ——
 *   换模型 = 换"画风"，记忆不受影响。GEN_* 未配置 = 只文字回想。
 *
 * ★ 生成图不是原图，是"她的记忆"（细节衰减后会自动变简单/失真）。
 */

import { logWarn } from "../shared/log.ts";
import { traceEvent } from "../shared/llm.ts";

// ---------------------------------------------------------------- 类型与配置

export interface GenConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** GEN_* 三者齐全才启用文生图；缺一 = 回想只出文字 */
export function readGenConfig(): GenConfig | null {
  const baseUrl = process.env["GEN_BASE_URL"];
  const apiKey = process.env["GEN_API_KEY"];
  const model = process.env["GEN_MODEL"];
  if (!baseUrl || !apiKey || !model) return null;
  return { baseUrl, apiKey, model };
}

export interface GeneratedImage {
  /** OpenAI 兼容的 /images/generations 返回 base64 或 url 二选一 */
  b64: string | null;
  url: string | null;
  revisedPrompt?: string;
}

// ---------------------------------------------------------------- 回想 prompt

/**
 * 由"还活着的"记忆拼出重绘 prompt。
 * 概念衰减后 details 变少 → prompt 变简 → 生成的图自动失真（人脑式回想）。
 */
export function buildRecallPrompt(
  caption: string,
  details: readonly string[],
  meta: Record<string, unknown> | null,
): string {
  const subject = caption
    .replace(/^他给我看过一张照片[，,]\s*/, "")
    .trim();
  const bits: string[] = [];
  if (subject) bits.push(subject);
  if (details.length > 0) bits.push(details.join("、"));
  const composition =
    typeof meta?.["composition"] === "string" ? meta["composition"].trim() : "";
  if (composition) bits.push(composition);
  const mood = typeof meta?.["mood"] === "string" ? meta["mood"].trim() : "";
  if (mood) bits.push(`${mood}的氛围`);
  return `一张照片，${bits.join("，")}。柔和自然光，写实摄影风格。`;
}

// ---------------------------------------------------------------- 调用

/**
 * 一次文生图。任何失败返回 null（上层降级为只文字回想）。
 * 生成耗时较长（可达分钟级），超时 120s。
 */
export async function generateImage(
  cfg: GenConfig,
  prompt: string,
  size = "1024x1024",
): Promise<GeneratedImage | null> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/images/generations`;
  traceEvent("gen-req", { url, model: cfg.model, prompt });

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ model: cfg.model, prompt, size, n: 1 }),
      signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
      const errBody = await response.text().catch((error) => { logWarn("gen/errorBody", error); return ""; });
      traceEvent("gen-err", {
        status: response.status,
        detail: errBody.slice(0, 300),
      });
      return null;
    }

    const data = (await response.json()) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    };
    const item = data.data?.[0];
    if (!item || (!item.b64_json && !item.url)) return null;

    traceEvent("gen-res", { hasB64: !!item.b64_json, hasUrl: !!item.url });
    return {
      b64: item.b64_json ?? null,
      url: item.url ?? null,
      revisedPrompt: item.revised_prompt,
    };
  } catch (error) {
    traceEvent("gen-err", { error: (error as Error).message });
    return null;
  }
}
