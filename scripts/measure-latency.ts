/**
 * 端到端延迟测量。
 *
 * ★ 为什么这件事重要：
 *   聊天产品里，"多久回"和"回什么"一样影响真实感。
 *   她 8 秒才说一句，读起来就是机器；0.2 秒蹦出来，也不像人。
 *
 *   而现在的延迟有三层叠加：
 *     1. 真实 LLM 调用
 *     2. thinkDelayMs(energy, replyChars) —— 刻意的"看到消息、想一下"
 *     3. interMessageDelayMs(text) —— 多条消息之间的打字间隔
 *
 *   从来没有量过总时长。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/measure-latency.ts [--turns=8]
 */

import { join } from "node:path";
import { cpSync, mkdirSync, rmSync } from "node:fs";

import { readLlmConfig } from "../src/llm.ts";
import { personaDir } from "../src/paths.ts";
import { Session, interMessageDelayMs, thinkDelayMs } from "../src/session.ts";

const PROMPTS = [
  "在吗",
  "今天面试没过，第二轮被刷了",
  "你说我是不是不太适合跟人打交道",
  "有时候撑得住，有时候又觉得没意思",
  "算了，不想说了",
  "嗯",
  "那你觉得我该怎么办",
  "随便聊聊吧",
];

const DIR = "/Users/chenjiaqing/work/agent/pygmalion/_lat";

async function main(): Promise<void> {
  const tArg = process.argv.find((a) => a.startsWith("--turns="));
  const n = Math.min(tArg ? Number(tArg.split("=")[1]) : 8, PROMPTS.length);

  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  for (const f of ["config.json", "persona.md", "behavior.json"]) {
    cpSync(join(personaDir("virgo"), f), `${DIR}/${f}`);
  }

  process.env["PYGMALION_NOW"] ??= "2026-11-24T15:00:00";
  const session = new Session("_lat", readLlmConfig());

  console.log(`跑 ${n} 轮，测端到端耗时\n`);
  const totals: number[] = [];
  const perceiveds: number[] = [];

  for (let i = 0; i < n; i++) {
    const prompt = PROMPTS[i] as string;
    const t0 = Date.now();
    const out = await session.respond(prompt);
    const ms = Date.now() - t0;
    totals.push(ms);

    const energy = session.energyNow();
    const think = thinkDelayMs(energy, out.join("").length, prompt);
    const typing = out.reduce((acc, m) => acc + interMessageDelayMs(m), 0);
    const simulated = think + typing;

    // ★ respond() 本身不含模拟延迟 —— thinkDelay / interMessageDelay
    //   是在 CLI 和 web 的发送层应用的。所以用户感知的总时长是两者之和。
    const perceived = ms + simulated;
    perceiveds.push(perceived);
    console.log(
      `  ${String(i + 1).padStart(2)}. 感知 ${(perceived / 1000).toFixed(2)}s = ` +
        `调用 ${(ms / 1000).toFixed(2)}s + 模拟 ${(simulated / 1000).toFixed(2)}s` +
        `  ${session.lastTurnSilent ? "（沉默）" : `${out.join("").length} 字`}`,
    );
  }

  const sorted = [...perceiveds].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

  const rawSorted = [...totals].sort((a, b) => a - b);
  const rq = (p: number) => rawSorted[Math.min(rawSorted.length - 1, Math.floor(rawSorted.length * p))] ?? 0;
  console.log(`\nLLM 调用本身：p50 ${(rq(0.5) / 1000).toFixed(2)}s   p90 ${(rq(0.9) / 1000).toFixed(2)}s`);
  console.log(`用户感知（含模拟延迟，不含前端渲染）：`);
  console.log(`  p50 ${(q(0.5) / 1000).toFixed(2)}s   p90 ${(q(0.9) / 1000).toFixed(2)}s   max ${(sorted[sorted.length - 1]! / 1000).toFixed(2)}s`);

  const p50 = q(0.5) / 1000;
  // 目标区间是需求定的：至少 5 秒，正常不超过 12 秒（没说完时最多到 16 秒）
  console.log(
    p50 < 5
      ? "\n→ 偏快：短于 5 秒会像秒回。"
      : p50 <= 13
        ? "\n→ 在目标区间（5–12 秒；没说完时最多再 +4 秒）。"
        : "\n→ 偏慢：超过 13 秒会让人觉得卡住。",
  );

  rmSync(DIR, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
  rmSync(DIR, { recursive: true, force: true });
});
