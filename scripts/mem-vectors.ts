/**
 * 查看记忆的原始数据。
 *
 * 用法（pnpm vectors <子命令>）：
 *   list             每条记忆的概览（含前 4 个向量分量）
 *   images           图像记忆全景：caption / 概念行 / meta / 联觉链接 / 图向量维度
 *   links            联觉链接表（fact ↔ image 全量）
 *   dump <id>        某一条的完整向量（JSON 数组，含 meta）
 *
 * 向量存的是 float32 小端 BLOB（memories.sqlite3 的 embedding 列），
 * 维度 = 字节数 / 4（bge-m3 = 1024，Qwen3-VL-Embedding 默认维度以实测为准，
 * 本地兜底 local-bigram-v1 = 384）。图像主行存图向量，概念行存文字向量。
 */

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const persona = resolveDefaultPersonaId() ?? "virgo";
const dbPath = join(personaMemoryDir(persona), "memories.sqlite3");
const db = new DatabaseSync(dbPath, { readOnly: true });

interface Row {
  id: string;
  kind: string;
  text: string;
  embedding: Uint8Array | null;
  embedding_model: string | null;
  strength: number;
  importance: number;
  confidence: number;
  meta: string | null;
  group_id: string | null;
  created_at: number;
  archived_at: number | null;
}

interface Link {
  a_id: string;
  b_id: string;
  strength: number;
  access_count: number;
  last_accessed_at: number | null;
}

function blobToVec(blob: Uint8Array): number[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: number[] = [];
  for (let i = 0; i < blob.byteLength / 4; i++) {
    out.push(view.getFloat32(i * 4, true));
  }
  return out;
}

function iso(epoch: number): string {
  return new Date(epoch * 1000).toISOString();
}

const rows = db
  .prepare(
    "SELECT id, kind, text, embedding, embedding_model, strength, importance, " +
      "confidence, meta, group_id, created_at, archived_at FROM memories ORDER BY created_at",
  )
  .all() as unknown as Row[];

const links = db
  .prepare("SELECT a_id, b_id, strength, access_count, last_accessed_at FROM memory_links")
  .all() as unknown as Link[];

const byId = new Map(rows.map((r) => [r.id, r]));

const cmd = process.argv[2] ?? "list";
const target = process.argv[3];

function describeLinkSide(id: string): string {
  const row = byId.get(id);
  if (!row) return `${id}（已删除）`;
  const tag = row.kind === "image" ? "图" : "事实";
  return `${tag} · ${row.text.slice(0, 60)}${row.archived_at ? "（已归档）" : ""}`;
}

// ---------------------------------------------------------------- dump

if (cmd === "dump" && target) {
  const row = rows.find((r) => r.id === target);
  if (!row) {
    console.error(`找不到 id=${target}`);
    process.exit(1);
  }
  const vec = row.embedding ? blobToVec(row.embedding) : null;
  console.log(
    JSON.stringify(
      {
        id: row.id,
        kind: row.kind,
        text: row.text,
        model: row.embedding_model,
        dim: vec?.length ?? 0,
        vector: vec?.map((v) => Number(v.toFixed(6))),
        meta: row.meta ? JSON.parse(row.meta) : null,
        groupId: row.group_id,
        createdAt: iso(row.created_at),
        archivedAt: row.archived_at ? iso(row.archived_at) : null,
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
    const vec = img.embedding ? blobToVec(img.embedding) : null;
    const meta = img.meta ? (JSON.parse(img.meta) as Record<string, unknown>) : null;
    console.log(
      `${img.id}${img.archived_at ? " [已归档]" : ""}` +
        `\n  caption: ${img.text}` +
        `\n  图向量: ${vec ? `有 · ${vec.length} 维 · ${img.embedding_model}` : "无（编码失败或本地兜底）"}` +
        `\n  重要 ${img.importance.toFixed(2)}  置信 ${img.confidence.toFixed(2)}` +
        `  创建 ${iso(img.created_at)}` +
        (img.archived_at ? `  归档 ${iso(img.archived_at)}` : ""),
    );
    if (meta) {
      console.log(
        `  meta: mood=${String(meta["mood"] ?? "—")} composition=${String(meta["composition"] ?? "—")}` +
          ` palette=[${(Array.isArray(meta["palette"]) ? meta["palette"] : []).join(", ")}]` +
          ` mime=${String(meta["mime"] ?? "—")} bytes=${String(meta["bytes"] ?? "—")}`,
      );
    }
    const concepts = rows.filter((r) => r.group_id === img.id);
    if (concepts.length > 0) {
      console.log("  概念行：");
      for (const c of concepts) {
        console.log(`    - ${c.text}${c.archived_at ? "（已归档=忘了）" : ""}`);
      }
    } else {
      console.log("  概念行：无");
    }
    const myLinks = links.filter((l) => l.a_id === img.id || l.b_id === img.id);
    if (myLinks.length > 0) {
      console.log(`  联觉链接 ${myLinks.length} 条：`);
      for (const l of myLinks) {
        const other = l.a_id === img.id ? l.b_id : l.a_id;
        console.log(
          `    · ${describeLinkSide(other)}  强度 ${l.strength.toFixed(3)}` +
            `  被想起 ${l.access_count} 次`,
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
      `事实 ${l.a_id}  ⇄  图 ${l.b_id}  强度 ${l.strength.toFixed(3)}  被想起 ${l.access_count} 次\n` +
        `  事实侧: ${describeLinkSide(l.a_id)}\n` +
        `  图侧:   ${describeLinkSide(l.b_id)}\n`,
    );
  }
  process.exit(0);
}

// ---------------------------------------------------------------- list（默认）

console.log(`数据库：${dbPath}`);
console.log(`共 ${rows.length} 条记忆\n`);
for (const row of rows) {
  const vec = row.embedding ? blobToVec(row.embedding) : null;
  const head = vec ? vec.slice(0, 4).map((v) => v.toFixed(4)).join(", ") : "（无向量）";
  console.log(
    `${row.id}  [${row.kind}${row.archived_at ? "·已归档" : ""}]` +
      `\n  文本: ${row.text}` +
      `\n  模型: ${row.embedding_model ?? "无"}  维度: ${vec?.length ?? 0}` +
      `  强度 ${row.strength.toFixed(2)}  重要 ${row.importance.toFixed(2)}  置信 ${row.confidence.toFixed(2)}` +
      `\n  向量前 4 个分量: [${head}]\n`,
  );
}
