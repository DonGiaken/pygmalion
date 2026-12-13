/** Opt-in REAL SurrealDB 4.0.2 integration: disposable Docker, loopback, synthetic data only.
 * No mounts, no .env, no application credentials, no production data discovery.
 * Parent owns a unique container and temporary root; the worker gets a scrubbed env.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const IMAGE = "surrealdb/surrealdb:v4.0.2";
function docker(args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
  if (result.error || result.status !== 0) throw new Error(`Docker ${args[0]} failed: ${result.stderr || result.error?.message || result.status}`);
  return result.stdout.trim();
}
async function worker(): Promise<void> {
  const url = process.env["PYG_FIXTURE_URL"]!;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.equal(process.env["PYGMALION_ENV_FILE"], "/dev/null");
  assert.ok(process.env["PYGMALION_DATA_DIR"]);
  assert.equal(process.env["PYGMALION_MEMORY_SURREAL_TOKEN"], undefined);
  // Await bounded readiness of this fixture, not a previously configured service.
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch(`${url}/health`, { signal: AbortSignal.timeout(500) })).ok; } catch { /* starting */ }
    if (ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, "disposable SurrealDB did not become ready");
  const version = await (await fetch(`${url}/version`)).text();
  assert.match(version, /4\.0\.2/u);
  const signin = await fetch(`${url}/rpc`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    id: "signin", method: "signin", params: [{ user: "fixture", pass: process.env["PYG_FIXTURE_PASSWORD"] }],
  }) });
  const auth = await signin.json() as { result?: unknown; error?: unknown };
  assert.equal(auth.error, undefined, "disposable root authentication failed");
  assert.equal(typeof auth.result, "string");
  const { SurrealMemoryRepository } = await import("../src/memory/surreal.ts");
  const { MemoryStore } = await import("../src/memory.ts");
  const { fallbackEmbedder } = await import("../src/embed.ts");
  const { memoryIdentity, MemoryConflictError } = await import("../src/memory/repository.ts");
  const { readLegacyMemory, migrateMemory } = await import("../src/memory/migrate.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const fixtureFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!response.ok) { console.error("Synthetic fixture HTTP:", response.status, String(input), await response.clone().text()); return response; }
    const payload = await response.clone().json() as { error?: unknown; result?: Array<{ status: string; result: unknown }> };
    if (process.env["PYG_FIXTURE_DEBUG"] === "1" && (payload.error || payload.result?.some((r) => r.status !== "OK"))) console.error("Synthetic fixture RPC error:", JSON.stringify(payload));
    return response;
  };
  const repo = (storeId: string) => new SurrealMemoryRepository({ storeId, url, namespace: "fixture", database: "memory", token: auth.result as string, fetch: fixtureFetch });
  const repository = repo("personas/fixture/memory");
  if (process.env["PYG_FIXTURE_VERIFY_RESTART"] === "1") {
    const restored = await repository.load();
    assert.ok(restored.records.some((r) => r.table === "memory_relation" && r.data.kind === "revises"));
    assert.ok(restored.records.some((r) => r.table === "memory_activation" && r.data.turnId === "turn"));
    const legacy = readLegacyMemory(join(process.env["PYGMALION_DATA_DIR"]!, "legacy.sqlite3"), "personas/migrated/memory");
    const target = repo(legacy.storeId);
    assert.equal((await migrateMemory(legacy, target, { apply: true, sourceStopped: true })).mode, "verified-rerun");
    assert.deepEqual((await target.load()).records, legacy.records);
    console.log("✓ Real server restart preserves records, native graph, vectors and exact migration receipt");
    return;
  }
  assert.deepEqual(await repository.load(), { revision: 0, records: [] });
  const memory = new MemoryStore(join(process.env["PYGMALION_DATA_DIR"]!, "memory"), fallbackEmbedder(), () => 0, repository);
  await memory.load();
  const now = new Date();
  const context = { evidence: { id: "event", scopeId: "fixture:chat", observerId: "fixture", participantIds: ["synthetic-user"], modality: "text" as const, source: "user" as const, sourceRef: null, occurredAt: now.getTime() / 1000 }, episodeId: "episode", subjectIds: [], representation: "semantic" as const, epistemic: "reported" as const };
  await memory.addFacts([{ text: "合成测试喜欢猫", createdAt: now.getTime() / 1000 }, { text: "合成测试喜欢花", createdAt: now.getTime() / 1000 }], context);
  await memory.flushEmbeddings();
  const id = memory.facts[0]!.id, otherId = memory.facts[1]!.id;
  const snapshot = await repository.load();
  assert.equal(snapshot.records.filter((r) => r.table === "memory_trace").length, 2);
  assert.ok(snapshot.records.some((r) => r.table === "memory_relation" && r.data.kind === "contains"));
  // Exercise native memory_link edges, original opaque IDs and durable exact replay.
  const link = { table: "memory_link" as const, id: memoryIdentity([id, otherId]), data: { aId: id, bId: otherId, strength: 0.4, kind: "semantic", createdAt: now.getTime() / 1000, lastAccessedAt: null, accessCount: 0 } };
  const commit = { expectedRevision: snapshot.revision, operationId: "bf8bf350-1359-4e1a-89df-c072006e7647", changes: [link] };
  const revision = await repository.commit(commit);
  assert.equal(await repository.commit(commit), revision);
  await assert.rejects(repository.commit({ ...commit, changes: [{ ...link, data: { ...link.data, strength: 0.9 } }] }));
  assert.deepEqual(await repo(repository.storeId).load(), await repository.load(), "fresh repository reconstructs persisted graph");
  assert.deepEqual(await repo("personas/another/memory").load(), { revision: 0, records: [] });
  const newOwner = repo("personas/racing/memory");
  const initialRace = await Promise.allSettled(["first", "second"].map((operationId) => newOwner.commit({ expectedRevision: 0, operationId, changes: [] })));
  assert.equal(initialRace.filter((r) => r.status === "fulfilled").length, 1);
  for (const result of initialRace) if (result.status === "rejected") assert.ok(result.reason instanceof MemoryConflictError);
  assert.equal((await newOwner.load()).revision, 1);
  // Stale CAS must never overwrite a newer revision; concurrent writers have one winner.
  const race = await Promise.allSettled(["one", "two"].map((operationId) => repository.commit({ expectedRevision: revision, operationId, changes: [] })));
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  for (const result of race) if (result.status === "rejected") assert.ok(result.reason instanceof MemoryConflictError);
  await assert.rejects(() => repository.commit({ expectedRevision: revision, operationId: "stale-after-winner", changes: [] }), MemoryConflictError);
  const beforeRollback = await repository.load();
  const evidenceId = beforeRollback.records.find((r) => r.table === "memory_evidence")!.id;
  await assert.rejects(() => repository.commit({ expectedRevision: beforeRollback.revision, operationId: "invalid-dangling-delete", changes: [{ table: "memory_evidence", id: evidenceId, data: null }] }));
  assert.deepEqual(await repository.load(), beforeRollback);
  await memory.refresh();
  await memory.recordActivation({ turnId: "turn", ids: [id], now, mode: "attended", scopeId: "fixture:chat" });
  await memory.reviseFact(id, { text: "合成测试改为喜欢鸟" }, { ...context, evidence: { ...context.evidence, id: "revision-event" }, episodeId: "revision-episode" });
  await memory.flushEmbeddings();
  assert.ok((await repository.load()).records.some((r) => r.table === "memory_relation" && r.data.kind === "revises"));
  await memory.forget(otherId);
  assert.ok(!(await repository.load()).records.some((r) => r.table === "memory_link" && (r.data.aId === otherId || r.data.bId === otherId)));
  const beforeLostAck = await repository.load();
  const lostOperation = { expectedRevision: beforeLostAck.revision, operationId: "lost-ack", changes: [] };
  let calls = 0;
  const lossy = new SurrealMemoryRepository({ storeId: repository.storeId, url, namespace: "fixture", database: "memory", token: auth.result as string, timeoutMs: 15_000, fetch: async (input, init) => {
    calls++; const result = await fixtureFetch(input, init); assert.ok(result.ok);
    await result.text(); throw new Error("Synthetic dropped acknowledgement after real server completion");
  } });
  await assert.rejects(() => lossy.commit(lostOperation));
  assert.equal(calls, 1, "unknown outcomes must never cause implicit network retry");
  assert.equal((await repository.load()).revision, beforeLostAck.revision + 1);
  assert.equal(await repository.commit(lostOperation), beforeLostAck.revision + 1);
  console.log("✓ SurrealDB 4.0.2 real RPC: native graph, CAS, atomic rollback, lost ACK, receipt replay, revision and delete");

  const source = join(process.env["PYGMALION_DATA_DIR"]!, "legacy.sqlite3");
  const db = new DatabaseSync(source);
  db.exec(`CREATE TABLE memories (id TEXT PRIMARY KEY, kind TEXT, text TEXT, embedding BLOB, embedding_model TEXT, strength REAL, importance REAL, confidence REAL, valence REAL, intensity REAL, keywords TEXT, source TEXT, revision INTEGER, superseded_by TEXT, archived_at REAL, created_at REAL, updated_at REAL, last_accessed_at REAL, access_count INTEGER);
    INSERT INTO memories VALUES ('e5a51524-b66c-4ee5-91a9-1bd7c15cb94a','fact','2024-01-02T03:04:05+08:00',NULL,NULL,0.4,0.5,0.6,NULL,NULL,'["合成","record:abc"]','user',1,NULL,NULL,1000,2000,NULL,0);`);
  const values = new Float32Array([0.1, -0, -0.25, 1]);
  db.prepare("UPDATE memories SET embedding=?, embedding_model=?").run(new Uint8Array(values.buffer), "synthetic-vector-v1");
  db.close();
  const legacy = readLegacyMemory(source, "personas/migrated/memory");
  assert.equal((await migrateMemory(legacy)).mode, "dry-run");
  const target = repo(legacy.storeId);
  assert.equal((await migrateMemory(legacy, target, { apply: true, sourceStopped: true })).mode, "applied");
  assert.equal((await migrateMemory(legacy, target, { apply: true, sourceStopped: true })).mode, "verified-rerun");
  assert.deepEqual((await target.load()).records, legacy.records);
  console.log("✓ Real migration transaction, read-back verification and durable repeat-import receipt");
}
async function main(): Promise<void> {
  if (process.argv[2] === "--worker") { await worker(); return; }
  if (process.argv.length !== 3 || process.argv[2] !== "--run") throw new Error("Opt in with pnpm test:memory:integration (Docker required, disposable SurrealDB only).");
  // Refuse remote Docker contexts: fixture must stay on this machine.
  const host = docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  assert.ok(host.startsWith("unix://"), "Integration only supports a local Unix Docker endpoint");
  if (process.env["DOCKER_HOST"] && process.env["DOCKER_HOST"] !== host) throw new Error("Unset DOCKER_HOST before running this integration test.");
  const parent = realpathSync(tmpdir()), root = mkdtempSync(join(parent, "pyg-surreal-integration-"));
  const name = `pyg-memory-fixture-${randomUUID()}`, password = `fixture-${randomUUID()}`;
  let started = false;
  try {
    docker(["run", "--detach", "--rm", "--name", name, "--label", `pyg.fixture=${name}`, "-p", "127.0.0.1::8000", IMAGE, "start", "--bind", "0.0.0.0:8000", "--user", "fixture", "--pass", password, "rocksdb:/tmp/pyg-memory-fixture"]);
    started = true;
    function runWorker(verifyRestart: boolean): void {
      const endpoint = docker(["port", name, "8000/tcp"]);
      assert.match(endpoint, /^127\.0\.0\.1:\d+$/u);
      const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", fileURLToPath(import.meta.url), "--worker"], {
        env: { PATH: process.env["PATH"] ?? "", PYGMALION_ENV_FILE: "/dev/null", PYGMALION_DATA_DIR: root, PYG_FIXTURE_URL: `http://${endpoint}`, PYG_FIXTURE_PASSWORD: password, PYG_FIXTURE_VERIFY_RESTART: verifyRestart ? "1" : "0", PYG_FIXTURE_DEBUG: process.env["PYG_FIXTURE_DEBUG"] === "1" ? "1" : "0" },
        stdio: "inherit", timeout: 120_000,
      });
      if (result.error || result.status !== 0) {
        console.error(docker(["logs", "--tail", "30", name]));
        throw new Error("Disposable SurrealDB integration worker failed.");
      }
    }
    runWorker(false);
    docker(["restart", "--time", "10", name]);
    runWorker(true);
  } finally {
    if (started) {
      assert.equal(docker(["inspect", "--format", '{{index .Config.Labels "pyg.fixture"}}', name]), name);
      docker(["stop", "--time", "1", name]);
    }
    const target = resolve(root);
    assert.equal(realpathSync(target), target);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith("pyg-surreal-integration-"));
    rmSync(target, { recursive: true, force: true });
  }
  console.log("PASS: isolated live SurrealDB integration (fixture removed; no production data/config used)");
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
