/**
 * 行为模型的数学验证。
 *
 * ★ 目的：证明 behavior.json 里的 p 不是装饰。
 *   对每个情境跑 N 轮采样，比较「经验频率」与「配置概率 × modifiers」，
 *   偏差必须落在二项分布允许的范围内。
 *
 * 用法：node --experimental-strip-types scripts/check-behavior.ts
 */

import { applyModifiers, loadBehaviorForPersona, memoryMultipliers, sampleTurn, type ActName, type BehaviorSpec } from "../modules/agent/behavior.ts";
import { makeRng } from "../modules/shared/rng.ts";
import type { Affect } from "../modules/agent/types.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";

// ★ 人格是数据：验证的是当前活跃人格的 behavior，不写死 virgo。
const spec = loadBehaviorForPersona(resolveDefaultPersonaId() ?? "virgo");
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
      `强制沉默 ${((silent / N) * 100).toFixed(0)}% · 均值 ${(sumCount / N).toFixed(2)} 条 · 最大 ${maxCount} · ` +
      [1, 2, 3, 5, 8, 12].map((k) => `${k}条/${(((msgCounts[k] ?? 0) / N) * 100).toFixed(1)}%`).join(" "),
  );
}

console.log("\n── 余念 attemptRate 的状态调制 ──");
{
  // ★ 读 seed 配置（进 git，是权威副本）。测试模式下 loadBehavior("virgo")
  //   指向临时目录拿不到真实数，所以这里直接读文件。
  const seed = JSON.parse(
    readFileSync(join(PROJECT_ROOT, "seed/personas/virgo/behavior.json"), "utf8"),
  ) as BehaviorSpec;
  const base = seed.afterthought?.attemptRate ?? 0.4;
  const rules = seed.modifiers?.["afterthought"];
  const bounds = seed.bounds?.["afterthought"];
  if (!rules || rules.length === 0) {
    console.log("  ✗ seed 里没有 afterthought modifiers");
    failures++;
  } else {
    const rate = (signals: string[]) =>
      applyModifiers(base, rules, new Set(signals), bounds);
    const cases: Array<[string, string[], number]> = [
      ["基线（无信号）", [], 0.4],
      ["对方难过", ["userNegative"], 0.72],
      ["亲密度高", ["intimacyGt50"], 0.6],
      ["只是打招呼", ["userInputTiny"], 0.12],
      ["没精力+退缩+招呼", ["energyLt30", "withdrawalGt60", "userInputTiny"], 0.02],
      ["难过+亲密度高（顶到上限）", ["userSad", "intimacyGt50"], 0.9],
    ];
    for (const [label, signals, expect] of cases) {
      const got = rate(signals);
      const ok = Math.abs(got - expect) < 1e-9;
      if (!ok) failures++;
      console.log(`  ${ok ? "✓" : "✗"} ${label}：${got.toFixed(3)}${ok ? "" : `（期望 ${expect}）`}`);
    }
  }
}

console.log("\n── 记忆 → 行为（memoryModifiers）──");
{
  const seed = JSON.parse(
    readFileSync(join(PROJECT_ROOT, "seed/personas/virgo/behavior.json"), "utf8"),
  ) as BehaviorSpec;
  if (!seed.memoryModifiers || seed.memoryModifiers.length === 0) {
    console.log("  ✗ seed 里没有 memoryModifiers");
    failures++;
  } else {
    // 1. 纯函数：命中主题 → 乘数合并
    const noMem = memoryMultipliers(seed, new Set<string>());
    if (Object.keys(noMem).length === 0) console.log("  ✓ 无命中时乘数表为空");
    else { failures++; console.log(`  ✗ 无命中时乘数表为空 — ${JSON.stringify(noMem)}`); }

    const hit = memoryMultipliers(seed, new Set(["失眠"]));
    const expectComfort = 1.3;
    if (Math.abs((hit["comfort"] ?? 1) - expectComfort) < 1e-9) console.log("  ✓ 命中「失眠」→ comfort ×1.3");
    else { failures++; console.log(`  ✗ 命中「失眠」→ comfort ×1.3 — ${JSON.stringify(hit)}`); }
    if (Math.abs((hit["afterthought"] ?? 1) - 1.3) < 1e-9) console.log("  ✓ 余念也吃记忆乘数（×1.3）");
    else { failures++; console.log(`  ✗ 余念也吃记忆乘数 — ${JSON.stringify(hit)}`); }

    // 2. 集成：sampleTurn 里 comfort 概率 = 0.55 × 1.3，夹 bounds 后
    const ctx = {
      userText: "今天还行",
      energy: 0.8,
      affect: baseAffect(),
      consecutiveQuestions: 0,
      verbosity: 0.3,
      memoryTopics: new Set(["失眠"]),
    };
    const s = sampleTurn(seed, ctx, makeRng(12345));
    const comfortP = s.probabilities["comfort"];
    const expected = Math.min(0.95, 0.55 * 1.3); // bounds comfort = [0, 0.95]
    if (Math.abs(comfortP - expected) < 1e-9) console.log(`  ✓ 采样概率吃到记忆乘数（comfort ${comfortP.toFixed(3)}）`);
    else { failures++; console.log(`  ✗ 采样概率吃到记忆乘数 — comfort=${comfortP}，期望 ${expected}`); }

    // 3. 不相关主题不影响
    const s2 = sampleTurn(seed, { ...ctx, memoryTopics: new Set(["无关主题"]) }, makeRng(12345));
    if (Math.abs(s2.probabilities["comfort"] - 0.55) < 1e-9) console.log("  ✓ 无关主题不改概率");
    else { failures++; console.log(`  ✗ 无关主题不改概率 — ${s2.probabilities["comfort"]}`); }
  }
}

console.log(failures === 0 ? "\nPASS（所有经验频率与配置概率一致）" : `\nFAIL（${failures} 项偏离超出容差）`);
process.exitCode = failures === 0 ? 0 : 1;
