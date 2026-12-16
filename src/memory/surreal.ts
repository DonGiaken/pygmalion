/**
 * Authoritative memory repository. Protocol target: SurrealDB 4.0.2, HTTP /rpc.
 * Protocol/SQLite fixtures are offline; the separate opt-in live fixture verifies
 * transaction, graph, receipt, string and vector behavior against 4.0.2.
 * Protocol references:
 * https://surrealdb.com/docs/reference/query-language/language-primitives/transactions
 * https://surrealdb.com/docs/reference/query-language/statements/relate
 * https://surrealdb.com/docs/reference/protocols/rpc-protocol
 *
 * pyg_memory_v1_* is deliberately NOT the old memory_* projection namespace.
 * Every record has a schema marker, owner, original sourceId and nested data.
 * CAS, first-owner CREATE, domain diffs and durable receipts share ONE transaction.
 * A deadline/connection loss is an UNKNOWN outcome. Never retry automatically;
 * callers may explicitly replay the EXACT operation (same ID, revision and digest).
 */
import { isTestMode } from "../paths.ts";
import {
  MEMORY_TABLES, MemoryConflictError, canonicalMemoryJson, isId, isObject,
  memoryCommitDigest, memoryIdentity, memoryStoreId, testMemoryRepository,
  validateMemoryRecords, type MemoryChange, type MemoryCommit, type MemoryRecord,
  type MemoryRepository, type MemorySnapshot, type MemoryTable,
} from "./repository.ts";

export const MEMORY_SCHEMA = "pygmalion-memory-authoritative-v1";
export const MEMORY_PREFIX = "pyg_memory_v1_";
export const SURREAL_SUPPORTED_VERSION = "4.0.2";
const RPC_ID = "pygmalion-memory-repository-v1";
export type SurrealMemoryErrorCode = "configuration" | "record" | "transport" | "timeout" | "http" | "protocol" | "statement" | "schema";
/** Deliberately no raw server text, URLs, payloads, credentials or causes. */
export class SurrealMemoryError extends Error {
  readonly code: SurrealMemoryErrorCode;
  constructor(code: SurrealMemoryErrorCode, message: string) { super(message); this.name = "SurrealMemoryError"; this.code = code; }
}
function fail(code: SurrealMemoryErrorCode, message: string): never { throw new SurrealMemoryError(code, message); }
export interface SurrealMemoryRepositoryOptions {
  storeId: string;
  url: string;
  namespace: string;
  database: string;
  /** Choose exactly one auth mode: Bearer token OR a database-level user/password pair. */
  token?: string;
  user?: string;
  password?: string;
  /** Explicit private Compose network exception, only http://surrealdb:8000[/rpc]. */
  dockerLocal?: boolean;
  timeoutMs?: number;
  /** Explicit non-network stub required in test mode. */
  fetch?: typeof globalThis.fetch;
}
type Environment = Readonly<Record<string, string | undefined>>;
export function memoryPhysicalTable(table: MemoryTable): string { return MEMORY_PREFIX + table.slice("memory_".length); }
export function memoryDurableId(storeId: string, sourceId: string): string { return `r_${memoryIdentity([storeId, sourceId])}`; }
function ownerId(storeId: string): string { return `o_${memoryIdentity([storeId])}`; }
function ref(table: MemoryTable, storeId: string, id: string): string { return `${memoryPhysicalTable(table)}:${memoryDurableId(storeId, id)}`; }
function edge(record: MemoryChange): boolean { return record.table === "memory_relation" || record.table === "memory_link"; }
function endpoints(c: MemoryChange): [MemoryTable, string, MemoryTable, string] {
  const d = c.data!;
  return c.table === "memory_link" ? ["memory_trace", String(d.aId), "memory_trace", String(d.bId)]
    : [d.fromTable as MemoryTable, String(d.from), d.toTable as MemoryTable, String(d.to)];
}
function rpcEndpoint(raw: string, dockerLocal = false): string {
  if (typeof dockerLocal !== "boolean") fail("configuration", "SurrealDB dockerLocal must be a boolean.");
  if (typeof raw !== "string" || !raw || /[\s\u0000-\u001f\u007f]/u.test(raw)) fail("configuration", "SurrealDB URL is invalid.");
  let url: URL;
  try { url = new URL(raw); } catch { return fail("configuration", "SurrealDB URL is invalid."); }
  const local = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(url.hostname);
  // Match the RAW URL, not a normalized origin: no aliases, encoded hostname,
  // arbitrary ports, proxy paths or dot-segment/backslash normalization loopholes.
  const compose = dockerLocal && /^http:\/\/surrealdb:8000(?:\/|\/rpc)?$/u.test(raw);
  if (url.username || url.password || raw.includes("?") || raw.includes("#") ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && (local || compose)))) {
    fail("configuration", "SurrealDB requires HTTPS or loopback HTTP; explicitly enabled private Docker HTTP is limited to surrealdb:8000. URL credentials, query and fragment are forbidden.");
  }
  const path = url.pathname.replace(/\/+$/u, "");
  if (path.endsWith("/sql")) fail("configuration", "SurrealDB URL must be a base URL or /rpc, not /sql.");
  url.pathname = path.endsWith("/rpc") ? path : `${path}/rpc`; return url.href;
}
function header(value: string): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/u.test(value)) fail("configuration", "SurrealDB NS/DB/TOKEN must be nonempty visible ASCII without whitespace.");
  return value;
}
function authHeaders(options: SurrealMemoryRepositoryOptions, namespace: string, database: string): Record<string, string> {
  const hasToken = options.token !== undefined, hasUser = options.user !== undefined, hasPassword = options.password !== undefined;
  if (hasToken && (hasUser || hasPassword)) fail("configuration", "SurrealDB authentication is ambiguous; choose TOKEN or USER/PASSWORD, not both.");
  if (hasToken) return { Authorization: `Bearer ${header(options.token!)}` };
  if (!hasUser || !hasPassword) fail("configuration", "SurrealDB requires TOKEN or a complete database USER/PASSWORD pair.");
  const user = options.user!, password = options.password!;
  // Basic uses the first colon as its separator. Preserve password bytes (spaces,
  // colons and UTF-8 included), but never silently encode malformed Unicode.
  if ([user, password].some((v) => typeof v !== "string" || !v.trim() || /[\u0000-\u001f\u007f]/u.test(v) || Buffer.from(v, "utf8").toString("utf8") !== v) || user.includes(":")) {
    fail("configuration", "SurrealDB USER/PASSWORD must be nonempty valid text without control characters; USER cannot contain a colon.");
  }
  // v4.0.2 HTTP middleware uses these to locate DATABASE-level users, separately
  // from query context (surreal-ns/db). Never fall back to root authentication.
  // https://github.com/surrealdb/surrealdb/blob/v4.0.2/surrealdb/server/src/ntw/auth.rs
  return { Authorization: `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`,
    "surreal-auth-ns": namespace, "surreal-auth-db": database };
}
// Bootstrap only the isolated authoritative namespace. The schema is sent once per
// repository instance, not on every read/write. Never OVERWRITE existing schema or
// grant public access. Owner-scoped queries filter by storeId, so index those fields.
const TABLE_DEFINITIONS = [...MEMORY_TABLES.map((table) => {
  const trace = memoryPhysicalTable("memory_trace");
  const type = table === "memory_relation" ? `RELATION IN ${trace}|${memoryPhysicalTable("memory_evidence")}|${memoryPhysicalTable("memory_episode")} OUT ${trace} ENFORCED`
    : table === "memory_link" ? `RELATION IN ${trace} OUT ${trace} ENFORCED` : "NORMAL";
  return `DEFINE TABLE IF NOT EXISTS ${memoryPhysicalTable(table)} SCHEMALESS TYPE ${type} PERMISSIONS NONE;`;
}), ...["owner", "receipt"].map((table) => `DEFINE TABLE IF NOT EXISTS ${MEMORY_PREFIX}${table} SCHEMALESS TYPE NORMAL PERMISSIONS NONE;`)];
const INDEX_DEFINITIONS = [...MEMORY_TABLES.map((table) => memoryPhysicalTable(table)), `${MEMORY_PREFIX}receipt`]
  .map((table) => `DEFINE INDEX IF NOT EXISTS ${table}_storeId ON ${table} FIELDS storeId;`);
const DEFINITIONS = [...TABLE_DEFINITIONS, ...INDEX_DEFINITIONS];
interface Query { sql: string; vars: Record<string, unknown>; statements: number; }
function query(parts: string[], vars: Record<string, unknown>): Query {
  return { sql: ["BEGIN TRANSACTION;", ...parts.slice(0, -1), "COMMIT TRANSACTION;", parts.at(-1)!].join("\n"), vars, statements: parts.length };
}
function baseVars(storeId: string): Record<string, unknown> {
  return { storeId, schema: MEMORY_SCHEMA, ownerTable: `${MEMORY_PREFIX}owner`, ownerId: ownerId(storeId), receiptTable: `${MEMORY_PREFIX}receipt` };
}
const OWNER = "type::record($ownerTable, $ownerId)";
const RECEIPT = "type::record($receiptTable, $receiptId)";
const THROW_SCHEMA = 'THROW "PYG_MEMORY_SCHEMA";';
const THROW_CONFLICT = 'THROW "PYG_MEMORY_CONFLICT";';
function domainEmptyGuard(): string {
  return MEMORY_TABLES.map((t) => `IF array::len((SELECT id FROM ${memoryPhysicalTable(t)} WHERE storeId = $storeId LIMIT 1)) != 0 { ${THROW_SCHEMA} };`).join("\n");
}
function loadQuery(storeId: string): Query {
  const vars = baseVars(storeId);
  const tables = MEMORY_TABLES.map((t) => `${t}: (SELECT * FROM ${memoryPhysicalTable(t)} WHERE storeId = $storeId)`).join(",\n");
  return query([
    `LET $owner = (SELECT * FROM ${OWNER});`,
    `LET $snapshot = { schema: $schema, storeId: $storeId, owner: $owner, orphanReceipts: (SELECT id FROM type::table($receiptTable) WHERE storeId = $storeId LIMIT 1), records: { ${tables} } };`,
    "RETURN $snapshot;",
  ], vars);
}
/** Cheap owner revision read used to skip full-snapshot refreshes when nothing changed. */
function revisionQuery(storeId: string): Query {
  return query([
    `LET $owner = (SELECT revision, schema, storeId FROM ${OWNER});`,
    `RETURN { schema: $schema, storeId: $storeId, owner: $owner };`,
  ], baseVars(storeId));
}
/** All user text remains in RPC vars, never in generated SurrealQL. */
function commitQuery(storeId: string, commit: MemoryCommit, digest: string): Query {
  const vars = { ...baseVars(storeId), receiptId: memoryDurableId(storeId, commit.operationId),
    operationId: commit.operationId, digest, expected: commit.expectedRevision } as Record<string, unknown>;
  const changes = [...commit.changes].sort((a, b) => {
    const node = (c: MemoryChange) => ["memory_trace", "memory_evidence", "memory_episode"].includes(c.table);
    const phase = (c: MemoryChange) => c.data !== null && !edge(c) ? (node(c) ? 0 : 1)
      : edge(c) && c.data === null ? 2 : edge(c) ? 3 : node(c) ? 5 : 4;
    return phase(a) - phase(b);
  });
  const writes: string[] = [];
  for (const [i, c] of changes.entries()) {
    vars[`table_${i}`] = memoryPhysicalTable(c.table);
    vars[`id_${i}`] = memoryDurableId(storeId, c.id);
    vars[`source_${i}`] = c.id;
    const target = `type::record($table_${i}, $id_${i})`;
    writes.push(`LET $old_${i} = (SELECT * FROM ${target});`,
      `IF array::len($old_${i}) > 0 AND ($old_${i}[0].storeId != $storeId OR $old_${i}[0].schema != $schema OR $old_${i}[0].sourceId != $source_${i}) { ${THROW_SCHEMA} };`);
    if (c.data === null && ["memory_trace", "memory_evidence", "memory_episode"].includes(c.table)) {
      // Never rely on Surreal's node-deletion cascade: every edge/domain removal must
      // be explicit in the diff, or the transaction would silently lose extra records.
      for (const table of ["memory_relation", "memory_link"] as const) {
        writes.push(`IF array::len((SELECT id FROM ${memoryPhysicalTable(table)} WHERE storeId = $storeId AND (in = ${target} OR out = ${target}) LIMIT 1)) != 0 { ${THROW_SCHEMA} };`);
      }
      const bindingPredicate = c.table === "memory_trace" ? `sourceId = $source_${i}`
        : c.table === "memory_evidence" ? `data.evidenceIds CONTAINS $source_${i}` : `data.episodeId = $source_${i}`;
      writes.push(`IF array::len((SELECT id FROM ${memoryPhysicalTable("memory_binding")} WHERE storeId = $storeId AND (${bindingPredicate}) LIMIT 1)) != 0 { ${THROW_SCHEMA} };`);
      if (c.table === "memory_trace") writes.push(`IF array::len((SELECT id FROM ${memoryPhysicalTable("memory_activation")} WHERE storeId = $storeId AND data.memoryId = $source_${i} LIMIT 1)) != 0 { ${THROW_SCHEMA} };`);
    }
    if (c.data === null || edge(c)) {
      writes.push(`DELETE ${target} WHERE storeId = $storeId RETURN NONE;`,
        `IF array::len((SELECT id FROM ${target} WHERE storeId = $storeId)) != 0 { ${THROW_SCHEMA} };`);
    }
    if (c.data === null) continue;
    vars[`data_${i}`] = c.data;
    const content = `{ schema: $schema, storeId: $storeId, sourceId: $source_${i}, data: $data_${i} }`;
    if (edge(c)) {
      const [ft, from, tt, to] = endpoints(c);
      vars[`fromTable_${i}`] = memoryPhysicalTable(ft); vars[`fromId_${i}`] = memoryDurableId(storeId, from); vars[`fromSource_${i}`] = from;
      vars[`toTable_${i}`] = memoryPhysicalTable(tt); vars[`toId_${i}`] = memoryDurableId(storeId, to); vars[`toSource_${i}`] = to;
      const a = `type::record($fromTable_${i}, $fromId_${i})`, b = `type::record($toTable_${i}, $toId_${i})`;
      writes.push(`IF array::len((SELECT id FROM ${a} WHERE storeId = $storeId AND schema = $schema AND sourceId = $fromSource_${i})) != 1 OR array::len((SELECT id FROM ${b} WHERE storeId = $storeId AND schema = $schema AND sourceId = $toSource_${i})) != 1 { ${THROW_SCHEMA} };`,
        `LET $write_${i} = (RELATE (${a})->(${target})->(${b}) CONTENT ${content} RETURN AFTER);`);
    } else {
      const refs: Array<[MemoryTable, string]> = c.table === "memory_binding"
        ? [["memory_trace", c.id], ["memory_episode", String(c.data.episodeId)], ...(c.data.evidenceIds as string[]).map((id): [MemoryTable, string] => ["memory_evidence", id])]
        : c.table === "memory_activation" ? [["memory_trace", String(c.data.memoryId)]] : [];
      for (const [j, [table, id]] of refs.entries()) {
        vars[`referenceTable_${i}_${j}`] = memoryPhysicalTable(table);
        vars[`referenceId_${i}_${j}`] = memoryDurableId(storeId, id); vars[`referenceSource_${i}_${j}`] = id;
        writes.push(`IF array::len((SELECT id FROM type::record($referenceTable_${i}_${j}, $referenceId_${i}_${j}) WHERE storeId = $storeId AND schema = $schema AND sourceId = $referenceSource_${i}_${j})) != 1 { ${THROW_SCHEMA} };`);
      }
      writes.push(`LET $write_${i} = (UPSERT ${target} CONTENT ${content} WHERE storeId = $storeId RETURN AFTER);`);
    }
    writes.push(`IF array::len($write_${i}) != 1 { ${THROW_SCHEMA} };`);
  }
  return query([
    `LET $owner = (SELECT * FROM ${OWNER});`,
    `LET $prior = (SELECT * FROM ${RECEIPT});`,
    `IF array::len($owner) > 0 AND ($owner[0].schema != $schema OR $owner[0].storeId != $storeId OR !type::is_int($owner[0].revision) OR $owner[0].revision < 1) { ${THROW_SCHEMA} };`,
    `IF array::len($prior) > 0 {
      IF $prior[0].schema != $schema OR $prior[0].storeId != $storeId OR $prior[0].operationId != $operationId OR $prior[0].digest != $digest OR $prior[0].revision != $expected + 1 { THROW "PYG_MEMORY_OPERATION_CONFLICT"; };
      IF array::len($owner) != 1 OR $owner[0].revision < $prior[0].revision { ${THROW_SCHEMA} };
    } ELSE {
      IF array::len($owner) = 0 {
        IF $expected != 0 { ${THROW_CONFLICT} };
        ${domainEmptyGuard()}
        IF array::len((SELECT id FROM type::table($receiptTable) WHERE storeId = $storeId LIMIT 1)) != 0 { ${THROW_SCHEMA} };
        LET $created = (CREATE ${OWNER} CONTENT { schema: $schema, storeId: $storeId, revision: 1 } RETURN AFTER);
        IF array::len($created) != 1 { ${THROW_SCHEMA} };
      } ELSE {
        IF $owner[0].revision != $expected { ${THROW_CONFLICT} };
        LET $cas = (UPDATE ${OWNER} SET revision = $expected + 1 WHERE storeId = $storeId AND schema = $schema AND revision = $expected RETURN AFTER);
        IF array::len($cas) != 1 { ${THROW_CONFLICT} };
      };
      ${writes.join("\n")}
      CREATE ${RECEIPT} CONTENT { schema: $schema, storeId: $storeId, operationId: $operationId, digest: $digest, revision: $expected + 1 };
    };`,
    `LET $receipt = (SELECT * FROM ${RECEIPT} WHERE storeId = $storeId);`,
    "RETURN { schema: $schema, storeId: $storeId, receipt: $receipt };",
  ], vars);
}
function responseValue(value: unknown, statements: number): unknown {
  if (!isObject(value) || value.id !== RPC_ID || value.error != null || !Array.isArray(value.result)) fail("protocol", "SurrealDB RPC response is invalid.");
  const rows: unknown[] = value.result;
  for (const row of rows) {
    if (!isObject(row) || !["OK", "ERR"].includes(String(row.status)) || !Object.hasOwn(row, "result")) fail("statement", "SurrealDB statement response is invalid; no commit acknowledgement.");
  }
  const failed = (rows as Record<string, unknown>[]).filter((row) => row.status !== "OK" || row.error != null);
  if (failed.length) {
    // Transaction rollback can mark earlier rows Cancelled BEFORE the actual cause.
    // Inspect every failed row for our exact sentinel, never echo server text.
    if (failed.some((row) => row.status === "ERR" && (
      row.result === "An error occurred: PYG_MEMORY_CONFLICT" || row.result === "PYG_MEMORY_CONFLICT" ||
      (row.kind === "Query" && isObject(row.details) && row.details.kind === "TransactionConflict")
    ))) throw new MemoryConflictError();
    fail("statement", "SurrealDB statement failed; no commit acknowledgement. Reload or explicitly replay the exact operation.");
  }
  if (rows.length !== statements && rows.length !== statements + 2) fail("protocol", "SurrealDB response is incomplete.");
  return (rows.at(-1) as Record<string, unknown> | undefined)?.result;
}
function snapshot(value: unknown, storeId: string): MemorySnapshot {
  if (!isObject(value) || value.schema !== MEMORY_SCHEMA || value.storeId !== storeId || !Array.isArray(value.owner) ||
      value.owner.length > 1 || !Array.isArray(value.orphanReceipts) || value.orphanReceipts.length > 1 || !isObject(value.records)) fail("schema", "SurrealDB memory snapshot schema is invalid.");
  const records: MemoryRecord[] = [];
  for (const table of MEMORY_TABLES) {
    const rows = value.records[table];
    if (!Array.isArray(rows)) fail("schema", "SurrealDB memory snapshot table is missing.");
    for (const row of rows) {
      if (!isObject(row) || row.storeId !== storeId || row.schema !== MEMORY_SCHEMA || !isId(row.sourceId) ||
          row.id !== ref(table, storeId, row.sourceId) || !isObject(row.data)) fail("schema", "SurrealDB memory record ownership or schema is invalid.");
      const record = { table, id: row.sourceId, data: row.data };
      if (edge(record)) {
        const [ft, from, tt, to] = endpoints(record);
        if (row.in !== ref(ft, storeId, from) || row.out !== ref(tt, storeId, to)) fail("schema", "SurrealDB native memory edge is invalid.");
      }
      records.push(record);
    }
  }
  const owner: unknown = value.owner[0];
  if (owner === undefined) {
    if (records.length || value.orphanReceipts.length) fail("schema", "SurrealDB memory has records or receipts without authoritative owner metadata.");
    return { revision: 0, records: [] };
  }
  if (!isObject(owner) || owner.schema !== MEMORY_SCHEMA || owner.storeId !== storeId ||
      owner.id !== `${MEMORY_PREFIX}owner:${ownerId(storeId)}` || !Number.isSafeInteger(owner.revision) || Number(owner.revision) < 1) fail("schema", "SurrealDB memory owner metadata is invalid.");
  try { validateMemoryRecords(records); } catch { fail("schema", "SurrealDB memory domain data is invalid."); }
  return { revision: Number(owner.revision), records };
}
export class SurrealMemoryRepository implements MemoryRepository {
  readonly storeId: string;
  #endpoint: string;
  #scope: string;
  #headers: Record<string, string>;
  #fetch: typeof globalThis.fetch;
  #injected: boolean;
  #timeoutMs: number;
  #schemaReady = false;
  constructor(options: SurrealMemoryRepositoryOptions) {
    if (!isId(options.storeId)) fail("configuration", "SurrealDB memory requires an explicit owner storeId.");
    this.storeId = options.storeId;
    const namespace = header(options.namespace), database = header(options.database);
    if ([namespace, database].some((v) => !/^[A-Za-z0-9_.-]+$/u.test(v))) fail("configuration", "SurrealDB NS/DB must use only ASCII letters, digits, underscore, dot or hyphen.");
    // Explicit USE is required: v4.0.2 root-token authentication can clear header
    // scope, and scoped /rpc/ns/db routing is not available in that release.
    // Strict identifier validation above makes these quoted identifiers inert.
    this.#scope = `USE NS \`${namespace}\` DB \`${database}\`;\n`;
    this.#endpoint = rpcEndpoint(options.url, options.dockerLocal);
    this.#headers = { Accept: "application/json", "Content-Type": "application/json", ...authHeaders(options, namespace, database),
      "surreal-ns": namespace, "surreal-db": database };
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 120_000) fail("configuration", "SurrealDB timeoutMs must be an integer between 1 and 120000.");
    this.#injected = options.fetch !== undefined;
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== "function") fail("configuration", "SurrealDB requires fetch.");
    this.#guard();
  }
  #guard(): void {
    if (isTestMode() && !this.#injected) fail("configuration", "SurrealDB test mode requires an explicitly injected non-network fetch.");
  }
  async #query(q: Query): Promise<unknown> {
    this.#guard();
    const includeSchema = !this.#schemaReady;
    const sqlWithSchema = includeSchema
      ? q.sql.replace("BEGIN TRANSACTION;\n", `BEGIN TRANSACTION;\n${DEFINITIONS.join("\n")}\n`)
      : q.sql;
    // SurrealDB 4.0's legacy JSON RPC decoder auto-coerces UUID/date/record-like
    // strings. Decode ONE JSON string with its RFC8259 decoder instead, preserving
    // every domain string (and signed-zero float). Only generated identifiers are
    // rewritten here; user content never becomes executable SurrealQL.
    const sql = this.#scope + `LET $wireVars = encoding::json::decode($wire);\n` + sqlWithSchema.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/gu,
      (match, name: string) => Object.hasOwn(q.vars, name) ? `$wireVars.${name}` : match);
    const body = canonicalMemoryJson({ id: RPC_ID, method: "query", params: [sql, { wire: canonicalMemoryJson(q.vars) }] });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new SurrealMemoryError("timeout", "SurrealDB request timed out; commit state is unknown. No automatic retry.")); controller.abort(); }, this.#timeoutMs);
    });
    const request = async () => {
      let response: Response;
      try { response = await this.#fetch(this.#endpoint, { method: "POST", headers: { ...this.#headers }, body, signal: controller.signal, redirect: "error" }); }
      catch { return fail("transport", "SurrealDB transport failed; commit state is unknown. No automatic retry."); }
      if (!response.ok || response.status !== 200 || response.redirected) fail("http", "SurrealDB HTTP request failed; no commit acknowledgement.");
      let value: unknown;
      try { value = await response.json(); } catch { return fail("protocol", "SurrealDB response was not valid JSON; no commit acknowledgement."); }
      const result = responseValue(value, q.statements + (includeSchema ? DEFINITIONS.length : 0) + 2);
      if (includeSchema) this.#schemaReady = true;
      return result;
    };
    try { return await Promise.race([request(), deadline]); } finally { clearTimeout(timer); controller.abort(); }
  }
  async load(): Promise<MemorySnapshot> { return snapshot(await this.#query(loadQuery(this.storeId)), this.storeId); }
  async getRevision(): Promise<number> {
    const value = await this.#query(revisionQuery(this.storeId));
    if (!isObject(value) || value.schema !== MEMORY_SCHEMA || value.storeId !== this.storeId ||
        !Array.isArray(value.owner) || value.owner.length > 1) {
      fail("schema", "SurrealDB memory owner revision is invalid.");
    }
    if (value.owner.length === 0) return 0;
    const owner: unknown = value.owner[0];
    if (!isObject(owner) || owner.schema !== MEMORY_SCHEMA || owner.storeId !== this.storeId ||
        !Number.isSafeInteger(owner.revision) || Number(owner.revision) < 1) {
      fail("schema", "SurrealDB memory owner revision is invalid.");
    }
    return Number(owner.revision);
  }
  async commit(input: MemoryCommit): Promise<number> {
    let digest: string;
    // Snapshot synchronously before awaiting: caller mutations must never change a sent operation.
    let commit: MemoryCommit;
    try { digest = memoryCommitDigest(input); commit = JSON.parse(canonicalMemoryJson(input)) as MemoryCommit; }
    catch { return fail("record", "SurrealDB memory requires valid JSON domain records, revision and operation ID."); }
    const value = await this.#query(commitQuery(this.storeId, commit, digest));
    if (!isObject(value) || value.schema !== MEMORY_SCHEMA || value.storeId !== this.storeId || !Array.isArray(value.receipt) || value.receipt.length !== 1) fail("protocol", "SurrealDB commit acknowledgement is missing its durable receipt.");
    const receipt: unknown = value.receipt[0];
    if (!isObject(receipt) || receipt.schema !== MEMORY_SCHEMA || receipt.storeId !== this.storeId || receipt.operationId !== commit.operationId ||
        receipt.id !== `${MEMORY_PREFIX}receipt:${memoryDurableId(this.storeId, commit.operationId)}` || receipt.digest !== digest || receipt.revision !== commit.expectedRevision + 1) fail("protocol", "SurrealDB commit receipt did not match the exact operation.");
    return Number(receipt.revision);
  }
}
/** No env-file loading, I/O on construction, SQLite, or production fallback. */
export function createMemoryRepository(dir: string, env: Environment = process.env): MemoryRepository {
  if (isTestMode()) return testMemoryRepository(memoryStoreId(dir));
  return createSurrealMemoryRepositoryFromEnv(memoryStoreId(dir), env);
}
/** Explicit owner factory used by the migration command; test mode never enables a network target. */
export function createSurrealMemoryRepositoryFromEnv(storeId: string, env: Environment = process.env): SurrealMemoryRepository {
  if (isTestMode() || env.PYGMALION_TEST === "1") fail("configuration", "Migration network targets are disabled in test mode; inject a repository in tests.");
  const url = env.PYGMALION_MEMORY_SURREAL_URL, namespace = env.PYGMALION_MEMORY_SURREAL_NS,
    database = env.PYGMALION_MEMORY_SURREAL_DB;
  // Compose may explicitly clear inherited credentials with an exact empty value.
  // Normalize only optional env auth fields, never whitespace or constructor options.
  const optionalAuth = (value: string | undefined) => value === "" ? undefined : value;
  const token = optionalAuth(env.PYGMALION_MEMORY_SURREAL_TOKEN),
    user = optionalAuth(env.PYGMALION_MEMORY_SURREAL_USER), password = optionalAuth(env.PYGMALION_MEMORY_SURREAL_PASSWORD);
  if (![url, namespace, database].every((v) => typeof v === "string" && v.trim())) fail("configuration", "Memory requires PYGMALION_MEMORY_SURREAL_URL/NS/DB and TOKEN or USER/PASSWORD; SQLite and in-memory production fallbacks are not supported.");
  const rawTimeout = env.PYGMALION_MEMORY_SURREAL_TIMEOUT_MS, dockerLocal = env.PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL;
  if (rawTimeout !== undefined && !/^[1-9][0-9]*$/u.test(rawTimeout)) fail("configuration", "SurrealDB memory timeout must be an integer from 1 to 120000 milliseconds.");
  if (dockerLocal !== undefined && dockerLocal !== "0" && dockerLocal !== "1") fail("configuration", "PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL must be 0 or 1 when set.");
  return new SurrealMemoryRepository({ storeId, url: url!, namespace: namespace!, database: database!, token, user, password,
    dockerLocal: dockerLocal === "1", timeoutMs: rawTimeout === undefined ? undefined : Number(rawTimeout) });
}
