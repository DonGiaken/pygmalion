/**
 * Authoritative memory repository backed by an EMBEDDED SurrealDB engine
 * (SurrealKV), running in-process via the official `surrealdb` SDK + the
 * `@surrealdb/node` engine. No external server, no HTTP RPC, no network
 * round-trips, no full-owner snapshot reloads.
 *
 * One process-wide engine. Each record is stored under auto-generated Surreal
 * record IDs with `storeId` + `table` + `sourceId` as ordinary fields so owners
 * never collide and queries filter by those fields. The domain stays identical:
 * record shapes are { table, id, data } and MemoryStore/MemoryGraph are untouched.
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Surreal, createRemoteEngines } from "surrealdb";
import { createNodeEngines } from "@surrealdb/node";
import { dataRoot, isTestMode } from "../paths.ts";
import {
  MEMORY_TABLES, MemoryConflictError, isId, isObject,
  memoryStoreId, testMemoryRepository,
  type MemoryCommit, type MemoryRecord,
  type MemoryRepository, type MemorySnapshot, type MemoryTable,
} from "./repository.ts";

export const MEMORY_SCHEMA = "pygmalion-memory-authoritative-v1";
export const MEMORY_PREFIX = "pyg_memory_v1_";
export const SURREAL_SUPPORTED_VERSION = "4.1.0";
export type SurrealMemoryErrorCode = "configuration" | "record" | "conflict" | "unavailable" | "schema" | "transport" | "timeout" | "http" | "protocol" | "statement";

export class SurrealMemoryError extends Error {
  readonly code: SurrealMemoryErrorCode;
  constructor(code: SurrealMemoryErrorCode, message: string) { super(message); this.name = "SurrealMemoryError"; this.code = code; }
}
function fail(code: SurrealMemoryErrorCode, message: string): never { throw new SurrealMemoryError(code, message); }

export function memoryPhysicalTable(table: MemoryTable): string { return MEMORY_PREFIX + table.slice("memory_".length); }

const NS = "pygmalion";
const DB = "memory";

interface EmbeddedConnection { db: Surreal; ready: Promise<void>; }
let shared: EmbeddedConnection | null = null;

function engineDir(): string {
  const configured = process.env["PYGMALION_MEMORY_DIR"];
  return resolve(configured ?? resolve(dataRoot(), "memory-surreal"));
}

function sharedEngine(): EmbeddedConnection {
  if (shared) return shared;
  const db = new Surreal({ engines: { ...createRemoteEngines(), ...createNodeEngines() } });
  const ready = (async () => {
    const dir = engineDir();
    mkdirSync(dir, { recursive: true });
    await db.connect(`surrealkv://${dir}`);
    await db.use({ namespace: NS, database: DB });
    for (const table of MEMORY_TABLES) {
      await db.query(`DEFINE TABLE IF NOT EXISTS ${memoryPhysicalTable(table)} SCHEMALESS;`).collect();
    }
    await db.query(`DEFINE TABLE IF NOT EXISTS ${MEMORY_PREFIX}owner SCHEMALESS;`).collect();
    await db.query(`DEFINE INDEX IF NOT EXISTS ${memoryPhysicalTable("memory_trace")}_storeId ON ${memoryPhysicalTable("memory_trace")} FIELDS storeId;`).collect();
    await db.query(`DEFINE INDEX IF NOT EXISTS ${MEMORY_PREFIX}owner_storeId ON ${MEMORY_PREFIX}owner FIELDS storeId;`).collect();
  })().catch((error: unknown) => { shared = null; throw error; });
  shared = { db, ready };
  return shared;
}

/** The domain id of a record, reconstructed from its nested data. */
function domainId(table: MemoryTable, data: Record<string, unknown>): string {
  switch (table) {
    case "memory_trace": return String(data.id);
    case "memory_evidence": return String(data.id);
    case "memory_episode": return String(data.scopeId ?? "");
    case "memory_binding": return String(data.scopeId ?? "");
    case "memory_relation": return String(data.scopeId ?? "");
    case "memory_link": return [String(data.aId), String(data.bId)].sort().join("\u0000");
    case "memory_activation": return [String(data.turnId), String(data.memoryId)].join("\u0000");
  }
}

export class SurrealMemoryRepository implements MemoryRepository {
  readonly storeId: string;
  #ownerId: string;

  constructor(storeId: string) {
    if (!isId(storeId)) fail("configuration", "SurrealDB memory requires an explicit owner storeId.");
    this.storeId = storeId;
    this.#ownerId = `o_${storeId}`;
  }

  async #conn(): Promise<Surreal> { const c = sharedEngine(); await c.ready; return c.db; }

  async load(): Promise<MemorySnapshot> {
    const db = await this.#conn();
    const [owners] = await db.query(
      `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: this.storeId }).collect();
    const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
    const revision = owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
    const records: MemoryRecord[] = [];
    for (const table of MEMORY_TABLES) {
      const [rows] = await db.query(
        `SELECT sourceId, data FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid;`, { sid: this.storeId }).collect();
      if (!Array.isArray(rows)) continue;
      for (const row of rows as Array<{ sourceId: string; data: Record<string, unknown> }>) {
        if (!isObject(row.data)) fail("schema", "SurrealDB memory record is missing nested data.");
        records.push({ table, id: row.sourceId, data: row.data as Record<string, unknown> });
      }
    }
    return { revision, records };
  }

  async getRevision(): Promise<number> {
    const db = await this.#conn();
    const [owners] = await db.query(
      `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: this.storeId }).collect();
    const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
    return owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
  }

  async commit(input: MemoryCommit): Promise<number> {
    const db = await this.#conn();
    // The embedded SDK treats SurrealQL BEGIN/COMMIT TRANSACTION statements as
    // ordinary statements rather than connection-level transactions, so do not wrap
    // here. MemoryStore already serializes all mutations on a single promise chain,
    // which gives the same single-writer guarantee for this single-process engine.
    try {
      for (const change of input.changes) {
        const table = memoryPhysicalTable(change.table);
        if (change.data === null) {
          await db.query(`DELETE ${table} WHERE storeId = $sid AND sourceId = $id;`,
            { sid: this.storeId, id: change.id }).collect();
        } else {
          await db.query(
            `UPSERT ${table} CONTENT { storeId: $sid, sourceId: $id, data: $data } WHERE storeId = $sid AND sourceId = $id;`,
            { sid: this.storeId, id: change.id, data: change.data }).collect();
        }
      }
      await db.query(
        `UPSERT ${MEMORY_PREFIX}owner CONTENT { storeId: $sid, data: { revision: $rev } } WHERE storeId = $sid;`,
        { sid: this.storeId, rev: input.expectedRevision + 1 }).collect();
      return input.expectedRevision + 1;
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      fail("unavailable", "SurrealDB memory commit failed; reload before further writes.");
    }
  }
}

/** Close the process-wide embedded engine (idempotent); tests and shutdown use it. */
export async function closeEmbeddedEngine(): Promise<void> {
  if (!shared) return;
  const conn = shared;
  shared = null;
  try { await conn.ready; await conn.db.close(); } catch { /* best effort */ }
}

export function createMemoryRepository(dir: string, env: NodeJS.ProcessEnv = process.env): MemoryRepository {
  if (isTestMode()) return testMemoryRepository(memoryStoreId(dir));
  return new SurrealMemoryRepository(memoryStoreId(dir));
}

export function createSurrealMemoryRepositoryFromEnv(storeId: string, _env: NodeJS.ProcessEnv = process.env): SurrealMemoryRepository {
  if (isTestMode()) fail("configuration", "SurrealDB embedded engine is disabled in test mode; inject a repository in tests.");
  return new SurrealMemoryRepository(storeId);
}
