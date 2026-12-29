/**
 * Authoritative memory repository backed by a standalone SurrealDB server.
 *
 * ★ 官方纪律（用户 2026-12-28 定稿）：数据库只用官方 SDK 与官方 SurrealQL。
 *   - 每进程一个 Surreal 客户端（官方长连接模式）；
 *   - connect 只带官方选项：authentication resolver（按请求重签）+ requestTimeout；
 *   - 所有操作 = 纯 db.query(SurrealQL)，官方参数绑定；
 *   - **没有任何**自造重试/超时包装/恢复循环/客户端丢弃/错误分类重放——
 *     失败即抛错 + 写 errors.log（全链路纪律），由调用方决定；
 *   - 批量写入 = 官方 SurrealQL 多语句脚本一次 db.query 执行（SDK 无 bulk API）。
 */
import { Surreal } from "surrealdb";
import { isTestMode } from "../../shared/paths.ts";
import { errorSummary, logError, logWarn } from "../../shared/log.ts";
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
/** HNSW 查询束宽（官方 KNN 的 EF 参数）。 */
const MEMORY_SEARCH_EF = 64;

export type SurrealMemoryErrorCode = "configuration" | "record" | "conflict" | "unavailable" | "schema" | "transport" | "timeout" | "http" | "protocol" | "statement" | "auth";

export function memoryPhysicalTable(table: MemoryTable): string { return MEMORY_PREFIX + table.slice("memory_".length); }

const NS = "pygmalion";
const DB = "memory";

/** 单次 db.query 里合并的语句条数（官方脚本执行；SDK 无 bulk API，逐条调用要几十分钟）。 */
const BULK_BATCH = 500;
/** 快照导出分页大小（官方 SELECT LIMIT/START 分页，防整表一次拉取）。 */
const SNAPSHOT_PAGE_SIZE = 500;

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

/** 错误上报：errors.log 全链路（stack + code + causes），再按类别转成带类型的异常。 */
function mapMemoryFailure(stage: string, error: unknown): never {
  if (error instanceof SurrealMemoryError) throw error;
  logError(`memory/SurrealDB/${stage}`, error);
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") fail("timeout", `SurrealDB memory ${stage} timed out.`, error);
  if (name === "NotAllowedError" || name === "AuthenticationError" || name === "AuthResolverError") {
    fail("auth", `SurrealDB memory ${stage} lost authentication.`, error);
  }
  fail("unavailable", `SurrealDB memory ${stage} failed.`, error);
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

interface RemoteSurrealOptions extends SharedConnectionOptions {
  storeId: string;
}

let sharedClient: Surreal | null = null;
let sharedConnect: Promise<Surreal> | null = null;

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
  const startedAt = Date.now();
  try {
    // SDK 官方事件：把 SDK 层的失败（传输/重连等）写进 errors.log，不留无声故障。
    db.subscribe("error", (error: unknown) => logError("memory/SurrealDB/sdk", error));
    // 官方长连接姿势：connect 带 authentication resolver（按请求重签，官方自愈）
    // 与 requestTimeout（官方查询超时）。SDK 负责重连与会话续期。
    const credentials = {
      namespace: options.namespace,
      database: options.database,
      username: options.username,
      password: options.password,
    };
    // 官方默认：不设 requestTimeout —— 15s 超时在慢机器上会 abort 查询并顺带
    // 掐断 WebSocket（服务器日志：TimeoutError code23 → 5s 后 UnexpectedConnectionError
    // → CallTerminatedError → 重连循环）。查询慢就让查询跑完，不人为断连。
    await db.connect(options.url, {
      namespace: options.namespace,
      database: options.database,
      authentication: {
        resolve: () => credentials,
        when: "request",
        cache: "until-expiry",
      },
    });
    await ensureSchema(db);
    sharedClient = db;
    logWarn("memory/surreal/connect", `connected in ${Date.now() - startedAt}ms`);
    return db;
  } catch (error: unknown) {
    logError("memory/SurrealDB/connect", error);
    try { await db.close(); } catch (closeError) { logWarn("memory/surreal/close", closeError); }
    fail("unavailable", `SurrealDB connect failed: ${errorSummary(error)}`, error);
  }
}

/** 官方 DDL：表与索引幂等定义（DEFINE ... IF NOT EXISTS）。 */
async function ensureSchema(db: Surreal): Promise<void> {
  for (const table of MEMORY_TABLES) {
    await db.query(`DEFINE TABLE IF NOT EXISTS ${memoryPhysicalTable(table)} SCHEMALESS;`);
  }
  await db.query(`DEFINE TABLE IF NOT EXISTS ${MEMORY_PREFIX}owner SCHEMALESS;`);
  for (const table of MEMORY_TABLES) {
    // storeId 索引是查询收窄的关键（多像共用物理表）
    try {
      await db.query(`DEFINE INDEX IF NOT EXISTS ${memoryPhysicalTable(table).slice("pyg_".length)}_store_idx ON ${memoryPhysicalTable(table)} FIELDS storeId;`);
    } catch (error) {
      logWarn("memory/surreal/schema-index", error);
    }
  }
  // ★ 字段索引（官方 DDL）：没有它们，top-facts 的 ORDER BY data.importance 和
  //   回填的 WHERE data.embeddingModel = NULL 每次全表读完整 data（含 30KB 向量）
  //   再排序/过滤 —— 服务器实测一条 state 轮询吃满 CPU（2026-12-29）。
  for (const [name, fields] of [
    ["trace_importance_idx", "data.importance"],
    ["trace_embedding_model_idx", "data.embeddingModel"],
    ["trace_kind_idx", "data.kind"],
  ] as const) {
    try {
      await db.query(`DEFINE INDEX IF NOT EXISTS ${name} ON ${memoryPhysicalTable("memory_trace")} FIELDS ${fields};`);
    } catch (error) {
      logWarn("memory/surreal/schema-index", error);
    }
  }
  await db.query(
    `DEFINE INDEX IF NOT EXISTS ${MEMORY_VECTOR_INDEX} ON ${memoryPhysicalTable("memory_trace")} ` +
    `FIELDS data.embedding HNSW DIMENSION ${MEMORY_VECTOR_DIMENSION} DIST COSINE TYPE F32 EFC 150 M 12 M0 24;`,
  );
}

// ------------------------------------------------------------ 结果解析（官方返回值的读取）

function lastStatementResult(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value[value.length - 1];
}

/** 官方 KNN（vector::distance::knn()）返回的 {sourceId, distance} 行 → 命中列表。 */
function resultHits(rows: unknown): MemorySearchHit[] {
  if (!Array.isArray(rows)) return [];
  const hits: MemorySearchHit[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const distance = Number(row["distance"]);
    if (!Number.isFinite(distance)) continue;
    hits.push({ id: String(row["sourceId"]), distance });
  }
  return hits;
}

// ------------------------------------------------------------ 只读快照

async function loadSnapshot(db: Surreal, storeId: string): Promise<MemorySnapshot> {
  const [owners] = await db.query(`SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: storeId });
  const ownerRows = Array.isArray(owners) ? owners as Array<{ data?: unknown }> : [];
  const owner = ownerRows[0];
  const revision = owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
  const records: MemoryRecord[] = [];
  for (const table of MEMORY_TABLES) {
    for (let start = 0; ; start += SNAPSHOT_PAGE_SIZE) {
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid LIMIT ${SNAPSHOT_PAGE_SIZE} START ${start};`;
      const [rows] = await db.query(sql, { sid: storeId });
      const page = Array.isArray(rows) ? rows as Array<{ sourceId: string; data: Record<string, unknown> }> : [];
      for (const row of page) records.push({ table, id: row.sourceId, data: row.data });
      if (page.length < SNAPSHOT_PAGE_SIZE) break;
    }
  }
  return { revision, records };
}

async function readRevision(db: Surreal, storeId: string): Promise<number> {
  const [owners] = await db.query(`SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: storeId });
  const ownerRows = Array.isArray(owners) ? owners as Array<{ data?: unknown }> : [];
  const owner = ownerRows[0];
  return owner && isObject(owner.data) ? Number((owner.data as Record<string, unknown>).revision ?? 0) : 0;
}

// ------------------------------------------------------------ 批量提交（官方脚本执行）

async function commitBulkChanges(db: Surreal, storeId: string, input: MemoryCommit): Promise<number> {
  for (let start = 0; start < input.changes.length; start += BULK_BATCH) {
    const batch = input.changes.slice(start, start + BULK_BATCH);
    const statements: string[] = [];
    const params: Record<string, unknown> = { sid: storeId };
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
    await db.query(statements.join("\n"), params);
  }
  const ownerSql = `UPSERT ${MEMORY_PREFIX}owner CONTENT { storeId: $sid, data: { revision: $rev } } WHERE storeId = $sid;`;
  await db.query(ownerSql, { sid: storeId, rev: input.expectedRevision + 1 });
  return input.expectedRevision + 1;
}

// ------------------------------------------------------------ 仓库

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
    }
    catch (error: unknown) {
      mapMemoryFailure("revision", error);
    }
  }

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
      // 绑定集合 LET 预计算一次再 IN $数组（子查询逐行重算会把检索拖到秒级）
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
      const results = await db.query(sql, params);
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
      const results = await db.query(sql, params);
      return resultHits(lastStatementResult(results));
    } catch (error: unknown) {
      mapMemoryFailure("search-messages", error);
    }
  }

  /**
   * 按 id 批量取 trace 记录（结果集以传入 id 数量为上界，绝不整表下载）。
   * visible 语义与 search 一致：scope 命中或 canonical；legacy 时允许无绑定的旧记录。
   */
  async fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]> {
    try {
      if (ids.length === 0) return [];
      const db = await this.#db();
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
      const [rows] = await db.query(sql, params);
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

  async findFactByText(text: string, source: string): Promise<string | null> {
    try {
      const db = await this.#db();
      const sql =
        `SELECT sourceId FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.text = $text AND data.source = $source AND data.supersededBy = NULL AND data.archivedAt = NULL LIMIT 1;`;
      const [rows] = await db.query(sql, { sid: this.storeId, text, source });
      const row = (rows as Array<{ sourceId: string }> | undefined)?.[0];
      return row?.sourceId ?? null;
    } catch (error: unknown) {
      mapMemoryFailure("find-fact", error);
    }
  }

  /** 取一条 binding（写路径匹配已存在 fact 时补证据，结果恒为 1 行）。 */
  async getBinding(sourceId: string): Promise<Record<string, unknown> | null> {
    try {
      const db = await this.#db();
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid AND sourceId = $id LIMIT 1;`;
      const [rows] = await db.query(sql, { sid: this.storeId, id: sourceId });
      const row = (rows as Array<{ data: Record<string, unknown> }> | undefined)?.[0];
      return row?.data ?? null;
    } catch (error: unknown) {
      mapMemoryFailure("get-binding", error);
    }
  }

  /** 图一跳：与给定 id 集相邻的 relation（双向），可见性按 scope/canonical 过滤。 */
  async relatedIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRelation[]> {
    try {
      if (ids.length === 0) return [];
      const db = await this.#db();
      const params: Record<string, unknown> = { sid: this.storeId, ids: [...ids], scope: options.scopeId, canonical: CANONICAL_SCOPE_ID };
      const legacyClause = options.includeLegacy ? ` OR data.scopeId NOT IN [$scope, $canonical]` : "";
      const sql =
        `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_relation")} ` +
        `WHERE storeId = $sid AND (data.from IN $ids OR data.to IN $ids) AND (data.scopeId = $scope OR data.scopeId = $canonical${legacyClause}) LIMIT 500;`;
      const [rows] = await db.query(sql, params);
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => (row as { data: Record<string, unknown> }).data as unknown as MemoryRelation);
    } catch (error: unknown) {
      mapMemoryFailure("related", error);
    }
  }

  /** 面板/行为层：按 importance 排序的 top 记忆（DB 端排序，LIMIT 有界）。 */
  async topFacts(options: { limit: number; sources: string[]; scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]> {
    try {
      const db = await this.#db();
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
      const [rows] = await db.query(sql, params);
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
    try {
      const db = await this.#db();
      const sql = `SELECT count() FROM ${memoryPhysicalTable("memory_trace")} WHERE storeId = $sid AND data.kind = 'fact' AND data.supersededBy = NULL AND data.archivedAt = NULL GROUP ALL;`;
      const [rows] = await db.query(sql, { sid: this.storeId });
      return Number((rows as Array<{ count: number }>)?.[0]?.count ?? 0);
    } catch (error: unknown) {
      mapMemoryFailure("fact-count", error);
    }
  }

  /** 遗忘候选（轻字段投影，结果以时间为界，不上传向量/全文）。 */
  async forgetCandidates(now: number, lookbackSec: number): Promise<Array<{ id: string; strength: number; stability: number; updatedAt: number; source: string }>> {
    try {
      const db = await this.#db();
      const sql =
        `SELECT sourceId, data.strength, data.stability, data.updatedAt, data.source FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.source != 'canonical' ` +
        `AND data.archivedAt = NULL AND data.supersededBy = NULL AND data.updatedAt < $cutoff LIMIT 2000;`;
      const [rows] = await db.query(sql, { sid: this.storeId, cutoff: now - lookbackSec });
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

  /** 向量写回（后台补算用）：只更新 embedding/embeddingModel 字段（官方脚本执行）。 */
  async writeEmbeddings(entries: Array<{ id: string; vector: number[]; model: string }>): Promise<void> {
    if (entries.length === 0) return;
    try {
      const db = await this.#db();
      const EMBED_WRITE_BATCH = 32; // 向量 JSON ≈30KB/条，小批避免单脚本过大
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
        await db.query(statements.join("\n"), params);
      }
    } catch (error: unknown) {
      mapMemoryFailure("embed-backfill", error);
    }
  }

  /** 清空 owner 全部记录 + revision（运维用；逐表官方 DELETE）。 */
  async wipeAll(onProgress?: (step: string) => void): Promise<void> {
    try {
      const db = await this.#db();
      const params = { sid: this.storeId };
      for (const table of MEMORY_TABLES) {
        await db.query(`DELETE FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid;`, params);
        onProgress?.(`  已清空表 ${table}（store=${this.storeId}）`);
      }
      await db.query(`DELETE FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, params);
      logWarn("memory/wipe", `已清空 ${this.storeId}`);
    } catch (error: unknown) {
      mapMemoryFailure("wipe", error);
    }
  }

  async unembeddedBatch(limit: number): Promise<Array<{ id: string; text: string }>> {
    try {
      const db = await this.#db();
      const sql =
        `SELECT sourceId, data.text FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.archivedAt = NULL AND data.supersededBy = NULL ` +
        `AND (data.embedding = NULL OR data.embeddingModel = NULL) LIMIT ${Math.max(1, Math.min(limit, 500))};`;
      const [rows] = await db.query(sql, { sid: this.storeId });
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
    try {
      const db = await this.#db();
      return await commitBulkChanges(db, this.storeId, input);
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("commit", error);
    }
  }

  /** 批量写入：官方 SurrealQL 多语句脚本（SDK 无 bulk API，逐条调用要几十分钟）。 */
  async commitBulk(input: MemoryCommit): Promise<number> {
    try {
      const db = await this.#db();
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
