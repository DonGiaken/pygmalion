/**
 * Authoritative memory repository backed by a standalone SurrealDB server.
 * The database is a normal network service (HTTP/WebSocket), so it can be
 * inspected with SurrealDB's own CLI, HTTP API or Surrealist while the app is
 * running. Production no longer embeds SurrealDB in the Node process.
 *
 * Record layout: auto-generated record IDs with `storeId`, `sourceId` and nested
 * `data`. Domain records stay { table, id, data }; MemoryStore/MemoryGraph are
 * transport-independent.
 */
import { Surreal, createRemoteEngines } from "surrealdb";
import { isTestMode } from "../paths.ts";
import { traceEvent } from "../llm.ts";
import { errorSummary, logError, logWarn } from "../log.ts";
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

function reportMemoryFailure(stage: string, error: unknown): void {
  const message = errorSummary(error);
  logError(`memory/SurrealDB/${stage}`, error);
  traceEvent("surreal-memory-error", { stage, error: message });
}

export function memoryPhysicalTable(table: MemoryTable): string { return MEMORY_PREFIX + table.slice("memory_".length); }

const NS = "pygmalion";
const DB = "memory";
const QUERY_TIMEOUT_MS = 15_000;

export interface RemoteSurrealOptions {
  storeId: string;
  url: string;
  namespace: string;
  database: string;
  username: string;
  password: string;
}

async function loadSnapshot(db: Surreal, storeId: string): Promise<MemorySnapshot> {
  const [owners] = await db.query(
    `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: storeId }).requestTimeout(QUERY_TIMEOUT_MS).collect();
  const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
  const revision = owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
  const records: MemoryRecord[] = [];
  for (const table of MEMORY_TABLES) {
    const [rows] = await db.query(
      `SELECT sourceId, data FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid;`, { sid: storeId }).requestTimeout(QUERY_TIMEOUT_MS).collect();
    if (!Array.isArray(rows)) continue;
    for (const row of rows as Array<{ sourceId: string; data: Record<string, unknown> }>) {
      if (!isObject(row.data)) fail("schema", "SurrealDB memory record is missing nested data.");
      records.push({ table, id: row.sourceId, data: row.data as Record<string, unknown> });
    }
  }
  return { revision, records };
}

async function readRevision(db: Surreal, storeId: string): Promise<number> {
  const [owners] = await db.query(
    `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: storeId }).requestTimeout(QUERY_TIMEOUT_MS).collect();
  const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
  return owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
}

async function commitChanges(db: Surreal, storeId: string, input: MemoryCommit): Promise<number> {
  try {
    for (const change of input.changes) {
      const table = memoryPhysicalTable(change.table);
      if (change.data === null) {
        await db.query(`DELETE ${table} WHERE storeId = $sid AND sourceId = $id;`,
          { sid: storeId, id: change.id }).requestTimeout(QUERY_TIMEOUT_MS).collect();
      } else {
        await db.query(
          `UPSERT ${table} CONTENT { storeId: $sid, sourceId: $id, data: $data } WHERE storeId = $sid AND sourceId = $id;`,
          { sid: storeId, id: change.id, data: change.data }).requestTimeout(QUERY_TIMEOUT_MS).collect();
      }
    }
    await db.query(
      `UPSERT ${MEMORY_PREFIX}owner CONTENT { storeId: $sid, data: { revision: $rev } } WHERE storeId = $sid;`,
      { sid: storeId, rev: input.expectedRevision + 1 }).requestTimeout(QUERY_TIMEOUT_MS).collect();
    return input.expectedRevision + 1;
  } catch (error: unknown) {
    if (error instanceof MemoryConflictError) throw error;
    reportMemoryFailure("commit", error);
    fail("unavailable", "SurrealDB memory commit failed; reload before further writes.");
  }
}

export class SurrealMemoryRepository implements MemoryRepository {
  readonly storeId: string;
  readonly #options: RemoteSurrealOptions;
  #db: Surreal | null = null;
  #connecting: Promise<Surreal> | null = null;

  constructor(options: RemoteSurrealOptions) {
    if (!isId(options.storeId)) fail("configuration", "SurrealDB memory requires an explicit owner storeId.");
    if (!options.url || !options.username || !options.password) {
      fail("configuration", "SurrealDB memory requires URL, username and password.");
    }
    this.storeId = options.storeId;
    this.#options = options;
  }

  async #conn(): Promise<Surreal> {
    if (this.#db) return this.#db;
    if (!this.#connecting) {
      const options = this.#options;
      this.#connecting = (async () => {
        const db = new Surreal({ engines: createRemoteEngines() });
        let stage = "connect";
        try {
          // Authenticate through ConnectOptions rather than a one-off signin():
          // the SDK then renews the session automatically when the JWT expires.
          // A manual signin() session is not renewed and becomes anonymous later.
          await db.connect(options.url, {
            namespace: options.namespace,
            database: options.database,
            requestTimeout: QUERY_TIMEOUT_MS,
            authentication: {
              namespace: options.namespace,
              database: options.database,
              username: options.username,
              password: options.password,
            },
          });
          stage = "schema";
          // Ensure the schema exists on a fresh namespace. Idempotent, once per connection.
          for (const table of MEMORY_TABLES) {
            await db.query(`DEFINE TABLE IF NOT EXISTS ${memoryPhysicalTable(table)} SCHEMALESS;`).requestTimeout(QUERY_TIMEOUT_MS).collect();
          }
          await db.query(`DEFINE TABLE IF NOT EXISTS ${MEMORY_PREFIX}owner SCHEMALESS;`).requestTimeout(QUERY_TIMEOUT_MS).collect();
          this.#db = db;
          return db;
        } catch (error: unknown) {
          try { await db.close(); } catch (error) { logWarn("memory/surreal/close", error); }
          reportMemoryFailure(`connect/${stage}`, error);
          fail("unavailable", `SurrealDB connect/${stage} failed.`);
        }
      })().catch((error: unknown) => { this.#connecting = null; throw error; });
    }
    return this.#connecting;
  }

  async load(): Promise<MemorySnapshot> {
    try { return await loadSnapshot(await this.#conn(), this.storeId); }
    catch (error: unknown) {
      if (error instanceof SurrealMemoryError) throw error;
      reportMemoryFailure("load", error);
      fail("unavailable", "SurrealDB memory load failed.");
    }
  }

  async getRevision(): Promise<number> {
    try { return await readRevision(await this.#conn(), this.storeId); }
    catch (error: unknown) {
      if (error instanceof SurrealMemoryError) throw error;
      reportMemoryFailure("revision", error);
      fail("unavailable", "SurrealDB memory load failed.");
    }
  }

  async commit(input: MemoryCommit): Promise<number> {
    return commitChanges(await this.#conn(), this.storeId, input);
  }
}

function resolveRemoteOptions(storeId: string, env: NodeJS.ProcessEnv): RemoteSurrealOptions {
  const url = env["PYGMALION_MEMORY_SURREAL_URL"]?.trim();
  const username = env["PYGMALION_MEMORY_SURREAL_USER"]?.trim();
  const password = env["PYGMALION_MEMORY_SURREAL_PASSWORD"];
  if (!url || !username || !password) {
    fail("configuration", "SurrealDB memory requires PYGMALION_MEMORY_SURREAL_URL, USER and PASSWORD.");
  }
  return {
    storeId,
    url,
    namespace: env["PYGMALION_MEMORY_SURREAL_NS"]?.trim() || NS,
    database: env["PYGMALION_MEMORY_SURREAL_DB"]?.trim() || DB,
    username,
    password,
  };
}

export function createMemoryRepository(dir: string, env: NodeJS.ProcessEnv = process.env): MemoryRepository {
  if (isTestMode()) return testMemoryRepository(memoryStoreId(dir));
  return new SurrealMemoryRepository(resolveRemoteOptions(memoryStoreId(dir), env));
}

export function createSurrealMemoryRepositoryFromEnv(storeId: string, env: NodeJS.ProcessEnv = process.env): MemoryRepository {
  if (isTestMode()) fail("configuration", "SurrealDB memory is disabled in test mode; inject a repository in tests.");
  return new SurrealMemoryRepository(resolveRemoteOptions(storeId, env));
}
