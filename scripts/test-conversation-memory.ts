/** Offline conversation ingestion contracts: no real data, environment file, database or API. */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ChatMemoryInput } from "../modules/agent/conversation-memory.ts";
import type { Extractor as ExtractorType, InitialStrengthRating } from "../modules/agent/extract.ts";
import type { MemoryCommit } from "../modules/agent/memory/repository.ts";

const parent = realpathSync(tmpdir());
const root = mkdtempSync(join(parent, "pygmalion-conversation-memory-"));
const overrides = { PYGMALION_TEST: "1", PYGMALION_ENV_FILE: "/dev/null", LLM_TRACE: "0" };
const oldEnv = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
Object.assign(process.env, overrides);
const oldFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Unexpected external fetch in offline test"); };
try {
  const { MemoryStore, halfLifeDays } = await import("../modules/agent/memory.ts");
  const { InMemoryMemoryRepository } = await import("../modules/agent/memory/repository.ts");
  const { testEmbedder, bigramVector } = await import("../modules/agent/embed.ts");
  const { Extractor, coerceInitialStrength } = await import("../modules/agent/extract.ts");
  const { rememberChatMessage, conversationMemoryContext } = await import("../modules/agent/conversation-memory.ts");
  const repository = new InMemoryMemoryRepository("conversation-test");
  const memory = new MemoryStore(root, testEmbedder(), () => 0.5, repository);
  // Opaque legacy files are irrelevant to an empty authoritative store, not imported/deleted.
  writeFileSync(join(root, "memories.sqlite3"), "opaque legacy sqlite bytes");
  writeFileSync(join(root, "facts.jsonl"), "not even valid json\n");
  await memory.load();
  assert.equal(memory.factCount, 0);
  assert.equal(readFileSync(join(root, "facts.jsonl"), "utf8"), "not even valid json\n");

  const input: ChatMemoryInput = { id: "greeting", conversationId: "room", senderId: "human", observerId: "persona",
    role: "user", text: "早", createdAt: Date.parse("2020-01-02T03:04:05.678Z") };
  let ratings = 0;
  const zeroRating = { async rateInitialStrength(text: string, role: string, at: Date): Promise<InitialStrengthRating> {
    ratings++;
    const snapshot = await repository.load();
    assert.ok(snapshot.records.some((r) => r.table === "memory_trace" && JSON.parse(String(r.data.meta)).rawText === text), "raw trace committed before model invocation");
    assert.equal(role, "user");
    assert.equal(at.getTime(), input.createdAt);
    return { initialStrength: 0, moodDelta: 0.1 };
  } } as unknown as ExtractorType;
  const greeting = await rememberChatMessage(memory, zeroRating, input);
  assert.equal(greeting.created, true);
  assert.equal(greeting.fact.strength, 0.05);
  assert.equal(greeting.fact.importance, 0.05);
  assert.equal(greeting.fact.stability, 7);
  assert.equal(greeting.moodDelta, 0.1);
  assert.equal(greeting.fact.createdAt, new Date(input.createdAt).toISOString());
  assert.equal(greeting.fact.updatedAt, greeting.fact.createdAt);
  assert.equal(greeting.fact.binding?.representation, "episodic");
  assert.deepEqual(greeting.fact.binding?.subjectIds, ["human"]);
  assert.equal(greeting.fact.binding?.epistemic, "reported");
  const context = conversationMemoryContext(input);
  assert.equal(context.evidence.sourceRef, input.id);
  assert.equal(context.evidence.occurredAt, input.createdAt / 1000);
  assert.deepEqual(context.evidence.participantIds, ["human"]);
  assert.equal(memory.strengthOf(greeting.id, new Date(input.createdAt + 7 * 86400000)), 0.025, "one true half-life, no initial double decay");
  const beforeReplay = await repository.load();
  assert.equal((await rememberChatMessage(memory, zeroRating, input)).created, false);
  assert.deepEqual(await repository.load(), beforeReplay, "replay has no writes or clock/strength inflation");
  assert.equal(ratings, 1);
  const independent = await rememberChatMessage(memory, zeroRating, { ...input, id: "greeting-again" });
  assert.notEqual(independent.id, greeting.id);
  assert.notDeepEqual(independent.fact.binding?.evidenceIds, greeting.fact.binding?.evidenceIds);
  assert.notEqual(independent.fact.binding?.episodeId, greeting.fact.binding?.episodeId);
  assert.equal(ratings, 2);
  console.log("✓ greetings, positive floor, raw-first, event identity, timestamps and single decay");

  const question = await rememberChatMessage(memory, zeroRating, { ...input, id: "question", text: "你今天好吗？  " });
  await rememberChatMessage(memory, zeroRating, { ...input, id: "question", text: "你今天好吗？  " });
  assert.ok(question.fact.text.includes("你今天好吗？"));
  await assert.rejects(rememberChatMessage(memory, zeroRating, { ...input, text: "改写同一消息" }), /immutable/);
  await assert.rejects(rememberChatMessage(memory, zeroRating, { ...input, createdAt: input.createdAt + 1000 }), /immutable/);
  const defaultRating = { async rateInitialStrength() { return { initialStrength: 0.8, moodDelta: 0.2 }; } } as unknown as ExtractorType;
  const assistant = await rememberChatMessage(memory, defaultRating, { ...input, id: "assistant", senderId: "bot", role: "assistant", text: "我答应陪你" });
  assert.equal(assistant.moodDelta, 0);
  assert.equal(assistant.fact.source, "inference");
  assert.equal(assistant.fact.binding?.epistemic, "generated");
  assert.deepEqual(assistant.fact.binding?.subjectIds, ["bot"]);
  assert.ok(assistant.fact.text.startsWith("助手"));
  const records = (await repository.load()).records;
  assert.equal(records.find((r) => r.table === "memory_evidence" && r.data.sourceRef === "assistant")?.data.source, "agent");
  await rememberChatMessage(memory, defaultRating, { ...input, conversationId: "other-room" });
  await rememberChatMessage(memory, defaultRating, { ...input, observerId: "other-persona" });
  const scoped = memory.retrieve("早", 100, new Date(input.createdAt), { scopeId: "persona:room" });
  assert.ok(scoped.length > 0);
  assert.ok(scoped.every((f) => f.binding?.scopeId === "persona:room"));
  assert.equal(halfLifeDays(assistant.fact.importance), 90);
  console.log("✓ questions, exact raw whitespace, immutable replays, scope and generated provenance");

  for (const malformed of [null, {}, { facts: [] }, { initialStrength: "0.5" }, { initialStrength: NaN }, { initialStrength: Infinity }]) {
    assert.deepEqual(coerceInitialStrength(malformed), { initialStrength: 0.3, moodDelta: 0, failed: true });
  }
  assert.equal(coerceInitialStrength({ initialStrength: -5 }).initialStrength, 0.05);
  assert.equal(coerceInitialStrength({ initialStrength: 9 }).initialStrength, 1);
  const broken = { async rateInitialStrength() { throw new Error("model unavailable"); } } as unknown as ExtractorType;
  const failed = await rememberChatMessage(memory, broken, { ...input, id: "failed" });
  assert.equal(failed.ratingFailed, true);
  assert.equal(failed.fact.strength, 0.3);
  const failedSnapshot = await repository.load();
  await rememberChatMessage(memory, defaultRating, { ...input, id: "failed" });
  assert.deepEqual(await repository.load(), failedSnapshot, "failed rating is not rerun on source replay");
  const extractor = new Extractor({ baseUrl: "https://invalid.test", apiKey: "synthetic", model: "synthetic" });
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), { status: 200 });
  const malformed = await rememberChatMessage(memory, extractor, { ...input, id: "malformed" });
  assert.equal(malformed.ratingFailed, true);
  assert.equal(extractor.failures, 1);
  assert.equal(malformed.fact.strength, 0.3);
  console.log("✓ malformed/failed optional models preserve complete raw memory with defaults");

  // Concurrent replay while annotation waits cannot invoke the model twice.
  let release!: (value: InitialStrengthRating) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let deferredCalls = 0;
  const deferred = { async rateInitialStrength() {
    deferredCalls++;
    entered();
    return new Promise<InitialStrengthRating>((resolve) => { release = resolve; });
  } } as unknown as ExtractorType;
  const pendingInput = { ...input, id: "pending" };
  const pending = rememberChatMessage(memory, deferred, pendingInput);
  await started;
  const rawPending = (await repository.load()).records.find((r) => r.table === "memory_trace" && JSON.parse(String(r.data.meta)).chatMessageId === "pending");
  assert.ok(rawPending);
  assert.equal(JSON.parse(String(rawPending.data.meta)).initialStrengthRating, "pending");
  assert.equal((await rememberChatMessage(memory, deferred, pendingInput)).created, false);
  const restartedPending = new MemoryStore(root, testEmbedder(), () => 0.5, repository);
  await restartedPending.load();
  assert.equal((await rememberChatMessage(restartedPending, deferred, pendingInput)).created, false);
  assert.equal(deferredCalls, 1, "pending annotation after restart is not reissued");
  release({ initialStrength: 0.6, moodDelta: 0 });
  await pending;
  const reload = new MemoryStore(root, testEmbedder(), () => 0.5, repository);
  await reload.load();
  assert.equal((await rememberChatMessage(reload, defaultRating, pendingInput)).created, false);
  console.log("✓ concurrent and restarted replay do not duplicate scoring or events");

  // Keep the configured encoder/model: ingestion never replaces it with a fallback.
  const embeddedTexts: string[] = [];
  const cloudRepo = new InMemoryMemoryRepository("configured-encoder");
  const cloud = new MemoryStore(join(root, "cloud"), { model: "original-configured-model", async embed(texts) {
    embeddedTexts.push(...texts); return texts.map((text) => bigramVector(text));
  }, async embedImages(images) { return images.map(() => null); } }, () => 0.5, cloudRepo);
  await cloud.load();
  await rememberChatMessage(cloud, defaultRating, { ...input, id: "cloud" });
  await cloud.flushEmbeddings();
  assert.ok(embeddedTexts.some((text) => text.includes(input.text)));
  assert.equal(cloud.facts[0]!.embeddingModel, "original-configured-model");

  class FailingAnnotationRepository extends InMemoryMemoryRepository {
    override async commit(commit: MemoryCommit): Promise<number> {
      if (commit.changes.some((r) => r.table === "memory_trace" && String(r.data?.meta).includes('"initialStrengthRating":"rated"'))) {
        throw new Error("annotation persistence failed");
      }
      return super.commit(commit);
    }
  }
  const failingRepository = new FailingAnnotationRepository("failing-annotation");
  const failingMemory = new MemoryStore(join(root, "failed-write"), testEmbedder(), () => 0.5, failingRepository);
  await failingMemory.load();
  await assert.rejects(rememberChatMessage(failingMemory, defaultRating, input), /annotation persistence failed/);
  assert.ok((await failingRepository.load()).records.some((r) => r.table === "memory_trace"));
  await assert.rejects(failingMemory.flushEmbeddings(), /unconfirmed/);
  console.log("✓ configured embedding retained, durable failures observable and raw evidence survives");
  console.log("PASS: conversation memory regression");
} finally {
  globalThis.fetch = oldFetch;
  for (const [key, value] of oldEnv) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const resolved = realpathSync(root);
  assert.equal(resolved, root);
  assert.equal(dirname(resolved), parent);
  assert.ok(basename(resolved).startsWith("pygmalion-conversation-memory-"));
  rmSync(resolved, { recursive: true, force: true });
}
