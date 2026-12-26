/**
 * Virgo 的"像人"打分。
 *
 * ★ 问题：Virgo 是另一个角色，不该和本人长得一样。
 *   所以她不能拿"和用户多像"来衡量。
 *
 * ★ 用**动态范围**衡量机械感：
 *   真人的输出跨度很大 —— 短的几个字，长的几百字（本人 p90/p50 ≈ 9.0）。
 *   如果她很"平"（p90/p50 接近 1），不管中位数调得多准，读起来都是机器。
 *   这是"像人"和"像某个角色"的区别：角色可以有固定性格，但不能没有波动。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/virgo-humanlike.ts [--turns=12]
 */

import { basename, dirname, join, resolve } from "node:path";
import { logWarn } from "../modules/shared/log.ts";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";

import { assertNotRealData, personaDir, personasRoot } from "../modules/shared/paths.ts";
import { extractStyle, type StyledMessage } from "../modules/agent/style.ts";

/** 强制长度模式下只用"有话可说"的话，避免拿「在吗」测长目标。全部是合成测试输入，不是用户记忆。 */
const SUBSTANTIVE = [
  "我今天面试没过，第二轮被刷了，前面聊得都还行，最后那个问题我卡住了",
  "有时候我觉得自己能撑住，有时候又觉得没意思，说不上来哪个是真的",
  "我好像不太适合跟人打交道，每次都觉得自己在演一个正常人",
  "你说我是不是把这件事想得太重了，别人好像都没当回事",
  "今天有人问我最近过得好不好，我说挺好的，其实也不知道算不算好",
  "最近总在想，如果当初没走这条路会不会不一样",
  "我不太敢跟人说我最近的状态，说了他们也只会说想开点",
];

const PROMPTS = [
  "在吗",
  "今天有点累",
  "你说人为什么会喜欢上一个不存在的东西",
  "我今天面试没过，第二轮被刷了",
  "算了，不想说了",
  "你觉得我应该继续做这个项目吗",
  "我刚才把杯子摔了，碎了一地",
  "有时候我觉得自己能撑住，有时候又觉得没意思",
  "你记得我上次说的事吗",
  "随便聊点什么吧",
  "我好像不太适合跟人打交道",
  "嗯",
  "谢谢",
  "晚安",
  "你在想什么",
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
  const dir = mkdtempSync(join(root, "_vtest-"));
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
      if (dirname(target) !== root || !basename(target).startsWith("_vtest-")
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
  const tArg = args.find((a) => a.startsWith("--turns="));
  const n = tArg ? Number(tArg.split("=")[1]) : 12;

  const dir = createTestPersona();
  const { readLlmConfig } = await import("../modules/shared/llm.ts");
  const { Session } = await import("../modules/agent/session.ts");
  session = new Session(basename(dir), readLlmConfig());
  await session.ready();
  const collected: string[] = [];
  const adherence: Array<{ target: number; actual: number }> = [];

  const forcedChars = process.env["PYGMALION_FORCE_CHARS"];
  // 强制模式或显式要求时，用"有话可说"的话题；
  // 否则用混合池（含打招呼），那才是日常分布
  const pool =
    forcedChars || process.env["PYGMALION_SUBSTANTIVE"] ? SUBSTANTIVE : PROMPTS;
  for (const prompt of pool.slice(0, n)) {
    const out = await session.respond(prompt);
    if (session.lastTurnSilent) {
      collected.push("");  // 沉默也算一条（长度为 0），后面过滤
      continue;
    }
    for (const m of out) collected.push(m);
    const longest = Math.max(0, ...out.map((m) => m.length));
    adherence.push({ target: session.lastTurnTargetChars, actual: longest });
    console.log(
      `  目标 ${String(session.lastTurnTargetChars).padStart(3)} 字 → 最长一条 ${String(longest).padStart(3)} 字（共 ${out.length} 条）`,
    );
  }

  const nonEmpty = collected.filter((c) => c.trim().length > 0);
  if (nonEmpty.length < 5) {
    console.error(`收集到的消息太少（${nonEmpty.length}）`);
    process.exitCode = 1;
    return;
  }

  const styled: StyledMessage[] = nonEmpty.map((content) => ({ role: "user" as const, content }));
  const v = extractStyle(styled, "user");

  // 参照：用户本人（技术切面）
  const { user } = await import("../modules/agent/mira.ts").then(async () => {
    const { readFileSync } = await import("node:fs");
    const out: string[] = [];
    for (const line of readFileSync("/tmp/s1.jsonl", "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as Record<string, unknown>;
        if (o["type"] !== "user/message") continue;
        const c = (o["data"] as Record<string, unknown> | undefined)?.["content"];
        const t = Array.isArray(c)
          ? c.map((p) => String((p as Record<string, unknown>)["text"] ?? "")).join("").trim()
          : "";
        if (t && !t.startsWith("Current runtime context")) out.push(t);
      } catch (error) { logWarn("virgo-humanlike", error); /* 跳过坏行 */ }
    }
    return { user: out };
  });

  const humanAll = user;
  const human = extractStyle(humanAll.map((content) => ({ role: "user" as const, content })), "user");

  // ★ 词汇离散度依赖样本量：样本越少，重复机会越少，离散度天然越高。
  //   拿 55 条真人 vs 7 条 Virgo 比是无效的。
  //   这里把真人也抽到和 Virgo 相同的条数，重复 40 次取均值。
  const sameN = (n: number): number => {
    if (humanAll.length < n) return human.lexicalDiversity;
    const runs: number[] = [];
    for (let i = 0; i < 40; i++) {
      const sample = Array.from({ length: n }, () => humanAll[Math.floor(Math.random() * humanAll.length)] as string);
      runs.push(extractStyle(sample.map((content) => ({ role: "user" as const, content })), "user").lexicalDiversity);
    }
    return runs.reduce((a, b) => a + b, 0) / runs.length;
  };
  const humanDiversityAtN = sameN(nonEmpty.length);

  const range = (p50: number, p90: number) => (p50 === 0 ? 0 : p90 / p50);

  console.log(`Virgo 收集 ${nonEmpty.length} 条 / ${n} 轮（含 ${collected.length - nonEmpty.length} 次沉默）\n`);
  console.log("指标               Virgo      真人      说明");
  const rows: Array<[string, string, string, string]> = [
    ["单条字数 中位", v.chars.p50.toFixed(0), human.chars.p50.toFixed(0), "角色可以不同"],
    ["单条字数 p90", v.chars.p90.toFixed(0), human.chars.p90.toFixed(0), ""],
    ["单条字数 max", v.chars.max.toFixed(0), human.chars.max.toFixed(0), ""],
    [
      "动态范围 p90/p50",
      range(v.chars.p50, v.chars.p90).toFixed(1),
      range(human.chars.p50, human.chars.p90).toFixed(1),
      "★ 这才是机械感指标",
    ],
    ["句号率", (v.punctuation.period * 100).toFixed(0) + "%", (human.punctuation.period * 100).toFixed(0) + "%", ""],
    ["无标点率", (v.punctuation.none * 100).toFixed(0) + "%", (human.punctuation.none * 100).toFixed(0) + "%", ""],
    ["问号率", (v.punctuation.question * 100).toFixed(0) + "%", (human.punctuation.question * 100).toFixed(0) + "%", ""],
    ["词汇离散度", v.lexicalDiversity.toFixed(2), humanDiversityAtN.toFixed(2), "★ 已按同条数校准"],
  ];
  for (const [a, b, c, d] of rows) {
    console.log(`  ${a.padEnd(16)} ${b.padStart(7)}  ${c.padStart(7)}   ${d}`);
  }

  // ★ 达标率：比"动态范围"稳得多的指标。
  //   动态范围在 16 轮下会在 1.6~3.3 之间跳，因为它是极值比；
  //   达标率是逐轮二元的平均，方差小一个量级。
  const longTurns = adherence.filter((a) => a.target >= 40);
  const hit = longTurns.filter((a) => a.actual >= a.target * 0.6);
  if (longTurns.length > 0) {
    console.log(
      `\n长目标达标率：${hit.length}/${longTurns.length} = ${((hit.length / longTurns.length) * 100).toFixed(0)}%` +
        `（目标 ≥40 字时，实际有没有到 60%）`,
    );
  } else {
    console.log("\n本次没有出现 ≥40 字的长目标，达标率无法统计（需要更多轮次）");
  }
  const meanErr =
    adherence.length === 0
      ? 0
      : adherence.reduce((s, a) => s + Math.abs(a.actual - a.target) / Math.max(1, a.target), 0) /
        adherence.length;
  console.log(`平均相对误差 ${(meanErr * 100).toFixed(0)}%（|实际−目标| / 目标）`);

  const vr = range(v.chars.p50, v.chars.p90);
  const hr = range(human.chars.p50, human.chars.p90);
  console.log(`\n动态范围比：Virgo ${vr.toFixed(1)} vs 真人 ${hr.toFixed(1)}（${(vr / hr * 100).toFixed(0)}%）`);
  console.log(
    vr < hr * 0.4
      ? "→ **她的波动远小于真人**，这解释了「不像人」：不是内容问题，是缺少长短变化。"
      : "→ 动态范围接近真人。",
  );

  console.log("\n她的原话样本（看波动）：");
  for (const m of nonEmpty.slice(0, 8)) console.log(`  [${m.length}字] ${m.slice(0, 40)}`);

}

main().finally(cleanup).catch((e) => { console.error(`[错误] ${(e as Error).message}`); process.exitCode = 1; });
