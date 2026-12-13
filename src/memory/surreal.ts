/**
 * Optional durable graph projection, NOT the primary memory store.
 * The local transactional store/outbox owns ordering, acknowledgement and retries.
 *
 * Protocol target: SurrealDB 3.x/4.x, HTTP POST /rpc, query(sql, vars),
 * type::record(table, id), UPSERT and native RELATE. No 2.x fallback.
 * Nodes store { sourceId, data }; edges additionally have native in/out fields.
 * Nesting the original payload avoids collisions with Surreal's reserved id/in/out.
 * Relations require data.{fromTable,from,toTable,to,kind,scopeId}; their endpoint
 * tables must be memory_trace, memory_evidence or memory_episode.
 *
 * Documentation (contract reference, not a claim of live-server verification):
 * https://surrealdb.com/docs/reference/protocols/rpc-protocol
 * https://surrealdb.com/docs/reference/query-language/statements/relate
 * https://surrealdb.com/docs/reference/query-language/functions/database-functions/type
 */
import type { MemoryProjection, ProjectionRecord } from "./model.ts";

export interface SurrealMemoryProjectionOptions {
  /** Server base URL (an optional reverse-proxy prefix or final /rpc is allowed). */
  url: string;
  namespace: string;
  database: string;
  token: string;
  /** Whole request deadline, including reading the body. Default 10s; maximum 120s. */
  timeoutMs?: number;
  /** Explicitly inject a non-network stub in tests; never inferred from the env. */
  fetch?: typeof globalThis.fetch;
}

export type SurrealMemoryProjectionErrorCode =
  | "configuration" | "record" | "transport" | "timeout" | "http" | "protocol" | "statement";

/** Errors deliberately omit URLs, credentials, payloads, server text and causes. */
export class SurrealMemoryProjectionError extends Error {
  readonly code: SurrealMemoryProjectionErrorCode;

  constructor(code: SurrealMemoryProjectionErrorCode, message: string) {
    super(message);
    this.name = "SurrealMemoryProjectionError";
    this.code = code;
  }
}

const NODE_TABLES = new Set<string>(["memory_trace", "memory_evidence", "memory_episode"]);
const TABLES = new Set<string>([...NODE_TABLES, "memory_relation"]);
const RPC_ID = "pygmalion-memory-projection-v1";
const ACK = "pygmalion-memory-committed-v1";

type Environment = Readonly<Record<string, string | undefined>>;

function inTestMode(env: Environment = process.env): boolean {
  // Supplying an alternate env must not bypass the process-wide test guard.
  return process.env["PYGMALION_TEST"] === "1" || env["PYGMALION_TEST"] === "1";
}

function configError(message: string): never {
  throw new SurrealMemoryProjectionError("configuration", message);
}

function rpcEndpoint(raw: string): string {
  if (typeof raw !== "string" || !raw || /[\s\u0000-\u001f\u007f]/u.test(raw)) {
    configError("SurrealDB URL must be a nonempty URL without whitespace or controls.");
  }
  let url: URL;
  try { url = new URL(raw); }
  catch { return configError("SurrealDB URL is invalid."); }
  if (url.username || url.password || raw.includes("?") || raw.includes("#")) {
    configError("SurrealDB URL must not contain credentials, a query or a fragment.");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]"
    || /^127\.\d+\.\d+\.\d+$/u.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    configError("SurrealDB requires HTTPS except for localhost/loopback HTTP.");
  }
  const path = url.pathname.replace(/\/+$/u, "");
  if (path.endsWith("/sql")) configError("SurrealDB URL must be a base URL or an /rpc endpoint, not /sql.");
  url.pathname = path.endsWith("/rpc") ? path : `${path}/rpc`;
  return url.href;
}

function headerValue(value: string, field: string): string {
  // Visible ASCII only: reject header injection and avoid platform-dependent
  // header-encoding exceptions which might include the offending secret.
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/u.test(value)) {
    configError(`SurrealDB ${field} must be nonempty visible ASCII without whitespace.`);
  }
  return value;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Reject values JSON would silently discard/coerce, as well as cyclic payloads. */
function assertJson(value: unknown, ancestors = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || ancestors.has(value)) throw new Error("Invalid JSON value");
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype
    && Object.getPrototypeOf(value) !== null) throw new Error("Invalid JSON object");
  if (Object.getOwnPropertySymbols(value).length) throw new Error("Invalid JSON key");
  ancestors.add(value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) assertJson(item, ancestors);
  ancestors.delete(value);
}

function validateRecord(record: ProjectionRecord): void {
  if (!object(record) || !TABLES.has(record.table) || !text(record.id)
    || !(record.data === null || object(record.data))) {
    throw new Error("Invalid record");
  }
  if (record.data === null) return;
  assertJson(record.data);
  if (record.table === "memory_relation") {
    const { fromTable, from, toTable, to, kind, scopeId } = record.data;
    if (typeof fromTable !== "string" || !NODE_TABLES.has(fromTable)
      || typeof toTable !== "string" || !NODE_TABLES.has(toTable)
      || !text(from) || !text(to) || !text(kind) || !text(scopeId)) {
      throw new Error("Invalid typed relation");
    }
  }
}

function batchBody(records: readonly ProjectionRecord[]): { body: string; statements: number } {
  try {
    // Projection records are complete snapshots/tombstones. Last write wins for
    // duplicate (table,id) keys in one batch; keys must not be concatenated with
    // delimiters because IDs are arbitrary strings.
    const latest = new Map<string, ProjectionRecord>();
    for (const record of records) {
      validateRecord(record);
      latest.set(JSON.stringify([record.table, record.id]), record);
    }
    const final = [...latest.values()];
    // Materialise nodes before edges even when the outbox lists relations first.
    // Node deletes are last, preserving Surreal's incident-edge cleanup.
    const ordered = [
      ...final.filter((r) => r.table !== "memory_relation" && r.data !== null),
      ...final.filter((r) => r.table === "memory_relation" && r.data === null),
      ...final.filter((r) => r.table === "memory_relation" && r.data !== null),
      ...final.filter((r) => r.table !== "memory_relation" && r.data === null),
    ];
    const sql = ["BEGIN TRANSACTION;"];
    const vars: Record<string, unknown> = { ack: ACK };
    let statements = 0;
    for (const [i, record] of ordered.entries()) {
      vars[`table_${i}`] = record.table;
      vars[`id_${i}`] = record.id;
      const target = `type::record($table_${i}, $id_${i})`;
      if (record.data === null || record.table === "memory_relation") {
        // Replace native edges, rather than UPSERTing in/out fields: changes of
        // endpoints and replay retain the same stable edge ID and graph indexes.
        sql.push(`DELETE ${target} RETURN NONE;`);
        statements++;
      }
      if (record.data === null) continue;
      vars[`data_${i}`] = record.data;
      const content = `{ sourceId: $id_${i}, data: $data_${i} }`;
      if (record.table === "memory_relation") {
        vars[`from_table_${i}`] = record.data["fromTable"];
        vars[`from_${i}`] = record.data["from"];
        vars[`to_table_${i}`] = record.data["toTable"];
        vars[`to_${i}`] = record.data["to"];
        sql.push(`RELATE (type::record($from_table_${i}, $from_${i}))->(${target})->(type::record($to_table_${i}, $to_${i})) CONTENT ${content} RETURN NONE;`);
      } else {
        sql.push(`UPSERT ${target} CONTENT ${content} RETURN NONE;`);
      }
      statements++;
    }
    // A final response marker also rejects truncated/empty all-OK responses.
    // It is outside the transaction: pre-4.x RETURN can end a transaction early.
    sql.push("COMMIT TRANSACTION;", "RETURN $ack;");
    statements++;
    return { body: JSON.stringify({ id: RPC_ID, method: "query", params: [sql.join("\n"), vars] }), statements };
  } catch {
    throw new SurrealMemoryProjectionError("record", "SurrealDB projection requires valid JSON records and typed relation endpoints.");
  }
}

function validateResponse(value: unknown, statements: number): void {
  if (!object(value) || value["id"] !== RPC_ID || value["error"] != null || !Array.isArray(value["result"])) {
    throw new SurrealMemoryProjectionError("protocol", "SurrealDB RPC response was invalid or reported an error.");
  }
  const rows: unknown[] = value["result"];
  // Versions may omit the BEGIN/COMMIT responses or include both. In either
  // form, check every status (including COMMIT), not merely HTTP 200/last row.
  for (const row of rows) {
    if (!object(row) || row["status"] !== "OK" || row["error"] != null || !Object.hasOwn(row, "result")) {
      throw new SurrealMemoryProjectionError("statement", "SurrealDB projection statement failed or had an invalid result.");
    }
  }
  const last = rows.at(-1);
  if ((rows.length !== statements && rows.length !== statements + 2)
    || !object(last) || last["result"] !== ACK) {
    throw new SurrealMemoryProjectionError("protocol", "SurrealDB projection response was incomplete.");
  }
}

export class SurrealMemoryProjection implements MemoryProjection {
  // HTTP timeout/abort does not fence a late remote commit. Never automatically send a newer batch afterward.
  readonly requiresCommitBarrier = true;
  #endpoint: string;
  #headers: Record<string, string>;
  #fetch: typeof globalThis.fetch;
  #injected: boolean;
  #timeoutMs: number;

  /** No I/O in the constructor. Tests must supply their own non-network fetch. */
  constructor(options: SurrealMemoryProjectionOptions) {
    this.#endpoint = rpcEndpoint(options.url);
    this.#headers = {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Authorization": `Bearer ${headerValue(options.token, "TOKEN")}`,
      "surreal-ns": headerValue(options.namespace, "NS"),
      "surreal-db": headerValue(options.database, "DB"),
    };
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 120_000) {
      configError("SurrealDB timeoutMs must be an integer between 1 and 120000.");
    }
    this.#injected = options.fetch !== undefined;
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== "function") configError("SurrealDB requires a fetch implementation.");
    this.#assertTransportAllowed();
  }

  #assertTransportAllowed(): void {
    if (inTestMode() && !this.#injected) {
      configError("SurrealDB test mode requires an explicitly injected non-network fetch.");
    }
  }

  /**
   * One atomic batch, no automatic retry. Errors leave acknowledgement to the
   * local outbox. Retrying the same batch is idempotent; replay OLD batches over
   * newer state is not supported, so callers must keep their outbox ordered.
   */
  async apply(records: readonly ProjectionRecord[]): Promise<void> {
    this.#assertTransportAllowed(); // Also guard instances created before test mode was enabled.
    if (records.length === 0) return;
    const { body, statements } = batchBody(records);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SurrealMemoryProjectionError("timeout", "SurrealDB projection request timed out; commit state is unknown."));
        controller.abort();
      }, this.#timeoutMs);
    });
    try {
      await Promise.race([this.#request(body, statements, controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
      controller.abort(); // Cancel any unread/error body and stop work after a deadline.
    }
  }

  async #request(body: string, statements: number, signal: AbortSignal): Promise<void> {
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: "POST", headers: { ...this.#headers }, body, signal, redirect: "error",
      });
    } catch {
      // Do not preserve fetch errors/causes; some include URLs or request headers.
      throw new SurrealMemoryProjectionError("transport", "SurrealDB projection transport failed; commit state is unknown.");
    }
    if (!response.ok || response.status !== 200 || response.redirected) {
      throw new SurrealMemoryProjectionError("http", "SurrealDB projection HTTP request was not successful.");
    }
    let value: unknown;
    try { value = await response.json(); }
    catch {
      throw new SurrealMemoryProjectionError("protocol", "SurrealDB RPC response was not valid JSON.");
    }
    validateResponse(value, statements);
  }
}

/**
 * All four settings absent/blank => disabled. Partial configuration => error.
 * PYGMALION_TEST=1 => never construct an environment-enabled transport, even
 * with a complete config. An explicit constructor + fetch stub is the test API.
 * This module never loads .env files, contacts a server at import, or logs tokens.
 */
export function createSurrealMemoryProjectionFromEnv(env: Environment = process.env): SurrealMemoryProjection | null {
  const url = env["PYGMALION_MEMORY_SURREAL_URL"];
  const namespace = env["PYGMALION_MEMORY_SURREAL_NS"];
  const database = env["PYGMALION_MEMORY_SURREAL_DB"];
  const token = env["PYGMALION_MEMORY_SURREAL_TOKEN"];
  const count = [url, namespace, database, token].filter((v) => v !== undefined && v.trim() !== "").length;
  if (count === 0) return null;
  if (count !== 4) configError("SurrealDB projection requires PYGMALION_MEMORY_SURREAL_URL/NS/DB/TOKEN together.");
  if (inTestMode(env)) return null;
  return new SurrealMemoryProjection({ url: url!, namespace: namespace!, database: database!, token: token! });
}
