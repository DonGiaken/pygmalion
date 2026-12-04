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
import { RECALL_TOOL, recencyWeight, runRecall } from "../src/recall.ts";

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

// ★ 注意：主 fixture 必须是"最近的"。
//   新规则按时间加权，30 天前的东西会被判成"想不起来"——
//   那是正确行为，但会让"能查到"的用例失效。
const t0 = Date.now() - 30 * 60_000;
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

console.log("\n── 不设条数上限，改成按时间加权 ──");
{
  // 20 条"刚刚发生"的记录：都该记得，不该被截断成 6 条
  const near = Date.now() - 60_000;
  for (let i = 0; i < 20; i++) {
    log.appendMessage({
      conversationId: "c1",
      senderId: chen.id,
      content: `刚才说过的失眠细节第 ${i} 条`,
      createdAt: near + i,
    });
  }
  const r = runRecall(log, "c1", "失眠", names, new Date());
  if (r.hits.length > 6) ok(`不截断到 6 条（实际 ${r.hits.length}）`);
  else bad("不截断到 6 条", String(r.hits.length));
  if (r.hits.every((h) => h.clarity > 0.9)) ok("刚刚发生的清晰度接近 1");
  else bad("刚刚发生的清晰度接近 1", JSON.stringify(r.hits.map((h) => h.clarity)));
}

console.log("\n── 时间越久越模糊 ──");
{
  const twoHours = 1.5 * 3_600_000;
  const fiveDays = 5 * 86_400_000;
  const fortyDays = 40 * 86_400_000;
  if (recencyWeight(twoHours) === 1) ok("2 小时内权重 1.0（同一次对话）");
  else bad("2 小时内权重 1.0", String(recencyWeight(twoHours)));

  const w5 = recencyWeight(fiveDays);
  if (w5 > 0.3 && w5 < 0.6) ok(`5 天约剩一半（${w5.toFixed(2)}）`);
  else bad("5 天约剩一半", String(w5));

  if (recencyWeight(fortyDays) < 0.05) ok("40 天后基本想不起来");
  else bad("40 天后基本想不起来", String(recencyWeight(fortyDays)));
}

console.log("\n── 太久的只留下「有这回事」──");
{
  const d2 = mkdtempSync(join(tmpdir(), "old-"));
  const old = ChatLog.open(join(d2, "o.sqlite3"));
  const u = old.upsertParticipant({ handle: "u", displayName: "你" });
  old.createConversation({ id: "c1" });
  const longAgo = Date.now() - 90 * 86_400_000;
  old.appendMessage({ conversationId: "c1", senderId: u.id, content: "很久以前说过的失眠", createdAt: longAgo });

  const r = runRecall(old, "c1", "失眠", new Map([[u.id, "你"]]), new Date());
  if (r.hits.length === 0 && r.vague) ok("三个月前的：想不起细节");
  else bad("三个月前的：想不起细节", JSON.stringify({ n: r.hits.length, vague: r.vague }));
  if (r.text.includes("想不起来了")) ok("明确说想不起来");
  else bad("明确说想不起来", r.text.slice(0, 40));
  if (!r.text.includes("很久以前说过")) ok("不把原文倒出来");
  else bad("不把原文倒出来", "倒出来了");
  old.close();
  rmSync(d2, { recursive: true, force: true });
}

console.log("\n── 排队模式：不翻比「正在回的这条」更新的记录 ──");
{
  // ★ 排队模式下用户消息"到达即写库"。她回上一条时你新发的消息已经进库了，
  //   如果不设截止，这一轮生成中的 recall 会把下一轮才该看见的话翻出来。
  const tNow = Date.now();
  log.appendMessage({
    conversationId: "c1",
    senderId: chen.id,
    content: "上一条说过的失眠药",
    createdAt: tNow,
  });
  log.appendMessage({
    conversationId: "c1",
    senderId: chen.id,
    content: "刚补的一句失眠（还没轮到回）",
    createdAt: tNow + 5_000,
  });

  // 设截止为"正在回的这条"的写入时间：更新的那条不该被翻到
  const r = runRecall(log, "c1", "失眠", names, new Date(), tNow + 1);
  const texts = r.hits.map((h) => h.text);
  if (texts.some((t) => t.includes("还没轮到回"))) {
    bad("截止外的记录被翻到", JSON.stringify(texts.slice(-3)));
  } else {
    ok("比当前消息更晚的记录不会被翻到");
  }
  if (texts.some((t) => t.includes("上一条说过的失眠药"))) ok("截止内的记录照常能翻到");
  else bad("截止内的记录照常能翻到", JSON.stringify(texts.slice(-3)));
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
log.close();
rmSync(dir, { recursive: true, force: true });
if (fail > 0) process.exitCode = 1;
