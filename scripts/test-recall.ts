/**
 * recall 现在是语义检索 SurrealDB 里的聊天原文，不是 SQLite 关键词搜索。
 * 仍验证：当前会话/时间截止隔离、空查询不编造、输出不带内部标识、只读不强化。
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

if (process.env["PYGMALION_TEST"] !== "1" || process.env["PYGMALION_ENV_FILE"] !== "/dev/null") {
  throw new Error("Run with PYGMALION_TEST=1 PYGMALION_ENV_FILE=/dev/null");
}
const tempBase = realpathSync(tmpdir());
const dir = mkdtempSync(join(tempBase, "pyg-recall-"));
function cleanup(): void {
  const target = resolve(dir);
  if (target !== realpathSync(dir) || dirname(target) !== tempBase || !basename(target).startsWith("pyg-recall-")) {
    throw new Error(`Refusing unsafe cleanup: ${target}`);
  }
  rmSync(target, { recursive: true, force: true });
}
let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail = "断言不成立") => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} — ${detail}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

try {
  const { MemoryStore } = await import("../modules/agent/memory.ts");
  const { InMemoryMemoryRepository } = await import("../modules/agent/memory/repository.ts");
  const { testEmbedder } = await import("../modules/agent/embed.ts");
  const { conversationMemoryContext } = await import("../modules/agent/conversation-memory.ts");
  const { RECALL_TOOL, runRecall } = await import("../modules/agent/recall.ts");
  const repository = new InMemoryMemoryRepository("recall-test");
  const store = new MemoryStore(join(dir, "memory"), testEmbedder(), () => 0.5, repository);
  await store.load();
  const userId = "user-1";
  const botId = "bot-1";
  const names = new Map([[userId, "你"], [botId, "她"]]);
  let seq = 0;
  const add = async (conversationId: string, role: "user" | "assistant", text: string, createdAt: number) => {
    const senderId = role === "user" ? userId : botId;
    const context = conversationMemoryContext({
      id: `${conversationId}-${++seq}`, conversationId, senderId, observerId: "virgo", role, text, createdAt,
    });
    await store.addConversationMessage({
      text: `${role === "user" ? "用户" : "助手"}（${JSON.stringify(senderId)}）说：${text}`,
      rawText: text, role,
    }, context);
    return context.evidence.scopeId;
  };
  const now = new Date("2026-11-24T15:00:00Z");
  const t0 = now.getTime() - 30 * 60_000;
  const scope = await add("c1", "user", "我最近老是失眠，三点还醒着", t0);
  await add("c1", "assistant", "那就别硬躺着了", t0 + 1000);
  await add("c2", "user", "另一个会话里的失眠记录", t0);

  console.log("\n── 工具定义 ──");
  eq("工具名是 recall", RECALL_TOOL.function.name, "recall");
  const props = (RECALL_TOOL.function.parameters as { properties?: Record<string, unknown> }).properties;
  check("参数里有 query", !!props && "query" in props);
  check("描述明确不许凭印象编", RECALL_TOOL.function.description.includes("不要凭印象编"));
  check("描述说明按语义检索", RECALL_TOOL.function.description.includes("语义检索"));

  console.log("\n── 按语义找到原文，且只在本会话 ──");
  {
    const r = await runRecall(store, scope, "老是失眠", names, now);
    check("有命中", r.hits.length > 0);
    check("返回原始消息而不是带 UUID 的存储文本", r.hits.some((h) => h.text === "我最近老是失眠，三点还醒着"));
    check("不返回另一会话", !r.text.includes("另一个会话里的失眠记录"));
    check("显示参与者名称", r.hits.some((h) => h.who === "你"));
    check("不暴露内部用户 id", !r.text.includes(userId) && !r.text.includes(botId));
    check("不暴露 session/owner 标识", !r.text.includes(scope));
    eq("档案清晰度兼容字段恒为 1", r.hits.every((h) => h.clarity === 1), true);
    eq("真实档案不伪造 vague", r.vague, false);
    check("区分当时记录与当前事实", r.text.includes("聊天记录节选") && r.text.includes("不等于当前事实"));
    check("明确不能补造缺失细节", r.text.includes("不要补造缺失细节"));
  }

  console.log("\n── 找不到与空查询不编造 ──");
  {
    const r = await runRecall(store, scope, "区块链", names, now);
    eq("没找到时零命中", r.hits.length, 0);
    eq("没找到不伪造 vague", r.vague, false);
    check("明确说没找到", r.text.includes("没找到"));
    check("明确禁止编造", r.text.includes("不要编"));
    const empty = await runRecall(store, scope, "   ", names, now);
    eq("空查询不返回结果", empty.hits, []);
    check("空查询提示未提供内容", empty.text.includes("没给出"));
  }

  console.log("\n── beforeAt 严格隔离 ──");
  {
    const cutoff = now.getTime();
    await add("queue", "user", "上一条说过的失眠药", cutoff - 1);
    await add("queue", "user", "正在回应的失眠消息", cutoff);
    await add("queue", "user", "刚补的失眠消息还没轮到回", cutoff + 5000);
    const r = await runRecall(store, "virgo:queue", "老是失眠", names, now, cutoff);
    check("只返回严格早于截止时间的消息", r.hits.some((h) => h.text === "上一条说过的失眠药"));
    check("当前消息不进入召回", !r.hits.some((h) => h.text.includes("正在回应的失眠消息")));
    check("未来排队消息不进入召回", !r.text.includes("还没轮到回"));
  }

  console.log("\n── 空会话不串库 ──");
  {
    const r = await runRecall(store, "virgo:missing", "老是失眠", names, now);
    eq("不存在的会话零命中", r.hits, []);
  }

  console.log("\n── 翻旧记忆不改写数据库 ──");
  {
    const before = await repository.load();
    await runRecall(store, scope, "老是失眠", names, now);
    const after = await repository.load();
    // InMemory repository 的 revision 只由 commit 改变；recall 不应产生提交。
    eq("recall 不改变 revision", after.revision, before.revision);
  }
} finally {
  cleanup();
}
console.log(`\n════════════════════════════\n  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
