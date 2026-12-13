/**
 * session / prompt 新记忆边界回归。
 * 运行：node --no-warnings --experimental-strip-types scripts/test-memory-session.ts
 * 全部使用合成记录/模拟 LLM；导入前隔离数据根并禁止读取 .env，不启动真实 Session。
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AppendMessageInput, Message } from "../src/chatlog/index.ts";
import type { MemoryStore, NewFactInput } from "../src/memory.ts";
import type { MemoryActivation, MemoryWriteContext, RecallOptions } from "../src/memory/model.ts";
import type { LoadedPersona, MemorySelection } from "../src/prompt.ts";
import type { Fact, Turn } from "../src/types.ts";

const tempParent = realpathSync(tmpdir());
const fixtureRoot = mkdtempSync(join(tempParent, "pygmalion-session-regression-"));
const overrides = {
  TMPDIR: fixtureRoot,
  PYGMALION_TEST: "1",
  PYGMALION_ENV_FILE: "/dev/null",
  PYGMALION_NOW: "2026-01-01T07:00:00Z",
  PYGMALION_FORCE_CHARS: "20",
  LLM_TRACE: "0",
  LLM_TRACE_FLAG: join(fixtureRoot, "no-trace"),
};
const oldEnv = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
Object.assign(process.env, overrides);
const originalFetch = globalThis.fetch;

try {
  const { Session } = await import("../src/session.ts");
  const { buildContextPrompt, buildMemoryBlock } = await import("../src/prompt.ts");
  const { defaultAffect } = await import("../src/affect.ts");
  const { defaultBehavior } = await import("../src/behavior.ts");
  const now = new Date(overrides.PYGMALION_NOW);
  const binding = {
    scopeId: "p:c", observerId: "p", subjectIds: [], evidenceIds: ["ev"],
    episodeId: "episode", representation: "semantic" as const, epistemic: "reported" as const,
  };
  function fact(id: string, text: string, epistemic: NonNullable<Fact["binding"]>["epistemic"] = "reported", source: Fact["source"] = "user"): Fact {
    return {
      id, text, source, binding: { ...binding, epistemic }, confidence: 0.7,
      importance: 0.4, keywords: ["工作"], createdAt: now.toISOString(), updatedAt: now.toISOString(),
    };
  }
  const direct = fact("direct", "小林最近换了工作");
  const hint = { ...fact("hint", "模型提到共同散步", "generated", "inference"), kind: "fact", strength: 0.4 };
  const related = fact("related", "小林可能喜欢新工作", "inferred", "inference");
  const browse = fact("browse", "外部新闻", "reported", "browse");
  const persona: LoadedPersona = {
    config: {
      id: "p", displayName: "测试人格", chronotype: "night", chronotypeDrift: 0,
      traits: { extraversion: 50, openness: 50, agreeableness: 50, conscientiousness: 50 },
    },
    personaText: "测试人格",
  };
  let fetchCount = 0;
  let fetchReply = "这是一条成功的主动消息";
  globalThis.fetch = async () => {
    fetchCount++;
    return new Response(JSON.stringify({ choices: [{ message: { content: fetchReply } }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };

  function makeMemory() {
    const state = {
      activations: [] as MemoryActivation[],
      writes: [] as Array<{ facts: readonly NewFactInput[]; context: MemoryWriteContext }>,
      projections: 0,
      history: [] as Turn[],
      reads: [] as RecallOptions[],
    };
    const check = (options: RecallOptions) => {
      assert.equal(options.scopeId, "p:c");
      assert.equal(options.includeLegacy, false);
    };
    const implementation = {
      retrieve(_query: string, _limit: number, _now: Date, options: RecallOptions) {
        check(options);
        state.reads.push(options);
        return options.sources?.includes("browse") ? [browse] : [direct];
      },
      associationsOf(_ids: readonly string[], options: RecallOptions) {
        check(options);
        assert.deepEqual(options.sources, ["user", "inference"]);
        return new Map([
          ["direct", [hint]],
          ["unrendered", [{ ...hint, id: "not-rendered" }]],
        ]);
      },
      spread(_ids: readonly string[], _now: Date, options: RecallOptions) {
        check(options);
        assert.deepEqual(options.sources, ["user", "inference"]);
        return [related, direct];
      },
      detectConflicts() { return []; },
      topByImportance(_limit: number, _sources: readonly string[], options: RecallOptions) {
        check(options);
        return [direct];
      },
      async prepareQuery() {},
      recordActivation(activation: MemoryActivation) {
        state.activations.push(activation);
        return activation.ids.length;
      },
      addFacts(facts: readonly NewFactInput[], context: MemoryWriteContext) {
        state.writes.push({ facts, context });
        return { added: facts.length, merged: 0 };
      },
      async flushProjection() { state.projections++; },
      async flushEmbeddings() {},
      appendTurn(turn: Turn) { state.history.push(turn); },
      saveHistory() {},
    };
    return { memory: implementation as unknown as MemoryStore, state };
  }

  const promptMemory = makeMemory();
  const selection: MemorySelection = { directIds: ["stale"], associatedIds: ["stale"] };
  const promptContext = {
    persona, personaId: "p", baseline: "", memory: promptMemory.memory,
    scopeId: "p:c", includeLegacyMemory: false, memorySelection: selection,
    affect: defaultAffect(), query: "小林换工作", now, canRecall: true,
  };
  const text = buildContextPrompt(promptContext);
  assert.deepEqual(selection.directIds, ["direct", "browse"]);
  assert.deepEqual(selection.associatedIds, ["hint", "related"]);
  assert.equal(promptMemory.state.activations.length, 0);
  assert.ok(text.includes("reported ·"));
  assert.ok(text.includes("inferred ·"));
  assert.ok(text.includes("generated ·"));
  assert.ok(!text.includes("他小林"));
  assert.ok(!text.includes("更早的事你**不记得**"));
  buildContextPrompt(promptContext);
  assert.equal(promptMemory.state.activations.length, 0);
  assert.ok(buildMemoryBlock([{ ...direct, binding: undefined, text: "喜欢茶" }], [], now).includes("他喜欢茶"));
  const emptyMemory = makeMemory();
  emptyMemory.memory.retrieve = () => [];
  buildContextPrompt({ ...promptContext, memory: emptyMemory.memory });
  assert.deepEqual(selection, { directIds: [], associatedIds: [] });
  console.log("✓ prompt 纯读、scope/source 参数、实际展示 ids、认识边界与旧记录主语兼容");

  function makeSession(options: { reply?: string; silent?: boolean; fails?: boolean; deferred?: boolean } = {}) {
    // 绕过构造器，避免加载任何真实人格/聊天记录；只运行待测会话逻辑。
    const session = Object.create(Session.prototype) as InstanceType<typeof Session>;
    const { memory, state } = makeMemory();
    const records = new Map<string, Message>();
    const behavior = defaultBehavior();
    behavior.acts["silence"] = options.silent ? 1 : 0;
    behavior.bounds["silence"] = options.silent ? [1, 1] : [0, 0];
    behavior.turn.barePunctuationRate = 0;
    behavior.turn.messageCount = { alpha: 3, cutoff: 1, max: 1 };
    let release: (() => void) | undefined;
    Object.assign(session, {
      personaId: "p", persona, baseline: "", memory, affect: defaultAffect(), memoryDir: fixtureRoot,
      llm: { baseUrl: "https://invalid.test", apiKey: "synthetic", model: "synthetic" },
      chatlogConversationId: "c", selfParticipantId: "real-bot", userParticipantId: "real-user",
      participantNames: new Map([["real-bot", "她"], ["real-user", "你"]]),
      pendingUserMessages: new Map(), pendingTasks: new Set(), includeLegacyMemory: false,
      messages: [], mind: { lastTick: now.toISOString(), thoughts: [] }, behavior,
      rng: () => 0.5, verbosity: 0.3, userTurns: 0, busy: false, proactiveSent: false, userEngaged: false,
      save() {}, scheduleAfterthought() {},
      async generateWithRecall() {
        if (options.fails) throw new Error("mock generation failure");
        return options.reply ?? "收到你的消息了";
      },
      extractor: {
        async extract(_user: string, agent: string) {
          if (!agent) return { facts: [{ text: "小林换工作", importance: 0.5, confidence: 0.7, keywords: [] }], moodDelta: 0 };
          const shared = { facts: [{ text: "模型自述一起散步", importance: 0.8 }], moodDelta: 0 };
          if (options.deferred) return new Promise<typeof shared>((resolve) => { release = () => resolve(shared); });
          return shared;
        },
      },
      chatlog: {
        getMessage: (id: string) => records.get(id) ?? null,
        appendMessage(input: AppendMessageInput): Message {
          const message: Message = {
            ...input, id: input.id ?? `server-${records.size}`, createdAt: now.getTime(),
            type: "text", seq: records.size + 1, replyTo: null, meta: null,
          };
          records.set(message.id, message);
          return message;
        },
      },
    });
    return { session, state, records, release: () => { assert.ok(release); release(); } };
  }

  const success = makeSession({ deferred: true });
  const logged = success.session.logUserMessage("小林换工作");
  assert.ok(logged);
  assert.equal((await success.session.respond("小林换工作", { logUserMessage: false, recallBeforeAt: logged.createdAt })).length, 1);
  assert.equal(success.records.size, 1);
  const userWrite = success.state.writes[0]!;
  assert.equal(userWrite.context.evidence.sourceRef, logged.id);
  assert.equal(userWrite.context.evidence.source, "user");
  assert.equal(userWrite.context.epistemic, "reported");
  assert.deepEqual(userWrite.context.subjectIds, []);
  assert.deepEqual(userWrite.context.evidence.participantIds, ["real-bot", "real-user"]);
  assert.equal(userWrite.context.evidence.observerId, "p");
  assert.equal(success.state.activations.length, 2);
  assert.equal(success.state.activations[0]!.turnId, success.state.activations[1]!.turnId);
  assert.deepEqual(success.state.activations[0]!.ids, ["direct", "browse"]);
  let flushed = false;
  const pending = success.session.flush().then(() => { flushed = true; });
  await Promise.resolve();
  assert.equal(flushed, false);
  success.release();
  await pending;
  const sharedWrite = success.state.writes[1]!;
  assert.equal(sharedWrite.facts[0]!.source, "inference");
  assert.equal(sharedWrite.context.evidence.source, "inference");
  assert.equal(sharedWrite.context.epistemic, "generated");
  assert.equal(sharedWrite.context.evidence.sourceRef, logged.id);
  assert.equal(sharedWrite.context.episodeId, userWrite.context.episodeId);
  assert.ok(sharedWrite.facts[0]!.importance! <= 0.35);
  const internal = success.session as unknown as {
    userMemoryContext(text: string, options: { messageId: string }, now: Date): MemoryWriteContext;
  };
  const retryContext = internal.userMemoryContext("小林换工作", { messageId: logged.id }, now);
  assert.equal(retryContext.episodeId, sharedWrite.context.episodeId);
  assert.equal(success.records.size, 1);
  console.log("✓ 预记 messageId 复用、稳定证据/情景、真实参与者、reported/generated 分离、flush 等待抽取");

  // 真实不可变证据校验：跨时间重放同一预记消息，generated 派生不能改发生时间。
  const { DatabaseSync } = await import("node:sqlite");
  const { MemoryGraph } = await import("../src/memory/graph.ts");
  const replayDb = new DatabaseSync(":memory:");
  try {
    const graph = new MemoryGraph(replayDb);
    const replay = makeSession();
    const originalAdd = replay.session.memory.addFacts.bind(replay.session.memory);
    replay.session.memory.addFacts = (facts, context) => {
      assert.ok(context);
      graph.register(context);
      return originalAdd(facts, context);
    };
    const record = replay.session.logUserMessage("小林换工作");
    assert.ok(record);
    const options = { messageId: record.id, logUserMessage: false };
    await replay.session.respond("小林换工作", options);
    await replay.session.flush();
    process.env["PYGMALION_NOW"] = new Date(now.getTime() + 3_600_000).toISOString();
    await replay.session.respond("小林换工作", options);
    await replay.session.flush();
    const generated = replay.state.writes.filter((write) => write.context.epistemic === "generated");
    assert.equal(generated.length, 2, "重放的生成派生不能因证据时间变化而被后台拒绝");
    assert.deepEqual(generated[0]!.context, generated[1]!.context);
    assert.equal(generated[0]!.context.evidence.occurredAt, record.createdAt / 1000);
    assert.equal(replay.records.size, 1);
  } finally {
    process.env["PYGMALION_NOW"] = overrides.PYGMALION_NOW;
    replayDb.close();
  }
  console.log("✓ 跨时间重放同一 messageId 的 user/generated 证据均保持不可变");

  for (const options of [{ silent: true }, { reply: "" }, { fails: true }]) {
    const test = makeSession(options);
    if ("fails" in options) await assert.rejects(test.session.respond("小林换工作"), /mock generation failure/);
    else assert.deepEqual(await test.session.respond("小林换工作"), []);
    assert.equal(test.state.activations.length, 0);
    assert.ok(test.state.projections >= 2, "本轮开始和结束均尝试同步，包括沉默/失败");
    await test.session.flush();
    assert.equal(test.state.writes.length, 1);
  }
  console.log("✓ 沉默、空回复、生成失败均不强化、不抽取空回复");

  process.env["PYGMALION_FORCE_CHARS"] = "60";
  fetchReply = "这是一条比原回复更长的测试消息，用来确认字数重试之后同一轮实际只提交一次激活，不会因为模型调用重试而重复增强记忆。";
  const beforeRetry = fetchCount;
  const retried = makeSession({ reply: "嗯" });
  await retried.session.respond("小林换工作", { messageId: "retry-message" });
  assert.ok(fetchCount > beforeRetry);
  assert.equal(retried.state.activations.length, 2);
  assert.equal(new Set(retried.state.activations.map((activation) => activation.turnId)).size, 1);
  await retried.session.flush();
  process.env["PYGMALION_FORCE_CHARS"] = "20";
  console.log("✓ 长度重试共享 turnId，最终输出仅提交一次直接/关联激活");

  const proactive = makeSession();
  Object.assign(proactive.session, { messages: [{ role: "user", content: "小林换工作" }] });
  await proactive.session.reachOut();
  assert.equal(proactive.state.activations.length, 2);
  assert.ok(proactive.state.activations[0]!.turnId.startsWith("p:c:outreach:"));
  await proactive.session.flush();
  fetchReply = "";
  const noProactive = makeSession();
  await noProactive.session.reachOut();
  assert.equal(noProactive.state.activations.length, 0);
  await noProactive.session.flush();
  console.log("✓ 主动搭话沿用 scope/source 限制，只有非空生成才激活");

  const shutdown = makeSession({ deferred: true });
  Object.assign(shutdown.session, { refreshNarrative: async () => null });
  await shutdown.session.respond("小林换工作");
  let stopped = false;
  const stopping = shutdown.session.shutdown().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  shutdown.release();
  await stopping;
  assert.equal(shutdown.state.writes[1]!.context.epistemic, "generated");
  console.log("✓ shutdown 等待后台记忆抽取及投影写回");

  const unavailable = makeSession();
  unavailable.session.memory.flushProjection = async () => { throw new Error("synthetic unavailable projection"); };
  const originalWarn = console.warn;
  let warnings = 0;
  console.warn = () => { warnings++; };
  try {
    assert.ok((await unavailable.session.respond("小林换工作")).length > 0);
    await unavailable.session.flush();
    assert.ok(warnings > 0);
  } finally {
    console.warn = originalWarn;
  }
  console.log("✓ 投影失败告警但不打断聊天");
  console.log("PASS: memory session regression");
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of oldEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // 删除前验证解析后的绝对路径仍是本脚本创建的专属临时目录。
  const resolved = realpathSync(fixtureRoot);
  assert.equal(resolved, fixtureRoot);
  assert.equal(dirname(resolved), tempParent);
  assert.ok(basename(resolved).startsWith("pygmalion-session-regression-"));
  rmSync(resolved, { recursive: true, force: true });
}
