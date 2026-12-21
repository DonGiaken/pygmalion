/**
 * OpenAI 兼容的 chat completions 客户端。
 *
 * 用哪个服务由 .env 决定（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL），
 * 这样"先用线上 API"不锁死具体厂商。
 */

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[];
  /** assistant 发起工具调用时带这个；tool 回填结果时带 tool_call_id */
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** 取出一条消息里的可读文本；图像 content 块不产生文字。 */
export function messageText(message: ChatMessage): string {
  return typeof message.content === "string"
    ? message.content
    : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

/** 用户消息。带图时用 OpenAI 兼容 content 块数组，图片直接交给模型，不先转述。 */
export function buildUserMessage(
  text: string,
  images: readonly string[] = [],
  detail: "low" | "high" | "auto" = "high",
): ChatMessage {
  if (images.length === 0) return { role: "user", content: text };
  const content: ChatContentPart[] = [];
  if (text) content.push({ type: "text", text });
  for (const url of images) content.push({ type: "image_url", image_url: { url, detail } });
  return { role: "user", content };
}

/** 抓包只记录图片占位，绝不把 base64 原图写进日志。 */
function traceMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((message) =>
    typeof message.content === "string"
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type === "image_url"
              ? { ...part, image_url: { ...part.image_url, url: `[image omitted, ${part.image_url.url.length} chars]` } }
              : part,
          ),
        },
  );
}

export interface ToolCall {
  id: string;
  type?: "function";
  function: { name: string; arguments: string };
}

/** OpenAI 兼容的函数定义 */
export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
}

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

// ---------------------------------------------------------------- 请求抓包

/**
 * 抓包开关。两种开启方式：
 *
 *   1) 启动时 `LLM_TRACE=1`（常开）
 *   2) **运行时**创建一个标志文件（见 TRACE_FLAG_PATH），
 *      存在就抓、删掉就停 —— 不用重启服务。
 *
 * 一行一个 JSON 事件，可以直接 `tail -f` 实时看：
 *   {"t":时间,"event":"req", "kind":"chat-main", "url":…, "model":…, "messages":[…完整对话…]}
 *   {"t":时间,"event":"res", "kind":"chat-main", "seq":1, "content":"她这句的原始输出"}
 *   {"t":时间,"event":"err", "kind":…, "seq":…, "error":…}
 *
 * kind 一眼可辨：
 *   chat-main     主对话（唯一带完整对话历史的调用）
 *   extract       记忆抽取（只拿当前一轮，按设计如此）
 *   afterthought  余念生成（只拿当前一轮，按设计如此）
 *   narrative     自我描述重算
 *   chat          其它普通调用
 *
 * ★ 日志永远不含 Authorization（API key 不落盘）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataRoot, logsDir } from "./paths.ts";
import { logWarn } from "./log.ts";

/**
 * 解析 .env 文件（KEY=VALUE，去掉注释和引号）。
 *
 * ★ 为什么要读文件而不是只读 process.env：
 *   环境变量是容器**创建时**注入的，改 .env 还要重建容器。
 *   .env 已经以只读方式挂进容器（/app/.env），启动时直接读它，
 *   改 LLM_TRACE / LLM_TRACE_LOG 只要 docker compose restart，不用 rebuild。
 */
function readEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    if (!existsSync(path)) return out;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[t.slice(0, eq).trim()] = v;
    }
  } catch (error) {
    logWarn("llm/readEnvFile", error);
    /* 读不到就算了 */
  }
  return out;
}

/** 挂载的 .env（PYGMALION_ENV_FILE 可指到别处） */
const ENV_FILE = process.env["PYGMALION_ENV_FILE"] ?? "/app/.env";
const fileEnv = readEnvFile(ENV_FILE);

function pickEnv(key: string): string {
  return process.env[key] ?? fileEnv[key] ?? "";
}

/** 启动时就看一眼的常开开关：优先进程环境，其次挂载的 .env */
const traceByEnv = ["1", "on", "true"].includes(pickEnv("LLM_TRACE").toLowerCase());

/**
 * 日志路径：LLM_TRACE_LOG（进程环境 > .env）> 默认 logs/llm.trace.log。
 * 旧的 data/llm.trace.flag 仍然兼容，避免升级后开关失效。
 */
export const TRACE_LOG_PATH =
  pickEnv("LLM_TRACE_LOG") || join(logsDir(), "llm.trace.log");
export const TRACE_FLAG_PATH =
  pickEnv("LLM_TRACE_FLAG") || join(logsDir(), "llm.trace.flag");
const LEGACY_TRACE_FLAG_PATH = pickEnv("LLM_TRACE_FLAG") ? null : join(dataRoot(), "llm.trace.flag");

let traceSeq = 0;
let traceWarned = false;

/** 每次都现查：标志文件存在就算开，删掉就停（不用重启） */
function traceOn(): boolean {
  if (traceByEnv) return true;
  try {
    return existsSync(TRACE_FLAG_PATH) ||
      (LEGACY_TRACE_FLAG_PATH !== null && existsSync(LEGACY_TRACE_FLAG_PATH));
  } catch (error) {
    logWarn("llm/traceFlag", error);
    return false;
  }
}

function traceLine(entry: Record<string, unknown>): void {
  if (!traceOn()) return;
  try {
    // ★ 目录不存在就建：否则 appendFileSync 抛错会被吞掉，
    //   表现是"开了开关但一直没有日志文件"（服务器上实际踩过）。
    mkdirSync(dirname(TRACE_LOG_PATH), { recursive: true });
    appendFileSync(
      TRACE_LOG_PATH,
      JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n",
      "utf8",
    );
  } catch (error) {
    if (!traceWarned) {
      traceWarned = true;
      console.warn(
        `[llm-trace] 日志写入失败（${TRACE_LOG_PATH}）：${(error as Error).message}`,
      );
    }
  }
}

/** 给 session/server 记录非 LLM 事件（溢出、沉默、最终发出的话） */
export function traceEvent(event: string, data: unknown): void {
  traceLine({ event, data });
}

/**
 * 按 system 内容识别这次调用是哪个任务。
 */
function classifyTrace(messages: ChatMessage[]): string {
  // ★ 三段式：设定与资料是两个 system 消息，看全部
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => messageText(m))
    .join("\n");
  if (system.includes("记忆抽取器") || system.includes("对话记忆初始强度评分")) return "extract";
  if (system.includes("你在回忆刚才的对话")) return "afterthought";
  if (system.includes("你在外面看了一圈")) return "browse";
  if (system.includes("自我描述")) return "narrative";
  return "chat";
}

export function readLlmConfig(): LlmConfig {
  const baseUrl = process.env["LLM_BASE_URL"];
  const apiKey = process.env["LLM_API_KEY"];
  const model = process.env["LLM_MODEL"];

  const missing: string[] = [];
  if (!baseUrl) missing.push("LLM_BASE_URL");
  if (!apiKey) missing.push("LLM_API_KEY");
  if (!model) missing.push("LLM_MODEL");

  if (missing.length > 0) {
    throw new Error(
      `缺少环境变量：${missing.join(", ")}\n` +
        `请复制 .env.example 为 .env 并填写。`,
    );
  }

  return { baseUrl: baseUrl!, apiKey: apiKey!, model: model! };
}


/**
 * DeepSeek V4 系（deepseek-flash / deepseek-v4-pro）默认开思考模式。
 *
 * ★ 对陪伴型对话这是负担，不是能力：
 *   实测回复一个"好"字，28 个 reasoning token 全花在推理上，
 *   不但慢，还按 output 计费。而且她该"脱口而出"，不该每次先想一段。
 *
 * 所以默认关掉。要开就设 LLM_THINKING=on。
 * 老模型（deepseek-chat 等）本来就不带 reasoning，不能给它们传这个字段。
 */
function thinkingParam(model: string): Record<string, unknown> {
  const isV4 = /^deepseek-(flash|v4)/.test(model);
  if (!isV4) return {};
  const on = (process.env["LLM_THINKING"] ?? "off").toLowerCase() === "on";
  return { thinking: { type: on ? "enabled" : "disabled" } };
}

export async function chat(
  config: LlmConfig,
  messages: ChatMessage[],
  options: { temperature?: number } = {},
): Promise<string> {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  const body = {
    model: config.model,
    messages,
    temperature: options.temperature ?? 1.0,
    ...thinkingParam(config.model),
  };
  const kind = classifyTrace(messages);
  const seq = ++traceSeq;
  traceLine({ event: "req", seq, kind, url, model: config.model, messages: traceMessages(messages) });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errBody = await response.text().catch((error) => { logWarn("llm/errorBody", error); return ""; });
    traceLine({
      event: "err",
      seq,
      kind,
      error: `HTTP ${response.status} ${response.statusText}`,
      detail: errBody.slice(0, 500),
    });
    throw new Error(
      `LLM 请求失败 ${response.status} ${response.statusText}\n${errBody.slice(0, 500)}`,
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    traceLine({
      event: "err",
      seq,
      kind,
      error: "响应里没有内容",
      detail: JSON.stringify(data).slice(0, 500),
    });
    throw new Error(`响应里没有内容：${JSON.stringify(data).slice(0, 500)}`);
  }

  traceLine({ event: "res", seq, kind, content });
  return content;
}


/**
 * 带工具调用的一次补全。
 *
 * ★ 为什么要这个：
 *   "她去翻以前的聊天记录"必须是她**主动发起的动作**，
 *   不能是我们每轮把全部历史塞进上下文 —— 那样她就是在偷看，
 *   而且上下文会无限膨胀。
 *
 * 返回可能是纯文本（她决定直接回答），也可能是若干工具调用（她想先查一下）。
 */
export async function chatWithTools(
  config: LlmConfig,
  messages: ChatMessage[],
  tools: ToolDef[],
  options: { temperature?: number } = {},
): Promise<ChatResult> {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  const body = {
    model: config.model,
    messages,
    temperature: options.temperature ?? 1.0,
    ...thinkingParam(config.model),
    ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
  };
  // 带 recall 工具的调用只会是主对话 —— 这是唯一带完整历史的请求
  const seq = ++traceSeq;
  traceLine({
    event: "req",
    seq,
    kind: "chat-main",
    url,
    model: config.model,
    messages: traceMessages(messages),
    tools: tools.length > 0 ? tools : undefined,
  });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errBody = await response.text().catch((error) => { logWarn("llm/errorBody", error); return ""; });
    traceLine({
      event: "err",
      seq,
      kind: "chat-main",
      error: `HTTP ${response.status} ${response.statusText}`,
      detail: errBody.slice(0, 500),
    });
    throw new Error(
      `LLM 请求失败 ${response.status} ${response.statusText}\n${errBody.slice(0, 500)}`,
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{
      message?: { content?: string | null; tool_calls?: ToolCall[] };
    }>;
  };

  const msg = data.choices?.[0]?.message;
  const result = {
    content: typeof msg?.content === "string" ? msg.content : "",
    toolCalls: Array.isArray(msg?.tool_calls) ? msg.tool_calls : [],
  };
  traceLine({ event: "res", seq, kind: "chat-main", ...result });
  return result;
}

/**
 * 图片转述 —— 把一张图片变成她"看得到"的文字。
 *
 * ★ deepseek-flash 原生支持图像输入（OpenAI 兼容的 content 块数组格式），
 *   见 https://api-docs.deepseek.com/zh-cn/guides/vision/。
 *   用同一份 LLM 配置，不需要额外的视觉服务。
 *
 * ★ 这个函数只服务长期记忆编码（caption/概念），不再代替对话里的原图：
 *   主对话现在把 image_url 直接放进用户消息（见 buildUserMessage）；
 *   caption 只用于图像记忆与内部检索，不当作她这轮"看到"的替代文字。
 */
export async function chatVision(config: LlmConfig, dataUrl: string): Promise<string> {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  const body = {
    model: config.model,
    messages: [
      {
        role: "system",
        content:
          "图片转述：把这张图片里有什么、写了什么字、什么气氛，用两三句话讲清楚，" +
          "像真人刚看了一眼那样自然。不要评价，不要建议，不要问问题。",
      },
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: dataUrl, detail: "low" } }],
      },
    ],
    temperature: 0.7,
    ...thinkingParam(config.model),
  };
  const seq = ++traceSeq;
  traceLine({
    event: "req",
    seq,
    kind: "vision",
    url,
    model: config.model,
    messages: [{ role: "system", content: "（图片转述，image_url 省略）" }],
  });

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errBody = await response.text().catch((error) => { logWarn("llm/errorBody", error); return ""; });
    traceLine({
      event: "err",
      seq,
      kind: "vision",
      error: `HTTP ${response.status} ${response.statusText}`,
      detail: errBody.slice(0, 500),
    });
    throw new Error(
      `图片识别失败 ${response.status} ${response.statusText}\n${errBody.slice(0, 500)}`,
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    traceLine({ event: "err", seq, kind: "vision", error: "响应里没有内容" });
    throw new Error("图片识别没有返回内容");
  }
  traceLine({ event: "res", seq, kind: "vision", content });
  return content;
}
