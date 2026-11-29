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

/** 一次最多翻几条 —— 真人回想也是想起几句，不是把所有记录倒出来 */
const MAX_RESULTS = 6;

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
}

/**
 * 执行一次 recall。
 *
 * 返回给她看的文本：只给**她当时说的话和对方说的话**，
 * 不带任何内部字段（id、会话 id 之类她不该知道的东西）。
 */
export function runRecall(
  chatlog: ChatLog,
  conversationId: string,
  query: string,
  participantNames: Map<string, string>,
): { hits: RecallHit[]; text: string } {
  const q = query.trim();
  if (!q) {
    return { hits: [], text: "（你没给出要查的词）" };
  }

  const found: Message[] = chatlog.search(q, { conversationId, limit: MAX_RESULTS });

  if (found.length === 0) {
    return {
      hits: [],
      text:
        `你翻了以前的记录，没找到和「${q}」有关的。\n` +
        `★ 找不到就是找不到 —— 不要编，就说记不清了。`,
    };
  }

  // 按时间正序，读起来像在往回翻
  const ordered = [...found].sort((a, b) => a.createdAt - b.createdAt);
  const hits: RecallHit[] = ordered.map((m) => ({
    at: new Date(m.createdAt).toISOString().slice(0, 16).replace("T", " "),
    who: participantNames.get(m.senderId) ?? "某人",
    text: m.content.slice(0, 120),
  }));

  const lines = hits.map((h) => `· ${h.at}  ${h.who}：${h.text}`);
  return {
    hits,
    text: [
      `你翻到了 ${hits.length} 条和「${q}」有关的记录：`,
      "",
      ...lines,
      "",
      "★ 这是记录，不是原文的全部。用你自己的话说出来，不要逐字复述。",
    ].join("\n"),
  };
}
