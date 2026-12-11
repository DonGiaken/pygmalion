/**
 * 记忆写回管线。
 *
 * 见 docs/spec-subject.md §1.4 与 docs/feature-social-browsing.md §3.2：
 *   ★ 不让主对话模型直接写记忆 —— 那会把闲聊里的无关内容也记成事实。
 *     用一个**独立的、低频的抽取步骤**（同模型、不同 prompt）。
 *
 * 见 docs/spec-subject.md：
 *   - 抽取**不得**写入人格（外部/对话只影响状态与记忆）
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { chat, type ChatMessage, type LlmConfig } from "./llm.ts";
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

export class Extractor {
  /** 两次都失败才计数（诊断用） */
  failures = 0;

  llm: LlmConfig;
  prompt: string;

  constructor(llm: LlmConfig) {
    this.llm = llm;
    this.prompt = readFileSync(join(PROJECT_ROOT, "prompts", "extract.md"), "utf8");
  }

  /**
   * 抽取一轮对话。
   * 失败时返回空结果 —— 抽不到不该打断聊天。
   */
  async extract(userText: string, agentText: string, now?: Date): Promise<ExtractionResult> {
    const messages: ChatMessage[] = [
      { role: "system", content: `${nowLine(now ?? new Date())}\n\n${this.prompt}` },
      {
        role: "user",
        content: `用户：${userText}\n\n她：${agentText}`,
      },
    ];

    // ★ 重试一次再放弃。
    //   原来一次失败就返回 EMPTY，等于永久丢掉这段记忆 ——
    //   对陪伴产品来说，丢一次记忆比多花一次请求贵得多。
    //   实测冒烟测试偶发「抽取到 3 条事实，实际 2 条」就是这里吞掉的。
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await chat(this.llm, messages, { temperature: 0 });
        return coerceExtraction(parseJsonLoose(raw));
      } catch {
        if (attempt === 1) {
          this.failures += 1;
          return EMPTY;
        }
      }
    }
    return EMPTY;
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
