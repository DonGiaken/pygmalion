/**
 * 聊天记录库的单元测试。
 *
 * ★ 最重要的一条：**并发写入不能丢数据**。
 *   旧实现（JSONL 整文件重写）在网页和命令行同时开着时，
 *   先写的那边会被覆盖 —— 实测 'A 说的话' 直接消失。
 *   这是"保存所有聊天记录"要求的底线。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatLog } from "../src/chatlog/index.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

const dir = mkdtempSync(join(tmpdir(), "chatlog-"));
const path = join(dir, "test.sqlite3");

function fresh(): ChatLog {
  const log = ChatLog.open(path);
  const a = log.upsertParticipant({ handle: "alice", kind: "human" });
  log.upsertParticipant({ handle: "bob", kind: "bot" });
  if (log.listConversations().length === 0) {
    log.createConversation({ id: "c1", title: "测试会话", members: [a.id] });
  }
  return log;
}

console.log("\n── 基本读写 ──");
{
  const log = fresh();
  const alice = log.upsertParticipant({ handle: "alice" });
  const m = log.appendMessage({ conversationId: "c1", senderId: alice.id, content: "你好" });
  eq("写入返回内容正确", m.content, "你好");
  eq("能读回来", log.listMessages({ conversationId: "c1" })[0]?.content, "你好");
  eq("参与者不重复创建", log.upsertParticipant({ handle: "alice" }).id, alice.id);
}

console.log("\n── ★ 并发：两个连接各写一条，都必须留下 ──");
{
  const a = ChatLog.open(path);
  const b = ChatLog.open(path);
  const alice = a.upsertParticipant({ handle: "alice" });
  const bob = a.upsertParticipant({ handle: "bob" });

  a.appendMessage({ conversationId: "c1", senderId: alice.id, content: "A 说的话" });
  b.appendMessage({ conversationId: "c1", senderId: bob.id, content: "B 说的话" });

  a.close();
  b.close();

  const check = ChatLog.open(path);
  const contents = check.listMessages({ conversationId: "c1", limit: 100 }).map((x) => x.content);
  if (contents.includes("A 说的话") && contents.includes("B 说的话")) {
    ok("两条都在（并发不丢）");
  } else {
    bad("两条都在（并发不丢）", JSON.stringify(contents));
  }
  check.close();
}

console.log("\n── 全文搜索 ──");
{
  const log = ChatLog.open(path);
  const alice = log.upsertParticipant({ handle: "alice" });
  log.appendMessage({ conversationId: "c1", senderId: alice.id, content: "今天面试没过，第二轮被刷了" });

  const fts = log.search("第二轮");
  if (fts.length > 0) ok(`3 字走 FTS（命中 ${fts.length}）`);
  else bad("3 字走 FTS", "0 条");

  const like = log.search("面试");
  if (like.length > 0) ok(`2 字回退 LIKE（命中 ${like.length}）`);
  else bad("2 字回退 LIKE", "0 条");

  eq("搜不到的关键词返回空", log.search("区块链").length, 0);
  log.close();
}

console.log("\n── 软删除：留下记录但不出列表 ──");
{
  const log = ChatLog.open(path);
  const alice = log.upsertParticipant({ handle: "alice" });
  const m = log.appendMessage({ conversationId: "c1", senderId: alice.id, content: "要删的这句" });
  if (log.deleteMessage(m.id)) ok("删除返回 true");
  else bad("删除返回 true", "false");

  const listed = log.listMessages({ conversationId: "c1", limit: 100 }).map((x) => x.content);
  eq("删除后不在列表里", listed.includes("要删的这句"), false);
  eq("删不存在的返回 false", log.deleteMessage("nope"), false);
  if (log.exportJsonl("c1").includes("要删的这句")) ok("导出仍保留（软删除）");
  else bad("导出仍保留（软删除）", "没了");
  log.close();
}

console.log("\n── 导出与统计 ──");
{
  const log = ChatLog.open(path);
  const jsonl = log.exportJsonl();
  if (jsonl.split("\n").filter(Boolean).length > 0) ok("JSONL 导出有内容");
  else bad("JSONL 导出有内容", "空");

  const parsed = JSON.parse(jsonl.split("\n")[0] as string) as Record<string, unknown>;
  if ("content" in parsed && "createdAt" in parsed) ok("导出字段完整");
  else bad("导出字段完整", JSON.stringify(Object.keys(parsed)));

  const md = log.exportMarkdown("c1");
  if (md.startsWith("# ")) ok("Markdown 导出有标题");
  else bad("Markdown 导出有标题", md.slice(0, 20));

  const s = log.stats();
  if (s.messages > 0 && s.conversations > 0) ok(`统计正常（${s.messages} 条）`);
  else bad("统计正常", JSON.stringify(s));
  log.close();
}

console.log("\n── meta 与 reply_to ──");
{
  const log = ChatLog.open(path);
  const alice = log.upsertParticipant({ handle: "alice" });
  const first = log.appendMessage({ conversationId: "c1", senderId: alice.id, content: "第一句" });
  const second = log.appendMessage({
    conversationId: "c1",
    senderId: alice.id,
    content: "引用回复",
    replyTo: first.id,
    meta: { delayMs: 6543, model: "test" },
  });
  eq("reply_to 保存正确", second.replyTo, first.id);
  eq("meta 保存正确", second.meta, { delayMs: 6543, model: "test" });

  const readBack = log.listMessages({ conversationId: "c1", limit: 100 }).find((m) => m.id === second.id);
  eq("meta 读回来还是对象", readBack?.meta, { delayMs: 6543, model: "test" });
  log.close();
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
rmSync(dir, { recursive: true, force: true });
if (fail > 0) process.exitCode = 1;
