/**
 * 工具层（时间 / 搜索格式化）的单元测试。
 *
 * 联网部分不测（要花钱）；只测纯函数：
 *   - runTime 的格式
 *   - formatSearchResults 的拼装与空结果
 */

import { formatSearchResults, runTime, SEARCH_TOOL, TIME_TOOL } from "../modules/agent/tools.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

console.log("\n── 时间 ──");
{
  const now = new Date("2026-12-11T14:05:00");
  eq("格式正确", runTime(now), "现在是 2026-12-11 星期五 14:05。");
  eq("工具名", TIME_TOOL.function.name, "get_time");
  const tp = TIME_TOOL.function.parameters as { properties?: Record<string, unknown> } | undefined;
  if (tp && "properties" in tp && Object.keys(tp.properties ?? {}).length === 0) ok("无参工具");
  else bad("无参工具", JSON.stringify(tp));
}

console.log("\n── 搜索结果拼装 ──");
{
  const fixture = {
    results: [
      { title: "某新闻标题", url: "https://a.com/1", snippet: "短摘要", summary: "长摘要内容", site_name: "甲网站", date: "2026-12-10T00:00:00+00:00", authority: 3 },
      { title: "第二条", url: "https://b.com/2", snippet: "只有 snippet", summary: null, date: null },
    ],
  };
  const text = formatSearchResults(fixture, "测试词", 6);
  if (text.includes("2 条")) ok("报总数");
  else bad("报总数", text.slice(0, 40));
  if (text.includes("长摘要内容")) ok("优先用 summary");
  else bad("优先用 summary", text.slice(0, 40));
  if (text.includes("只有 snippet")) ok("summary 缺失回退 snippet");
  else bad("回退 snippet", text.slice(0, 40));
  if (text.includes("2026-12-10")) ok("带日期");
  else bad("带日期", text.slice(0, 40));
  if (text.includes("https://a.com/1")) ok("带链接");
  else bad("带链接", text.slice(0, 40));
  if (text.includes("不要逐字抄")) ok("提醒用自己的话说");
  else bad("提醒用自己的话说", text.slice(0, 40));
}

console.log("\n── 空结果与畸形输入 ──");
{
  const empty = formatSearchResults({ results: [] }, "找不到的词");
  if (empty.includes("没有找到结果") && empty.includes("别编")) ok("空结果让她直说");
  else bad("空结果让她直说", empty.slice(0, 50));

  const nullPayload = formatSearchResults(null, "x");
  if (nullPayload.includes("没有找到结果")) ok("null 不崩");
  else bad("null 不崩", nullPayload.slice(0, 40));

  const malformed = formatSearchResults({ results: [{ title: 123 }] }, "x");
  if (malformed.includes("123")) ok("非字符串字段能兜底");
  else bad("非字符串字段能兜底", malformed.slice(0, 40));
}

console.log("\n── 搜索工具定义 ──");
{
  eq("工具名", SEARCH_TOOL.function.name, "search_web");
  const props = (SEARCH_TOOL.function.parameters as { properties?: Record<string, unknown> }).properties;
  if (props && "query" in props) ok("有 query 参数");
  else bad("有 query 参数", JSON.stringify(props));
  if (SEARCH_TOOL.function.description.includes("不要编")) ok("描述里写明不编");
  else bad("描述里写明不编", "没写");
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
