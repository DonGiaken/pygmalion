/**
 * 她的"去翻一下以前的聊天记录"。
 *
 * ★ 翻的是 SurrealDB 里的聊天原文记忆，走语义向量检索，不是 SQLite 关键词搜索。
 *   当前窗口里的对话她直接看得到；更早的必须主动按"意思"回忆。
 *   查询至少要用完整的意思（不必是消息里的原词），找到的节选仍带原始时间。
 *   查不到就是查不到，不许编。
 */

import type { MemoryStore } from "./memory.ts";
import type { LlmConfig, ToolDef } from "../shared/llm.ts";
import { planMemoryQuery, type MemoryQueryPlan, type PlannerMessage } from "./memory-planner.ts";

/** 纯安全边界；一次 recall 最多返回多少条语义最相近的原文。 */
const RECALL_LIMIT = 12;

export const RECALL_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "recall",
    description:
      "按语义检索更早的聊天记忆（她保存的真实聊天原文）。只在你想确认某件以前说过的事时才用 —— " +
      "不记得就说不记得，不要凭印象编。当前窗口里的对话你本来就看得到，不需要查。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "要检索的意思或问题，用完整短句描述即可，不要求复制原话。例如「他是不是说过自己失眠」或「他以前住哪里」",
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
  /** 兼容字段；实际记录节选为 1，不随时间伪造模糊。 */
  clarity: number;
}

/**
 * 执行一次语义 recall。
 *
 * 只返回原始的聊天记录节选，不带内部字段（id、会话 id、向量等）。
 * query 会通过当前 EMBED_MODEL 生成查询向量，并对同一 owner/scope 下的
 * 原始消息做余弦检索；没有可用向量时才退化为文本相似度。
 *
 * beforeAt：只翻**这条用户消息之前**的记录。排队模式下用户消息到达即写库，
 * 不设截止会把下一轮才该看见的话翻出来，表现为答非所问。
 */
export async function runRecall(
  memory: MemoryStore,
  scopeId: string,
  query: string,
  participantNames: Map<string, string>,
  now: Date = new Date(),
  beforeAt?: number,
  llm?: LlmConfig,
  history: readonly PlannerMessage[] = [],
): Promise<{ hits: RecallHit[]; text: string; vague: boolean }> {
  const q = query.trim();
  if (!q) {
    return { hits: [], text: "（你没给出要查的内容）", vague: false };
  }
  const plan: MemoryQueryPlan = llm
    ? await planMemoryQuery(q, now, llm, history)
    : { query: q, sources: ["user", "inference", "browse"] };
  const searchQuery = plan.query;

  const found = await memory.recallMessages(searchQuery, {
    scopeId,
    beforeAt,
    limit: RECALL_LIMIT,
    ...(plan.createdFrom === undefined ? {} : { createdFrom: plan.createdFrom }),
    ...(plan.createdTo === undefined ? {} : { createdTo: plan.createdTo }),
  });

  if (found.length === 0) {
    return {
      hits: [],
      vague: false,
      text:
        `你按语义翻了以前的记忆，没找到和「${q}」有关的聊天记录。\n` +
        `★ 找不到就是找不到 —— 不要编，就说记不清了。`,
    };
  }

  const hits: RecallHit[] = found.map((message) => ({
    at: new Date(message.createdAt * 1000).toISOString().slice(0, 16).replace("T", " "),
    who: participantNames.get(message.senderId) ?? "某人",
    text: message.text.length > 120 ? `${message.text.slice(0, 120)}…（节选）` : message.text,
    clarity: 1,
  }));
  const lines = hits.map((h) => `· ${h.at}  ${h.who}：${h.text}`);
  return {
    hits,
    vague: false,
    text: [
      `你按语义翻到了 ${hits.length} 条和「${q}」有关的记忆：`, "", ...lines, "",
      "★ 这是带时间的聊天记录节选，不等于当前事实。请区分当时的说法、现在的解释与自己的推测；不要补造缺失细节。",
    ].join("\n"),
  };
}
