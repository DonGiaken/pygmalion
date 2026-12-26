/**
 * L2 成对判别 —— Mira 的主指标。
 *
 * 见 docs/mira-spec.md §5.1 §5.2。
 *
 * 测法：
 *   参考 = 本人早期的几条真实消息
 *   候选 A = Mira 生成的回应
 *   候选 B = 本人晚期的真实消息
 *   裁判选：哪一条和参考是同一个人写的？
 *
 * ★ 关键：A 和 B 的"正确答案"都是同一个人（本人）。
 *   一个完美的残像应该让裁判只能瞎猜 —— 命中率 ≈ 50%。
 *   如果是 80%，说明真人轻易赢过残像。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/mira-eval.ts <sessions.jsonl> [--n=10]
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import { chat, readLlmConfig } from "../modules/shared/llm.ts";
import { buildMiraProfile, generateAsMira } from "../modules/agent/mira.ts";
import type { StyledMessage } from "../modules/agent/style.ts";

type Json = Record<string, unknown>;

function load(path: string): { user: string[]; agent: string[] } {
  const user: string[] = [];
  const agent: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("mira-eval", error); continue; }
    const data = obj["data"] as Json | undefined;
    const grab = (c: unknown) =>
      Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("").trim() : "";
    if (obj["type"] === "user/message") {
      const t = grab(data?.["content"]);
      if (t && !t.startsWith("Current runtime context")) user.push(t);
    } else if (obj["type"] === "assistant/message") {
      const t = grab((data?.["message"] as Json | undefined)?.["content"]);
      if (t && t.length > 10) agent.push(t);
    }
  }
  return { user, agent };
}

/** 一次判别（返回 A/B 中被判为真人的那条内容） */
async function judgeOnce(
  llm: ReturnType<typeof readLlmConfig>,
  reference: string,
  topic: string,
  first: string,
  second: string,
): Promise<string> {
  const reply = await chat(
    llm,
    [
      {
        role: "system",
        content:
          "下面【参考】是某个人写的几条消息。A 和 B 都是对同一条消息的回复，" +
          "其中一条是他本人写的，另一条不是。判断哪一条更像出自他本人。" +
          "只看语言习惯（句长、断句、标点、用词、语气、中英混写），不要被内容带偏。" +
          "只回答 A 或 B，不要解释。",
      },
      { role: "user", content: `【参考】\n${reference}\n\n【他刚才说的】\n${topic}\n\nA:\n${first}\n\nB:\n${second}` },
    ],
    { temperature: 0 },
  );
  return /a/i.test(reply.trim().slice(0, 4)) ? first : second;
}

/**
 * 稳健判别：正反各判一次。
 * 两次指向同一条内容才算有效；否则记为"分不出"。
 * 这一步同时消掉位置偏置和单次噪声。
 */
async function judgeRobust(
  llm: ReturnType<typeof readLlmConfig>,
  reference: string,
  topic: string,
  candidate: string,
  real: string,
): Promise<"candidate" | "real" | "tie"> {
  const forward = await judgeOnce(llm, reference, topic, candidate, real);
  const backward = await judgeOnce(llm, reference, topic, real, candidate);
  if (forward !== backward) return "tie";
  return forward === candidate ? "candidate" : "real";
}

const label = (v: "candidate" | "real" | "tie") =>
  v === "candidate" ? "胜" : v === "real" ? "负" : "平";

const pick = <T,>(a: readonly T[], r: () => number): T | undefined => a[Math.floor(r() * a.length)];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const nArg = args.find((a) => a.startsWith("--n="));
  const N = nArg ? Number(nArg.split("=")[1]) : 10;
  if (!path) { console.error("用法: mira-eval.ts <sessions.jsonl> [--n=10]"); process.exitCode = 1; return; }

  const { user } = load(path);
  if (user.length < 30) { console.error(`用户样本不足：${user.length}`); process.exitCode = 1; return; }

  const mid = Math.floor(user.length / 2);
  const early = user.slice(0, mid);
  const late = user.slice(mid);

  // 用前半段建残像
  const styled: StyledMessage[] = early.map((content) => ({ role: "user" as const, content }));
  const profile = buildMiraProfile(styled, "technical", 10);

  console.log(`用前 ${early.length} 条建残像，对照组是后 ${late.length} 条真话\n`);
  console.log("--- 残像的约束 ---");
  console.log(profile.constraints);
  console.log("---\n");

  const llm = readLlmConfig();
  const rand = Math.random;
  let miraWins = 0;
  let realWins = 0;
  let genericWins = 0;
  let genericRealWins = 0;
  let ties = 0;

  for (let i = 0; i < N; i++) {
    // 给残像一个话题（取自早期真实消息，避免凭空造题）
    const topic = pick(early, rand) ?? "随便聊两句";
    const generated = await generateAsMira(llm, profile, topic, { temperature: 1.0 });
    const miraMsg = generated[0] ?? "";

    // 对照组：没有风格档案的普通回复
    const genericRaw = await chat(
      llm,
      [
        { role: "system", content: "你是一个乐于助人的助手，回答简洁清楚。" },
        { role: "user", content: topic },
      ],
      { temperature: 1.0 },
    );
    const genericMsg = genericRaw.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
    const realMsg = pick(late, rand) ?? "";
    if (!miraMsg || !realMsg) continue;

    const reference = early.slice(i * 3, i * 3 + 4).join("\n");

    const miraVerdict = await judgeRobust(llm, reference, topic, miraMsg, realMsg);
    if (miraVerdict === "candidate") miraWins++;
    else if (miraVerdict === "real") realWins++;
    else ties++;

    const genericVerdict = await judgeRobust(llm, reference, topic, genericMsg, realMsg);
    if (genericVerdict === "candidate") genericWins++;
    else if (genericVerdict === "real") genericRealWins++;
    else ties++;

    console.log(
      `  ${String(i + 1).padStart(2)}. 残像 ${label(miraVerdict)} · 对照 ${label(genericVerdict)}  「${miraMsg.slice(0, 24)}」`,
    );
  }

  const total = miraWins + realWins;
  const gtotal = genericWins + genericRealWins;
  const rate = total === 0 ? 0 : miraWins / total;
  const grate = gtotal === 0 ? 0 : genericWins / gtotal;
  console.log(`\n残像      被判为「更像本人」：${miraWins}/${total} = ${(rate * 100).toFixed(0)}%`);
  console.log(`普通回复  被判为「更像本人」：${genericWins}/${gtotal} = ${(grate * 100).toFixed(0)}%   ← 对照组`);
  console.log(`无效判别（正反不一致）：${ties} 次`);
  console.log(`\n判读：`);
  if (grate > 0.4) {
    console.log("  ⚠ 对照组也有四成以上，说明裁判在这题上区分力不足 —— 残像的数字不可信。");
  } else if (rate <= 0.55) {
    console.log("  ✓ 残像与真话已无法区分（50% 即打平；对照组明显更低，说明裁判有区分力）。");
  } else {
    console.log("  ⚠ 残像仍高于 55% —— 裁判能识别出它比真人更像，说明有夸张。");
  }
}

main().catch((e) => { console.error(`[错误] ${(e as Error).message}`); process.exitCode = 1; });
