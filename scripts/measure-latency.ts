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

import { basename, dirname, join, resolve } from "node:path";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";

import { assertNotRealData, personaDir, personasRoot } from "../modules/shared/paths.ts";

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


// 演示只借用源人格文件；记忆使用进程内 test repository，绝不接触远端 owner。
let temporaryDir: string | undefined;
let session: import("../modules/agent/session.ts").Session | undefined;
function createTestPersona(): string {
  const source = personaDir("virgo");
  process.env["PYGMALION_TEST"] = "1";
  process.env["PYGMALION_NO_CHATLOG"] = "1";
  mkdirSync(personasRoot(), { recursive: true });
  const root = realpathSync(personasRoot());
  const dir = mkdtempSync(join(root, "_lat-"));
  temporaryDir = dir;
  assertNotRealData(dir);
  for (const file of ["config.json", "persona.md", "behavior.json"]) cpSync(join(source, file), join(dir, file));
  return dir;
}
async function cleanup(): Promise<void> {
  try {
    if (session) {
      await session.flush();
      await session.memory.flushEmbeddings();
    }
  } finally {
    if (temporaryDir) {
      const target = resolve(temporaryDir);
      const root = realpathSync(personasRoot());
      assertNotRealData(target);
      if (dirname(target) !== root || !basename(target).startsWith("_lat-")
        || lstatSync(target).isSymbolicLink() || realpathSync(target) !== target) {
        throw new Error(`拒绝删除未验证的测试目录：${target}`);
      }
      rmSync(target, { recursive: true });
      temporaryDir = undefined;
    }
  }
}

async function main(): Promise<void> {
  const tArg = process.argv.find((a) => a.startsWith("--turns="));
  const n = Math.min(tArg ? Number(tArg.split("=")[1]) : 8, PROMPTS.length);

  const dir = createTestPersona();
  const { readLlmConfig } = await import("../modules/shared/llm.ts");
  const { Session, interMessageDelayMs, thinkDelayMs } = await import("../modules/agent/session.ts");

  process.env["PYGMALION_NOW"] ??= "2026-11-24T15:00:00";
  session = new Session(basename(dir), readLlmConfig());
  await session.ready();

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

}

main().finally(cleanup).catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
});
