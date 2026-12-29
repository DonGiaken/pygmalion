/**
 * Runtime translator: human question -> validated memory retrieval conditions.
 *
 * The model never writes SQL. It only supplies a semantic query, an optional
 * absolute time range and a whitelist of sources; the repository compiles
 * those into fixed parameterized SurrealQL. This is a runtime LLM call, not an
 * agent skill (skills are instructions for the coding agent).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseJsonLoose, parseTemporalValue } from "./extract.ts";
import { chat, traceEvent, type LlmConfig } from "../shared/llm.ts";
import { logError } from "../shared/log.ts";
import { PROJECT_ROOT } from "../shared/paths.ts";
import { relativeTimeRange } from "../shared/relative-time.ts";

export type MemorySource = "user" | "inference" | "browse";
export const DEFAULT_MEMORY_SOURCES: readonly MemorySource[] = ["user", "inference", "browse"];
const ALLOWED = new Set<string>(DEFAULT_MEMORY_SOURCES);
const plannerPrompt = readFileSync(join(PROJECT_ROOT, "prompts/memory-query-planner.md"), "utf8");

export interface MemoryQueryPlan {
  query: string;
  createdFrom?: number;
  createdTo?: number;
  sources: MemorySource[];
  reason?: string;
}
export interface PlannerMessage {
  role: "user" | "assistant" | "system" | string;
  content: string;
}

function sourceList(value: unknown): MemorySource[] {
  if (!Array.isArray(value)) return [...DEFAULT_MEMORY_SOURCES];
  const found = value.filter((item): item is string => typeof item === "string" && ALLOWED.has(item));
  const unique = [...new Set(found)] as MemorySource[];
  return unique.length > 0 ? unique : [...DEFAULT_MEMORY_SOURCES];
}

/** Coerce untrusted model output into the small whitelist the repository can execute. */
export function coerceMemoryQueryPlan(raw: unknown, fallbackText: string): MemoryQueryPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { query: fallbackText, sources: [...DEFAULT_MEMORY_SOURCES] };
  }
  const value = raw as Record<string, unknown>;
  const rawQuery = typeof value["query"] === "string" ? value["query"].trim() : "";
  const query = (rawQuery || fallbackText).slice(0, 500);
  const fromRaw = value["createdFrom"];
  const toRaw = value["createdTo"];
  const parsedFrom = fromRaw == null ? undefined : parseTemporalValue(fromRaw);
  const parsedTo = toRaw == null ? undefined : parseTemporalValue(toRaw);
  let createdFrom = parsedFrom === null ? undefined : parsedFrom;
  let createdTo = parsedTo === null ? undefined : parsedTo;
  if ((fromRaw != null && parsedFrom === null) || (toRaw != null && parsedTo === null)) {
    createdFrom = undefined;
    createdTo = undefined;
  }
  if (createdFrom !== undefined && createdTo !== undefined && createdFrom >= createdTo) {
    createdFrom = undefined;
    createdTo = undefined;
  }
  const reason = typeof value["reason"] === "string" ? value["reason"].slice(0, 500) : undefined;
  return {
    query,
    ...(createdFrom === undefined ? {} : { createdFrom }),
    ...(createdTo === undefined ? {} : { createdTo }),
    sources: sourceList(value["sources"]),
    ...(reason === undefined ? {} : { reason }),
  };
}

function calendarFor(
  question: string,
  planQuery: string,
  recentMessages: readonly PlannerMessage[],
  now: Date,
) {
  const direct = relativeTimeRange(question, now) ?? relativeTimeRange(planQuery, now);
  if (direct) return direct;
  // Ellipsis ("再想想呢") may only carry the time phrase in the previous user
  // turn. Use the most recent user turn, never the assistant's answer.
  for (let index = recentMessages.length - 1; index >= 0; index--) {
    const message = recentMessages[index];
    if (message?.role !== "user") continue;
    const range = relativeTimeRange(message.content, now);
    if (range) return range;
  }
  return null;
}

/**
 * 规划器开关：默认关（直查，每条消息少一次 LLM 调用）。
 * 规划器把原句翻译成检索词 + 日期区间，但也意味着每条消息多一次 LLM 往返，
 * LLM 不稳定时多一个失败点（服务器 2026-12-29 实测 null 响应报错）；
 * PYGMALION_MEMORY_PLANNER=1 打开。
 */
function plannerEnabled(): boolean {
  return process.env["PYGMALION_MEMORY_PLANNER"] === "1";
}

export async function planMemoryQuery(
  question: string,
  now: Date,
  llm: LlmConfig,
  recentMessages: readonly PlannerMessage[] = [],
): Promise<MemoryQueryPlan> {
  const fallback: MemoryQueryPlan = { query: question, sources: [...DEFAULT_MEMORY_SOURCES] };
  if (!plannerEnabled()) return fallback;
  try {
    const context = recentMessages.slice(-6);
    const raw = await chat(llm, [
      { role: "system", content: plannerPrompt },
      {
        role: "user",
        content: JSON.stringify({
          now: now.toISOString(),
          timezone: "UTC+8",
          question,
          recentMessages: context,
        }),
      },
    ], { temperature: 0 });
    const parsed = parseJsonLoose(raw);
    if (!parsed) throw new Error("Memory query planner returned no valid JSON");
    const plan = coerceMemoryQueryPlan(parsed, question);
    // Calendar arithmetic is deterministic; an LLM date can be wrong even when
    // its intent translation is right. This only overrides dates, not the query.
    const modelReason = plan.reason;
    const calendar = calendarFor(question, plan.query, context, now);
    if (calendar) {
      plan.createdFrom = calendar.from;
      plan.createdTo = calendar.to;
      plan.reason = `日历解析：${calendar.label}`;
      traceEvent("memory-query-calendar", {
        question, label: calendar.label, from: calendar.from, to: calendar.to,
      });
    }
    traceEvent("memory-query-plan", {
      question,
      query: plan.query,
      createdFrom: plan.createdFrom ?? null,
      createdTo: plan.createdTo ?? null,
      sources: plan.sources,
      reason: plan.reason ?? null,
      modelReason: modelReason ?? null,
      recentMessages: context,
    });
    return plan;
  } catch (error) {
    logError("memory/planMemoryQuery", error);
    traceEvent("memory-query-plan-failed", { question, error: error instanceof Error ? error.message : String(error) });
    return fallback;
  }
}
