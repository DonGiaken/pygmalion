/** Isolated protocol fixtures, NOT a SurrealQL parser or live database verification. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  MEMORY_TABLES, InMemoryMemoryRepository, MemoryConflictError, canonicalMemoryJson,
  memoryCommitDigest, memoryIdentity, memoryStoreId, testMemoryRepository,
  type MemoryChange, type MemoryCommit, type MemoryRecord,
} from "../src/memory/repository.ts";
import {
  MEMORY_PREFIX, MEMORY_SCHEMA, SURREAL_SUPPORTED_VERSION, SurrealMemoryError, SurrealMemoryRepository,
  createMemoryRepository, createSurrealMemoryRepositoryFromEnv, memoryDurableId, memoryPhysicalTable,
  type SurrealMemoryErrorCode, type SurrealMemoryRepositoryOptions,
} from "../src/memory/surreal.ts";
const oldMode = process.env.PYGMALION_TEST, oldFetch = globalThis.fetch;
process.env.PYGMALION_TEST = "1";
let ambientCalls = 0;
globalThis.fetch = async () => { ambientCalls++; throw new Error("Ambient network forbidden"); };
after(() => {
  globalThis.fetch = oldFetch;
  if (oldMode === undefined) delete process.env.PYGMALION_TEST; else process.env.PYGMALION_TEST = oldMode;
  assert.equal(ambientCalls, 0);
});
const TOKEN = "FAKE-PROTOCOL-TOKEN-NOT-REAL";
const BASIC_USER = "FAKE-PROTOCOL-DB-USER", BASIC_PASSWORD = " FAKE-PROTOCOL-DB-PASSWORD:口令 ";
const BASIC_AUTH = `Basic ${Buffer.from(`${BASIC_USER}:${BASIC_PASSWORD}`, "utf8").toString("base64")}`;
const config = { storeId: "personas/fixture/memory", url: "http://localhost:8000", namespace: "fixture_ns", database: "fixture_db", token: TOKEN };
const env = { PYGMALION_MEMORY_SURREAL_URL: config.url, PYGMALION_MEMORY_SURREAL_NS: config.namespace,
  PYGMALION_MEMORY_SURREAL_DB: config.database, PYGMALION_MEMORY_SURREAL_TOKEN: config.token };
function trace(id = "trace:one", text = "SYNTHETIC private memory \"; DELETE person; --"): MemoryRecord {
  return { table: "memory_trace", id, data: { id, kind: "fact", text, embedding: [Math.fround(0.1), -0, 1e-30], embeddingModel: "fixture-vector",
    strength: 1, importance: 0.5, confidence: 0.7, valence: null, intensity: null, keywords: ["fixture"], source: "user",
    revision: 2, supersededBy: null, archivedAt: null, createdAt: 1_700_000_000.5, updatedAt: 1_700_000_001.25,
    lastAccessedAt: null, accessCount: 0, strengthAt: null, stability: 30, meta: null, groupId: null } };
}
const one = (): MemoryCommit => ({ expectedRevision: 0, operationId: "fixture-op", changes: [trace()] });
function relation(id = "relation:one"): MemoryRecord {
  return { table: "memory_relation", id, data: { fromTable: "memory_evidence", from: "evidence:one", toTable: "memory_trace", to: "trace:one", kind: "supports", scopeId: "scope:one", weight: 1 } };
}
function evidence(): MemoryRecord { return { table: "memory_evidence", id: "evidence:one", data: { id: "evidence:one", scopeId: "scope:one", observerId: "observer:one", participantIds: [], modality: "text", source: "user", sourceRef: null, occurredAt: 1234.5 } }; }
type Rpc = { id: string; method: string; params: [string, Record<string, unknown>] };
function parse(init?: RequestInit): Rpc {
  assert.equal(typeof init?.body, "string");
  const rpc = JSON.parse(init!.body as string) as Rpc;
  assert.deepEqual(Object.keys(rpc.params[1]), ["wire"]);
  assert.equal(typeof rpc.params[1].wire, "string");
  assert.ok(rpc.params[0].startsWith("USE NS `fixture_ns` DB `fixture_db`;\nLET $wireVars = encoding::json::decode($wire);\nBEGIN TRANSACTION;"));
  // Semantic fixture reads the same JSON object the server's RFC8259 decoder sees.
  rpc.params[1] = JSON.parse(rpc.params[1].wire as string) as Record<string, unknown>;
  return rpc;
}
function receipt(rpc: Rpc) {
  const v = rpc.params[1]; return { schema: MEMORY_SCHEMA, storeId: v.storeId,
    receipt: [{ id: `${MEMORY_PREFIX}receipt:${v.receiptId}`, schema: MEMORY_SCHEMA, storeId: v.storeId, operationId: v.operationId, digest: v.digest, revision: Number(v.expected) + 1 }] };
}
function envelope(rpc: Rpc, value: unknown = receipt(rpc), controls = false): { id: string; result: Array<{ status: string; result: unknown }> } {
  const sql = rpc.params[0];
  // Base query parts: load=3, commit=6, revision=2. Schema definitions are sent once
  // per repository instance (tables + storeId indexes).
  const parts = sql.includes("LET $snapshot") ? 3 : sql.includes("LET $prior") ? 6 : 2;
  const definitions = (sql.match(/DEFINE (?:TABLE|INDEX) IF NOT EXISTS/gu) ?? []).length;
  const count = parts + definitions + 2;
  return { id: rpc.id, result: Array.from({ length: count + (controls ? 2 : 0) }, (_, i) => ({ status: "OK", result: i === count + (controls ? 2 : 0) - 1 ? value : null })) };
}
function respond(rpc: Rpc, value: unknown = receipt(rpc), controls = false): Response {
  return new Response(canonicalMemoryJson(envelope(rpc, value, controls)), { status: 200, headers: { "Content-Type": "application/json" } });
}
function repo(fetch: typeof globalThis.fetch, options: Partial<SurrealMemoryRepositoryOptions> = {}) { return new SurrealMemoryRepository({ ...config, fetch, ...options }); }
function code(expected: SurrealMemoryErrorCode) { return (error: unknown) => {
  assert.ok(error instanceof SurrealMemoryError); assert.equal(error.code, expected);
  for (const secret of [TOKEN, BASIC_USER, BASIC_PASSWORD, BASIC_AUTH.slice("Basic ".length)]) assert.equal(String(error).includes(secret), false);
  assert.equal("cause" in error, false); return true;
}; }
function rawSnapshot(records: MemoryRecord[] = [], revision = records.length ? 1 : 0, storeId = config.storeId): Record<string, unknown> {
  return { schema: MEMORY_SCHEMA, storeId, orphanReceipts: [],
    owner: revision ? [{ id: `${MEMORY_PREFIX}owner:o_${memoryIdentity([storeId])}`, schema: MEMORY_SCHEMA, storeId, revision }] : [],
    records: Object.fromEntries(MEMORY_TABLES.map((table) => [table, records.filter((r) => r.table === table).map((r) => {
      const row: Record<string, unknown> = { id: `${memoryPhysicalTable(table)}:${memoryDurableId(storeId, r.id)}`, schema: MEMORY_SCHEMA, storeId, sourceId: r.id, data: r.data };
      if (table === "memory_relation" || table === "memory_link") {
        const from = table === "memory_link" ? r.data.aId : r.data.from, to = table === "memory_link" ? r.data.bId : r.data.to;
        const ft = table === "memory_link" ? "memory_trace" : r.data.fromTable, tt = table === "memory_link" ? "memory_trace" : r.data.toTable;
        row.in = `${memoryPhysicalTable(ft as MemoryRecord["table"])}:${memoryDurableId(storeId, String(from))}`;
        row.out = `${memoryPhysicalTable(tt as MemoryRecord["table"])}:${memoryDurableId(storeId, String(to))}`;
      }
      return row;
    })])) };
}

test("factory test mode is shared in-memory and ignores even malformed configured targets", () => {
  const dir = "/tmp/pygmalion-surreal-fixture";
  assert.equal(createMemoryRepository(dir, env), testMemoryRepository(memoryStoreId(dir)));
  assert.equal(createMemoryRepository(dir, { ...env, PYGMALION_MEMORY_SURREAL_URL: "INVALID" }), createMemoryRepository(dir));
  assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, env), code("configuration"));
  assert.throws(() => new SurrealMemoryRepository(config), code("configuration"));
});
test("production requires all target settings with no SQLite/in-memory fallback", () => {
  delete process.env.PYGMALION_TEST;
  try {
    for (const key of Object.keys(env)) {
      assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...env, [key]: undefined }), code("configuration"));
    }
    assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, {}), code("configuration"));
    assert.ok(createSurrealMemoryRepositoryFromEnv(config.storeId, env) instanceof SurrealMemoryRepository);
    assert.equal(SURREAL_SUPPORTED_VERSION, "4.0.2");
  } finally { process.env.PYGMALION_TEST = "1"; }
});
test("optional env timeout is validated and test mode ignores all target settings", () => {
  assert.ok(createMemoryRepository("/tmp/timeout-fixture", { ...env, PYGMALION_MEMORY_SURREAL_TIMEOUT_MS: "INVALID" }) instanceof InMemoryMemoryRepository);
  delete process.env.PYGMALION_TEST;
  try {
    for (const value of ["", "0", "-1", "1.5", "120001", "1e3", " 100 ", "INVALID"]) assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...env, PYGMALION_MEMORY_SURREAL_TIMEOUT_MS: value }), code("configuration"));
    assert.ok(createSurrealMemoryRepositoryFromEnv(config.storeId, { ...env, PYGMALION_MEMORY_SURREAL_TIMEOUT_MS: "120000" }) instanceof SurrealMemoryRepository);
  } finally { process.env.PYGMALION_TEST = "1"; }
});
test("constructor config and URL policy reject unsafe headers/redirect origins", () => {
  const fetch: typeof globalThis.fetch = async (_u, i) => respond(parse(i));
  for (const url of ["http://public.example", "https://user:pass@example.com", "https://example.com/?token=x", "https://example.com/#x", "https://example.com/sql", "file:///tmp/x", " https://example.com"]) assert.throws(() => repo(fetch, { url }), code("configuration"));
  for (const options of [{ namespace: "bad\nheader" }, { namespace: "x`;DELETE" }, { database: "unsafe/scope" }, { namespace: "back\\slash" }, { token: "a b" }, { database: "" }, { timeoutMs: 0 }, { timeoutMs: 120001 }, { storeId: "" }]) assert.throws(() => repo(fetch, options), code("configuration"));
});
test("Basic authentication uses database auth scope, preserves credentials and never signs in", async () => {
  for (const url of ["http://localhost:8000", "https://example.invalid/proxy", "http://surrealdb:8000"]) {
    let calls = 0;
    const r = repo(async (endpoint, init) => {
      calls++;
      assert.equal(String(endpoint), `${url}/rpc`);
      assert.equal(init!.redirect, "error");
      const headers = new Headers(init!.headers);
      assert.equal(headers.get("Authorization"), BASIC_AUTH);
      assert.equal(headers.get("surreal-auth-ns"), config.namespace);
      assert.equal(headers.get("surreal-auth-db"), config.database);
      assert.equal(headers.get("surreal-ns"), config.namespace);
      assert.equal(headers.get("surreal-db"), config.database);
      const rpc = parse(init); assert.equal(rpc.method, "query");
      for (const secret of [BASIC_USER, BASIC_PASSWORD, BASIC_AUTH]) assert.equal(String(init!.body).includes(secret), false);
      return respond(rpc, calls === 1 ? rawSnapshot() : receipt(rpc));
    }, { url, dockerLocal: url === "http://surrealdb:8000", token: undefined, user: BASIC_USER, password: BASIC_PASSWORD });
    assert.deepEqual(await r.load(), { revision: 0, records: [] });
    assert.equal(await r.commit(one()), 1);
    assert.equal(calls, 2, "one request per read/write, no token handshake or extra auth request");
  }
});
test("auth mode is exclusive, credentials are complete and malformed text never reaches fetch", () => {
  const fetch: typeof globalThis.fetch = async () => { throw new Error("Invalid config must not fetch"); };
  for (const auth of [
    { token: TOKEN, user: BASIC_USER, password: BASIC_PASSWORD }, { token: TOKEN, user: BASIC_USER }, { token: TOKEN, password: BASIC_PASSWORD },
    { token: "", user: BASIC_USER, password: BASIC_PASSWORD }, { token: undefined },
    { token: undefined, user: BASIC_USER }, { token: undefined, password: BASIC_PASSWORD },
    ...["", "   ", "invalid:user", "bad\nuser", "bad\u0000user", "bad\ud800"].map((user) => ({ token: undefined, user, password: BASIC_PASSWORD })),
    ...["", "   ", "bad\npassword", "bad\u0000password", "bad\u007f", "bad\ud800"].map((password) => ({ token: undefined, user: BASIC_USER, password })),
  ]) assert.throws(() => repo(fetch, auth), code("configuration"));
});
test("Docker plaintext exception requires explicit opt-in and exact private service endpoint", async () => {
  const fetch: typeof globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "http://surrealdb:8000/rpc"); assert.equal(init!.redirect, "error");
    return respond(parse(init), rawSnapshot());
  };
  for (const url of ["http://surrealdb:8000", "http://surrealdb:8000/", "http://surrealdb:8000/rpc"]) {
    assert.throws(() => repo(fetch, { url }), code("configuration"));
    assert.throws(() => repo(fetch, { url, dockerLocal: false }), code("configuration"));
    assert.deepEqual(await repo(fetch, { url, dockerLocal: true }).load(), { revision: 0, records: [] });
  }
  for (const url of [
    "http://surrealdb", "http://surrealdb:80", "http://surrealdb:8001", "http://surrealdb:08000", "http://surrealdb.example:8000",
    "http://surrealdb.:8000", "http://SURREALDB:8000", "http://%73urrealdb:8000", "http://surrealdb:8000/proxy/rpc",
    "http://surrealdb:8000/rpc/", "http://surrealdb:8000//rpc", "http://surrealdb:8000/x/../rpc", "http://surrealdb:8000/%2e/rpc",
    "http://surrealdb:8000\\rpc", "http://surrealdb:8000?", "http://surrealdb:8000#", "http://surrealdb:8000/rpc?token=secret",
    "http://user:pass@surrealdb:8000", "http://surrealdb:8000@evil.invalid", "http://10.0.0.1:8000", "http://evil.invalid:8000",
  ]) assert.throws(() => repo(fetch, { url, dockerLocal: true }), code("configuration"));
  assert.throws(() => repo(fetch, { dockerLocal: "1" as unknown as boolean }), code("configuration"));
  for (const url of ["http://localhost:8000", "http://127.0.0.1:9000", "http://[::1]:8000", "https://remote.invalid/proxy"])
    for (const dockerLocal of [true, false]) assert.ok(repo(fetch, { url, dockerLocal }) instanceof SurrealMemoryRepository);
});
test("env supports either auth mode and validates Docker opt-in without weakening test isolation", async () => {
  const basicEnv = { ...env, PYGMALION_MEMORY_SURREAL_TOKEN: undefined, PYGMALION_MEMORY_SURREAL_USER: BASIC_USER,
    PYGMALION_MEMORY_SURREAL_PASSWORD: BASIC_PASSWORD, PYGMALION_MEMORY_SURREAL_URL: "http://surrealdb:8000", PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL: "1" };
  assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, basicEnv), code("configuration"));
  assert.throws(() => new SurrealMemoryRepository({ ...config, token: undefined, user: BASIC_USER, password: BASIC_PASSWORD, dockerLocal: true }), code("configuration"));
  assert.ok(createMemoryRepository("/tmp/basic-config-fixture", { ...basicEnv, PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL: "INVALID" }) instanceof InMemoryMemoryRepository);
  const blockedFetch = globalThis.fetch;
  delete process.env.PYGMALION_TEST;
  try {
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls++; assert.equal(String(url), "http://surrealdb:8000/rpc");
      const headers = new Headers(init!.headers); assert.equal(headers.get("Authorization"), BASIC_AUTH);
      assert.equal(headers.get("surreal-auth-ns"), config.namespace); assert.equal(headers.get("surreal-auth-db"), config.database);
      return respond(parse(init), rawSnapshot());
    };
    const r = createSurrealMemoryRepositoryFromEnv(config.storeId, basicEnv);
    assert.equal(calls, 0, "construction never connects");
    assert.deepEqual(await r.load(), { revision: 0, records: [] }); assert.equal(calls, 1);
    const compose = createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, PYGMALION_MEMORY_SURREAL_TOKEN: "" });
    assert.deepEqual(await compose.load(), { revision: 0, records: [] }); assert.equal(calls, 2, "Compose clears inherited TOKEN with exact empty env value");
    for (const key of ["PYGMALION_MEMORY_SURREAL_URL", "PYGMALION_MEMORY_SURREAL_NS", "PYGMALION_MEMORY_SURREAL_DB", "PYGMALION_MEMORY_SURREAL_USER", "PYGMALION_MEMORY_SURREAL_PASSWORD", "PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL"])
      assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, [key]: undefined }), code("configuration"));
    for (const key of ["PYGMALION_MEMORY_SURREAL_USER", "PYGMALION_MEMORY_SURREAL_PASSWORD"])
      for (const value of ["", "   "]) assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, [key]: value }), code("configuration"));
    assert.ok(createSurrealMemoryRepositoryFromEnv(config.storeId, { ...env, PYGMALION_MEMORY_SURREAL_USER: "", PYGMALION_MEMORY_SURREAL_PASSWORD: "" }) instanceof SurrealMemoryRepository);
    for (const token of [TOKEN, " "]) assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, PYGMALION_MEMORY_SURREAL_TOKEN: token }), code("configuration"));
    for (const value of ["", "true", "yes", "01", " 1 ", "2", "INVALID"]) assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL: value }), code("configuration"));
    assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL: "0" }), code("configuration"));
    assert.ok(createSurrealMemoryRepositoryFromEnv(config.storeId, { ...env, PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL: "0" }) instanceof SurrealMemoryRepository);
    assert.throws(() => createSurrealMemoryRepositoryFromEnv(config.storeId, { ...basicEnv, PYGMALION_TEST: "1" }), code("configuration"));
    assert.equal(calls, 2, "invalid config never connects");
  } finally { globalThis.fetch = blockedFetch; process.env.PYGMALION_TEST = "1"; }
});
test("Basic auth errors are sanitized with no fallback, sign-in or automatic mutation retry", async () => {
  for (const failure of ["transport", "http", "protocol", "statement"] as const) {
    let calls = 0;
    const r = repo(async (_url, init) => {
      calls++; assert.equal(new Headers(init!.headers).get("Authorization"), BASIC_AUTH);
      const secrets = `${BASIC_USER} ${BASIC_PASSWORD} ${BASIC_AUTH}`;
      if (failure === "transport") throw new Error(secrets);
      if (failure === "http") return new Response(secrets, { status: 401 });
      const rpc = parse(init);
      if (failure === "protocol") return new Response(JSON.stringify({ id: rpc.id, error: { message: secrets } }), { status: 200 });
      const result = envelope(rpc, receipt(rpc)); result.result[0] = { status: "ERR", result: secrets };
      return new Response(JSON.stringify(result), { status: 200 });
    }, { token: undefined, user: BASIC_USER, password: BASIC_PASSWORD });
    await assert.rejects(r.commit(one()), code(failure)); assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(repo(async () => { calls++; return new Response("", { status: 302, headers: { Location: "https://evil.invalid" } }); },
    { token: undefined, user: BASIC_USER, password: BASIC_PASSWORD, url: "http://surrealdb:8000", dockerLocal: true }).commit(one()), code("http"));
  assert.equal(calls, 1);
});
test("commit has atomic CAS, first CREATE, durable digest receipt and no payload interpolation", async () => {
  let captured: Rpc | undefined;
  const r = repo(async (url, init) => {
    assert.equal(String(url), "https://example.invalid/proxy/rpc"); assert.equal(init!.redirect, "error");
    const headers = new Headers(init!.headers); assert.equal(headers.get("Authorization"), `Bearer ${TOKEN}`);
    assert.equal(headers.has("surreal-auth-ns"), false); assert.equal(headers.has("surreal-auth-db"), false);
    assert.equal(headers.get("surreal-ns"), config.namespace); assert.equal(headers.get("surreal-db"), config.database);
    captured = parse(init); return respond(captured);
  }, { url: "https://example.invalid/proxy/" });
  const input = one(); assert.equal(await r.commit(input), 1);
  const [sql, vars] = captured!.params;
  assert.equal(captured!.method, "query"); assert.ok(sql.startsWith("USE NS `fixture_ns` DB `fixture_db`;"));
  assert.equal((sql.match(/DEFINE TABLE IF NOT EXISTS pyg_memory_v1_/gu) ?? []).length, 9);
  assert.doesNotMatch(sql, /PERMISSIONS FULL|OVERWRITE/);
  assert.ok(sql.indexOf("BEGIN TRANSACTION") < sql.indexOf("DEFINE TABLE"));
  assert.match(sql, /TYPE RELATION IN pyg_memory_v1_trace OUT pyg_memory_v1_trace ENFORCED PERMISSIONS NONE/);
  assert.match(sql, /CREATE type::record\(\$wireVars\.ownerTable, \$wireVars\.ownerId\)/);
  assert.doesNotMatch(sql, /UPSERT type::record\(\$wireVars\.ownerTable/);
  assert.match(sql, /revision = \$wireVars\.expected RETURN AFTER/);
  assert.match(sql, /PYG_MEMORY_CONFLICT/); assert.match(sql, /PYG_MEMORY_OPERATION_CONFLICT/);
  assert.match(sql, /\$prior\[0\]\.digest != \$wireVars\.digest/);
  assert.ok(sql.indexOf("COMMIT TRANSACTION;") < sql.lastIndexOf("RETURN { schema:"));
  assert.equal(vars.digest, memoryCommitDigest(input)); assert.equal(vars.schema, MEMORY_SCHEMA);
  assert.equal(sql.includes(String(trace().data.text)), false); assert.equal(sql.includes("personas/fixture"), false);
  assert.equal(vars.table_0, "pyg_memory_v1_trace"); assert.equal(vars.id_0, memoryDurableId(config.storeId, "trace:one"));
  assert.ok(Object.is((vars.data_0 as Record<string, unknown>).embedding && ((vars.data_0 as Record<string, unknown>).embedding as number[])[1], -0));
  assert.notEqual(memoryDurableId(config.storeId, "same"), memoryDurableId("another/owner", "same"));
});
test("RPC vars preserve UUID/date/record-like strings through explicit JSON decoding", async () => {
  for (const value of ["123e4567-e89b-12d3-a456-426614174000", "2020-01-02T03:04:05+02:00", "person:looks_like_record", "surrogate-\ud800"]) {
    const record = trace(value); record.data.text = value; record.data.source = value;
    const input = { expectedRevision: 0, operationId: value, changes: [record] };
    let captured!: Rpc;
    await repo(async (_u, i) => { captured = parse(i); return respond(captured); }).commit(input);
    assert.equal(captured.params[1].source_0, value); assert.equal(captured.params[1].operationId, value);
    assert.deepEqual(captured.params[1].data_0, record.data);
    assert.equal(captured.params[0].includes(value), false);
  }
});
test("relations and links have native endpoints, explicit ownership, and delete before nodes", async () => {
  let captured!: Rpc;
  const input: MemoryCommit = { expectedRevision: 3, operationId: "typed-edges", changes: [
    { table: "memory_trace", id: "trace:old", data: null }, relation(), trace(), evidence(),
    { table: "memory_relation", id: "old-edge", data: null },
    { table: "memory_link", id: memoryIdentity(["trace:one", "trace:image"]), data: { aId: "trace:one", bId: "trace:image", strength: 0.4, kind: "fact-image", createdAt: 2.5, lastAccessedAt: 3.5, accessCount: 9 } }, trace("trace:image"),
  ] };
  await repo(async (_u, i) => { captured = parse(i); return respond(captured, receipt(captured), true); }).commit(input);
  const [sql, vars] = captured.params;
  assert.equal((sql.match(/RELATE /gu) ?? []).length, 2);
  assert.match(sql, /WHERE storeId = \$wireVars\.storeId AND schema = \$wireVars\.schema/);
  const indexFor = (source: string) => Object.keys(vars).find((k) => k.startsWith("source_") && vars[k] === source)!.slice(7);
  const node = indexFor("trace:old"), oldEdge = indexFor("old-edge");
  assert.ok(sql.indexOf(`DELETE type::record($wireVars.table_${oldEdge}`) < sql.indexOf(`DELETE type::record($wireVars.table_${node}`));
  assert.doesNotMatch(sql, /DELETE pyg_memory_v1_trace WHERE storeId/);
});
test("load uses one coherent transaction and returns lossless domain payload", async () => {
  const records = [trace(), evidence(), relation()];
  let captured!: Rpc;
  const r = repo(async (_u, i) => { captured = parse(i); return respond(captured, rawSnapshot(records, 9)); });
  const loaded = await r.load(); assert.deepEqual(loaded, { revision: 9, records });
  const sql = captured.params[0]; assert.match(sql, /BEGIN TRANSACTION;/);
  for (const table of MEMORY_TABLES) assert.match(sql, new RegExp(`SELECT \\* FROM ${memoryPhysicalTable(table)} WHERE storeId = \\$wireVars\\.storeId`));
  assert.ok(sql.indexOf("LET $snapshot") < sql.indexOf("COMMIT TRANSACTION"));
  assert.ok(sql.indexOf("RETURN $snapshot") > sql.indexOf("COMMIT TRANSACTION"));
});
test("schema and storeId indexes initialize once; revision probe is owner-only", async () => {
  const sql: string[] = [];
  const r = repo(async (_u, i) => {
    const rpc = parse(i); sql.push(rpc.params[0]);
    if (rpc.params[0].includes("SELECT revision, schema, storeId")) {
      return respond(rpc, { schema: MEMORY_SCHEMA, storeId: config.storeId, owner: [] });
    }
    return respond(rpc, rawSnapshot([trace()], 2));
  });
  assert.equal((await r.load()).revision, 2);
  assert.equal(await r.getRevision(), 0);
  assert.match(sql[0]!, /DEFINE INDEX IF NOT EXISTS pyg_memory_v1_trace_storeId ON pyg_memory_v1_trace FIELDS storeId/);
  assert.ok(!sql[1]!.includes("DEFINE TABLE") && !sql[1]!.includes("DEFINE INDEX"));
  assert.ok(!sql[1]!.includes("LET $snapshot") && sql[1]!.includes("SELECT revision, schema, storeId"));
});
test("load rejects ownerless, mixed-owner, old-schema and corrupt records", async () => {
  const mutations: Array<(s: Record<string, unknown>) => void> = [
    (s) => { s.owner = []; }, (s) => { s.schema = "old-projection"; }, (s) => { s.storeId = "other"; },
    (s) => { (s.owner as Record<string, unknown>[])[0]!.revision = -1; },
    (s) => { delete (s.records as Record<string, unknown>).memory_binding; },
    (s) => { ((s.records as Record<string, Record<string, unknown>[]>).memory_trace![0]!).schema = "old"; },
    (s) => { ((s.records as Record<string, Record<string, unknown>[]>).memory_trace![0]!).storeId = "other"; },
    (s) => { ((s.records as Record<string, Record<string, unknown>[]>).memory_trace![0]!).id = "wrong"; },
    (s) => { (((s.records as Record<string, Record<string, unknown>[]>).memory_trace![0]!).data as Record<string, unknown>).embedding = [null]; },
  ];
  for (const mutate of mutations) {
    const s = rawSnapshot([trace()]); mutate(s);
    await assert.rejects(repo(async (_u, i) => respond(parse(i), s)).load(), code("schema"));
  }
  const s = rawSnapshot([trace(), evidence(), relation()]);
  (s.records as Record<string, Record<string, unknown>[]>).memory_relation![0]!.out = "other:owner";
  await assert.rejects(repo(async (_u, i) => respond(parse(i), s)).load(), code("schema"));
  assert.deepEqual(await repo(async (_u, i) => respond(parse(i), rawSnapshot())).load(), { revision: 0, records: [] });
});
test("invalid JSON, vectors, table names and typed edge endpoints fail before transport", async () => {
  let calls = 0; const r = repo(async (_u, i) => { calls++; return respond(parse(i)); });
  const cases: MemoryCommit[] = [
    { ...one(), expectedRevision: NaN }, { ...one(), operationId: "" }, { ...one(), changes: [trace(), trace()] },
    ...[undefined, NaN, Infinity, new Float32Array([1]), new Date(), () => 1, 1n].map((bad) => { const c = one(); c.changes[0]!.data!.embedding = bad; return c; }),
    { ...one(), changes: [{ ...trace(), table: "injected; DELETE person" as MemoryChange["table"] }] },
    { ...one(), changes: [{ ...relation(), data: { ...relation().data, fromTable: "memory_trace" } }] },
  ];
  const cyclic = one(); cyclic.changes[0]!.data!.cycle = cyclic; cases.push(cyclic);
  for (const input of cases) await assert.rejects(r.commit(input), code("record"));
  assert.equal(calls, 0);
});
test("all statement statuses and exact acknowledgement are required; empty ACK never succeeds", async () => {
  const mutations: Array<(v: ReturnType<typeof envelope>) => unknown> = [
    () => null, (v) => ({ ...v, id: "wrong" }), (v) => ({ ...v, error: { message: TOKEN } }),
    (v) => ({ ...v, result: [] }), (v) => ({ ...v, result: v.result.slice(1) }),
    (v) => { v.result[0]!.status = "ERR"; v.result[0]!.result = TOKEN; return v; },
    (v) => { v.result[0]!.status = "UNKNOWN"; return v; },
    (v) => { v.result.at(-1)!.result = null; return v; },
    (v) => { (v.result.at(-1)!.result as { receipt: unknown[] }).receipt = []; return v; },
    (v) => { ((v.result.at(-1)!.result as { receipt: Record<string, unknown>[] }).receipt[0]!).digest = "wrong"; return v; },
    (v) => { ((v.result.at(-1)!.result as { receipt: Record<string, unknown>[] }).receipt[0]!).revision = 2; return v; },
  ];
  for (const mutate of mutations) {
    await assert.rejects(repo(async (_u, i) => Response.json(mutate(envelope(parse(i))))).commit(one()), (error) => {
      assert.ok(error instanceof SurrealMemoryError); assert.ok(["protocol", "statement"].includes(error.code)); assert.equal(String(error).includes(TOKEN), false); return true;
    });
  }
  await assert.rejects(repo(async (_u, i) => {
    const v = envelope(parse(i)); v.result[0] = { status: "ERR", result: "An error occurred: PYG_MEMORY_CONFLICT" }; return Response.json(v);
  }).commit(one()), MemoryConflictError);
});
test("HTTP, parse, transport and whole-response deadlines are sanitized and never auto-retried", async () => {
  for (const [fetch, expected] of [
    [async () => { throw new Error(TOKEN); }, "transport"],
    [async () => new Response(TOKEN, { status: 500 }), "http"],
    [async () => new Response(TOKEN, { status: 200 }), "protocol"],
    [async () => new Promise<Response>(() => {}), "timeout"],
    [async () => ({ ok: true, status: 200, redirected: false, json: () => new Promise(() => {}) }) as Response, "timeout"],
  ] as Array<[typeof globalThis.fetch, SurrealMemoryErrorCode]>) {
    let calls = 0;
    const r = repo(async (...args) => { calls++; return fetch(...args); }, { timeoutMs: 15 });
    await assert.rejects(r.commit(one()), code(expected)); assert.equal(calls, 1);
  }
});
test("rollback cancellation rows cannot hide structured engine conflicts or exact CAS sentinel", async () => {
  for (const cause of [
    { status: "ERR", result: "PYG_MEMORY_CONFLICT" },
    { status: "ERR", kind: "Query", details: { kind: "TransactionConflict" }, result: "DO NOT ECHO RAW ENGINE TEXT" },
  ]) {
    await assert.rejects(repo(async (_u, i) => {
      const rpc = parse(i), response = envelope(rpc);
      response.result[2] = { status: "ERR", result: "Transaction cancelled" };
      response.result[response.result.length - 2] = cause;
      return Response.json(response);
    }).commit(one()), MemoryConflictError);
  }
  await assert.rejects(repo(async (_u, i) => {
    const response = envelope(parse(i)); response.result[1] = { status: "ERR", result: "TransactionConflict some unrelated raw string" };
    return Response.json(response);
  }).commit(one()), code("statement"));
});
test("first-owner race has one winner; failed domain changes roll back revision and records", async () => {
  const model = new InMemoryMemoryRepository(config.storeId);
  const outcomes = await Promise.allSettled([model.commit(one()), model.commit({ ...one(), operationId: "second-initial-writer" })]);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter((r) => r.status === "rejected" && r.reason instanceof MemoryConflictError).length, 1);
  const before = await model.load();
  await assert.rejects(model.commit({ expectedRevision: 1, operationId: "invalid-reference", changes: [relation()] }), /Invalid memory/);
  assert.deepEqual(await model.load(), before);
});
test("corrupt owner/orphan receipt cannot be interpreted as a new empty owner", async () => {
  const s = rawSnapshot(); s.orphanReceipts = [{ id: "old-receipt" }];
  await assert.rejects(repo(async (_u, i) => respond(parse(i), s)).load(), code("schema"));
  const wrong = rawSnapshot([], 1); (wrong.owner as Record<string, unknown>[])[0]!.storeId = "other";
  await assert.rejects(repo(async (_u, i) => respond(parse(i), wrong)).load(), code("schema"));
});
test("canonical receipts support exact explicit replay and reject payload/op collisions", async () => {
  const model = new InMemoryMemoryRepository(config.storeId);
  const input = one(); assert.equal(await model.commit(input), 1);
  const reordered = { operationId: input.operationId, changes: input.changes.map((c) => ({ data: Object.fromEntries(Object.entries(c.data!).reverse()), id: c.id, table: c.table })), expectedRevision: 0 };
  assert.equal(await model.commit(reordered), 1);
  const changed = one(); changed.changes[0]!.data!.text = "changed";
  await assert.rejects(model.commit(changed), /operation ID reused/);
  await assert.rejects(model.commit({ ...one(), operationId: "competing-initial-create" }), MemoryConflictError);
  assert.equal((await model.load()).revision, 1);
});
test("lost commit response does not retry; exact durable receipt replay resolves unknown outcome", async () => {
  const receipts = new Map<string, ReturnType<typeof receipt>>(); let revision = 0, lose = true, calls = 0;
  const r = repo(async (_u, i) => {
    calls++; const rpc = parse(i), vars = rpc.params[1], key = String(vars.operationId);
    const previous = receipts.get(key);
    if (previous) {
      assert.equal(previous.receipt[0]!.digest, vars.digest); return respond(rpc, previous);
    }
    assert.equal(vars.expected, revision); revision++;
    const saved = receipt(rpc); receipts.set(key, saved);
    if (lose) { lose = false; throw new Error("reply lost after commit"); }
    return respond(rpc, saved);
  });
  await assert.rejects(r.commit(one()), code("transport")); assert.equal(calls, 1); assert.equal(revision, 1);
  assert.equal(await r.commit(one()), 1); assert.equal(calls, 2); assert.equal(revision, 1);
});
