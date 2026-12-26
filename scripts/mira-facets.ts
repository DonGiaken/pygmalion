/**
 * 多切面报告 —— 把同一个人的消息按说话状态分开，看每一面各自长什么样。
 *
 * 见 docs/mira-spec.md §7 / §13 第 5 步。
 *
 * 用法：
 *   node --experimental-strip-types scripts/mira-facets.ts <sessions.jsonl>
 */

import { readFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import { FACET_LABELS, facetConfidence, groupByFacet } from "../modules/agent/facets.ts";
import { extractStyle } from "../modules/agent/style.ts";

type Json = Record<string, unknown>;

function loadUser(path: string): string[] {
  const out: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try { obj = JSON.parse(line) as Json; } catch (error) { logWarn("mira-facets", error); continue; }
    if (obj["type"] !== "user/message") continue;
    const c = (obj["data"] as Json | undefined)?.["content"];
    const t = Array.isArray(c) ? c.map((p) => String((p as Json)["text"] ?? "")).join("").trim() : "";
    if (t && !t.startsWith("Current runtime context")) out.push(t);
  }
  return out;
}

const CONF_LABEL: Record<string, string> = {
  insufficient: "⚠ 不足（<15）",
  weak: "弱（15–40）",
  ok: "可用（40–150）",
  strong: "强（>150）",
};

function main(): void {
  const path = process.argv[2];
  if (!path) { console.error("用法: mira-facets.ts <sessions.jsonl>"); process.exitCode = 1; return; }

  const user = loadUser(path);
  if (user.length < 20) { console.error(`样本不足：${user.length}`); process.exitCode = 1; return; }

  const groups = groupByFacet(user);
  const total = user.length;

  console.log(`共 ${total} 条消息，分成 ${groups.filter((g) => g.messages.length > 0).length} 个切面\n`);

  console.log("切面            条数   占比   置信度");
  for (const g of groups) {
    const pct = ((g.messages.length / total) * 100).toFixed(0);
    console.log(
      `  ${FACET_LABELS[g.facet].padEnd(12)} ${String(g.messages.length).padStart(4)}  ${pct.padStart(4)}%   ${CONF_LABEL[facetConfidence(g.messages.length)]}`,
    );
  }

  console.log("\n各切面的风格差异：");
  console.log("  切面          中位字数  p90   句号率 无标点率 英文率");
  for (const g of groups) {
    if (g.messages.length < 5) continue;
    const f = extractStyle(g.messages.map((content) => ({ role: "user" as const, content })), "user");
    console.log(
      `  ${FACET_LABELS[g.facet].padEnd(12)} ` +
        `${String(f.chars.p50).padStart(6)}  ${String(f.chars.p90).padStart(4)}  ` +
        `${(f.punctuation.period * 100).toFixed(0).padStart(5)}%  ` +
        `${(f.punctuation.none * 100).toFixed(0).padStart(6)}%  ` +
        `${(f.latin * 100).toFixed(0).padStart(5)}%`,
    );
  }

  // 最关键的判断：各切面之间的差异，是否大于"人自身的波动"
  const usable = groups.filter((g) => g.messages.length >= 15);
  if (usable.length >= 2) {
    const medians = usable.map((g) => extractStyle(g.messages.map((content) => ({ role: "user" as const, content })), "user").chars.p50);
    const spread = Math.max(...medians) / Math.max(1, Math.min(...medians));
    console.log(`\n切面间中位长度跨度：${spread.toFixed(1)}×`);
    console.log(
      spread >= 2
        ? "→ **跨度 ≥2 倍，说明切面必须分开建档案；合并成一个会得到一个谁都不是的平均值。**"
        : "→ 跨度不大，合并建档案也许可以接受（但样本量足够时仍建议分开）。",
    );
  } else {
    console.log("\n有效切面不足 2 个（每个需要 ≥15 条），无法比较切面差异。");
  }

  console.log("\n注意：关键词分类会把反讽、引用别人的话分错，分类结果应当可手动覆盖。");
}

main();
