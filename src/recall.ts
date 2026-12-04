/**
 * 她的"去翻一下以前的聊天记录"。
 *
 * ★ 为什么必须是工具，而不是把历史塞进上下文：
 *   真人不会记得所有对话。他记得大概，需要时会**去找**：
 *   往回翻、按关键词想、找到之后再想起来。
 *   这个过程本身就是"像人"的一部分 —— 而且它让上下文保持有界。
 *
 * 窗口内的对话她直接看得到（HISTORY_REPLAY 条）；
 * 更早的必须主动查。查不到就是查不到，不许编。
 */

import type { ChatLog, Message } from "./chatlog/index.ts";
import type { ToolDef } from "./llm.ts";

/**
 * 记忆的清晰度衰减。
 *
 * ★ 需求：和"多久以前"强相关 —— 这次对话里的、以及不久前的更容易记住，
 *   越久越容易忘。所以不复设条数上限，而是**按时间加权**：
 *   太旧的东西即使关键词命中，也可能只留下"有这么回事"的模糊感。
 *
 * 曲线：
 *   2 小时内（同一次对话）  → 权重 1.0
 *   之后按 5 天半衰期衰减
 *   超过约一个月（权重 < 0.03）→ 基本想不起来
 */
const SESSION_WINDOW_HOURS = 2;
const HALF_LIFE_DAYS = 5;
/** 低于这个权重就算"想不起来" */
const FORGET_THRESHOLD = 0.03;
/** 纯安全边界（避免极端情况下把整个库倒出来），不是产品规则 */
const SAFETY_BOUND = 200;

export function recencyWeight(ageMs: number): number {
  const sessionMs = SESSION_WINDOW_HOURS * 3_600_000;
  if (!Number.isFinite(ageMs) || ageMs <= sessionMs) return 1;
  const days = (ageMs - sessionMs) / 86_400_000;
  return Math.exp((-days * Math.LN2) / HALF_LIFE_DAYS);
}

export const RECALL_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "recall",
    description:
      "翻找更早的聊天记录。只在你想确认某件以前说过的事时才用 —— " +
      "不记得就说不记得，不要凭印象编。当前窗口里的对话你本来就看得到，不需要查。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "要找的关键词或短句，用你记得的那个词，比如「失眠」「面试」",
        },
      },
      required: ["query"],
    },
  },
};

export interface RecallHit {
  at: string;
  who: string;
  text: string;
  /** 清晰度 0–1：越久越模糊 */
  clarity: number;
}

/**
 * 执行一次 recall。
 *
 * 返回给她看的文本：只给**她当时说的话和对方说的话**，
 * 不带任何内部字段（id、会话 id 之类她不该知道的东西）。
 *
 * beforeAt：只翻**这条用户消息之前**的记录。
 * ★ 排队模式下用户消息"到达即写库"，她还在回上一条时你新发的消息已经进库了。
 *   如果不设截止，这一轮生成中的 recall 会把**下一轮才该看见的话**翻出来，
 *   她就拿"你刚说还没轮到的内容"回答当前问题 —— 表现为答非所问。
 */
export function runRecall(
  chatlog: ChatLog,
  conversationId: string,
  query: string,
  participantNames: Map<string, string>,
  now: Date = new Date(),
  beforeAt?: number,
): { hits: RecallHit[]; text: string; vague: boolean } {
  const q = query.trim();
  if (!q) {
    return { hits: [], text: "（你没给出要查的词）", vague: false };
  }

  let found: Message[] = chatlog.search(q, {
    conversationId,
    limit: SAFETY_BOUND,
  });

  // 只翻比"正在回应的这条"更早的记录：这条本身在窗口里，之后的还没轮到
  if (beforeAt !== undefined) {
    found = found.filter((m) => m.createdAt < beforeAt);
  }

  if (found.length === 0) {
    return {
      hits: [],
      vague: false,
      text:
        `你翻了以前的记录，没找到和「${q}」有关的。\n` +
        `★ 找不到就是找不到 —— 不要编，就说记不清了。`,
    };
  }

  // 按"多久以前"算清晰度
  const scored = found.map((m) => ({
    m,
    clarity: recencyWeight(now.getTime() - m.createdAt),
  }));

  const remembered = scored.filter((x) => x.clarity >= FORGET_THRESHOLD);
  const strongest = Math.max(...scored.map((x) => x.clarity));

  // 全部太旧 → 只留下"有这回事"的印象
  if (remembered.length === 0) {
    return {
      hits: [],
      vague: true,
      text:
        `你隐约觉得和「${q}」有点关系，但**具体想不起来了** —— 太久了。\n` +
        `★ 只能说你记不清，不要编细节。`,
    };
  }

  const ordered = [...remembered].sort((a, b) => a.m.createdAt - b.m.createdAt);
  const hits: RecallHit[] = ordered.map((x) => ({
    at: new Date(x.m.createdAt).toISOString().slice(0, 16).replace("T", " "),
    who: participantNames.get(x.m.senderId) ?? "某人",
    text: x.m.content.slice(0, 120),
    clarity: Number(x.clarity.toFixed(2)),
  }));

  const lines = hits.map((h) => `· ${h.at}  ${h.who}：${h.text}`);

  // 清晰度低的时候，明确告诉她"记得大概，细节含糊"
  const vagueness =
    strongest < 0.35
      ? "★ 这些已经过去挺久了，你记得大概，细节可能是含糊的 —— 用「好像」「印象里」这种说法，别当成原话。"
      : "★ 这是记录，不是原文的全部。用你自己的话说出来，不要逐字复述。";

  return {
    hits,
    vague: strongest < 0.35,
    text: [
      `你翻到了 ${hits.length} 条和「${q}」有关的记录：`,
      "",
      ...lines,
      "",
      vagueness,
    ].join("\n"),
  };
}
