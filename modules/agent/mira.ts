/**
 * Mira —— 残像的生成端。
 *
 * 见 docs/mira-spec.md §3 / §6：
 *   唯一目标函数是**保真**。不顺从、不讨好、不优化舒适。
 *
 * 做法：把 L3 测出来的风格特征翻译成给模型的硬约束，
 * 再用本人真实消息当 few-shot，生成"像他会说的话"。
 */

import type { LlmConfig } from "../shared/llm.ts";
import { chat } from "../shared/llm.ts";
import type { StyleFeatures } from "./style.ts";
import { extractStyle, type StyledMessage } from "./style.ts";

export interface MiraProfile {
  /** 切面名（对朋友 / 对 Virgo / 深夜…） */
  facet: string;
  features: StyleFeatures;
  /** 真实样本，用于 few-shot */
  exemplars: string[];
  /** 从特征生成的可读约束 */
  constraints: string;
  /** 真实的单条长度（用于 bootstrap 采样目标长度） */
  lengths: number[];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * 把数字翻译成指令。
 *
 * ★ 这一步是整个 Mira 的核心：**测量 → 约束**。
 *   不是让模型"模仿这个人"，是让它满足一组具体的统计性质。
 */
export function describeFeatures(f: StyleFeatures): string {
  const lines: string[] = [];

  lines.push(
    `单条消息长度：中位数 ${f.chars.p50} 字，多数落在 ${f.chars.p25}–${f.chars.p75} 字之间，` +
      `偶尔会到 ${f.chars.p90} 字，甚至更长 —— 大约每十条里有一条是长消息，` +
      `其余都很短。长短混着来才是他的节奏。`,
  );

  const punct: string[] = [];
  if (f.punctuation.period > 0.3) punct.push(`${pct(f.punctuation.period)} 的消息有句号`);
  if (f.punctuation.comma > 0.3) punct.push(`${pct(f.punctuation.comma)} 有逗号`);
  if (f.punctuation.none > 0.15) punct.push(`${pct(f.punctuation.none)} 完全不用标点`);
  if (f.punctuation.question > 0.2) punct.push(`${pct(f.punctuation.question)} 用问号`);
  if (f.punctuation.ellipsis > 0.05) punct.push(`${pct(f.punctuation.ellipsis)} 用省略号`);
  if (punct.length > 0) lines.push(`标点：${punct.join("；")}。`);

  if (f.emoji < 0.03) lines.push("不发表情（emoji 使用率接近 0）。");
  else lines.push(`偶尔发表情（约 ${pct(f.emoji)} 的消息里有）。`);

  if (f.latin > 0.3) {
    lines.push(`${pct(f.latin)} 的消息里夹英文单词或整句英文 —— 中英混写是常态，不要刻意避免。`);
  } else if (f.latin < 0.05) {
    lines.push("几乎不夹英文。");
  }

  if (f.endQuestion < 0.05) lines.push("很少用问号结尾提问。");
  // ★ 用拆分后的口径：软化词（吧呢啊）和语法词（了的吗）完全不是一回事。
  //   混在一起写会让模型以为"少用了/的"就是像，那会把句子写坏。
  if (f.endSoftening < 0.05) {
    lines.push("几乎不用「吧 / 呢 / 啊」这类软化词收尾 —— 那是很容易露馅的习惯。");
  } else {
    lines.push(`约 ${pct(f.endSoftening)} 的消息会以「吧 / 呢 / 啊」收尾，别多也别少。`);
  }

  // 只有真的存在多条成轮时才写这条，否则是噪声
  if (f.messagesPerTurn.p90 > 1 && f.turns > 1) {
    lines.push(
      `每轮发 ${f.messagesPerTurn.p50} 条（p90 ${f.messagesPerTurn.p90} 条），不要一次发一大段。`,
    );
  }

  return lines.join("\n");
}

/**
 * 从真实长度分布里采样一个目标长度。
 *
 * ★ 为什么必须在生成前采样：
 *   实测把分布写进提示词不管用 —— 模型默认写到约 60 字，而真人中位数是 31。
 *   改成逐条给一个具体目标，才有约束力。
 */
export function sampleTargetChars(
  f: StyleFeatures,
  lengths: readonly number[] = [],
  rng: () => number = Math.random,
): number {
  // ★ bootstrap：直接从真实长度里抽一个。
  //   比拟合对数正态准得多 —— 真实分布是"多数很短 + 极少数极长"的混合，
  //   用单一对数正态去拟合会把长尾压掉（实测 p90 差 64%）。
  if (lengths.length > 0) {
    return lengths[Math.floor(rng() * lengths.length)] ?? f.chars.p50;
  }
  return f.chars.p50;
}

/**
 * 采样"这条要不要完全不使用标点"。
 *
 * ★ 为什么逐条决定而不是写进提示词：
 *   和长度一样，"25% 的消息不打标点"这种概率描述对模型没有约束力，
 *   实测生成里无标点率只有 10%（真人 25%）。
 *   改成逐条掷一枚硬币，命中就明确要求"这条不要用任何标点"。
 */
export function sampleNoPunct(f: StyleFeatures, rng: () => number = Math.random): boolean {
  return rng() < f.punctuation.none;
}


/**
 * 剥掉句尾的**软化语气词**（吧/呢/啊/哦/呀/嘛/哈/诶/欸/喔）。
 *
 * ★ 为什么必须代码执行：
 *   实测真实语料 110 条里以语气词结尾的只有 14 条，而且全是
 *   了:6 吗:4 的:3 吧:1 —— **呢/啊/哦/呀 一次都没有**。
 *   而生成端是 20%，多出来的全是"吧/呢/啊"这种软化词。
 *
 *   了的吗 必须保留（语法和疑问），只剥软化词。
 */
// ★ 必须容忍"语气词 + 句尾标点"：'就早点睡吧。' 的最后一个字符是「。」，
//   只匹配行尾会让剥离完全失效（实测剥离后仍有 13% 以软化词结尾）。
const SOFTENING = /([吧呢啊哦呀嘛哈诶欸喔]+)([。！？!?.,，…]*)$/u;

export function stripSofteningParticles(text: string): string {
  const trimmed = text.replace(SOFTENING, "$2").trim();
  // 别把整句剥没了
  return trimmed.length > 0 ? trimmed : text;
}

/** 这条要不要保留软化语气词（真实使用率约 1%，所以默认剥） */
export function keepParticle(rng: () => number = Math.random): boolean {
  return rng() < 0.05;
}

/** 从真实消息构建残像档案 */
export function buildMiraProfile(
  messages: readonly StyledMessage[],
  facet: string,
  exemplarCount = 12,
): MiraProfile {
  const features = extractStyle(messages, "user");
  const real = messages.filter((m) => m.role === "user").map((m) => m.content.trim()).filter(Boolean);

  // ★ 分层取样：均匀抽样会漏掉两端的样本，
  //   而"极短无标点"和"很长"恰恰是最好认的特征。
  const buckets: Record<string, string[]> = {
    tiny: [],   // < 15 字
    short: [],  // 15–40
    mid: [],    // 40–100
    long: [],   // > 100
    bare: [],   // 完全无标点
    latin: [],  // 含英文（中英混写）
  };
  for (const t of real) {
    const n = t.length;
    if (n < 15) buckets["tiny"]?.push(t);
    else if (n < 40) buckets["short"]?.push(t);
    else if (n < 100) buckets["mid"]?.push(t);
    else buckets["long"]?.push(t);
    if (!/[。，,！!？?、；;：:]/.test(t) && n > 3) buckets["bare"]?.push(t);
    // ★ 中英混写是很强的个人特征：实测该用户 78% 的消息含拉丁字母，
    //   而生成端只有 57%。均匀抽样会稀释掉这一类，单独分一层。
    if (/[A-Za-z]/.test(t)) buckets["latin"]?.push(t);
  }

  const take = (arr: string[] | undefined, k: number): string[] => {
    if (!arr || arr.length === 0) return [];
    const step = Math.max(1, Math.floor(arr.length / k));
    return arr.filter((_, i) => i % step === 0).slice(0, k);
  };

  const per = Math.max(1, Math.floor(exemplarCount / 6));
  const exemplars = [
    ...take(buckets["tiny"], per),
    ...take(buckets["bare"], per),   // 无标点的优先展示
    ...take(buckets["latin"], per + 1), // 中英混写单独给权重
    ...take(buckets["short"], per),
    ...take(buckets["mid"], per),
    ...take(buckets["long"], per),
  ].slice(0, exemplarCount + 4);

  return {
    facet,
    features,
    exemplars,
    constraints: describeFeatures(features),
    lengths: real.map((t) => t.length),
  };
}

/** 镜子房间带进上下文的最近消息条数（含你自己那边） */
export const MIRA_HISTORY_LIMIT = 12;

/** 一条对话消息（与 chatlog 的角色映射无关的纯结构，便于单测） */
export interface MiraHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * 组装发给模型的完整消息列表。
 *
 * ★ 为什么必须有 history：
 *   镜子也不能是个"金鱼脑"——用户会引用两句话之前的事
 *   （"为什么突然提起这个"），没有历史就只能答非所问。
 *   历史由 server 从 mirror 会话（chatlog）里取，限最近若干条。
 */
export function buildMiraMessages(
  system: string,
  history: readonly MiraHistoryMessage[],
  prompt: string,
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const recent = history.slice(-MIRA_HISTORY_LIMIT);
  return [
    { role: "system", content: system },
    ...recent.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: prompt },
  ];
}

/** 生成一条（或一组）"像他会说的话" */
export async function generateAsMira(
  llm: LlmConfig,
  profile: MiraProfile,
  prompt: string,
  options: {
    temperature?: number;
    targetChars?: number;
    noPunct?: boolean;
    keepParticle?: boolean;
    /** 本房间的最近对话（限条数由 buildMiraMessages 统一裁） */
    history?: readonly MiraHistoryMessage[];
  } = {},
): Promise<string[]> {
  const targetChars = options.targetChars;
  const system = [
    `你在复现一个人说话的方式。下面是他的实测风格参数：`,
    ``,
    profile.constraints,
    ``,
    `他的真实原话（只学说话方式，不要复用内容）：`,
    ...profile.exemplars.map((e) => `· ${e}`),
    ``,
    targetChars !== undefined
      ? `★ 这一条的长度要接近 ${targetChars} 字（他这条就该这么长）。`
      : "",
    options.noPunct
      ? "★ 这一条完全不用标点符号。不打句号、逗号、问号，就像随手打几个字发出去。"
      : "",
    options.history && options.history.length > 0
      ? "下面是这个房间里之前的对话。回答时要接着上面说，不要重复已经说过的话。"
      : "",
    `根据这些，用**他的方式**说下面这句话的回应。只输出他会发出的内容，不要解释。`,
  ].join("\n");

  const reply = await chat(
    llm,
    buildMiraMessages(system, options.history ?? [], prompt),
    { temperature: options.temperature ?? 1.0 },
  );

  const lines = reply
    .split("\n")
    .map((l) => l.replace(/^\s*\d+[.、)]\s*/, "").trim())
    .filter((l) => l.length > 0);

  // ★ 提示词管不住标点，就在代码里执行。
  //   实测要求"不要用标点"后仍有 13% 落空（真人 25%），模型还是会补上句号。
  return options.noPunct
    ? lines.map((l) => l.replace(/[。，、；：！？,;:!?]/g, "").trim()).filter(Boolean)
    : lines;
}
