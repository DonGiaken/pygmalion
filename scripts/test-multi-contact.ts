/**
 * 多联系人回归：host 唯一、guest 独立账号、会话窗口、关系状态、全局情绪与余念隔离。
 * 全部使用临时数据根 / 合成消息，不读取真实数据。
 */
import assert from "node:assert/strict";
import { logWarn } from "../modules/shared/log.ts";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const tempParent = realpathSync(tmpdir());
const fixtureRoot = mkdtempSync(join(tempParent, "pygmalion-multi-contact-"));
const overrides = {
  TMPDIR: fixtureRoot,
  PYGMALION_TEST: "1",
  PYGMALION_ENV_FILE: "/dev/null",
  LLM_TRACE: "0",
};
const oldEnv = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
Object.assign(process.env, overrides);
let resetContacts: (() => void) | undefined;

try {
  const { chatlogPath, personaDir, personaMemoryDir } = await import("../modules/shared/paths.ts");
  const { ChatLog } = await import("../modules/shared/chatlog/index.ts");
  const {
    avatarContact,
    contactForParticipant,
    ensureGuestContact,
    ensureHostContact,
    countWebAccounts,
    createWebAccount,
    getContact,
    getHostContact,
    getWebAccountById,
    getWebAccountByUsername,
    loadRelationState,
    resetContactsForTest,
    setWebAccountDisabled,
    setWebAccountPassword,
  } = await import("../modules/shared/contacts.ts");
  resetContacts = resetContactsForTest;
  const { Session } = await import("../modules/agent/session.ts");
  const { defaultAffect } = await import("../modules/agent/affect.ts");
  const { coerceFactExtraction } = await import("../modules/agent/extract.ts");
  const { buildStateBlock } = await import("../modules/agent/prompt.ts");
  const { Auth, hashPassword, verifyPassword } = await import("../modules/shared/auth.ts");
  const { provisionGuestWebAccount, provisionHostWebAccount } = await import("../modules/shared/web-accounts.ts");

  const personaId = "mc-persona";
  const avatarId = "mc-avatar";
  const pdir = personaDir(personaId);
  mkdirSync(dirname(pdir), { recursive: true });
  cpSync(join(process.cwd(), "seed", "personas", "virgo"), pdir, { recursive: true });
  const memoryDir = personaMemoryDir(avatarId);
  mkdirSync(memoryDir, { recursive: true });

  const now = new Date();
  const legacy = {
    ...defaultAffect(0.1, now),
    mood: 0.3,
    intimacy: 0.7,
    withdrawal: 0.1,
    cares: [{ topic: "猫", weight: 0.8 }],
    updatedAt: now.toISOString(),
  };
  writeFileSync(join(memoryDir, "affect.json"), JSON.stringify(legacy, null, 2));
  writeFileSync(join(memoryDir, "mind.json"), JSON.stringify({
    lastTick: now.toISOString(),
    thoughts: [{
      id: "legacy-thought",
      text: "旧余念",
      source: "旧窗口",
      createdAt: now.toISOString(),
      dueAt: new Date(now.getTime() + 60_000).toISOString(),
    }],
  }, null, 2));

  const log = ChatLog.open(chatlogPath());
  const hostUser = log.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
  const guestUser = log.upsertParticipant({ handle: "guest-one", displayName: "小林", kind: "human" });
  const bot = log.upsertParticipant({ handle: personaId, displayName: personaId, kind: "bot" });
  log.createConversation({ id: "mc-host", title: "host", members: [hostUser.id, bot.id] });
  log.createConversation({ id: "mc-guest", title: "guest", members: [guestUser.id, bot.id] });
  log.appendMessage({ conversationId: "mc-host", senderId: hostUser.id, content: "只有主人能看到", createdAt: now.getTime() });
  log.appendMessage({ conversationId: "mc-guest", senderId: guestUser.id, content: "只有访客能看到", createdAt: now.getTime() + 1 });

  const host = ensureHostContact({ participantId: hostUser.id, displayName: "你" });
  assert.equal(host.role, "host");
  assert.equal(ensureHostContact({ participantId: hostUser.id, displayName: "你" }).id, host.id, "host 唯一");
  assert.equal(getHostContact()?.id, host.id);
  const guest = ensureGuestContact({ participantId: guestUser.id, displayName: "小林" });
  assert.equal(guest.role, "guest");
  assert.notEqual(guest.id, host.id);
  assert.equal(ensureGuestContact({ participantId: guestUser.id, displayName: "小林" }).id, guest.id, "同账号不重复建 guest");
  assert.equal(contactForParticipant(guestUser.id)?.id, guest.id);
  assert.equal(getContact(host.id)?.role, "host");

  const llm = { baseUrl: "https://invalid.test", apiKey: "synthetic", model: "synthetic" };
  const makeSession = (contact: typeof host, user: { id: string }, conversationId: string) =>
    new Session(personaId, llm, {
      chatlog: log,
      conversationId,
      selfParticipantId: bot.id,
      userParticipantId: user.id,
      participantNames: new Map([
        [user.id, contact.role === "host" ? "你" : contact.displayName],
        [bot.id, "她"],
      ]),
      avatarId,
      contactId: contact.id,
      includeLegacyMemory: contact.role === "host",
    }, memoryDir);

  const hostSession = makeSession(host, hostUser, "mc-host");
  await hostSession.ready();
  const guestSession = makeSession(guest, guestUser, "mc-guest");
  await guestSession.ready();

  const windowOf = (session: InstanceType<typeof Session>) =>
    (session as unknown as { messages: Array<{ content: string }> }).messages.map((message) => message.content);
  assert.deepEqual(windowOf(hostSession), ["只有主人能看到"], "host 窗口只含自己的会话");
  assert.deepEqual(windowOf(guestSession), ["只有访客能看到"], "guest 窗口只含自己的会话");
  assert.equal((hostSession as unknown as { includeLegacyMemory: boolean }).includeLegacyMemory, true);
  assert.equal((guestSession as unknown as { includeLegacyMemory: boolean }).includeLegacyMemory, false, "guest 不兼容无 scope 旧记录");
  assert.equal(avatarContact(avatarId, host.id)?.conversationId, "mc-host");
  assert.equal(avatarContact(avatarId, guest.id)?.conversationId, "mc-guest");

  assert.ok(hostSession.affect.intimacy > 0.69, "旧 affect 的关系字段迁给 host");
  assert.equal(guestSession.affect.intimacy, 0, "guest 不继承 host 的关系");
  assert.ok(!("intimacy" in (JSON.parse(readFileSync(join(memoryDir, "affect.json"), "utf8")) as Record<string, unknown>)), "affect.json 只保留全局字段");
  assert.equal(hostSession.affect.mood.toFixed(2), guestSession.affect.mood.toFixed(2), "全局 mood 只有一份");
  assert.equal((hostSession as unknown as { mind: { thoughts: unknown[] } }).mind.thoughts.length, 1, "旧余念归 host 会话");
  assert.equal((guestSession as unknown as { mind: { thoughts: unknown[] } }).mind.thoughts.length, 0, "guest 不继承 host 余念");

  // host 被冷落：关系层变化；guest 关系不受影响，但全局 mood 会变。
  (hostSession as unknown as { proactiveSent: boolean }).proactiveSent = true;
  assert.equal(hostSession.markIgnoredOutreach(), true);
  const hostRelation = loadRelationState(avatarId, host.id);
  const guestRelation = loadRelationState(avatarId, guest.id);
  assert.ok((hostRelation?.withdrawal ?? 0) > 0.2, "host 关系记录了被无视");
  assert.equal(guestRelation?.withdrawal ?? 0, 0, "guest 关系不被 host 的退缩污染");
  guestSession.shouldReachOut();
  assert.equal(guestSession.affect.withdrawal, 0, "guest 会话看到的是自己的关系");
  assert.ok(Math.abs(guestSession.affect.mood - hostSession.affect.mood) < 0.02, "全局情绪可跨会话读到");

  const guestFact = coerceFactExtraction({ facts: [{ text: "喜欢茶", confidence: 0.8, importance: 0.3 }] }, undefined, "小林");
  assert.equal(guestFact.facts[0]?.text, "小林喜欢茶", "guest 事实主语是联系人名字");
  const hostFact = coerceFactExtraction({ facts: [{ text: "喜欢茶", confidence: 0.8, importance: 0.3 }] }, undefined, "他");
  assert.equal(hostFact.facts[0]?.text, "他喜欢茶", "host 事实主语保持「他」");
  const pronounFact = coerceFactExtraction({ facts: [{ text: "他喜欢茶", confidence: 0.8, importance: 0.3 }] }, undefined, "小林");
  assert.equal(pronounFact.facts[0]?.text, "小林喜欢茶", "guest 模型写「他」时兜底改姓名");
  assert.ok(buildStateBlock(hostSession.persona.config, guestSession.affect, new Date(), "小林").includes("小林"), "guest 的状态块使用联系人称呼");

  // 网页账号：host 唯一、guest 各自绑定 contact、密码只存 scrypt 摘要、可禁用。
  const hostWeb = provisionHostWebAccount({ username: "hosttest", password: "host-secret-123" });
  assert.equal(hostWeb.role, "host");
  assert.equal(provisionHostWebAccount({ username: "hosttest2", password: "x123456" }).id, hostWeb.id, "host 网页账号引导是幂等的");
  assert.throws(
    () => createWebAccount({ username: "hosttest2", passwordHash: "x", contactId: host.id, role: "host" }),
    "数据库约束保证 host 只能有一个网页账号",
  );
  const guestWeb = provisionGuestWebAccount(log, { username: "alice", password: "alice-secret-123", displayName: "Alice" });
  assert.equal(guestWeb.role, "guest");
  assert.equal(getContact(guestWeb.contactId)?.role, "guest");
  assert.equal(getWebAccountByUsername("alice")?.id, guestWeb.id);
  assert.ok(!guestWeb.passwordHash.includes("alice-secret-123"), "密码不以明文存储");
  assert.equal(verifyPassword("alice-secret-123", guestWeb.passwordHash), true);
  assert.equal(verifyPassword("wrong-password", guestWeb.passwordHash), false);
  assert.equal(verifyPassword("alice-secret-123", hashPassword("alice-secret-123")), true);
  assert.equal(countWebAccounts(), 2, "host + 一个 guest 网页账号");

  const auth = new Auth({
    accounts: {
      findByUsername: getWebAccountByUsername,
      findById: getWebAccountById,
      count: countWebAccounts,
    },
  });
  const login = auth.login("127.0.0.1", "alice", "alice-secret-123");
  assert.ok(login?.accountId === guestWeb.id && login?.contactId === guestWeb.contactId && login?.role === "guest");
  assert.equal(auth.verify(login?.token), true);
  assert.equal(auth.resolve(login?.token)?.contactId, guestWeb.contactId);
  auth.logout(login?.token);
  assert.equal(auth.verify(login?.token), false);

  setWebAccountPassword(guestWeb.id, hashPassword("alice-secret-456"));
  assert.equal(auth.login("127.0.0.1", "alice", "alice-secret-456")?.contactId, guestWeb.contactId, "改密后可登录");
  assert.equal(auth.login("127.0.0.1", "alice", "alice-secret-123"), null, "旧密码不能再登录");

  setWebAccountDisabled(guestWeb.id, true);
  assert.equal(auth.login("127.0.0.1", "alice", "alice-secret-123"), null, "被禁用的账号不能登录");

  // ── 旧会话成员懒补（多联系人改造前的 "main" 没有 members 行 → 403/列表消失）
  {
    const { ensureDirectMembership } = await import("../modules/chat/conversations.ts");
    const legacyUser = log.upsertParticipant({ handle: "legacy-chen", displayName: "你", kind: "human" });
    const legacyBot = log.upsertParticipant({ handle: "legacy-virgo", displayName: "她", kind: "bot" });
    log.createConversation({ id: "legacy-main", title: "默认会话", members: [] });
    assert.equal(log.listMembers("legacy-main").length, 0, "改造前的旧会话没有成员行");
    ensureDirectMembership(log, "legacy-main", [legacyUser.id, legacyBot.id]);
    const repaired = log.listMembers("legacy-main");
    assert.ok(repaired.length === 2 && repaired.some((m) => m.id === legacyUser.id) && repaired.some((m) => m.id === legacyBot.id), "懒补后成员齐全");
    ensureDirectMembership(log, "legacy-main", [legacyUser.id, legacyBot.id]);
    assert.equal(log.listMembers("legacy-main").length, 2, "重复补幂等");
  }

  // ── 人格专属于像（plan-avatar-chat.md §1.5-4）：跨像挂载必须拒绝
  {
    const { addPersonaToAvatar, createAvatarRow } = await import("../modules/shared/registry.ts");
    const avA = "mc-av-a-ownership";
    const avB = "mc-av-b-ownership";
    createAvatarRow(avA, "像甲", [avA], avA);
    createAvatarRow(avB, "像乙", [avB], avB);
    // 本像内重复挂载幂等，不该报专属错误
    addPersonaToAvatar(avA, avA);
    let rejected = false;
    try {
      addPersonaToAvatar(avB, avA); // 非法：像甲的人格挂到像乙
    } catch (error) {
      rejected = (error as Error).message.includes("专属");
    }
    assert.ok(rejected, "跨像挂载人格必须被拒绝（人格专属于像）");
    // 数据库唯一索引兜底：直接插重复行应当失败
    try {
      addPersonaToAvatar(avA, avB); // 非法：像乙的人格挂到像甲
      assert.fail("反向跨像挂载也应当被拒绝");
    } catch (error) {
      assert.ok((error as Error).message.includes("专属"), `拒绝信息应说明专属：${(error as Error).message}`);
    }
  }

  log.close();
  console.log("PASS: multi-contact host/guest isolation");
} finally {
  try { resetContacts?.(); } catch (error) { logWarn("test-multi-contact", error); /* ignore */ }
  for (const [key, value] of oldEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const resolved = realpathSync(fixtureRoot);
  assert.equal(resolved, fixtureRoot);
  rmSync(resolved, { recursive: true, force: true });
}
