/**
 * 外部输入（抓取端）的单元测试。
 *
 * 不联网 —— 用固定 JSON 验证解析规则。
 * 联网的部分（真去 X / B 站）由 `pnpm mira social --dry` 手工验证。
 */

import { parseXTimeline, xReady } from "../src/social.ts";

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

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
