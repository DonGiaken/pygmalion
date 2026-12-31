/**
 * Authoritative memory repository backed by a standalone SurrealDB server.
 *
 * ★ 官方纪律（用户 2026-12-28 定稿）：数据库只用官方 SDK 与官方 SurrealQL。
 *   - 每进程一个 Surreal 客户端（官方长连接模式），connect 只连一次、失败即抛
 *     （写 errors.log，由调用方/进程监督者决定），连接建立后重连与续期交给
 *     SDK（官方 authentication resolver，按请求重签自愈）；
 *   - 所有操作 = 纯 db.query(SurrealQL)，官方参数绑定；
 *   - **没有任何**自造重试/超时包装/恢复循环/客户端丢弃/错误分类重放——
 *     失败即抛错 + 写 errors.log（全链路纪律），由调用方决定；
 *   - 批量写入 = 官方 SurrealQL 多语句脚本一次 db.query 执行（SDK 无 bulk API）；
 *   - schema 不归应用管：表/索引 DDL 在 deploy/memory-schema.surql，由部署脚本
 *     经官方 CLI 一次性执行（deploy/memory-init.sh），应用 connect 只做纯连接。
 */
import { Surreal } from "surrealdb";
import { isTestMode } from "../../shared/paths.ts";
import { errorSummary, logError, logWarn } from "../../shared/log.ts";
import {
  CANONICAL_SCOPE_ID, MEMORY_TABLES, MemoryConflictError, isId, isObject,
  memoryStoreId, testMemoryRepository,
  type MemoryChange, type MemoryCommit, type MemoryRecord, type MemoryMessageSearchInput,
  type MemoryRepository, type MemorySearchHit, type MemorySearchInput,
  type MemorySnapshot, type MemoryTable,
} from "./repository.ts";
import type { MemoryRelation } from "./model.ts";

export const MEMORY_SCHEMA = "pygmalion-memory-authoritative-v1";
export const MEMORY_PREFIX = "pyg_memory_v1_";
/** HNSW 查询束宽（官方 KNN 的 EF 参数）。 */
const MEMORY_SEARCH_EF = 64;

export type SurrealMemoryErrorCode = "configuration" | "record" | "conflict" | "unavailable" | "schema" | "transport" | "timeout" | "http" | "protocol" | "statement" | "auth";

export function memoryPhysicalTable(table: MemoryTable): string { return MEMORY_PREFIX + table.slice("memory_".length); }

const NS = "pygmalion";
const DB = "memory";

/** 单次 db.query 里合并的语句条数上限（官方脚本执行；SDK 无 bulk API，逐条调用要几十分钟）。 */
const BULK_BATCH = 500;
/** 单次 db.query 请求体上限（≈4MB）：向量记录 ≈30KB/条，500 条 = 15MB 会把 512m 库容器打爆；
 *  按序列化字节数分批，保证任何单次脚本的 payload 有界（写路径批量纪律）。 */
const BULK_BATCH_BYTES = 4 * 1024 * 1024;
/** 快照加载分页大小（官方 keyset 分页：ORDER BY sourceId + 游标，防整表一次拉取）。 */
const SNAPSHOT_PAGE_SIZE = 500;

/** 数据库操作的有界等待上限（超时即失败给调用方，绝不无限挂起）。 */
const DB_READ_TIMEOUT_MS = 20_000;
const DB_WRITE_TIMEOUT_MS = 90_000;
const DB_TOOL_TIMEOUT_MS = 120_000;

/**
 * 有界等待：操作在超时内没返回就立刻给调用方一个带类型的 timeout 错误。
 * ★ 只"限时不中止"：官方 requestTimeout 会 abort 查询并顺带掐断 WebSocket
 *   （历史事故），这里不碰底层请求——超时后若查询后来完成，其结果被丢弃，
 *   连接保持健康，SDK 照常重连/续期。调用方据此降级，服务整体不受影响。
 */
async function bounded<T>(stage: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      logWarn("memory/SurrealDB/timeout", `${stage} 超过 ${timeoutMs}ms 未完成，按失败处理（底层请求未被中止）`);
      reject(new SurrealMemoryError("timeout", `SurrealDB memory ${stage} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

/** The one client every repository uses. Connect happens once per process;
 *  on failure the error is thrown and logged — no self-made reconnect/retry loop.
 *  ★ 但失败不得被永久缓存：数据库重启后（服务已恢复），下一次调用重新尝试连接；
 *    重试由调用方决定（有界等待兜底），不是自造重连循环。
 *  After a successful connect the SDK (with the official authentication resolver)
 *  owns reconnection and session renewal. */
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
    sharedClient = db;
    logWarn("memory/surreal/connect", `connected in ${Date.now() - startedAt}ms`);
    return db;
  } catch (error: unknown) {
    logError("memory/SurrealDB/connect", error);
    try { await db.close(); } catch (closeError) { logWarn("memory/surreal/close", closeError); }
    fail("unavailable", `SurrealDB connect failed: ${errorSummary(error)}`, error);
  }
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
    // ★ 官方 keyset 分页（sourceId > 游标 ORDER BY sourceId，走 (storeId, sourceId) 组合索引）：
    //   OFFSET（LIMIT/START）每页从集合开头重扫，页数越多扫得越深，且每次都要数据库端
    //   物化排序整店记录 —— 服务器实测整表拉取把 512m 容器打到 OOM 重启。
    //   快照语义：分页期间新写入的 sourceId 若落在已读游标之前会漏读（与旧 OFFSET 相同）。
    let cursor = "";
    for (;;) {
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable(table)} WHERE storeId = $sid AND sourceId > $cursor ORDER BY sourceId LIMIT ${SNAPSHOT_PAGE_SIZE};`;
      const [rows] = await db.query(sql, { sid: storeId, cursor });
      const page = Array.isArray(rows) ? rows as Array<{ sourceId: string; data: Record<string, unknown> }> : [];
      for (const row of page) records.push({ table, id: row.sourceId, data: row.data });
      if (page.length < SNAPSHOT_PAGE_SIZE) break;
      cursor = page[page.length - 1]!.sourceId;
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

/**
 * 官方 CAS：owner revision 条件更新（与内存仓库同款乐观锁）。
 * 之前直接 UPSERT 覆盖 revision，多进程/多窗口并发写同一 owner 时静默互相覆盖；
 * 现在 UPDATE 只命中 revision 相符的行，0 行受影响 = 并发写者已推进（或首次提交
 * 尚无 owner 行，此时确认无行后 INSERT）→ 抛 MemoryConflictError 走重载重试路径。
 */
async function bumpOwnerRevision(db: Surreal, storeId: string, expectedRevision: number): Promise<void> {
  const rev = expectedRevision + 1;
  const [updated] = await db.query(
    `UPDATE ${MEMORY_PREFIX}owner SET data.revision = $rev WHERE storeId = $sid AND (data.revision = $expected OR (data.revision = NULL AND $expected = 0));`,
    { sid: storeId, rev, expected: expectedRevision },
  );
  if (Array.isArray(updated) && updated.length > 0) return;
  const [owners] = await db.query(`SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: storeId });
  if (Array.isArray(owners) && owners.length > 0) throw new MemoryConflictError();
  // 首次提交：owner 行还不存在（revision 0 → 1）。
  await db.query(`INSERT INTO ${MEMORY_PREFIX}owner { storeId: $sid, data: { revision: $rev } };`, { sid: storeId, rev });
}

/**
 * CAS 先校验：revision 已过期就不落任何数据。
 * ★ 此前"先写数据、后查 CAS"——冲突时并发写者的内容已被覆盖，重试变成
 *   整条内容 last-writer-wins（working-global、binding.evidenceIds 丢更新）。
 *   先校验（读一次）+ 写后条件 UPDATE（原子兜底）双保险。
 */
async function checkOwnerRevision(db: Surreal, storeId: string, expectedRevision: number): Promise<void> {
  const [owners] = await db.query(`SELECT data FROM ${MEMORY_PREFIX}owner WHERE storeId = $sid;`, { sid: storeId });
  const rows = Array.isArray(owners) ? owners as Array<{ data?: unknown }> : [];
  const current = rows.length === 0
    ? 0
    : Number((rows[0]!.data as Record<string, unknown> | undefined)?.["revision"] ?? 0);
  if (current !== expectedRevision) throw new MemoryConflictError();
}

/**
 * 事务内 CAS 尾段：与数据语句同处一个 BEGIN TRANSACTION 里——
 * revision 条件 UPDATE 命中 0 行且期望 >0 时 THROW，整个事务回滚
 * （"CAS 先校验后写"仍有窗口：校验与写是两条独立 query；本地实测
 * 同脚本多语句非事务、THROW 才回滚，事务化后窗口关闭）。
 * 期望 =0 且无 owner 行（首次提交）时 INSERT 建行。
 */
function casTransactionTail(): string {
  return `LET $affected = UPDATE ${MEMORY_PREFIX}owner SET data.revision = $rev WHERE storeId = $sid AND (data.revision = $expected OR (data.revision = NULL AND $expected = 0));
IF array::len($affected) = 0 AND $expected > 0 { THROW "PYG_CAS_CONFLICT"; };
IF array::len($affected) = 0 AND $expected = 0 { INSERT INTO ${MEMORY_PREFIX}owner { storeId: $sid, data: { revision: $rev } }; };`;
}

/** THROW 标记转 MemoryConflictError（事务里 THROW 是普通错误，调用方靠类型走重试路径）。 */
function asConflictIfCas(error: unknown): never {
  if (error instanceof Error && error.message.includes("PYG_CAS_CONFLICT")) {
    throw new MemoryConflictError();
  }
  throw error;
}

// ------------------------------------------------------------ 批量提交（官方脚本执行）

async function commitBulkChanges(db: Surreal, storeId: string, input: MemoryCommit): Promise<number> {
  // 廉价提前拒绝：revision 已过期就根本不动笔（事务 CAS 是最终防线）。
  await checkOwnerRevision(db, storeId, input.expectedRevision);
  // 按「条数 × payload 字节数」切批：500 条无向量小记录没问题，但向量记录 30KB/条，
  // 500 条 = 15MB 单脚本，会把 512m 库容器打爆（导入 9217 条含向量记录的事故同款）。
  const batches: Array<typeof input.changes> = [];
  let current: typeof input.changes = [];
  let currentBytes = 0;
  for (const change of input.changes) {
    const bytes = change.data === null ? 0 : JSON.stringify(change.data).length;
    if (current.length > 0 && (current.length >= BULK_BATCH || currentBytes + bytes > BULK_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(change);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  const rev = input.expectedRevision + 1;
  if (batches.length === 0) {
    await bumpOwnerRevision(db, storeId, input.expectedRevision);
    return rev;
  }
  for (let bi = 0; bi < batches.length; bi++) {
    const batch = batches[bi]!;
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
    if (bi === 0) {
      // ★ 第一批：数据与 CAS 同事务——revision 条件 UPDATE 失败即 THROW，
      //   整个事务（含已执行的数据语句）回滚，并发写者的内容绝不被覆盖。
      statements.unshift("BEGIN TRANSACTION;");
      statements.push(casTransactionTail());
      statements.push("COMMIT TRANSACTION;");
      params["rev"] = rev;
      params["expected"] = input.expectedRevision;
      try {
        await db.query(statements.join("\n"), params);
      } catch (error) {
        asConflictIfCas(error);
      }
    } else {
      // 后续批：revision 已在第一批事务内 bump；纯数据脚本（幂等，重试安全）。
      await db.query(statements.join("\n"), params);
    }
  }
  return rev;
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
    return bounded("load", DB_TOOL_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      return await loadSnapshot(db, this.storeId);
    }
    catch (error: unknown) {
      mapMemoryFailure("load", error);
    }
    });
  }

  async getRevision(): Promise<number> {
    return bounded("revision", DB_READ_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      return await readRevision(db, this.storeId);
    }
    catch (error: unknown) {
      mapMemoryFailure("revision", error);
    }
    });
  }

  async search(input: MemorySearchInput): Promise<MemorySearchHit[]> {
    return bounded("search", DB_READ_TIMEOUT_MS, async () => {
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
        AND data.embedding <|${limit}, ${Math.max(MEMORY_SEARCH_EF, limit)}|> $q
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
    });
  }

  /** HNSW KNN over raw chat-message memories, used by the recall tool. */
  async searchMessages(input: MemoryMessageSearchInput): Promise<MemorySearchHit[]> {
    return bounded("search-messages", DB_READ_TIMEOUT_MS, async () => {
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
        AND data.embedding <|${limit}, ${Math.max(MEMORY_SEARCH_EF, limit)}|> $q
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
    });
  }

  /**
   * 按 id 批量取 trace 记录（结果集以传入 id 数量为上界，绝不整表下载）。
   * visible 语义与 search 一致：scope 命中或 canonical；legacy 时允许无绑定的旧记录。
   * ★ ids 超过 500 时按 500 分块查询拼接——此前 LIMIT 500 会静默截断多余命中
   *   （联想扩散候选可达 1000，丢一半）；绑定集合 LET 预计算一次/块（替代旧的行内子查询）。 */
  async fetchTracesByIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]> {
    return bounded("fetch-traces", DB_READ_TIMEOUT_MS, async () => {
    try {
      if (ids.length === 0) return [];
      const db = await this.#db();
      const binding = memoryPhysicalTable("memory_binding");
      const params: Record<string, unknown> = {
        sid: this.storeId,
        scope: options.scopeId,
        canonical: CANONICAL_SCOPE_ID,
      };
      const prelude = options.includeLegacy
        ? `LET $visible = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical)); LET $allBound = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid);`
        : `LET $visible = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical));`;
      const visibleClause = options.includeLegacy
        ? `AND (sourceId IN $visible OR sourceId NOT IN $allBound)`
        : `AND sourceId IN $visible`;
      const records: MemoryRecord[] = [];
      for (let i = 0; i < ids.length; i += SNAPSHOT_PAGE_SIZE) {
        const chunk = ids.slice(i, i + SNAPSHOT_PAGE_SIZE);
        const sql =
          `${prelude} ` +
          `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_trace")} ` +
          `WHERE storeId = $sid AND sourceId IN $ids ${visibleClause} LIMIT ${chunk.length};`;
        const results = await db.query(sql, { ...params, ids: chunk });
        const rows = lastStatementResult(results);
        if (!Array.isArray(rows)) continue;
        for (const row of rows as Array<{ sourceId: string; data: Record<string, unknown> }>) {
          records.push({
            table: "memory_trace" as const,
            id: String(row.sourceId),
            data: row.data,
          });
        }
      }
      return records;
    } catch (error: unknown) {
      mapMemoryFailure("fetch-traces", error);
    }
    });
  }

  /** 写路径去重（批量版）：一次回查 text∈$texts 的全部活跃 fact，替代逐条 findFactByText 的 N+1。
   *  结果上界 = texts 数 × 2（容忍个别重复文本；调用方按 (text,source) 首个命中为准）。 */
  async matchFactsByTexts(texts: readonly string[], source: string): Promise<Array<{ id: string; text: string; source: string }>> {
    return bounded("match-facts", DB_READ_TIMEOUT_MS, async () => {
    try {
      if (texts.length === 0) return [];
      const db = await this.#db();
      const sql =
        `SELECT sourceId, data.text, data.source FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.text IN $texts AND data.source = $source ` +
        `AND data.supersededBy = NULL AND data.archivedAt = NULL LIMIT ${Math.min(texts.length * 2, 1000)};`;
      const [rows] = await db.query(sql, { sid: this.storeId, texts: [...texts], source });
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => {
        const r = row as { sourceId: string; data: Record<string, unknown> };
        return { id: String(r.sourceId), text: String(r.data["text"] ?? ""), source: String(r.data["source"] ?? source) };
      });
    } catch (error: unknown) {
      mapMemoryFailure("match-facts", error);
    }
    });
  }

  /** 按 id 取单条 trace（工作记忆文档等按 id 直读的场景；结果恒 ≤1 行）。 */
  async getTrace(id: string): Promise<Record<string, unknown> | null> {
    return bounded("get-trace", DB_READ_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_trace")} WHERE storeId = $sid AND sourceId = $id LIMIT 1;`;
      const [rows] = await db.query(sql, { sid: this.storeId, id });
      const row = (rows as Array<{ data: Record<string, unknown> }> | undefined)?.[0];
      return row?.data ?? null;
    } catch (error: unknown) {
      mapMemoryFailure("get-trace", error);
    }
    });
  }

  /** 图片相关行快照（image / image-detail / image-element；本地镜像的远程替代，条数有界）。 */
  async imageRecords(): Promise<Array<{ sourceId: string; data: Record<string, unknown> }>> {
    return bounded("image-records", DB_READ_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      // ★ 只投影所需字段：图片行含向量时一条 data ≈88KB，全量投影 129 行实测 11.4MB，
      //   LIMIT 2000 上限下最坏 ~180MB 一次查询。caption/要素链路用不到向量。
      const fields = "kind, groupId, text, meta, archivedAt, supersededBy, embeddingModel, createdAt, updatedAt, strength, stability, strengthAt, lastAccessedAt, accessCount, importance, confidence, source, validFrom, validTo, revision, valence, intensity, keywords";
      const sql = `SELECT sourceId, data.{${fields}} FROM ${memoryPhysicalTable("memory_trace")} WHERE storeId = $sid AND data.kind IN ["image", "image-detail", "image-element"] LIMIT 2000;`;
      const [rows] = await db.query(sql, { sid: this.storeId });
      if (!Array.isArray(rows)) return [];
      return rows.map((r) => ({
        sourceId: String((r as { sourceId: string }).sourceId),
        data: (r as { data: Record<string, unknown> }).data,
      }));
    } catch (error: unknown) {
      mapMemoryFailure("image-records", error);
    }
    });
  }

  /** 图像衍生组展开：groupId ∈ $groups 的 trace id（/api/forget 的 fixed-point 同语义）。 */
  async traceIdsByGroup(groups: readonly string[]): Promise<string[]> {
    return bounded("trace-ids-by-group", DB_READ_TIMEOUT_MS, async () => {
    try {
      if (groups.length === 0) return [];
      const db = await this.#db();
      const sql = `SELECT VALUE sourceId FROM ${memoryPhysicalTable("memory_trace")} WHERE storeId = $sid AND data.groupId IN $groups LIMIT 500;`;
      const [rows] = await db.query(sql, { sid: this.storeId, groups: [...groups] });
      if (!Array.isArray(rows)) return [];
      return rows.map((r) => String(r));
    } catch (error: unknown) {
      mapMemoryFailure("trace-ids-by-group", error);
    }
    });
  }

  /** 允许字段级更新的白名单（防止任意字段注入）。 */
  private static readonly TRACE_UPDATE_FIELDS = new Set([
    "strength", "stability", "strengthAt", "lastAccessedAt", "accessCount", "validTo",
  ]);

  /**
   * 字段级更新（强化/无效化用）：只 UPDATE 指定字段，绝不整条读回写——
   * 向量不动、HNSW 不重建（整条回写放大写放大的教训，同 archiveTraces）。
   * CAS 先校验 + 条件 UPDATE 原子兜底。
   */
  async updateTraceFields(
    entries: Array<{ id: string; fields: Record<string, unknown> }>,
    expectedRevision: number,
  ): Promise<number> {
    return bounded("update-trace-fields", DB_WRITE_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      const rev = expectedRevision + 1;
      const statements: string[] = ["BEGIN TRANSACTION;"];
      const params: Record<string, unknown> = { sid: this.storeId, rev, expected: expectedRevision };
      entries.forEach((entry, j) => {
        const sets: string[] = [];
        for (const [field, value] of Object.entries(entry.fields)) {
          if (!SurrealMemoryRepository.TRACE_UPDATE_FIELDS.has(field)) continue;
          sets.push(`data.${field} = $f${j}_${field}`);
          params[`f${j}_${field}`] = value;
        }
        if (sets.length === 0) return;
        statements.push(`UPDATE ${memoryPhysicalTable("memory_trace")} SET ${sets.join(", ")} WHERE storeId = $sid AND sourceId = $id${j};`);
        params[`id${j}`] = entry.id;
      });
      statements.push(casTransactionTail());
      statements.push("COMMIT TRANSACTION;");
      try {
        await db.query(statements.join("\n"), params);
      } catch (error) {
        asConflictIfCas(error);
      }
      return rev;
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("update-trace-fields", error);
    }
    });
  }

  /**
   * 激活写回（字段级）：UPSERT 激活记录（小行）+ UPDATE trace 强度字段 + CAS。
   * ★ 强化绝不整条读回写：一条 fact 的 data ≈88KB（含 4096 维向量），
   *   整条 UPSERT 会触发 HNSW 索引更新，2 核机器上一轮消息多次强化就很贵。
   */
  async activateTraces(
    activations: Array<{ id: string; data: Record<string, unknown> }>,
    reinforcements: Array<{ id: string; fields: Record<string, unknown> }>,
    expectedRevision: number,
  ): Promise<number> {
    return bounded("activate-traces", DB_WRITE_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      const rev = expectedRevision + 1;
      const statements: string[] = ["BEGIN TRANSACTION;"];
      const params: Record<string, unknown> = { sid: this.storeId, rev, expected: expectedRevision };
      activations.forEach((entry, j) => {
        statements.push(`UPSERT ${memoryPhysicalTable("memory_activation")} CONTENT { storeId: $sid, sourceId: $id${j}, data: $data${j} } WHERE storeId = $sid AND sourceId = $id${j};`);
        params[`id${j}`] = entry.id;
        params[`data${j}`] = entry.data;
      });
      const rOffset = activations.length;
      reinforcements.forEach((entry, j) => {
        const sets: string[] = [];
        for (const [field, value] of Object.entries(entry.fields)) {
          if (!SurrealMemoryRepository.TRACE_UPDATE_FIELDS.has(field)) continue;
          sets.push(`data.${field} = $f${j}_${field}`);
          params[`f${j}_${field}`] = value;
        }
        if (sets.length === 0) return;
        statements.push(`UPDATE ${memoryPhysicalTable("memory_trace")} SET ${sets.join(", ")} WHERE storeId = $sid AND sourceId = $id${j + rOffset};`);
        params[`id${j + rOffset}`] = entry.id;
      });
      statements.push(casTransactionTail());
      statements.push("COMMIT TRANSACTION;");
      try {
        await db.query(statements.join("\n"), params);
      } catch (error) {
        asConflictIfCas(error);
      }
      return rev;
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("activate-traces", error);
    }
    });
  }

  /** 手动遗忘（/api/forget）：删除记录及其图像衍生组、绑定与关联（与本地 forgetDraft 同语义）。 */
  async deleteTraces(ids: readonly string[], expectedRevision: number): Promise<number> {
    return bounded("delete-traces", DB_WRITE_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      // CAS 先校验（同 commitBulkChanges）。
      await checkOwnerRevision(db, this.storeId, expectedRevision);
      const [relRows] = await db.query(
        `SELECT sourceId FROM ${memoryPhysicalTable("memory_relation")} WHERE storeId = $sid AND (data.from IN $ids OR data.to IN $ids);`,
        { sid: this.storeId, ids: [...ids] },
      );
      const relationIds = Array.isArray(relRows)
        ? relRows.map((r) => String((r as { sourceId: string }).sourceId))
        : [];
      // 联觉链接（memory_link：aId/bId 命中即删）与激活记录（data.memoryId 命中即删）一并清理。
      const [linkRows] = await db.query(
        `SELECT sourceId FROM ${memoryPhysicalTable("memory_link")} WHERE storeId = $sid AND (data.aId IN $ids OR data.bId IN $ids);`,
        { sid: this.storeId, ids: [...ids] },
      );
      const [actRows] = await db.query(
        `SELECT sourceId FROM ${memoryPhysicalTable("memory_activation")} WHERE storeId = $sid AND data.memoryId IN $ids;`,
        { sid: this.storeId, ids: [...ids] },
      );
      const linkIds = Array.isArray(linkRows) ? linkRows.map((r) => String((r as { sourceId: string }).sourceId)) : [];
      const activationIds = Array.isArray(actRows) ? actRows.map((r) => String((r as { sourceId: string }).sourceId)) : [];
      const changes: MemoryChange[] = [
        ...ids.map((id) => ({ table: "memory_trace" as const, id, data: null })),
        ...ids.map((id) => ({ table: "memory_binding" as const, id, data: null })),
        ...relationIds.map((id) => ({ table: "memory_relation" as const, id, data: null })),
        ...linkIds.map((id) => ({ table: "memory_link" as const, id, data: null })),
        ...activationIds.map((id) => ({ table: "memory_activation" as const, id, data: null })),
      ];
      return await commitBulkChanges(db, this.storeId, {
        expectedRevision,
        operationId: `forget:${ids[0] ?? "unknown"}`,
        changes,
      });
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("delete-traces", error);
    }
    });
  }

  /** 批量取 binding（写路径补证据用；ids 数为上界）。 */
  async getBindings(ids: readonly string[]): Promise<Map<string, Record<string, unknown>>> {
    return bounded("get-bindings", DB_READ_TIMEOUT_MS, async () => {
    try {
      if (ids.length === 0) return new Map();
      const db = await this.#db();
      const sql = `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $sid AND sourceId IN $ids LIMIT ${ids.length};`;
      const [rows] = await db.query(sql, { sid: this.storeId, ids: [...ids] });
      const out = new Map<string, Record<string, unknown>>();
      if (!Array.isArray(rows)) return out;
      for (const row of rows as Array<{ sourceId: string; data: Record<string, unknown> }>) {
        out.set(String(row.sourceId), row.data);
      }
      return out;
    } catch (error: unknown) {
      mapMemoryFailure("get-bindings", error);
    }
    });
  }

  /** 遗忘归档（集合 UPDATE 单字段）：不取整条记录、不回写向量。
   *  官方多语句脚本：UPDATE 批量置 archivedAt，再 CAS 递增 owner revision
   *  （与 commit 同款乐观锁；UPDATE 幂等，冲突后重载重试安全）。 */
  async archiveTraces(ids: readonly string[], stamp: number, expectedRevision: number): Promise<number> {
    return bounded("archive", DB_WRITE_TIMEOUT_MS, async () => {
    try {
      if (ids.length === 0) return expectedRevision;
      const db = await this.#db();
      const rev = expectedRevision + 1;
      const statements: string[] = ["BEGIN TRANSACTION;"];
      const params: Record<string, unknown> = { sid: this.storeId, stamp, rev, expected: expectedRevision };
      for (let i = 0; i < ids.length; i += BULK_BATCH) {
        const key = `ids${Math.floor(i / BULK_BATCH)}`;
        statements.push(`UPDATE ${memoryPhysicalTable("memory_trace")} SET data.archivedAt = $stamp WHERE storeId = $sid AND sourceId IN $${key};`);
        params[key] = ids.slice(i, i + BULK_BATCH);
      }
      // ★ 数据与 CAS 同事务：冲突 THROW 回滚所有归档 UPDATE（不再先写后验）。
      statements.push(casTransactionTail());
      statements.push("COMMIT TRANSACTION;");
      try {
        await db.query(statements.join("\n"), params);
      } catch (error) {
        asConflictIfCas(error);
      }
      return rev;
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("archive", error);
    }
    });
  }

  /** 图一跳：与给定 id 集相邻的 relation（双向），可见性按 scope/canonical 过滤。 */
  async relatedIds(ids: readonly string[], options: { scopeId: string; includeLegacy: boolean }): Promise<MemoryRelation[]> {
    return bounded("related", DB_READ_TIMEOUT_MS, async () => {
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
    });
  }

  /** 面板/行为层：按 importance 排序的 top 记忆（DB 端排序，LIMIT 有界）。 */
  async topFacts(options: { limit: number; sources: string[]; scopeId: string; includeLegacy: boolean }): Promise<MemoryRecord[]> {
    return bounded("top-facts", DB_READ_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      const params: Record<string, unknown> = {
        sid: this.storeId,
        scope: options.scopeId,
        canonical: CANONICAL_SCOPE_ID,
        sources: options.sources,
      };
      // ★ LET 预计算一次再 IN $数组：行内子查询逐行重算，实测单次 6.2 秒
      //   （~1.8k 行 store；9.3k 行的 store 更慢），这是数据库被拖垮的路径之一。
      const binding = memoryPhysicalTable("memory_binding");
      const prelude = options.includeLegacy
        ? `LET $visible = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical)); LET $allBound = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid);`
        : `LET $visible = (SELECT VALUE sourceId FROM ${binding} WHERE storeId = $sid AND (data.scopeId = $scope OR data.scopeId = $canonical));`;
      const visibleClause = options.includeLegacy
        ? `AND (sourceId IN $visible OR sourceId NOT IN $allBound)`
        : `AND sourceId IN $visible`;
      const sql =
        `${prelude} ` +
        `SELECT sourceId, data FROM ${memoryPhysicalTable("memory_trace")} ` +
        `WHERE storeId = $sid AND data.kind = 'fact' AND data.supersededBy = NULL AND data.archivedAt = NULL ` +
        `AND data.source IN $sources ${visibleClause} ORDER BY data.importance DESC LIMIT ${Math.max(1, Math.min(options.limit, 200))};`;
      const results = await db.query(sql, params);
      const rows = lastStatementResult(results);
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => ({
        table: "memory_trace" as const,
        id: String((row as { sourceId: string }).sourceId),
        data: (row as { data: Record<string, unknown> }).data,
      }));
    } catch (error: unknown) {
      mapMemoryFailure("top-facts", error);
    }
    });
  }

  /** fact 总数（状态面板用；DB 端 COUNT，不上传行）。 */
  async factCount(): Promise<number> {
    return bounded("fact-count", DB_READ_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      const sql = `SELECT count() FROM ${memoryPhysicalTable("memory_trace")} WHERE storeId = $sid AND data.kind = 'fact' AND data.supersededBy = NULL AND data.archivedAt = NULL GROUP ALL;`;
      const [rows] = await db.query(sql, { sid: this.storeId });
      return Number((rows as Array<{ count: number }>)?.[0]?.count ?? 0);
    } catch (error: unknown) {
      mapMemoryFailure("fact-count", error);
    }
    });
  }

  /** 遗忘候选（轻字段投影，结果以时间为界，不上传向量/全文）。 */
  async forgetCandidates(now: number, lookbackSec: number): Promise<Array<{ id: string; strength: number; stability: number; strengthAt: number | null; updatedAt: number; source: string }>> {
    return bounded("forget-candidates", DB_READ_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      const sql =
        `SELECT sourceId, data.strength, data.stability, data.strengthAt, data.updatedAt, data.source FROM ${memoryPhysicalTable("memory_trace")} ` +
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
          strengthAt: d["strengthAt"] == null ? null : Number(d["strengthAt"]),
          updatedAt: Number(d["updatedAt"] ?? 0),
          source: String(d["source"] ?? ""),
        };
      });
    } catch (error: unknown) {
      mapMemoryFailure("forget-candidates", error);
    }
    });
  }

  /** 向量写回（后台补算用）：只更新 embedding/embeddingModel 字段（官方脚本执行）。 */
  async writeEmbeddings(entries: Array<{ id: string; vector: number[]; model: string }>): Promise<void> {
    return bounded("embed-backfill", DB_WRITE_TIMEOUT_MS, async () => {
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
      // ★ 向量落库后 bump revision：其他会话的 refresh() 靠 revision 感知变化，
      //   此前从不 bump，别的 store 永远看不到新向量。
      try {
        const revision = await readRevision(db, this.storeId);
        await bumpOwnerRevision(db, this.storeId, revision);
      } catch (error) {
        if (error instanceof MemoryConflictError) {
          // 向量已写入；revision 冲突说明并发写者刚 bump 过，无需再 bump。
          logWarn("memory/embed-revision-bump", error);
        } else {
          throw error;
        }
      }
    } catch (error: unknown) {
      mapMemoryFailure("embed-backfill", error);
    }
    });
  }

  /** 清空 owner 全部记录 + revision（运维用；逐表官方 DELETE）。 */
  async wipeAll(onProgress?: (step: string) => void): Promise<void> {
    return bounded("wipe", DB_TOOL_TIMEOUT_MS, async () => {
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
    });
  }

  async unembeddedBatch(limit: number): Promise<Array<{ id: string; text: string }>> {
    return bounded("unembedded", DB_READ_TIMEOUT_MS, async () => {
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
    });
  }

  async commit(input: MemoryCommit): Promise<number> {
    return bounded("commit", DB_WRITE_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      return await commitBulkChanges(db, this.storeId, input);
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("commit", error);
    }
    });
  }

  /** 批量写入：官方 SurrealQL 多语句脚本（SDK 无 bulk API，逐条调用要几十分钟）。 */
  async commitBulk(input: MemoryCommit): Promise<number> {
    return bounded("commitBulk", DB_WRITE_TIMEOUT_MS, async () => {
    try {
      const db = await this.#db();
      return await commitBulkChanges(db, this.storeId, input);
    } catch (error: unknown) {
      if (error instanceof MemoryConflictError) throw error;
      mapMemoryFailure("commitBulk", error);
    }
    });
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
