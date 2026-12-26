/**
 * 当前聊天状态（缓存）单元测试。
 * 运行：node --no-warnings --experimental-strip-types scripts/test-chat-state.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  CHAT_STATE_TTL_MS,
  VIRGO_STATE_TTL_MS,
  activatePausedTopicForCue,
  activeTopic,
  activeTopicQuery,
  applyChatStateUpdate,
  carryIntoVirgoState,
  chatStatePath,
  defaultChatState,
  defaultVirgoState,
  effectiveLengthBias,
  effectiveTone,
  loadChatState,
  loadVirgoState,
  saveChatState,
  saveVirgoState,
  takeTopicSeeds,
  tickChatState,
  tickVirgoState,
  virgoStatePath,
} from "../modules/agent/chat-state.ts";

let pass = 0;
let fail = 0;
const ok = (name: string) => { pass++; console.log(`  ✓ ${name}`); };
const bad = (name: string, detail: string) => { fail++; console.log(`  ✗ ${name} — ${detail}`); };
const eq = (name: string, actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) ok(name);
  else bad(name, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
};

const now = new Date("2026-12-16T08:00:00Z");
const dirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pyg-chat-state-"));
  dirs.push(resolve(dir));
  return dir;
}

function sampleState() {
  let state = defaultChatState("main", now);
  state = applyChatStateUpdate(state, {
    topics: [
      {
        id: null, title: "换工作", summary: "他最近在考虑辞职，面试结果还没出来。",
        status: "active", keywords: ["辞职", "面试"], openLoops: ["面试结果还没说"],
        sourceMemoryIds: ["mem-work"],
      },
      {
        id: null, title: "学吉他", summary: "他提过想学吉他。",
        status: "paused", keywords: ["吉他"], openLoops: [], sourceMemoryIds: [],
      },
    ],
    tone: "serious",
    lengthBias: 1.2,
    topicSeeds: [{ text: "你之前说想学吉他，后来真的买了吗", sourceMemoryIds: ["mem-work"] }],
  }, {
    now,
    allowedMemoryIds: new Set(["mem-work", "not-recalled"]),
    userAt: now.toISOString(),
    agentAt: now.toISOString(),
  });
  return state;
}

console.log("\n── 缓存结构与落盘 ──");
{
  const state = sampleState();
  eq("一个 active + 一个 paused", state.topics.map((t) => t.status), ["active", "paused"]);
  eq("activeTopicId 指向 active", activeTopic(state)?.title, "换工作");
  eq("sourceMemoryIds 只保留这轮出现过的记忆", state.topics[0]?.sourceMemoryIds, ["mem-work"]);
  eq("新话题自动生成 id", state.topics.every((t) => t.id.startsWith("topic-")), true);
  eq("话题种子保留", state.pendingTopicSeeds.length, 1);
  eq("话题 query 包含标题/摘要/关键词",
    activeTopicQuery(state).includes("换工作") && activeTopicQuery(state).includes("面试"), true);

  const dir = freshDir();
  saveChatState(dir, state);
  const loaded = loadChatState(dir, "main", new Date(now.getTime() + 60_000));
  eq("落盘后能读回话题", loaded.topics.map((t) => t.title), ["换工作", "学吉他"]);
  eq("落盘后能读回语气和长度", [loaded.tone, loaded.lengthBias], ["serious", 1.2]);
  eq("落盘后种子还在", loaded.pendingTopicSeeds.length, 1);
  eq("不同会话用不同文件", chatStatePath(dir, "main") !== chatStatePath(dir, "other"), true);
  eq("坏 JSON 当空缓存", (() => {
    const broken = freshDir();
    saveChatState(broken, state);
    writeFileSync(chatStatePath(broken, "main"), "{broken", "utf8");
    return loadChatState(broken, "main", now).topics.length;
  })(), 0);
}

console.log("\n── 时间：衰减、过期、恢复基准 ──");
{
  const state = sampleState();
  const fresh = tickChatState(state, new Date(now.getTime() + 30 * 60_000));
  eq("半小时内不衰减", [fresh.tone, fresh.lengthBias], ["serious", 1.2]);

  const later = new Date(now.getTime() + 2 * 3600_000 + 8 * 3600_000);
  const decayed = tickChatState(state, later);
  eq("长时间不用后语气回基准", decayed.tone, "ordinary");
  eq("长度倾向向 1 回落", decayed.lengthBias < 1.2 && decayed.lengthBias > 1, true);

  const expired = tickChatState(state, new Date(now.getTime() + CHAT_STATE_TTL_MS + 60_000));
  eq("超过 TTL 话题清零", expired.topics.length, 0);
  eq("超过 TTL 语气回基准", expired.tone, "ordinary");
  eq("超过 TTL 长度回基准", expired.lengthBias, 1);
  eq("超过 TTL 种子清空", expired.pendingTopicSeeds.length, 0);

  const own = { ...defaultVirgoState(now), tone: "tender" as const, lengthBias: 0.8, lastActiveAt: now.toISOString() };
  const ownExpired = tickVirgoState(own, new Date(now.getTime() + VIRGO_STATE_TTL_MS + 60_000));
  eq("Virgo 自身状态超时也回基准", [ownExpired.tone, ownExpired.lengthBias], ["ordinary", 1]);
  eq("会话语气优先于全局", effectiveTone(state, own), "serious");
  eq("会话中立时用全局语气", effectiveTone({ ...state, tone: "ordinary" }, own), "tender");
  eq("会话有长度倾向时优先", effectiveLengthBias({ ...state, lengthBias: 0.9 }, own), 0.9);
  eq("会话中立时用全局长度", effectiveLengthBias({ ...state, lengthBias: 1 }, own), 0.8);

  const carried = carryIntoVirgoState(own, state, later);
  eq("会话的倾向会轻度带给她自己", carried.tone, "serious");
  eq("自己状态的 id 仍在同一份文件", virgoStatePath(freshDir()).endsWith("virgo-state.json"), true);
  void carried;
}

console.log("\n── 模型更新：容错、上限、来源校验 ──");
{
  const state = sampleState();
  const withoutTopics = applyChatStateUpdate(state, { tone: "playful" }, {
    now: new Date(now.getTime() + 60_000), allowedMemoryIds: new Set(["mem-work"]),
  });
  eq("坏输出（缺 topics）不清空旧话题", withoutTopics.topics.length, 2);
  eq("坏输出仍能更新语气", withoutTopics.tone, "playful");

  const many = applyChatStateUpdate(state, {
    topics: Array.from({ length: 6 }, (_, i) => ({
      id: null, title: `话题${i}`, summary: "", status: i === 0 ? "active" : "paused",
      keywords: [], openLoops: [], sourceMemoryIds: ["not-allowed"],
    })),
    tone: "tender", lengthBias: 99,
    topicSeeds: Array.from({ length: 5 }, (_, i) => ({ text: `种子${i}`, sourceMemoryIds: ["not-allowed"] })),
  }, { now: new Date(now.getTime() + 60_000), allowedMemoryIds: new Set(["mem-work"]) });
  eq("最多保留 4 个话题", many.topics.length, 4);
  eq("多出来的 active 会降级为一个", many.topics.filter((t) => t.status === "active").length, 1);
  eq("编造的 sourceMemoryIds 被过滤", many.topics.every((t) => t.sourceMemoryIds.length === 0), true);
  eq("长度乘数被夹紧", many.lengthBias, 1.5);
  eq("种子最多 3 条且新种子的瞎编来源被过滤",
    [many.pendingTopicSeeds.length, many.pendingTopicSeeds.slice(1).every((s) => s.sourceMemoryIds.length === 0)],
    [3, true]);

  const taken = takeTopicSeeds(many, 2);
  eq("取走种子后缓存里不再有", [taken.seeds.length, taken.state.pendingTopicSeeds.length], [2, 1]);
  eq("再取一次取完", takeTopicSeeds(taken.state, 2).seeds.length, 1);
}

console.log("\n── 旧话题被 cue 到时恢复 ──");
{
  const state = sampleState();
  const activated = activatePausedTopicForCue(state, "我那个吉他还没买", new Date(now.getTime() + 60_000));
  eq("cue 命中 paused 话题", activeTopic(activated)?.title, "学吉他");
  eq("原 active 降为 paused", activated.topics.find((t) => t.title === "换工作")?.status, "paused");
  eq("cue 没命中不改状态", activatePausedTopicForCue(state, "今天天气不错", now), state);

  const dir = freshDir();
  saveVirgoState(dir, { ...defaultVirgoState(now), tone: "playful", lengthBias: 1.1, lastActiveAt: now.toISOString() });
  const loaded = loadVirgoState(dir, new Date(now.getTime() + 60_000));
  eq("Virgo 自身状态能落盘读回", [loaded.tone, loaded.lengthBias], ["playful", 1.1]);
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
