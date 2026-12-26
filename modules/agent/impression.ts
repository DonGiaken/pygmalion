/**
 * 印象层 —— 她接触外部世界后留下的东西。
 *
 * 见 docs/feature-social-browsing.md §3：
 *
 *   "完整存档是反人类的。人类记忆是重构而非回放、情绪权重 > 事实权重、
 *    只留印象、遗忘是默认、会被后来的事改写。"
 *
 * ★ 核心约束：**detail 永远为空**。
 *   原文不保留，所以她无法回放，只能想起。
 *   用户问"他具体说了什么" → "记不太清了，就是挺难受的。"
 *   **这不是缺陷，这就是人类。**
 *
 * ★ 权重不对称（spec §2.2）：
 *   外部互动**只能**写进 state（临时情绪），永远不能写 identity / facts。
 *   所以这个模块的产出只喂给 affect，不碰记忆库里的事实。
 */

import { logWarn } from "../shared/log.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type Decay = "fast" | "normal" | "slow";

export interface Impression {
  id: string;
  /** 极简摘要，**不是原文** */
  what: string;
  /** "陌生人" / "弹幕" / "评论区" —— 无 ID、无链接、不可回溯 */
  who: string;
  when: string;
  /** 情绪标记 -1..1 */
  feel: number;
  /** 强度 0..1，决定衰减速度 */
  intensity: number;
  decay: Decay;
  /** ★ 故意为空。原文永不保留。 */
  detail: null;
  /** 来源类型（bilibili / x / hn），用于统计，不含内容 */
  source: string;
}

/** 半衰期（小时）。负面事件按 spec 衰减更慢。 */
function halfLifeHours(imp: Impression): number {
  const base = imp.decay === "fast" ? 8 : imp.decay === "slow" ? 96 : 30;
  // 负面记得更久：人类对威胁的记忆有优先权
  return imp.feel < 0 ? base * 1.6 : base;
}

/** 当前权重 0..1 */
export function freshness(imp: Impression, now: Date): number {
  const age = (now.getTime() - Date.parse(imp.when)) / 3_600_000;
  if (!Number.isFinite(age) || age < 0) return imp.intensity;
  return imp.intensity * Math.exp((-age * Math.LN2) / halfLifeHours(imp));
}

export function impressionsPath(dir: string): string {
  return join(dir, "impressions.jsonl");
}

export function loadImpressions(dir: string): Impression[] {
  const path = impressionsPath(dir);
  if (!existsSync(path)) return [];
  const out: Impression[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line) as Impression;
      // 防御：任何实现都不该让 detail 有值
      out.push({ ...raw, detail: null });
    } catch (error) {
      logWarn("impression/load", error);
      /* 跳过坏行 */
    }
  }
  return out;
}

export function saveImpressions(dir: string, list: readonly Impression[]): void {
  mkdirSync(dir, { recursive: true });
  // 只保留还"想得起来"的；忘掉是默认行为
  writeFileSync(
    impressionsPath(dir),
    list.map((i) => JSON.stringify(i)).join("\n") + (list.length > 0 ? "\n" : ""),
    "utf8",
  );
}

export function addImpression(
  dir: string,
  input: {
    what: string;
    who: string;
    feel: number;
    intensity: number;
    decay?: Decay;
    source: string;
  },
  now: Date,
): Impression {
  const imp: Impression = {
    id: randomUUID(),
    what: input.what.trim().slice(0, 60),
    who: input.who,
    when: now.toISOString(),
    feel: Math.max(-1, Math.min(1, input.feel)),
    intensity: Math.max(0, Math.min(1, input.intensity)),
    decay: input.decay ?? (input.feel < 0 ? "slow" : "normal"),
    detail: null,
    source: input.source,
  };
  const list = loadImpressions(dir);
  list.push(imp);
  saveImpressions(dir, prune(list, now));
  return imp;
}

/** 丢掉已经淡忘的（权重低于 0.05） */
export function prune(list: readonly Impression[], now: Date): Impression[] {
  return list.filter((i) => freshness(i, now) >= 0.05);
}

/**
 * 把印象聚合成一个**很小的**情绪偏移。
 *
 * ★ 上限刻意压得很低（±0.12）：
 *   外部互动只能轻轻推动她的状态，不能改变她是谁。
 *   这是 spec §2.2 权重不对称的实现。
 */
export function aggregateMoodDelta(list: readonly Impression[], now: Date): number {
  const active = prune(list, now);
  if (active.length === 0) return 0;
  const sum = active.reduce((acc, i) => acc + i.feel * freshness(i, now), 0);
  // 样本越多，边际影响越小（陌生人单条言论统计上更可能是噪音）
  const damped = sum / Math.sqrt(active.length);
  return Math.max(-0.12, Math.min(0.12, damped * 0.18));
}

/**
 * 给 prompt 用的一段"见闻"。
 *
 * ★ 只给模糊印象，不给任何原文、ID、链接。
 *   她"记得"的是感受和大概，不是可回放的记录。
 */
export function describeImpressions(list: readonly Impression[], now: Date, limit = 3): string {
  const active = prune(list, now)
    .map((i) => ({ i, w: freshness(i, now) }))
    .sort((a, b) => b.w - a.w)
    .slice(0, limit);
  if (active.length === 0) return "";

  const lines = active.map(({ i }) => {
    const tone = i.feel <= -0.3 ? "不太舒服" : i.feel >= 0.3 ? "还挺有意思" : "说不上来";
    return `· ${i.what}（当时${tone}）`;
  });

  return [
    "# 你最近在外面看到的",
    "",
    ...lines,
    "",
    "这些是你自己看到的，不是他告诉你的。",
    "**具体细节已经记不清了**，只记得大概和当时的感受 —— 别装作能复述。",
  ].join("\n");
}
