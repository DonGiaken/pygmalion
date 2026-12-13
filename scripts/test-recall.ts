/**
 * 翻记录是访问聊天档案，不是自发回忆：年代久远不能屏蔽真实节选或伪造模糊。
 * 保留会话隔离、严格 beforeAt、输出条数/节选长度上限和不编造边界。
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

if (process.env["PYGMALION_TEST"] !== "1" || process.env["PYGMALION_ENV_FILE"] !== "/dev/null") {
  throw new Error("Run with PYGMALION_TEST=1 PYGMALION_ENV_FILE=/dev/null");
}
const tempBase = realpathSync(tmpdir());
const dir = mkdtempSync(join(tempBase, "pyg-recall-"));
process.env["TMPDIR"] = dir;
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
  const { ChatLog } = await import("../src/chatlog/index.ts");
  const { RECALL_TOOL, recencyWeight, runRecall } = await import("../src/recall.ts");
  const log = ChatLog.open(join(dir, "chat.sqlite3"));
  try {
    const chen = log.upsertParticipant({ handle: "chen", displayName: "你" });
    const virgo = log.upsertParticipant({ handle: "virgo", displayName: "她", kind: "bot" });
    log.createConversation({ id: "c1" });
    const names = new Map([[chen.id, "你"], [virgo.id, "她"]]);
    const now = new Date("2026-11-24T15:00:00Z");
    const t0 = now.getTime() - 30 * 60_000;
    log.appendMessage({ conversationId: "c1", senderId: chen.id, content: "我最近老是失眠，三点还醒着", createdAt: t0 });
    log.appendMessage({ conversationId: "c1", senderId: virgo.id, content: "那就别硬躺着了", createdAt: t0 + 1000 });

    console.log("\n── 工具定义 ──");
    eq("工具名是 recall", RECALL_TOOL.function.name, "recall");
    const props = (RECALL_TOOL.function.parameters as { properties?: Record<string, unknown> }).properties;
    check("参数里有 query", !!props && "query" in props);
    check("描述明确不许凭印象编", RECALL_TOOL.function.description.includes("不要凭印象编"));

    console.log("\n── 查到的是有时间来源的节选 ──");
    {
      const r = runRecall(log, "c1", "失眠", names, now);
      eq("命中一条原文", r.hits.map((h) => h.text), ["我最近老是失眠，三点还醒着"]);
      eq("档案清晰度兼容字段恒为 1", r.hits[0]?.clarity, 1);
      eq("真实档案不伪造 vague", r.vague, false);
      eq("原始时间仍可核对", r.hits[0]?.at, "2026-11-24 14:30");
      eq("显示参与者名称", r.hits[0]?.who, "你");
      check("工具文本含实际关键词", r.text.includes("失眠"));
      check("区分当时记录与当前事实", r.text.includes("聊天记录节选") && r.text.includes("不等于当前事实"));
      check("明确不能补造缺失细节", r.text.includes("不要补造缺失细节"));
      check("不暴露内部参与者 id", !r.text.includes(chen.id));
    }

    console.log("\n── 找不到与空查询仍不编造 ──");
    {
      const r = runRecall(log, "c1", "区块链", names, now);
      eq("没找到时零命中", r.hits.length, 0);
      eq("没找到不是有过这回事的模糊暗示", r.vague, false);
      check("明确说没找到", r.text.includes("没找到"));
      check("明确禁止编造", r.text.includes("不要编"));
      check("不生成你上次说的幻觉句式", !r.text.includes("你上次说"));
      const empty = runRecall(log, "c1", "   ", names, now);
      eq("空查询不返回结果", empty.hits, []);
      eq("空查询不伪造模糊", empty.vague, false);
      check("提示未提供关键词", empty.text.includes("没给出"));
      eq("首尾空白不影响查询", runRecall(log, "c1", " 失眠 ", names, now).hits.length, 1);
    }

    console.log("\n── 会话隔离 ──");
    {
      log.createConversation({ id: "c2" });
      log.appendMessage({ conversationId: "c2", senderId: chen.id, content: "另一个会话里的失眠记录", createdAt: t0 });
      const r = runRecall(log, "c1", "失眠", names, now);
      eq("不会串到别的会话", r.hits.length, 1);
      check("工具文本也不泄漏另一会话", !r.text.includes("另一个会话"));
      eq("不存在的会话不能全库回退", runRecall(log, "missing", "失眠", names, now).hits, []);
    }

    console.log("\n── 兼容 recencyWeight 不再决定档案可见性 ──");
    {
      eq("兼容函数两小时内权重 1", recencyWeight(1.5 * 3_600_000), 1);
      check("兼容函数五天半衰期仍为真半衰期", Math.abs(recencyWeight(2 * 3_600_000 + 5 * 86_400_000) - 0.5) < 1e-12);
      check("兼容函数旧记录权重仍很低", recencyWeight(90 * 86_400_000) < 0.05);
      log.createConversation({ id: "archive" });
      const entries = [
        { at: "1900-01-01T00:00:00Z", text: "远古档案里的失眠原文" },
        { at: "2020-03-04T08:00:00Z", text: "多年前说过的失眠原文" },
        { at: "2026-08-26T15:00:00Z", text: "三个月前说过的失眠原文" },
        { at: "2026-11-24T14:00:00Z", text: "最近说过的失眠原文" },
      ];
      // 故意逆序写入：输出按事件时间，不按写入顺序。
      for (const entry of [...entries].reverse()) {
        log.appendMessage({ conversationId: "archive", senderId: chen.id, content: entry.text, createdAt: Date.parse(entry.at) });
      }
      const r = runRecall(log, "archive", "失眠", names, now);
      eq("旧档案不因年龄过滤且按时间顺序返回", r.hits.map((h) => h.text), entries.map((e) => e.text));
      eq("所有年代的 clarity 都为 1", r.hits.map((h) => h.clarity), [1, 1, 1, 1]);
      eq("旧档案 vague=false", r.vague, false);
      check("旧原文确实提供给模型", r.text.includes("远古档案里的失眠原文") && r.text.includes("三个月前说过的失眠原文"));
      check("不假装忘了实际查到的原文", !r.text.includes("想不起来了") && !r.text.includes("模糊的印象"));
      eq("改变 now 不改变档案命中", runRecall(log, "archive", "失眠", names, new Date("2200-01-01T00:00:00Z")), r);
    }

    console.log("\n── 条数与节选安全界限仍保留 ──");
    {
      log.createConversation({ id: "bounded" });
      for (let i = 0; i < 205; i++) {
        log.appendMessage({ conversationId: "bounded", senderId: chen.id,
          content: `失眠细节第 ${i} 条`, createdAt: t0 + i });
      }
      const r = runRecall(log, "bounded", "失眠", names, now);
      eq("200 条安全上限而非旧的六条窗口", r.hits.length, 200);
      eq("保留搜索命中的最近 200 条", r.hits[0]?.text, "失眠细节第 5 条");
      eq("有界结果仍按时间升序", r.hits.at(-1)?.text, "失眠细节第 204 条");
      check("大量近期档案仍不假装模糊", r.hits.every((h) => h.clarity === 1) && !r.vague);
      log.createConversation({ id: "excerpt" });
      const content = "失眠" + "原文".repeat(100);
      log.appendMessage({ conversationId: "excerpt", senderId: chen.id, content, createdAt: Date.parse("2000-01-01T00:00:00Z") });
      const excerpt = runRecall(log, "excerpt", "失眠", new Map(), now);
      eq("长原文仅返回前 120 字与节选标记", excerpt.hits[0]?.text, content.slice(0, 120) + "…（节选）");
      eq("未知发言者不用内部 ID 代替名字", excerpt.hits[0]?.who, "某人");
      check("未知发言者内部 ID 不泄漏", !excerpt.text.includes(chen.id));
      eq("节选是长度限制不是记忆模糊", { clarity: excerpt.hits[0]?.clarity, vague: excerpt.vague }, { clarity: 1, vague: false });
    }

    console.log("\n── 排队模式 beforeAt 严格隔离 ──");
    {
      log.createConversation({ id: "queue" });
      const cutoff = now.getTime();
      for (const [offset, content] of [
        [-1, "上一条说过的失眠药"],
        [0, "正在回应的失眠消息"],
        [5000, "刚补的失眠消息还没轮到回"],
      ] as const) {
        log.appendMessage({ conversationId: "queue", senderId: chen.id, content, createdAt: cutoff + offset });
      }
      const r = runRecall(log, "queue", "失眠", names, now, cutoff);
      eq("只返回严格早于截止时间的档案", r.hits.map((h) => h.text), ["上一条说过的失眠药"]);
      check("文本不含当前或未来排队消息", !r.text.includes("正在回应") && !r.text.includes("还没轮到回"));
      const none = runRecall(log, "queue", "失眠", names, now, cutoff - 1);
      eq("截止后无可见档案返回空", none.hits, []);
      eq("全部在截止外也不暗示模糊记得", none.vague, false);
      check("截止外记录不作为存在证据", none.text.includes("没找到"));
    }

    console.log("\n── 反复翻档案只读 ──");
    {
      const before = log.exportJsonl();
      for (let i = 0; i < 3; i++) runRecall(log, "archive", "失眠", names, now);
      eq("翻档案不改写原始消息或元数据", log.exportJsonl(), before);
    }
  } finally { log.close(); }
} finally { cleanup(); }
console.log(`\n════════════════════════════\n  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
