/**
 * OpenAI 兼容的 chat completions 客户端。
 *
 * 用哪个服务由 .env 决定（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL），
 * 这样"先用线上 API"不锁死具体厂商。
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant 发起工具调用时带这个；tool 回填结果时带 tool_call_id */
  tool_calls?: ToolCall[];
  tool_call_id?: string;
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

export async function chat(
  config: LlmConfig,
  messages: ChatMessage[],
  options: { temperature?: number } = {},
): Promise<string> {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: options.temperature ?? 1.0,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `LLM 请求失败 ${response.status} ${response.statusText}\n${body.slice(0, 500)}`,
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`响应里没有内容：${JSON.stringify(data).slice(0, 500)}`);
  }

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

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages,
      temperature: options.temperature ?? 1.0,
      ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `LLM 请求失败 ${response.status} ${response.statusText}\n${body.slice(0, 500)}`,
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{
      message?: { content?: string | null; tool_calls?: ToolCall[] };
    }>;
  };

  const msg = data.choices?.[0]?.message;
  return {
    content: typeof msg?.content === "string" ? msg.content : "",
    toolCalls: Array.isArray(msg?.tool_calls) ? msg.tool_calls : [],
  };
}
