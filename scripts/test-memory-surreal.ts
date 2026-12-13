/**
 * Isolated HTTP/SurrealQL contract tests only: no database server or credentials.
 * Run: PYGMALION_TEST=1 node --experimental-strip-types --test scripts/test-memory-surreal.ts
 * The in-memory transport below is not a SurrealQL parser or a live integration test.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ProjectionRecord } from "../src/memory/model.ts";
import type { SurrealMemoryProjectionErrorCode, SurrealMemoryProjectionOptions } from "../src/memory/surreal.ts";

const oldMode = process.env["PYGMALION_TEST"];
const oldFetch = globalThis.fetch;
process.env["PYGMALION_TEST"] = "1";
let ambientFetchCalls = 0;
globalThis.fetch = async () => {
  ambientFetchCalls++;
  throw new Error("Ambient network fetch is forbidden in this isolated test.");
};
const { SurrealMemoryProjection, SurrealMemoryProjectionError, createSurrealMemoryProjectionFromEnv } =
  await import("../src/memory/surreal.ts");
after(() => {
  globalThis.fetch = oldFetch;
  if (oldMode === undefined) delete process.env["PYGMALION_TEST"];
  else process.env["PYGMALION_TEST"] = oldMode;
  assert.equal(ambientFetchCalls, 0, "no ambient/network transport was called");
});

const TOKEN = "FAKE-CONTRACT-TEST-TOKEN-NOT-A-CREDENTIAL";
const config = { url: "http://localhost:8000", namespace: "contract_ns", database: "contract_db", token: TOKEN };
const fakeEnv = {
  PYGMALION_MEMORY_SURREAL_URL: config.url,
  PYGMALION_MEMORY_SURREAL_NS: config.namespace,
  PYGMALION_MEMORY_SURREAL_DB: config.database,
  PYGMALION_MEMORY_SURREAL_TOKEN: config.token,
};
const one: ProjectionRecord[] = [{ table: "memory_trace", id: "trace:one", data: { text: "synthetic memory" } }];

type Rpc = { id: string; method: string; params: [string, Record<string, unknown>] };
type Capture = { url: string; init: RequestInit; rpc: Rpc };
function rpcOf(init?: RequestInit): Rpc {
  assert.equal(typeof init?.body, "string");
  return JSON.parse(init!.body as string) as Rpc;
}
function linesOf(rpc: Rpc): string[] { return rpc.params[0].split("\n"); }
function okRows(rpc: Rpc, controls = false): Record<string, unknown>[] {
  return linesOf(rpc).filter((line) => controls || !/^(BEGIN|COMMIT) TRANSACTION;$/u.test(line))
    .map((line) => ({ status: "OK", time: "1us", result: line === "RETURN $ack;" ? rpc.params[1]["ack"] : null }));
}
function okResponse(rpc: Rpc, controls = false): Response {
  return Response.json({ id: rpc.id, result: okRows(rpc, controls) });
}
function recording(controls = false): { calls: Capture[]; fetch: typeof globalThis.fetch } {
  const calls: Capture[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const rpc = rpcOf(init);
    calls.push({ url: String(url), init: init!, rpc });
    return okResponse(rpc, controls);
  };
  return { calls, fetch };
}
function projection(fetch: typeof globalThis.fetch, options: Partial<SurrealMemoryProjectionOptions> = {}): InstanceType<typeof SurrealMemoryProjection> {
  return new SurrealMemoryProjection({ ...config, fetch, ...options });
}
function errorWith(code: SurrealMemoryProjectionErrorCode): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof SurrealMemoryProjectionError);
    assert.equal(error.code, code);
    assert.equal("cause" in error, false);
    assert.equal(String(error).includes(TOKEN), false);
    assert.equal(JSON.stringify(error).includes(TOKEN), false);
    return true;
  };
}
function relation(id = "edge:one", extra: Record<string, unknown> = {}): ProjectionRecord {
  return {
    table: "memory_relation", id,
    data: {
      fromTable: "memory_evidence", from: "evidence:one", toTable: "memory_trace", to: "trace:one",
      kind: "supports", scopeId: "scope:synthetic", weight: 0.75, ...extra,
    },
  };
}

test("import, no configuration, and blank configuration never enable I/O", () => {
  assert.equal(ambientFetchCalls, 0);
  assert.equal(createSurrealMemoryProjectionFromEnv({}), null);
  assert.equal(createSurrealMemoryProjectionFromEnv({
    PYGMALION_MEMORY_SURREAL_URL: "", PYGMALION_MEMORY_SURREAL_NS: " ",
    PYGMALION_MEMORY_SURREAL_DB: "", PYGMALION_MEMORY_SURREAL_TOKEN: "",
  }), null);
});

test("every partial configuration errors, without disclosing values (also in test mode)", () => {
  const entries = Object.entries(fakeEnv);
  for (let mask = 1; mask < 15; mask++) {
    const env = Object.fromEntries(entries.filter((_v, i) => (mask & (1 << i)) !== 0));
    assert.throws(() => createSurrealMemoryProjectionFromEnv(env), errorWith("configuration"));
  }
  assert.throws(() => createSurrealMemoryProjectionFromEnv({ ...fakeEnv, PYGMALION_MEMORY_SURREAL_TOKEN: " " }), errorWith("configuration"));
});

test("remote projection explicitly requires a persistent commit barrier", () => {
  const stub = recording();
  assert.equal(projection(stub.fetch).requiresCommitBarrier, true);
  assert.equal(stub.calls.length, 0);
});

test("test mode disables env factory; explicit injected transport is the only enabled test path", async () => {
  assert.equal(createSurrealMemoryProjectionFromEnv(fakeEnv), null);
  assert.equal(createSurrealMemoryProjectionFromEnv({ ...fakeEnv, PYGMALION_TEST: "0" }), null);
  assert.throws(() => new SurrealMemoryProjection(config), errorWith("configuration"));
  const stub = recording();
  await projection(stub.fetch).apply(one);
  assert.equal(stub.calls.length, 1);
});

test("production factory only constructs; test guard is rechecked before apply", async () => {
  delete process.env["PYGMALION_TEST"];
  let instance: InstanceType<typeof SurrealMemoryProjection>;
  try {
    assert.equal(createSurrealMemoryProjectionFromEnv({ ...fakeEnv, PYGMALION_TEST: "1" }), null);
    const result = createSurrealMemoryProjectionFromEnv(fakeEnv);
    assert.ok(result instanceof SurrealMemoryProjection);
    instance = result;
    assert.equal(ambientFetchCalls, 0);
  } finally {
    process.env["PYGMALION_TEST"] = "1";
  }
  await assert.rejects(instance.apply(one), errorWith("configuration"));
});

test("remote HTTPS and localhost/loopback HTTP are allowed; RPC/base prefixes normalize", async () => {
  const cases = [
    ["http://localhost:8000", "http://localhost:8000/rpc"],
    ["http://127.0.0.1:8000/", "http://127.0.0.1:8000/rpc"],
    ["http://127.2.3.4:8000/rpc/", "http://127.2.3.4:8000/rpc"],
    ["http://[::1]:8000", "http://[::1]:8000/rpc"],
    ["https://surreal.example.test/proxy/", "https://surreal.example.test/proxy/rpc"],
    ["https://surreal.example.test/proxy/rpc", "https://surreal.example.test/proxy/rpc"],
  ];
  for (const [url, expected] of cases) {
    const stub = recording();
    await projection(stub.fetch, { url: url! }).apply(one);
    assert.equal(stub.calls[0]!.url, expected);
  }
});

test("unsafe URLs, URL credentials, query/fragment, and misleading /sql endpoints fail closed", () => {
  const stub = recording();
  for (const url of [
    "http://surreal.example.test", "http://192.168.1.2:8000", "http://0.0.0.0:8000", "http://[::]:8000",
    "http://localhost.evil.test", "http://localhost@evil.test", "http://127.0.0.1.evil.test",
    "ftp://localhost", "file:///tmp/db", "ws://localhost:8000", "not-a-url", "",
    `https://name:${TOKEN}@surreal.example.test`, `https://surreal.example.test?token=${TOKEN}`,
    `https://surreal.example.test/#${TOKEN}`, "https://surreal.example.test?", "https://surreal.example.test#",
    " https://surreal.example.test", "https://surreal.example.test\n", "https://surreal.example.test/sql",
  ]) assert.throws(() => projection(stub.fetch, { url }), errorWith("configuration"));
  assert.equal(stub.calls.length, 0);
});

test("config rejects header injection, missing fields and invalid deadline without leaking token", () => {
  const stub = recording();
  for (const field of ["namespace", "database", "token"] as const) {
    for (const value of ["", " ", "bad\r\nInjected: value", `${TOKEN}\u0000`, "中文"])
      assert.throws(() => projection(stub.fetch, { [field]: value }), errorWith("configuration"));
  }
  for (const timeoutMs of [0, -1, 0.5, Infinity, NaN, 120_001])
    assert.throws(() => projection(stub.fetch, { timeoutMs }), errorWith("configuration"));
  const publicState = JSON.parse(JSON.stringify(projection(stub.fetch))) as Record<string, unknown>;
  delete publicState["requiresCommitBarrier"]; // A non-secret public capability flag may be enumerable.
  assert.deepEqual(publicState, {}, "private fields hide credentials from normal inspection");
});

test("HTTP envelope uses auth/header selection, explicit deadline, redirect:error and no token in URL/body", async () => {
  const stub = recording();
  await projection(stub.fetch).apply(one);
  const { url, init, rpc } = stub.calls[0]!;
  const headers = new Headers(init.headers);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
  assert.equal(headers.get("surreal-ns"), config.namespace);
  assert.equal(headers.get("surreal-db"), config.database);
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(url.includes(TOKEN), false);
  assert.equal(String(init.body).includes(TOKEN), false);
  assert.equal(rpc.method, "query");
});

test("empty batch is a no-op", async () => {
  const stub = recording();
  await projection(stub.fetch).apply([]);
  assert.equal(stub.calls.length, 0);
});

test("malicious IDs, text and edge metadata remain JSON variables, never SurrealQL syntax", async () => {
  const evilId = "id:⟨'; DELETE memory_trace; --\n\\\"⟩";
  const evilText = "秘密合成文本'; COMMIT TRANSACTION; REMOVE DATABASE x; --";
  const evilFrom = "from'); DELETE memory_evidence; --";
  const evilTo = "to`)->memory_relation->memory_trace:all; --";
  const edgeId = "edge'; CANCEL TRANSACTION; --";
  const records: ProjectionRecord[] = [
    relation(edgeId, { from: evilFrom, to: evilTo, kind: evilText, scopeId: evilId }),
    { table: "memory_trace", id: evilId, data: { id: evilId, text: evilText, in: "source field", out: "source field" } },
    { table: "memory_evidence", id: evilFrom, data: { text: evilText } },
    { table: "memory_trace", id: evilTo, data: { text: evilText } },
    { table: "memory_episode", id: "delete' ; DELETE memory_trace; --", data: null },
  ];
  const before = JSON.stringify(records);
  const stub = recording();
  await projection(stub.fetch).apply(records);
  assert.equal(JSON.stringify(records), before, "input must not mutate");
  assert.equal(stub.calls.length, 1);
  const [sql, vars] = stub.calls[0]!.rpc.params;
  for (const malicious of [evilId, evilText, evilFrom, evilTo, edgeId]) assert.equal(sql.includes(malicious), false);
  assert.equal(vars["id_0"], evilId);
  assert.deepEqual(vars["data_0"], records[1]!.data, "source reserved fields stay under data");
  assert.equal(vars["from_3"], evilFrom);
  assert.equal(vars["to_3"], evilTo);
  assert.equal(vars["id_3"], edgeId);
  assert.ok(sql.includes("CONTENT { sourceId: $id_0, data: $data_0 }"));
  assert.ok(sql.includes("RELATE (type::record($from_table_3, $from_3))->(type::record($table_3, $id_3))->(type::record($to_table_3, $to_3))"));
  assert.equal(sql.includes("type::thing"), false);
});

test("one transaction covers all four tables, typed deletes and deterministic native edge replacement", async () => {
  const stub = recording();
  await projection(stub.fetch).apply([
    relation(),
    { table: "memory_trace", id: "trace:old", data: null },
    { table: "memory_episode", id: "episode:one", data: {} },
    { table: "memory_evidence", id: "evidence:one", data: {} },
    ...one,
    { table: "memory_relation", id: "edge:old", data: null },
  ]);
  assert.equal(stub.calls.length, 1);
  const rpc = stub.calls[0]!.rpc;
  const lines = linesOf(rpc);
  assert.equal(lines[0], "BEGIN TRANSACTION;");
  assert.deepEqual(lines.slice(-2), ["COMMIT TRANSACTION;", "RETURN $ack;"]);
  assert.equal(lines.filter((s) => s.startsWith("BEGIN")).length, 1);
  assert.equal(lines.filter((s) => s.startsWith("COMMIT")).length, 1);
  assert.equal(lines.filter((s) => s.startsWith("UPSERT")).length, 3);
  const relateIndex = lines.findIndex((s) => s.startsWith("RELATE"));
  assert.ok(relateIndex > lines.findLastIndex((s) => s.startsWith("UPSERT")));
  assert.equal(lines[relateIndex - 1], "DELETE type::record($table_4, $id_4) RETURN NONE;");
  assert.equal(rpc.params[1]["table_3"], "memory_relation");
  assert.equal(rpc.params[1]["id_3"], "edge:old");
  assert.equal(rpc.params[1]["table_5"], "memory_trace");
  assert.equal(rpc.params[1]["id_5"], "trace:old");
});

test("same table/id snapshots use last write; unrelated table/id keys cannot collide", async () => {
  const stub = recording();
  await projection(stub.fetch).apply([
    { table: "memory_trace", id: "same", data: { version: 1 } },
    { table: "memory_trace", id: "same", data: null },
    { table: "memory_trace", id: "same", data: { version: 2 } },
    { table: "memory_episode", id: "same", data: {} },
    { table: "memory_evidence", id: "gone", data: {} },
    { table: "memory_evidence", id: "gone", data: null },
    relation("edge:gone"), { table: "memory_relation", id: "edge:gone", data: null },
  ]);
  const [sql, vars] = stub.calls[0]!.rpc.params;
  assert.deepEqual(vars["data_0"], { version: 2 });
  assert.equal(vars["table_1"], "memory_episode");
  assert.equal(vars["id_1"], "same");
  assert.equal(sql.includes("RELATE"), false);
  assert.equal(sql.split("\n").filter((s) => s.startsWith("DELETE")).length, 2);
});

test("invalid records/JSON/endpoint tables reject the entire batch before transport", async () => {
  const cyclic: Record<string, unknown> = {}; cyclic["self"] = cyclic;
  const invalid: unknown[] = [
    { table: "memory_trace; DELETE memory_trace", id: "x", data: {} },
    { table: "memory_trace", id: "", data: {} },
    { table: "memory_trace", id: 1, data: {} },
    { table: "memory_trace", id: "x", data: [] },
    { table: "memory_trace", id: "x", data: undefined },
    ...[undefined, NaN, Infinity, 1n, () => 1, Symbol("private"), new Date(), cyclic]
      .map((value) => ({ table: "memory_trace", id: "x", data: { value } })),
    relation("x", { fromTable: "memory_trace; DELETE memory_trace" }),
    relation("x", { toTable: "memory_relation" }),
    relation("x", { fromTable: undefined }), relation("x", { from: "" }),
    relation("x", { to: [] }), relation("x", { scopeId: "" }), relation("x", { kind: null }),
    null,
  ];
  const stub = recording();
  for (const record of invalid) await assert.rejects(projection(stub.fetch).apply([...one, record as ProjectionRecord]), errorWith("record"));
  assert.equal(stub.calls.length, 0);
});

test("both supported transaction-control response shapes are validated", async () => {
  for (const controls of [false, true]) {
    const stub = recording(controls);
    await projection(stub.fetch).apply([...one, relation()]);
    assert.equal(stub.calls.length, 1);
  }
});

test("non-200 HTTP status is never successful, including accepted/redirect/auth/server errors", async () => {
  for (const status of [202, 204, 301, 302, 307, 400, 401, 403, 429, 500, 503]) {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls++;
      return new Response(status === 204 ? null : TOKEN, { status });
    };
    await assert.rejects(projection(fetch).apply(one), errorWith("http"));
    assert.equal(calls, 1, "adapter must not retry on its own");
  }
});

test("redirect:error is sent and even an injected transport's redirected 200 is rejected", async () => {
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    assert.equal(init?.redirect, "error");
    const response = okResponse(rpcOf(init));
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  await assert.rejects(projection(fetch).apply(one), errorWith("http"));
});

test("every SurrealQL status/error is checked, including earlier writes and COMMIT", async () => {
  for (const controls of [false, true]) {
    const makeRows = (rpc: Rpc) => okRows(rpc, controls);
    const baseline = recording(controls);
    await projection(baseline.fetch).apply([...one, relation()]);
    const count = makeRows(baseline.calls[0]!.rpc).length;
    for (let failAt = 0; failAt < count; failAt++) {
      for (const failure of [{ status: "ERR", result: TOKEN }, { status: "OK", error: { message: TOKEN }, result: null }]) {
        const fetch: typeof globalThis.fetch = async (_url, init) => {
          const rpc = rpcOf(init);
          const rows = makeRows(rpc);
          rows[failAt] = failure;
          return Response.json({ id: rpc.id, result: rows });
        };
        await assert.rejects(projection(fetch).apply([...one, relation()]), errorWith("statement"));
      }
    }
  }
});

test("RPC errors, wrong IDs, truncated/missing rows, bad status/result and invalid JSON fail closed", async () => {
  const variants: ((rpc: Rpc) => unknown)[] = [
    (rpc) => ({ id: rpc.id, error: { code: -32000, message: TOKEN }, result: okRows(rpc) }),
    (rpc) => ({ id: "wrong-id", result: okRows(rpc) }),
    (rpc) => ({ result: okRows(rpc) }),
    (rpc) => ({ id: rpc.id, result: [] }),
    (rpc) => ({ id: rpc.id, result: okRows(rpc).slice(1) }),
    (rpc) => ({ id: rpc.id, result: okRows(rpc).slice(0, -1) }),
    (rpc) => ({ id: rpc.id, result: [...okRows(rpc), { status: "OK", result: null }] }),
    (rpc) => ({ id: rpc.id, result: okRows(rpc).map((r) => ({ ...r, result: null })) }),
    (rpc) => ({ id: rpc.id, result: { status: "OK" } }),
    (rpc) => ({ id: rpc.id, result: [{ status: "OK" }, ...okRows(rpc).slice(1)] }),
    (rpc) => ({ id: rpc.id, result: [{ status: "ok", result: null }, ...okRows(rpc).slice(1)] }),
    () => null, () => [], () => TOKEN,
  ];
  for (const variant of variants) {
    const fetch: typeof globalThis.fetch = async (_url, init) => Response.json(variant(rpcOf(init)));
    await assert.rejects(projection(fetch).apply(one), (error: unknown) => {
      assert.ok(error instanceof SurrealMemoryProjectionError);
      assert.ok(error.code === "protocol" || error.code === "statement");
      assert.equal(String(error).includes(TOKEN), false);
      return true;
    });
  }
  await assert.rejects(projection(async () => new Response(`not JSON ${TOKEN}`)).apply(one), errorWith("protocol"));
});

test("transport/body exceptions are sanitized; no cause or server payload leaks", async () => {
  const failingFetch: typeof globalThis.fetch = async () => { throw new Error(`request Authorization: Bearer ${TOKEN}`); };
  await assert.rejects(projection(failingFetch).apply(one), errorWith("transport"));
  const failingBody: typeof globalThis.fetch = async () => {
    const response = new Response("{}");
    Object.defineProperty(response, "json", { value: async () => { throw new Error(TOKEN); } });
    return response;
  };
  await assert.rejects(projection(failingBody).apply(one), errorWith("protocol"));
});

test("deadline aborts a stalled fetch, even when the transport ignores abort", async () => {
  let signal: AbortSignal | undefined;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    signal = init!.signal!;
    return new Promise<Response>(() => {});
  };
  await assert.rejects(projection(fetch, { timeoutMs: 5 }).apply(one), errorWith("timeout"));
  assert.equal(signal?.aborted, true);
});

test("deadline includes body reading and cannot be mistaken for a successful write", async () => {
  let signal: AbortSignal | undefined;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    signal = init!.signal!;
    const response = new Response("{}");
    Object.defineProperty(response, "json", { value: async () => new Promise<never>(() => {}) });
    return response;
  };
  await assert.rejects(projection(fetch, { timeoutMs: 5 }).apply(one), errorWith("timeout"));
  assert.equal(signal?.aborted, true);
});

/** A tiny transactional contract double, NOT evidence that SurrealQL ran. */
function statefulTransport(): {
  fetch: typeof globalThis.fetch; calls: string[]; state: Map<string, unknown>;
  failStatement: number | null; loseNextReply: boolean;
} {
  const key = (table: unknown, id: unknown) => JSON.stringify([table, id]);
  const model = {
    state: new Map<string, unknown>(), calls: [] as string[], failStatement: null as number | null, loseNextReply: false,
    fetch: (async (_url, init) => {
      const rpc = rpcOf(init);
      model.calls.push(String(init!.body));
      const [sql, vars] = rpc.params;
      const working = new Map(model.state);
      const statements = sql.split("\n").filter((line) => !/^(BEGIN|COMMIT) TRANSACTION;$/u.test(line));
      const rows = okRows(rpc);
      for (const [index, statement] of statements.entries()) {
        if (index === model.failStatement) {
          rows[index] = { status: "ERR", result: "synthetic transaction failure" };
          return Response.json({ id: rpc.id, result: rows }); // Never publish working state.
        }
        if (statement === "RETURN $ack;") continue;
        const i = /\$table_(\d+)/u.exec(statement)?.[1];
        assert.ok(i !== undefined);
        const recordKey = key(vars[`table_${i}`], vars[`id_${i}`]);
        if (statement.startsWith("DELETE ")) {
          working.delete(recordKey);
        } else if (statement.startsWith("UPSERT ")) {
          working.set(recordKey, { sourceId: vars[`id_${i}`], data: vars[`data_${i}`] });
        } else {
          assert.ok(statement.startsWith("RELATE "));
          assert.equal(working.has(recordKey), false, "old edge must be deleted before RELATE");
          const from = key(vars[`from_table_${i}`], vars[`from_${i}`]);
          const to = key(vars[`to_table_${i}`], vars[`to_${i}`]);
          assert.ok(working.has(from), "node must be materialised before edge");
          assert.ok(working.has(to), "node must be materialised before edge");
          working.set(recordKey, { sourceId: vars[`id_${i}`], data: vars[`data_${i}`], in: from, out: to });
        }
      }
      model.state = working;
      if (model.loseNextReply) {
        model.loseNextReply = false;
        throw new Error("synthetic reply lost after commit");
      }
      return Response.json({ id: rpc.id, result: rows });
    }) as typeof globalThis.fetch,
  };
  return model;
}

test("replaying an identical batch preserves stable nodes and native edge IDs; deletes replay too", async () => {
  const model = statefulTransport();
  const adapter = projection(model.fetch);
  const batch: ProjectionRecord[] = [relation(), ...one, { table: "memory_evidence", id: "evidence:one", data: {} }];
  await adapter.apply(batch);
  const first = [...model.state.entries()];
  assert.equal(model.state.size, 3);
  await adapter.apply(batch);
  assert.deepEqual([...model.state.entries()], first);
  assert.equal(model.calls[0], model.calls[1], "replayed SQL and vars are identical");
  const edge = model.state.get(JSON.stringify(["memory_relation", "edge:one"])) as Record<string, unknown>;
  assert.equal(edge["in"], JSON.stringify(["memory_evidence", "evidence:one"]));
  assert.equal(edge["out"], JSON.stringify(["memory_trace", "trace:one"]));
  const deletes: ProjectionRecord[] = [
    { table: "memory_relation", id: "edge:one", data: null },
    { table: "memory_evidence", id: "evidence:one", data: null },
    { table: "memory_trace", id: "trace:one", data: null },
  ];
  await adapter.apply(deletes);
  await adapter.apply(deletes);
  assert.equal(model.state.size, 0);
});

test("edge endpoint changes replace graph links and CONTENT removes stale fields", async () => {
  const model = statefulTransport();
  const adapter = projection(model.fetch);
  await adapter.apply([relation(), ...one, { table: "memory_evidence", id: "evidence:one", data: { stale: true, kept: 1 } }]);
  await adapter.apply([
    relation("edge:one", { to: "trace:two" }),
    { table: "memory_trace", id: "trace:two", data: {} },
    { table: "memory_evidence", id: "evidence:one", data: { kept: 2 } },
  ]);
  const edge = model.state.get(JSON.stringify(["memory_relation", "edge:one"])) as Record<string, unknown>;
  assert.equal(edge["out"], JSON.stringify(["memory_trace", "trace:two"]));
  assert.deepEqual(model.state.get(JSON.stringify(["memory_evidence", "evidence:one"])), { sourceId: "evidence:one", data: { kept: 2 } });
  assert.equal(model.state.size, 4);
});

test("failed transaction never acknowledges; explicit replay after confirmed rollback is idempotent", async () => {
  const model = statefulTransport();
  const adapter = projection(model.fetch);
  const batch: ProjectionRecord[] = [relation(), ...one, { table: "memory_evidence", id: "evidence:one", data: {} }];
  model.failStatement = 3; // Native RELATE, after both node writes and deleting the prior edge.
  let acknowledged = false;
  await assert.rejects(adapter.apply(batch).then(() => { acknowledged = true; }), errorWith("statement"));
  assert.equal(acknowledged, false);
  assert.equal(model.state.size, 0, "contract double rolls back the entire batch");
  assert.equal(model.calls.length, 1, "the adapter never retries autonomously");
  // This double confirms the old transaction has ended. A production outbox must
  // retain its commit barrier until an operator has reconciled unknown outcomes.
  model.failStatement = null;
  await adapter.apply(batch);
  assert.equal(model.state.size, 3);
  assert.equal(model.calls[0], model.calls[1]);
});

test("lost response after a confirmed completed commit is an error; explicit replay creates no duplicates", async () => {
  const model = statefulTransport();
  const adapter = projection(model.fetch);
  const batch: ProjectionRecord[] = [relation(), ...one, { table: "memory_evidence", id: "evidence:one", data: {} }];
  model.loseNextReply = true;
  await assert.rejects(adapter.apply(batch), errorWith("transport"));
  assert.equal(model.state.size, 3, "commit can succeed while acknowledgement is lost");
  const committed = [...model.state.entries()];
  await adapter.apply(batch);
  assert.deepEqual([...model.state.entries()], committed);
  assert.equal(model.calls[0], model.calls[1]);
});
