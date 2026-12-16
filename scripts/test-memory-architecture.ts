/**
 * Memory architecture regressions: isolated repository doubles; deterministic clocks/vectors;
 * transport doubles only. No production data, .env, credentials, or network access.
 * Run: PYGMALION_TEST=1 node --experimental-strip-types --test scripts/test-memory-architecture.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fallbackEmbedder, type Embedder } from "../src/embed.ts";
import type { MemoryEvidence, MemoryWriteContext } from "../src/memory/model.ts";

import { InMemoryMemoryRepository, MemoryConflictError, type MemoryCommit, type MemorySnapshot, type MemoryTable } from "../src/memory/repository.ts";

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

class RepositoryDouble extends InMemoryMemoryRepository {
  view: MemorySnapshot = { revision: 0, records: [] };
  attempts: MemoryCommit[] = [];
  fail = false;
  failAfterCommit = false;
  beforeCommit: (() => Promise<void>) | null = null;
  override async commit(commit: MemoryCommit): Promise<number> {
    this.attempts.push(structuredClone(commit));
    if (this.beforeCommit) await this.beforeCommit();
    if (this.fail) throw new Error("simulated commit outage");
    const revision = await super.commit(commit);
    this.view = await super.load();
    if (this.failAfterCommit) throw new Error("lost commit acknowledgement");
    return revision;
  }
  rows(table: MemoryTable): Record<string, unknown>[] {
    return this.view.records.filter((r) => r.table === table).map((r) => structuredClone(r.data));
  }
  get(table: MemoryTable, id: string): Record<string, unknown> | undefined {
    return structuredClone(this.view.records.find((r) => r.table === table && r.id === id)?.data);
  }
}

async function fixture(t: TestContext, embedder: Embedder = fallbackEmbedder(), repository = new RepositoryDouble("fixture")) {
  const dir = mkdtempSync(join(tmpdir(), "pyg-memory-architecture-"));
  const target = resolve(dir);
  const stores = new Set<Store>();
  async function open(): Promise<Store> {
    const store = new MemoryStore(dir, embedder, () => 0, repository);
    await store.load();
    stores.add(store);
    return store;
  }
  t.after(async () => {
    for (const store of stores) await store.flushEmbeddings().catch(() => {});
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(target.startsWith(join(resolve(tmpdir()), "pyg-memory-architecture-")));
    rmSync(target, { recursive: true, force: true });
  });
  return { dir, db: repository, repository, open, store: await open() };
}

function snapshot(db: RepositoryDouble) { return structuredClone(db.view); }

function fact(store: Store, text: string) {
  const result = store.facts.find((row) => row.text === text);
  assert.ok(result, `missing fact: ${text}`);
  return result;
}

function count(db: RepositoryDouble, table: MemoryTable): number { return db.rows(table).length; }

function closeEnough(actual: number | null, expected: number): void {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
}

test("retrieve, spread, image recall and associations leave every durable table unchanged", async (t) => {
  const { store, db } = await fixture(t);
  const shared = { episodeId: "shared:read-only" };
  await store.addFacts([{ text: "marigold", confidence: 0.42 }], context("read-fact", {}, shared));
  const id = fact(store, "marigold").id;
  const image = await store.addImageMemory({ caption: "marigold", concepts: [{ text: "orange petals" }], meta: { mood: "calm" } },
    context("read-image", { modality: "image" }, shared));
  const before = snapshot(db);
  for (let i = 0; i < 3; i++) {
    assert.ok(store.retrieve("marigold", 10, at(BASE + DAY), scope).some((row) => row.id === id));
    assert.ok(store.spread([id], at(BASE + DAY), scope).some((row) => row.id === image));
    assert.equal(store.recallImage(image, scope).main?.id, image);
    assert.equal(store.associationsOf([id], scope).get(id)?.[0]?.id, image);
  }
  assert.deepEqual(snapshot(db), before, "candidate reads must not write counters, strength, provenance");
  assert.equal(fact(store, "marigold").confidence, 0.42);
});

test("exact text plus typed identity deduplicates without text, confidence or clock inflation", async (t) => {
  const { store, db } = await fixture(t);
  const first = context("exact-1", {}, { subjectIds: ["user:b", "user:a", "user:a"] });
  await store.addFacts([{ text: "I live in the blue house", confidence: 0.41, importance: 0.3 }], first);
  const original = fact(store, "I live in the blue house");
  const second = context("exact-2", { occurredAt: BASE + DAY }, { subjectIds: ["user:a", "user:b"] });
  assert.deepEqual(await store.addFacts([{ text: original.text, confidence: 0.99, importance: 0.9 }], second), { added: 0, merged: 1 });
  const merged = fact(store, original.text);
  for (const key of ["id", "text", "confidence", "importance", "createdAt", "updatedAt", "strength", "accessCount", "revision"] as const) {
    assert.equal(merged[key], original[key], key);
  }
  assert.deepEqual(merged.binding?.evidenceIds, ["exact-1", "exact-2"]);
  const relations = count(db, "memory_relation");
  await store.addFacts([{ text: original.text }], second);
  assert.equal(count(db, "memory_evidence"), 2);
  assert.equal(count(db, "memory_relation"), relations);
  assert.deepEqual(fact(store, original.text).binding?.evidenceIds, ["exact-1", "exact-2"]);
  assert.deepEqual(await store.addFacts([{ text: `${original.text} by the river` }], context("near", {}, { subjectIds: ["user:a", "user:b"] })), { added: 1, merged: 0 });
  assert.equal(fact(store, `${original.text} by the river`).revision, 1);
  assert.equal(fact(store, original.text).text, original.text);
  assert.deepEqual(store.detectConflicts(store.facts), []);
});

test("scope, observer, subject, epistemic status, representation and source are identity boundaries", async (t) => {
  const { store } = await fixture(t);
  const text = "I like tea";
  const contexts = [
    context("identity-base"),
    context("identity-scope", { scopeId: "contact:b" }),
    context("identity-observer", { observerId: "agent:b" }),
    context("identity-subject", {}, { subjectIds: ["user:b"] }),
    context("identity-epistemic", {}, { epistemic: "inferred" }),
    context("identity-representation", {}, { representation: "impression" }),
  ];
  for (const ctx of contexts) assert.deepEqual(await store.addFacts([{ text }], ctx), { added: 1, merged: 0 });
  assert.deepEqual(await store.addFacts([{ text, source: "browse" }], context("identity-source")), { added: 1, merged: 0 });
  assert.deepEqual(await store.addFacts([{ text }]), { added: 1, merged: 0 }, "legacy unknown identity is not adopted implicitly");
  assert.equal(store.facts.length, 8);
  assert.equal(new Set(store.facts.map((row) => row.id)).size, 8);
});

test("evidence is immutable and replay-safe, and failures roll back both durable records and memory snapshots", async (t) => {
  const { store, db } = await fixture(t);
  const ctx = context("immutable", { participantIds: ["user:b", "user:a"] });
  await store.addFacts([{ text: "provenance" }], ctx);
  const before = snapshot(db);
  const changes: Partial<MemoryEvidence>[] = [
    { scopeId: "contact:b" }, { observerId: "agent:b" }, { participantIds: ["user:c"] },
    { sourceRef: "message:other" }, { modality: "audio" }, { source: "external" }, { occurredAt: BASE + 1 },
  ];
  for (const change of changes) {
    await assert.rejects(() => store.addFacts([{ text: "must never survive rollback" }], { ...ctx, evidence: { ...ctx.evidence, ...change } }), /immutable/i);
    assert.deepEqual(snapshot(db), before);
    assert.equal(store.facts.length, 1);
  }
  const e = ctx.evidence;
  // Property order is not evidence identity, and participantIds are a set.
  const replay: MemoryWriteContext = { ...ctx, evidence: {
    occurredAt: e.occurredAt, sourceRef: e.sourceRef, source: e.source, modality: e.modality,
    participantIds: ["user:a", "user:b", "user:a"], observerId: e.observerId, scopeId: e.scopeId, id: e.id,
  } };
  assert.deepEqual(await store.addFacts([{ text: "provenance" }], replay), { added: 0, merged: 1 });
  assert.equal(count(db, "memory_evidence"), 1);
  assert.equal(store.facts.length, 1);
});

test("invalid image write atomically rolls back traces, evidence, bindings and cache", async (t) => {
  const { store, db } = await fixture(t);
  const before = snapshot(db);
  const ctx = context("invalid-image", { modality: "image" });
  await assert.rejects(() => store.addImageMemory({ caption: "broken vector", vImage: new Float32Array([NaN]) }, ctx), /vector/i);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(store.retrieve("", 10, at(BASE), { ...scope, allowUncued: true }), []);
  const good = await store.addImageMemory({ caption: "valid retry", vImage: new Float32Array([1, 0]) }, ctx);
  assert.equal(store.recallImage(good, scope).main?.text, "valid retry");
  assert.equal(count(db, "memory_evidence"), 1);
});

test("explicit revision preserves the old text, source and evidence and writes a typed revises edge", async (t) => {
  const { store, db } = await fixture(t);
  await store.addFacts([{ text: "address is north", source: "inference", confidence: 0.35 }], context("revision-old"));
  const old = fact(store, "address is north");
  const beforeEvidence = JSON.stringify(db.get("memory_evidence", "revision-old"));
  const next = await store.reviseFact(old.id, { text: "address is south", source: "user", confidence: 0.6 }, context("revision-new", { occurredAt: BASE + DAY }));
  assert.notEqual(next.id, old.id);
  assert.equal(next.revision, 2);
  assert.equal(next.source, "inference", "a revision must not launder its source");
  const storedOld = db.get("memory_trace", old.id)!;
  assert.equal(storedOld.text, old.text);
  assert.equal(storedOld.source, old.source);
  assert.equal(storedOld.confidence, old.confidence);
  assert.equal(storedOld.supersededBy, next.id);
  assert.equal(JSON.stringify(db.get("memory_evidence", "revision-old")), beforeEvidence);
  const oldBinding = db.get("memory_binding", old.id) as { evidenceIds: string[] };
  assert.deepEqual(oldBinding.evidenceIds, ["revision-old"]);
  assert.deepEqual(next.binding?.evidenceIds, ["revision-new"]);
  const edge = db.rows("memory_relation").find((r) => r.kind === "revises")!;
  assert.ok(edge);
  const relation = edge;
  assert.equal(relation.from, next.id);
  assert.equal(relation.to, old.id);
  assert.equal(relation.fromTable, "memory_trace");
  assert.equal(relation.toTable, "memory_trace");
  assert.equal(relation.scopeId, scope.scopeId);
  assert.equal(store.facts.some((row) => row.id === old.id), false);
  assert.equal(store.retrieve("address is north", 10, at(BASE + DAY), scope).some((row) => row.id === old.id), false);
  const before = snapshot(db);
  await assert.rejects(() => store.reviseFact(next.id, { text: "foreign revision" }, context("revision-foreign", { scopeId: "contact:b" })), /identity|scope/i);
  assert.deepEqual(snapshot(db), before);
});

test("replaying old evidence cannot reactivate archived or superseded facts, but genuinely new evidence can relearn", async (t) => {
  const { store, db } = await fixture(t);
  const archivedContext = context("archived-original");
  await store.addFacts([{ text: "an old low-salience fact", importance: 0.2 }], archivedContext);
  const archivedId = fact(store, "an old low-salience fact").id;
  const later = BASE + 42 * DAY;
  assert.equal(await store.applyForgetting(at(later)), 1);
  const archived = db.get("memory_trace", archivedId);
  assert.deepEqual(await store.addFacts([{ text: "an old low-salience fact", importance: 1, confidence: 1 }], archivedContext), { added: 0, merged: 1 });
  assert.equal(count(db, "memory_trace"), 1);
  assert.deepEqual(db.get("memory_trace", archivedId), archived);
  assert.equal(store.retrieve("an old low-salience fact", 10, at(later), scope).length, 0);
  assert.deepEqual(await store.addFacts([{ text: "an old low-salience fact" }], context("archived-new-evidence", { occurredAt: later })), { added: 1, merged: 0 });
  const relearned = store.retrieve("an old low-salience fact", 10, at(later), scope)[0];
  assert.ok(relearned);
  assert.notEqual(relearned.id, archivedId);
  assert.deepEqual(relearned.binding?.evidenceIds, ["archived-new-evidence"]);

  const supersededContext = context("superseded-original");
  await store.addFacts([{ text: "the previous address" }], supersededContext);
  const supersededId = fact(store, "the previous address").id;
  const revision = await store.reviseFact(supersededId, { text: "the corrected address" }, context("superseded-correction", { occurredAt: BASE + DAY }));
  const superseded = db.get("memory_trace", supersededId);
  const beforeReplayCount = count(db, "memory_trace");
  assert.deepEqual(await store.addFacts([{ text: "the previous address", confidence: 1 }], supersededContext), { added: 0, merged: 1 });
  assert.equal(count(db, "memory_trace"), beforeReplayCount);
  assert.deepEqual(db.get("memory_trace", supersededId), superseded);
  assert.equal(store.facts.some((row) => row.id === supersededId), false);
  assert.equal(store.facts.some((row) => row.id === revision.id), true);
  assert.deepEqual(await store.addFacts([{ text: "the previous address" }], context("superseded-new-evidence", { occurredAt: later })), { added: 1, merged: 0 });
  const renewed = fact(store, "the previous address");
  assert.notEqual(renewed.id, supersededId);
  assert.notEqual(renewed.id, revision.id);
  assert.deepEqual(renewed.binding?.evidenceIds, ["superseded-new-evidence"]);
});

test("revising A to an already-existing B creates an independent version, never reuses or mutates B", async (t) => {
  const { store, db } = await fixture(t);
  await store.addFacts([{ text: "version A", confidence: 0.3 }], context("collision-a"));
  await store.addFacts([{ text: "version B", confidence: 0.6 }], context("collision-b"));
  const a = fact(store, "version A");
  const b = fact(store, "version B");
  const existingRow = db.get("memory_trace", b.id);
  const existingBinding = db.get("memory_binding", b.id);
  const revision = await store.reviseFact(a.id, { text: "version B", source: "browse", confidence: 0.8 }, context("collision-revision", { occurredAt: BASE + DAY }));
  assert.notEqual(revision.id, a.id);
  assert.notEqual(revision.id, b.id);
  assert.equal(revision.revision, (a.revision ?? 1) + 1);
  assert.equal(revision.source, a.source);
  assert.deepEqual(revision.binding?.evidenceIds, ["collision-revision"]);
  assert.equal(count(db, "memory_trace"), 3);
  assert.equal(store.facts.filter((row) => row.text === "version B").length, 2);
  assert.deepEqual(db.get("memory_trace", b.id), existingRow);
  assert.deepEqual(db.get("memory_binding", b.id), existingBinding);
  assert.equal(db.get("memory_trace", a.id)!.supersededBy, revision.id);
  const edges = db.rows("memory_relation").filter((r) => r.kind === "revises");
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.from, revision.id);
  assert.equal(edges[0]!.to, a.id);
});

test("activation deduplicates per turn/id, survives restart and honors the one-hour cross-turn cooldown", async (t) => {
  const f = await fixture(t);
  await f.store.addFacts([{ text: "activation", confidence: 0.36 }], context("activation-evidence"));
  const id = fact(f.store, "activation").id;
  const now = BASE + 30 * DAY;
  assert.equal(await f.store.recordActivation({ turnId: "turn:a", ids: [id, id], now: at(now), mode: "recalled", ...scope }), 1);
  const activated = fact(f.store, "activation");
  assert.equal(activated.accessCount, 1);
  assert.equal(activated.confidence, 0.36);
  assert.equal(await f.store.recordActivation({ turnId: "turn:a", ids: [id], now: at(now + DAY), mode: "associated", ...scope }), 0);
  assert.equal(await f.store.recordActivation({ turnId: "turn:b", ids: [id], now: at(now + 3599), mode: "attended", ...scope }), 0);
  assert.equal(fact(f.store, "activation").stability, activated.stability);
  const reopened = await f.open();
  assert.equal(await reopened.recordActivation({ turnId: "turn:a", ids: [id], now: at(now + DAY), mode: "recalled", ...scope }), 0);
  assert.equal(await reopened.recordActivation({ turnId: "turn:c", ids: [id], now: at(now + 3600), mode: "attended", ...scope }), 1);
  assert.equal(fact(reopened, "activation").accessCount, 2);
  assert.equal(fact(reopened, "activation").confidence, 0.36);
  const before = snapshot(f.db);
  await assert.rejects(() => reopened.recordActivation({ turnId: " ", ids: [id], now: at(now), mode: "recalled" }), /activation/i);
  await assert.rejects(() => reopened.recordActivation({ turnId: "bad-date", ids: [id], now: new Date(NaN), mode: "recalled" }), /activation/i);
  assert.deepEqual(snapshot(f.db), before);
});

test("all explicit activation modes change accessibility, not truth; stale times cannot rewind the anchor", async (t) => {
  const { store, db } = await fixture(t);
  for (const mode of ["attended", "recalled", "associated"] as const) {
    await store.addFacts([{ text: mode, confidence: 0.25 }], context(`mode:${mode}`));
    const id = fact(store, mode).id;
    assert.equal(await store.recordActivation({ turnId: `turn:${mode}`, ids: [id], now: at(BASE + 30 * DAY), mode, ...scope }), 1);
    assert.equal(fact(store, mode).confidence, 0.25);
    assert.ok((store.strengthOf(id, at(BASE + 30 * DAY)) ?? 0) > 0.5);
    assert.ok((fact(store, mode).stability ?? 0) > 30);
    const state = db.get("memory_trace", id);
    assert.equal(await store.recordActivation({ turnId: `stale:${mode}`, ids: [id], now: at(BASE - DAY), mode, ...scope }), 0);
    assert.deepEqual(db.get("memory_trace", id), state);
  }
});

test("half-life means one-half, stability persists and forgetting uses the same curve", async (t) => {
  const f = await fixture(t);
  for (const importance of [0.2, 0.5, 0.9]) {
    const text = `importance:${importance}`;
    await f.store.addFacts([{ text, importance }], context(text));
    const row = fact(f.store, text);
    const h = halfLifeDays(importance);
    assert.equal(row.stability, h);
    closeEnough(f.store.strengthOf(row.id, at(BASE + h * DAY)), 0.5);
    closeEnough(f.store.strengthOf(row.id, at(BASE + 2 * h * DAY)), 0.25);
    closeEnough(f.store.strengthOf(row.id, at(BASE - DAY)), 1);
  }
  const id = fact(f.store, "importance:0.5").id;
  const recalledAt = BASE + 30 * DAY;
  await f.store.recordActivation({ turnId: "stable", ids: [id], now: at(recalledAt), mode: "recalled", ...scope });
  const stable = fact(f.store, "importance:0.5");
  assert.ok(stable.stability && stable.stability > 30);
  closeEnough(f.store.strengthOf(id, at(recalledAt + stable.stability * DAY)), stable.strength! / 2);
  const reopened = await f.open();
  assert.equal(fact(reopened, "importance:0.5").stability, stable.stability);
  closeEnough(reopened.strengthOf(id, at(recalledAt + stable.stability * DAY)), stable.strength! / 2);
  assert.equal(await reopened.applyForgetting(at(BASE + 5 * 7 * DAY)), 0, "five half-lives leaves more than 2%");
  assert.equal(await reopened.applyForgetting(at(BASE + 6 * 7 * DAY)), 1, "six half-lives archives only the low-stability trace");
  assert.equal(count(f.db, "memory_trace"), 3, "archival keeps representations and evidence");
  assert.equal(count(f.db, "memory_evidence"), 3);
});

test("every scoped read rejects other contacts and legacy requires explicit opt-in", async (t) => {
  const { store } = await fixture(t);
  const vector = new Float32Array([1, 0]);
  await store.addFacts([{ text: "shared cue" }], context("scope-a"));
  await store.addFacts([{ text: "shared cue" }], context("scope-b", { scopeId: "contact:b" }));
  await store.addFacts([{ text: "shared cue" }]);
  const images = [
    await store.addImageMemory({ caption: "shared cue", vImage: vector, meta: { chatMessageId: "message:a" } }, context("scope-image-a", { modality: "image" })),
    await store.addImageMemory({ caption: "shared cue", vImage: vector, meta: { chatMessageId: "message:b" } }, context("scope-image-b", { modality: "image", scopeId: "contact:b" })),
    await store.addImageMemory({ caption: "shared cue", vImage: vector, meta: { chatMessageId: "message:legacy" } }),
  ];
  for (const image of images) await store.addImageElements(image, [{ label: "shared shape", box: [0, 0, 10, 10], weight: 0.5, vec: vector }]);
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
  assert.equal(await store.recordActivation({ turnId: "foreign", ids: [foreign, legacy], now: at(BASE + DAY), mode: "recalled", ...scope }), 0);
  assert.equal(await store.recordActivation({ turnId: "legacy", ids: [legacy], now: new Date(Date.now() + 1000), mode: "recalled", ...scope, includeLegacy: true }), 1);
});

test("shared episode edges associate orthogonal meanings without crossing observer or episode boundaries", async (t) => {
  const coordinates: Record<string, number[]> = { marigold: [1, 0, 0, 0], submarine: [0, 1, 0, 0], glacier: [0, 0, 1, 0], volcano: [0, 0, 0, 1] };
  const embedder: Embedder = { model: "orthogonal-test", async embed(texts) { return texts.map((text) => new Float32Array(coordinates[text]!)); }, async embedImages(images) { return images.map(() => null); } };
  const { store, db } = await fixture(t, embedder);
  const episode = { episodeId: "episode:shared" };
  await store.addFacts([{ text: "marigold" }], context("episode-a", {}, episode));
  await store.addFacts([{ text: "submarine" }], context("episode-b", {}, episode));
  await store.addFacts([{ text: "glacier" }], context("episode-other"));
  await store.flushEmbeddings();
  const beforeRejectedEpisode = snapshot(db);
  await assert.rejects(() => store.addFacts([{ text: "volcano" }], context("episode-other-observer", { observerId: "agent:b" }, episode)), /scope|observer/i);
  assert.deepEqual(snapshot(db), beforeRejectedEpisode, "one episode cannot silently mix observers");
  await store.addFacts([{ text: "marigold" }], context("same-cue-other-observer", { observerId: "agent:b" }));
  await store.flushEmbeddings();
  assert.equal(jaccard(tokenize("marigold"), tokenize("submarine")), 0);
  const id = fact(store, "marigold").id;
  const neighbor = fact(store, "submarine").id;
  const before = snapshot(db);
  assert.deepEqual(store.associationsOf([id], scope).get(id)?.map((row) => row.id), [neighbor]);
  assert.deepEqual(store.spread([id], at(BASE + DAY), scope).map((row) => row.id), [neighbor]);
  assert.deepEqual(snapshot(db), before);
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
  const { store } = await fixture(t, embedder);
  await store.addFacts([{ text: "marigold" }], context("query-retry"));
  await store.flushEmbeddings();
  await store.prepareQuery("semantic alias");
  assert.equal(store.retrieve("semantic alias", 5, at(BASE), scope).length, 0, "failed query uses lexical fallback, not fabricated semantic matches");
  await store.prepareQuery("semantic alias");
  assert.equal(queries, 2);
  assert.equal(store.retrieve("semantic alias", 5, at(BASE), scope)[0]?.text, "marigold");
  await store.prepareQuery("semantic alias");
  assert.equal(queries, 2, "a successful vector may be reused");
});

test("image replay is idempotent and deleting its parent cascades through children, links and typed relations", async (t) => {
  const { store, db } = await fixture(t);
  const episode = { episodeId: "image:episode" };
  await store.addFacts([{ text: "orange cat" }], context("image-fact", {}, episode));
  const factId = fact(store, "orange cat").id;
  const ctx = context("image-evidence", { modality: "image" }, episode);
  const input = { caption: "orange cat", concepts: [{ text: "orange fur" }, { text: "window" }], vImage: new Float32Array([1, 0]) };
  const id = await store.addImageMemory(input, ctx);
  assert.equal(await store.addImageMemory(input, ctx), id);
  const element = { label: "cat shape", box: [0, 0, 10, 10] as [number, number, number, number], weight: 0.7, vec: new Float32Array([1, 0]) };
  assert.equal(await store.addImageElements(id, [element]), 1);
  assert.equal(await store.addImageElements(id, [element]), 0);
  const children = db.rows("memory_trace").filter((row) => row.groupId === id).map((row) => String(row.id));
  assert.equal(children.length, 3);
  for (const child of children) {
    const binding = db.get("memory_binding", child) as { scopeId: string; evidenceIds: string[] };
    assert.equal(binding.scopeId, scope.scopeId);
    assert.deepEqual(binding.evidenceIds, ["image-evidence"]);
  }
  assert.ok(store.linkCount > 0);
  await store.recordActivation({ turnId: "image-child", ids: children, now: new Date(Date.now() + 1000), mode: "associated", ...scope });
  assert.equal(await store.forget(id), true);
  assert.equal(count(db, "memory_trace"), 1);
  assert.equal(store.facts[0]?.id, factId);
  assert.equal(store.linkCount, 0);
  for (const removed of [id, ...children]) {
    assert.equal(db.get("memory_trace", removed), undefined);
    assert.equal(db.get("memory_binding", removed), undefined);
    assert.equal(db.rows("memory_activation").find((row) => row.memoryId === removed), undefined);
    assert.equal(db.rows("memory_relation").find((row) => row.from === removed || row.to === removed), undefined);
  }
  assert.equal(store.recallImage(id, scope).main, null);
  assert.equal(await store.addImageElements(id, [element]), 0, "late image work cannot reinsert orphan children");
  assert.equal(count(db, "memory_evidence"), 2);
});

test("a held commit exposes only the previous snapshot and serializes later mutations", async (t) => {
  const { store, db } = await fixture(t);
  await store.addFacts([{ text: "acknowledged" }], context("ack"));
  const before = snapshot(db);
  const entered = gate();
  const finish = gate();
  db.beforeCommit = async () => { entered.release(); await finish.promise; };
  const first = store.addFacts([{ text: "private draft" }], context("draft"));
  await entered.promise;
  const second = store.addFacts([{ text: "queued after draft" }], context("queued"));
  try {
    assert.deepEqual(store.facts.map((r) => r.text), ["acknowledged"]);
    assert.deepEqual(store.retrieve("private draft", 10, at(BASE), scope), []);
    assert.deepEqual(snapshot(db), before);
    assert.equal(db.attempts.length, 2, "second mutation has not dispatched against the uncommitted draft");
  } finally {
    db.beforeCommit = null;
    finish.release();
    await Promise.all([first, second]);
  }
  assert.deepEqual(store.facts.map((r) => r.text), ["acknowledged", "private draft", "queued after draft"]);
  assert.equal(new Set(db.attempts.map((c) => c.operationId)).size, 3);
  assert.deepEqual(db.attempts.map((c) => c.expectedRevision), [0, 1, 2]);
});

test("failed commits discard every draft record, block uncertain writes, and recover only at refresh", async (t) => {
  const { store, db } = await fixture(t);
  await store.addFacts([{ text: "original" }], context("original"));
  const before = snapshot(db);
  const cache = store.facts;
  db.fail = true;
  await assert.rejects(store.addImageMemory({ caption: "original", concepts: [{ text: "detail" }] }, context("failed-image", { modality: "image" })), /commit outage/);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(store.facts, cache);
  assert.equal(store.linkCount, 0);
  db.fail = false;
  const attempts = db.attempts.length;
  await assert.rejects(store.addFacts([{ text: "blocked" }]), /unconfirmed/);
  assert.equal(db.attempts.length, attempts, "no blind retry of an uncertain transaction");
  await store.refresh();
  await store.addFacts([{ text: "recovered" }], context("recovered"));
  assert.deepEqual(store.facts.map((r) => r.text), ["original", "recovered"]);
  assert.equal(db.get("memory_evidence", "failed-image"), undefined);
});

test("flush rejects unresolved direct commit failures without missing vectors until explicit refresh", async (t) => {
  for (const failAfterCommit of [false, true]) {
    const { store, db } = await fixture(t);
    await store.addFacts([{ text: "acknowledged vector" }], context("flush-acknowledged"));
    await store.flushEmbeddings();
    assert.ok(db.rows("memory_trace").every((row) => Array.isArray(row.embedding)));
    db.fail = !failAfterCommit;
    db.failAfterCommit = failAfterCommit;
    await assert.rejects(store.addFacts([{ text: "uncertain direct write" }], context("flush-uncertain")),
      failAfterCommit ? /acknowledgement/ : /commit outage/);
    const attempts = db.attempts.length;
    db.fail = false;
    db.failAfterCommit = false;
    await assert.rejects(store.flushEmbeddings(), /unconfirmed/);
    await assert.rejects(store.flushEmbeddings(), /unconfirmed/, "observing the error must not acknowledge the transaction");
    assert.equal(db.attempts.length, attempts, "flush cannot silently retry an uncertain primary mutation");
    assert.deepEqual(store.facts.map((row) => row.text), ["acknowledged vector"]);
    await store.refresh();
    await store.flushEmbeddings();
    assert.equal(store.factCount, failAfterCommit ? 2 : 1, "only refresh reconciles whether the uncertain write committed");
    assert.equal(db.attempts.length, attempts);
  }
});

test("failed revision, activation, forgetting and deletion preserve committed semantics", async (t) => {
  const { store, db } = await fixture(t);
  await store.addFacts([{ text: "orange cat", importance: 0.2 }], context("rollback-original"));
  const id = fact(store, "orange cat").id;
  const image = await store.addImageMemory({ caption: "orange cat", concepts: [{ text: "orange whiskers" }] }, context("rollback-image", { modality: "image" }));
  const mutations = [
    () => store.reviseFact(id, { text: "silver cat" }, context("rollback-revision")),
    () => store.recordActivation({ turnId: "rollback-activation", ids: [id], now: at(BASE + DAY), mode: "recalled", ...scope }),
    () => store.applyForgetting(at(BASE + 10000 * DAY)),
    () => store.forget(image),
  ];
  for (const mutate of mutations) {
    const before = snapshot(db);
    const cache = store.facts;
    const links = store.linkCount;
    db.fail = true;
    await assert.rejects(mutate(), /commit outage/);
    assert.deepEqual(snapshot(db), before);
    assert.deepEqual(store.facts, cache);
    assert.equal(store.linkCount, links);
    assert.equal(store.recallImage(image, scope).main?.id, image);
    db.fail = false;
    await store.refresh();
  }
});

test("validation failure rolls back preceding rows of one logical addFacts mutation", async (t) => {
  const { store, db } = await fixture(t);
  const before = snapshot(db);
  await assert.rejects(store.addFacts([{ text: "must roll back" }, { text: null as unknown as string }], context("invalid-batch")));
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(store.facts, []);
  assert.equal(db.attempts.length, 0, "invalid domain drafts never reach the repository");
  await store.addFacts([{ text: "validation retry" }], context("valid-batch"));
  assert.equal(store.factCount, 1, "known pre-dispatch failures do not block later mutations");
});

test("cross-session reads stay pure; conflicts reload and reject without silently retrying", async (t) => {
  const f = await fixture(t);
  const other = await f.open();
  await f.store.addFacts([{ text: "winner" }], context("winner"));
  assert.equal(other.factCount, 0, "sync reads do not fetch newer storage state");
  await assert.rejects(other.addFacts([{ text: "stale loser" }], context("loser")), MemoryConflictError);
  assert.deepEqual(other.facts.map((r) => r.text), ["winner"], "a CAS rejection reloads the authoritative snapshot");
  assert.equal(f.db.get("memory_evidence", "loser"), undefined);
  assert.equal(f.db.attempts.length, 2, "no automatic conflict retry");
  await other.addFacts([{ text: "explicit retry" }], context("retry"));
  assert.equal(f.store.factCount, 1);
  await f.store.prepareQuery("explicit retry");
  assert.equal(f.store.factCount, 2, "prepareQuery is an explicit refresh boundary");
});

test("lost acknowledgement never publishes a draft until refresh reconciles the committed transaction", async (t) => {
  const f = await fixture(t);
  f.db.failAfterCommit = true;
  await assert.rejects(f.store.addFacts([{ text: "committed without acknowledgement" }], context("lost-ack")), /acknowledgement/);
  assert.equal(f.store.factCount, 0);
  assert.equal(count(f.db, "memory_trace"), 1);
  await assert.rejects(f.store.forget("unknown"), /unconfirmed/);
  f.db.failAfterCommit = false;
  await f.store.refresh();
  assert.equal(f.store.factCount, 1);
  assert.deepEqual(await f.store.addFacts([{ text: "committed without acknowledgement" }], context("lost-ack")), { added: 0, merged: 1 });
  assert.equal(count(f.db, "memory_trace"), 1);
  assert.equal(f.db.attempts.length, 1, "replayed evidence is a domain no-op, not another commit");
  const reopened = await f.open();
  assert.deepEqual(reopened.facts, f.store.facts);
});

test("a late uncertain request cannot overwrite a newer reconciled commit", async (t) => {
  class LateRepository extends RepositoryDouble {
    deferNext = true;
    completeLate!: () => Promise<number>;
    override async commit(commit: MemoryCommit): Promise<number> {
      if (this.deferNext) {
        this.deferNext = false;
        const original = structuredClone(commit);
        this.completeLate = () => super.commit(original);
        throw new Error("request timed out while server may still commit");
      }
      return super.commit(commit);
    }
  }
  const repository = new LateRepository("late-request");
  const { store } = await fixture(t, fallbackEmbedder(), repository);
  await assert.rejects(store.addFacts([{ text: "late old request" }], context("late-old")), /timed out/);
  await assert.rejects(store.addFacts([{ text: "must remain blocked" }]), /unconfirmed/);
  await store.refresh();
  await store.addFacts([{ text: "new acknowledged request" }], context("late-new"));
  await assert.rejects(repository.completeLate(), MemoryConflictError);
  await store.refresh();
  assert.deepEqual(store.facts.map((row) => row.text), ["new acknowledged request"]);
  assert.equal(repository.get("memory_evidence", "late-old"), undefined);
});

test("refresh and prepareQuery never schedule missing-vector writes", async (t) => {
  const { store, db } = await fixture(t);
  await store.addFacts([{ text: "missing vector" }], context("missing-vector"));
  const id = fact(store, "missing vector").id;
  await db.commit({ expectedRevision: db.view.revision, operationId: "remove-vector", changes: [{
    table: "memory_trace", id, data: { ...db.get("memory_trace", id)!, embedding: null, embeddingModel: null },
  }] });
  const before = snapshot(db);
  await store.refresh();
  await store.prepareQuery("missing vector");
  assert.equal(store.retrieve("missing vector", 5, at(BASE), scope)[0]?.id, id);
  assert.deepEqual(snapshot(db), before);
  assert.equal(fact(store, "missing vector").embeddingModel, null);
});

function delayedEmbedder(entered: ReturnType<typeof gate>, finish: ReturnType<typeof gate>): Embedder {
  return {
    model: "transactional-vector-test",
    async embed(texts) { entered.release(); await finish.promise; return texts.map(() => new Float32Array([1, 0])); },
    async embedImages(images) { return images.map(() => null); },
  };
}

test("forget during embedding flight cannot resurrect traces, vectors, bindings or links", async (t) => {
  const entered = gate(); const finish = gate();
  const { store, db } = await fixture(t, delayedEmbedder(entered, finish));
  await store.addFacts([{ text: "pending embedding" }], context("embedding-delete"));
  const id = fact(store, "pending embedding").id;
  try {
    await entered.promise;
    assert.equal(await store.forget(id), true);
  } finally { finish.release(); }
  await store.flushEmbeddings();
  assert.equal(store.factCount, 0);
  for (const table of ["memory_trace", "memory_binding", "memory_relation", "memory_link"] as const) assert.equal(count(db, table), 0);
  assert.equal(count(db, "memory_evidence"), 1, "raw evidence has its own retention policy");
});

test("an embedding racing another session's deletion conflicts rather than resurrecting it", async (t) => {
  const entered = gate(); const finish = gate();
  const f = await fixture(t, delayedEmbedder(entered, finish));
  const other = await f.open();
  await f.store.addFacts([{ text: "deleted in another session" }], context("other-delete"));
  const id = fact(f.store, "deleted in another session").id;
  try {
    await entered.promise;
    await other.refresh();
    assert.equal(await other.forget(id), true);
  } finally { finish.release(); }
  await assert.rejects(f.store.flushEmbeddings(), MemoryConflictError);
  assert.equal(f.store.factCount, 0);
  assert.equal(count(f.db, "memory_trace"), 0);
  assert.equal(count(f.db, "memory_binding"), 0);
  assert.equal(count(f.db, "memory_relation"), 0);
});

test("asynchronous vector writes publish after durable ACK and keep arrays and epoch seconds", async (t) => {
  const entered = gate(); const finish = gate();
  const f = await fixture(t, delayedEmbedder(entered, finish));
  await f.store.addFacts([{ text: "durable vector" }], context("vector"));
  const id = fact(f.store, "durable vector").id;
  const writing = gate(); const ack = gate();
  try {
    await entered.promise;
    f.db.beforeCommit = async () => { writing.release(); await ack.promise; };
    finish.release();
    await writing.promise;
    assert.equal(fact(f.store, "durable vector").embeddingModel, null);
    assert.equal(f.db.get("memory_trace", id)!.embedding, null);
    assert.equal(f.db.get("memory_trace", id)!.createdAt, BASE);
  } finally { f.db.beforeCommit = null; finish.release(); ack.release(); }
  await f.store.flushEmbeddings();
  assert.deepEqual(f.db.get("memory_trace", id)!.embedding, [1, 0]);
  assert.equal(fact(f.store, "durable vector").embeddingModel, "transactional-vector-test");
  assert.equal(f.db.get("memory_trace", id)!.updatedAt, BASE);
  const reopened = await f.open();
  assert.equal(fact(reopened, "durable vector").embeddingModel, "transactional-vector-test");
});

test("background persistence failure is handled, surfaced by flush, and retry requires reconciliation", async (t) => {
  const entered = gate(); const finish = gate();
  const { store, db } = await fixture(t, delayedEmbedder(entered, finish));
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  await store.addFacts([{ text: "atomic vector" }], context("atomic-vector"));
  const id = fact(store, "atomic vector").id;
  await entered.promise;
  db.fail = true;
  finish.release();
  await assert.rejects(store.flushEmbeddings(), /commit outage/);
  assert.equal(db.get("memory_trace", id)!.embedding, null);
  assert.equal(fact(store, "atomic vector").embeddingModel, null);
  db.fail = false;
  const attempts = db.attempts.length;
  await assert.rejects(store.flushEmbeddings(), /unconfirmed/, "later flushes stay blocked after surfacing the original embedding error");
  assert.equal(db.attempts.length, attempts);
  await assert.rejects(store.addFacts([{ text: "still blocked" }]), /unconfirmed/);
  await store.refresh();
  await store.flushEmbeddings();
  assert.deepEqual(db.get("memory_trace", id)!.embedding, [1, 0]);
  assert.deepEqual(unhandled, []);
});

test("durable link metadata and activation rows survive reload and public reads cannot mutate the cache", async (t) => {
  const f = await fixture(t);
  await f.store.addFacts([{ text: "orange cat" }], context("metadata-fact"));
  const id = fact(f.store, "orange cat").id;
  const vector = new Float32Array([1, 0]);
  const image = await f.store.addImageMemory({ caption: "orange cat", vImage: vector }, context("metadata-image", { modality: "image" }));
  const link = f.db.view.records.find((r) => r.table === "memory_link")!;
  assert.ok(link);
  await f.db.commit({ expectedRevision: f.db.view.revision, operationId: "seed-link-metadata", changes: [{ ...link,
    data: { ...link.data, createdAt: BASE - DAY, lastAccessedAt: BASE, accessCount: 7, strength: 0.99 } }] });
  await f.store.refresh();
  await f.store.linkFactToImages(id);
  const preserved = f.db.get("memory_link", link.id)!;
  assert.equal(preserved.createdAt, BASE - DAY);
  assert.equal(preserved.lastAccessedAt, BASE);
  assert.equal(preserved.accessCount, 7);
  assert.ok(Number(preserved.strength) >= 0.99);
  await f.store.recordActivation({ turnId: "durable-turn", ids: [id], mode: "recalled", now: at(BASE + DAY), ...scope });
  assert.deepEqual(f.db.rows("memory_activation"), [{ turnId: "durable-turn", memoryId: id, mode: "recalled", at: BASE + DAY }]);
  const leaked = fact(f.store, "orange cat");
  leaked.keywords!.push("not durable");
  leaked.binding!.evidenceIds.push("not durable");
  f.store.imageVector(image)![0] = 99;
  assert.equal(fact(f.store, "orange cat").keywords!.includes("not durable"), false);
  assert.deepEqual(fact(f.store, "orange cat").binding!.evidenceIds, ["metadata-fact"]);
  assert.deepEqual(f.store.imageVector(image), vector);
  const reopened = await f.open();
  assert.equal(await reopened.recordActivation({ turnId: "durable-turn", ids: [id], mode: "recalled", now: at(BASE + 2 * DAY), ...scope }), 0);
  assert.equal(reopened.linkCount, 1);
});

test("refresh checks the remote revision first and skips the full snapshot when unchanged", async (t) => {
  const inner = new InMemoryMemoryRepository("revision-fixture");
  let loads = 0;
  const repo = {
    storeId: inner.storeId,
    load: async () => { loads++; return inner.load(); },
    commit: (commit: MemoryCommit) => inner.commit(commit),
    getRevision: async () => (await inner.load()).revision,
  };
  const dir = mkdtempSync(join(tmpdir(), "pyg-memory-revision-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MemoryStore(dir, fallbackEmbedder(), () => 0, repo);
  await store.load();
  assert.equal(loads, 1);
  await store.refresh();
  assert.equal(loads, 1, "unchanged revision must not reload the entire owner");
  await store.addFacts([{ text: "revision probe" }], context("revision-probe"));
  await store.refresh();
  assert.equal(loads, 1, "a successful own commit keeps the local revision current");
  await inner.commit({ expectedRevision: (await inner.load()).revision, operationId: "other-writer", changes: [] });
  await store.refresh();
  assert.equal(loads, 2, "a changed remote revision reloads the snapshot");
});
