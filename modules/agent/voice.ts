/**
 * MiniMax TTS / 音色设计 / 音色快速复刻。
 *
 * 这一层只负责「文字 ↔ 供应商 API」；谁拥有音色、绑定哪个人格、
 * 音频怎么送到浏览器，都由 server.ts 和 registry.ts 管。
 *
 * ★ 错误必须留痕：供应商返回 base_resp 非 0 或 HTTP 失败时，先 logWarn/抛错，
 *   不把失败吞成空音频。
 * ★ 不把 API Key 写进任何日志。
 */

import { randomUUID } from "node:crypto";

import { logWarn } from "../shared/log.ts";

export const DEFAULT_PREVIEW_TEXT = "你好，我是 Virgo。今天也在这里陪着你。";
export const VOICE_MODELS = [
  "speech-2.8-hd",
  "speech-2.8-turbo",
  "speech-2.6-hd",
  "speech-2.6-turbo",
  "speech-02-hd",
  "speech-02-turbo",
  "speech-01-hd",
  "speech-01-turbo",
] as const;

export const DEFAULT_VOICE_MODEL = "speech-2.8-hd";

export interface MiniMaxConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface VoiceStyle {
  emotion?: string;
  speed?: number;
  vol?: number;
  pitch?: number;
  voiceModify?: {
    pitch?: number;
    intensity?: number;
    timbre?: number;
  };
  languageBoost?: string;
  textNormalizationMode?: "basic" | "quality";
}

export class VoiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceConfigError";
  }
}

export class VoiceProviderError extends Error {
  readonly code: string | null;
  readonly httpStatus: number | null;

  constructor(message: string, options: { code?: string | null; httpStatus?: number | null } = {}) {
    super(message);
    this.name = "VoiceProviderError";
    this.code = options.code ?? null;
    this.httpStatus = options.httpStatus ?? null;
  }
}

export function readMiniMaxConfig(): MiniMaxConfig {
  return {
    apiKey: (process.env["MINIMAX_API_KEY"] ?? "").trim(),
    baseUrl: (
      process.env["MINIMAX_BASE_URL"] ??
      process.env["MINIMAX_API_HOST"] ??
      "https://api.minimax.cn"
    ).trim().replace(/\/+$/g, ""),
    model: (process.env["MINIMAX_TTS_MODEL"] ?? DEFAULT_VOICE_MODEL).trim() || DEFAULT_VOICE_MODEL,
  };
}

export function isMiniMaxConfigured(): boolean {
  return readMiniMaxConfig().apiKey.length > 0;
}

export function defaultVoiceModel(): string {
  return readMiniMaxConfig().model;
}

const EMOTION_LABELS: Record<string, string> = {
  happy: "高兴",
  sad: "悲伤",
  angry: "愤怒",
  fearful: "害怕",
  disgusted: "厌恶",
  surprised: "惊讶",
  calm: "中性/平静",
  fluent: "生动",
  whisper: "低语",
};

/** MiniMax 文档里不同模型支持的情绪不同；UI 只展示当前模型支持的。 */
export function emotionOptionsForModel(model: string): Array<{ value: string; label: string }> {
  const values = ["happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm"];
  if (model.includes("2.8") || model.includes("2.6")) values.push("fluent");
  if (model.includes("2.6")) values.push("whisper");
  return values.map((value) => ({ value, label: EMOTION_LABELS[value] ?? value }));
}

function clampNumber(value: unknown, min: number, max: number): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, n));
}

/**
 * 校验并裁剪音色参数。范围来自 MiniMax T2A 文档：
 * speed [0.5,2]、vol (0,10]、pitch [-12,12]、voice_modify [-100,100]。
 */
export function normalizeVoiceStyle(raw: unknown, model: string): VoiceStyle {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: VoiceStyle = {};

  const emotion = typeof obj["emotion"] === "string" ? obj["emotion"].trim() : "";
  if (emotion) {
    const allowed = new Set(emotionOptionsForModel(model).map((o) => o.value));
    if (!allowed.has(emotion)) {
      throw new Error(`模型 ${model} 不支持情绪：${emotion}`);
    }
    out.emotion = emotion;
  }

  const speed = clampNumber(obj["speed"], 0.5, 2);
  if (speed !== undefined) out.speed = speed;
  const vol = clampNumber(obj["vol"], 0.1, 10);
  if (vol !== undefined) out.vol = vol;
  const pitch = clampNumber(obj["pitch"], -12, 12);
  if (pitch !== undefined) out.pitch = pitch;

  const modify = obj["voiceModify"];
  if (modify && typeof modify === "object") {
    const src = modify as Record<string, unknown>;
    const target: NonNullable<VoiceStyle["voiceModify"]> = {};
    for (const key of ["pitch", "intensity", "timbre"] as const) {
      const value = clampNumber(src[key], -100, 100);
      if (value !== undefined) target[key] = value;
    }
    if (Object.keys(target).length > 0) out.voiceModify = target;
  }

  const languageBoost = typeof obj["languageBoost"] === "string" ? obj["languageBoost"].trim() : "";
  if (languageBoost) out.languageBoost = languageBoost;

  const normalization = obj["textNormalizationMode"];
  if (normalization === "basic" || normalization === "quality") {
    out.textNormalizationMode = normalization;
  }

  return out;
}

export function parseVoiceStyle(json: string, model: string): VoiceStyle {
  try {
    const raw = JSON.parse(json) as unknown;
    return normalizeVoiceStyle(raw, model);
  } catch (error) {
    logWarn("voice/style", error);
    return {};
  }
}

export function serializeVoiceStyle(style: VoiceStyle): string {
  return JSON.stringify(style);
}

export function buildVoiceDesignPrompt(gender: string, description: string): string {
  const label = gender === "male" ? "男声" : gender === "neutral" ? "中性声音" : "女声";
  const text = description.trim();
  return text ? `${label}。${text}` : label;
}

/** 供应商要求的 voice_id：首字符字母、8–256 位、只能字母数字 - _。 */
export function makeProviderVoiceId(): string {
  return `pyg_${randomUUID().replace(/-/g, "")}`;
}

/** 把聊天文本转成适合朗读的纯文本；保留 MiniMax 的 (laughs) 之类语气词。 */
export function cleanForSpeech(text: string): string {
  let s = text;
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/`([^`]*)`/g, "$1");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/https?:\/\/\S+/g, " ");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^\s*[-*+]\s+/gm, "");
  s = s.replace(/^\s*\d+[.)]\s+/gm, "");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/(^|[^\w])\*([^*\n]+)\*/g, "$1$2");
  return s.replace(/\s+/g, " ").trim();
}

interface MiniMaxResponse {
  base_resp?: { status_code?: number; status_msg?: string };
  [key: string]: unknown;
}

function assertBaseResp(json: MiniMaxResponse, context: string): void {
  const base = json.base_resp;
  if (base && Number(base.status_code ?? 0) !== 0) {
    const code = String(base.status_code ?? "");
    const hints: Record<string, string> = {
      "1002": "请求太频繁，请稍后再试",
      "1004": "MiniMax API Key 无效",
      "1008": "MiniMax 账户余额不足。请先充值；音色设计/复刻的音色首次用于语音合成时会收费",
      "2037": "样音时长不符合要求（10 秒–5 分钟）",
      "2038": "当前账号没有语音克隆权限，请先完成个人或企业实名认证",
      "2039": "voice_id 重复了，请重试",
      "2042": "当前账号无权访问这个 voice_id",
      "2043": "当前模型不支持这个 voice_id",
      "2052": "MiniMax 音色槽位不足，请删除不用的克隆音色或升级套餐",
      "2053": "MiniMax 积分不足",
      "2067": "MiniMax 套餐额度已用完，请升级套餐或购买积分",
    };
    const detail = base.status_msg ? `；原始信息：${base.status_msg}` : "";
    const message = hints[code]
      ? `MiniMax ${context} 失败（${code}）：${hints[code]}${detail}`
      : `MiniMax ${context} 失败（${code}）：${base.status_msg ?? "未知错误"}`;
    logWarn(`voice/minimax/${context}`, new Error(message));
    throw new VoiceProviderError(message, { code });
  }
}

async function requestJson(
  path: string,
  body: unknown,
  context: string,
  timeoutMs = 60_000,
): Promise<MiniMaxResponse> {
  return requestJsonBody(path, JSON.stringify(body), context, timeoutMs);
}

async function requestJsonBody(
  path: string,
  bodyText: string,
  context: string,
  timeoutMs: number,
): Promise<MiniMaxResponse> {
  const config = readMiniMaxConfig();
  if (!config.apiKey) throw new VoiceConfigError("未配置 MINIMAX_API_KEY");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: bodyText,
      signal: controller.signal,
    });
    const raw = await response.text();
    let parsed: MiniMaxResponse = {};
    try {
      parsed = JSON.parse(raw) as MiniMaxResponse;
    } catch (error) {
      logWarn(`voice/minimax/${context}`, error);
      throw new VoiceProviderError(`MiniMax ${context} 返回了非 JSON（HTTP ${response.status}）`, {
        httpStatus: response.status,
      });
    }
    if (!response.ok) {
      const message = `MiniMax ${context} HTTP ${response.status}：${JSON.stringify(parsed).slice(0, 500)}`;
      logWarn(`voice/minimax/${context}`, new Error(message));
      throw new VoiceProviderError(message, { httpStatus: response.status });
    }
    assertBaseResp(parsed, context);
    return parsed;
  } catch (error) {
    if (error instanceof VoiceConfigError || error instanceof VoiceProviderError) throw error;
    logWarn(`voice/minimax/${context}`, error);
    throw new VoiceProviderError(
      error instanceof Error && error.name === "AbortError"
        ? `MiniMax ${context} 超时`
        : `MiniMax ${context} 请求失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** 音色设计：文字描述生成 voice_id；trial_audio 是 hex 音频（可忽略或即时试听）。 */
export async function designMiniMaxVoice(input: {
  prompt: string;
  previewText: string;
  providerVoiceId: string;
}): Promise<{ voiceId: string; trialAudio: Buffer | null }> {
  const json = await requestJson(
    "/v1/voice_design",
    {
      prompt: input.prompt,
      preview_text: input.previewText.slice(0, 500),
      voice_id: input.providerVoiceId,
    },
    "voice_design",
  );
  const voiceId = typeof json["voice_id"] === "string" ? json["voice_id"] : "";
  if (!voiceId) throw new VoiceProviderError("MiniMax voice_design 没有返回 voice_id");
  const trialHex = typeof json["trial_audio"] === "string" ? json["trial_audio"] : "";
  const trialAudio = /^[0-9a-f]+$/i.test(trialHex) && trialHex.length % 2 === 0
    ? Buffer.from(trialHex, "hex")
    : null;
  return { voiceId, trialAudio };
}

/**
 * 上传复刻样本；返回 MiniMax 的 file_id。
 *
 * ★ file_id 是 int64，可能超过 JS 的安全整数范围。这里保留原始十进制串，
 *   clone 时再原样写进 JSON，避免 JSON.parse 把大整数四舍五入。
 */
export async function uploadMiniMaxSample(input: {
  buffer: Buffer;
  filename: string;
  mime: string;
}): Promise<string> {
  const config = readMiniMaxConfig();
  if (!config.apiKey) throw new VoiceConfigError("未配置 MINIMAX_API_KEY");

  const form = new FormData();
  form.append("purpose", "voice_clone");
  form.append("file", new Blob([input.buffer], { type: input.mime }), input.filename);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${config.baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
      signal: controller.signal,
    });
    const raw = await response.text();
    let parsed: MiniMaxResponse = {};
    try {
      parsed = JSON.parse(raw) as MiniMaxResponse;
    } catch (error) {
      logWarn("voice/minimax/upload", error);
      throw new VoiceProviderError(`MiniMax 上传样本返回了非 JSON（HTTP ${response.status}）`, {
        httpStatus: response.status,
      });
    }
    if (!response.ok) {
      const message = `MiniMax 上传样本 HTTP ${response.status}：${JSON.stringify(parsed).slice(0, 500)}`;
      logWarn("voice/minimax/upload", new Error(message));
      throw new VoiceProviderError(message, { httpStatus: response.status });
    }
    assertBaseResp(parsed, "files/upload");
    const match = /"file_id"\s*:\s*(?:"(\d+)"|(\d+))/.exec(raw);
    const fileId = match?.[1] ?? match?.[2] ?? "";
    if (!/^\d+$/.test(fileId)) throw new VoiceProviderError("MiniMax 上传样本没有返回 file_id");
    return fileId;
  } catch (error) {
    if (error instanceof VoiceConfigError || error instanceof VoiceProviderError) throw error;
    logWarn("voice/minimax/upload", error);
    throw new VoiceProviderError(
      error instanceof Error && error.name === "AbortError"
        ? "MiniMax 上传样本超时"
        : `MiniMax 上传样本失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** 音色快速复刻：file_id + 自定义 voice_id。 */
export async function cloneMiniMaxVoice(input: {
  fileId: string;
  providerVoiceId: string;
  text?: string;
  model?: string;
}): Promise<{ demoAudio: string | null }> {
  if (!/^\d+$/.test(input.fileId)) throw new Error("无效的 MiniMax file_id");
  const parts = [
    `"file_id":${input.fileId}`,
    `"voice_id":${JSON.stringify(input.providerVoiceId)}`,
  ];
  if (input.text && input.model) {
    parts.push(`"text":${JSON.stringify(input.text.slice(0, 1000))}`);
    parts.push(`"model":${JSON.stringify(input.model)}`);
  }
  const json = await requestJsonBody(
    "/v1/voice_clone",
    `{${parts.join(",")}}`,
    "voice_clone",
    120_000,
  );
  const demo = typeof json["demo_audio"] === "string" && json["demo_audio"] ? json["demo_audio"] : null;
  return { demoAudio: demo };
}

/** 删除由设计/克隆生成的音色（系统音色不能删）。 */
export async function deleteMiniMaxVoice(
  providerVoiceId: string,
  voiceType: "voice_cloning" | "voice_generation",
): Promise<void> {
  await requestJson(
    "/v1/delete_voice",
    { voice_type: voiceType, voice_id: providerVoiceId },
    "delete_voice",
  );
}

/** 调 MiniMax T2A，返回 mp3 音频。 */
export async function synthesizeMiniMaxSpeech(input: {
  text: string;
  providerVoiceId: string;
  model: string;
  style: VoiceStyle;
}): Promise<Buffer> {
  const text = input.text.trim();
  if (!text) throw new Error("没有可朗读的文本");
  if (text.length > 10_000) throw new Error("朗读文本超过 MiniMax 单次 10000 字符限制");

  const style = normalizeVoiceStyle(input.style, input.model);
  const voiceSetting: Record<string, unknown> = {
    voice_id: input.providerVoiceId,
    speed: style.speed ?? 1,
    vol: style.vol ?? 1,
    pitch: style.pitch ?? 0,
  };
  if (style.emotion) voiceSetting["emotion"] = style.emotion;

  const body: Record<string, unknown> = {
    model: input.model,
    text,
    stream: false,
    voice_setting: voiceSetting,
    audio_setting: {
      format: "mp3",
      sample_rate: 32000,
      bitrate: 128000,
      channel: 1,
    },
    output_format: "hex",
  };
  if (style.voiceModify && Object.keys(style.voiceModify).length > 0) {
    body["voice_modify"] = style.voiceModify;
  }
  if (style.languageBoost) body["language_boost"] = style.languageBoost;
  if (style.textNormalizationMode) body["text_normalization_mode"] = style.textNormalizationMode;

  const json = await requestJson("/v1/t2a_v2", body, "t2a_v2", 120_000);
  const data = json["data"] as Record<string, unknown> | undefined;
  const hex = typeof data?.["audio"] === "string" ? data["audio"] : "";
  if (!hex) throw new VoiceProviderError("MiniMax t2a_v2 没有返回音频");
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    throw new VoiceProviderError("MiniMax t2a_v2 返回的音频不是合法 hex");
  }
  return Buffer.from(hex, "hex");
}
