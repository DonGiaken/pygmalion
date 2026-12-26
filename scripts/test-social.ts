/**
 * 外部输入（抓取端）的单元测试。
 *
 * 不联网 —— 用固定 JSON 验证解析规则。
 * 联网的部分（真去 X / B 站）由 `pnpm mira social --dry` 手工验证。
 */

import { parseXTimeline, xReady } from "../modules/agent/social.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

console.log("\n── X 时间线解析 ──");
{
  const fixture = {
    globalObjects: {
      tweets: {
        "1": { text: "低热度的普通推文", user_id_str: "u1", favorite_count: 10, reply_count: 2 },
        "2": { text: "高热度的推文", user_id_str: "u2", favorite_count: 900, reply_count: 30 },
        "3": { text: "RT @someone: 这是转推", user_id_str: "u3", favorite_count: 5000, reply_count: 9 },
        "4": { text: "   ", user_id_str: "u4", favorite_count: 1 },
      },
      users: { u1: { screen_name: "a" }, u2: { screen_name: "b" } },
    },
  };

  const items = parseXTimeline(fixture, 5);
  eq("转推被排除", items.some((i) => i.title.startsWith("RT @")), false);
  eq("空白推文被排除", items.length, 2);
  eq("按热度降序", items[0]?.title, "高热度的推文");
  eq("来源标记为 x", items[0]?.source, "x");
  eq("有回复的标记正确", items[0]?.hasReplies, true);
  eq("limit 生效", parseXTimeline(fixture, 1).length, 1);
}

console.log("\n── 空/异常输入不崩 ──");
{
  eq("空对象", parseXTimeline({}), []);
  eq("null", parseXTimeline(null), []);
  eq("没有 tweets 字段", parseXTimeline({ globalObjects: {} }), []);
}

console.log("\n── 配置守卫 ──");
{
  const saved = { a: process.env["TWIKIT_AUTH_TOKEN"], c: process.env["TWIKIT_CT0"] };
  delete process.env["TWIKIT_AUTH_TOKEN"];
  delete process.env["TWIKIT_CT0"];
  const r = xReady();
  if (!r.ok) ok("缺 cookie 时明确报告不可用");
  else bad("缺 cookie 时报告不可用", "说 ok");

  process.env["TWIKIT_AUTH_TOKEN"] = "x";
  process.env["TWIKIT_CT0"] = "y";
  if (xReady().ok) ok("有 cookie 时报告可用");
  else bad("有 cookie 时报告可用", "说不可用");

  if (saved.a === undefined) delete process.env["TWIKIT_AUTH_TOKEN"];
  else process.env["TWIKIT_AUTH_TOKEN"] = saved.a;
  if (saved.c === undefined) delete process.env["TWIKIT_CT0"];
  else process.env["TWIKIT_CT0"] = saved.c;
}

console.log("\n── 生活时刻：印象归一化与节律守卫 ──");
{
  const { coerceBrowseImpressions, shouldBrowse } = await import("../modules/agent/life.ts");

  eq(
    "LLM 输出归一化",
    coerceBrowseImpressions([
      { what: "有人在认真怀念小时候的游戏", feel: 0.3, intensity: 0.4 },
      { what: "", feel: 0.5, intensity: 0.5 },
      "垃圾行",
      { what: "越界的情绪被夹住", feel: 9, intensity: -3 },
    ]),
    [
      { what: "有人在认真怀念小时候的游戏", feel: 0.3, intensity: 0.4 },
      { what: "越界的情绪被夹住", feel: 1, intensity: -1 },
    ],
  );
  eq("非数组输出 → 空", coerceBrowseImpressions({ what: "x" }), []);

  // 节律：夜型人格在半夜精力低 → 不浏览
  const nightOwl = {
    id: "t",
    displayName: "t",
    traits: { extraversion: 30, openness: 70, agreeableness: 40, conscientiousness: 50 },
    chronotype: "night",
    chronotypeDrift: 0,
  } as never;
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pyg-life-"));
  if (!shouldBrowse(dir, nightOwl, new Date("2026-11-24T04:00:00")).should) {
    ok("凌晨精力低时不浏览");
  } else {
    bad("凌晨精力低时不浏览", "说要浏览");
  }
  if (shouldBrowse(dir, nightOwl, new Date("2026-11-24T22:00:00")).should) {
    ok("晚上（夜型清醒时）可以浏览");
  } else {
    bad("晚上（夜型清醒时）可以浏览", "说不浏览");
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 生活时刻：浏览记忆归一化（2026-12 用户拍板：浏览也要有记忆）──");
{
  const { coerceBrowseMemories } = await import("../modules/agent/life.ts");

  eq(
    "记忆输出归一化（confidence/importance 夹进低档）",
    coerceBrowseMemories([
      { text: "最近有款新游戏PV大家都在讨论", confidence: 0.5, importance: 0.4 },
      { text: "越界的置信度被夹住", confidence: 0.99, importance: 0.9 },
      { text: "没有数值的用默认低档", confidence: "x", importance: undefined },
      { text: "", confidence: 0.5, importance: 0.4 },
      "垃圾行",
    ]),
    [
      { text: "最近有款新游戏PV大家都在讨论", confidence: 0.5, importance: 0.4 },
      { text: "越界的置信度被夹住", confidence: 0.6, importance: 0.5 },
      { text: "没有数值的用默认低档", confidence: 0.5, importance: 0.3 },
    ],
  );
  eq("非数组输出 → 空", coerceBrowseMemories({ text: "x" }), []);
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
