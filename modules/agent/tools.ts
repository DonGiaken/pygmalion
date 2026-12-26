/**
 * 她的工具：查时间、联网搜索。
 *
 * ★ 设计原则和 recall 一样：
 *   - 工具是**她主动发起的动作**，不是我们替她做的事
 *   - 结果作为 tool 消息进上下文，她用**自己的话**说
 *   - 失败就说失败，不许编
 */

import type { LlmConfig, ToolDef } from "../shared/llm.ts";
import { logWarn } from "../shared/log.ts";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

// ---------------------------------------------------------------- 时间

export const TIME_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "get_time",
    description:
      "查看现在的日期和时间。他问「今天几号」「星期几」「现在几点」，" +
      "或你需要在话里提到时间时用它 —— 别凭感觉说。",
    parameters: { type: "object", properties: {} },
  },
};

export function runTime(now: Date): string {
  const d = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
  const t = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return `现在是 ${d} 星期${WEEKDAYS[now.getDay()]} ${t}。`;
}

// ---------------------------------------------------------------- 搜索

export const SEARCH_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "search_web",
    description:
      "联网搜索**新的事实**：新闻、天气、某个东西的最新进展这类你凭记忆答不了的问题。" +
      "先搜再答；搜不到就直说，不要编。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索词，简短，几个关键词即可" },
      },
      required: ["query"],
    },
  },
};

interface SearchItem {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  summary?: unknown;
  site_name?: unknown;
  date?: unknown;
  authority?: unknown;
}

/** 纯函数：把 Search API 的返回拼成给模型看的文本（便于测试） */
export function formatSearchResults(payload: unknown, query: string, limit = 6): string {
  const results = (payload as { results?: SearchItem[] } | null)?.results;
  if (!Array.isArray(results) || results.length === 0) {
    return `搜索「${query}」没有找到结果。直接告诉他没搜到，别编。`;
  }

  const rows = results.slice(0, limit).map((r) => {
    const date = typeof r.date === "string" && r.date ? ` · ${r.date.slice(0, 10)}` : "";
    const body = String(r.summary ?? r.snippet ?? "").replace(/\s+/g, " ").slice(0, 300);
    return `- ${String(r.title ?? "")}${date}\n  ${body}\n  ${String(r.url ?? "")}`;
  });

  return [
    `搜到了 ${results.length} 条关于「${query}」的结果，给你前 ${limit} 条：`,
    "",
    ...rows,
    "",
    "★ 用你自己的话说，挑相关的讲。可以提一句来源（哪个网站、什么时候发的），不要逐字抄。",
  ].join("\n");
}

/**
 * 调 DeepSeek 的 Search API。
 *
 * ★ 为什么不用"联网工具"（服务端工具）：
 *   官方文档明确：deepseek_web_search 不能和其它 function tools
 *   同时声明 —— 而她的 recall 工具每次都在。所以用独立的 Search API，
 *   由我们当作普通工具调用，结果可控、可测、失败可解释。
 */
export async function runSearch(query: string, llm: LlmConfig): Promise<string> {
  const q = query.trim().slice(0, 128);
  if (!q) return "（没给出搜索词）";

  let base = llm.baseUrl.replace(/\/+$/, "");
  const url = base.endsWith("/v1") ? `${base}/tools/search` : `${base}/v1/tools/search`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llm.apiKey}`,
      },
      body: JSON.stringify({ query: q, count: 8, need_content: false }),
    });

    if (!res.ok) {
      if (res.status === 402) return "搜索失败了：账号余额不足。如实告诉他。";
      if (res.status === 429) return "搜索失败了：太频繁。如实告诉他等会儿再试。";
      if (res.status === 401) return "搜索失败了：API key 无效。如实告诉他。";
      return `搜索失败（HTTP ${res.status}）。如实告诉他现在搜不了。`;
    }

    return formatSearchResults(await res.json(), q);
  } catch (error) {
    logWarn("tools/search", error);
    return "搜索请求没发出去（网络问题）。如实告诉他现在搜不了。";
  }
}
