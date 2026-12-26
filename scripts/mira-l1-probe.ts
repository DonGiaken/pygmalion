/**
 * L1 有效性探针。
 *
 * 假设：如果 L1 的负样本是"助手写的消息"，它学到的可能是"人 vs 模型"，
 * 而不是"他 vs 其他人"。那么任何 LLM 模仿出来的文本都会被判低分，
 * 不管仿得多像 —— 这会让 L1 对 Mira 完全失去意义。
 *
 * 做法：让模型模仿本人写 N 条，然后用 L1 给真话和仿话分别打分。
 *   真话均分高、仿话均分接近 0  → L1 在测"是不是模型"，不是"像不像他"
 *   两者接近                     → L1 可用
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import { chat, readLlmConfig } from "../modules/shared/llm.ts";
import {
  applyStandardizer,
  fitStandardizer,
  messageFeatures,
  predict,
  trainLogistic,
} from "../modules/agent/discriminator.ts";

type Json = Record<string, unknown>;

function load(path: string): { user: string[]; agent: string[] } {
  const user: string[] = [];
  const agent: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("mira-l1-probe", error); continue; }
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

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) { console.error("用法: mira-l1-probe.ts <sessions.jsonl>"); process.exitCode = 1; return; }

  const { user, agent } = load(path);
  if (user.length < 30) { console.error(`用户样本不足：${user.length}`); process.exitCode = 1; return; }

  // 训练 L1
  const X: number[][] = [];
  const y: number[] = [];
  for (const t of user) { X.push(messageFeatures(t)); y.push(1); }
  for (const t of agent) { X.push(messageFeatures(t)); y.push(0); }
  const std = fitStandardizer(X);
  const model = trainLogistic(X.map((r) => applyStandardizer(r, std)), y);

  // 让模型模仿
  const examples = user.slice(0, 8).map((t, i) => `${i + 1}. ${t}`).join("\n");
  const reply = await chat(
    readLlmConfig(),
    [
      {
        role: "system",
        content:
          "你会看到某人真实发的若干条消息。请模仿他的**语言习惯**写 10 条新消息：" +
          "一样的句长、断句、标点习惯、语气、中英混写比例。内容要不同（换话题），" +
          "但读起来必须像同一个人写的。每行一条，不要编号，不要解释。",
      },
      { role: "user", content: `他的消息：\n${examples}` },
    ],
    { temperature: 1.0 },
  );

  const generated = reply
    .split("\n")
    .map((l) => l.replace(/^\s*\d+[.、)]\s*/, "").trim())
    .filter((l) => l.length > 0 && !l.startsWith("（"));

  const score = (t: string) => predict(model, applyStandardizer(messageFeatures(t), std));
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

  const realScores = user.slice(0, 20).map(score);
  const genScores = generated.map(score);

  console.log(`真实消息 ${realScores.length} 条   平均 P = ${avg(realScores).toFixed(3)}`);
  console.log(`模仿消息 ${genScores.length} 条   平均 P = ${avg(genScores).toFixed(3)}\n`);

  console.log("模仿出来的样例与得分：");
  generated.slice(0, 6).forEach((t, i) => {
    console.log(`  P=${(genScores[i] ?? 0).toFixed(3)}  ${t.slice(0, 50)}`);
  });

  const gap = avg(realScores) - avg(genScores);
  console.log(`\n差距 ${gap.toFixed(3)}`);
  console.log(
    gap > 0.5
      ? "→ **L1 失效**：它测的是「是不是模型」，不是「像不像他」。任何 LLM 生成文本都会被判低分。"
      : gap > 0.2
        ? "→ L1 有明显偏差，但对风格差异仍有部分敏感。"
        : "→ L1 可用：它对生成文本和真实文本的评分接近。",
  );
}

main().catch((e) => { console.error(`[错误] ${(e as Error).message}`); process.exitCode = 1; });
