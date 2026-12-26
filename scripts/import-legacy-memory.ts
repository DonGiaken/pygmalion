/**
 * 一次性把旧 SQLite 记忆库迁移进 SurrealDB。
 *
 * 旧 memories.sqlite3 不再被运行时读取；这里只做显式迁移，不改变当前 SurrealDB 的权威地位。
 * 默认 dry-run，必须显式 --apply 才写入。旧库里的 id 原样保留，重复执行会跳过已存在的记录。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/import-legacy-memory.ts --persona=virgo
 *   node --env-file=.env --experimental-strip-types scripts/import-legacy-memory.ts --persona=virgo --apply
 *
 * 旧库未删除前可以先运行 dry-run 核对数量；apply 后再由人确认删除 memories.sqlite3。
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";
import { memoryIdentity, validateMemoryChange, validateMemoryRecords, type MemoryChange, type MemoryRecord, type MemoryTable } from "../modules/agent/memory/repository.ts";
import { personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";

const personaArg = process.argv.find((a) => a.startsWith("--persona="));
const persona = personaArg ? personaArg.slice("--persona=".length) : (resolveDefaultPersonaId() ?? "virgo");
const apply = process.argv.includes("--apply");
const batchSize = 80;

type SqlRow = Record<string, unknown>;

function readTable(db: DatabaseSync, table: string): SqlRow[] {
  const has = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!has) return [];
  return db.prepare(`SELECT * FROM ${table}`).all() as SqlRow[];
}

function json(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return value ?? null;
  return JSON.parse(value) as unknown;
}

function embedding(value: unknown): number[] | null {
  if (value == null) return null;
  if (!(value instanceof Uint8Array)) throw new Error("Legacy embedding is not a BLOB");
  if (value.byteLength % 4 !== 0) throw new Error("Legacy embedding length is not float32-aligned");
  return Array.from(new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4));
}

function traceData(row: SqlRow): Record<string, unknown> {
  const data: Record<string, unknown> = {
    id: String(row["id"]),
    kind: String(row["kind"]),
    text: String(row["text"]),
    embedding: embedding(row["embedding"]),
    embeddingModel: row["embedding_model"] ?? null,
    strength: Number(row["strength"]),
    importance: Number(row["importance"]),
    confidence: Number(row["confidence"]),
    valence: row["valence"] ?? null,
    intensity: row["intensity"] ?? null,
    keywords: Array.isArray(json(row["keywords"])) ? json(row["keywords"]) : [],
    source: String(row["source"]),
    revision: Number(row["revision"]),
    supersededBy: row["superseded_by"] ?? null,
    archivedAt: row["archived_at"] ?? null,
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
    lastAccessedAt: row["last_accessed_at"] ?? null,
    accessCount: Number(row["access_count"]),
    strengthAt: row["strength_at"] ?? null,
    stability: Number(row["stability"]),
    meta: row["meta"] ?? null,
    groupId: row["group_id"] ?? null,
  };
  // 旧 schema 没有现实有效期；保留缺省比伪造起止时间好。
  if ("valid_from" in row) data["validFrom"] = row["valid_from"] ?? null;
  if ("valid_to" in row) data["validTo"] = row["valid_to"] ?? null;
  return data;
}

function graphData(row: SqlRow): Record<string, unknown> {
  const body = json(row["body"]);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Legacy graph body is not an object");
  return body as Record<string, unknown>;
}

function buildChanges(db: DatabaseSync): { changes: MemoryChange[]; sourceCounts: Record<string, number> } {
  const sourceCounts: Record<string, number> = {};
  const changes: MemoryChange[] = [];

  const add = (table: MemoryTable, id: unknown, data: Record<string, unknown>) => {
    const change: MemoryChange = { table, id: String(id), data };
    validateMemoryChange(change);
    changes.push(change);
  };

  const memories = readTable(db, "memories");
  sourceCounts["memory_trace"] = memories.length;
  for (const row of memories) add("memory_trace", row["id"], traceData(row));

  const evidence = readTable(db, "memory_evidence");
  sourceCounts["memory_evidence"] = evidence.length;
  for (const row of evidence) add("memory_evidence", row["id"], graphData(row));

  const episodes = readTable(db, "memory_episodes");
  sourceCounts["memory_episode"] = episodes.length;
  for (const row of episodes) add("memory_episode", row["id"], graphData(row));

  const bindings = readTable(db, "memory_bindings");
  sourceCounts["memory_binding"] = bindings.length;
  for (const row of bindings) add("memory_binding", row["memory_id"], graphData(row));

  const relations = readTable(db, "memory_relations");
  sourceCounts["memory_relation"] = relations.length;
  for (const row of relations) add("memory_relation", row["id"], graphData(row));

  const activations = readTable(db, "memory_activations");
  sourceCounts["memory_activation"] = activations.length;
  for (const row of activations) {
    const turnId = String(row["turn_id"]);
    const memoryId = String(row["memory_id"]);
    add("memory_activation", memoryIdentity([turnId, memoryId]), {
      turnId, memoryId, mode: String(row["mode"]), at: Number(row["at"]),
    });
  }

  const links = readTable(db, "memory_links");
  sourceCounts["memory_link"] = links.length;
  for (const row of links) {
    const aId = String(row["a_id"]);
    const bId = String(row["b_id"]);
    add("memory_link", memoryIdentity([aId, bId]), {
      aId,
      bId,
      strength: Number(row["strength"]),
      kind: String(row["kind"]),
      createdAt: Number(row["created_at"]),
      lastAccessedAt: row["last_accessed_at"] ?? null,
      accessCount: Number(row["access_count"]),
    });
  }

  return { changes, sourceCounts };
}

async function main(): Promise<void> {
  const memoryDir = personaMemoryDir(persona);
  const sqlitePath = `${memoryDir}/memories.sqlite3`;
  if (!existsSync(sqlitePath)) {
    console.log(`没有旧记忆库：${sqlitePath}（无需迁移）`);
    return;
  }
  const legacy = new DatabaseSync(sqlitePath, { readOnly: true });
  const { changes, sourceCounts } = buildChanges(legacy);
  legacy.close();

  const repository = createMemoryRepository(memoryDir);
  const snapshot = await repository.load();
  const existing = new Set(snapshot.records.map((record) => `${record.table}:${record.id}`));
  const pending = changes.filter((change) => !existing.has(`${change.table}:${change.id}`));
  const newRecords: MemoryRecord[] = pending.map((change) => ({
    table: change.table,
    id: change.id,
    data: change.data as Record<string, unknown>,
  }));
  validateMemoryRecords([...snapshot.records, ...newRecords]);

  console.log(JSON.stringify({
    persona,
    storeId: repository.storeId,
    sqlite: sqlitePath,
    sourceCounts,
    existing: snapshot.records.length,
    pending: pending.length,
    apply,
  }, null, 2));
  if (!apply) return;
  if (pending.length === 0) {
    console.log("没有需要迁移的新记录。");
    return;
  }

  let revision = snapshot.revision;
  for (let index = 0; index < pending.length; index += batchSize) {
    const batch = pending.slice(index, index + batchSize);
    revision = await repository.commit({
      expectedRevision: revision,
      operationId: randomUUID(),
      changes: batch,
    });
    console.log(`committed ${Math.min(index + batch.length, pending.length)}/${pending.length} revision=${revision}`);
  }

  const after = await repository.load();
  validateMemoryRecords(after.records);
  console.log(`迁移完成：${after.records.length} 条，revision=${after.revision}`);
}

await main();
