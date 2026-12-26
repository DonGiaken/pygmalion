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

import { logWarn } from "../shared/log.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { traceEvent } from "../shared/llm.ts";
import { PROJECT_ROOT } from "../shared/paths.ts";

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

const ELEMENTS_PROMPT = readFileSync(
  join(PROJECT_ROOT, "prompts", "vision-elements.md"),
  "utf8",
);

// ---------------------------------------------------------------- 调用

/** 通用视觉调用：system prompt + 图 → 原始文本输出。失败返回 null。 */
async function requestVision(
  cfg: VisionConfig,
  systemPrompt: string,
  imageBase64: string,
  mime: string,
  traceKind: string,
): Promise<string | null> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = {
    model: cfg.model,
    temperature: 0.3,
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          { type: "text", text: "这是他刚发给你的图：" },
          { type: "image_url", image_url: { url: `data:${mime};base64,${imageBase64}` } },
        ],
      },
    ],
  };

  // ★ 日志只记字节数，图像本体绝不落盘
  traceEvent(`${traceKind}-req`, { url, model: cfg.model, imageBytes: imageBase64.length });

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
      const errBody = await response.text().catch((error) => { logWarn("vision/errorBody", error); return ""; });
      traceEvent(`${traceKind}-err`, {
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
    return raw;
  } catch (error) {
    traceEvent(`${traceKind}-err`, { error: (error as Error).message });
    return null;
  }
}

/**
 * 一张图 → 概念清单。任何失败（网络 / HTTP / 解析）都返回 null，
 * 解析失败时会尝试把原文当 caption 兜底（比彻底放弃好）。
 */
export async function describeImage(
  cfg: VisionConfig,
  imageBase64: string,
  mime = "image/jpeg",
): Promise<ImageConcepts | null> {
  const raw = await requestVision(cfg, PROMPT, imageBase64, mime, "vision");
  if (raw === null) return null;
  const concepts = parseConcepts(raw);
  traceEvent("vision-res", {
    objects: concepts.objects.length,
    palette: concepts.palette.length,
    caption: concepts.caption.slice(0, 80),
  });
  return concepts;
}

// ---------------------------------------------------------------- 要素检测

export interface ElementBox {
  /** 最短实词：男人 / 耳机 / 建筑 / 猫 */
  label: string;
  /** 外接矩形，归一化 0–1000（左上角原点） */
  box: [number, number, number, number];
  /** 显著度 0–1（面积占比 + 主题相关性） */
  weight: number;
}

/**
 * 一张图 → 主要要素 + 包围框（docs/feature-image-memory.md §11）。
 * 失败返回 []（要素层是增强，不是必需）。
 */
export async function detectElements(
  cfg: VisionConfig,
  imageBase64: string,
  mime = "image/jpeg",
): Promise<ElementBox[]> {
  const raw = await requestVision(cfg, ELEMENTS_PROMPT, imageBase64, mime, "elements");
  if (raw === null) return [];
  const elements = parseElements(raw);
  traceEvent("elements-res", { n: elements.length });
  return elements;
}

/** 从模型输出抠要素数组；坏输出 = 空。上限 8（人多优先，prompt 已约束 8） */
export function parseElements(raw: string): ElementBox[] {
  const cleaned = raw.trim();
  const candidates: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(cleaned)?.[1];
  if (fence) candidates.push(fence.trim());
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start >= 0 && end > start) candidates.push(cleaned.slice(start, end + 1));
  candidates.push(cleaned);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!Array.isArray(parsed)) continue;
      const out: ElementBox[] = [];
      for (const item of parsed) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        const label = typeof record["label"] === "string" ? record["label"].trim().slice(0, 40) : "";
        const box = Array.isArray(record["box"]) ? record["box"] : null;
        if (!label || !box || box.length < 4) continue;
        const nums: number[] = [];
        let ok = true;
        for (let i = 0; i < 4; i++) {
          const v = box[i];
          if (typeof v !== "number" || Number.isNaN(v)) {
            ok = false;
            break;
          }
          nums.push(Math.max(0, Math.min(1000, v)));
        }
        if (!ok) continue;
        const x1 = nums[0]!;
        const y1 = nums[1]!;
        const x2 = nums[2]!;
        const y2 = nums[3]!;
        // 面积过小的框（<1% 画幅）多半是噪声，跳过
        if ((x2 - x1) * (y2 - y1) < 1000) continue;
        const weight = typeof record["weight"] === "number" && !Number.isNaN(record["weight"])
          ? Math.max(0, Math.min(1, record["weight"]))
          : 0.5;
        out.push({ label, box: [x1, y1, x2, y2], weight });
      }
      return out.slice(0, 8);
    } catch (error) {
      logWarn("vision/elements-candidate", error);
      /* 试下一个候选 */
    }
  }
  return [];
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
    } catch (error) {
      logWarn("vision/concepts-candidate", error);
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
