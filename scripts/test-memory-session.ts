/**
 * session / prompt 新记忆边界回归。
 * 运行：node --no-warnings --experimental-strip-types scripts/test-memory-session.ts
 * 全部使用合成记录/模拟 LLM；导入前隔离数据根并禁止读取 .env，不启动真实 Session。
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ChatLog, type AppendMessageInput, type Message } from "../modules/shared/chatlog/index.ts";
import type { MemoryStore } from "../modules/agent/memory.ts";
import type { ChatMemoryInput } from "../modules/agent/conversation-memory.ts";
import type { MemoryActivation, MemoryWriteContext, RecallOptions } from "../modules/agent/memory/model.ts";
import type { LoadedPersona, MemorySelection } from "../modules/agent/prompt.ts";
import type { Fact } from "../modules/agent/types.ts";

const tempParent = realpathSync(tmpdir());
const fixtureRoot = mkdtempSync(join(tempParent, "pygmalion-session-regression-"));
const overrides = {
  TMPDIR: fixtureRoot,
  PYGMALION_TEST: "1",
  PYGMALION_ENV_FILE: "/dev/null",
  PYGMALION_NOW: "2026-01-01T07:00:00Z",
  PYGMALION_FORCE_CHARS: "20",
  LLM_TRACE: "0",
};
const oldEnv = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
Object.assign(process.env, overrides);
const originalFetch = globalThis.fetch;

try {
  const { Session } = await import("../modules/agent/session.ts");
  const { buildContextPrompt, buildMemoryBlock } = await import("../modules/agent/prompt.ts");
  const { defaultAffect } = await import("../modules/agent/affect.ts");
  const { defaultBehavior } = await import("../modules/agent/behavior.ts");
  const { defaultChatState, defaultVirgoState } = await import("../modules/agent/chat-state.ts");
  const { defaultWorkingDrives } = await import("../modules/agent/working-memory.ts");
  const now = new Date(overrides.PYGMALION_NOW);
  function makeWorkingMemory() {
    return {
      async load() {},
      async refresh() {},
      async flush() {},
      async loadConversation() {
        return { conversationId: "c", chatState: defaultChatState("c", now),
          mind: { lastTick: now.toISOString(), thoughts: [] }, topicOpportunities: [],
          updatedAt: now.toISOString() };
      },
      async saveConversation() {},
      async loadGlobal() {
        return { virgoState: defaultVirgoState(now), drives: defaultWorkingDrives(now),
          updatedAt: now.toISOString() };
      },
      async saveGlobal() {},
    };
  }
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
      writes: [] as Array<{ facts: readonly Fact[]; context: MemoryWriteContext }>,
      flushes: 0,
      prepared: 0,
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
        const sources = options.sources ?? [];
        const out = [];
        if (sources.includes("user") || sources.includes("inference")) out.push(direct);
        if (sources.includes("browse")) out.push(browse);
        return out;
      },
      associationsOf(_ids: readonly string[], options: RecallOptions) {
        check(options);
        assert.deepEqual(
          [...(options.sources ?? [])].sort(),
          ["browse", "inference", "user"],
        );
        return new Map([
          ["direct", [hint]],
          ["unrendered", [{ ...hint, id: "not-rendered" }]],
        ]);
      },
      spread(_ids: readonly string[], _now: Date, options: RecallOptions) {
        check(options);
        assert.deepEqual(
          [...(options.sources ?? [])].sort(),
          ["browse", "inference", "user"],
        );
        return [related, direct];
      },
      detectConflicts() { return []; },
      topByImportance(_limit: number, _sources: readonly string[], options: RecallOptions) {
        check(options);
        return [direct];
      },
      async prepareQuery() {},
      async prepareRetrieval() { state.prepared++; },
      get facts() { return [direct, hint, related, browse]; },
      async recordActivation(activation: MemoryActivation) {
        const seen = new Set(state.activations.flatMap((item) =>
          item.ids.map((id) => `${item.turnId}\u0000${id}`)));
        const ids = activation.ids.filter((id) => !seen.has(`${activation.turnId}\u0000${id}`));
        if (ids.length === 0) return 0;
        state.activations.push({ ...activation, ids });
        return ids.length;
      },
      async addConversationMessage(input: { text: string; rawText: string; role: "user" | "assistant" }, context: MemoryWriteContext) {
        const old = state.writes.find((write) => write.context.evidence.id === context.evidence.id);
        const stored = { ...fact(context.evidence.id, input.text, context.epistemic, input.role === "user" ? "user" : "inference"),
          binding: { scopeId: context.evidence.scopeId, observerId: context.evidence.observerId,
            subjectIds: context.subjectIds ?? [], evidenceIds: [context.evidence.id], episodeId: context.episodeId,
            representation: context.representation!, epistemic: context.epistemic! } };
        if (!old) state.writes.push({ facts: [stored], context });
        return { id: context.evidence.id, created: !old, fact: stored };
      },
      async rateConversationMessage(id: string, strength: number) {
        const write = state.writes.find((write) => write.context.evidence.id === id)!;
        const stored = { ...write.facts[0], id, strength, importance: strength } as Fact;
        write.facts = [stored];
        return stored;
      },
      async load() {},
      async refresh() {},
      async applyForgetting() { return 0; },
      async flushEmbeddings() { state.flushes++; },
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

  // 窗口必须来自聊天库并严格按 conversationId 隔离；图片消息仍按记忆里的 caption 呈现给模型。
  {
    const log = ChatLog.open(join(fixtureRoot, "window-chat.sqlite3"));
    const user = log.upsertParticipant({ handle: "window-user", displayName: "你", kind: "human" });
    const bot = log.upsertParticipant({ handle: "window-bot", displayName: "她", kind: "bot" });
    log.createConversation({ id: "window-a", title: "A", members: [user.id, bot.id] });
    log.createConversation({ id: "window-b", title: "B", members: [user.id, bot.id] });
    log.createConversation({ id: "window-image", title: "图片", members: [user.id, bot.id] });
    for (let i = 0; i < 30; i++) {
      log.appendMessage({ conversationId: "window-a", senderId: user.id, content: `window-${i}`, createdAt: now.getTime() + i });
    }
    log.appendMessage({ conversationId: "window-b", senderId: user.id, content: "其他会话的消息", createdAt: now.getTime() + 40 });
    const image = log.appendMessage({
      conversationId: "window-image", senderId: user.id, type: "image",
      content: "uploads/window.png", createdAt: now.getTime() + 50,
    });
    const memory = {
      async load() {},
      async applyForgetting() { return 0; },
      findImageByMessageId(id: string) { return id === image.id ? "window-image-memory" : null; },
      recallImage() {
        return { main: { text: "他给我看过一张照片，一只白猫" }, details: [], meta: null, elements: [] };
      },
    } as unknown as MemoryStore;
    const session = Object.create(Session.prototype) as InstanceType<typeof Session>;
    Object.assign(session, {
      personaId: "p", chatlog: log, chatlogConversationId: "window-a", selfParticipantId: bot.id,
      memory, includeLegacyMemory: false, initialization: null, memoryPlans: new Map(),
      workingMemory: makeWorkingMemory(),
    });
    await session.ready();
    const window = (session as unknown as { messages: Array<{ role: string; content: string }> }).messages;
    assert.equal(window.length, 24, "窗口按 24 个用户轮次裁剪");
    assert.equal(window[0]?.content, "window-6", "只保留最近 24 个用户轮次");
    assert.ok(!window.some((message) => message.content === "其他会话的消息"), "别的会话不能进入窗口");

    const imageSession = Object.create(Session.prototype) as InstanceType<typeof Session>;
    Object.assign(imageSession, {
      personaId: "p", chatlog: log, chatlogConversationId: "window-image", selfParticipantId: bot.id,
      memory, includeLegacyMemory: false, initialization: null, memoryPlans: new Map(),
      workingMemory: makeWorkingMemory(),
    });
    await imageSession.ready();
    const imageWindow = (imageSession as unknown as { messages: Array<{ role: string; content: string }> }).messages;
    assert.equal(imageWindow[0]?.content, "（他发来一张图片，你看到的是：一只白猫）", "图片消息在窗口里使用记忆 caption");
    log.close();
  }
  console.log("✓ 窗口从聊天库按会话回灌；截断到 24 轮；图片窗口使用 caption");

  function makeSession(options: { reply?: string; silent?: boolean; fails?: boolean; deferred?: boolean; stateUpdate?: Record<string, unknown> | null } = {}) {
    // 绕过构造器，避免加载任何真实人格/聊天记录；只运行待测会话逻辑。
    const session = Object.create(Session.prototype) as InstanceType<typeof Session>;
    const { memory, state } = makeMemory();
    const records = new Map<string, Message>();
    const behavior = defaultBehavior();
    behavior.turn.barePunctuationRate = 0;
    behavior.turn.messageCount = { alpha: 3, cutoff: 1, max: 1 };
    let release: (() => void) | undefined;
    let ratingEntered!: () => void;
    const ratingStarted = new Promise<void>((resolve) => { ratingEntered = resolve; });
    Object.assign(session, {
      personaId: "p", persona, baseline: "", memory, affect: defaultAffect(), memoryDir: fixtureRoot,
      llm: { baseUrl: "https://invalid.test", apiKey: "synthetic", model: "synthetic" },
      chatlogConversationId: "c", selfParticipantId: "real-bot", userParticipantId: "real-user",
      participantNames: new Map([["real-bot", "她"], ["real-user", "你"]]),
      pendingUserMessages: new Map(), pendingTasks: new Set(), includeLegacyMemory: false,
      initialization: Promise.resolve(), memoryWriteFailure: null, memoryPlans: new Map(),
      messages: [], mind: { lastTick: now.toISOString(), thoughts: [] }, behavior,
      chatState: defaultChatState("c", now), virgoState: defaultVirgoState(now),
      drives: defaultWorkingDrives(now), topicOpportunities: [], workingMemory: makeWorkingMemory(),
      rng: () => 0.5, verbosity: 0.3, userTurns: 0, busy: false, proactiveSent: false, userEngaged: false,
      save() {}, scheduleAfterthought() {},
      async generateWithRecall() {
        if (options.fails) throw new Error("mock generation failure");
        if (options.silent) return "[[不回]]";
        return options.reply ?? "收到你的消息了";
      },
      extractor: {
        async rateInitialStrength(_text: string, role: string) {
          const rating = { initialStrength: role === "user" ? 0.5 : 0.8, moodDelta: 0 };
          if (options.deferred && role === "assistant") return new Promise<typeof rating>((resolve) => {
            release = () => resolve(rating); ratingEntered();
          });
          return rating;
        },
        async extractFacts() {
          return { facts: [], invalidates: [] };
        },
        async updateChatState() {
          return options.stateUpdate ?? null;
        },
      },
      chatlog: {
        getMessage: (id: string) => records.get(id) ?? null,
        listMessages: (opts: { conversationId: string; limit?: number }) =>
          [...records.values()]
            .filter((message) => message.conversationId === opts.conversationId)
            .slice(-(opts.limit ?? 200)),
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
    return { session, state, records, ratingStarted, release: () => { assert.ok(release); release(); } };
  }

  // Arrival is retained even when reply processing is cancelled or optional vision fails.
  const arrival = makeSession();
  arrival.session.logUserMessage("早", "arrival-only");
  await arrival.session.flush();
  assert.equal(arrival.state.writes.length, 1);
  assert.equal(arrival.state.writes[0]!.context.evidence.sourceRef, "arrival-only");
  assert.ok(arrival.state.writes[0]!.facts[0]!.text.includes("早"));
  const shortcut = makeSession();
  const beforeShortcut = fetchCount;
  const timeReplies = await shortcut.session.respond("现在几点了？");
  assert.equal(fetchCount, beforeShortcut, "time shortcut skips reply model");
  assert.equal(timeReplies.length, 1);
  assert.equal(shortcut.state.writes.length, 1, "time question always remembered");
  assert.equal(shortcut.records.size, 1, "shortcut must not pre-log an unsent answer");
  shortcut.session.logAgentMessage(timeReplies[0]!, "time-delivered");
  await shortcut.session.flush();
  assert.equal(shortcut.state.writes.length, 2);
  assert.equal(shortcut.state.writes[1]!.context.epistemic, "generated");
  // 图片轮：主对话消息里必须直接出现 image_url，而不是用 caption 文本替代。
  const imageTurn = makeSession();
  const imageDataUrl = "data:image/png;base64,AAAA";
  await imageTurn.session.respond("（他发来一张图片）", { images: [imageDataUrl], modelText: "" });
  const imageWindow = (imageTurn.session as unknown as { messages: Array<{ role: string; content: unknown }> }).messages;
  const imageMessage = [...imageWindow].reverse().find((message) => message.role === "user");
  const imageContent = imageMessage?.content;
  assert.ok(Array.isArray(imageContent), "图片轮用户消息使用 content 块数组");
  const imageParts = imageContent as Array<{ type: string; image_url?: { url?: string } }>;
  assert.ok(
    imageParts.some((part) => part.type === "image_url" && part.image_url?.url === imageDataUrl),
    "主对话直接拿到原图",
  );
  assert.ok(
    !JSON.stringify(imageParts).includes("你看到的是"),
    "不再用 caption 替代原图",
  );
  assert.ok(
    !JSON.stringify(imageParts).includes("（他发来一张图片）"),
    "内部检索用文字不进入模型消息",
  );
  console.log("✓ 图片轮直接发送 image_url，不用 caption 代替");
  const bypass = makeSession();
  bypass.session.logAgentMessage("忽然想起你", "bypass-delivered");
  await bypass.session.flush();
  assert.equal(bypass.state.writes.length, 1, "direct proactive delivery requires no respond");
  assert.equal(bypass.state.writes[0]!.context.evidence.sourceRef, "bypass-delivered");
  const noLog = makeSession();
  (noLog.session as unknown as { chatlog: null }).chatlog = null;
  noLog.session.logUserMessage("离线问候", "local-arrival");
  await noLog.session.respond("离线问候", { logUserMessage: false });
  await noLog.session.flush();
  assert.equal(noLog.state.writes.length, 1, "chatlog-unavailable arrival/response share source identity");
  console.log("✓ 到达即保存、时间捷径、主动绕行送达、无聊天库回退不重复");

  const success = makeSession({ deferred: true });
  const logged = success.session.logUserMessage("小林换工作");
  assert.ok(logged);
  assert.equal((await success.session.respond("小林换工作", { logUserMessage: false, recallBeforeAt: logged.createdAt })).length, 1);
  assert.equal(success.records.size, 1);
  const userWrite = success.state.writes[0]!;
  assert.equal(userWrite.context.evidence.sourceRef, logged.id);
  assert.equal(userWrite.context.evidence.source, "user");
  assert.equal(userWrite.context.epistemic, "reported");
  assert.deepEqual(userWrite.context.subjectIds, ["real-user"]);
  assert.deepEqual(userWrite.context.evidence.participantIds, ["real-user"]);
  assert.equal(userWrite.context.evidence.observerId, "p");
  assert.equal(success.state.activations.length, 2);
  assert.equal(success.state.activations[0]!.turnId, success.state.activations[1]!.turnId);
  assert.deepEqual(success.state.activations[0]!.ids, ["direct", "browse"]);
  assert.equal(success.state.writes.length, 1, "unsent assistant generation has no memory");
  const assistantRecords = () =>
    [...success.records.values()].filter((message) => message.senderId === "real-bot").length;
  assert.equal(assistantRecords(), 0, "unsent assistant generation has no chatlog delivery");
  success.session.logAgentMessage("实际送达的回复", "delivered-reply");
  await success.ratingStarted;
  let flushed = false;
  const pending = success.session.flush().then(() => { flushed = true; });
  await Promise.resolve();
  assert.equal(flushed, false);
  success.release();
  await pending;
  assert.equal(success.state.activations.length, 4, "助手实际发送也触发检索并激活相关记忆");
  assert.notEqual(success.state.activations[2]!.turnId, success.state.activations[0]!.turnId,
    "助手消息使用自己的回合身份");
  const sharedWrite = success.state.writes[1]!;
  assert.equal(sharedWrite.facts[0]!.source, "inference");
  assert.equal(sharedWrite.context.evidence.source, "agent");
  assert.equal(sharedWrite.context.epistemic, "generated");
  assert.equal(sharedWrite.context.evidence.sourceRef, "delivered-reply");
  assert.notEqual(sharedWrite.context.episodeId, userWrite.context.episodeId);
  assert.equal(sharedWrite.facts[0]!.importance, 0.8);
  assert.deepEqual(sharedWrite.context.subjectIds, ["real-bot"]);
  const internal = success.session as unknown as {
    userMemoryInput(text: string, options: { messageId: string }, now: Date): ChatMemoryInput;
  };
  const { conversationMemoryContext } = await import("../modules/agent/conversation-memory.ts");
  const retryContext = conversationMemoryContext(internal.userMemoryInput("小林换工作", { messageId: logged.id }, now));
  assert.equal(retryContext.episodeId, userWrite.context.episodeId);
  assert.equal(success.records.size, 2);
  console.log("✓ 预记 messageId 复用、稳定证据/情景、真实参与者、reported/generated 分离、flush 等待抽取");

  // 网页/QQ 侧在请求到达前就把来消息写进聊天库；回复前窗口回灌不能把它算两次。
  const prelogged = makeSession({ reply: "看到了" });
  const preloggedMessage = prelogged.session.logUserMessage("已经写进聊天库的消息");
  assert.ok(preloggedMessage);
  await prelogged.session.respond("已经写进聊天库的消息", {
    logUserMessage: false,
    recallBeforeAt: preloggedMessage.createdAt,
  });
  const preloggedWindow = (prelogged.session as unknown as { messages: Array<{ role: string; content: string }> }).messages;
  const incomingInWindow = preloggedWindow.filter(
    (message) => message.role === "user" && message.content.includes("已经写进聊天库的消息"),
  );
  assert.equal(incomingInWindow.length, 1, "预记的来消息只进上下文一次");
  console.log("✓ 预记的来消息只进窗口一次（聊天库回灌 + 本轮推送不重复）");

  // 真实不可变证据校验：跨时间重放同一预记消息，generated 派生不能改发生时间。
  const { MemoryGraph } = await import("../modules/agent/memory/graph.ts");
  try {
    const graph = new MemoryGraph();
    const replay = makeSession();
    const originalAdd = replay.session.memory.addConversationMessage.bind(replay.session.memory);
    replay.session.memory.addConversationMessage = (input, context) => {
      graph.register(context);
      return originalAdd(input, context);
    };
    const record = replay.session.logUserMessage("小林换工作");
    assert.ok(record);
    const options = { messageId: record.id, logUserMessage: false };
    await replay.session.respond("小林换工作", options);
    await replay.session.flush();
    process.env["PYGMALION_NOW"] = new Date(now.getTime() + 3_600_000).toISOString();
    await replay.session.respond("小林换工作", options);
    await replay.session.flush();
    assert.equal(replay.state.writes.length, 1, "重放用户消息不重复写入，也不记未发送回复");
    assert.equal(replay.state.writes[0]!.context.evidence.occurredAt, record.createdAt / 1000);
    replay.session.logAgentMessage("真实回复", "replayed-delivery");
    await replay.session.flush();
    replay.session.logAgentMessage("真实回复", "replayed-delivery");
    await replay.session.flush();
    const generated = replay.state.writes.filter((write) => write.context.epistemic === "generated");
    assert.equal(generated.length, 1, "同一送达消息 id 重放不重复写入");
    assert.equal(generated[0]!.context.evidence.occurredAt, now.getTime() / 1000);
    assert.equal(replay.records.size, 2);
  } finally {
    process.env["PYGMALION_NOW"] = overrides.PYGMALION_NOW;
  }
  console.log("✓ 跨时间重放同一 messageId 的 user/generated 证据均保持不可变");

  for (const options of [{ silent: true }, { reply: "" }, { fails: true }]) {
    const test = makeSession(options);
    if ("fails" in options) await assert.rejects(test.session.respond("小林换工作"), /mock generation failure/);
    else assert.deepEqual(await test.session.respond("小林换工作"), []);
    assert.equal(test.state.activations.length, 2, "用户消息到达即查询并激活相关记忆");
    assert.ok(test.state.flushes >= 1, "本轮开始必须等待已排队的持久化");
    await test.session.flush();
    assert.equal(test.state.writes.length, 1);
  }
  console.log("✓ 沉默、空回复、生成失败不取消用户消息到达时的记忆强化，也不抽取空回复");

  const chatStateUpdate = {
    topics: [{
      id: null, title: "换工作", summary: "他今天说到面试结果还没出来。", status: "active",
      keywords: ["工作", "面试"], openLoops: ["面试结果还没说"], sourceMemoryIds: [],
    }],
    tone: "serious", lengthBias: 1.1, topicSeeds: [],
  };
  const chatted = makeSession({ reply: "嗯，面试结果出来了吗", stateUpdate: chatStateUpdate });
  await chatted.session.respond("小林换工作");
  await chatted.session.flush();
  const cached = chatted.session as unknown as {
    chatState: { topics: Array<{ title: string }>; tone: string; lastUserAt: string | null; lastAgentAt: string | null };
    virgoState: { tone: string };
  };
  assert.equal(cached.chatState.topics[0]?.title, "换工作", "回复后更新当前话题");
  assert.equal(cached.chatState.tone, "serious", "回复后更新短期语气");
  assert.ok(cached.chatState.lastUserAt && cached.chatState.lastAgentAt, "缓存记录这轮双方的时间");
  assert.equal(cached.virgoState.tone, "serious", "会话倾向轻度带进 Virgo 自身状态");
  console.log("✓ 聊天状态在回复后更新，并写入会话缓存 / Virgo 自身状态");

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
  const proactiveReplies = await proactive.session.reachOut();
  assert.ok(proactive.state.prepared >= 1, "主动搭话必须先准备 HNSW 检索，不能等 buildContextPrompt 才抛错");
  assert.equal(proactive.state.writes.length, 0, "未发送主动消息不入记忆");
  for (const reply of proactiveReplies) proactive.session.logAgentMessage(reply);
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
  shutdown.session.logAgentMessage("实际送达的回复");
  await shutdown.ratingStarted;
  let stopped = false;
  const stopping = shutdown.session.shutdown().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  shutdown.release();
  await stopping;
  assert.equal(shutdown.state.writes[1]!.context.epistemic, "generated");
  console.log("✓ shutdown 等待后台记忆抽取及远端写回");

  // 同一存储的另一个会话已提交：响应必须先刷新，再进行本轮预提取写回。
  const { MemoryStore: RealMemoryStore } = await import("../modules/agent/memory.ts");
  const { InMemoryMemoryRepository } = await import("../modules/agent/memory/repository.ts");
  const { testEmbedder } = await import("../modules/agent/embed.ts");
  const sharedRepository = new InMemoryMemoryRepository("session-shared-store");
  const liveMemory = new RealMemoryStore(join(fixtureRoot, "session-shared"), testEmbedder(), () => 0.5, sharedRepository);
  const siblingMemory = new RealMemoryStore(join(fixtureRoot, "session-shared"), testEmbedder(), () => 0.5, sharedRepository);
  await liveMemory.load();
  await siblingMemory.load();
  await siblingMemory.addFacts([{ text: "另一个会话刚记住的事" }], {
    ...userWrite.context,
    evidence: { ...userWrite.context.evidence, id: "sibling-evidence" },
    episodeId: "sibling-episode",
  });
  assert.equal(liveMemory.factCount, 0, "同步读取仍是上次确认的快照");
  const refreshedTurn = makeSession();
  refreshedTurn.session.memory = liveMemory;
  assert.equal((await refreshedTurn.session.respond("小林换工作")).length, 1);
  await refreshedTurn.session.flush();
  assert.ok(liveMemory.facts.some((row) => row.text === "另一个会话刚记住的事"));
  assert.ok(liveMemory.facts.some((row) => row.text.includes("小林换工作")));
  assert.ok(!liveMemory.facts.some((row) => row.binding?.epistemic === "generated"));
  refreshedTurn.session.logAgentMessage("实际送达的回复");
  await refreshedTurn.session.flush();
  assert.ok(liveMemory.facts.some((row) => row.binding?.epistemic === "generated" && row.text.includes("实际送达")));
  console.log("✓ 跨会话新提交在本轮抽取写入之前刷新，不以旧 revision 误报冲突");

  for (const failedActivation of [1, 2]) {
    const failed = makeSession();
    const activate = failed.session.memory.recordActivation.bind(failed.session.memory);
    let activationCalls = 0;
    failed.session.memory.recordActivation = async (activation) => {
      activationCalls++;
      if (activationCalls === failedActivation) throw new Error("synthetic activation persistence failure");
      return activate(activation);
    };
    await assert.rejects(failed.session.respond("小林换工作"), /activation persistence failure/);
    const window = failed.session as unknown as { messages: Array<{ role: string; content: string }> };
    assert.equal(window.messages.filter((m) => m.role === "assistant").length, 0, "未提交激活的回复不能残留为已说过的话");
    const failedAssistantRecords = () =>
      [...failed.records.values()].filter((message) => message.senderId === "real-bot").length;
    assert.equal(failedAssistantRecords(), 0);
    assert.equal(failed.state.writes.length, 1, "失败回复不调度 generated 记忆写回");
    failed.session.memory.recordActivation = activate;
    const delivered = await failed.session.respond("重试小林换工作");
    assert.equal(delivered.length, 1);
    for (const reply of delivered) failed.session.logAgentMessage(reply);
    await failed.session.flush();
    assert.equal(window.messages.filter((m) => m.role === "assistant").length, 1);
    assert.equal(failedAssistantRecords(), 1);
  }
  console.log("✓ 直接/关联激活提交失败都不污染上下文或历史，显式重试只出现一条成功回复");

  const unavailable = makeSession();
  unavailable.session.memory.addConversationMessage = async () => { throw new Error("synthetic unavailable primary"); };
  await assert.rejects(unavailable.session.respond("小林换工作"), /unavailable primary/);
  assert.equal(unavailable.state.activations.length, 0);
  assert.equal(unavailable.records.size, 1, "原始用户消息仍保留在独立聊天记录库");

  const delayedFailure = makeSession();
  const originalWrite = delayedFailure.session.memory.addConversationMessage.bind(delayedFailure.session.memory);
  delayedFailure.session.memory.addConversationMessage = async (input, context) => {
    if (context.epistemic === "generated") throw new Error("synthetic background primary failure");
    return originalWrite(input, context);
  };
  await delayedFailure.session.respond("小林换工作");
  delayedFailure.session.logAgentMessage("实际送达后写回失败");
  await assert.rejects(delayedFailure.session.flush(), /后台记忆任务失败/);
  // ★ 新契约（服务器 12-30 事故定稿）：瞬时后台失败报告一次即清除，
  //   不得永久卡死后续回合——死 bot 直到重启正是旧行为造成的。
  const recovered = await delayedFailure.session.respond("再次聊天");
  assert.equal(recovered.length, 1, "瞬时后台失败不得永久卡死会话");

  const embeddingFailure = makeSession();
  embeddingFailure.session.memory.flushEmbeddings = async () => { throw new Error("synthetic vector commit failure"); };
  await assert.rejects(embeddingFailure.session.flush(), /vector commit failure/);
  console.log("✓ 主存储/后台写回/向量提交失败显式传播，不谎称本地已保存");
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
