/**
 * 行为模型的数学验证。
 *
 * ★ 目的：证明 behavior.json 里的 p 不是装饰。
 *   对每个情境跑 N 轮采样，比较「经验频率」与「配置概率 × modifiers」，
 *   偏差必须落在二项分布允许的范围内。
 *
 * 用法：node --experimental-strip-types scripts/check-behavior.ts
 */

import { loadBehavior, sampleTurn, type ActName } from "../src/behavior.ts";
import { makeRng } from "../src/rng.ts";
import type { Affect } from "../src/types.ts";

const spec = loadBehavior("virgo");
const N = 40000;

function baseAffect(over: Partial<Affect> = {}): Affect {
  return {
    mood: 0.075,
    moodBaseline: 0.075,
    intimacy: 0.15,
    withdrawal: 0,
    lastUserAt: null,
    lastAgentAt: null,
    unansweredOutreach: 0,
    ended: false,
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

interface Case {
  label: string;
  userText: string;
  energy: number;
  affect: Affect;
  consecutiveQuestions: number;
}

const cases: Case[] = [
  { label: "基线（中性短句）", userText: "今天还行", energy: 0.8, affect: baseAffect(), consecutiveQuestions: 0 },
  { label: "对方难过", userText: "今天真的很难受，撑不住了", energy: 0.8, affect: baseAffect(), consecutiveQuestions: 0 },
  { label: "对方提问", userText: "你说我该怎么办", energy: 0.8, affect: baseAffect(), consecutiveQuestions: 0 },
  { label: "退缩中", userText: "今天还行", energy: 0.8, affect: baseAffect({ withdrawal: 0.7 }), consecutiveQuestions: 0 },
  { label: "精力极低", userText: "今天还行", energy: 0.15, affect: baseAffect(), consecutiveQuestions: 0 },
  { label: "已连问2轮", userText: "今天还行", energy: 0.8, affect: baseAffect(), consecutiveQuestions: 2 },
];

const actsToShow: ActName[] = ["silence", "askQuestion", "giveAdvice", "comfort", "disagree", "initiateTopic"];

let failures = 0;

for (const c of cases) {
  const rng = makeRng(12345);
  const counts: Record<string, number> = {};
  const chars: number[] = [];
  const msgCounts: Record<number, number> = {};
  let silent = 0;
  let sumCount = 0;
  let maxCount = 0;
  let target: Record<string, number> = {};

  for (let i = 0; i < N; i++) {
    const s = sampleTurn(
      spec,
      {
        userText: c.userText,
        energy: c.energy,
        affect: c.affect,
        consecutiveQuestions: c.consecutiveQuestions,
        verbosity: 0.3,
      },
      rng,
    );
    if (i === 0) target = s.probabilities as unknown as Record<string, number>;
    for (const [k, v] of Object.entries(s.acts)) if (v) counts[k] = (counts[k] ?? 0) + 1;
    chars.push(s.sentenceChars);
    msgCounts[s.messageCount] = (msgCounts[s.messageCount] ?? 0) + 1;
    if (s.messageCount === 0) silent++;
    sumCount += s.messageCount;
    if (s.messageCount > maxCount) maxCount = s.messageCount;
  }

  console.log(`\n── ${c.label} ──`);
  const parts: string[] = [];
  for (const act of actsToShow) {
    const empirical = ((counts[act] ?? 0) / N) * 100;
    const configured = (target[act] ?? 0) * 100;
    // 二项分布 3σ 容差（p 很小时放宽到 0.3 个百分点）
    const sigma = Math.sqrt((target[act] ?? 0) * (1 - (target[act] ?? 0)) / N) * 100;
    const tol = Math.max(sigma * 3, 0.3);
    const ok = Math.abs(empirical - configured) <= tol;
    if (!ok) failures++;
    parts.push(`${act} ${configured.toFixed(1)}%→${empirical.toFixed(1)}%${ok ? "" : " ✗"}`);
  }
  console.log("  " + parts.join("  "));

  const sorted = [...chars].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.floor(sorted.length * p)] ?? 0;
  console.log(
    `  单句 p50=${q(0.5)} p90=${q(0.9)} max=${sorted[sorted.length - 1]}  ` +
      `不回 ${((silent / N) * 100).toFixed(0)}% · 均值 ${(sumCount / N).toFixed(2)} 条 · 最大 ${maxCount} · ` +
      [1, 2, 3, 5, 8, 12].map((k) => `${k}条/${(((msgCounts[k] ?? 0) / N) * 100).toFixed(1)}%`).join(" "),
  );
}

console.log(failures === 0 ? "\nPASS（所有经验频率与配置概率一致）" : `\nFAIL（${failures} 项偏离超出容差）`);
process.exitCode = failures === 0 ? 0 : 1;
