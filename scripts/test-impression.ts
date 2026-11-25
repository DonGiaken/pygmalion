/**
 * 印象层的单元测试。
 *
 * 见 docs/feature-social-browsing.md §3。
 * 最关键的一条：**detail 永远为空** —— 原文不保留，她只能想起，不能回放。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addImpression,
  aggregateMoodDelta,
  describeImpressions,
  freshness,
  loadImpressions,
  prune,
  saveImpressions,
  type Impression,
} from "../src/impression.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };

const dir = mkdtempSync(join(tmpdir(), "pyg-imp-"));
const now = new Date("2026-11-24T15:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

console.log("\n── 存储：原文绝不保留 ──");
{
  const imp = addImpression(
    dir,
    { what: "网上有人为了小事吵得很凶", who: "评论区", feel: -0.5, intensity: 0.6, source: "bilibili" },
    now,
  );
  if (imp.detail === null) ok("detail 为 null");
  else bad("detail 为 null", String(imp.detail));

  // 即使传了原文也会被丢掉（addImpression 不接受 detail 字段）
  const stored = loadImpressions(dir);
  if (stored.every((i) => i.detail === null)) ok("落盘后 detail 仍为 null");
  else bad("落盘后 detail 仍为 null", "有非空");

  // 手动篡改文件也应在读取时被清掉
  saveImpressions(dir, [
    { ...(stored[0] as Impression), detail: "他原话说的是……" as unknown as null },
  ]);
  const reloaded = loadImpressions(dir);
  if (reloaded.every((i) => i.detail === null)) ok("读盘时强制清空 detail（防御）");
  else bad("读盘时强制清空 detail", "没清掉");
}

console.log("\n── 衰减：忘掉是默认 ──");
{
  const fresh: Impression = {
    id: "a", what: "刚看到的", who: "评论区", when: hoursAgo(0).toISOString(),
    feel: -0.5, intensity: 0.8, decay: "normal", detail: null, source: "bilibili",
  };
  const old: Impression = { ...fresh, id: "b", when: hoursAgo(24 * 30).toISOString() };

  if (freshness(fresh, now) > freshness(old, now)) ok("越旧越淡");
  else bad("越旧越淡", `${freshness(fresh, now)} vs ${freshness(old, now)}`);

  if (prune([fresh, old], now).length === 1) ok("淡到阈值以下会被丢掉");
  else bad("淡到阈值以下会被丢掉", String(prune([fresh, old], now).length));

  // 负面记得更久
  const neg: Impression = { ...fresh, id: "c", feel: -0.8 };
  const pos: Impression = { ...fresh, id: "d", feel: 0.8 };
  if (freshness(neg, now) === freshness(pos, now)) {
    // 同一时刻权重相同（半衰期只在随时间衰减时体现）
    const later = hoursAgo(-48);
    if (freshness(neg, later) > freshness(pos, later)) ok("负面衰减更慢");
    else bad("负面衰减更慢", `${freshness(neg, later)} vs ${freshness(pos, later)}`);
  }
}

console.log("\n── 情绪聚合：上限很低 ──");
{
  const d2 = mkdtempSync(join(tmpdir(), "pyg-imp2-"));
  // 塞 20 条极强的负面
  for (let i = 0; i < 20; i++) {
    addImpression(d2, { what: `负面事件 ${i}`, who: "评论区", feel: -1, intensity: 1, source: "bilibili" }, now);
  }
  const list = loadImpressions(d2);
  const delta = aggregateMoodDelta(list, now);
  console.log(`    20 条极负面 → 情绪偏移 ${delta.toFixed(3)}`);
  if (delta >= -0.12) ok("负面偏移被压在 −0.12 以内");
  else bad("负面偏移被压在 −0.12 以内", String(delta));
  if (delta < 0) ok("方向正确（负面让情绪下降）");
  else bad("方向正确", String(delta));
  rmSync(d2, { recursive: true, force: true });
}

console.log("\n── 见闻描述：不含原文 ──");
{
  const d3 = mkdtempSync(join(tmpdir(), "pyg-imp3-"));
  addImpression(d3, { what: "网上有人为了很小的事吵得很凶", who: "评论区", feel: -0.5, intensity: 0.7, source: "bilibili" }, now);
  const text = describeImpressions(loadImpressions(d3), now);
  if (text.includes("网上有人为了很小的事吵得很凶")) ok("包含印象摘要");
  else bad("包含印象摘要", text.slice(0, 40));
  if (text.includes("记不清")) ok("明确告诉她细节记不清了");
  else bad("告诉她细节记不清", "没写");
  if (!text.includes("bilibili") && !text.includes("http")) ok("不含来源链接或 ID");
  else bad("不含来源链接或 ID", "出现了");
  rmSync(d3, { recursive: true, force: true });
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
rmSync(dir, { recursive: true, force: true });
if (fail > 0) process.exitCode = 1;
