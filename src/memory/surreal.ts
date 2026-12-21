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
import { traceEnabled, traceEvent } from "../llm.ts";
import { errorSummary, logError, logWarn } from "../log.ts";
import {
  MEMORY_TABLES, MemoryConflictError, isId, isObject,
  memoryStoreId, testMemoryRepository,
  type MemoryCommit, type MemoryRecord, type MemoryMessageSearchInput,
  type MemoryRepository, type MemorySearchHit, type MemorySearchInput,
  type MemorySnapshot, type MemoryTable,
} from "./repository.ts";

export const MEMORY_SCHEMA = "pygmalion-memory-authoritative-v1";
export const MEMORY_PREFIX = "pyg_memory_v1_";
export const SURREAL_SUPPORTED_VERSION = "4.1.0";
/** Qwen3-VL-Embedding-8B output dimension; the HNSW index must match the query vectors. */
const MEMORY_VECTOR_DIMENSION = 4096;
const MEMORY_VECTOR_INDEX = "trace_embedding_hnsw";
const MEMORY_SEARCH_EF = 100;
export type SurrealMemoryErrorCode = "configuration" | "record" | "conflict" | "unavailable" | "schema" | "transport" | "timeout" | "http" | "protocol" | "statement";

export class SurrealMemoryError extends Error {
  readonly code: SurrealMemoryErrorCode;
  constructor(code: SurrealMemoryErrorCode, message: string) { super(message); this.name = "SurrealMemoryError"; this.code = code; }
}
function fail(code: SurrealMemoryErrorCode, message: string): never { throw new SurrealMemoryError(code, message); }

/** 统一走同一条 trace：由 LLM_TRACE 开关控制，写入 logs/trace.log。 */
function emitSurreal(event: string, data: Record<string, unknown>): void {
  traceEvent(event, data);
}

function reportMemoryFailure(stage: string, error: unknown): void {
  const message = errorSummary(error);
  logError(`memory/SurrealDB/${stage}`, error);
  emitSurreal("surreal-memory-error", { stage, error: message });
}

interface SurrealQueryTrace {
  op: "read" | "write" | "schema";
  stage: string;
  storeId?: string;
  table?: string;
  sourceId?: string;
  action?: "select" | "upsert" | "delete" | "define";
  index?: number;
  total?: number;
  revision?: number;
  /** 写入内容的首段文字，便于调试；不写向量或完整 data 对象。 */
  textPreview?: string;
  /** 实际执行的 SurrealQL 与绑定参数。 */
  sql?: string;
  params?: unknown;
}

/** 日志里保留内容，但把 1024 维向量压缩成摘要，避免一行几 MB。 */
function traceSafe(value: unknown): unknown {
  if (value instanceof Float32Array) {
    return { vectorLength: value.length, head: Array.from(value.slice(0, 4)) };
  }
  if (Array.isArray(value)) {
    if (value.length > 64 && value.every((v) => typeof v === "number")) {
      return { vectorLength: value.length, head: value.slice(0, 4) };
    }
    return value.map(traceSafe);
  }
  if (typeof value === "string") {
    return value.length > 4000 ? `${value.slice(0, 4000)}…(${value.length} chars)` : value;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = itemTraceSafe(key, child);
    }
    return out;
  }
  return value;
}

function itemTraceSafe(key: string, value: unknown): unknown {
  if (key === "embedding" && Array.isArray(value) && value.every((v) => typeof v === "number")) {
    return { vectorLength: value.length, head: value.slice(0, 4) };
  }
  return traceSafe(value);
}

/** Count rows in the first statement result of a SurrealDB query. */
function firstStatementRows(value: unknown): number | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const first: unknown = value[0];
  return Array.isArray(first) ? first.length : undefined;
}

function resultHits(value: unknown): MemorySearchHit[] {
  if (!Array.isArray(value)) return [];
  const hits: MemorySearchHit[] = [];
  for (const row of value) {
    if (!isObject(row) || typeof row["sourceId"] !== "string") continue;
    const distance = Number(row["distance"]);
    if (!Number.isFinite(distance)) continue;
    hits.push({ id: row["sourceId"], distance });
  }
  return hits;
}

/**
 * Every SurrealDB RPC goes through here so the trace log can show each read/write,
 * its duration, row count and failure. Successful operations go to the debug trace;
 * failures also reach errors.log through the existing repository error reporting.
 */
async function tracedQuery<T>(
  meta: SurrealQueryTrace,
  run: () => Promise<T>,
  rowsOf?: (result: T) => number | undefined,
): Promise<T> {
  const startedAt = Date.now();
  const detail = traceEnabled()
    ? { sql: meta.sql, params: traceSafe(meta.params) }
    : {};
  try {
    const result = await run();
    const rows = rowsOf ? rowsOf(result) : undefined;
    emitSurreal("surreal-query", {
      ...meta, ...detail, ...(traceEnabled() ? { result: traceSafe(result) } : {}),
      ok: true, durationMs: Date.now() - startedAt,
      ...(rows === undefined ? {} : { rows }),
    });
    return result;
  } catch (error: unknown) {
    emitSurreal("surreal-query", {
      ...meta, ...detail, ok: false, durationMs: Date.now() - startedAt, error: errorSummary(error),
    });
    throw error;
  }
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
  const ownerSql = `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`;
  const ownerParams = { sid: storeId };
  const [owners] = await tracedQuery(
    { op: "read", stage: "load", storeId, table: `${MEMORY_PREFIX}owner`, action: "select", sql: ownerSql, params: ownerParams },
    () => db.query(ownerSql, ownerParams).requestTimeout(QUERY_TIMEOUT_MS).collect(),
    firstStatementRows,
  );
  const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
  const revision = owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
  const records: MemoryRecord[] = [];
  for (const table of MEMORY_TABLES) {
    const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid;`;
    const params = { sid: storeId };
    const [rows] = await tracedQuery(
      { op: "read", stage: "load", storeId, table: memoryPhysicalTable(table), action: "select", sql, params },
      () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).collect(),
      firstStatementRows,
    );
    if (!Array.isArray(rows)) continue;
    for (const row of rows as Array<{ sourceId: string; data: Record<string, unknown> }>) {
      if (!isObject(row.data)) fail("schema", "SurrealDB memory record is missing nested data.");
      records.push({ table, id: row.sourceId, data: row.data as Record<string, unknown> });
    }
  }
  return { revision, records };
}

async function readRevision(db: Surreal, storeId: string): Promise<number> {
  const sql = `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`;
  const params = { sid: storeId };
  const [owners] = await tracedQuery(
    { op: "read", stage: "revision", storeId, table: `${MEMORY_PREFIX}owner`, action: "select", sql, params },
    () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).collect(),
    firstStatementRows,
  );
  const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
  return owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
}

async function commitChanges(db: Surreal, storeId: string, input: MemoryCommit): Promise<number> {
  const total = input.changes.length;
  for (const [index, change] of input.changes.entries()) {
    const table = memoryPhysicalTable(change.table);
    if (change.data === null) {
      const sql = `DELETE ${table} WHERE storeId = $sid AND sourceId = $id;`;
      const params = { sid: storeId, id: change.id };
      await tracedQuery(
        { op: "write", stage: "commit", storeId, table, sourceId: change.id, action: "delete", index, total, sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).collect(),
      );
    } else {
      const textPreview = isObject(change.data) && typeof change.data["text"] === "string"
        ? change.data["text"].slice(0, 120)
        : undefined;
      const sql = `UPSERT ${table} CONTENT { storeId: $sid, sourceId: $id, data: $data } WHERE storeId = $sid AND sourceId = $id;`;
      const params = { sid: storeId, id: change.id, data: change.data };
      await tracedQuery(
        { op: "write", stage: "commit", storeId, table, sourceId: change.id, action: "upsert", index, total, sql, params,
          ...(textPreview === undefined ? {} : { textPreview }) },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).collect(),
      );
    }
  }
  const ownerSql = `UPSERT ${MEMORY_PREFIX}owner CONTENT { storeId: $sid, data: { revision: $rev } } WHERE storeId = $sid;`;
  const ownerParams = { sid: storeId, rev: input.expectedRevision + 1 };
  await tracedQuery(
    { op: "write", stage: "commit", storeId, table: `${MEMORY_PREFIX}owner`, action: "upsert", index: total, total, revision: input.expectedRevision + 1, sql: ownerSql, params: ownerParams },
    () => db.query(ownerSql, ownerParams).requestTimeout(QUERY_TIMEOUT_MS).collect(),
  );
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
        const startedAt = Date.now();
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
          emitSurreal("surreal-connect", { ok: true, durationMs: Date.now() - startedAt, storeId: this.storeId });
          stage = "schema";
          // Ensure the schema exists on a fresh namespace. Idempotent, once per connection.
          for (const table of MEMORY_TABLES) {
            const sql = `DEFINE TABLE IF NOT EXISTS ${memoryPhysicalTable(table)} SCHEMALESS;`;
            await tracedQuery(
              { op: "schema", stage: "schema", storeId: this.storeId, table: memoryPhysicalTable(table), action: "define", sql },
              () => db.query(sql).requestTimeout(QUERY_TIMEOUT_MS).collect(),
            );
          }
          const ownerSchemaSql = `DEFINE TABLE IF NOT EXISTS ${MEMORY_PREFIX}owner SCHEMALESS;`;
          await tracedQuery(
            { op: "schema", stage: "schema", storeId: this.storeId, table: `${MEMORY_PREFIX}owner`, action: "define", sql: ownerSchemaSql },
            () => db.query(ownerSchemaSql).requestTimeout(QUERY_TIMEOUT_MS).collect(),
          );
          const vectorIndexSql =
            `DEFINE INDEX IF NOT EXISTS ${MEMORY_VECTOR_INDEX} ON ${memoryPhysicalTable("memory_trace")} ` +
            `FIELDS data.embedding HNSW DIMENSION ${MEMORY_VECTOR_DIMENSION} DIST COSINE TYPE F32 EFC 150 M 12 M0 24;`;
          await tracedQuery(
            { op: "schema", stage: "schema", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "define", sql: vectorIndexSql },
            () => db.query(vectorIndexSql).requestTimeout(QUERY_TIMEOUT_MS).collect(),
          );
          this.#db = db;
          return db;
        } catch (error: unknown) {
          emitSurreal("surreal-connect", {
            ok: false, durationMs: Date.now() - startedAt, stage, storeId: this.storeId, error: errorSummary(error),
          });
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
    emitSurreal("surreal-connection-reset", { storeId: this.storeId, reason: "authentication-failure" });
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
        emitSurreal("surreal-auth-retry", { storeId: this.storeId, attempt, error: errorSummary(error) });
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

  /**
   * HNSW KNN over active facts/images. Filters are in SurrealQL so the index
   * returns only this store/scope/source; no full-table scan in Node.
   */
  async search(input: MemorySearchInput): Promise<MemorySearchHit[]> {
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
    const params: Record<string, unknown> = {
      sid: this.storeId,
      q: input.queryVector,
      model: input.model,
      dim: input.dimension,
    };
    let sourceClause = "";
    if (input.sources) {
      params["sources"] = [...input.sources];
      sourceClause = "AND data.source IN $sources";
    }
    let timeClause = "";
    if (input.createdFrom !== undefined) {
      params["from"] = input.createdFrom;
      timeClause += "AND data.createdAt >= $from";
    }
    if (input.createdTo !== undefined) {
      params["to"] = input.createdTo;
      timeClause += " AND data.createdAt < $to";
    }
    let scopeClause = "";
    if (input.scopeId) {
      params["scope"] = input.scopeId;
      const binding = memoryPhysicalTable("memory_binding");
      scopeClause = input.includeLegacy
        ? `AND (sourceId IN (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND data.scopeId = $scope)
              OR sourceId NOT IN (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid))`
        : `AND sourceId IN (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND data.scopeId = $scope)`;
    }
    const sql = `
      SELECT sourceId, vector::distance::knn() AS distance
      FROM ${memoryPhysicalTable("memory_trace")}
      WHERE storeId = $sid
        AND data.embedding <|${limit}, ${MEMORY_SEARCH_EF}|> $q
        AND data.archivedAt == NULL
        AND data.supersededBy == NULL
        AND data.kind IN ["fact", "image"]
        AND data.embeddingModel = $model
        AND array::len(data.embedding) = $dim
        ${sourceClause}
        ${timeClause}
        ${scopeClause}
      ORDER BY distance ASC
      LIMIT ${limit};
    `;
    try {
      return await this.#readWithAuthRetry(async (db) => {
        const [rows] = await tracedQuery(
          { op: "read", stage: "search", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
          () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).collect(),
          firstStatementRows,
        );
        return resultHits(rows);
      });
    } catch (error: unknown) {
      if (error instanceof SurrealMemoryError) throw error;
      reportMemoryFailure("search", error);
      fail("unavailable", "SurrealDB memory search failed.");
    }
  }

  /** HNSW KNN over raw chat-message memories, used by the recall tool. */
  async searchMessages(input: MemoryMessageSearchInput): Promise<MemorySearchHit[]> {
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
    const params: Record<string, unknown> = {
      sid: this.storeId,
      q: input.queryVector,
      model: input.model,
      dim: input.dimension,
      scope: input.scopeId,
    };
    let beforeClause = "";
    if (input.beforeAt !== undefined) {
      params["before"] = input.beforeAt / 1000;
      beforeClause = "AND data.createdAt < $before";
    }
    let timeClause = "";
    if (input.createdFrom !== undefined) {
      params["from"] = input.createdFrom;
      timeClause += "AND data.createdAt >= $from";
    }
    if (input.createdTo !== undefined) {
      params["to"] = input.createdTo;
      timeClause += " AND data.createdAt < $to";
    }
    const binding = memoryPhysicalTable("memory_binding");
    const sql = `
      SELECT sourceId, vector::distance::knn() AS distance
      FROM ${memoryPhysicalTable("memory_trace")}
      WHERE storeId = $sid
        AND data.embedding <|${limit}, ${MEMORY_SEARCH_EF}|> $q
        AND data.kind = "fact"
        AND data.meta != NULL
        AND data.embeddingModel = $model
        AND array::len(data.embedding) = $dim
        AND sourceId IN (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND data.scopeId = $scope)
        ${beforeClause}
        ${timeClause}
      ORDER BY distance ASC
      LIMIT ${limit};
    `;
    try {
      return await this.#readWithAuthRetry(async (db) => {
        const [rows] = await tracedQuery(
          { op: "read", stage: "search-messages", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
          () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).collect(),
          firstStatementRows,
        );
        return resultHits(rows);
      });
    } catch (error: unknown) {
      if (error instanceof SurrealMemoryError) throw error;
      reportMemoryFailure("search-messages", error);
      fail("unavailable", "SurrealDB message search failed.");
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
