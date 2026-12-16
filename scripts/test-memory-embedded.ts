/**
 * Real embedded SurrealKV engine test (production mode, no PYGMALION_TEST):
 * exercises the rewritten in-process repository against a disposable directory.
 * No external server, no network, no real data.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeEmbeddedEngine, SurrealMemoryRepository } from "../src/memory/surreal.ts";

function tempDir(): string { return mkdtempSync(join(tmpdir(), "pyg-embedded-")); }

test("embedded SurrealKV repository persists, isolates owners and deletes", async (t) => {
  const dir = tempDir();
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  process.env["PYGMALION_MEMORY_DIR"] = join(dir, "db");

  const repo = new SurrealMemoryRepository("personas/alice/memory");
  assert.deepEqual(await repo.load(), { revision: 0, records: [] });

  const trace = {
    id: "t1", kind: "fact", text: "养了一只猫", embedding: null, embeddingModel: null,
    strength: 0.5, importance: 0.5, confidence: 0.8, valence: null, intensity: null,
    keywords: ["猫"], source: "user", revision: 1, supersededBy: null, archivedAt: null,
    createdAt: 1000, updatedAt: 1100, lastAccessedAt: null, accessCount: 0,
    strengthAt: null, stability: 30, meta: null, groupId: null,
  };
  const rev = await repo.commit({ expectedRevision: 0, operationId: "op-1", changes: [
    { table: "memory_trace", id: "t1", data: trace },
  ]});
  assert.equal(rev, 1);

  const snap = await repo.load();
  assert.equal(snap.revision, 1);
  assert.equal(snap.records.length, 1);
  assert.deepEqual(snap.records[0], { table: "memory_trace", id: "t1", data: trace });
  assert.equal(await repo.getRevision(), 1);

  // isolation: a different owner sees nothing
  const other = new SurrealMemoryRepository("personas/bob/memory");
  assert.deepEqual(await other.load(), { revision: 0, records: [] });

  // delete
  const rev2 = await repo.commit({ expectedRevision: 1, operationId: "op-2", changes: [
    { table: "memory_trace", id: "t1", data: null },
  ]});
  assert.equal(rev2, 2);
  assert.deepEqual(await repo.load(), { revision: 2, records: [] });

  await closeEmbeddedEngine();
});

test("embedded engine reopens persisted data across a close/reopen", async (t) => {
  const dir = tempDir();
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  process.env["PYGMALION_MEMORY_DIR"] = join(dir, "db");

  const repo = new SurrealMemoryRepository("personas/alice/memory");
  await repo.commit({ expectedRevision: 0, operationId: "op-1", changes: [
    { table: "memory_trace", id: "t1", data: {
      id: "t1", kind: "fact", text: "持久化", embedding: null, embeddingModel: null,
      strength: 0.5, importance: 0.5, confidence: 0.8, valence: null, intensity: null,
      keywords: [], source: "user", revision: 1, supersededBy: null, archivedAt: null,
      createdAt: 1000, updatedAt: 1100, lastAccessedAt: null, accessCount: 0,
      strengthAt: null, stability: 30, meta: null, groupId: null } },
  ]});
  await closeEmbeddedEngine();

  const reopened = new SurrealMemoryRepository("personas/alice/memory");
  const snap = await reopened.load();
  assert.equal(snap.revision, 1);
  assert.equal(snap.records.length, 1);
  assert.equal((snap.records[0]!.data as any).text, "持久化");
  await closeEmbeddedEngine();
});
