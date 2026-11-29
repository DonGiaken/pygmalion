/**
 * "翻记录"工具的单元测试。
 *
 * ★ 核心不是搜索能不能用，而是**找不到时会怎么说**。
 *   一个会编造"你上次说……"的陪伴者，比一个说"我记不清了"的
 *   危险得多 —— 它会让用户以为被记住，其实是幻觉。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatLog } from "../src/chatlog/index.ts";
import { RECALL_TOOL, runRecall } from "../src/recall.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

const dir = mkdtempSync(join(tmpdir(), "recall-"));
const log = ChatLog.open(join(dir, "c.sqlite3"));
const chen = log.upsertParticipant({ handle: "chen", displayName: "你" });
const virgo = log.upsertParticipant({ handle: "virgo", displayName: "她", kind: "bot" });
log.createConversation({ id: "c1" });
const names = new Map([[chen.id, "你"], [virgo.id, "她"]]);

const t0 = Date.now() - 30 * 86_400_000;
log.appendMessage({ conversationId: "c1", senderId: chen.id, content: "我最近老是失眠，三点还醒着", createdAt: t0 });
log.appendMessage({ conversationId: "c1", senderId: virgo.id, content: "那就别硬躺着了", createdAt: t0 + 1000 });

console.log("\n── 工具定义 ──");
{
  eq("工具名是 recall", RECALL_TOOL.function.name, "recall");
  const props = (RECALL_TOOL.function.parameters as { properties?: Record<string, unknown> }).properties;
  if (props && "query" in props) ok("参数里有 query");
  else bad("参数里有 query", JSON.stringify(props));
  if (RECALL_TOOL.function.description.includes("不要凭印象编")) ok("描述里写明了不许编");
  else bad("描述里写明不许编", "没写");
}

console.log("\n── 查到了 ──");
{
  const r = runRecall(log, "c1", "失眠", names);
  eq("命中 1 条", r.hits.length, 1);
  if (r.text.includes("失眠")) ok("结果里含关键词");
  else bad("结果里含关键词", r.text.slice(0, 40));
  if (r.text.includes("不要逐字复述")) ok("提醒她用自己的话说");
  else bad("提醒用自己的话说", "没写");
  if (!r.text.includes(chen.id)) ok("不暴露内部 id");
  else bad("不暴露内部 id", "出现了");
}

console.log("\n── 查不到（最关键）──");
{
  const r = runRecall(log, "c1", "区块链", names);
  eq("命中 0 条", r.hits.length, 0);
  if (r.text.includes("没找到")) ok("明确说没找到");
  else bad("明确说没找到", r.text.slice(0, 40));
  if (r.text.includes("不要编")) ok("明确禁止编造");
  else bad("明确禁止编造", "没写");

  // 绝不能出现"你上次说过"这种幻觉句式
  if (!r.text.includes("你上次说")) ok("不生成幻觉内容");
  else bad("不生成幻觉内容", "出现了");
}

console.log("\n── 空查询 ──");
{
  const r = runRecall(log, "c1", "   ", names);
  eq("空查询不返回结果", r.hits.length, 0);
  if (r.text.includes("没给出")) ok("提示没给关键词");
  else bad("提示没给关键词", r.text.slice(0, 30));
}

console.log("\n── 只查本会话 ──");
{
  log.createConversation({ id: "c2" });
  log.appendMessage({ conversationId: "c2", senderId: chen.id, content: "另一个会话里的失眠记录" });
  const r = runRecall(log, "c1", "失眠", names);
  eq("不会串到别的会话", r.hits.length, 1);
}

console.log("\n── 结果条数有上限 ──");
{
  for (let i = 0; i < 20; i++) {
    log.appendMessage({ conversationId: "c1", senderId: chen.id, content: `失眠记录第 ${i} 条` });
  }
  const r = runRecall(log, "c1", "失眠", names);
  if (r.hits.length <= 6) ok(`一次最多翻 6 条（实际 ${r.hits.length}）`);
  else bad("一次最多翻 6 条", String(r.hits.length));
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
log.close();
rmSync(dir, { recursive: true, force: true });
if (fail > 0) process.exitCode = 1;
