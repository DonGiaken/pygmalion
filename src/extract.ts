/**
 * Optional initial-strength annotation. Conversation persistence is deterministic
 * and happens before this model is called; the model has no save/no-save decision.
 * Legacy extraction parsing remains available for offline semantic corpus tools.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { chat, type LlmConfig } from "./llm.ts";
import { nowLine } from "./prompt.ts";
import type { NewFactInput } from "./memory.ts";
import { PROJECT_ROOT } from "./paths.ts";

export interface ExtractionResult {
  facts: NewFactInput[];
  moodDelta: number;
}

const EMPTY: ExtractionResult = { facts: [], moodDelta: 0 };

/** 从可能带 markdown 围栏或前后废话的输出里抠出 JSON */
export function parseJsonLoose(raw: string): unknown {
  const trimmed = raw.trim();

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced?.[1] ?? trimmed).trim();

  try {
    return JSON.parse(candidate);
  } catch {
    // 退一步：找第一个 { 到最后一个 }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function coerceExtraction(parsed: unknown): ExtractionResult {
  if (typeof parsed !== "object" || parsed === null) return EMPTY;
  const root = parsed as Record<string, unknown>;

  const rawFacts = Array.isArray(root["facts"]) ? root["facts"] : [];
  const facts: NewFactInput[] = [];

  for (const item of rawFacts) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const text = typeof record["text"] === "string" ? record["text"].trim() : "";
    if (!text) continue;

    const keywords = Array.isArray(record["keywords"])
      ? record["keywords"].filter((k): k is string => typeof k === "string").slice(0, 6)
      : [];

    facts.push({
      text,
      confidence: clampNumber(record["confidence"], 0, 1, 0.6),
      importance: clampNumber(record["importance"], 0, 1, 0.4),
      keywords,
    });
  }

  return {
    facts,
    moodDelta: clampNumber(root["moodDelta"], -0.3, 0.3, 0),
  };
}

export const MIN_INITIAL_STRENGTH = 0.05;
export const DEFAULT_INITIAL_STRENGTH = 0.3;

export interface InitialStrengthRating {
  initialStrength: number;
  moodDelta: number;
  failed?: boolean;
}

/** Malformed output is a default annotation, never an instruction to omit a message. */
export function coerceInitialStrength(parsed: unknown): InitialStrengthRating {
  const root = typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {};
  const valid = typeof root["initialStrength"] === "number" && Number.isFinite(root["initialStrength"]);
  return {
    initialStrength: valid
      ? Math.max(MIN_INITIAL_STRENGTH, Math.min(1, root["initialStrength"] as number))
      : DEFAULT_INITIAL_STRENGTH,
    moodDelta: valid && typeof root["moodDelta"] === "number" && Number.isFinite(root["moodDelta"])
      ? Math.max(-0.3, Math.min(0.3, root["moodDelta"] as number)) : 0,
    ...(!valid ? { failed: true } : {}),
  };
}

export class Extractor {
  /** Failed or malformed optional annotations (diagnostic only). */
  failures = 0;

  llm: LlmConfig;
  prompt: string;

  constructor(llm: LlmConfig) {
    this.llm = llm;
    this.prompt = readFileSync(join(PROJECT_ROOT, "prompts", "extract.md"), "utf8");
  }

  /** One optional model annotation per newly persisted utterance, no duplicate generation. */
  async rateInitialStrength(text: string, role: "user" | "assistant", now?: Date): Promise<InitialStrengthRating> {
    try {
      const raw = await chat(this.llm, [
        { role: "system", content: `${nowLine(now ?? new Date())}\n\n${this.prompt}` },
        { role: "user", content: JSON.stringify({ role, text }) },
      ], { temperature: 0 });
      const rating = coerceInitialStrength(parseJsonLoose(raw));
      if (rating.failed) this.failures++;
      return rating;
    } catch {
      this.failures++;
      return { initialStrength: DEFAULT_INITIAL_STRENGTH, moodDelta: 0, failed: true };
    }
  }

}

/**
 * 生成她的自我描述。
 *
 * 见 prompts/self-narrative.md —— 这是"印象涌现为自我认知"的实现。
 * 只在会话结束时跑一次，不必每轮都算。
 */
export async function generateSelfNarrative(
  llm: LlmConfig,
  inputs: {
    personaText: string;
    facts: readonly string[];
    affectText: string;
    now?: Date;
  },
): Promise<string | null> {
  const prompt = readFileSync(
    join(PROJECT_ROOT, "prompts", "self-narrative.md"),
    "utf8",
  );
  const withTime = `${nowLine(inputs.now ?? new Date())}\n\n${prompt}`;

  const payload = [
    "## 她的人格",
    inputs.personaText.slice(0, 1500),
    "",
    "## 她记得的关于用户的事",
    inputs.facts.length ? inputs.facts.map((f) => `- ${f}`).join("\n") : "（还不多）",
    "",
    "## 她当前的状态",
    inputs.affectText,
  ].join("\n");

  try {
    const raw = await chat(
      llm,
      [
        { role: "system", content: withTime },
        { role: "user", content: payload },
      ],
      { temperature: 1.0 },
    );
    const text = raw.trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}
