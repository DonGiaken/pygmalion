/**
 * L1 归属判别 —— 训练并评估"这句话来自本人的概率"。
 *
 * 见 docs/mira-spec.md §5.1 / §13 第 3 步。
 *
 * 用法：
 *   node --experimental-strip-types scripts/mira-l1.ts <sessions.jsonl>
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import {
  FEATURE_NAMES,
  applyStandardizer,
  crossValidate,
  fitStandardizer,
  messageFeatures,
  trainLogistic,
  predict,
} from "../modules/agent/discriminator.ts";

type Json = Record<string, unknown>;

function load(path: string): { user: string[]; agent: string[] } {
  const user: string[] = [];
  const agent: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("mira-l1", error); continue; }
    const data = obj["data"] as Json | undefined;
    if (obj["type"] === "user/message") {
      const c = data?.["content"];
      const t = Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("") : "";
      if (t && !t.startsWith("Current runtime context")) user.push(t.trim());
    } else if (obj["type"] === "assistant/message") {
      const c = (data?.["message"] as Json | undefined)?.["content"];
      const t = Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("") : "";
      if (t && t.length > 10) agent.push(t.trim());
    }
  }
  return { user, agent };
}

function main(): void {
  const path = process.argv[2];
  if (!path) { console.error("用法: mira-l1.ts <sessions.jsonl>"); process.exitCode = 1; return; }

  const { user, agent } = load(path);
  if (user.length < 30 || agent.length < 30) {
    console.error(`样本不足：用户 ${user.length}，对照 ${agent.length}`);
    process.exitCode = 1;
    return;
  }

  const X: number[][] = [];
  const y: number[] = [];
  for (const t of user) { X.push(messageFeatures(t)); y.push(1); }
  for (const t of agent) { X.push(messageFeatures(t)); y.push(0); }

  console.log(`正样本（本人）${user.length} 条 · 负样本（对照）${agent.length} 条`);
  console.log(`特征 ${FEATURE_NAMES.length} 维\n`);

  // 交叉验证
  const folds = crossValidate(X, y, 5);
  const meanAuc = folds.reduce((s, f) => s + f.auc, 0) / (folds.length || 1);
  const meanAcc = folds.reduce((s, f) => s + f.accuracy, 0) / (folds.length || 1);
  console.log(`5 折交叉验证`);
  folds.forEach((f, i) => console.log(`  折 ${i + 1}: AUC ${f.auc.toFixed(3)}  准确率 ${(f.accuracy * 100).toFixed(1)}%`));
  console.log(`\n**平均 AUC ${meanAuc.toFixed(3)} · 平均准确率 ${(meanAcc * 100).toFixed(1)}%**`);
  console.log(`随机基线 AUC 0.500，完美 1.000\n`);

  // 全量训练，看权重（可读性：这就是照镜子的部分）
  const std = fitStandardizer(X);
  const model = trainLogistic(X.map((r) => applyStandardizer(r, std)), y);
  const ranked = model.weights
    .map((w, i) => ({ name: FEATURE_NAMES[i] ?? `f${i}`, w }))
    .sort((a, b) => Math.abs(b.w) - Math.abs(a.w));

  console.log("特征权重（正 = 更像本人）");
  for (const r of ranked.slice(0, 8)) {
    const bar = "█".repeat(Math.min(20, Math.round(Math.abs(r.w) * 4)));
    console.log(`  ${r.name.padEnd(14)} ${r.w >= 0 ? "+" : "-"}${Math.abs(r.w).toFixed(2).padStart(5)} ${bar}`);
  }

  // 自检：几条真实用户消息的分数
  console.log("\n自检（真实用户消息的 P）：");
  for (const t of user.slice(0, 5)) {
    const p = predict(model, applyStandardizer(messageFeatures(t), std));
    console.log(`  P=${p.toFixed(3)}  ${t.slice(0, 40).replace(/\n/g, " ")}`);
  }
}

main();
