/**
 * 余念通道的实测。
 *
 * 见 docs/mira-spec.md 之前的设计：对话后以一定概率留下一个"后来还在想的事"，
 * 过一阵才提出来 —— 这是让她的输出不再是你那句话的函数的唯一通道。
 *
 * 从没验证过。这里量三件事：
 *   1. 生成率：多少轮真的留下了余念
 *   2. 溢出率：到点之后有没有真的说出口
 *   3. 内容是否指向具体的东西（而不是"我一直在想你说的"这种空话）
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/virgo-afterthought.ts [--turns=6]
 */

import { join } from "node:path";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { readLlmConfig } from "../src/llm.ts";
import type { Mind } from "../src/mind.ts";
import { personaDir } from "../src/paths.ts";
import { Session } from "../src/session.ts";

const TURNS = [
  "我今天面试没过，第二轮被刷了，前面聊得都还行",
  "有时候觉得自己能撑住，有时候又觉得没意思",
  "我好像不太适合跟人打交道",
  "算了，不想说了",
  "你说我是不是把这件事想得太重了",
  "最近总在想，如果当初没走这条路会不会不一样",
];

const DIR = "/Users/chenjiaqing/work/agent/pygmalion/_atest";

function forceDue(): void {
  const path = `${DIR}/memory/mind.json`;
  try {
    const mind = JSON.parse(readFileSync(path, "utf8")) as Mind;
    // ★ 必须和 Session 用同一个时间锚点。
    //   直接拿真实时间会让 dueAt 永远晚于 session 的 now，溢出永远不触发。
    const anchor = process.env["PYGMALION_NOW"];
    const base = anchor ? Date.parse(anchor) : Date.now();
    const now = new Date(base - 1000).toISOString();
    for (const t of mind.thoughts) t.dueAt = now;
    writeFileSync(path, JSON.stringify(mind, null, 2), "utf8");
  } catch {
    /* 还没有 mind.json */
  }
}

function readThoughts(): Mind["thoughts"] {
  try {
    return (JSON.parse(readFileSync(`${DIR}/memory/mind.json`, "utf8")) as Mind).thoughts;
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  const tArg = process.argv.find((a) => a.startsWith("--turns="));
  const n = tArg ? Number(tArg.split("=")[1]) : 6;

  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  for (const f of ["config.json", "persona.md", "behavior.json"]) {
    cpSync(join(personaDir("virgo"), f), `${DIR}/${f}`);
  }

  process.env["PYGMALION_SPILL_P"] = "1";
  process.env["PYGMALION_SPILL_FORCE_DUE"] = "1";
  process.env["PYGMALION_NOW"] ??= "2026-11-24T15:00:00";

  const session = new Session("_atest", readLlmConfig());
  let created = 0;
  let spilled = 0;
  const thoughts: string[] = [];
  const sources: string[] = [];
  const spilledSet = new Set<string>();

  for (let i = 0; i < n; i++) {
    const prompt = TURNS[i % TURNS.length] ?? "";

    // ★ 余念是异步生成的，必须等它写盘后再读。
    //   第一版没等，读到的条数远少于真实值（8 条有效只读到 2 条），
    //   于是误判成"生成率只有一半"。
    const before = readThoughts().length;
    const pendingBefore = readThoughts();
    const out = await session.respond(prompt);
    await new Promise((r) => setTimeout(r, 5000));
    const after = readThoughts();

    // ★ 溢出检测必须在轮内做：强制到期时，余念在当轮就会被消费掉，
    //   等到最后再查必然是空的（第一版就是这么误判成 0 的）。
    const text = out.join(" / ");
    const used = pendingBefore.filter((t) => text.includes(t.text.slice(0, 10)));
    if (used.length > 0) {
      for (const u of used) {
        if (spilledSet.has(u.text)) continue;
        spilledSet.add(u.text);
        spilled++;
      }
      console.log(`  ⟳ 溢出：${used.map((u) => u.text).join("；")}`);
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
  console.log(`  溢出次数：${spilled} 次（强制到期模式下，每条余念下一轮必被取出）`);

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

  rmSync(DIR, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
  rmSync(DIR, { recursive: true, force: true });
});
