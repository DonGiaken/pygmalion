/**
 * 会话列表 / 群成员视图的单元测试。
 *
 * 只测 src/conversations.ts 的纯逻辑：成员映射、默认群名、最后一条预览、
 * 成员判断与排序。权限（谁能看哪个会话）在 server 里按请求身份决定，不在这里。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatLog, type Participant } from "../modules/shared/chatlog/index.ts";
import {
  buildConversationView,
  isConversationMember,
  previewText,
  sortConversationViews,
  type MemberDescriptor,
} from "../modules/chat/conversations.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

const dir = mkdtempSync(join(tmpdir(), "pygmalion-conversations-"));
const path = join(dir, "chat.sqlite3");

const log = ChatLog.open(path);
const host = log.upsertParticipant({ handle: "h1", displayName: "阿岚", kind: "human" });
const guest = log.upsertParticipant({ handle: "h2", displayName: "周野", kind: "human" });
const botA = log.upsertParticipant({ handle: "b1", displayName: "Virgo", kind: "bot" });
const botB = log.upsertParticipant({ handle: "b2", displayName: "林夏", kind: "bot" });
const system = log.upsertParticipant({ handle: "sys", displayName: "系统", kind: "system" });

const descriptors: Record<string, MemberDescriptor | null> = {
  h1: { kind: "human", name: "阿岚", contactId: "c-host" },
  h2: { kind: "human", name: "周野", contactId: "c-guest" },
  b1: { kind: "avatar", name: "Virgo", avatarId: "virgo" },
  b2: { kind: "avatar", name: "林夏", avatarId: "linxia" },
  sys: null,
};
const resolveMember = (participant: Participant): MemberDescriptor | null =>
  descriptors[participant.handle] ?? null;
const resolveName = (participant: Participant): string =>
  resolveMember(participant)?.name ?? participant.displayName ?? participant.handle;

console.log("\n── 直聊视图 ──");
{
  const conv = log.createConversation({ id: "d1", title: "和她的对话", kind: "direct", members: [host.id, botA.id] });
  log.appendMessage({ conversationId: "d1", senderId: botA.id, content: "你好呀" });
  const view = buildConversationView(log, {
    conversation: conv, selfParticipantId: host.id, resolveMember, resolveName, title: "Virgo",
  });
  eq("直聊标题用传入的像名（不被历史标题盖住）", view.title, "Virgo");
  eq("直聊包含两个成员", view.members.length, 2);
  eq("自己标记正确", view.members.find((m) => m.participantId === host.id)?.isSelf, true);
  eq("对方是像（带 avatarId）", view.members.find((m) => m.participantId === botA.id), {
    participantId: botA.id, kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false,
  });
  eq("最后一条预览带发言人", view.last, { text: "你好呀", at: view.last?.at, senderName: "Virgo" });
  eq("自己是成员", isConversationMember(log, "d1", host.id), true);
  eq("不在会话里的人不是成员", isConversationMember(log, "d1", guest.id), false);
}

console.log("\n── 群视图：默认群名来自成员，系统成员不显示 ──");
{
  const conv = log.createConversation({
    id: "g1", kind: "group", members: [host.id, botA.id, botB.id, guest.id, system.id],
  });
  log.appendMessage({ conversationId: "g1", senderId: guest.id, content: "x".repeat(80) });
  const view = buildConversationView(log, {
    conversation: conv, selfParticipantId: host.id, resolveMember, resolveName,
  });
  eq("系统成员被过滤（5 个成员只显示 4 个）", view.members.length, 4);
  eq("系统成员不在视图里", view.members.some((m) => m.participantId === system.id), false);
  eq("默认群名 = 除自己外的成员名", view.title, "Virgo、林夏、周野");
  eq("最后一条是周野说的", view.last?.senderName, "周野");
  eq("长消息被截断", view.last?.text, "x".repeat(60) + "…");
  log.appendMessage({ conversationId: "g1", senderId: host.id, content: "uploads/a.png", type: "image" });
  const afterImage = buildConversationView(log, {
    conversation: conv, selfParticipantId: host.id, resolveMember, resolveName,
  });
  eq("图片预览用占位", afterImage.last?.text, "[图片]");
  eq("群名没变", afterImage.title, "Virgo、林夏、周野");
}

console.log("\n── previewText / 排序 ──");
{
  eq("preview 把换行压平", previewText({ type: "text", content: "第一行\n第二行" }), "第一行 第二行");
  eq("preview 短消息不截断", previewText({ type: "text", content: "短" }), "短");

  const early = { ...buildConversationView(log, {
    conversation: log.listConversations().find((c) => c.id === "d1")!,
    selfParticipantId: host.id, resolveMember, resolveName, title: "Virgo",
  }) };
  const late = { ...buildConversationView(log, {
    conversation: log.listConversations().find((c) => c.id === "g1")!,
    selfParticipantId: host.id, resolveMember, resolveName,
  }) };
  const sorted = sortConversationViews([early, late]);
  eq("最近有消息的排前面", sorted[0]?.id, "g1");
}

rmSync(dir, { recursive: true, force: true });

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
