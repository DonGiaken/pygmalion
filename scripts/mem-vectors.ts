/**
 * 查看记忆的原始向量。
 *
 * 用法：
 *   node --experimental-strip-types scripts/mem-vectors.ts list        # 每条记忆的概览（前 4 个分量）
 *   node --experimental-strip-types scripts/mem-vectors.ts dump <id>   # 某一条的完整向量（JSON 数组）
 *
 * 向量存的是 float32 小端 BLOB（memories.sqlite3 的 embedding 列），
 * 维度 = 字节数 / 4（bge-m3 = 1024，本地兜底 local-bigram-v1 = 384）。
 */

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { personaMemoryDir } from "../src/paths.ts";

const persona = process.env["PYGMALION_PERSONA"] ?? "virgo";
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
  archived_at: number | null;
}

function blobToVec(blob: Uint8Array): number[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: number[] = [];
  for (let i = 0; i < blob.byteLength / 4; i++) {
    out.push(view.getFloat32(i * 4, true));
  }
  return out;
}

const rows = db
  .prepare(
    "SELECT id, kind, text, embedding, embedding_model, strength, importance, confidence, archived_at FROM memories ORDER BY created_at",
  )
  .all() as unknown as Row[];

const cmd = process.argv[2] ?? "list";
const target = process.argv[3];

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
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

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
