/**
 * Mira —— 残像的生成端。
 *
 * 见 docs/mira-spec.md §3 / §6：
 *   唯一目标函数是**保真**。不顺从、不讨好、不优化舒适。
 *
 * 做法：把 L3 测出来的风格特征翻译成给模型的硬约束，
 * 再用本人真实消息当 few-shot，生成"像他会说的话"。
 */

import type { LlmConfig } from "./llm.ts";
import { chat } from "./llm.ts";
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
      `偶尔会到 ${f.chars.p90} 字。**不要写得比这更长。**`,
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
  if (f.endParticle > 0.1) lines.push(`${pct(f.endParticle)} 的消息以语气词收尾（啊/吧/呢/了/的）。`);

  // 只有真的存在多条成轮时才写这条，否则是噪声
  if (f.messagesPerTurn.p90 > 1 && f.turns > 1) {
    lines.push(
      `每轮发 ${f.messagesPerTurn.p50} 条（p90 ${f.messagesPerTurn.p90} 条），不要一次发一大段。`,
    );
  }

  return lines.join("\n");
}

/** 从真实消息构建残像档案 */
export function buildMiraProfile(
  messages: readonly StyledMessage[],
  facet: string,
  exemplarCount = 12,
): MiraProfile {
  const features = extractStyle(messages, "user");
  const real = messages.filter((m) => m.role === "user").map((m) => m.content.trim()).filter(Boolean);

  // 均匀取样，覆盖整段对话而不是只取开头
  const step = Math.max(1, Math.floor(real.length / exemplarCount));
  const exemplars = real.filter((_, i) => i % step === 0).slice(0, exemplarCount);

  return {
    facet,
    features,
    exemplars,
    constraints: describeFeatures(features),
  };
}

/** 生成一条（或一组）"像他会说的话" */
export async function generateAsMira(
  llm: LlmConfig,
  profile: MiraProfile,
  prompt: string,
  options: { temperature?: number } = {},
): Promise<string[]> {
  const system = [
    `你在复现一个人说话的方式。下面是他的实测风格参数：`,
    ``,
    profile.constraints,
    ``,
    `他的真实原话（只学说话方式，不要复用内容）：`,
    ...profile.exemplars.map((e) => `· ${e}`),
    ``,
    `根据这些，用**他的方式**说下面这句话的回应。只输出他会发出的内容，不要解释。`,
  ].join("\n");

  const reply = await chat(
    llm,
    [
      { role: "system", content: system },
      { role: "user", content: prompt },
    ],
    { temperature: options.temperature ?? 1.0 },
  );

  return reply
    .split("\n")
    .map((l) => l.replace(/^\s*\d+[.、)]\s*/, "").trim())
    .filter((l) => l.length > 0);
}
