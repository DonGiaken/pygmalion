/** Synthetic temporary SQLite fixtures only. No configured target, service or real data. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { InMemoryMemoryRepository, MemoryConflictError, memoryHash, memoryIdentity, type MemoryRepository } from "../src/memory/repository.ts";
import { MemoryMigrationError, migrateMemory, migrationReport, readLegacyMemory, validatePortableStoreId } from "../src/memory/migrate.ts";
import { parseMigrationArgs } from "./migrate-memory-surreal.ts";
const oldMode = process.env.PYGMALION_TEST, oldFetch = globalThis.fetch;
process.env.PYGMALION_TEST = "1";
globalThis.fetch = async () => { throw new Error("Migration fixtures must never use a network"); };
const roots: string[] = [];
after(() => {
  globalThis.fetch = oldFetch;
  if (oldMode === undefined) delete process.env.PYGMALION_TEST; else process.env.PYGMALION_TEST = oldMode;
  for (const root of roots) {
    assert.equal(realpathSync(root), root); assert.ok(root.startsWith(realpathSync(tmpdir()) + "/pygmalion-migration-fixture-"));
    rmSync(root, { recursive: true });
  }
});
const OWNER = "personas/migration-fixture/memory";
const SECRET = "SYNTHETIC RAW MEMORY DO NOT PRINT";
const DDL = `CREATE TABLE memories (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, embedding BLOB, embedding_model TEXT,
 strength REAL NOT NULL, importance REAL NOT NULL, confidence REAL NOT NULL, valence REAL, intensity REAL,
 keywords TEXT NOT NULL, source TEXT NOT NULL, revision INTEGER NOT NULL, superseded_by TEXT,
 archived_at REAL, created_at REAL NOT NULL, updated_at REAL NOT NULL, last_accessed_at REAL, access_count INTEGER NOT NULL
);`;
function fixture(options: { modern?: boolean; graph?: boolean; pending?: boolean; wal?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pygmalion-migration-fixture-"))); roots.push(root);
  const source = join(root, "explicit-source.sqlite3");
  const db = new DatabaseSync(source);
  if (options.wal) db.exec("PRAGMA journal_mode=WAL");
  db.exec(DDL);
  if (options.modern) db.exec("ALTER TABLE memories ADD COLUMN meta TEXT; ALTER TABLE memories ADD COLUMN group_id TEXT; ALTER TABLE memories ADD COLUMN strength_at REAL; ALTER TABLE memories ADD COLUMN stability REAL;");
  const vector = Buffer.alloc(20);
  for (const [i, n] of [Math.fround(0.1), -0, Math.fround(1e-40), -3.25, 8.5].entries()) vector.writeFloatLE(n, i * 4);
  const insert = db.prepare("INSERT INTO memories (id,kind,text,embedding,embedding_model,strength,importance,confidence,valence,intensity,keywords,source,revision,superseded_by,archived_at,created_at,updated_at,last_accessed_at,access_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  insert.run("old", "fact", SECRET, vector, "fixture-model", 0.8, 0.8, 0.9, -0.2, 0.4, '["one","two"]', "user", 7, "current", 1_700_000_111.25, 1_700_000_000.5, 1_700_000_100.5, 1_700_000_101.25, 5);
  insert.run("current", "fact", "replacement", null, null, 1, 0.5, 0.7, null, null, "[]", "agent", 8, null, null, 1_700_000_100.5, 1_700_000_101.5, null, 0);
  insert.run("image", "image", "visual impression", vector, "fixture-image-model", 0.5, 0.3, 0.6, null, null, "[]", "user", 1, null, null, 1_700_000_010.5, 1_700_000_020.5, null, 0);
  if (options.modern) {
    db.prepare("UPDATE memories SET meta=?, strength_at=?, stability=? WHERE id='image'").run('{ "palette": ["blue"], "width": 12, "height": 8, "file": "DO-NOT-READ.png" }', 1_700_000_020.5, 42);
    db.exec("UPDATE memories SET group_id='image' WHERE id='current'");
  }
  db.exec("CREATE TABLE memory_links (a_id TEXT, b_id TEXT, strength REAL, kind TEXT, created_at REAL, last_accessed_at REAL, access_count INTEGER, PRIMARY KEY(a_id,b_id));");
  db.prepare("INSERT INTO memory_links VALUES (?,?,?,?,?,?,?)").run("current", "image", 0.625, "fact-image", 1_700_000_040.5, 1_700_000_050.75, 12);
  if (options.graph) {
    db.exec(`CREATE TABLE memory_evidence(id TEXT PRIMARY KEY, scope_id TEXT, body TEXT);
      CREATE TABLE memory_episodes(id TEXT PRIMARY KEY, scope_id TEXT, body TEXT);
      CREATE TABLE memory_bindings(memory_id TEXT PRIMARY KEY, scope_id TEXT, episode_id TEXT, body TEXT);
      CREATE TABLE memory_relations(id TEXT PRIMARY KEY, scope_id TEXT, from_id TEXT, to_id TEXT, kind TEXT, weight REAL, body TEXT);
      CREATE TABLE memory_activations(turn_id TEXT, memory_id TEXT, mode TEXT, at REAL, PRIMARY KEY(turn_id,memory_id));
      CREATE TABLE memory_projection_outbox(seq INTEGER PRIMARY KEY, table_name TEXT, object_id TEXT, data TEXT);
      CREATE TABLE memory_projection_guard(id INTEGER PRIMARY KEY, started_at REAL);`);
    const e = { id: "ev", scopeId: "scope", observerId: "observer", participantIds: ["participant"], modality: "image", source: "user", sourceRef: "opaque-reference", occurredAt: 1_700_000_010.25 };
    const episode = { scopeId: "scope", observerId: "observer", occurredAt: e.occurredAt };
    const binding = { scopeId: "scope", observerId: "observer", subjectIds: [], evidenceIds: ["ev"], episodeId: "ep", representation: "impression", epistemic: "observed" };
    db.prepare("INSERT INTO memory_evidence VALUES (?,?,?)").run("ev", "scope", JSON.stringify(e));
    db.prepare("INSERT INTO memory_episodes VALUES (?,?,?)").run("ep", "scope", JSON.stringify(episode));
    db.prepare("INSERT INTO memory_bindings VALUES (?,?,?,?)").run("image", "scope", "ep", JSON.stringify(binding));
    for (const [kind, fromTable, from, to] of [["supports", "memory_evidence", "ev", "image"], ["contains", "memory_episode", "ep", "image"], ["revises", "memory_trace", "current", "old"], ["associated", "memory_trace", "current", "image"]]) {
      const data = { scopeId: "scope", fromTable, from, toTable: "memory_trace", to, kind, weight: 0.75 };
      db.prepare("INSERT INTO memory_relations VALUES (?,?,?,?,?,?,?)").run(`edge-${kind}`, "scope", from!, to!, kind!, 0.75, JSON.stringify(data));
    }
    db.prepare("INSERT INTO memory_activations VALUES (?,?,?,?)").run("turn", "image", "attended", 1_700_000_100.125);
    // Even corrupt/obsolete transport payloads are never mistaken for domain rows.
    db.prepare("INSERT INTO memory_projection_outbox VALUES (?,?,?,?)").run(1, "memory_trace", "obsolete", "NOT DOMAIN JSON");
    if (options.pending) db.prepare("INSERT INTO memory_projection_guard VALUES (?,?)").run(1, 12345);
  }
  return { root, source, db, vector };
}
function fingerprint(source: string): string { return createHash("sha256").update(readFileSync(source)).digest("hex"); }

test("old optional columns default explicitly; archived revisions and exact float32 values survive", () => {
  const f = fixture(); f.db.close(); const before = fingerprint(f.source), files = readdirSync(f.root);
  const s = readLegacyMemory(f.source, OWNER);
  assert.equal(s.records.length, 4);
  const old = s.records.find((r) => r.id === "old")!.data;
  assert.equal(old.archivedAt, 1_700_000_111.25); assert.equal(old.revision, 7); assert.equal(old.supersededBy, "current");
  assert.equal(old.createdAt, 1_700_000_000.5); assert.equal(old.accessCount, 5); assert.equal(old.stability, 90);
  assert.equal(old.meta, null); assert.equal(old.groupId, null); assert.equal(old.strengthAt, null);
  const embedding = old.embedding as number[]; assert.ok(Object.is(embedding[1], -0));
  const bytes = Buffer.alloc(embedding.length * 4); embedding.forEach((n, i) => bytes.writeFloatLE(n, i * 4)); assert.deepEqual(bytes, f.vector);
  for (const name of ["meta", "group_id", "strength_at", "stability"]) assert.ok(s.defaults.some((d) => d.field === `memories.${name}` && d.rows === 3));
  assert.equal(fingerprint(f.source), before); assert.deepEqual(readdirSync(f.root), files);
});
test("older link columns default explicitly without repairing the source schema", () => {
  const f = fixture();
  f.db.exec("ALTER TABLE memory_links DROP COLUMN last_accessed_at; ALTER TABLE memory_links DROP COLUMN access_count;"); f.db.close();
  const before = fingerprint(f.source), source = readLegacyMemory(f.source, OWNER);
  const link = source.records.find((r) => r.table === "memory_link")!;
  assert.equal(link.data.lastAccessedAt, null); assert.equal(link.data.accessCount, 0);
  assert.ok(source.defaults.some((d) => d.field === "memory_links.last_accessed_at" && d.rows === 1));
  assert.ok(source.defaults.some((d) => d.field === "memory_links.access_count" && d.rows === 1));
  assert.equal(fingerprint(f.source), before);
});
test("modern graph, image metadata, link metadata and activations transfer without projection state", async () => {
  const f = fixture({ modern: true, graph: true }); f.db.close();
  // Adjacent files must be neither parsed nor opened/generated by migration.
  writeFileSync(join(f.root, "facts.jsonl"), "CORRUPT SHOULD NOT READ");
  const before = fingerprint(f.source), files = readdirSync(f.root);
  const s = readLegacyMemory(f.source, OWNER), repo = new InMemoryMemoryRepository(OWNER);
  assert.equal(s.obsoleteOutboxRows, 1); assert.equal(s.pendingProjectionGuards, 0);
  assert.equal(s.records.filter((r) => r.table === "memory_relation").length, 4);
  assert.equal(s.records.find((r) => r.table === "memory_activation")!.id, memoryIdentity(["turn", "image"]));
  const image = s.records.find((r) => r.table === "memory_trace" && r.id === "image")!.data;
  assert.equal(image.meta, '{ "palette": ["blue"], "width": 12, "height": 8, "file": "DO-NOT-READ.png" }'); assert.equal(image.stability, 42);
  assert.deepEqual(s.records.find((r) => r.table === "memory_link")!.data, { aId: "current", bId: "image", strength: 0.625, kind: "fact-image", createdAt: 1_700_000_040.5, lastAccessedAt: 1_700_000_050.75, accessCount: 12 });
  const report = await migrateMemory(s, repo, { apply: true, sourceStopped: true }); assert.equal(report.mode, "applied");
  assert.deepEqual((await repo.load()).records, s.records);
  assert.equal((await migrateMemory(s, repo, { apply: true, sourceStopped: true })).mode, "verified-rerun");
  assert.equal((await repo.load()).revision, 1);
  assert.equal(fingerprint(f.source), before); assert.deepEqual(readdirSync(f.root), files);
});
test("dry-run needs no target and never invokes provided repository or prints raw values", async () => {
  const f = fixture({ graph: true, pending: true }); f.db.close();
  const s = readLegacyMemory(f.source, OWNER);
  const forbidden: MemoryRepository = { storeId: OWNER, load: async () => { throw new Error("DRY RUN CALLED TARGET"); }, commit: async () => { throw new Error("DRY RUN WROTE TARGET"); } };
  const report = await migrateMemory(s, forbidden);
  assert.equal(report.mode, "dry-run"); assert.equal(report.pendingProjectionGuards, 1);
  const output = JSON.stringify(report);
  for (const secret of [SECRET, "fixture-model", "opaque-reference", "visual impression", OWNER]) assert.equal(output.includes(secret), false);
  assert.ok(report.records.every((r) => /^[a-f0-9]{64}$/u.test(r.idHash) && /^[a-f0-9]{64}$/u.test(r.contentHash)));
  assert.equal(report.contentHash, migrationReport(s).contentHash);
});
test("apply fences source writers and pending old requests without clearing source guard", async () => {
  const f = fixture({ graph: true, pending: true }); f.db.close(); const before = fingerprint(f.source);
  const s = readLegacyMemory(f.source, OWNER), repo = new InMemoryMemoryRepository(OWNER);
  await assert.rejects(migrateMemory(s, repo, { apply: true }), /source-stopped/);
  await assert.rejects(migrateMemory(s, repo, { apply: true, sourceStopped: true }), /projection guard/);
  assert.equal((await repo.load()).revision, 0);
  await migrateMemory(s, repo, { apply: true, sourceStopped: true, projectionFenced: true });
  assert.equal(readLegacyMemory(f.source, OWNER).pendingProjectionGuards, 1); assert.equal(fingerprint(f.source), before);
});
test("conflicting/nonempty targets and unrelated identical records never count as a migration receipt", async () => {
  const f = fixture(); f.db.close(); const s = readLegacyMemory(f.source, OWNER);
  const repo = new InMemoryMemoryRepository(OWNER);
  await repo.commit({ expectedRevision: 0, operationId: "not-a-migration", changes: s.records });
  await assert.rejects(migrateMemory(s, repo, { apply: true, sourceStopped: true }), MemoryConflictError);
  const imported = new InMemoryMemoryRepository(OWNER); await migrateMemory(s, imported, { apply: true, sourceStopped: true });
  await imported.commit({ expectedRevision: 1, operationId: "application-write", changes: [] });
  await assert.rejects(migrateMemory(s, imported, { apply: true, sourceStopped: true }), /nonempty/);
  await assert.rejects(migrateMemory(s, new InMemoryMemoryRepository("another/owner"), { apply: true, sourceStopped: true }), /owner does not match/);
  const altered = structuredClone(s); altered.records[0]!.data.text = "tamper";
  await assert.rejects(migrateMemory(altered), /content hash/);
});
test("changed source cannot overwrite an earlier import; exact canonical target hashes are verified", async () => {
  const f = fixture(); f.db.close(); const first = readLegacyMemory(f.source, OWNER), repo = new InMemoryMemoryRepository(OWNER);
  await migrateMemory(first, repo, { apply: true, sourceStopped: true });
  const db = new DatabaseSync(f.source); db.exec("UPDATE memories SET text='changed fixture' WHERE id='old'"); db.close();
  const changed = readLegacyMemory(f.source, OWNER); assert.notEqual(first.contentHash, changed.contentHash);
  await assert.rejects(migrateMemory(changed, repo, { apply: true, sourceStopped: true }), /nonempty/);
  let reads = 0;
  const corruptTarget: MemoryRepository = { storeId: OWNER, load: async () => ++reads === 1 ? { revision: 0, records: [] } : { revision: 1, records: changed.records }, commit: async () => 1 };
  await assert.rejects(migrateMemory(first, corruptTarget, { apply: true, sourceStopped: true }), /verification failed/);
});
test("source JSON/vector/ID/reference corruption fails rather than dropping rows", () => {
  const corruptions = [
    "UPDATE memories SET keywords='not json' WHERE id='old'",
    "UPDATE memories SET keywords='{}' WHERE id='old'",
    "UPDATE memories SET embedding=x'0102' WHERE id='old'",
    "UPDATE memories SET embedding=x'0000807f' WHERE id='old'",
    "UPDATE memories SET embedding=x'0000c07f' WHERE id='old'",
    "UPDATE memories SET revision=1.5 WHERE id='old'",
    "UPDATE memories SET id='' WHERE id='old'",
    "UPDATE memories SET meta='bad json' WHERE id='image'",
    "UPDATE memory_links SET a_id='missing'",
    "UPDATE memory_evidence SET body='[]'",
    "UPDATE memory_evidence SET scope_id='wrong'",
    "UPDATE memory_bindings SET episode_id='wrong'",
    "UPDATE memory_relations SET from_id='missing'",
    "UPDATE memory_activations SET memory_id='missing'",
    "ALTER TABLE memories DROP COLUMN source",
    "ALTER TABLE memory_relations DROP COLUMN from_id",
  ];
  for (const sql of corruptions) {
    const f = fixture({ modern: true, graph: true }); f.db.exec(sql); f.db.close(); const before = fingerprint(f.source);
    assert.throws(() => readLegacyMemory(f.source, OWNER), MemoryMigrationError); assert.equal(fingerprint(f.source), before);
  }
});
test("WAL source snapshot reads committed data without checkpointing or changing main/WAL bytes", () => {
  const f = fixture({ wal: true });
  // Keep SQLite's existing WAL/shm lifecycle alive; migration opens readOnly:true.
  const main = fingerprint(f.source), wal = fingerprint(f.source + "-wal");
  assert.equal(readLegacyMemory(f.source, OWNER).records.length, 4);
  assert.equal(fingerprint(f.source), main); assert.equal(fingerprint(f.source + "-wal"), wal);
  f.db.close();
});
test("explicit source/portable owner required and JSONL formats rejected without adjacent discovery", () => {
  for (const id of ["", "/absolute/path", "../owner", "owner/../memory", "owner//memory", "C:\\owner", "test:anything"]) assert.throws(() => validatePortableStoreId(id), MemoryMigrationError);
  assert.throws(() => readLegacyMemory("explicit-facts.jsonl", OWNER), /facts.jsonl is not supported/);
  for (const args of [[], ["--source", "x"], ["--source", "x", "--store-id", OWNER, "--unknown"], ["--source", "x", "--source", "y", "--store-id", OWNER]]) assert.throws(() => parseMigrationArgs(args), MemoryMigrationError);
  assert.equal(parseMigrationArgs(["--source", "x", "--store-id", OWNER])!.apply, false);
});
test("CLI dry-run ignores target environment and emits hashes only; apply test mode forbids network", () => {
  const f = fixture(); f.db.close(); const before = fingerprint(f.source);
  const cli = resolve("scripts/migrate-memory-surreal.ts");
  const env = { ...process.env, PYGMALION_TEST: "1", PYGMALION_MEMORY_SURREAL_URL: "INVALID-NO-NETWORK", PYGMALION_MEMORY_SURREAL_TOKEN: "FAKE-TOKEN" };
  const args = ["--no-warnings", "--experimental-strip-types", cli, "--source", f.source, "--store-id", OWNER];
  const result = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr); const report = JSON.parse(result.stdout) as { mode: string; contentHash: string };
  assert.equal(report.mode, "dry-run"); assert.equal(report.contentHash, readLegacyMemory(f.source, OWNER).contentHash);
  assert.equal(result.stdout.includes(SECRET), false); assert.equal(result.stdout.includes("FAKE-TOKEN"), false);
  const apply = spawnSync(process.execPath, [...args, "--apply", "--source-stopped"], { env, encoding: "utf8" });
  assert.equal(apply.status, 1); assert.match(apply.stderr, /disabled in test mode/); assert.equal(fingerprint(f.source), before);
});
