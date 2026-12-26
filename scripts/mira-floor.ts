/**
 * 噪声地板 —— Mira 的校准基线。
 *
 * 见 docs/mira-spec.md §5.2："判别的基线不是完美复制，是你和你自己。"
 *
 * ★ 两次失败教会的事：
 *   1) 问裁判"这两组是不是同一个人"不可用 —— 任意两块消息都有差异，
 *      裁判几乎永远回答"不同的人"（实测 0/8）。
 *   2) 必须用成对比较：给参考，让它在"同一人的另一段"和"别人的一段"之间选。
 *
 * 输出：跨时间认出自己的判对率 = 噪声地板。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/mira-floor.ts <session.jsonl> [--n=10]
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import { chat, readLlmConfig } from "../modules/shared/llm.ts";

type Json = Record<string, unknown>;

interface Corpus {
  user: string[];
  agent: string[];
}

function load(path: string): Corpus {
  const user: string[] = [];
  const agent: string[] = [];

  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try {
      obj = JSON.parse(line) as Json;
    } catch (error) {
          logWarn("mira-floor", error);
      continue;
    }
    const data = obj["data"] as Json | undefined;

    if (obj["type"] === "user/message") {
      const c = data?.["content"];
      const t = Array.isArray(c)
        ? c.map((p) => String((p as Json)["text"] ?? "")).join("")
        : "";
      if (t && !t.startsWith("Current runtime context")) user.push(t.trim());
    } else if (obj["type"] === "assistant/message") {
      const c = (data?.["message"] as Json | undefined)?.["content"];
      const t = Array.isArray(c)
        ? c.map((p) => String((p as Json)["text"] ?? "")).join("")
        : "";
      if (t && t.length > 20) agent.push(t.trim());
    }
  }
  return { user, agent };
}

function pick<T>(arr: readonly T[], rand: () => number): T | undefined {
  return arr[Math.floor(rand() * arr.length)];
}

/** 一次成对判别 */
async function trial(
  llm: ReturnType<typeof readLlmConfig>,
  reference: string,
  same: string,
  other: string,
  rand: () => number,
): Promise<boolean> {
  const flip = rand() < 0.5;
  const a = flip ? same : other;
  const b = flip ? other : same;

  const reply = await chat(
    llm,
    [
      {
        role: "system",
        content:
          "下面【参考】是某个人写的几条消息。A 和 B 里，有一条和参考是同一个人写的，" +
          "另一条不是。判断时只看语言习惯（句长、断句、标点、用词、语气），" +
          "不要被话题差异带偏。只回答 A 或 B，不要解释。",
      },
      { role: "user", content: `【参考】\n${reference}\n\nA:\n${a}\n\nB:\n${b}` },
    ],
    { temperature: 0 },
  );

  const pickedA = /a/i.test(reply.trim().slice(0, 4));
  return (pickedA ? a : b) === same;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const nArg = args.find((a) => a.startsWith("--n="));
  const trials = nArg ? Number(nArg.split("=")[1]) : 10;

  if (!path) {
    console.error("用法: mira-floor.ts <session.jsonl> [--n=10]");
    process.exitCode = 1;
    return;
  }

  const { user, agent } = load(path);
  if (user.length < 20) {
    console.error(`用户消息太少（${user.length} 条），至少 20 条。`);
    process.exitCode = 1;
    return;
  }
  if (agent.length < 5) {
    console.error("缺少对照（助手消息）。");
    process.exitCode = 1;
    return;
  }

  const mid = Math.floor(user.length / 2);
  const early = user.slice(0, mid);
  const late = user.slice(mid);
  const llm = readLlmConfig();
  const rand = Math.random;

  console.log(
    `用户 ${user.length} 条（前 ${early.length} / 后 ${late.length}），对照 ${agent.length} 条\n`,
  );

  let correct = 0;
  let done = 0;
  for (let i = 0; i < trials; i++) {
    const reference = early.slice(i * 3, i * 3 + 4).join("\n");
    const same = pick(late, rand);
    const other = pick(agent, rand);
    if (!reference || !same || !other) continue;

    const hit = await trial(llm, reference, same, other, rand);
    done++;
    if (hit) correct++;
    console.log(`  ${String(i + 1).padStart(2)}. ${hit ? "✓ 认出" : "✗ 认错"}`);
  }

  const floor = done === 0 ? 0 : correct / done;
  console.log(`\n跨时间认出自己：${correct}/${done} = ${(floor * 100).toFixed(0)}%`);
  console.log(`**噪声地板 = ${(floor * 100).toFixed(0)}%**`);
  console.log("生成的文本在同样测试中低于这个数，就和「你本人跨时间」一样难分辨。");
}

main().catch((error: unknown) => {
  console.error(`[错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
