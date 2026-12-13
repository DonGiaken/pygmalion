/**
 * Memory architecture regressions: real, temporary SQLite; deterministic clocks/vectors;
 * transport doubles only. No production data, .env, credentials, or network access.
 * Run: PYGMALION_TEST=1 node --experimental-strip-types --test scripts/test-memory-architecture.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { fallbackEmbedder, type Embedder } from "../src/embed.ts";
import type { MemoryEvidence, MemoryProjection, MemoryWriteContext, ProjectionRecord } from "../src/memory/model.ts";

const originalTestMode = process.env["PYGMALION_TEST"];
const originalFetch = globalThis.fetch;
let networkAttempts = 0;
process.env["PYGMALION_TEST"] = "1";
globalThis.fetch = async () => {
  networkAttempts++;
  throw new Error("Network access is forbidden in memory architecture tests");
};
const { MemoryStore, halfLifeDays, jaccard, tokenize } = await import("../src/memory.ts");
type Store = InstanceType<typeof MemoryStore>;

after(() => {
  globalThis.fetch = originalFetch;
  if (originalTestMode === undefined) delete process.env["PYGMALION_TEST"];
  else process.env["PYGMALION_TEST"] = originalTestMode;
  assert.equal(networkAttempts, 0, "not even an attempted fetch is allowed");
});

const BASE = Date.parse("2026-01-01T00:00:00Z") / 1000;
const DAY = 86_400;
const at = (seconds: number) => new Date(seconds * 1000);
const scope = { scopeId: "contact:a" };

function context(
  id: string,
  evidence: Partial<MemoryEvidence> = {},
  binding: Partial<Omit<MemoryWriteContext, "evidence">> = {},
): MemoryWriteContext {
  return {
    evidence: {
      id, scopeId: scope.scopeId, observerId: "agent:a", participantIds: ["user:a"],
      modality: "text", source: "user", sourceRef: `message:${id}`, occurredAt: BASE,
      ...evidence,
    },
    episodeId: `episode:${id}`, subjectIds: ["user:a"], representation: "semantic", epistemic: "reported",
    ...binding,
  };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolveGate) => { release = resolveGate; });
  return { promise, release };
}

class ProjectionDouble implements MemoryProjection {
  readonly batches: ProjectionRecord[][] = [];
  readonly remote = new Map<string, Record<string, unknown>>();
  fail = false;
  beforeApply: (() => Promise<void>) | null = null;
  async apply(records: readonly ProjectionRecord[]): Promise<void> {
    const snapshot = structuredClone([...records]);
    this.batches.push(snapshot);
    if (this.beforeApply) await this.beforeApply();
    if (this.fail) throw new Error("simulated projection outage");
    for (const record of snapshot) {
      const key = `${record.table}:${record.id}`;
      if (record.data === null) this.remote.delete(key);
      else this.remote.set(key, record.data);
    }
  }
}

class GuardedProjectionDouble extends ProjectionDouble {
  readonly requiresCommitBarrier = true;
}

function fixture(t: TestContext, embedder: Embedder = fallbackEmbedder(), projection: MemoryProjection | null = null) {
  const dir = mkdtempSync(join(tmpdir(), "pyg-memory-architecture-"));
  const target = resolve(dir);
  const stores = new Set<Store>();
  function open(nextProjection: MemoryProjection | null = projection): Store {
    const store = new MemoryStore(dir, embedder, () => 0, nextProjection);
    store.load();
    stores.add(store);
    return store;
  }
  // No public dispose API: the test alone closes the actual SQLite handle to simulate restart.
  function close(store: Store): void {
    const internal = store as unknown as { db: DatabaseSync | null };
    internal.db?.close();
    internal.db = null;
    stores.delete(store);
  }
  const store = open();
  const db = new DatabaseSync(join(dir, "memories.sqlite3"));
  t.after(() => {
    db.close();
    for (const instance of stores) close(instance);
    assert.equal(target, resolve(dir));
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(target.startsWith(join(resolve(tmpdir()), "pyg-memory-architecture-")));
    rmSync(target, { recursive: true, force: true });
  });
  return { dir, store, db, open, close };
}

function snapshot(db: DatabaseSync) {
  return Object.fromEntries([
    "memories", "memory_evidence", "memory_episodes", "memory_bindings", "memory_relations",
    "memory_activations", "memory_projection_outbox", "memory_projection_guard", "memory_links",
  ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}

function fact(store: Store, text: string) {
  const result = store.facts.find((row) => row.text === text);
  assert.ok(result, `missing fact: ${text}`);
  return result;
}

function count(db: DatabaseSync, table: string): number {
  assert.ok(["memories", "memory_evidence", "memory_episodes", "memory_bindings", "memory_relations", "memory_activations", "memory_projection_guard"].includes(table));
  return Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
}

function closeEnough(actual: number | null, expected: number): void {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
}

test("retrieve, spread, image recall and associations leave every SQLite table unchanged", (t) => {
  const { store, db } = fixture(t);
  const shared = { episodeId: "shared:read-only" };
  store.addFacts([{ text: "marigold", confidence: 0.42 }], context("read-fact", {}, shared));
  const id = fact(store, "marigold").id;
  const image = store.addImageMemory({ caption: "marigold", concepts: [{ text: "orange petals" }], meta: { mood: "calm" } },
    context("read-image", { modality: "image" }, shared));
  const before = snapshot(db);
  for (let i = 0; i < 3; i++) {
    assert.ok(store.retrieve("marigold", 10, at(BASE + DAY), scope).some((row) => row.id === id));
    assert.ok(store.spread([id], at(BASE + DAY), scope).some((row) => row.id === image));
    assert.equal(store.recallImage(image, scope).main?.id, image);
    assert.equal(store.associationsOf([id], scope).get(id)?.[0]?.id, image);
  }
  assert.deepEqual(snapshot(db), before, "candidate reads must not write counters, strength, provenance or outbox");
  assert.equal(fact(store, "marigold").confidence, 0.42);
});

test("exact text plus typed identity deduplicates without text, confidence or clock inflation", (t) => {
  const { store, db } = fixture(t);
  const first = context("exact-1", {}, { subjectIds: ["user:b", "user:a", "user:a"] });
  store.addFacts([{ text: "I live in the blue house", confidence: 0.41, importance: 0.3 }], first);
  const original = fact(store, "I live in the blue house");
  const second = context("exact-2", { occurredAt: BASE + DAY }, { subjectIds: ["user:a", "user:b"] });
  assert.deepEqual(store.addFacts([{ text: original.text, confidence: 0.99, importance: 0.9 }], second), { added: 0, merged: 1 });
  const merged = fact(store, original.text);
  for (const key of ["id", "text", "confidence", "importance", "createdAt", "updatedAt", "strength", "accessCount", "revision"] as const) {
    assert.equal(merged[key], original[key], key);
  }
  assert.deepEqual(merged.binding?.evidenceIds, ["exact-1", "exact-2"]);
  const relations = count(db, "memory_relations");
  store.addFacts([{ text: original.text }], second);
  assert.equal(count(db, "memory_evidence"), 2);
  assert.equal(count(db, "memory_relations"), relations);
  assert.deepEqual(fact(store, original.text).binding?.evidenceIds, ["exact-1", "exact-2"]);
  assert.deepEqual(store.addFacts([{ text: `${original.text} by the river` }], context("near", {}, { subjectIds: ["user:a", "user:b"] })), { added: 1, merged: 0 });
  assert.equal(fact(store, `${original.text} by the river`).revision, 1);
  assert.equal(fact(store, original.text).text, original.text);
  assert.deepEqual(store.detectConflicts(store.facts), []);
});

test("scope, observer, subject, epistemic status, representation and source are identity boundaries", (t) => {
  const { store } = fixture(t);
  const text = "I like tea";
  const contexts = [
    context("identity-base"),
    context("identity-scope", { scopeId: "contact:b" }),
    context("identity-observer", { observerId: "agent:b" }),
    context("identity-subject", {}, { subjectIds: ["user:b"] }),
    context("identity-epistemic", {}, { epistemic: "inferred" }),
    context("identity-representation", {}, { representation: "impression" }),
  ];
  for (const ctx of contexts) assert.deepEqual(store.addFacts([{ text }], ctx), { added: 1, merged: 0 });
  assert.deepEqual(store.addFacts([{ text, source: "browse" }], context("identity-source")), { added: 1, merged: 0 });
  assert.deepEqual(store.addFacts([{ text }]), { added: 1, merged: 0 }, "legacy unknown identity is not adopted implicitly");
  assert.equal(store.facts.length, 8);
  assert.equal(new Set(store.facts.map((row) => row.id)).size, 8);
});

test("evidence is immutable and replay-safe, and failures roll back both SQLite and memory mirrors", (t) => {
  const { store, db } = fixture(t);
  const ctx = context("immutable", { participantIds: ["user:b", "user:a"] });
  store.addFacts([{ text: "provenance" }], ctx);
  const before = snapshot(db);
  const changes: Partial<MemoryEvidence>[] = [
    { scopeId: "contact:b" }, { observerId: "agent:b" }, { participantIds: ["user:c"] },
    { sourceRef: "message:other" }, { modality: "audio" }, { source: "external" }, { occurredAt: BASE + 1 },
  ];
  for (const change of changes) {
    assert.throws(() => store.addFacts([{ text: "must never survive rollback" }], { ...ctx, evidence: { ...ctx.evidence, ...change } }), /immutable/i);
    assert.deepEqual(snapshot(db), before);
    assert.equal(store.facts.length, 1);
  }
  const e = ctx.evidence;
  // Property order is not evidence identity, and participantIds are a set.
  const replay: MemoryWriteContext = { ...ctx, evidence: {
    occurredAt: e.occurredAt, sourceRef: e.sourceRef, source: e.source, modality: e.modality,
    participantIds: ["user:a", "user:b", "user:a"], observerId: e.observerId, scopeId: e.scopeId, id: e.id,
  } };
  assert.deepEqual(store.addFacts([{ text: "provenance" }], replay), { added: 0, merged: 1 });
  assert.equal(count(db, "memory_evidence"), 1);
  assert.equal(store.facts.length, 1);
});

test("invalid image write atomically rolls back traces, evidence, bindings and outbox", (t) => {
  const { store, db } = fixture(t);
  const before = snapshot(db);
  const ctx = context("invalid-image", { modality: "image" });
  assert.throws(() => store.addImageMemory({ caption: "broken vector", vImage: new Float32Array([NaN]) }, ctx), /vector/i);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(store.retrieve("", 10, at(BASE), { ...scope, allowUncued: true }), []);
  const good = store.addImageMemory({ caption: "valid retry", vImage: new Float32Array([1, 0]) }, ctx);
  assert.equal(store.recallImage(good, scope).main?.text, "valid retry");
  assert.equal(count(db, "memory_evidence"), 1);
});

test("explicit revision preserves the old text, source and evidence and writes a typed revises edge", (t) => {
  const { store, db } = fixture(t);
  store.addFacts([{ text: "address is north", source: "inference", confidence: 0.35 }], context("revision-old"));
  const old = fact(store, "address is north");
  const beforeEvidence = db.prepare("SELECT body FROM memory_evidence WHERE id = ?").get("revision-old")!.body;
  const next = store.reviseFact(old.id, { text: "address is south", source: "user", confidence: 0.6 }, context("revision-new", { occurredAt: BASE + DAY }));
  assert.notEqual(next.id, old.id);
  assert.equal(next.revision, 2);
  assert.equal(next.source, "inference", "a revision must not launder its source");
  const storedOld = db.prepare("SELECT text, source, confidence, superseded_by FROM memories WHERE id = ?").get(old.id)!;
  assert.equal(storedOld.text, old.text);
  assert.equal(storedOld.source, old.source);
  assert.equal(storedOld.confidence, old.confidence);
  assert.equal(storedOld.superseded_by, next.id);
  assert.equal(db.prepare("SELECT body FROM memory_evidence WHERE id = ?").get("revision-old")!.body, beforeEvidence);
  const oldBinding = JSON.parse(String(db.prepare("SELECT body FROM memory_bindings WHERE memory_id = ?").get(old.id)!.body)) as { evidenceIds: string[] };
  assert.deepEqual(oldBinding.evidenceIds, ["revision-old"]);
  assert.deepEqual(next.binding?.evidenceIds, ["revision-new"]);
  const edge = db.prepare("SELECT body FROM memory_relations WHERE kind = 'revises'").get()!;
  assert.ok(edge);
  const relation = JSON.parse(String(edge.body)) as Record<string, unknown>;
  assert.equal(relation.from, next.id);
  assert.equal(relation.to, old.id);
  assert.equal(relation.fromTable, "memory_trace");
  assert.equal(relation.toTable, "memory_trace");
  assert.equal(relation.scopeId, scope.scopeId);
  assert.equal(store.facts.some((row) => row.id === old.id), false);
  assert.equal(store.retrieve("address is north", 10, at(BASE + DAY), scope).some((row) => row.id === old.id), false);
  const before = snapshot(db);
  assert.throws(() => store.reviseFact(next.id, { text: "foreign revision" }, context("revision-foreign", { scopeId: "contact:b" })), /identity|scope/i);
  assert.deepEqual(snapshot(db), before);
});

test("replaying old evidence cannot reactivate archived or superseded facts, but genuinely new evidence can relearn", (t) => {
  const { store, db } = fixture(t);
  const archivedContext = context("archived-original");
  store.addFacts([{ text: "an old low-salience fact", importance: 0.2 }], archivedContext);
  const archivedId = fact(store, "an old low-salience fact").id;
  const later = BASE + 42 * DAY;
  assert.equal(store.applyForgetting(at(later)), 1);
  const archived = db.prepare("SELECT * FROM memories WHERE id=?").get(archivedId);
  assert.deepEqual(store.addFacts([{ text: "an old low-salience fact", importance: 1, confidence: 1 }], archivedContext), { added: 0, merged: 1 });
  assert.equal(count(db, "memories"), 1);
  assert.deepEqual(db.prepare("SELECT * FROM memories WHERE id=?").get(archivedId), archived);
  assert.equal(store.retrieve("an old low-salience fact", 10, at(later), scope).length, 0);
  assert.deepEqual(store.addFacts([{ text: "an old low-salience fact" }], context("archived-new-evidence", { occurredAt: later })), { added: 1, merged: 0 });
  const relearned = store.retrieve("an old low-salience fact", 10, at(later), scope)[0];
  assert.ok(relearned);
  assert.notEqual(relearned.id, archivedId);
  assert.deepEqual(relearned.binding?.evidenceIds, ["archived-new-evidence"]);

  const supersededContext = context("superseded-original");
  store.addFacts([{ text: "the previous address" }], supersededContext);
  const supersededId = fact(store, "the previous address").id;
  const revision = store.reviseFact(supersededId, { text: "the corrected address" }, context("superseded-correction", { occurredAt: BASE + DAY }));
  const superseded = db.prepare("SELECT * FROM memories WHERE id=?").get(supersededId);
  const beforeReplayCount = count(db, "memories");
  assert.deepEqual(store.addFacts([{ text: "the previous address", confidence: 1 }], supersededContext), { added: 0, merged: 1 });
  assert.equal(count(db, "memories"), beforeReplayCount);
  assert.deepEqual(db.prepare("SELECT * FROM memories WHERE id=?").get(supersededId), superseded);
  assert.equal(store.facts.some((row) => row.id === supersededId), false);
  assert.equal(store.facts.some((row) => row.id === revision.id), true);
  assert.deepEqual(store.addFacts([{ text: "the previous address" }], context("superseded-new-evidence", { occurredAt: later })), { added: 1, merged: 0 });
  const renewed = fact(store, "the previous address");
  assert.notEqual(renewed.id, supersededId);
  assert.notEqual(renewed.id, revision.id);
  assert.deepEqual(renewed.binding?.evidenceIds, ["superseded-new-evidence"]);
});

test("revising A to an already-existing B creates an independent version, never reuses or mutates B", (t) => {
  const { store, db } = fixture(t);
  store.addFacts([{ text: "version A", confidence: 0.3 }], context("collision-a"));
  store.addFacts([{ text: "version B", confidence: 0.6 }], context("collision-b"));
  const a = fact(store, "version A");
  const b = fact(store, "version B");
  const existingRow = db.prepare("SELECT * FROM memories WHERE id=?").get(b.id);
  const existingBinding = db.prepare("SELECT body FROM memory_bindings WHERE memory_id=?").get(b.id);
  const revision = store.reviseFact(a.id, { text: "version B", source: "browse", confidence: 0.8 }, context("collision-revision", { occurredAt: BASE + DAY }));
  assert.notEqual(revision.id, a.id);
  assert.notEqual(revision.id, b.id);
  assert.equal(revision.revision, (a.revision ?? 1) + 1);
  assert.equal(revision.source, a.source);
  assert.deepEqual(revision.binding?.evidenceIds, ["collision-revision"]);
  assert.equal(count(db, "memories"), 3);
  assert.equal(store.facts.filter((row) => row.text === "version B").length, 2);
  assert.deepEqual(db.prepare("SELECT * FROM memories WHERE id=?").get(b.id), existingRow);
  assert.deepEqual(db.prepare("SELECT body FROM memory_bindings WHERE memory_id=?").get(b.id), existingBinding);
  assert.equal(db.prepare("SELECT superseded_by FROM memories WHERE id=?").get(a.id)!.superseded_by, revision.id);
  const edges = db.prepare("SELECT from_id, to_id FROM memory_relations WHERE kind='revises'").all();
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.from_id, revision.id);
  assert.equal(edges[0]!.to_id, a.id);
});

test("activation deduplicates per turn/id, survives restart and honors the one-hour cross-turn cooldown", (t) => {
  const f = fixture(t);
  f.store.addFacts([{ text: "activation", confidence: 0.36 }], context("activation-evidence"));
  const id = fact(f.store, "activation").id;
  const now = BASE + 30 * DAY;
  assert.equal(f.store.recordActivation({ turnId: "turn:a", ids: [id, id], now: at(now), mode: "recalled", ...scope }), 1);
  const activated = fact(f.store, "activation");
  assert.equal(activated.accessCount, 1);
  assert.equal(activated.confidence, 0.36);
  assert.equal(f.store.recordActivation({ turnId: "turn:a", ids: [id], now: at(now + DAY), mode: "associated", ...scope }), 0);
  assert.equal(f.store.recordActivation({ turnId: "turn:b", ids: [id], now: at(now + 3599), mode: "attended", ...scope }), 0);
  assert.equal(fact(f.store, "activation").stability, activated.stability);
  f.close(f.store);
  const reopened = f.open();
  assert.equal(reopened.recordActivation({ turnId: "turn:a", ids: [id], now: at(now + DAY), mode: "recalled", ...scope }), 0);
  assert.equal(reopened.recordActivation({ turnId: "turn:c", ids: [id], now: at(now + 3600), mode: "attended", ...scope }), 1);
  assert.equal(fact(reopened, "activation").accessCount, 2);
  assert.equal(fact(reopened, "activation").confidence, 0.36);
  const before = snapshot(f.db);
  assert.throws(() => reopened.recordActivation({ turnId: " ", ids: [id], now: at(now), mode: "recalled" }), /activation/i);
  assert.throws(() => reopened.recordActivation({ turnId: "bad-date", ids: [id], now: new Date(NaN), mode: "recalled" }), /activation/i);
  assert.deepEqual(snapshot(f.db), before);
});

test("all explicit activation modes change accessibility, not truth; stale times cannot rewind the anchor", (t) => {
  const { store, db } = fixture(t);
  for (const mode of ["attended", "recalled", "associated"] as const) {
    store.addFacts([{ text: mode, confidence: 0.25 }], context(`mode:${mode}`));
    const id = fact(store, mode).id;
    assert.equal(store.recordActivation({ turnId: `turn:${mode}`, ids: [id], now: at(BASE + 30 * DAY), mode, ...scope }), 1);
    assert.equal(fact(store, mode).confidence, 0.25);
    assert.ok((store.strengthOf(id, at(BASE + 30 * DAY)) ?? 0) > 0.5);
    assert.ok((fact(store, mode).stability ?? 0) > 30);
    const state = db.prepare("SELECT strength, strength_at, stability, access_count FROM memories WHERE id = ?").get(id);
    assert.equal(store.recordActivation({ turnId: `stale:${mode}`, ids: [id], now: at(BASE - DAY), mode, ...scope }), 0);
    assert.deepEqual(db.prepare("SELECT strength, strength_at, stability, access_count FROM memories WHERE id = ?").get(id), state);
  }
});

test("half-life means one-half, stability persists and forgetting uses the same curve", (t) => {
  const f = fixture(t);
  for (const importance of [0.2, 0.5, 0.9]) {
    const text = `importance:${importance}`;
    f.store.addFacts([{ text, importance }], context(text));
    const row = fact(f.store, text);
    const h = halfLifeDays(importance);
    assert.equal(row.stability, h);
    closeEnough(f.store.strengthOf(row.id, at(BASE + h * DAY)), 0.5);
    closeEnough(f.store.strengthOf(row.id, at(BASE + 2 * h * DAY)), 0.25);
    closeEnough(f.store.strengthOf(row.id, at(BASE - DAY)), 1);
  }
  const id = fact(f.store, "importance:0.5").id;
  const recalledAt = BASE + 30 * DAY;
  f.store.recordActivation({ turnId: "stable", ids: [id], now: at(recalledAt), mode: "recalled", ...scope });
  const stable = fact(f.store, "importance:0.5");
  assert.ok(stable.stability && stable.stability > 30);
  closeEnough(f.store.strengthOf(id, at(recalledAt + stable.stability * DAY)), stable.strength! / 2);
  f.close(f.store);
  const reopened = f.open();
  assert.equal(fact(reopened, "importance:0.5").stability, stable.stability);
  closeEnough(reopened.strengthOf(id, at(recalledAt + stable.stability * DAY)), stable.strength! / 2);
  assert.equal(reopened.applyForgetting(at(BASE + 5 * 7 * DAY)), 0, "five half-lives leaves more than 2%");
  assert.equal(reopened.applyForgetting(at(BASE + 6 * 7 * DAY)), 1, "six half-lives archives only the low-stability trace");
  assert.equal(count(f.db, "memories"), 3, "archival keeps representations and evidence");
  assert.equal(count(f.db, "memory_evidence"), 3);
});

test("every scoped read rejects other contacts and legacy requires explicit opt-in", (t) => {
  const { store } = fixture(t);
  const vector = new Float32Array([1, 0]);
  store.addFacts([{ text: "shared cue" }], context("scope-a"));
  store.addFacts([{ text: "shared cue" }], context("scope-b", { scopeId: "contact:b" }));
  store.addFacts([{ text: "shared cue" }]);
  const images = [
    store.addImageMemory({ caption: "shared cue", vImage: vector, meta: { chatMessageId: "message:a" } }, context("scope-image-a", { modality: "image" })),
    store.addImageMemory({ caption: "shared cue", vImage: vector, meta: { chatMessageId: "message:b" } }, context("scope-image-b", { modality: "image", scopeId: "contact:b" })),
    store.addImageMemory({ caption: "shared cue", vImage: vector, meta: { chatMessageId: "message:legacy" } }),
  ];
  for (const image of images) store.addImageElements(image, [{ label: "shared shape", box: [0, 0, 10, 10], weight: 0.5, vec: vector }]);
  const own = images[0]!;
  const foreign = images[1]!;
  const legacy = images[2]!;
  const hits = store.retrieve("shared cue", 20, at(BASE + DAY), scope);
  assert.equal(hits.length, 2);
  assert.ok(hits.every((row) => row.binding?.scopeId === scope.scopeId));
  const optedIn = store.retrieve("shared cue", 20, at(BASE + DAY), { ...scope, includeLegacy: true });
  assert.equal(optedIn.length, 4);
  assert.ok(optedIn.every((row) => !row.binding || row.binding.scopeId === scope.scopeId));
  assert.deepEqual(store.spread([foreign], at(BASE + DAY), scope), []);
  assert.equal(store.associationsOf([foreign], scope).size, 0);
  assert.ok(store.spread([own], at(BASE + DAY), scope).every((row) => row.binding?.scopeId === scope.scopeId));
  assert.equal(store.recallImage(foreign, scope).main, null);
  assert.equal(store.recallImage(legacy, scope).main, null);
  assert.equal(store.recallImage(legacy, { ...scope, includeLegacy: true }).main?.id, legacy);
  assert.equal(store.recallImage(own, scope).main?.id, own);
  assert.deepEqual(store.searchElements(vector, 10, 0.5, scope).map((row) => row.imageId), [own]);
  assert.equal(store.imageVector(foreign, scope), null);
  assert.equal(store.imageVector(legacy, scope), null);
  assert.deepEqual(store.imageVector(own, scope), vector);
  assert.equal(store.findImageByMessageId("message:b", scope), null);
  assert.equal(store.findImageByMessageId("message:legacy", scope), null);
  assert.equal(store.findImageByMessageId("message:a", scope), own);
  assert.equal(store.strengthOf(foreign, at(BASE + DAY), scope), null);
  assert.equal(store.strengthOf(legacy, at(BASE + DAY), scope), null);
  assert.notEqual(store.strengthOf(own, at(BASE + DAY), scope), null);
  assert.equal(store.topByImportance(20, undefined, scope).length, 1);
  assert.ok(store.topByImportance(20, undefined, scope).every((row) => row.binding?.scopeId === scope.scopeId));
  assert.equal(store.recordActivation({ turnId: "foreign", ids: [foreign, legacy], now: at(BASE + DAY), mode: "recalled", ...scope }), 0);
  assert.equal(store.recordActivation({ turnId: "legacy", ids: [legacy], now: new Date(Date.now() + 1000), mode: "recalled", ...scope, includeLegacy: true }), 1);
});

test("shared episode edges associate orthogonal meanings without crossing observer or episode boundaries", async (t) => {
  const coordinates: Record<string, number[]> = { marigold: [1, 0, 0, 0], submarine: [0, 1, 0, 0], glacier: [0, 0, 1, 0], volcano: [0, 0, 0, 1] };
  const embedder: Embedder = { model: "orthogonal-test", async embed(texts) { return texts.map((text) => new Float32Array(coordinates[text]!)); }, async embedImages(images) { return images.map(() => null); } };
  const { store, db } = fixture(t, embedder);
  const episode = { episodeId: "episode:shared" };
  store.addFacts([{ text: "marigold" }], context("episode-a", {}, episode));
  store.addFacts([{ text: "submarine" }], context("episode-b", {}, episode));
  store.addFacts([{ text: "glacier" }], context("episode-other"));
  const beforeRejectedEpisode = snapshot(db);
  assert.throws(() => store.addFacts([{ text: "volcano" }], context("episode-other-observer", { observerId: "agent:b" }, episode)), /scope|observer/i);
  assert.deepEqual(snapshot(db), beforeRejectedEpisode, "one episode cannot silently mix observers");
  store.addFacts([{ text: "marigold" }], context("same-cue-other-observer", { observerId: "agent:b" }));
  await store.flushEmbeddings();
  assert.equal(jaccard(tokenize("marigold"), tokenize("submarine")), 0);
  const id = fact(store, "marigold").id;
  const neighbor = fact(store, "submarine").id;
  const before = snapshot(db);
  assert.deepEqual(store.associationsOf([id], scope).get(id)?.map((row) => row.id), [neighbor]);
  assert.deepEqual(store.spread([id], at(BASE + DAY), scope).map((row) => row.id), [neighbor]);
  assert.deepEqual(snapshot(db), before);
});

test("outbox persists through projection outage and SQLite close/reopen, then replays all four tables", async (t) => {
  const projection = new ProjectionDouble();
  projection.fail = true;
  const f = fixture(t, fallbackEmbedder(), projection);
  f.store.addFacts([{ text: "durable local fact" }], context("durable"));
  const id = fact(f.store, "durable local fact").id;
  const pending = f.store.pendingProjectionCount;
  assert.ok(pending >= 5);
  await assert.rejects(f.store.flushProjection(), /outage/);
  assert.equal(f.store.projectionCommitUnconfirmed, false, "generic doubles retain the ordinary retry contract");
  assert.equal(count(f.db, "memory_projection_guard"), 0);
  assert.equal(f.store.pendingProjectionCount, pending);
  assert.equal(projection.batches.length, 1, "no autonomous busy retry");
  assert.ok(f.db.prepare("SELECT attempts FROM memory_projection_outbox").all().every((row) => row.attempts === 1));
  assert.equal(f.store.retrieve("durable local fact", 5, at(BASE), scope)[0]?.id, id);
  f.close(f.store);
  const restarted = f.open();
  assert.equal(restarted.pendingProjectionCount, pending);
  projection.fail = false;
  await restarted.flushProjection();
  assert.equal(restarted.pendingProjectionCount, 0);
  assert.equal(projection.remote.get(`memory_trace:${id}`)?.text, "durable local fact");
  assert.deepEqual(new Set(projection.batches.flat().map((record) => record.table)), new Set(["memory_trace", "memory_evidence", "memory_episode", "memory_relation"]));
  const batches = projection.batches.length;
  await restarted.flushProjection();
  assert.equal(projection.batches.length, batches, "empty replay does not call the transport");
});

test("lost remote acknowledgement replays the same durable IDs after restart without duplicates", async (t) => {
  const remote = new ProjectionDouble();
  let loseAcknowledgement = true;
  const projection: MemoryProjection = {
    async apply(records) {
      await remote.apply(records);
      if (loseAcknowledgement) {
        loseAcknowledgement = false;
        throw new Error("response lost after remote commit");
      }
    },
  };
  const f = fixture(t, fallbackEmbedder(), projection);
  f.store.addFacts([{ text: "remote already committed" }], context("lost-ack"));
  const pending = f.store.pendingProjectionCount;
  await assert.rejects(f.store.flushProjection(), /response lost/);
  assert.equal(f.store.pendingProjectionCount, pending);
  const committed = structuredClone([...remote.remote]);
  f.close(f.store);
  const restarted = f.open();
  await restarted.flushProjection();
  assert.equal(restarted.pendingProjectionCount, 0);
  assert.equal(remote.batches.length, 2);
  assert.deepEqual(remote.batches[1], remote.batches[0], "local outbox replays stable graph identifiers");
  assert.deepEqual([...remote.remote], committed, "idempotent upserts leave one copy of each object");
});

test("a later batch failure retains that batch and never retries already acknowledged batches", async (t) => {
  const remote = new ProjectionDouble();
  let calls = 0;
  const projection: MemoryProjection = {
    async apply(records) {
      calls++;
      if (calls === 2) throw new Error("second batch unavailable");
      await remote.apply(records);
    },
  };
  const f = fixture(t, fallbackEmbedder(), projection);
  f.store.addFacts(Array.from({ length: 45 }, (_, i) => ({ text: `batch memory ${i}` })), context("many-batches"));
  const total = f.store.pendingProjectionCount;
  assert.ok(total > 100 && total < 200);
  await assert.rejects(f.store.flushProjection(), /second batch/);
  assert.equal(calls, 2);
  assert.equal(f.store.pendingProjectionCount, total - 100);
  const committedIds = new Set(remote.batches[0]!.map((record) => `${record.table}:${record.id}`));
  const remaining = f.db.prepare("SELECT table_name, object_id, attempts FROM memory_projection_outbox").all();
  assert.ok(remaining.every((row) => row.attempts === 1));
  assert.ok(remaining.every((row) => !committedIds.has(`${row.table_name}:${row.object_id}`)));
  f.close(f.store);
  const restarted = f.open();
  await restarted.flushProjection();
  assert.equal(calls, 3);
  assert.equal(restarted.pendingProjectionCount, 0);
  assert.equal(remote.remote.size, total);
});

test("disabled projection retains a durable outbox without publishing legacy records", async (t) => {
  const f = fixture(t);
  f.store.addFacts([{ text: "unscoped legacy" }]);
  assert.equal(f.store.pendingProjectionCount, 0);
  f.store.addFacts([{ text: "opt-in scoped" }], context("disabled"));
  const pending = f.store.pendingProjectionCount;
  assert.ok(pending > 0);
  await f.store.flushProjection();
  assert.equal(f.store.pendingProjectionCount, pending);
  f.close(f.store);
  const projection = new ProjectionDouble();
  const configured = f.open(projection);
  await configured.flushProjection();
  assert.equal(configured.pendingProjectionCount, 0);
  assert.equal([...projection.remote.values()].some((record) => record.text === "unscoped legacy"), false);
});

test("in-flight acknowledgement cannot erase a newer outbox version", async (t) => {
  const projection = new ProjectionDouble();
  const entered = gate();
  const finish = gate();
  projection.beforeApply = async () => { entered.release(); await finish.promise; };
  const { store, db } = fixture(t, fallbackEmbedder(), projection);
  store.addFacts([{ text: "versioned" }], context("versioned"));
  const id = fact(store, "versioned").id;
  const flushing = store.flushProjection();
  try {
    await entered.promise;
    store.recordActivation({ turnId: "new-version", ids: [id], now: at(BASE + 30 * DAY), mode: "recalled", ...scope });
    const newer = db.prepare("SELECT version FROM memory_projection_outbox WHERE table_name='memory_trace' AND object_id=?").get(id)!.version;
    finish.release();
    await flushing;
    assert.equal(store.pendingProjectionCount, 1);
    assert.equal(db.prepare("SELECT version FROM memory_projection_outbox WHERE object_id=?").get(id)!.version, newer);
    assert.equal(projection.remote.get(`memory_trace:${id}`)?.accessCount, 0);
    projection.beforeApply = null;
    await store.flushProjection();
    assert.equal(store.pendingProjectionCount, 0);
    assert.equal(projection.remote.get(`memory_trace:${id}`)?.accessCount, 1);
  } finally {
    finish.release();
    await flushing.catch(() => {});
  }
});

test("forget during projection flight preserves tombstones until the remote deletion is acknowledged", async (t) => {
  const projection = new ProjectionDouble();
  const entered = gate();
  const finish = gate();
  projection.beforeApply = async () => { entered.release(); await finish.promise; };
  const { store, db } = fixture(t, fallbackEmbedder(), projection);
  store.addFacts([{ text: "delete while projecting" }], context("projection-delete"));
  const id = fact(store, "delete while projecting").id;
  const flushing = store.flushProjection();
  try {
    await entered.promise;
    assert.equal(store.forget(id), true);
    finish.release();
    await flushing;
    assert.equal(count(db, "memories"), 0);
    assert.equal(db.prepare("SELECT data FROM memory_projection_outbox WHERE table_name='memory_trace' AND object_id=?").get(id)!.data, null);
    projection.beforeApply = null;
    await store.flushProjection();
    assert.equal(store.pendingProjectionCount, 0);
    assert.equal(projection.remote.has(`memory_trace:${id}`), false);
    assert.ok([...projection.remote.values()].every((record) => record.from !== id && record.to !== id));
    assert.equal(count(db, "memory_evidence"), 1, "source retention is separate from cognitive forgetting");
  } finally {
    finish.release();
    await flushing.catch(() => {});
  }
});

test("two stores sharing a SQLite path refresh reads and serialize projection drains", async (t) => {
  const projection = new ProjectionDouble();
  const entered = gate();
  const finish = gate();
  projection.beforeApply = async () => { entered.release(); await finish.promise; };
  const f = fixture(t, fallbackEmbedder(), projection);
  const other = f.open();
  f.store.addFacts([{ text: "shared database" }], context("shared-db"));
  const id = fact(f.store, "shared database").id;
  assert.equal(fact(other, "shared database").id, id, "already-open second store observes new rows");
  const firstFlush = f.store.flushProjection();
  let secondFlush: Promise<void> | undefined;
  try {
    await entered.promise;
    other.recordActivation({ turnId: "other-session", ids: [id], now: at(BASE + 30 * DAY), mode: "recalled", ...scope });
    secondFlush = other.flushProjection();
    await Promise.resolve();
    assert.equal(projection.batches.length, 1, "second handle cannot overtake an older remote write");
    finish.release();
    await Promise.all([firstFlush, secondFlush]);
    assert.equal(projection.remote.get(`memory_trace:${id}`)?.accessCount, 1);
    assert.equal(f.store.pendingProjectionCount, 0);
    assert.equal(fact(f.store, "shared database").accessCount, 1);
    other.forget(id);
    assert.equal(f.store.retrieve("shared database", 5, at(BASE + 30 * DAY), scope).length, 0);
    assert.equal(f.store.facts.length, 0);
  } finally {
    finish.release();
    await Promise.allSettled([firstFlush, ...(secondFlush ? [secondFlush] : [])]);
  }
});

test("a guarded projection persists its barrier before sending and clears it only with successful local acknowledgement", async (t) => {
  const projection = new GuardedProjectionDouble();
  const entered = gate();
  const finish = gate();
  projection.beforeApply = async () => { entered.release(); await finish.promise; };
  const { store, db } = fixture(t, fallbackEmbedder(), projection);
  store.addFacts([{ text: "guarded success" }], context("guard-success"));
  assert.equal(store.projectionCommitUnconfirmed, false);
  assert.equal(count(db, "memory_projection_guard"), 0);
  const flushing = store.flushProjection();
  try {
    await entered.promise;
    assert.equal(store.projectionCommitUnconfirmed, true);
    const guard = db.prepare("SELECT id, started_at FROM memory_projection_guard").get()!;
    assert.equal(guard.id, 1);
    assert.ok(Number(guard.started_at) > 0);
    assert.ok(store.pendingProjectionCount > 0, "outbox is retained throughout the remote request");
    finish.release();
    await flushing;
    assert.equal(store.pendingProjectionCount, 0);
    assert.equal(store.projectionCommitUnconfirmed, false);
    assert.equal(count(db, "memory_projection_guard"), 0);
    const calls = projection.batches.length;
    await store.flushProjection();
    assert.equal(projection.batches.length, calls, "an empty flush neither sends nor creates a barrier");
    assert.equal(store.projectionCommitUnconfirmed, false);
  } finally {
    finish.release();
    await flushing.catch(() => {});
  }
});

test("a guarded failure blocks already-queued stores and remains blocked across new stores and projection instances", async (t) => {
  const projection = new GuardedProjectionDouble();
  projection.fail = true;
  const queuedProjection = new GuardedProjectionDouble();
  const entered = gate();
  const finish = gate();
  projection.beforeApply = async () => { entered.release(); await finish.promise; };
  const f = fixture(t, fallbackEmbedder(), projection);
  const queuedStore = f.open(queuedProjection);
  f.store.addFacts([{ text: "guarded uncertainty" }], context("guard-failure"));
  const id = fact(f.store, "guarded uncertainty").id;
  const pending = f.store.pendingProjectionCount;
  const firstRejected = assert.rejects(f.store.flushProjection(), /outage/);
  let queuedRejected: Promise<void> | undefined;
  try {
    await entered.promise;
    queuedRejected = assert.rejects(queuedStore.flushProjection());
    f.store.recordActivation({ turnId: "newer-local-state", ids: [id], now: at(BASE + 30 * DAY), mode: "recalled", ...scope });
    assert.equal(fact(f.store, "guarded uncertainty").accessCount, 1, "local SQLite work remains available");
    finish.release();
    await Promise.all([firstRejected, queuedRejected]);
    assert.equal(projection.batches.length, 1);
    assert.equal(queuedProjection.batches.length, 0, "queued drain must recheck the durable barrier when it starts");
    assert.equal(f.store.pendingProjectionCount, pending);
    assert.equal(f.store.projectionCommitUnconfirmed, true);
    assert.equal(queuedStore.projectionCommitUnconfirmed, true);
    assert.equal(count(f.db, "memory_projection_guard"), 1);
    const guard = f.db.prepare("SELECT * FROM memory_projection_guard").get();
    projection.fail = false;
    await assert.rejects(f.store.flushProjection());
    assert.equal(projection.batches.length, 1, "no automatic retry even if the transport recovers");
    f.close(f.store);
    f.close(queuedStore);
    const replacement = new GuardedProjectionDouble();
    const reopened = f.open(replacement);
    assert.equal(reopened.projectionCommitUnconfirmed, true);
    assert.equal(reopened.pendingProjectionCount, pending);
    await assert.rejects(reopened.flushProjection());
    assert.equal(replacement.batches.length, 0, "restarting a store is not confirmation that remote work stopped");
    const plainProjection = new ProjectionDouble();
    const changedTransport = f.open(plainProjection);
    await assert.rejects(changedTransport.flushProjection());
    assert.equal(plainProjection.batches.length, 0, "changing projection type cannot bypass an existing barrier");
    assert.deepEqual(f.db.prepare("SELECT * FROM memory_projection_guard").get(), guard);
  } finally {
    finish.release();
    await Promise.allSettled([firstRejected, ...(queuedRejected ? [queuedRejected] : [])]);
  }
});

test("a persisted pre-send guard survives close/reopen and prevents dispatch without any in-memory failure history", async (t) => {
  const projection = new GuardedProjectionDouble();
  const f = fixture(t, fallbackEmbedder(), projection);
  f.store.addFacts([{ text: "crash after durable guard" }], context("guard-crash-window"));
  const pending = f.store.pendingProjectionCount;
  // Simulate process interruption after the durable fence but before a response.
  // No actual request is needed: restart cannot distinguish this from one still running remotely.
  f.db.prepare("INSERT INTO memory_projection_guard(id, started_at) VALUES (1, ?)").run(BASE);
  f.close(f.store);
  const reopened = f.open();
  assert.equal(reopened.projectionCommitUnconfirmed, true);
  await assert.rejects(reopened.flushProjection());
  assert.equal(projection.batches.length, 0);
  assert.equal(reopened.pendingProjectionCount, pending);
  assert.equal(count(f.db, "memory_projection_guard"), 1);
  assert.equal(f.db.prepare("SELECT started_at FROM memory_projection_guard WHERE id=1").get()!.started_at, BASE);
});

test("remote success followed by a local acknowledgement failure retains the guard and outbox", async (t) => {
  const projection = new GuardedProjectionDouble();
  const { store, db } = fixture(t, fallbackEmbedder(), projection);
  store.addFacts([{ text: "remote committed but ack failed" }], context("guard-ack-failure"));
  const pending = store.pendingProjectionCount;
  const id = fact(store, "remote committed but ack failed").id;
  db.exec(`CREATE TRIGGER fail_local_projection_ack BEFORE DELETE ON memory_projection_outbox
    WHEN OLD.table_name = 'memory_trace'
    BEGIN SELECT RAISE(ABORT, 'forced local projection acknowledgement failure'); END`);
  try {
    await assert.rejects(store.flushProjection(), /forced local projection acknowledgement failure/);
    assert.equal(projection.batches.length, 1);
    assert.equal(projection.remote.get(`memory_trace:${id}`)?.text, "remote committed but ack failed");
    assert.equal(store.pendingProjectionCount, pending);
    assert.equal(store.projectionCommitUnconfirmed, true);
    assert.equal(count(db, "memory_projection_guard"), 1);
    db.exec("DROP TRIGGER fail_local_projection_ack");
    await assert.rejects(store.flushProjection());
    assert.equal(projection.batches.length, 1, "repairing the local database is not an automatic barrier reset");
    assert.equal(store.pendingProjectionCount, pending);
    assert.equal(store.projectionCommitUnconfirmed, true);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS fail_local_projection_ack");
  }
});

test("failed query embeddings retry the same query and successful vectors alone are cached", async (t) => {
  let queries = 0;
  const embedder: Embedder = {
    model: "retry-test",
    async embed(texts) {
      if (texts.includes("semantic alias")) {
        queries++;
        if (queries === 1) throw new Error("simulated query failure");
      }
      return texts.map(() => new Float32Array([1, 0]));
    },
    async embedImages(images) { return images.map(() => null); },
  };
  const { store } = fixture(t, embedder);
  store.addFacts([{ text: "marigold" }], context("query-retry"));
  await store.flushEmbeddings();
  await store.prepareQuery("semantic alias");
  assert.equal(store.retrieve("semantic alias", 5, at(BASE), scope).length, 0, "failed query uses lexical fallback, not fabricated semantic matches");
  await store.prepareQuery("semantic alias");
  assert.equal(queries, 2);
  assert.equal(store.retrieve("semantic alias", 5, at(BASE), scope)[0]?.text, "marigold");
  await store.prepareQuery("semantic alias");
  assert.equal(queries, 2, "a successful vector may be reused");
});

test("forget during embedding flight cannot resurrect traces, vectors, links or projection upserts", async (t) => {
  const entered = gate();
  const finish = gate();
  const embedder: Embedder = {
    model: "delayed-test",
    async embed(texts) { entered.release(); await finish.promise; return texts.map(() => new Float32Array([1, 0])); },
    async embedImages(images) { return images.map(() => null); },
  };
  const projection = new ProjectionDouble();
  const { store, db } = fixture(t, embedder, projection);
  store.addFacts([{ text: "pending embedding" }], context("embedding-delete"));
  const id = fact(store, "pending embedding").id;
  try {
    await entered.promise;
    assert.equal(store.forget(id), true);
    finish.release();
    await store.flushEmbeddings();
    assert.equal(count(db, "memories"), 0);
    assert.equal(count(db, "memory_bindings"), 0);
    assert.equal(count(db, "memory_relations"), 0);
    assert.equal(store.linkCount, 0);
    assert.equal(store.facts.length, 0);
    await store.flushProjection();
    assert.equal(projection.remote.has(`memory_trace:${id}`), false);
    assert.ok(projection.batches.flat().filter((record) => record.table === "memory_trace").every((record) => record.data === null));
  } finally {
    finish.release();
    await store.flushEmbeddings();
  }
});

test("an in-flight embedding cannot revive a record deleted through another SQLite handle", async (t) => {
  const entered = gate();
  const finish = gate();
  const embedder: Embedder = {
    model: "cross-handle-delayed-test",
    async embed(texts) { entered.release(); await finish.promise; return texts.map(() => new Float32Array([1, 0])); },
    async embedImages(images) { return images.map(() => null); },
  };
  const projection = new ProjectionDouble();
  const f = fixture(t, embedder, projection);
  const other = f.open();
  f.store.addFacts([{ text: "deleted by another session" }], context("cross-handle-delete"));
  const id = fact(f.store, "deleted by another session").id;
  try {
    await entered.promise;
    assert.equal(other.forget(id), true);
    finish.release();
    await f.store.flushEmbeddings();
    assert.equal(count(f.db, "memories"), 0);
    assert.equal(count(f.db, "memory_bindings"), 0);
    assert.equal(count(f.db, "memory_relations"), 0);
    assert.equal(f.store.facts.length, 0);
    await f.store.flushProjection();
    assert.equal(projection.remote.has(`memory_trace:${id}`), false);
    assert.ok(projection.batches.flat().filter((record) => record.table === "memory_trace").every((record) => record.data === null));
  } finally {
    finish.release();
    await Promise.all([f.store.flushEmbeddings(), other.flushEmbeddings()]);
  }
});

test("an outbox-trigger abort rolls back embedding memory mirrors as well as SQLite, and retry succeeds", async (t) => {
  const entered = gate();
  const finish = gate();
  let embeddingCalls = 0;
  const embedder: Embedder = {
    model: "rollback-vector-test",
    async embed(texts) {
      embeddingCalls++;
      entered.release();
      await finish.promise;
      return texts.map(() => new Float32Array([1, 0]));
    },
    async embedImages(images) { return images.map(() => null); },
  };
  const { store, db } = fixture(t, embedder);
  store.addFacts([{ text: "atomic vector" }], context("atomic-vector"));
  const id = fact(store, "atomic vector").id;
  const internal = store as unknown as {
    db: DatabaseSync;
    rows: Array<{ id: string; embedding: Float32Array | null; embeddingModel: string | null }>;
  };
  try {
    await entered.promise;
    // Use the writer's own handle: a separate handle would invalidate row references
    // via PRAGMA data_version before the trigger can exercise the mutation rollback.
    internal.db.exec(`CREATE TRIGGER fail_vector_outbox BEFORE INSERT ON memory_projection_outbox
      WHEN NEW.table_name = 'memory_trace' AND json_extract(NEW.data, '$.embedding') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'forced vector outbox failure'); END`);
    finish.release();
    await store.flushEmbeddings();
    assert.ok(embeddingCalls >= 1);
    assert.equal(db.prepare("SELECT embedding FROM memories WHERE id=?").get(id)!.embedding, null);
    assert.equal(internal.rows.find((row) => row.id === id)?.embedding, null, "do not refresh via another API before inspecting the mirror");
    assert.equal(internal.rows.find((row) => row.id === id)?.embeddingModel, null);
    const failedPayload = JSON.parse(String(db.prepare("SELECT data FROM memory_projection_outbox WHERE table_name='memory_trace' AND object_id=?").get(id)!.data)) as { embedding: unknown };
    assert.equal(failedPayload.embedding, null);
    const failedCalls = embeddingCalls;
    internal.db.exec("DROP TRIGGER fail_vector_outbox");
    await store.flushEmbeddings();
    assert.ok(embeddingCalls > failedCalls, "rolled-back state remains eligible for reindexing");
    assert.ok(db.prepare("SELECT embedding FROM memories WHERE id=?").get(id)!.embedding instanceof Uint8Array);
    assert.deepEqual(internal.rows.find((row) => row.id === id)?.embedding, new Float32Array([1, 0]));
    assert.equal(internal.rows.find((row) => row.id === id)?.embeddingModel, embedder.model);
    const successfulPayload = JSON.parse(String(db.prepare("SELECT data FROM memory_projection_outbox WHERE table_name='memory_trace' AND object_id=?").get(id)!.data)) as { embedding: number[] };
    assert.deepEqual(successfulPayload.embedding, [1, 0]);
  } finally {
    internal.db.exec("DROP TRIGGER IF EXISTS fail_vector_outbox");
    finish.release();
    await store.flushEmbeddings();
  }
});

test("image replay is idempotent and deleting its parent cascades through children, links and projections", async (t) => {
  const projection = new ProjectionDouble();
  const { store, db } = fixture(t, fallbackEmbedder(), projection);
  const episode = { episodeId: "image:episode" };
  store.addFacts([{ text: "orange cat" }], context("image-fact", {}, episode));
  const factId = fact(store, "orange cat").id;
  const ctx = context("image-evidence", { modality: "image" }, episode);
  const input = { caption: "orange cat", concepts: [{ text: "orange fur" }, { text: "window" }], vImage: new Float32Array([1, 0]) };
  const id = store.addImageMemory(input, ctx);
  assert.equal(store.addImageMemory(input, ctx), id);
  const element = { label: "cat shape", box: [0, 0, 10, 10] as [number, number, number, number], weight: 0.7, vec: new Float32Array([1, 0]) };
  assert.equal(store.addImageElements(id, [element]), 1);
  assert.equal(store.addImageElements(id, [element]), 0);
  const children = db.prepare("SELECT id FROM memories WHERE group_id=?").all(id).map((row) => String(row.id));
  assert.equal(children.length, 3);
  for (const child of children) {
    const binding = JSON.parse(String(db.prepare("SELECT body FROM memory_bindings WHERE memory_id=?").get(child)!.body)) as { scopeId: string; evidenceIds: string[] };
    assert.equal(binding.scopeId, scope.scopeId);
    assert.deepEqual(binding.evidenceIds, ["image-evidence"]);
  }
  assert.ok(store.linkCount > 0);
  store.recordActivation({ turnId: "image-child", ids: children, now: new Date(Date.now() + 1000), mode: "associated", ...scope });
  await store.flushProjection();
  assert.ok(projection.remote.has(`memory_trace:${id}`));
  assert.equal(store.forget(id), true);
  assert.equal(count(db, "memories"), 1);
  assert.equal(store.facts[0]?.id, factId);
  assert.equal(store.linkCount, 0);
  for (const removed of [id, ...children]) {
    assert.equal(db.prepare("SELECT id FROM memories WHERE id=?").get(removed), undefined);
    assert.equal(db.prepare("SELECT memory_id FROM memory_bindings WHERE memory_id=?").get(removed), undefined);
    assert.equal(db.prepare("SELECT memory_id FROM memory_activations WHERE memory_id=?").get(removed), undefined);
    assert.equal(db.prepare("SELECT id FROM memory_relations WHERE from_id=? OR to_id=?").get(removed, removed), undefined);
  }
  assert.equal(store.recallImage(id, scope).main, null);
  assert.equal(store.addImageElements(id, [element]), 0, "late image work cannot reinsert orphan children");
  await store.flushProjection();
  for (const removed of [id, ...children]) assert.equal(projection.remote.has(`memory_trace:${removed}`), false);
  assert.equal(projection.remote.has(`memory_trace:${factId}`), true);
  assert.equal(count(db, "memory_evidence"), 2);
});
