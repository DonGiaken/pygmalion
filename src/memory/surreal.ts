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

/**
 * A session which has quietly lost its credentials answers every RPC as anonymous,
 * so the query itself fails with NotAllowedError (code -32002) while the transport is
 * still healthy. Treat it as an auth failure so the caller can discard the connection
 * and sign in again instead of reusing a dead session forever.
 */
export function isAuthenticationFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.name === "NotAllowedError" || error.name === "AuthenticationError" ||
    error.name === "AuthResolverError" || code === -32002 ||
    /Anonymous access not allowed|not enough permissions|problem with authentication/i.test(error.message);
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
          // Surface SDK-level failures (transport, auth renewal, reconnect) in the log
          // instead of leaving them only on an unobserved event emitter.
          db.subscribe("error", (error: unknown) => logWarn("memory/surreal/sdk-error", error));
          // Resolve the credentials for every request instead of relying on the SDK's
          // background renewal timer. Production showed a long-lived session silently
          // degrading to anonymous after a renewal failed; with a request resolver the
          // next request signs in again and a failed sign-in throws instead of sending
          // an unauthenticated query.
          const credentials = {
            namespace: options.namespace,
            database: options.database,
            username: options.username,
            password: options.password,
          };
          await db.connect(options.url, {
            namespace: options.namespace,
            database: options.database,
            requestTimeout: QUERY_TIMEOUT_MS,
            authentication: {
              resolve: () => credentials,
              when: "request",
              cache: "until-expiry",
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

  /**
   * Drop a connection whose session went anonymous so the next call signs in again.
   * Only clears the cache when it still points at the failed connection, so a newer
   * connection created by another caller is not discarded by a late failure.
   */
  async #reset(failedDb: Surreal): Promise<void> {
    if (this.#db !== failedDb) return;
    this.#db = null;
    this.#connecting = null;
    try { await failedDb.close(); } catch (error: unknown) { logWarn("memory/surreal/close", error); }
  }

  /** Reads may be retried once after an auth failure; no domain work can have been applied. */
  async #readWithAuthRetry<T>(run: (db: Surreal) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const db = await this.#conn();
      try {
        return await run(db);
      } catch (error: unknown) {
        if (!isAuthenticationFailure(error)) throw error;
        await this.#reset(db);
        if (attempt >= 1) throw error;
        logWarn("memory/SurrealDB/read-auth-retry", error);
      }
    }
  }

  async load(): Promise<MemorySnapshot> {
    try { return await this.#readWithAuthRetry((db) => loadSnapshot(db, this.storeId)); }
    catch (error: unknown) {
      if (error instanceof SurrealMemoryError) throw error;
      reportMemoryFailure("load", error);
      fail("unavailable", "SurrealDB memory load failed.");
    }
  }

  async getRevision(): Promise<number> {
    try { return await this.#readWithAuthRetry((db) => readRevision(db, this.storeId)); }
    catch (error: unknown) {
      if (error instanceof SurrealMemoryError) throw error;
      reportMemoryFailure("revision", error);
      fail("unavailable", "SurrealDB memory load failed.");
    }
  }

  async commit(input: MemoryCommit): Promise<number> {
    const db = await this.#conn();
    try {
      return await commitChanges(db, this.storeId, input);
    } catch (error: unknown) {
      // A commit is not retried blindly: it may have been partially applied before the
      // failure. Dropping the dead connection lets the caller's reload/reconcile path
      // reconnect, and the caller still treats this commit as unconfirmed.
      if (isAuthenticationFailure(error)) {
        await this.#reset(db);
        reportMemoryFailure("commit", error);
        fail("unavailable", "SurrealDB memory commit failed; reload before further writes.");
      }
      if (error instanceof MemoryConflictError) throw error;
      reportMemoryFailure("commit", error);
      fail("unavailable", "SurrealDB memory commit failed; reload before further writes.");
    }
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
