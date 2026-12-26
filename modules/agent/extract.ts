/**
 * Optional initial-strength annotation. Conversation persistence is deterministic
 * and happens before this model is called; the model has no save/no-save decision.
 * Legacy extraction parsing remains available for offline semantic corpus tools.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { chat, type LlmConfig } from "../shared/llm.ts";
import { nowLine, renderPronoun } from "./prompt.ts";
import type { NewFactInput } from "./memory.ts";
import { PROJECT_ROOT } from "../shared/paths.ts";
import type { ChatState } from "./chat-state.ts";
import { logWarn } from "../shared/log.ts";

export interface ExtractionResult {
  facts: NewFactInput[];
  moodDelta: number;
}

const EMPTY: ExtractionResult = { facts: [], moodDelta: 0 };

/** 实时事实提炼的输出：新事实 + 需要结束有效期的旧事实 id。 */
export interface FactExtractionResult {
  facts: NewFactInput[];
  invalidates: Array<{ id: string; validTo: number }>;
}

const EMPTY_FACT_EXTRACTION: FactExtractionResult = { facts: [], invalidates: [] };

/** 从可能带 markdown 围栏或前后废话的输出里抠出 JSON */
export function parseJsonLoose(raw: string): unknown {
  const trimmed = raw.trim();

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced?.[1] ?? trimmed).trim();

  try {
    return JSON.parse(candidate);
  } catch (error) {
    logWarn("extract/parseJsonLoose", error);
    // 退一步：找第一个 { 到最后一个 }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch (error) {
      logWarn("extract/parseJsonLoose", error);
      return null;
    }
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 解析 LLM 给出的 ISO 时间；只接受"日期"或"日期时间"，失败返回 null。 */
export function parseTemporalValue(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  // 纯日期按东八区当天零点解释（与 tz.ts 的时区口径一致）
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? Date.parse(`${text}T00:00:00+08:00`)
    : Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** 事实主语：host 是「他」，guest 是显示名；模型偶尔会写第一人称，这里兜底改写。 */
function ensureUserSubject(text: string, subject = "他"): string {
  const trimmed = text.trim();
  if (/^我/.test(trimmed)) return `${subject}${trimmed.slice(1)}`;
  if (subject !== "他" && /^他/.test(trimmed)) return `${subject}${trimmed.slice(1)}`;
  if (/^(他|她|用户|对方|他们)/.test(trimmed)) return trimmed;
  if (subject !== "他" && trimmed.startsWith(subject)) return trimmed;
  return `${subject}${trimmed}`;
}

/**
 * 实时事实提炼结果解析。
 *
 * anchorSec = 这句话发生的时间（epoch 秒）。tense 只用于补全缺失的端点：
 *   past    → validTo 默认不晚于这句话发生的时间
 *   present → validFrom 默认为这句话发生的时间
 * 明确给出的日期优先，不凭猜测发明日期。
 */
export function coerceFactExtraction(
  parsed: unknown,
  anchorSec?: number,
  subject = "他",
): FactExtractionResult {
  if (typeof parsed !== "object" || parsed === null) return EMPTY_FACT_EXTRACTION;
  const root = parsed as Record<string, unknown>;
  const rawFacts = Array.isArray(root["facts"]) ? root["facts"] : [];
  const facts: NewFactInput[] = [];

  for (const item of rawFacts) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const rawText = typeof record["text"] === "string" ? record["text"].trim() : "";
    if (!rawText) continue;

    const keywords = Array.isArray(record["keywords"])
      ? record["keywords"].filter((k): k is string => typeof k === "string").slice(0, 6)
      : [];
    const tense = typeof record["tense"] === "string" ? record["tense"] : "unknown";
    let validFrom = parseTemporalValue(record["validFrom"]);
    let validTo = parseTemporalValue(record["validTo"]);

    if (anchorSec !== undefined && Number.isFinite(anchorSec)) {
      // "过去的事"至少在这句话发生时就未必成立；"现在的事"从这句话起成立。
      if (tense === "past" && validTo == null) validTo = anchorSec;
      if (tense === "present" && validFrom == null) validFrom = anchorSec;
    }
    // 倒挂或零长度区间不接受：至少保留"它已经结束"这个信息。
    if (validFrom != null && validTo != null && validFrom >= validTo) validFrom = null;

    facts.push({
      text: ensureUserSubject(rawText, subject),
      confidence: clampNumber(record["confidence"], 0, 1, 0.6),
      importance: clampNumber(record["importance"], 0, 1, 0.4),
      keywords,
      validFrom,
      validTo,
    });
  }

  const rawInvalidates = Array.isArray(root["invalidates"]) ? root["invalidates"] : [];
  const invalidates: FactExtractionResult["invalidates"] = [];
  const seen = new Set<string>();
  for (const item of rawInvalidates) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const id = typeof record["id"] === "string" ? record["id"].trim() : "";
    if (!id || seen.has(id)) continue;
    const validTo = parseTemporalValue(record["validTo"]) ??
      (anchorSec !== undefined && Number.isFinite(anchorSec) ? anchorSec : null);
    if (validTo == null) continue;
    seen.add(id);
    invalidates.push({ id, validTo });
  }

  return { facts, invalidates };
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
  factPrompt: string;
  chatStatePrompt: string;

  constructor(llm: LlmConfig, pronoun: string = "她") {
    this.llm = llm;
    this.prompt = renderPronoun(readFileSync(join(PROJECT_ROOT, "prompts", "extract.md"), "utf8"), pronoun);
    this.factPrompt = readFileSync(join(PROJECT_ROOT, "prompts", "fact-extract.md"), "utf8");
    this.chatStatePrompt = renderPronoun(readFileSync(join(PROJECT_ROOT, "prompts", "chat-state.md"), "utf8"), pronoun);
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
    } catch (error) {
      logWarn("extract/rateInitialStrength", error);
      this.failures++;
      return { initialStrength: DEFAULT_INITIAL_STRENGTH, moodDelta: 0, failed: true };
    }
  }

  /**
   * 从用户这句话提炼事实。
   *
   * ★ 调用时机：**回想之后**（见 session 的 extractFactsAfterRecall）。
   *   输入里的 recalled 是这轮已经检索出来的旧事实，只用来判断
   *   "用户是否明确说某件旧事已经结束"，以及补全时间参照。
   *   解析失败或模型调用失败都只是"这轮没有提炼出东西"，不阻塞对话。
   */
  async extractFacts(input: {
    text: string;
    occurredAt: Date;
    recalled?: ReadonlyArray<{ id: string; text: string }>;
    /** 当前联系人的称呼：host 用「他」，guest 用显示名。 */
    subject?: string;
  }): Promise<FactExtractionResult> {
    const anchorSec = Math.floor(input.occurredAt.getTime() / 1000);
    const subject = input.subject?.trim() || "他";
    try {
      const raw = await chat(this.llm, [
        { role: "system", content: `${nowLine(input.occurredAt)}\n\n${this.factPrompt.replaceAll("{{contact}}", subject)}` },
        {
          role: "user",
          content: JSON.stringify({
            now: input.occurredAt.toISOString(),
            role: "user",
            text: input.text,
            recalled: (input.recalled ?? []).slice(0, 12),
          }),
        },
      ], { temperature: 0 });
      const parsed = parseJsonLoose(raw);
      if (parsed === null) {
        this.failures++;
        return EMPTY_FACT_EXTRACTION;
      }
      return coerceFactExtraction(parsed, anchorSec, subject);
    } catch (error) {
      logWarn("extract/extractFacts", error);
      this.failures++;
      return EMPTY_FACT_EXTRACTION;
    }
  }

  /**
   * 更新当前聊天状态（话题、未完成线索、短期语气/长度、新话题种子）。
   *
   * ★ 在回复之后调用：它需要看到这一轮双方说了什么。
   *   模型失败/输出不合法返回 null，调用方保留旧状态 —— 缓存坏了不该拖垮对话。
   */
  async updateChatState(input: {
    now: Date;
    conversationId: string;
    previous: ChatState;
    userText: string;
    assistantText: string;
    recalled?: ReadonlyArray<{ id: string; text: string }>;
    thoughts?: readonly string[];
  }): Promise<Record<string, unknown> | null> {
    try {
      const raw = await chat(this.llm, [
        { role: "system", content: `${nowLine(input.now)}\n\n${this.chatStatePrompt}` },
        {
          role: "user",
          content: JSON.stringify({
            now: input.now.toISOString(),
            conversationId: input.conversationId,
            previous: {
              topics: input.previous.topics,
              tone: input.previous.tone,
              lengthBias: input.previous.lengthBias,
            },
            userText: input.userText,
            assistantText: input.assistantText,
            recalled: (input.recalled ?? []).slice(0, 12),
            thoughts: (input.thoughts ?? []).slice(0, 3),
            existingSeeds: input.previous.pendingTopicSeeds.map((seed) => seed.text).slice(0, 5),
          }),
        },
      ], { temperature: 0 });
      const parsed = parseJsonLoose(raw);
      return typeof parsed === "object" && parsed !== null
        ? parsed as Record<string, unknown>
        : null;
    } catch (error) {
      logWarn("extract/updateChatState", error);
      this.failures++;
      return null;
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
    /** 人格代词（她/他/TA）；缺省按「她」 */
    pronoun?: string;
  },
): Promise<string | null> {
  const pronoun = inputs.pronoun ?? "她";
  const prompt = renderPronoun(
    readFileSync(join(PROJECT_ROOT, "prompts", "self-narrative.md"), "utf8"),
    pronoun,
  );
  const withTime = `${nowLine(inputs.now ?? new Date())}\n\n${prompt}`;

  const payload = [
    `## ${pronoun}的人格`,
    inputs.personaText.slice(0, 1500),
    "",
    `## ${pronoun}记得的关于用户的事`,
    inputs.facts.length ? inputs.facts.map((f) => `- ${f}`).join("\n") : "（还不多）",
    "",
    `## ${pronoun}当前的状态`,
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
  } catch (error) {
    logWarn("extract/generateSelfNarrative", error);
    return null;
  }
}
