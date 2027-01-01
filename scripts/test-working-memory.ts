/**
 * 短时工作记忆：DB 迁移、独立于长期记忆、全局驱动力。
 * 运行：PYGMALION_TEST=1 node --no-warnings --experimental-strip-types scripts/test-working-memory.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { WorkingMemoryStore, bumpWorkingDrive, defaultWorkingDrives } from "../modules/agent/working-memory.ts";
import { defaultChatState, defaultVirgoState, saveChatState, saveVirgoState } from "../modules/agent/chat-state.ts";
import { addThought, dueThoughts, markThoughtOffered, resolveOfferedThoughts, saveMindForConversation, tickMind } from "../modules/agent/mind.ts";
import { dataRoot } from "../modules/shared/paths.ts";
import { defaultAffect, shouldReachOut } from "../modules/agent/affect.ts";

const now = new Date("2026-12-16T08:00:00Z");
const memoryDir = mkdtempSync(join(dataRoot(), "pyg-working-memory-"));
try {
  // 旧的 mind/chats/virgo-state 文件先存在，模拟升级前数据。
  const legacyChat = defaultChatState("main", now);
  legacyChat.tone = "tender";
  legacyChat.lengthBias = 1.2;
  legacyChat.topics = [{
    id: "topic-work", title: "换工作", summary: "面试结果还没出", status: "active",
    keywords: ["工作"], openLoops: ["面试结果"], sourceMemoryIds: ["mem-1"],
    startedAt: now.toISOString(), lastActiveAt: now.toISOString(),
  }];
  saveChatState(memoryDir, legacyChat);
  let mind = addThought(
    { lastTick: now.toISOString(), thoughts: [] },
    { text: "他其实不太想辞职", source: "他：我再想想", delayMs: 60_000 },
    now,
  );
  saveMindForConversation(memoryDir, "main", mind);
  const legacyVirgo = defaultVirgoState(now);
  legacyVirgo.tone = "serious";
  legacyVirgo.lengthBias = 0.8;
  saveVirgoState(memoryDir, legacyVirgo);

  const store = new WorkingMemoryStore(memoryDir);
  await store.load();
  const migrated = await store.loadConversation("main", now, { legacyFallback: true });
  assert.equal(migrated.chatState.tone, "tender", "旧 chat-state 被迁移到工作记忆");
  assert.equal(migrated.chatState.topics[0]?.title, "换工作");
  assert.equal(migrated.mind.thoughts[0]?.text, "他其实不太想辞职", "旧余念被迁移到工作记忆");
  assert.equal(migrated.mind.thoughts[0]?.importance, 0.8, "余念带重要性");
  assert.equal(migrated.mind.thoughts[0]?.impulse, 0.8, "余念带冲动");

  const global = await store.loadGlobal(now);
  assert.equal(global.virgoState.tone, "serious", "旧 VirgoState 被迁移");
  assert.ok(global.drives.expression > 0 && global.drives.expression <= 1, "表达欲有初值");
  assert.ok(global.drives.sharing > 0 && global.drives.sharing <= 1, "分享欲有初值");

  // 改写并保存，再用新实例读回：证明写的是 DB，而不是旧文件。
  migrated.chatState.tone = "ordinary";
  migrated.mind.thoughts[0]!.text = "改过的余念";
  migrated.topicOpportunities = [{
    id: "seed-1", text: "你之前说想学吉他", createdAt: now.toISOString(), sourceMemoryIds: ["mem-1"],
  }];
  await store.saveConversation(migrated);
  let drives = bumpWorkingDrive(global.drives, "sharing", 0.4, now);
  assert.equal(drives.sharing, Math.min(1, global.drives.sharing + 0.4), "分享欲可以污染边界内增长");
  await store.saveGlobal({ ...global, drives });
  await store.flush();

  const reopened = new WorkingMemoryStore(memoryDir);
  await reopened.load();
  const conversation = await reopened.loadConversation("main", now, { legacyFallback: true });
  assert.equal(conversation.chatState.tone, "ordinary");
  assert.equal(conversation.mind.thoughts[0]?.text, "改过的余念");
  assert.equal(conversation.topicOpportunities[0]?.text, "你之前说想学吉他", "话题机会和余念在同一个工作记忆文档里");
  const reopenedGlobal = await reopened.loadGlobal(now);
  assert.equal(reopenedGlobal.drives.sharing, drives.sharing, "全局驱动力持久化");

  // 全局驱动是同一个 owner：一个会话改了，另一个会话读到同一个值。
  const second = new WorkingMemoryStore(memoryDir);
  await second.load();
  const secondGlobal = await second.loadGlobal(now);
  assert.equal(secondGlobal.drives.sharing, drives.sharing, "欲望是全局的，跨会话共享");

  // 表达欲/分享欲：24h 没刷新就回基准（见 docs/feature-chat-state.md）
  const later = new Date(now.getTime() + 25 * 60 * 60 * 1000);
  const resetGlobal = await reopened.loadGlobal(later);
  assert.equal(resetGlobal.drives.expression, 0.3, "24h 没刷新，表达欲回基准");
  assert.equal(resetGlobal.drives.sharing, 0.2, "24h 没刷新，分享欲回基准");

  // 旧文件即使被改动，也不再覆盖已经迁移好的 DB 文档。
  legacyChat.tone = "serious";
  saveChatState(memoryDir, legacyChat);
  const afterFileChange = await reopened.loadConversation("main", now, { legacyFallback: true });
  assert.equal(afterFileChange.chatState.tone, "ordinary", "迁移后以 DB 为准");

  // 余念的生命周期：提供后不立即删；等一会儿还能想起；用户接住后退场。
  let cycle = addThought(
    { lastTick: now.toISOString(), thoughts: [] },
    { text: "还没说完的事", source: "他：回头再说", delayMs: -1 },
    now,
  );
  assert.equal(dueThoughts(cycle, now).length, 1, "到点的余念可以被提供");
  cycle = markThoughtOffered(cycle, cycle.thoughts[0]!.id, now);
  assert.equal(dueThoughts(cycle, now).length, 0, "刚提供过，不立刻重复");
  cycle = tickMind(cycle, new Date(now.getTime() + 7 * 3600 * 1000));
  assert.equal(dueThoughts(cycle, new Date(now.getTime() + 7 * 3600 * 1000)).length, 1, "过一阵还没说，可以再想起");
  cycle = resolveOfferedThoughts(cycle);
  assert.equal(cycle.thoughts.length, 0, "用户回应后余念退出");

  const decayed = tickMind(
    addThought({ lastTick: now.toISOString(), thoughts: [] },
      { text: "会淡的念头", source: "x", delayMs: -1 }, now),
    new Date(now.getTime() + 3 * 24 * 3600 * 1000),
  );
  assert.ok((decayed.thoughts[0]?.impulse ?? 0) < 0.5, "三天没提，冲动减半");

  // 表达/分享欲是内因：同样的沉默时长，想说话时更早主动开口。
  const affect = defaultAffect(0.1, now);
  affect.lastUserAt = new Date(now.getTime() - 7 * 3600 * 1000).toISOString();
  affect.withdrawal = 0;
  const quiet = shouldReachOut(affect, now, { energy: 1, extraversion: 50, minIdleHours: 8, talkDrive: 0 });
  const wanting = shouldReachOut(affect, now, { energy: 1, extraversion: 50, minIdleHours: 8, talkDrive: 1 });
  assert.equal(quiet.should, false, "没有表达欲时，7 小时还不够主动");
  assert.equal(wanting.should, true, "表达欲高时，同样的沉默会提前开口");

  assert.deepEqual(defaultWorkingDrives(now).updatedAt, now.toISOString());
  console.log("PASS: short-term working memory migration, persistence, drives");
} finally {
  rmSync(memoryDir, { recursive: true, force: true });
}
