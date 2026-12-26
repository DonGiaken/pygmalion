/**
 * Mira 保真度打分（分布级）。
 *
 * 为什么不用单条判别：
 *   实测 L2 裁判的自洽率只有 50%（正反各判一次，8/16 次结论相反）。
 *   单条粒度上信号太弱，测不出差别。
 *
 * 改用分布比较：生成一批消息，和真实消息比 L3 特征的偏移。
 *   确定、可复现、不受裁判情绪影响。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/mira-score.ts <sessions.jsonl> [--n=20]
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import { readLlmConfig } from "../modules/shared/llm.ts";
import { buildMiraProfile, generateAsMira, keepParticle, sampleNoPunct, sampleTargetChars } from "../modules/agent/mira.ts";
import { extractStyle, type StyledMessage } from "../modules/agent/style.ts";

type Json = Record<string, unknown>;

function loadUser(path: string): string[] {
  const user: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("mira-score", error); continue; }
    if (obj["type"] !== "user/message") continue;
    const c = (obj["data"] as Json | undefined)?.["content"];
    const t = Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("").trim() : "";
    if (t && !t.startsWith("Current runtime context")) user.push(t);
  }
  return user;
}

interface Offset {
  name: string;
  real: number;
  gen: number;
  delta: number;      // 归一化偏移
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const nArg = args.find((a) => a.startsWith("--n="));
  const N = nArg ? Number(nArg.split("=")[1]) : 20;
  if (!path) { console.error("用法: mira-score.ts <sessions.jsonl> [--n=20]"); process.exitCode = 1; return; }

  const user = loadUser(path);
  if (user.length < 40) { console.error(`样本不足：${user.length}`); process.exitCode = 1; return; }

  const mid = Math.floor(user.length / 2);
  const early = user.slice(0, mid);
  const late = user.slice(mid);

  const styled: StyledMessage[] = early.map((content) => ({ role: "user" as const, content }));
  const profile = buildMiraProfile(styled, "technical", 10);
  const llm = readLlmConfig();

  // 生成 N 条
  const topics = early.slice(0, N);
  const generated: string[] = [];
  for (const topic of topics) {
    const out = await generateAsMira(llm, profile, topic, {
      temperature: 1.0,
      targetChars: sampleTargetChars(profile.features, profile.lengths),
      noPunct: sampleNoPunct(profile.features),
      keepParticle: keepParticle(),
    });
    if (out[0]) generated.push(out[0]);
  }
  if (generated.length < 5) { console.error("生成样本不足"); process.exitCode = 1; return; }

  const genFeatures = extractStyle(
    generated.map((content) => ({ role: "user" as const, content })),
    "user",
  );
  const realFeatures = extractStyle(
    late.map((content) => ({ role: "user" as const, content })),
    "user",
  );

  // ★ 词汇离散度依赖样本量：样本越少，重复机会越少，离散度天然越高。
  //   生成 20 条 vs 真实 74 条直接比是无效的（会凭空造出 84% 的偏差）。
  //   这里把真人也抽到与生成相同的条数，重复 40 次取均值。
  const realMsgs = late.map((content) => ({ role: "user" as const, content }));
  const diversityAtSameN = (() => {
    const n = generated.length;
    if (late.length < n) return realFeatures.lexicalDiversity;
    let sum = 0;
    for (let i = 0; i < 40; i++) {
      const pick: typeof realMsgs = [];
      for (let k = 0; k < n; k++) {
        pick.push(realMsgs[Math.floor(Math.random() * realMsgs.length)] as (typeof realMsgs)[number]);
      }
      sum += extractStyle(pick, "user").lexicalDiversity;
    }
    return sum / 40;
  })();
  realFeatures.lexicalDiversity = diversityAtSameN;

  const rel = (a: number, b: number) => (b === 0 ? (a === 0 ? 0 : 1) : (a - b) / b);
  const rows: Offset[] = [
    { name: "单条字数(中位)", real: realFeatures.chars.p50, gen: genFeatures.chars.p50 },
    { name: "单条字数(均值)", real: realFeatures.chars.mean, gen: genFeatures.chars.mean },
    { name: "单条字数(p90)", real: realFeatures.chars.p90, gen: genFeatures.chars.p90 },
    { name: "句号率", real: realFeatures.punctuation.period, gen: genFeatures.punctuation.period },
    { name: "逗号率", real: realFeatures.punctuation.comma, gen: genFeatures.punctuation.comma },
    { name: "无标点率", real: realFeatures.punctuation.none, gen: genFeatures.punctuation.none },
    { name: "问号率", real: realFeatures.punctuation.question, gen: genFeatures.punctuation.question },
    { name: "以问号结尾", real: realFeatures.endQuestion, gen: genFeatures.endQuestion },
    {
      name: "以软化词结尾",
      real: realFeatures.endSoftening,
      gen: genFeatures.endSoftening,
    },
    {
      name: "以语法词结尾",
      real: realFeatures.endGrammatical,
      gen: genFeatures.endGrammatical,
    },
    { name: "含英文", real: realFeatures.latin, gen: genFeatures.latin },
    { name: "含emoji", real: realFeatures.emoji, gen: genFeatures.emoji },
    {
      name: "词汇离散度(同条数)",
      real: realFeatures.lexicalDiversity,
      gen: genFeatures.lexicalDiversity,
    },
  ].map((r) => ({ ...r, delta: rel(r.gen, r.real) }));

  console.log(`真实 ${late.length} 条  ·  生成 ${generated.length} 条\n`);
  console.log("特征                 真实      生成      偏移");
  for (const r of rows) {
    const isLen = r.name.includes("字数");
    const diff = isLen ? `${(r.gen - r.real >= 0 ? "+" : "") + (r.gen - r.real).toFixed(0)} 字` : `${(r.gen - r.real >= 0 ? "+" : "") + ((r.gen - r.real) * 100).toFixed(0)} pp`;
    const flag = isLen
      ? Math.abs(r.gen - r.real) > 40 ? "  ⚠" : ""
      : Math.abs(r.gen - r.real) > 0.1 ? "  ⚠" : Math.abs(r.gen - r.real) > 0.05 ? "  ·" : "";
    console.log(
      `  ${r.name.padEnd(16)} ${r.real.toFixed(2).padStart(8)}  ${r.gen.toFixed(2).padStart(8)}  ${diff.padStart(9)}${flag}`,
    );
  }

  // ★ 旧口径（平均相对偏移）不稳：稀有事件的比值会爆炸。
  //   例：软化词 1% → 10% 记作 +887%，一条就吃掉整个平均值的大半。
  //   改成：比率看**百分点差**，长度看**字数差**，两者分开报。
  const rateRows = rows.filter((r) => !r.name.includes("字数"));
  const lenRows = rows.filter((r) => r.name.includes("字数"));

  const meanPP =
    rateRows.reduce((acc, r) => acc + Math.abs(r.gen - r.real) * 100, 0) /
    Math.max(1, rateRows.length);
  const meanChars =
    lenRows.reduce((acc, r) => acc + Math.abs(r.gen - r.real), 0) / Math.max(1, lenRows.length);

  // ★ 噪声下限：比率的抽样误差。
  //   在 n=30、p=0.78 时标准误约 7.6pp，两倍就是 ±15pp。
  //   低于这个数的差异**不应该被解读为改进或退步**。
  const se = (p: number, n: number) => (n <= 0 ? 0 : Math.sqrt(Math.max(0, p * (1 - p)) / n));
  const noiseBound =
    rateRows.reduce((acc, r) => {
      const a = se(r.gen, generated.length);
      const b = se(r.real, late.length);
      return acc + Math.sqrt(a * a + b * b);
    }, 0) / Math.max(1, rateRows.length) * 2 * 100;

  console.log(`\n**噪声下限 ±${noiseBound.toFixed(1)} pp**（n=${generated.length} vs ${late.length}）`);
  console.log(
    `低于这个数的差异不能当结论 —— 想分辨更小的差别，需要生成 ${Math.ceil(
      (2 * Math.sqrt(0.25 / (0.05 / 2) ** 2)),
    )} 条以上（每多一条都消耗一次 API 调用）。`,
  );

  // ★ 别再用"<5 算像"这种绝对阈值：n=30 时噪声就有 ±13pp，
  //   判读必须相对噪声下限来读。
  const verdict =
    meanPP <= noiseBound
      ? "在噪声内 —— 测不出差别"
      : meanPP <= noiseBound * 2
        ? "略高于噪声，方向可信但幅度不可信"
        : "明显偏离";
  console.log(
    `\n**比率平均偏差 ${meanPP.toFixed(1)} 个百分点** → ${verdict}`,
  );
  console.log(`**长度平均差 ${meanChars.toFixed(0)} 字**（越小越像）`);

  const worst = [...rateRows]
    .sort((a, b) => Math.abs(b.gen - b.real) - Math.abs(a.gen - a.real))
    .slice(0, 3);
  console.log(
    "比率最大偏差：" +
      worst.map((w) => `${w.name} ${((w.gen - w.real) * 100).toFixed(0)}pp`).join("，"),
  );
}

main().catch((e) => { console.error(`[错误] ${(e as Error).message}`); process.exitCode = 1; });
