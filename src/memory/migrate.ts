/**
 * Explicit, offline legacy-memory reader. SQLite is ONLY a migration source.
 * Stop the old application before cutover. Use the original SQLite file with its
 * WAL/shm companions intact, or a SQLite backup made consistently by its owner;
 * copying only the main file while WAL writers run is NOT a consistent backup.
 * readOnly:true + one BEGIN/ROLLBACK snapshot; never schema repair/checkpoint.
 * No files besides the explicitly selected SQLite source are opened by this code
 * (SQLite itself may read its required WAL/shared-memory companions).
 */
import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";
import { assertNotRealData } from "../paths.ts";
import {
  MEMORY_TABLES, canonicalMemoryJson, isId, isObject, memoryHash, memoryIdentity,
  validateMemoryRecords, type MemoryRecord, type MemoryRepository, type MemoryTable,
} from "./repository.ts";

export class MemoryMigrationError extends Error {
  constructor(message: string) { super(message); this.name = "MemoryMigrationError"; }
}
function bad(message = "Legacy memory source contains invalid data; no records were imported."): never { throw new MemoryMigrationError(message); }
export interface LegacyMemorySnapshot {
  storeId: string;
  records: MemoryRecord[];
  contentHash: string;
  defaults: Array<{ field: string; value: string; rows: number }>;
  obsoleteOutboxRows: number;
  pendingProjectionGuards: number;
}
export interface MemoryMigrationReport {
  mode: "dry-run" | "applied" | "verified-rerun";
  ownerHash: string;
  contentHash: string;
  counts: Record<string, number>;
  records: Array<{ table: MemoryTable; idHash: string; contentHash: string }>;
  defaults: LegacyMemorySnapshot["defaults"];
  obsoleteOutboxRows: number;
  pendingProjectionGuards: number;
  warnings: string[];
}
export function validatePortableStoreId(storeId: string): void {
  if (!isId(storeId) || isAbsolute(storeId) || storeId.includes("\\") || /[\u0000-\u001f\u007f]/u.test(storeId) ||
      storeId.split("/").some((p) => !p || p === "." || p === "..") || /^[a-z]:/iu.test(storeId)) {
    bad("--store-id must be the exact portable owner path relative to PYGMALION_DATA_DIR, not an absolute path or test ID.");
  }
  if (storeId.startsWith("test:")) bad("Migration requires a production portable owner path, not a test ID.");
}
function sortRecords(records: MemoryRecord[]): MemoryRecord[] {
  return [...records].sort((a, b) => {
    const x = canonicalMemoryJson([a.table, a.id]), y = canonicalMemoryJson([b.table, b.id]);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}
function contentHash(storeId: string, records: MemoryRecord[]): string {
  return memoryHash({ format: "legacy-memory-sqlite-v1", storeId, records: sortRecords(records) });
}
/** Importantly, this function does not read target/env config or construct any transport. */
export function readLegacyMemory(source: string, storeId: string): LegacyMemorySnapshot {
  validatePortableStoreId(storeId);
  if (/\.jsonl$/iu.test(source)) bad("facts.jsonl is not supported by this migration. Convert an explicitly reviewed offline copy with the old application first; this tool never discovers or reads adjacent files.");
  assertNotRealData(source);
  let db: DatabaseSync | undefined;
  let transactionStarted = false;
  try {
    db = new DatabaseSync(source, { readOnly: true });
    db.exec("BEGIN"); transactionStarted = true;
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((r) => String(r.name)));
    if (!tables.has("memories")) bad("Source does not contain a memories table; facts.jsonl-only stores are not supported.");
    const records: MemoryRecord[] = [];
    const defaults = new Map<string, { field: string; value: string; rows: number }>();
    // Every SQL identifier below is a constant from this module, never a source value.
    const columns = (table: string) => new Set(db!.prepare(`PRAGMA table_info("${table}")`).all().map((r) => String(r.name)));
    const required = (table: string, names: string[]) => {
      const fields = columns(table);
      if (names.some((name) => !fields.has(name))) bad(`Legacy ${table} schema is unsupported; required columns are missing.`);
      return fields;
    };
    const defaulted = (field: string, value: unknown, description = canonicalMemoryJson(value)) => {
      const entry = defaults.get(field) ?? { field, value: description, rows: 0 };
      entry.rows++; defaults.set(field, entry); return value;
    };
    const string = (v: unknown, nullable = false): string | null => {
      if (nullable && v === null) return null;
      if (typeof v !== "string") bad(); return v as string;
    };
    const number = (v: unknown, nullable = false): number | null => {
      if (nullable && v === null) return null;
      if (typeof v !== "number" || !Number.isFinite(v)) bad(); return v as number;
    };
    const json = (v: unknown): unknown => {
      if (typeof v !== "string") bad();
      try { const result: unknown = JSON.parse(v as string); canonicalMemoryJson(result); return result; } catch { return bad(); }
    };
    const body = (v: unknown): Record<string, unknown> => { const data = json(v); if (!isObject(data)) bad(); return data as Record<string, unknown>; };
    const core = ["id", "kind", "text", "embedding", "embedding_model", "strength", "importance", "confidence", "valence", "intensity", "keywords", "source", "revision", "superseded_by", "archived_at", "created_at", "updated_at", "last_accessed_at", "access_count"];
    const fields = required("memories", core);
    for (const r of db.prepare("SELECT * FROM memories").all()) {
      const optional = (name: string, fallback: unknown) => fields.has(name) ? r[name] : defaulted(`memories.${name}`, fallback);
      const importance = number(r.importance)!;
      const rawStability = optional("stability", null);
      const stability = rawStability === null
        ? defaulted("memories.stability(null)", importance >= 0.7 ? 90 : importance >= 0.4 ? 30 : 7, "importance >= 0.7: 90 days; >= 0.4: 30 days; otherwise 7 days")
        : number(rawStability);
      let embedding: number[] | null = null;
      if (r.embedding !== null) {
        if (!(r.embedding instanceof Uint8Array) || !r.embedding.byteLength || r.embedding.byteLength % 4 !== 0) bad("Legacy embedding is not a nonempty little-endian float32 vector.");
        const blob = r.embedding as Uint8Array;
        const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
        embedding = Array.from({ length: blob.byteLength / 4 }, (_, i) => view.getFloat32(i * 4, true));
        if (!embedding.every(Number.isFinite)) bad("Legacy embedding contains nonfinite float32 values.");
      }
      const id = string(r.id)!;
      const meta = string(optional("meta", null), true);
      if (meta !== null) json(meta); // Preserve exact JSON text, but reject corrupt JSON.
      records.push({ table: "memory_trace", id, data: {
        id, kind: string(r.kind), text: string(r.text), embedding, embeddingModel: string(r.embedding_model, true),
        strength: number(r.strength), importance, confidence: number(r.confidence), valence: number(r.valence, true),
        intensity: number(r.intensity, true), keywords: json(r.keywords), source: string(r.source), revision: number(r.revision),
        supersededBy: string(r.superseded_by, true), archivedAt: number(r.archived_at, true),
        createdAt: number(r.created_at), updatedAt: number(r.updated_at), lastAccessedAt: number(r.last_accessed_at, true),
        accessCount: number(r.access_count), strengthAt: number(optional("strength_at", null), true), stability,
        meta, groupId: string(optional("group_id", null), true),
      } });
    }
    if (tables.has("memory_links")) {
      const linkFields = required("memory_links", ["a_id", "b_id", "strength", "kind", "created_at"]);
      for (const r of db.prepare("SELECT * FROM memory_links").all()) {
        const aId = string(r.a_id)!, bId = string(r.b_id)!;
        records.push({ table: "memory_link", id: memoryIdentity([aId, bId]), data: {
          aId, bId, strength: number(r.strength), kind: string(r.kind), createdAt: number(r.created_at),
          lastAccessedAt: linkFields.has("last_accessed_at") ? number(r.last_accessed_at, true) : defaulted("memory_links.last_accessed_at", null),
          accessCount: linkFields.has("access_count") ? number(r.access_count) : defaulted("memory_links.access_count", 0),
        } });
      }
    }
    for (const [legacy, table, idColumn] of [
      ["memory_evidence", "memory_evidence", "id"], ["memory_episodes", "memory_episode", "id"],
      ["memory_bindings", "memory_binding", "memory_id"], ["memory_relations", "memory_relation", "id"],
    ] as const) {
      if (!tables.has(legacy)) continue;
      required(legacy, [idColumn, "scope_id", "body", ...(legacy === "memory_bindings" ? ["episode_id"] : legacy === "memory_relations" ? ["from_id", "to_id", "kind", "weight"] : [])]);
      for (const r of db.prepare(`SELECT * FROM ${legacy}`).all()) {
        const id = string(r[idColumn])!, data = body(r.body);
        if (data.scopeId !== r.scope_id || (table === "memory_evidence" && data.id !== id) ||
            (table === "memory_binding" && data.episodeId !== r.episode_id) ||
            (table === "memory_relation" && (data.from !== r.from_id || data.to !== r.to_id || data.kind !== r.kind || data.weight !== r.weight))) bad("Legacy graph columns disagree with their JSON body.");
        records.push({ table, id, data });
      }
    }
    if (tables.has("memory_activations")) {
      required("memory_activations", ["turn_id", "memory_id", "mode", "at"]);
      for (const r of db.prepare("SELECT * FROM memory_activations").all()) {
        const turnId = string(r.turn_id)!, memoryId = string(r.memory_id)!;
        records.push({ table: "memory_activation", id: memoryIdentity([turnId, memoryId]), data: { turnId, memoryId, mode: string(r.mode), at: number(r.at) } });
      }
    }
    const count = (table: string) => tables.has(table) ? Number(db!.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n) : 0;
    const obsoleteOutboxRows = count("memory_projection_outbox"), pendingProjectionGuards = count("memory_projection_guard");
    try { validateMemoryRecords(records); } catch { bad("Legacy domain records, IDs, links or graph endpoints are invalid; nothing was skipped or imported."); }
    const sorted = sortRecords(records);
    return { storeId, records: sorted, contentHash: contentHash(storeId, sorted), defaults: [...defaults.values()].sort((a, b) => a.field.localeCompare(b.field)), obsoleteOutboxRows, pendingProjectionGuards };
  } catch (error) {
    if (error instanceof MemoryMigrationError) throw error;
    // SQLite errors may include source paths or raw data. Keep diagnostics sanitized.
    return bad("Could not read a consistent read-only legacy SQLite snapshot; source must be an intact, supported database.");
  } finally {
    if (db) {
      try { if (transactionStarted) db.exec("ROLLBACK"); }
      catch { bad("Could not release the read-only legacy SQLite snapshot."); }
      finally { try { db.close(); } catch { bad("Could not close the read-only legacy SQLite snapshot."); } }
    }
  }
}
export function migrationReport(source: LegacyMemorySnapshot, mode: MemoryMigrationReport["mode"] = "dry-run"): MemoryMigrationReport {
  return {
    mode, ownerHash: memoryHash(source.storeId), contentHash: source.contentHash,
    counts: Object.fromEntries(MEMORY_TABLES.map((t) => [t, source.records.filter((r) => r.table === t).length])),
    records: source.records.map((r) => ({ table: r.table, idHash: memoryHash(r.id), contentHash: memoryHash(r) })),
    defaults: source.defaults, obsoleteOutboxRows: source.obsoleteOutboxRows, pendingProjectionGuards: source.pendingProjectionGuards,
    warnings: [
      "Stop the source application before cutover; use the intact SQLite/WAL snapshot. No media, embeddings or adjacent JSONL files are generated/read.",
      "Projection outbox rows are obsolete transport state, not domain records; they are intentionally not imported.",
      "The new pyg_memory_v1_* namespace is authoritative and separate from old memory_* projections.",
      ...(source.pendingProjectionGuards ? ["Pending old remote request: fence/finish it and acknowledge --projection-fenced before --apply. The guard is never cleared by this tool."] : []),
    ],
  };
}
/** One CAS commit imports into revision-zero EMPTY owner. Its durable receipt is the import ledger. */
export async function migrateMemory(source: LegacyMemorySnapshot, repository?: MemoryRepository,
  options: { apply?: boolean; sourceStopped?: boolean; projectionFenced?: boolean } = {}): Promise<MemoryMigrationReport> {
  validatePortableStoreId(source.storeId);
  try { validateMemoryRecords(source.records); } catch { return bad(); }
  if (source.contentHash !== contentHash(source.storeId, source.records)) bad("Migration snapshot content hash mismatch.");
  if (!options.apply) return migrationReport(source); // Never call even an injected target in dry-run.
  if (!options.sourceStopped) bad("--apply requires --source-stopped: stop all old source writers before cutover.");
  if (source.pendingProjectionGuards && !options.projectionFenced) bad("Old projection guard is nonempty. Fence/finish the previous remote request, then explicitly acknowledge --projection-fenced.");
  if (!repository || repository.storeId !== source.storeId) bad("Migration target owner does not match --store-id.");
  const before = await repository.load();
  const isEmpty = before.revision === 0 && before.records.length === 0;
  const isRerun = before.revision === 1 && contentHash(source.storeId, before.records) === source.contentHash;
  if (!isEmpty && !isRerun) bad("Migration target is nonempty or differs from this exact import; refusing to overwrite.");
  // Same owner-wide operation ID deliberately conflicts when source contents change.
  // expectedRevision remains ZERO on replay; a matching durable receipt must exist.
  const revision = await repository.commit({ expectedRevision: 0, operationId: `legacy-sqlite-import-v1:${memoryHash(source.storeId)}`,
    changes: sortRecords(source.records) });
  if (revision !== 1) bad("Migration receipt revision is invalid.");
  const after = await repository.load();
  if (after.revision !== 1 || contentHash(source.storeId, after.records) !== source.contentHash || after.records.length !== source.records.length) {
    bad("Migration target verification failed; do not start the application or retry with a different operation.");
  }
  return migrationReport(source, isRerun ? "verified-rerun" : "applied");
}
