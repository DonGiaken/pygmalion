/**
 * 语料解析 —— Mira 的输入侧共享模块。
 *
 * ★ 为什么从脚本里抽出来：
 *   mira-profile.ts / mira-facets.ts / mira-build.ts 各自写了一遍
 *   "DSH 会话 JSONL → 消息"的解析，三个版本已经开始长歪。
 *   语料是 MirA 一切测量的源头，解析规则必须只有一份。
 *
 * 支持的行格式（自动识别）：
 *   {"role":"user","content":"..."}                                  ← 简化格式
 *   {"type":"user/message","time":...,"data":{"content":[{...}]}}     ← DSH 会话
 *   {"type":"assistant/message","data":{"message":{"content":[...]}}} ← DSH 会话
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../shared/log.ts";

type Json = Record<string, unknown>;

export interface CorpusMessage {
  role: "user" | "agent";
  content: string;
  /** 原始时间戳（epoch 毫秒）。解析不到时为 0。 */
  atMs: number;
}

/**
 * DSH 消息正文的递归提取。
 * user/message 的正文在 data.content[]，assistant/message 在 data.message.content[]。
 */
function textOf(obj: Json): string {
  const data = obj["data"] as Json | undefined;
  if (data) {
    const inner = data["message"];
    if (inner && typeof inner === "object") {
      const c = (inner as Json)["content"];
      if (Array.isArray(c)) {
        return c
          .map((part) => (typeof part === "object" && part !== null
            ? String((part as Json)["text"] ?? "")
            : ""))
          .join("");
      }
      if (typeof c === "string") return c;
    }
    const content = data["content"];
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === "object" && part !== null
          ? String((part as Json)["text"] ?? "")
          : ""))
        .join("");
    }
    if (typeof content === "string") return content;
  }
  const content = obj["content"];
  if (typeof content === "string") return content;
  const text = obj["text"];
  return typeof text === "string" ? text : "";
}

function roleOf(obj: Json): "user" | "agent" | null {
  if (obj["type"] === "user/message") return "user";
  if (obj["type"] === "assistant/message") return "agent";
  const role = obj["role"];
  if (role === "user") return "user";
  if (role === "agent" || role === "assistant") return "agent";
  return null;
}

function timeOf(obj: Json): number {
  const t = obj["time"];
  if (typeof t === "number" && t > 0) return t;
  const at = obj["at"];
  if (typeof at === "string") {
    const ms = Date.parse(at);
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

/**
 * 系统注入的运行时上下文快照 —— 不是人说的话。
 * （DSH 会把 "Current runtime context..." 作为 user 消息灌进会话。）
 */
export const RUNTIME_CONTEXT_PREFIX = "Current runtime context";

/** 解析一批 JSONL 行，返回按出现顺序排列的消息。 */
export function parseCorpusLines(raw: string): CorpusMessage[] {
  const out: CorpusMessage[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try {
      obj = JSON.parse(line) as Json;
    } catch (error) {
      logWarn("corpus/parseCorpusLines", error);
      continue;
    }
    const role = roleOf(obj);
    if (!role) continue;
    const content = textOf(obj).trim();
    if (!content) continue;
    if (content.startsWith(RUNTIME_CONTEXT_PREFIX)) continue;
    out.push({ role, content, atMs: timeOf(obj) });
  }
  return out;
}

/** 读文件并解析。文件不存在返回空数组。 */
export function parseCorpusFile(path: string): CorpusMessage[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    logWarn("corpus/parseCorpusFile", error);
    return [];
  }
  return parseCorpusLines(raw);
}

/**
 * 把消息序列切成"轮"：连续同一人的消息算一轮。
 *
 * ★ 轮的定义必须跨说话人切分：
 *   连发三条再回对方，是一个"三条的轮"，不是三个"一条的轮"——
 *   messagesPerTurn 分布就是这么定义的。
 */
export function splitTurns(
  messages: readonly CorpusMessage[],
  role: "user" | "agent",
  /** 超过这个间隔（毫秒）就算新的一轮 */
  maxGapMs = 10 * 60 * 1000,
): CorpusMessage[][] {
  const turns: CorpusMessage[][] = [];
  let run: CorpusMessage[] = [];

  for (const m of messages) {
    if (m.role !== role) {
      // 对方开口 = 这一轮结束
      if (run.length > 0) {
        turns.push(run);
        run = [];
      }
      continue;
    }
    const prev = run[run.length - 1];
    if (prev && m.atMs > 0 && prev.atMs > 0 && m.atMs - prev.atMs > maxGapMs) {
      // 隔了太久再开口 = 新的一轮
      turns.push(run);
      run = [];
    }
    run.push(m);
  }
  if (run.length > 0) turns.push(run);
  return turns;
}
