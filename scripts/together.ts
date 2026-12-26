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

import { basename, dirname, join, resolve } from "node:path";
import { logWarn } from "../modules/shared/log.ts";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { assertNotRealData, personaDir, personasRoot } from "../modules/shared/paths.ts";
import { mirrorLine, shouldMirror } from "../modules/agent/mirror.ts";

type Json = Record<string, unknown>;

function loadUser(path: string): string[] {
  const out: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("together", error); continue; }
    if (obj["type"] !== "user/message") continue;
    const c = (obj["data"] as Json | undefined)?.["content"];
    const t = Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("").trim() : "";
    if (t && !t.startsWith("Current runtime context")) out.push(t);
  }
  return out;
}

// 演示只借用源人格文件；记忆使用进程内 test repository，绝不接触远端 owner。
let temporaryDir: string | undefined;
let session: import("../modules/agent/session.ts").Session | undefined;
function createTestPersona(): string {
  const source = personaDir("virgo");
  process.env["PYGMALION_TEST"] = "1";
  process.env["PYGMALION_NO_CHATLOG"] = "1";
  mkdirSync(personasRoot(), { recursive: true });
  const root = realpathSync(personasRoot());
  const dir = mkdtempSync(join(root, "_ttest-"));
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
      if (dirname(target) !== root || !basename(target).startsWith("_ttest-")
        || lstatSync(target).isSymbolicLink() || realpathSync(target) !== target) {
        throw new Error(`拒绝删除未验证的测试目录：${target}`);
      }
      rmSync(target, { recursive: true });
      temporaryDir = undefined;
    }
  }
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

  const dir = createTestPersona();
  const { readLlmConfig } = await import("../modules/shared/llm.ts");
  const { Session } = await import("../modules/agent/session.ts");
  session = new Session(basename(dir), readLlmConfig());
  await session.ready();
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  console.log("她在。想说什么都行。输入 /quit 结束。\n");

  const recent: string[] = [];
  let turns = 0;

  for (;;) {
    let line = "";
    try {
      line = (await rl.question("你：")).trim();
    } catch (error) {
          logWarn("together", error);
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
    if (turns % every === 0 && shouldMirror(line)) {
      const mirror = mirrorLine(recent.slice(-8), corpus);
      if (mirror) console.log(`〔${mirror}〕\n`);
    }
  }

  rl.close();
}

main().finally(cleanup).catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
});
