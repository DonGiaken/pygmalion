/**
 * 查看记忆的原始数据。
 *
 * 用法（pnpm vectors <子命令>）：
 *   list             每条记忆的概览（含前 4 个向量分量）
 *   images           图像记忆全景：caption / 概念行 / meta / 联觉链接 / 图向量维度
 *   links            联觉链接表（fact ↔ image 全量）
 *   dump <id>        某一条的完整向量（JSON 数组，含 meta）
 *
 * 只读 SurrealDB 仓库快照，embedding 是 number[]，不自动补算或迁移。
 * 维度 = 数组长度（bge-m3 = 1024，Qwen3-VL-Embedding 默认维度以实测为准，
 * 测试 embedder local-bigram-v1 = 384）。图像主行存图向量，概念行存文字向量。
 */

import { personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";
import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";

const persona = process.argv.find((a) => a.startsWith("--persona="))?.slice("--persona=".length)
  ?? resolveDefaultPersonaId() ?? "virgo";
if (!/^[A-Za-z0-9_-]+$/.test(persona)) throw new Error("--persona 必须是合法的人格 id");
const repository = createMemoryRepository(personaMemoryDir(persona));
const snapshot = await repository.load().catch((error: unknown) => {
  console.error(`[向量读取失败] ${error instanceof Error ? error.message : String(error)}\n本工具只读 SurrealDB，不会回退到历史 SQLite。`);
  process.exit(1);
});
const dbPath = `SurrealDB owner=${repository.storeId} revision=${snapshot.revision}`;

interface Row {
  id: string;
  kind: string;
  text: string;
  embedding: number[] | null;
  embeddingModel: string | null;
  strength: number;
  importance: number;
  confidence: number;
  meta: string | null;
  groupId: string | null;
  createdAt: number;
  archivedAt: number | null;
}

interface Link {
  aId: string;
  bId: string;
  strength: number;
  accessCount: number;
  lastAccessedAt: number | null;
}

function iso(epoch: number): string {
  return new Date(epoch * 1000).toISOString();
}

const rows = snapshot.records.filter((r) => r.table === "memory_trace")
  .map((r) => ({ ...r.data, id: r.id }) as unknown as Row)
  .sort((a, b) => a.createdAt - b.createdAt);
const links = snapshot.records.filter((r) => r.table === "memory_link")
  .map((r) => r.data as unknown as Link);

const byId = new Map(rows.map((r) => [r.id, r]));

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const cmd = args[0] ?? "list";
const target = args[1];
if (!["list", "images", "links", "dump"].includes(cmd) || (cmd === "dump" && !target)) {
  console.error("用法: mem-vectors.ts [list|images|links|dump <id>] [--persona=ID]");
  process.exit(1);
}

function describeLinkSide(id: string): string {
  const row = byId.get(id);
  if (!row) return `${id}（已删除）`;
  const tag = row.kind === "image" ? "图" : "事实";
  return `${tag} · ${row.text.slice(0, 60)}${row.archivedAt ? "（已归档）" : ""}`;
}

// ---------------------------------------------------------------- dump

if (cmd === "dump" && target) {
  const row = rows.find((r) => r.id === target);
  if (!row) {
    console.error(`找不到 id=${target}`);
    process.exit(1);
  }
  const vec = row.embedding;
  console.log(
    JSON.stringify(
      {
        id: row.id,
        kind: row.kind,
        text: row.text,
        model: row.embeddingModel,
        dim: vec?.length ?? 0,
        vector: vec?.map((v) => Number(v.toFixed(6))),
        meta: row.meta ? JSON.parse(row.meta) : null,
        groupId: row.groupId,
        createdAt: iso(row.createdAt),
        archivedAt: row.archivedAt ? iso(row.archivedAt) : null,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

// ---------------------------------------------------------------- images

if (cmd === "images") {
  const imageRows = rows.filter((r) => r.kind === "image");
  console.log(`数据库：${dbPath}`);
  console.log(`图像记忆共 ${imageRows.length} 条\n`);
  for (const img of imageRows) {
    const vec = img.embedding;
    const meta = img.meta ? (JSON.parse(img.meta) as Record<string, unknown>) : null;
    console.log(
      `${img.id}${img.archivedAt ? " [已归档]" : ""}` +
        `\n  caption: ${img.text}` +
        `\n  图向量: ${vec ? `有 · ${vec.length} 维 · ${img.embeddingModel}` : "无（图向量缺失，不参与语义检索）"}` +
        `\n  重要 ${img.importance.toFixed(2)}  置信 ${img.confidence.toFixed(2)}` +
        `  创建 ${iso(img.createdAt)}` +
        (img.archivedAt ? `  归档 ${iso(img.archivedAt)}` : ""),
    );
    if (meta) {
      console.log(
        `  meta: mood=${String(meta["mood"] ?? "—")} composition=${String(meta["composition"] ?? "—")}` +
          ` palette=[${(Array.isArray(meta["palette"]) ? meta["palette"] : []).join(", ")}]` +
          ` mime=${String(meta["mime"] ?? "—")} bytes=${String(meta["bytes"] ?? "—")}`,
      );
    }
    const concepts = rows.filter((r) => r.groupId === img.id);
    if (concepts.length > 0) {
      console.log("  概念行：");
      for (const c of concepts) {
        console.log(`    - ${c.text}${c.archivedAt ? "（已归档=忘了）" : ""}`);
      }
    } else {
      console.log("  概念行：无");
    }
    const myLinks = links.filter((l) => l.aId === img.id || l.bId === img.id);
    if (myLinks.length > 0) {
      console.log(`  联觉链接 ${myLinks.length} 条：`);
      for (const l of myLinks) {
        const other = l.aId === img.id ? l.bId : l.aId;
        console.log(
          `    · ${describeLinkSide(other)}  强度 ${l.strength.toFixed(3)}` +
            `  被想起 ${l.accessCount} 次`,
        );
      }
    }
    console.log("");
  }
  process.exit(0);
}

// ---------------------------------------------------------------- links

if (cmd === "links") {
  console.log(`数据库：${dbPath}`);
  console.log(`联觉链接共 ${links.length} 条\n`);
  for (const l of links) {
    console.log(
      `事实 ${l.aId}  ⇄  图 ${l.bId}  强度 ${l.strength.toFixed(3)}  被想起 ${l.accessCount} 次\n` +
        `  事实侧: ${describeLinkSide(l.aId)}\n` +
        `  图侧:   ${describeLinkSide(l.bId)}\n`,
    );
  }
  process.exit(0);
}

// ---------------------------------------------------------------- list（默认）

console.log(`数据库：${dbPath}`);
console.log(`共 ${rows.length} 条记忆\n`);
for (const row of rows) {
  const vec = row.embedding;
  const head = vec ? vec.slice(0, 4).map((v) => v.toFixed(4)).join(", ") : "（无向量）";
  console.log(
    `${row.id}  [${row.kind}${row.archivedAt ? "·已归档" : ""}]` +
      `\n  文本: ${row.text}` +
      `\n  模型: ${row.embeddingModel ?? "无"}  维度: ${vec?.length ?? 0}` +
      `  强度 ${row.strength.toFixed(2)}  重要 ${row.importance.toFixed(2)}  置信 ${row.confidence.toFixed(2)}` +
      `\n  向量前 4 个分量: [${head}]\n`,
  );
}
