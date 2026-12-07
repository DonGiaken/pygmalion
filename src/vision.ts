/**
 * 视觉理解客户端 —— 把图转成结构化"概念清单"。
 *
 * 设计依据（docs/feature-image-memory.md §2）：
 *   图 → 向量（embed.ts 的 embedImages）负责"记住和找到"；
 *   图 → 概念清单（本文件）负责"重述和重绘" —— 向量不可读、不能当生成 prompt，
 *   所以概念清单是编码的必产件，且必须在原图丢弃前产出。
 *
 * ★ 抓包日志绝不落图：只记字节数与概念摘要。
 * ★ 失败返回 null：上层降级为"她看到了，但说不清"，永不阻塞聊天。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { traceEvent } from "./llm.ts";
import { PROJECT_ROOT } from "./paths.ts";

// ---------------------------------------------------------------- 类型与配置

export interface ImageConcepts {
  /** 画面里的主要人和物（每项一个短词，最多 6） */
  objects: string[];
  /** 主色调（每项一个词，最多 5） */
  palette: string[];
  /** 一句话氛围 */
  mood: string;
  /** 一句话布局 */
  composition: string;
  /** 第一人称核心印象句（带主语："他给我看过一张照片，……"） */
  caption: string;
}

export interface VisionConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** VISION_* 三者齐全才启用视觉理解；缺一 = 该能力关闭，走降级 */
export function readVisionConfig(): VisionConfig | null {
  const baseUrl = process.env["VISION_BASE_URL"];
  const apiKey = process.env["VISION_API_KEY"];
  const model = process.env["VISION_MODEL"];
  if (!baseUrl || !apiKey || !model) return null;
  return { baseUrl, apiKey, model };
}

export function imageMime(ext: string): string | null {
  switch (ext.toLowerCase().replace(/^\./, "")) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    default:
      return null;
  }
}

const PROMPT = readFileSync(
  join(PROJECT_ROOT, "prompts", "vision-concepts.md"),
  "utf8",
);

// ---------------------------------------------------------------- 调用

/**
 * 一张图 → 概念清单。任何失败（网络 / HTTP / 解析）都返回 null，
 * 解析失败时会尝试把原文当 caption 兜底（比彻底放弃好）。
 */
export async function describeImage(
  cfg: VisionConfig,
  imageBase64: string,
  mime = "image/jpeg",
): Promise<ImageConcepts | null> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = {
    model: cfg.model,
    temperature: 0.3,
    messages: [
      { role: "system", content: PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: "这是他刚发给你的图：" },
          { type: "image_url", image_url: { url: `data:${mime};base64,${imageBase64}` } },
        ],
      },
    ],
  };

  // ★ 日志只记字节数与摘要，图像本体绝不落盘
  traceEvent("vision-req", { url, model: cfg.model, imageBytes: imageBase64.length });

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      // 视觉调用慢：放宽到 60s，超时同样走降级
      signal: AbortSignal.timeout(60_000),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      traceEvent("vision-err", {
        status: response.status,
        detail: errBody.slice(0, 300),
      });
      return null;
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const raw = data.choices?.[0]?.message?.content ?? "";
    if (!raw.trim()) return null;

    const concepts = parseConcepts(raw);
    traceEvent("vision-res", {
      objects: concepts.objects.length,
      palette: concepts.palette.length,
      caption: concepts.caption.slice(0, 80),
    });
    return concepts;
  } catch (error) {
    traceEvent("vision-err", { error: (error as Error).message });
    return null;
  }
}

// ---------------------------------------------------------------- 解析

/** 从模型输出里抠 JSON（容忍代码块围栏、前后废话），失败退化为纯文本 caption */
export function parseConcepts(raw: string): ImageConcepts {
  const cleaned = raw.trim();

  const candidates: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(cleaned)?.[1];
  if (fence) candidates.push(fence.trim());
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    candidates.push(cleaned.slice(start, end + 1));
  }
  candidates.push(cleaned);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const objects = stringList(parsed["objects"], 6);
      const palette = stringList(parsed["palette"], 5);
      const mood = str(parsed["mood"]);
      const composition = str(parsed["composition"]);
      const caption = str(parsed["caption"]);
      if (caption) {
        return { objects, palette, mood, composition, caption };
      }
    } catch {
      // 这个候选不是合法 JSON，试下一个
    }
  }

  // 全失败：把原文当 caption 兜底（去掉围栏与空白，截断）
  const fallback = cleaned
    .replace(/```(?:json)?/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return {
    objects: [],
    palette: [],
    mood: "",
    composition: "",
    caption: fallback || "他给我看过一张照片",
  };
}

function stringList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= cap) break;
  }
  return out;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
