/**
 * 和你的残像对话。
 *
 * 这是 Mira 的第一个可用入口：从真实对话记录里建一份风格档案，
 * 然后用那个人的方式和你说话。
 *
 * ★ 注意：它模仿的是"你怎么说话"，不是"另一个助手"。
 *   所以它会答得短、会不打标点、会跳过你不想回答的东西。
 *   如果觉得不像，那是保真度问题，不是它在偷懒 —— 用 mira-score.ts 看偏移。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/mira-chat.ts <sessions.jsonl> [--half=late]
 */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { chat, readLlmConfig } from "../src/llm.ts";
import { buildMiraProfile, generateAsMira, sampleNoPunct, sampleTargetChars } from "../src/mira.ts";
import type { StyledMessage } from "../src/style.ts";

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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  if (!path) {
    console.error("用法: mira-chat.ts <sessions.jsonl> [--half=early|late]");
    process.exitCode = 1;
    return;
  }

  const user = loadUser(path);
  if (user.length < 20) { console.error(`样本不足：${user.length}`); process.exitCode = 1; return; }

  const half = args.find((a) => a.startsWith("--half="))?.split("=")[1] ?? "early";
  const mid = Math.floor(user.length / 2);
  const corpus = half === "late" ? user.slice(mid) : user.slice(0, mid);

  const styled: StyledMessage[] = corpus.map((content) => ({ role: "user" as const, content }));
  const profile = buildMiraProfile(styled, half, 10);

  console.log(`用你 ${corpus.length} 条真实消息建了残像（${half}）。`);
  console.log(profile.constraints.split("\n").map((l) => "  " + l).join("\n"));
  console.log(`\n输入 /quit 退出。\n`);

  const llm = readLlmConfig();
  const history: Array<{ role: "user" | "assistant"; content: string }> = [];
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  for (;;) {
    let line = "";
    try {
      line = (await rl.question("你：")).trim();
    } catch {
      break; // 输入流关闭（管道结束 / Ctrl-D）
    }
    if (!line || line === "/quit") break;

    // 她这轮发几条 —— 用真实每轮条数（这里简化为 1，除非样本里有多条）
    const targetChars = sampleTargetChars(profile.features, profile.lengths);
    const noPunct = sampleNoPunct(profile.features);

    const out = await generateAsMira(llm, profile, line, {
      temperature: 1.0,
      targetChars,
      noPunct,
    });

    console.log();
    for (const m of out) console.log(`残像：${m}`);
    console.log();
    history.push({ role: "user", content: line });
    history.push({ role: "assistant", content: out.join("") });
  }

  rl.close();
  void chat;
}

main().catch((e) => { console.error(`[错误] ${(e as Error).message}`); process.exitCode = 1; });
