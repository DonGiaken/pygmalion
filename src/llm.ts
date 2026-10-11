/**
 * OpenAI 兼容的 chat completions 客户端。
 *
 * 用哪个服务由 .env 决定（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL），
 * 这样"先用线上 API"不锁死具体厂商。
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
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
