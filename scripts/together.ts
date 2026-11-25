/**
 * 治疗的两半放在一起。
 *
 * 见 docs/mira-spec.md §2：
 *   Virgo 陪着 —— 外面有个人撑着，你才敢往里看
 *   Mira  照见 —— 先看清自己是什么样，才谈得上改
 *   顺序不能反：一个还在崩的人照镜子，只会看见自己碎掉的样子。
 *
 * ★ 这里实现"照见"的方式，严格遵守 §5.5：
 *   不显示任何分数，只显示**偏移量** —— 而且不是绝对水平，是"你最近 vs 你平时"。
 *   绝对水平会让人开始表演自己；变化不会。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/together.ts <sessions.jsonl> [--every=6]
 */

import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { readLlmConfig } from "../src/llm.ts";
import { Session } from "../src/session.ts";
import { extractStyle, type StyledMessage } from "../src/style.ts";

type Json = Record<string, unknown>;

function loadUser(path: string): string[] {
  const out: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch { continue; }
    if (obj["type"] !== "user/message") continue;
    const c = (obj["data"] as Json | undefined)?.["content"];
    const t = Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("").trim() : "";
    if (t && !t.startsWith("Current runtime context")) out.push(t);
  }
  return out;
}

/** 明显的痛苦信号 —— 出现时这一轮不给镜子 */
const DISTRESS = /难受|撑不住|崩溃|绝望|想死|活着没意思|好痛|受不了|哭|不想活/;

const styleOf = (msgs: readonly string[]) =>
  extractStyle(msgs.map((content) => ({ role: "user" as const, content })), "user");

/**
 * 生成一句"照见"。
 *
 * 只说变化，不说水平；不做判断，不下结论。
 */
function mirrorLine(recent: readonly string[], baseline: readonly string[]): string | null {
  if (recent.length < 4) return null;
  const r = styleOf(recent);
  const b = styleOf(baseline);
  if (b.messages < 20) return null;

  const notes: string[] = [];

  // 长度变化用**中位数**：均值会被少数长消息拉高
  // （实测"平时 113 字"里有一半是几段长自述贡献的）
  const ratio = r.chars.p50 / Math.max(1, b.chars.p50);
  if (ratio < 0.6) notes.push(`你最近话变短了：中位 ${r.chars.p50} 字，你平时是 ${b.chars.p50} 字`);
  else if (ratio > 1.6) notes.push(`你最近说得多了：中位 ${r.chars.p50} 字，平时 ${b.chars.p50} 字`);

  // 标点变化
  const bareDelta = r.punctuation.none - b.punctuation.none;
  if (Math.abs(bareDelta) > 0.2) {
    notes.push(
      bareDelta > 0
        ? `最近 ${(r.punctuation.none * 100).toFixed(0)}% 的消息没打标点（平时 ${(b.punctuation.none * 100).toFixed(0)}%）`
        : `最近你开始打标点了（平时 ${(b.punctuation.none * 100).toFixed(0)}% 不打）`,
    );
  }

  // 提问变化
  const qDelta = r.punctuation.question - b.punctuation.question;
  if (qDelta < -0.05 && b.punctuation.question > 0.1) {
    notes.push(`最近你很少提问了（平时 ${(b.punctuation.question * 100).toFixed(0)}% 的消息里有问号）`);
  }

  if (notes.length === 0) return null;
  return notes[0] ?? null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const everyArg = args.find((a) => a.startsWith("--every="));
  const every = everyArg ? Number(everyArg.split("=")[1]) : 6;

  if (!path) {
    console.error("用法: together.ts <sessions.jsonl> [--every=6]");
    process.exitCode = 1;
    return;
  }

  const corpus = loadUser(path);
  if (corpus.length < 20) { console.error(`样本不足：${corpus.length}`); process.exitCode = 1; return; }

  const dir = "/Users/chenjiaqing/work/agent/pygmalion/_ttest";
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const f of ["config.json", "persona.md", "behavior.json"]) cpSync(`virgo/${f}`, `${dir}/${f}`);

  const session = new Session("_ttest", readLlmConfig());
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  console.log("她在。想说什么都行。输入 /quit 结束。\n");

  const recent: string[] = [];
  let turns = 0;

  for (;;) {
    let line = "";
    try {
      line = (await rl.question("你：")).trim();
    } catch {
      break;
    }
    if (line === "/quit") break;
    if (!line) continue; // 空行跳过，不当作退出

    const out = await session.respond(line);
    if (session.lastTurnSilent) {
      console.log("（已读）\n");
    } else {
      console.log();
      for (const m of out) console.log(`她：${m}`);
      console.log();
    }

    recent.push(line);
    turns++;

    // ★ 照见：每 N 轮一次，且只在你不处于明显痛苦时给。
    //   顺序不能反 —— 还在崩的时候照镜子，只会看见自己碎掉的样子。
    if (turns % every === 0 && !DISTRESS.test(line)) {
      const mirror = mirrorLine(recent.slice(-8), corpus);
      if (mirror) console.log(`〔${mirror}〕\n`);
    }
  }

  rl.close();
  rmSync(dir, { recursive: true, force: true });
}

main().catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
  rmSync("/Users/chenjiaqing/work/agent/pygmalion/_ttest", { recursive: true, force: true });
});
