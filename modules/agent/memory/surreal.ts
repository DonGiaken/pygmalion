/**
 * Authoritative memory repository backed by a standalone SurrealDB server.
 * The database is a normal network service (HTTP/WebSocket), so it can be
 * inspected with SurrealDB's own CLI, HTTP API or Surrealist while the app is
 * running. Production no longer embeds SurrealDB in the Node process.
 *
 * Record layout: auto-generated record IDs with `storeId`, `sourceId` and nested
 * `data`. Domain records stay { table, id, data }; MemoryStore/MemoryGraph are
 * transport-independent.
 *
 * Connection model: ONE SurrealDB client per process, shared by every
 * repository. This is the official SDK pattern for a long-lived service —
 * connect once with an `authentication` resolver and let the SDK own session
 * renewal and (over WebSocket) reconnection. The previous per-repository
 * clients plus a homemade connect cache multiplied sign-in storms at token
 * expiry and, with static credentials, left the session anonymous forever
 * after one failed renewal (2026-12-22 18:31 → 12-24 14:26 outage, reproduced
 * live on 2026-12-25 without a restart). The per-request resolver self-heals.
 */
import { Surreal } from "surrealdb";
import { isTestMode } from "../../shared/paths.ts";
import { traceEnabled, traceEvent } from "../../shared/llm.ts";
import { errorSummary, errorTrace, logError, logWarn } from "../../shared/log.ts";
import {
  CANONICAL_SCOPE_ID, MEMORY_TABLES, MemoryConflictError, isId, isObject,
  memoryStoreId, testMemoryRepository,
  type MemoryCommit, type MemoryRecord, type MemoryMessageSearchInput,
  type MemoryRepository, type MemorySearchHit, type MemorySearchInput,
  type MemorySnapshot, type MemoryTable,
} from "./repository.ts";
import type { MemoryRelation } from "./model.ts";

export const MEMORY_SCHEMA = "pygmalion-memory-authoritative-v1";
export const MEMORY_PREFIX = "pyg_memory_v1_";
export const SURREAL_SUPPORTED_VERSION = "4.1.0";
/** Qwen3-VL-Embedding-8B output dimension; the HNSW index must match the query vectors. */
const MEMORY_VECTOR_DIMENSION = 4096;
const MEMORY_VECTOR_INDEX = "trace_embedding_hnsw";
/** HNSW 查询束宽：64 足够覆盖几千行的库，比 100 省约 1/3 的检索内存峰值。 */
const MEMORY_SEARCH_EF = 64;
export type SurrealMemoryErrorCode = "configuration" | "record" | "conflict" | "unavailable" | "schema" | "transport" | "timeout" | "http" | "protocol" | "statement" | "auth";

/**
 * 瞬态连接故障——用 SDK 官方 `.retry()` 机制自动重放，而不是自造重试循环。
 * 覆盖 2026-12-25 服务器上出现的 `TypeError: fetch failed`（HTTP 连接中途断掉）。
 * 注意**不**重试 TimeoutError：查询本身慢说明服务器在挣扎，重试只会雪上加霜，
 * 把对话队列拖死（快速连发时尤其致命）。
 */
function isTransientConnectionError(error: unknown): boolean {
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) return true;
  const name = error instanceof Error ? error.name : "";
  // UnexpectedConnectionError / CallTerminatedError：WebSocket 断连时 SDK 抛出的错误，
  // 官方 SDK 会自动重连 + authentication resolver 重新签名——重试窗口内就能自愈，
  // 不把一次连接抖动变成用户可见的失败。
  return name === "ConnectionUnavailableError" || name === "HttpConnectionError"
    || name === "UnexpectedConnectionError" || name === "CallTerminatedError";
}

/**
 * 读操作重试：窗口 ~3.3s（250ms/1s/2s），够覆盖短暂连接抖动；
 * 数据库整体重启（10s+）时**快速失败**而不是让这一轮对话干等
 * 30 秒 —— 卡顿比报错更糟糕，下一周期自然恢复。
 */
const RETRY_READ = {
  attempts: 4,
  retryDelay: 250,
  retryDelayMax: 4000,
  retryDelayMultiplier: 4,
  retryable: isTransientConnectionError,
} as const;

/**
 * 写操作重试：只补发一次（250ms）应付毫秒级抖动，失败立即上抛。
 * 提交失败有既定的恢复路径（writeBlocked → 下一次 refresh 重载对账），
 * 逐条 RPC 大窗口重试会把一次数据库抖动放大成几十秒的对话卡死
 * （一个提交有几十到上百条语句，每条挂 20 秒 = 几十分钟）。
 */
const RETRY_WRITE = {
  attempts: 2,
  retryDelay: 250,
  retryDelayMax: 1000,
  retryDelayMultiplier: 2,
  retryable: isTransientConnectionError,
} as const;

export class SurrealMemoryError extends Error {
  readonly code: SurrealMemoryErrorCode;
  constructor(code: SurrealMemoryErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SurrealMemoryError";
    this.code = code;
  }
}
function fail(code: SurrealMemoryErrorCode, message: string, cause?: unknown): never {
  throw new SurrealMemoryError(code, message, cause);
}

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
  /** 批量语句的绑定参数条数（批量写不落 params 全文，避免 750KB+ 数据载荷进日志）。 */
  paramCount?: number;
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

/** Count rows in the LAST statement result (searches are prefixed by LET statements). */
function lastStatementRows(value: unknown): number | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const last: unknown = value[value.length - 1];
  return Array.isArray(last) ? last.length : undefined;
}

/** The rows of the last statement result; used by searches whose SQL starts with LET preludes. */
function lastStatementResult(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value[value.length - 1];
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

/** 服务端把请求当匿名执行（token 因重连/数据库重启被作废，SDK 仍缓存着它）。 */
function isAnonymousAccessError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "NotAllowedError") return false;
  // 匿名访问 + 会话在认证进行中被签出：都是"会话失效"家族，走同一条重认证路径。
  return /anonymous/i.test(error.message) || /signed out/i.test(error.message);
}

/** 单飞重认证：并发请求同时撞上匿名错误时，只有一次 invalidate + 一次重签，
 *  其余请求等它完成再各自重试一次 —— 杜绝"认证进行中会话被签出"的签入风暴
 *  （2026-12-22 事故的根因模式；per-query invalidate 会在会话失效瞬间放大成风暴）。 */
let reAuthInFlight: Promise<void> | null = null;
function reAuthenticateOnce(): Promise<void> {
  if (!sharedClient) return Promise.resolve();
  if (!reAuthInFlight) {
    reAuthInFlight = (async () => {
      try {
        await sharedClient!.invalidate();
      } catch (error) {
        logWarn("memory/surreal/invalidate", error);
      }
    })().finally(() => {
      reAuthInFlight = null;
    });
  }
  return reAuthInFlight;
}

/**
 * Every SurrealDB RPC goes through here so the trace log can show each read/write,
 * its duration, row count and failure. Successful operations go to the debug trace;
 * failures also reach errors.log through the existing repository error reporting.
 *
 * 匿名访问错误（NotAllowedError: Anonymous access...）在这里自愈：用官方
 * `invalidate()` 清掉会话与 resolver 的凭据缓存，下一次请求由 resolver 重新
 * signin，然后重放一次当前语句。2026-12-26 服务器日志里 WS 重连后
 * `UnexpectedConnectionError` → 后续请求全部匿名就是这个状态；SDK 的缓存
 * 要等到 token 快过期才会重签，期间每条记忆操作都失败。
 */
async function tracedQuery<T>(
  meta: SurrealQueryTrace,
  run: () => Promise<T>,
  rowsOf?: (result: T) => number | undefined,
  recovered = false,
): Promise<T> {
  const startedAt = Date.now();
  const detail = traceEnabled()
    ? { sql: meta.sql, params: traceSafe(meta.params) }
    : {};
  try {
    const hardMs = meta.stage === "commit-bulk" || meta.stage === "embed-backfill" || meta.stage === "wipe"
      ? bulkTimeoutMs() + 5_000
      : QUERY_TIMEOUT_MS + 5_000;
    const result = await withHardTimeout(run, hardMs);
    const rows = rowsOf ? rowsOf(result) : undefined;
    emitSurreal("surreal-query", {
      ...meta, ...detail, ...(traceEnabled() ? { result: traceSafe(result) } : {}),
      ok: true, durationMs: Date.now() - startedAt,
      ...(rows === undefined ? {} : { rows }),
    });
    return result;
  } catch (error: unknown) {
    emitSurreal("surreal-query", {
      ...meta, ...detail, ...errorTrace(error), ok: false, durationMs: Date.now() - startedAt, error: errorSummary(error),
    });
    if (!recovered && isAnonymousAccessError(error) && sharedClient) {
      logWarn("memory/surreal/re-auth", `session was treated as anonymous at stage ${meta.stage}; waiting for single-flight re-auth and retrying once`);
      await reAuthenticateOnce();
      return tracedQuery(meta, run, rowsOf, true);
    }
    throw error;
  }
}

export function memoryPhysicalTable(table: MemoryTable): string { return MEMORY_PREFIX + table.slice("memory_".length); }

const NS = "pygmalion";
const DB = "memory";
const QUERY_TIMEOUT_MS = 15_000;
/** 批量写（导入/重建的 commitBulk、wipe 整表 DELETE）的超时：单条语句可带数百条 1536 维向量，
 *  慢机器（服务器 512m SurrealDB）实测可能超过 15s；默认 120s，可用环境变量覆盖。 */
function bulkTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env["PYGMALION_MEMORY_BULK_TIMEOUT_MS"] ?? 120_000);
  return Number.isFinite(raw) && raw >= 15_000 ? raw : 120_000;
}
/** schema/建索引专用超时：大表 DEFINE INDEX 可能远超 15s，建库阶段不能用查询超时卡死引导。 */
const SCHEMA_TIMEOUT_MS = 120_000;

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
    () => db.query(ownerSql, ownerParams).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
    firstStatementRows,
  );
  const owner = Array.isArray(owners) ? (owners[0] as { data?: unknown } | undefined) : undefined;
  const revision = owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
  const records: MemoryRecord[] = [];
  for (const table of MEMORY_TABLES) {
    // ★ 分页拉取：整表一次 SELECT（含向量）会把 SurrealDB 内存打穿
    //   （实测 512m 上限的库容器被备份全量查询 OOM 重启）。每页 500 条。
    let start = 0;
    for (;;) {
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid LIMIT ${SNAPSHOT_PAGE_SIZE} START ${start};`;
      const params = { sid: storeId };
      const [rows] = await tracedQuery(
        { op: "read", stage: "load", storeId, table: memoryPhysicalTable(table), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows as Array<{ sourceId: string; data: Record<string, unknown> }>) {
        if (!isObject(row.data)) fail("schema", "SurrealDB memory record is missing nested data.");
        records.push({ table, id: row.sourceId, data: row.data as Record<string, unknown> });
      }
      start += rows.length;
      if (rows.length < SNAPSHOT_PAGE_SIZE) break;
    }
  }
  return { revision, records };
}

async function readRevision(db: Surreal, storeId: string): Promise<number> {
  const sql = `SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`;
  const params = { sid: storeId };
  const [owners] = await tracedQuery(
    { op: "read", stage: "revision", storeId, table: `${MEMORY_PREFIX}owner`, action: "select", sql, params },
    () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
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
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_WRITE).collect(),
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
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_WRITE).collect(),
      );
    }
  }
  const ownerSql = `UPSERT ${MEMORY_PREFIX}owner CONTENT { storeId: $sid, data: { revision: $rev } } WHERE storeId = $sid;`;
  const ownerParams = { sid: storeId, rev: input.expectedRevision + 1 };
  await tracedQuery(
    { op: "write", stage: "commit", storeId, table: `${MEMORY_PREFIX}owner`, action: "upsert", index: total, total, revision: input.expectedRevision + 1, sql: ownerSql, params: ownerParams },
    () => db.query(ownerSql, ownerParams).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_WRITE).collect(),
  );
  return input.expectedRevision + 1;
}

/** 每条语句合并进一次 RPC 的条数上限（导入 9217 条 ≈ 19 次 RPC ≈ 半分钟）。 */
const BULK_STATEMENT_BATCH = 500;
/** 批量语句条数可配置：慢机器把批调小（如 100），单语句更快、更不容易撞超时。 */
function bulkBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env["PYGMALION_MEMORY_BULK_BATCH"] ?? BULK_STATEMENT_BATCH);
  return Number.isFinite(raw) && raw >= 50 && raw <= 500 ? Math.floor(raw) : BULK_STATEMENT_BATCH;
}

/** 快照导出（loadSnapshot）分页大小：防整表 SELECT 打穿 SurrealDB 内存。 */
const SNAPSHOT_PAGE_SIZE = 500;

async function commitBulkChanges(db: Surreal, storeId: string, input: MemoryCommit): Promise<number> {
  const total = input.changes.length;
  const batchSize = bulkBatchSize();
  for (let start = 0; start < input.changes.length; start += batchSize) {
    const batch = input.changes.slice(start, start + batchSize);
    const statements: string[] = [];
    const params: Record<string, unknown> = {};
    batch.forEach((change, j) => {
      const table = memoryPhysicalTable(change.table);
      if (change.data === null) {
        statements.push(`DELETE ${table} WHERE storeId = $sid AND sourceId = $id${j};`);
        params[`id${j}`] = change.id;
      } else {
        statements.push(`UPSERT ${table} CONTENT { storeId: $sid, sourceId: $id${j}, data: $data${j} } WHERE storeId = $sid AND sourceId = $id${j};`);
        params[`id${j}`] = change.id;
        params[`data${j}`] = change.data;
      }
    });
    const sql = statements.join("\n");
    await tracedQuery(
      {
        op: "write", stage: "commit-bulk", storeId, table: "bulk", action: "upsert",
        index: start, total, sql: `${statements[0] ?? ""}\n…（本批 ${statements.length} 条语句）`,
        paramCount: Object.keys(params).length, // ★ 不落 params 全文：500 条数据载荷 ≈750KB/批，拖慢导入并撑爆日志盘
      },
      () => db.query(sql, { sid: storeId, ...params }).requestTimeout(bulkTimeoutMs()).retry(RETRY_WRITE).collect(),
    );
  }
  const ownerSql = `UPSERT ${MEMORY_PREFIX}owner CONTENT { storeId: $sid, data: { revision: $rev } } WHERE storeId = $sid;`;
  const ownerParams = { sid: storeId, rev: input.expectedRevision + 1 };
  await tracedQuery(
    { op: "write", stage: "commit-bulk", storeId, table: `${MEMORY_PREFIX}owner`, action: "upsert", index: total, total, revision: input.expectedRevision + 1, sql: ownerSql, params: ownerParams },
    () => db.query(ownerSql, ownerParams).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_WRITE).collect(),
  );
  return input.expectedRevision + 1;
}

// ------------------------------------------------------------ shared connection

/** Connection-wide options for the single process-wide client. */
interface SharedConnectionOptions {
  url: string;
  namespace: string;
  database: string;
  username: string;
  password: string;
}

let sharedClient: Surreal | null = null;
let sharedConnect: Promise<Surreal> | null = null;

/**
 * 丢弃当前共享客户端：SDK 断连/硬超时后，旧客户端不再复用。
 * ★ 服务器事故根因：数据库重启后 SDK 的自动重连挂死（进程活着、CPU 0%、
 *   定时器停转、HTTP 无响应），所有查询都排队等这个死连接 —— 修复方式是
 *   **丢弃**而不是等待：下一次操作建全新客户端，用旧连接的在途操作由硬超时兜底。
 */
function dropSharedClient(reason: string): void {
  const old = sharedClient;
  sharedClient = null;
  sharedConnect = null;
  if (old) {
    logWarn("memory/surreal/drop-client", reason);
    try {
      void old.close();
    } catch (error) {
      logWarn("memory/surreal/close", error);
    }
  }
}

/**
 * 硬超时：任何数据库操作都不能永远挂着。到点无条件拒绝 + 丢弃客户端
 * （SDK 自带的 requestTimeout 在断连重连期间不生效 —— 服务器实测挂死 3.5 小时）。
 */
function withHardTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      dropSharedClient(`hard timeout after ${timeoutMs}ms`);
      reject(new Error(`SurrealDB operation did not finish within ${timeoutMs}ms; client dropped for a fresh reconnect.`));
    }, timeoutMs);
    run().then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** The one client every repository uses. A failed first connect is retried by the next call. */
function sharedMemoryClient(options: SharedConnectionOptions): Promise<Surreal> {
  if (sharedClient) return Promise.resolve(sharedClient);
  if (!sharedConnect) {
    sharedConnect = openSharedMemoryClient(options).catch((error: unknown) => {
      sharedConnect = null;
      throw error;
    });
  }
  return sharedConnect;
}

async function openSharedMemoryClient(options: SharedConnectionOptions): Promise<Surreal> {
  const db = new Surreal();
  let stage = "connect";
  const startedAt = Date.now();
  try {
    // Surface SDK-level failures (transport, auth renewal, reconnect) in the log
    // instead of leaving them only on an unobserved event emitter.
    db.subscribe("error", (error: unknown) => logWarn("memory/surreal/sdk-error", error));
    // SDK 官方事件：断连/关闭后丢弃客户端，下一次操作走全新连接（不赌它的自动重连）
    db.subscribe("disconnected", () => dropSharedClient("SDK disconnected"));

    // Official SDK recipe for a long-lived service connection: resolve the
    // database credentials per request, so a session which expires (or is
    // invalidated server-side) is signed in again by the next request.
    // Static connect() credentials worked initially but became anonymous after
    // the first failed renewal and never recovered without a process restart
    // (reproduced live 2026-12-25); the resolver self-heals. The SDK owns
    // reconnection and renewal — no custom retry/reset loop around it.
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
    emitSurreal("surreal-connect", { ok: true, durationMs: Date.now() - startedAt, storeId: "shared" });
    stage = "schema";
    // Ensure the schema exists on a fresh namespace. Idempotent, once per process
    // (previously repeated for every repository instance, i.e. every session).
    for (const table of MEMORY_TABLES) {
      const sql = `DEFINE TABLE IF NOT EXISTS ${memoryPhysicalTable(table)} SCHEMALESS;`;
      await tracedQuery(
        { op: "schema", stage: "schema", storeId: "shared", table: memoryPhysicalTable(table), action: "define", sql },
        () => db.query(sql).requestTimeout(SCHEMA_TIMEOUT_MS).collect(),
      );
    }
    const ownerSchemaSql = `DEFINE TABLE IF NOT EXISTS ${MEMORY_PREFIX}owner SCHEMALESS;`;
    await tracedQuery(
      { op: "schema", stage: "schema", storeId: "shared", table: `${MEMORY_PREFIX}owner`, action: "define", sql: ownerSchemaSql },
      () => db.query(ownerSchemaSql).requestTimeout(SCHEMA_TIMEOUT_MS).collect(),
    );
    // ★ 多像共用同一批物理表：storeId 是每次查询的第一个过滤键。
    //   没有索引时每次查询都扫全部像的行；普通索引让查询引擎按 owner 收窄。
    //   best-effort：建索引失败（超时/资源不足）只记日志继续——它只是优化，
    //   不能因为它把记忆子系统整体卡死（重启后大表建索引 >15s 曾导致引导失败、聊天全哑）。
    for (const table of MEMORY_TABLES) {
      const storeIndexSql = `DEFINE INDEX IF NOT EXISTS ${memoryPhysicalTable(table).slice("pyg_".length)}_store_idx ON ${memoryPhysicalTable(table)} FIELDS storeId;`;
      try {
        await tracedQuery(
          { op: "schema", stage: "schema", storeId: "shared", table: memoryPhysicalTable(table), action: "define", sql: storeIndexSql },
          () => db.query(storeIndexSql).requestTimeout(SCHEMA_TIMEOUT_MS).collect(),
        );
      } catch (error) {
        logWarn("memory/surreal/schema-index", `${memoryPhysicalTable(table)} storeId 索引未建成（best-effort，跳过）：${(error as Error).message}`);
      }
    }
    const vectorIndexSql =
      `DEFINE INDEX IF NOT EXISTS ${MEMORY_VECTOR_INDEX} ON ${memoryPhysicalTable("memory_trace")} ` +
      `FIELDS data.embedding HNSW DIMENSION ${MEMORY_VECTOR_DIMENSION} DIST COSINE TYPE F32 EFC 150 M 12 M0 24;`;
    await tracedQuery(
      { op: "schema", stage: "schema", storeId: "shared", table: memoryPhysicalTable("memory_trace"), action: "define", sql: vectorIndexSql },
      () => db.query(vectorIndexSql).requestTimeout(SCHEMA_TIMEOUT_MS).collect(),
    );
    sharedClient = db;
    return db;
  } catch (error: unknown) {
    emitSurreal("surreal-connect", {
      ok: false, durationMs: Date.now() - startedAt, stage, storeId: "shared", error: errorSummary(error),
    });
    try { await db.close(); } catch (error) { logWarn("memory/surreal/close", error); }
    reportMemoryFailure(`connect/${stage}`, error);
    fail("unavailable", `SurrealDB connect/${stage} failed.`);
  }
}

/** Preserve the SDK's structured error kind instead of flattening everything to "unavailable". */
function mapMemoryFailure(stage: string, error: unknown): never {
  if (error instanceof SurrealMemoryError) throw error;
  reportMemoryFailure(stage, error);
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) {
    fail("transport", `SurrealDB memory ${stage} lost the HTTP connection to the database; retried automatically.`, error);
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") fail("timeout", `SurrealDB memory ${stage} timed out.`, error);
  if (name === "HttpConnectionError") fail("http", `SurrealDB memory ${stage} received an error response from the database.`, error);
  if (name === "NotAllowedError" || name === "AuthenticationError" || name === "AuthResolverError") {
    fail("auth", `SurrealDB memory ${stage} lost authentication; the next request signs in again.`, error);
  }
  fail("unavailable", `SurrealDB memory ${stage} failed.`, error);
}

export class SurrealMemoryRepository implements MemoryRepository {
  readonly storeId: string;
  readonly #options: RemoteSurrealOptions;

  constructor(options: RemoteSurrealOptions) {
    if (!isId(options.storeId)) fail("configuration", "SurrealDB memory requires an explicit owner storeId.");
    if (!options.url || !options.username || !options.password) {
      fail("configuration", "SurrealDB memory requires URL, username and password.");
    }
    this.storeId = options.storeId;
    this.#options = options;
  }

  #db(): Promise<Surreal> {
    return sharedMemoryClient(this.#options);
  }

  async load(): Promise<MemorySnapshot> {
    try {
      const db = await this.#db();
      return await loadSnapshot(db, this.storeId);
    }
    catch (error: unknown) {
      mapMemoryFailure("load", error);
    }
  }


  async getRevision(): Promise<number> {
    try {
      const db = await this.#db();
      return await readRevision(db, this.storeId);
    } catch (error: unknown) {
      mapMemoryFailure("revision", error);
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
      kinds: input.kinds ?? ["fact", "image"],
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
    let scopePrelude = "";
    if (input.scopeId) {
      params["scope"] = input.scopeId;
      params["canonical"] = CANONICAL_SCOPE_ID;
      const binding = memoryPhysicalTable("memory_binding");
      // ★ canonical scope（人格协议出厂记忆）对该人格所有会话可见。
      // ★ 绑定集合用 LET 预计算一次，再 IN $数组 —— 子查询嵌在 WHERE 里会被
      //   逐候选行重算：本地实测 300 候选 × 2 子查询 ≈ 2.3s（去掉后 0.25s），
      //   服务器数据量更大时检索被拖到 7s+，触发连接中断（fetch failed）。
      scopePrelude = `LET $visible = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical));`;
      scopeClause = input.includeLegacy
        ? `AND (sourceId IN $visible OR sourceId NOT IN $allBound)`
        : `AND sourceId IN $visible`;
      if (input.includeLegacy) {
        scopePrelude += ` LET $allBound = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid);`;
      }
    }
    const sql = `
      ${scopePrelude}
      SELECT sourceId, vector::distance::knn() AS distance
      FROM ${memoryPhysicalTable("memory_trace")}
      WHERE storeId = $sid
        AND data.embedding <|${limit}, ${MEMORY_SEARCH_EF}|> $q
        AND data.archivedAt == NULL
        AND data.supersededBy == NULL
        AND data.kind IN $kinds
        AND data.embeddingModel = $model
        AND array::len(data.embedding) = $dim
        ${sourceClause}
        ${timeClause}
        ${scopeClause}
      ORDER BY distance ASC
      LIMIT ${limit};
    `;
    try {
      const db = await this.#db();
      const results = await tracedQuery(
        { op: "read", stage: "search", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        lastStatementRows,
      );
      return resultHits(lastStatementResult(results));
    } catch (error: unknown) {
      mapMemoryFailure("search", error);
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
      LET $visible = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND data.scopeId = $scope);
      SELECT sourceId, vector::distance::knn() AS distance
      FROM ${memoryPhysicalTable("memory_trace")}
      WHERE storeId = $sid
        AND data.embedding <|${limit}, ${MEMORY_SEARCH_EF}|> $q
        AND data.kind = "fact"
        AND data.meta != NULL
        AND data.embeddingModel = $model
        AND array::len(data.embedding) = $dim
        AND sourceId IN $visible
        ${beforeClause}
        ${timeClause}
      ORDER BY distance ASC
      LIMIT ${limit};
    `;
    try {
      const db = await this.#db();
      const results = await tracedQuery(
        { op: "read", stage: "search-messages", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        lastStatementRows,
      );
      return resultHits(lastStatementResult(results));
    } catch (error: unknown) {
      mapMemoryFailure("search-messages", error);
    }
  }

  /**
   * 按 id 批量取 trace 记录（结果集以调用方传入的 id 数量为上界，绝不整表下载）。
   * visible 语义与 search 一致：scope 命中或 canonical；legacy 时允许无绑定的旧记录。
   */
  async fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]> {
    const db = await this.#db();
    try {
      if (ids.length === 0) return [];
      const params: Record<string, unknown> = {
        sid: this.storeId,
        ids: [...ids],
        scope: options.scopeId,
        canonical: CANONICAL_SCOPE_ID,
      };
      const legacyClause = options.includeLegacy
        ? ` OR sourceId NOT IN (SELECT VALUE sourceId FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid)`
        : "";
      const sql =
        `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND sourceId IN $ids AND (` +
        `sourceId IN (SELECT VALUE sourceId FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical))` +
        `${legacyClause}) LIMIT ${Math.min(ids.length, 500)};`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "fetch-traces", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => ({
        table: "memory_trace" as const,
        id: String((row as { sourceId: string }).sourceId),
        data: (row as { data: Record<string, unknown> }).data,
      }));
    } catch (error: unknown) {
      mapMemoryFailure("fetch-traces", error);
    }
  }

  /** 写路径去重：按文本+来源查已存在的 fact（LIMIT 1，不扫全表）。 */
  async findFactByText(text: string, source: string): Promise<string | null> {
    const db = await this.#db();
    try {
      const params = { sid: this.storeId, text, source };
      const sql =
        `SELECT sourceId FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.text = $text AND data.source = $source AND data.supersededBy = NULL AND data.archivedAt = NULL LIMIT 1;`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "find-fact", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      const row = (rows as Array<{ sourceId: string }> | undefined)?.[0];
      return row?.sourceId ?? null;
    } catch (error: unknown) {
      mapMemoryFailure("find-fact", error);
    }
  }

  /** 取一条 binding（写路径匹配已存在 fact 时补证据，结果恒为 1 行）。 */
  async getBinding(sourceId: string): Promise<Record<string, unknown> | null> {
    const db = await this.#db();
    try {
      const params = { sid: this.storeId, id: sourceId };
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid AND sourceId = $id LIMIT 1;`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "get-binding", storeId: this.storeId, table: memoryPhysicalTable("memory_binding"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      const row = (rows as Array<{ data: Record<string, unknown> }> | undefined)?.[0];
      return row?.data ?? null;
    } catch (error: unknown) {
      mapMemoryFailure("get-binding", error);
    }
  }

  /** 图一跳：与给定 id 集相邻的 relation（双向），可见性按 scope/canonical 过滤。 */
  async relatedIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRelation[]> {
    const db = await this.#db();
    try {
      if (ids.length === 0) return [];
      const params: Record<string, unknown> = { sid: this.storeId, ids: [...ids], scope: options.scopeId, canonical: CANONICAL_SCOPE_ID };
      const legacyClause = options.includeLegacy ? ` OR data.scopeId NOT IN [$scope, $canonical]` : "";
      const sql =
        `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_relation")} ` +
        `WHERE storeId = $sid AND (data.from IN $ids OR data.to IN $ids) AND (data.scopeId = $scope OR data.scopeId = $canonical${legacyClause}) LIMIT 500;`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "related", storeId: this.storeId, table: memoryPhysicalTable("memory_relation"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => (row as { data: Record<string, unknown> }).data as unknown as MemoryRelation);
    } catch (error: unknown) {
      mapMemoryFailure("related", error);
    }
  }

  /** 面板/行为层：按 importance 排序的 top 记忆（DB 端排序，LIMIT 有界）。 */
  async topFacts(options: { limit: number; sources: string[]; scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]> {
    const db = await this.#db();
    try {
      const params: Record<string, unknown> = {
        sid: this.storeId,
        scope: options.scopeId,
        canonical: CANONICAL_SCOPE_ID,
        sources: options.sources,
      };
      const legacyClause = options.includeLegacy
        ? ` OR sourceId NOT IN (SELECT VALUE sourceId FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid)`
        : "";
      const sql =
        `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.supersededBy = NULL AND data.archivedAt = NULL ` +
        `AND data.source IN $sources AND (` +
        `sourceId IN (SELECT VALUE sourceId FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical))` +
        `${legacyClause}) ORDER BY data.importance DESC LIMIT ${Math.max(1, Math.min(options.limit, 200))};`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "top-facts", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => ({
        table: "memory_trace" as const,
        id: String((row as { sourceId: string }).sourceId),
        data: (row as { data: Record<string, unknown> }).data,
      }));
    } catch (error: unknown) {
      mapMemoryFailure("top-facts", error);
    }
  }

  /** fact 总数（状态面板用；DB 端 COUNT，不上传行）。 */
  async factCount(): Promise<number> {
    const db = await this.#db();
    try {
      const params = { sid: this.storeId };
      const sql = `SELECT count() FROM ${memoryPhysicalTable("memory_trace")} WHERE storeId = $sid AND data.kind = 'fact' AND data.supersededBy = NULL AND data.archivedAt = NULL GROUP ALL;`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "fact-count", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      return Number((rows as Array<{ count: number }>)?.[0]?.count ?? 0);
    } catch (error: unknown) {
      mapMemoryFailure("fact-count", error);
    }
  }

  /** 遗忘候选（轻字段投影，结果以时间为界，不上传向量/全文）。 */
  async forgetCandidates(now: number, lookbackSec: number): Promise<Array<{ id: string; strength: number; stability: number; updatedAt: number; source: string }>> {
    const db = await this.#db();
    try {
      const params = { sid: this.storeId, cutoff: now - lookbackSec };
      const sql =
        `SELECT sourceId, data.strength, data.stability, data.updatedAt, data.source FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.source != 'canonical' ` +
        `AND data.archivedAt = NULL AND data.supersededBy = NULL AND data.updatedAt < $cutoff LIMIT 2000;`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "forget-candidates", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => {
        const r = row as Record<string, unknown>;
        const d = r["data"] as Record<string, unknown>;
        return {
          id: String(r["sourceId"]),
          strength: Number(d["strength"] ?? 0),
          stability: Number(d["stability"] ?? 30),
          updatedAt: Number(d["updatedAt"] ?? 0),
          source: String(d["source"] ?? ""),
        };
      });
    } catch (error: unknown) {
      mapMemoryFailure("forget-candidates", error);
    }
  }

  /** 缺向量的 fact 批次（远程补算用；LIMIT 有界，不整表下载）。 */
  /** 向量写回（后台补算用）：只更新 embedding/embeddingModel 字段，批量 UPDATE。 */
  async writeEmbeddings(entries: Array<{ id: string; vector: number[]; model: string }>): Promise<void> {
    if (entries.length === 0) return;
    const db = await this.#db();
    // ★ 向量 JSON ≈30KB/条：200 条/RPC = 6MB 单请求，512m 库易内存尖峰；32 条 ≈ 1MB。
    const EMBED_WRITE_BATCH = 32;
    for (let start = 0; start < entries.length; start += EMBED_WRITE_BATCH) {
      const batch = entries.slice(start, start + EMBED_WRITE_BATCH);
      const statements: string[] = [];
      const params: Record<string, unknown> = { sid: this.storeId };
      batch.forEach((entry, j) => {
        statements.push(
          `UPDATE ${memoryPhysicalTable("memory_trace")} SET ` +
          `data.embedding = $vec${j}, data.embeddingModel = $model${j} ` +
          `WHERE storeId = $sid AND sourceId = $id${j};`,
        );
        params[`vec${j}`] = entry.vector;
        params[`model${j}`] = entry.model;
        params[`id${j}`] = entry.id;
      });
      await tracedQuery(
        { op: "write", stage: "embed-backfill", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "upsert", index: start, total: entries.length, sql: `${statements[0] ?? ""}\n…（本批 ${statements.length} 条 UPDATE）`, paramCount: Object.keys(params).length },
        () => db.query(statements.join("\n"), params).requestTimeout(bulkTimeoutMs()).retry(RETRY_WRITE).collect(),
        firstStatementRows,
      );
    }
  }

  /** 清空 owner 全部记录 + revision（运维用；逐表 DELETE WHERE storeId=$sid）。 */
  async wipeAll(onProgress?: (step: string) => void): Promise<void> {
    const db = await this.#db();
    const params = { sid: this.storeId };
    for (const table of MEMORY_TABLES) {
      const sql = `DELETE FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid;`;
      await tracedQuery(
        { op: "write", stage: "wipe", storeId: this.storeId, table: memoryPhysicalTable(table), action: "delete", sql, params },
        () => db.query(sql, params).requestTimeout(bulkTimeoutMs()).retry(RETRY_WRITE).collect(),
        firstStatementRows,
      );
      onProgress?.(`  已清空表 ${table}（store=${this.storeId}）`);
    }
    const ownerSql = `DELETE FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`;
    await tracedQuery(
      { op: "write", stage: "wipe", storeId: this.storeId, table: `${MEMORY_PREFIX}owner`, action: "delete", sql: ownerSql, params },
      () => db.query(ownerSql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_WRITE).collect(),
      firstStatementRows,
    );
    logWarn("memory/wipe", `已清空 ${this.storeId}`);
  }

  async unembeddedBatch(limit: number): Promise<Array<{ id: string; text: string }>> {
    const db = await this.#db();
    try {
      const params = { sid: this.storeId };
      const sql =
        `SELECT sourceId, data.text FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.archivedAt = NULL AND data.supersededBy = NULL ` +
        `AND (data.embedding = NULL OR data.embeddingModel = NULL) LIMIT ${Math.max(1, Math.min(limit, 500))};`;
      const [rows] = await tracedQuery(
        { op: "read", stage: "unembedded", storeId: this.storeId, table: memoryPhysicalTable("memory_trace"), action: "select", sql, params },
        () => db.query(sql, params).requestTimeout(QUERY_TIMEOUT_MS).retry(RETRY_READ).collect(),
        firstStatementRows,
      );
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => {
        const r = row as Record<string, unknown>;
        const d = r["data"] as Record<string, unknown>;
        return { id: String(r["sourceId"]), text: String(d["text"] ?? "") };
      });
    } catch (error: unknown) {
      mapMemoryFailure("unembedded", error);
    }
  }

  async commit(input: MemoryCommit): Promise<number> {
    const db = await this.#db();
    try {
      return await commitChanges(db, this.storeId, input);
    } catch (error: unknown) {
      // Every statement here is an idempotent UPSERT/DELETE keyed by (storeId, sourceId),
      // and the owner revision is only bumped after all changes succeed, so the official
      // `.retry()` already replayed transient connection failures safely inside
      // commitChanges. What reaches this point failed for a non-transient reason: the
      // caller must reload/reconcile before further writes.
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("commit", error);
    }
  }

  /** 批量写入：多条语句合并进少量 RPC（导入/重建上千条记录时逐条 commit 要几十分钟）。 */
  async commitBulk(input: MemoryCommit): Promise<number> {
    const db = await this.#db();
    try {
      return await commitBulkChanges(db, this.storeId, input);
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("commitBulk", error);
    }
  }
}

export function resolveRemoteOptions(storeId: string, env: NodeJS.ProcessEnv): RemoteSurrealOptions {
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
