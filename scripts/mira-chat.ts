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
import { logWarn } from "../modules/shared/log.ts";
import { createInterface } from "node:readline/promises";

import { chat, readLlmConfig } from "../modules/shared/llm.ts";
import { FACET_LABELS, facetConfidence, groupByFacet, type Facet } from "../modules/agent/facets.ts";
import { buildMiraProfile, generateAsMira, sampleNoPunct, sampleTargetChars } from "../modules/agent/mira.ts";
import type { StyledMessage } from "../modules/agent/style.ts";

type Json = Record<string, unknown>;

function loadUser(path: string): string[] {
  const out: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("mira-chat", error); continue; }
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
  const facetArg = args.find((a) => a.startsWith("--facet="))?.split("=")[1] as Facet | undefined;

  const mid = Math.floor(user.length / 2);
  // --half=all 用全部数据；指定切面时通常应该用 all，否则每个切面都不够 15 条
  let corpus =
    half === "all" ? user : half === "late" ? user.slice(mid) : user.slice(0, mid);

  // ★ 多切面：不指定就提示有哪些面可以选。
  //   实测同一个人的切面间中位长度跨度 6.8 倍，合并建档案会得到一个谁都不是的平均值。
  if (facetArg) {
    const group = groupByFacet(corpus).find((g) => g.facet === facetArg);
    if (!group || group.messages.length === 0) {
      console.error(`这个切面没有消息：${facetArg}`);
      process.exitCode = 1;
      return;
    }
    const conf = facetConfidence(group.messages.length);
    if (conf === "insufficient") {
      console.error(`这个切面只有 ${group.messages.length} 条，不足以建档案（需要 ≥15）。`);
      process.exitCode = 1;
      return;
    }
    corpus = group.messages;
    console.log(`切面：${FACET_LABELS[facetArg]}（${group.messages.length} 条，置信度 ${conf}）`);
  } else {
    const groups = groupByFacet(corpus);
    console.log("可用切面（用 --facet=xxx 指定，不指定则混合）：");
    for (const g of groups) {
      if (g.messages.length === 0) continue;
      console.log(`  --facet=${g.facet.padEnd(10)} ${FACET_LABELS[g.facet].padEnd(8)} ${g.messages.length} 条 · ${facetConfidence(g.messages.length)}`);
    }
  }

  const styled: StyledMessage[] = corpus.map((content) => ({ role: "user" as const, content }));
  const profile = buildMiraProfile(styled, facetArg ?? half, 10);

  console.log(`用你 ${corpus.length} 条真实消息建了残像（${facetArg ?? half}）。`);
  console.log(profile.constraints.split("\n").map((l) => "  " + l).join("\n"));
  console.log(`\n输入 /quit 退出。\n`);

  const llm = readLlmConfig();
  const history: Array<{ role: "user" | "assistant"; content: string }> = [];
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  for (;;) {
    let line = "";
    try {
      line = (await rl.question("你：")).trim();
    } catch (error) {
          logWarn("mira-chat", error);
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
