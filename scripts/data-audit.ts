/**
 * 数据审计（只读）：聊天记录 + 记忆库的现状与问题清单。
 *
 * ★ 记忆只读取 SurrealDB 快照；聊天仍只读 SQLite；不自动迁移/补算。
 *
 * 用法：
 *   本地：  node --experimental-strip-types scripts/data-audit.ts
 *   服务器：docker compose exec pygmalion node --experimental-strip-types scripts/data-audit.ts
 *   可选：  --json     只输出 JSON（给脚本用）
 *           --persona=virgo
 *
 * 检查项：
 *   聊天记录：总条数、时间范围、参与者分布、消息类型、测试噪音消息
 *   记忆库：  事实总数、疑似无主语的事实、embedding 覆盖率、
 *            强度/重要性分布、归档数、她自己的记忆（「我……」）占比
 */

import { existsSync } from "node:fs";
import { createMemoryRepository } from "../src/memory/surreal.ts";
import { DatabaseSync } from "node:sqlite";

import { chatlogPath, dataRoot, personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const JSON_ONLY = process.argv.includes("--json");
const personaArg = process.argv.find((a) => a.startsWith("--persona="));
const PERSONA: string = personaArg
  ? personaArg.slice("--persona=".length)
  : (resolveDefaultPersonaId() ?? "virgo");
if (!/^[A-Za-z0-9_-]+$/.test(PERSONA)) throw new Error("--persona 必须是合法的人格 id");

/** 测试噪音消息的特征（重建时会跳过这些） */
const NOISE = /排队测试|连发测试|立即显示测试|隧道测试|本地测试|冒烟|mock|测试-/;

/** 疑似无主语：不以代词开头，也没有"名字+动词"的常见主语形态 */
function looksSubjectless(text: string): boolean {
  const t = text.trim();
  if (/^(他|她|我|我们|他们)/.test(t)) return false;
  if (/^[\u4e00-\u9fa5]{2,4}(说|的|是|喜欢|最近|在|把|答应|不)/.test(t)) return false;
  return true;
}

const log = (s: string) => { if (!JSON_ONLY) console.log(s); };

// ---------------------------------------------------------------- 聊天记录

const chatDbPath = chatlogPath();
const chat: Record<string, unknown> = {};
let noiseMessages: Array<{ seq: number; at: string; who: string; text: string }> = [];

if (!existsSync(chatDbPath)) {
  chat["error"] = "没有聊天记录库";
} else {
  const db = new DatabaseSync(chatDbPath, { readOnly: true });
  const names = new Map(
    (
      db.prepare("SELECT id, COALESCE(display_name, handle) n FROM participants").all() as Array<{
        id: string;
        n: string;
      }>
    ).map((r) => [r.id, r.n]),
  );
  const rows = db
    .prepare(
      "SELECT rowid seq, sender_id, type, content, created_at, deleted_at FROM messages ORDER BY rowid",
    )
    .all() as Array<{
    seq: number;
    sender_id: string;
    type: string;
    content: string;
    created_at: number;
    deleted_at: number | null;
  }>;

  chat["total"] = rows.length;
  chat["deleted"] = rows.filter((r) => r.deleted_at).length;
  if (rows.length > 0) {
    chat["firstAt"] = new Date(Math.min(...rows.map((r) => r.created_at))).toISOString();
    chat["lastAt"] = new Date(Math.max(...rows.map((r) => r.created_at))).toISOString();
  }
  const bySender: Record<string, number> = {};
  const byType: Record<string, number> = {};
  for (const r of rows) {
    bySender[names.get(r.sender_id) ?? r.sender_id.slice(0, 8)] =
      (bySender[names.get(r.sender_id) ?? r.sender_id.slice(0, 8)] ?? 0) + 1;
    byType[r.type] = (byType[r.type] ?? 0) + 1;
    if (NOISE.test(r.content)) {
      noiseMessages.push({
        seq: r.seq,
        at: new Date(r.created_at).toISOString().slice(0, 19).replace("T", " "),
        who: names.get(r.sender_id) ?? "?",
        text: r.content.slice(0, 40),
      });
    }
  }
  chat["bySender"] = bySender;
  chat["byType"] = byType;
  chat["noise"] = noiseMessages.length;
  db.close();
}

// ---------------------------------------------------------------- 记忆库

const mem: Record<string, unknown> = { backend: "surrealdb" };
const subjectless: Array<{ text: string; importance: number }> = [];

try {
  const repository = createMemoryRepository(personaMemoryDir(PERSONA));
  const snapshot = await repository.load();
  mem["owner"] = repository.storeId;
  mem["revision"] = snapshot.revision;
  const byTable: Record<string, number> = {};
  for (const r of snapshot.records) byTable[r.table] = (byTable[r.table] ?? 0) + 1;
  mem["recordsByTable"] = byTable;
  const facts = snapshot.records.filter((r) => r.table === "memory_trace")
    .map((r) => r.data as unknown as {
      kind: string;
      text: string;
      importance: number;
      strength: number | null;
      embedding: number[] | null;
      archivedAt: number | null;
      supersededBy: string | null;
    })
    .filter((r) => r.kind === "fact" && r.supersededBy == null);

  const live = facts.filter((f) => f.archivedAt == null);
  mem["factsTotal"] = facts.length;
  mem["factsLive"] = live.length;
  mem["archived"] = facts.length - live.length;
  mem["embedded"] = facts.filter((f) => f.embedding).length;
  mem["herOwn"] = live.filter((f) => /^我/.test(f.text.trim())).length;
  mem["his"] = live.filter((f) => /^他/.test(f.text.trim())).length;

  const imps = live.map((f) => f.importance);
  const strs = live.map((f) => f.strength ?? 1);
  mem["importance"] = {
    min: imps.length ? Math.min(...imps) : null,
    max: imps.length ? Math.max(...imps) : null,
    avg: imps.reduce((a, b) => a + b, 0) / (imps.length || 1),
  };
  mem["strength"] = {
    min: strs.length ? Math.min(...strs) : null,
    max: strs.length ? Math.max(...strs) : null,
    avg: strs.reduce((a, b) => a + b, 0) / (strs.length || 1),
  };

  for (const f of live) {
    if (looksSubjectless(f.text)) {
      subjectless.push({ text: f.text.slice(0, 50), importance: f.importance });
    }
  }
  mem["subjectless"] = subjectless.length;
} catch (error: unknown) {
  mem["error"] = `${error instanceof Error ? error.message : String(error)}；请配置 SurrealDB，本工具不会回退到历史 SQLite。`;
  process.exitCode = 1;
}

// ---------------------------------------------------------------- 输出

if (JSON_ONLY) {
  console.log(JSON.stringify({ persona: PERSONA, dataRoot: dataRoot(), chat, memory: mem, noiseMessages, subjectless }, null, 2));
} else {
  console.log(`\n数据审计：${PERSONA}（数据根 ${dataRoot()}）\n`);
  console.log("── 聊天记录 ──");
  console.log(`  总条数 ${chat["total"] ?? "-"} · 软删除 ${chat["deleted"] ?? "-"}`);
  if (chat["firstAt"]) console.log(`  时间范围 ${chat["firstAt"]} → ${chat["lastAt"]}`);
  console.log(`  按人：${JSON.stringify(chat["bySender"] ?? {})}`);
  console.log(`  按类型：${JSON.stringify(chat["byType"] ?? {})}`);
  console.log(`  测试噪音消息：${chat["noise"] ?? 0} 条`);
  for (const m of noiseMessages.slice(0, 10)) {
    console.log(`    #${m.seq} ${m.at} ${m.who}：${m.text}`);
  }

  console.log("\n── 记忆库（SurrealDB）──");
  if (mem["error"]) console.error(`  ✗ ${mem["error"]}`);
  console.log(`  owner=${mem["owner"] ?? "-"} revision=${mem["revision"] ?? "-"}`);
  console.log(`  全部记录：${JSON.stringify(mem["recordsByTable"] ?? {})}`);
  console.log(`  事实总数 ${mem["factsTotal"] ?? "-"} · 在役 ${mem["factsLive"] ?? "-"} · 已归档 ${mem["archived"] ?? "-"}`);
  console.log(`  有向量 ${mem["embedded"] ?? "-"} / ${mem["factsTotal"] ?? "-"}`);
  console.log(`  他的事（「他……」）${mem["his"] ?? "-"} · 她自己的事（「我……」）${mem["herOwn"] ?? "-"}`);
  console.log(`  重要性 min/avg/max：${JSON.stringify(mem["importance"] ?? {})}`);
  console.log(`  强度   min/avg/max：${JSON.stringify(mem["strength"] ?? {})}`);
  console.log(`  疑似无主语的事实：${mem["subjectless"] ?? 0} 条`);
  for (const f of subjectless.slice(0, 10)) {
    console.log(`    · ${f.text}（importance ${f.importance}）`);
  }
  console.log("");
}
