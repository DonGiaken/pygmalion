/**
 * 余念通道的实测 —— 2026-12 重新定义后的版本。
 *
 * ★ 旧机制（到点强制发送）已被推翻：实测它整轮劫持用户消息，
 *   "我报名考驾照" → 回一条几天前的旧念头，答非所问。
 *
 * 新机制：余念只作为**资料**写进下一轮的资料块
 *   （"你之前留在心里的事"），由模型自然决定提不提，绝不强制发送。
 *
 * 这里量三件事：
 *   1. 生成率：多少轮真的留下了余念
 *   2. 提出率：到点的念头有多少真的进了下一轮的资料块
 *   3. 内容质量：是否指向具体的东西、引文是否属实
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/virgo-afterthought.ts [--turns=6]
 */

import { basename, dirname, join, resolve } from "node:path";
import { logWarn } from "../src/log.ts";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { assertNotRealData, personaDir, personasRoot } from "../src/paths.ts";

import type { Mind } from "../src/mind.ts";

const TURNS = [
  "我今天面试没过，第二轮被刷了，前面聊得都还行",
  "有时候觉得自己能撑住，有时候又觉得没意思",
  "我好像不太适合跟人打交道",
  "算了，不想说了",
  "你说我是不是把这件事想得太重了",
  "最近总在想，如果当初没走这条路会不会不一样",
];

let DIR: string;

function forceDue(): void {
  const path = `${DIR}/memory/mind.json`;
  try {
    const mind = JSON.parse(readFileSync(path, "utf8")) as Mind;
    // ★ 必须和 Session 用同一个时间锚点。
    const anchor = process.env["PYGMALION_NOW"];
    const base = anchor ? Date.parse(anchor) : Date.now();
    const now = new Date(base - 1000).toISOString();
    for (const t of mind.thoughts) t.dueAt = now;
    writeFileSync(path, JSON.stringify(mind, null, 2), "utf8");
  } catch (error) {
          logWarn("virgo-afterthought", error);
    /* 还没有 mind.json */
  }
}

function readThoughts(): Mind["thoughts"] {
  try {
    return (JSON.parse(readFileSync(`${DIR}/memory/mind.json`, "utf8")) as Mind).thoughts;
  } catch (error) {
          logWarn("virgo-afterthought", error);
    return [];
  }
}

// 演示只借用源人格文件；记忆使用进程内 test repository，绝不接触远端 owner。
let temporaryDir: string | undefined;
let session: import("../src/session.ts").Session | undefined;
function createTestPersona(): string {
  const source = personaDir("virgo");
  process.env["PYGMALION_TEST"] = "1";
  process.env["PYGMALION_NO_CHATLOG"] = "1";
  mkdirSync(personasRoot(), { recursive: true });
  const root = realpathSync(personasRoot());
  const dir = mkdtempSync(join(root, "_atest-"));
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
      if (dirname(target) !== root || !basename(target).startsWith("_atest-")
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
  const n = tArg ? Number(tArg.split("=")[1]) : 6;

  DIR = createTestPersona();

  // ★ LLM_TRACE 必须在 import llm.ts 之前设置（模块顶层读取开关）。
  process.env["LLM_TRACE"] = "1";
  process.env["LLM_TRACE_LOG"] = `${DIR}/llm.log`;
  process.env["PYGMALION_NOW"] ??= "2026-11-24T15:00:00";

  const { readLlmConfig } = await import("../src/llm.ts");
  const { Session } = await import("../src/session.ts");

  session = new Session(basename(DIR), readLlmConfig());
  await session.ready();
  let created = 0;
  let offered = 0;
  let dueRounds = 0;
  const thoughts: string[] = [];
  const sources: string[] = [];

  for (let i = 0; i < n; i++) {
    const prompt = TURNS[i % TURNS.length] ?? "";

    const dueBefore = readThoughts().filter((t) => {
      const due = Date.parse(t.dueAt);
      return Number.isFinite(due) && due <= Date.now();
    });
    if (dueBefore.length > 0) dueRounds++;

    const before = readThoughts().length;
    const out = await session.respond(prompt);
    await session.flush();
    const after = readThoughts();

    // 本轮被提供的念头 = 开始时到期、结束时已不在（被消费进资料块）
    const consumed = dueBefore.filter(
      (t) => !after.some((a) => a.id === t.id),
    );
    if (consumed.length > 0) {
      offered++;
      console.log(`  ⟳ 提出（进资料块）：${consumed.map((u) => u.text).join("；")}`);
    }

    const fresh = after.slice(before);
    if (fresh.length > 0) {
      created++;
      for (const t of fresh) {
        thoughts.push(t.text);
        sources.push(prompt);
      }
    }

    // 把到期时间拉到现在，下一轮必然可被取出
    forceDue();

    const reply = out.join(" / ");
    console.log(`\n第 ${i + 1} 轮`);
    console.log(`  你：${prompt.slice(0, 30)}`);
    console.log(`  她：${reply.slice(0, 60)}`);
    if (fresh.length > 0) console.log(`  ⟳ 留下余念：${fresh.map((t) => t.text).join("；")}`);
  }

  console.log(`\n── 结果 ──`);
  const st = session.afterthoughtStats;
  console.log(
    `  余念尝试 ${st.attempts} 次 → 有效 ${st.valid} 条，被丢弃 ${st.discarded} 条（[无]/超长）`,
  );
  console.log(`  留下余念：${created}/${n} 轮 = ${((created / n) * 100).toFixed(0)}%`);
  console.log(
    `  提出率：${offered}/${dueRounds} 个有到期余念的轮次 = ${dueRounds > 0 ? ((offered / dueRounds) * 100).toFixed(0) : 0}%` +
      `（到点念头进入本轮资料块，由模型决定说不说）`,
  );

  if (thoughts.length > 0) {
    console.log(`\n余念内容：`);
    for (const t of thoughts) console.log(`  · ${t}`);
    // 质量粗判：是否出现"具体指代"
    const vague = thoughts.filter((t) => /一直在想|你说的|感觉|最近/.test(t) && t.length < 12);
    console.log(
      vague.length === 0
        ? `  内容质量：没有空洞表述`
        : `  内容质量：${vague.length} 条偏空（${vague.map((v) => v.slice(0, 14)).join("；")}）`,
    );
  }

  // ── 引文核对：余念里引用的原话，是不是他真的说过 ──
  //
  // ★ 不用 LLM 当裁判：实测它把「读懂言外之意」也判成编造，有强烈偏见
  //   （和噪声地板那次"永远说不同的人"是同一个毛病）。
  //   改成确定性的：把引号里的内容拿去和他原话比对。
  if (thoughts.length > 0) {
    console.log(`\n引文核对（余念引用的原话是否真的出现过）：`);
    let ok = 0;
    for (let i = 0; i < thoughts.length; i++) {
      const thought = thoughts[i] ?? "";
      const source = (sources[i] ?? "").replace(/\s+/g, "");
      const quotes = [...thought.matchAll(/[“「『]([^”」』]{2,20})[”」』]/g)].map((m) => m[1] ?? "");
      if (quotes.length === 0) {
        console.log(`  –  无引文  ${thought.slice(0, 30)}`);
        continue;
      }
      const bad = quotes.filter((q) => !source.includes(q.replace(/\s+/g, "")));
      if (bad.length === 0) ok++;
      console.log(`  ${bad.length === 0 ? "✓ 引用属实" : `✗ 引文对不上: ${bad.join("、")}`}  ${thought.slice(0, 30)}`);
    }
    console.log(`  引文属实 ${ok}/${thoughts.length}`);
  }

}

main().finally(cleanup).catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
});
