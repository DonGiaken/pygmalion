/**
 * 聊天模块 —— 聊天软件功能（会话、消息、历史、轮询、成员、真人互发）。
 *
 * ★ 模块边界（docs/agent-architecture.md「聊天模块 × 像行为模块的边界」）：
 *   本模块**只碰 chatlog SQLite** 与注册表/联系人（SQLite），
 *   **禁止 import** session / memory / prompt / expression / affect /
 *   working-memory / persona 行为逻辑——聊天记录就是聊天记录，
 *   任何"像"的行为（记忆召回、回应生成）都不该出现在这里。
 *   （静态边界由 scripts/test-module-boundary.ts 把关，改坏会红。）
 */
import { ChatLog, type Conversation, type Message, type Participant } from "../shared/chatlog/index.ts";
import { chatlogPath } from "../shared/paths.ts";
import {
  accountForContact,
  avatarContact,
  contactForParticipant,
  ensureAvatarContact,
  getContact,
  getHostContact,
  getWebAccountByContact,
  listContacts,
  type Contact,
} from "../shared/contacts.ts";
import {
  buildConversationView,
  ensureDirectMembership,
  isConversationMember,
  sortConversationViews,
  type ConversationView,
  type MemberDescriptor,
} from "./conversations.ts";
import { getAvatar, listAvatars, resolveDefaultPersonaId } from "../shared/registry.ts";

export const CHATLOG_CONV = "main";
export const CHATLOG_MIRROR_CONV = "mirror";

/** 默认像（旧单人格时代的 virgo）的聊天会话沿用 "main" 保持历史兼容。 */
export const DEFAULT_AVATAR_ID = resolveDefaultPersonaId() ?? "virgo";

export const chatlog = ChatLog.open(chatlogPath());

const hostContact = getHostContact();
export const HOST_CONTACT_ID = hostContact?.id ?? "host";

/** 聊天库里唯一的人类参与者（host）。 */
export const chUser = chatlog.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
export const chVirgo = chatlog.upsertParticipant({ handle: DEFAULT_AVATAR_ID, displayName: DEFAULT_AVATAR_ID, kind: "bot" });

// 每个像一个 bot 参与者（跨人格稳定）：默认像沿用老的 chVirgo
const botIds = new Map<string, string>([[DEFAULT_AVATAR_ID, chVirgo.id]]);

export function botIdFor(avatarId: string): string {
  const known = botIds.get(avatarId);
  if (known) return known;
  const bot = chatlog.upsertParticipant({ handle: avatarId, displayName: avatarId, kind: "bot" });
  botIds.set(avatarId, bot.id);
  return bot.id;
}

/** host 的默认会话 id：默认像沿用 "main"（历史记录兼容），其它像各自独立 */
function hostConversationIdFor(avatarId: string): string {
  return avatarId === DEFAULT_AVATAR_ID ? CHATLOG_CONV : `main:${avatarId}`;
}

/** 每个「像 × 联系人」一个 direct 会话；host 的 id 保持历史兼容。 */
export function conversationIdFor(avatarId: string, contactId: string): string {
  const conversationId = avatarContact(avatarId, contactId)?.conversationId
    ?? (getContact(contactId)?.role === "host" ? hostConversationIdFor(avatarId) : `dm:${avatarId}:${contactId}`);
  const contact = getContact(contactId);
  if (!contact) throw new Error(`没有这个联系人：${contactId}`);
  const account = accountForContact(contactId);
  const humanParticipantId = account?.participantId ?? (contact.role === "host" ? chUser.id : null);
  if (!humanParticipantId) throw new Error(`联系人没有可用的聊天账号：${contactId}`);
  if (!chatlog.listConversations().some((c) => c.id === conversationId)) {
    chatlog.createConversation({
      id: conversationId,
      title: "和她的对话",
      members: [humanParticipantId, botIdFor(avatarId)],
    });
  } else {
    // ★ 旧会话没有 members 行（多联系人改造前创建的 "main" 等）：懒补成员。
    //   否则 /api/history 报 403「你不在这个会话里」，列表里也看不到旧对话。
    //   addMember 是 INSERT OR IGNORE，幂等，每次访问补一次无副作用。
    ensureDirectMembership(chatlog, conversationId, [humanParticipantId, botIdFor(avatarId)]);
  }
  ensureAvatarContact(avatarId, contactId, conversationId);
  return conversationId;
}

/** 反向找：聊天库里的 bot 参与者对应哪个像。 */
export function avatarIdForBotParticipant(participantId: string): string | null {
  for (const [avatarId, pid] of botIds) {
    if (pid === participantId) return avatarId;
  }
  for (const avatar of listAvatars()) {
    if (botIdFor(avatar.id) === participantId) return avatar.id;
  }
  return null;
}

/** 把聊天库参与者映射成界面认识的成员（像 / 人）。 */
function describeConversationMember(participant: Participant): MemberDescriptor | null {
  if (participant.kind === "bot") {
    const avatarId = avatarIdForBotParticipant(participant.id);
    if (!avatarId) return null;
    const avatar = getAvatar(avatarId);
    return {
      kind: "avatar",
      name: avatar?.name ?? participant.displayName ?? avatarId,
      avatarId,
    };
  }
  if (participant.kind === "human") {
    const contact = contactForParticipant(participant.id);
    if (contact?.role === "host") {
      const account = getWebAccountByContact(contact.id);
      return { kind: "human", name: account?.username ?? contact.displayName, contactId: contact.id };
    }
    return {
      kind: "human",
      name: contact?.displayName ?? participant.displayName ?? participant.handle,
      ...(contact ? { contactId: contact.id } : {}),
    };
  }
  return null;
}

function conversationSenderName(participant: Participant): string {
  return describeConversationMember(participant)?.name ?? participant.displayName ?? participant.handle;
}

/** 群聊窗口里每个发言人的名字（给 Session 带发言人标签用）。 */
export function conversationParticipantNames(
  conversationId: string,
  speaker?: { participantId: string; label: string },
): Map<string, string> {
  const names = new Map<string, string>();
  for (const participant of chatlog.listMembers(conversationId)) {
    const contact = participant.kind === "human" ? contactForParticipant(participant.id) : null;
    // 这个映射只给像的群聊窗口用：主在像这里一直叫「你」，不随从主视角切成登录名。
    names.set(
      participant.id,
      contact?.role === "host"
        ? (contact.displayName.trim() || "你")
        : conversationSenderName(participant),
    );
  }
  if (speaker) names.set(speaker.participantId, speaker.label);
  return names;
}

/** 组装某个会话的界面视图（标题可由调用方指定，直聊用像名）。 */
export function conversationViewFor(
  conversation: Conversation,
  selfParticipantId: string,
  title?: string | null,
): ConversationView {
  return buildConversationView(chatlog, {
    conversation,
    selfParticipantId,
    resolveMember: describeConversationMember,
    resolveName: conversationSenderName,
    ...(title === undefined ? {} : { title }),
  });
}

export function participantMap(): Map<string, Participant> {
  return new Map(chatlog.listParticipants().map((participant) => [participant.id, participant]));
}

export function messageView(
  message: Message,
  selfParticipantId: string | null,
  participants: Map<string, Participant>,
): Record<string, unknown> {
  const sender = participants.get(message.senderId);
  return {
    id: message.id,
    at: message.createdAt,
    seq: message.seq,
    // 兼容旧前端：self = 这条是不是机器人说的
    self: sender?.kind === "bot",
    fromMe: selfParticipantId !== null && message.senderId === selfParticipantId,
    senderId: message.senderId,
    senderName: sender ? conversationSenderName(sender) : message.senderId,
    senderKind: sender?.kind ?? "human",
    text: message.content,
    type: message.type,
  };
}

/** 会话里是哪一位「像」（直聊 = 对面的像；群聊 = null / 群本身）。 */
export function avatarIdForConversation(conversationId: string): string | null {
  const conversation = chatlog.listConversations().find((item) => item.id === conversationId);
  if (!conversation) return null;
  if (conversation.kind !== "direct") return null;
  for (const member of chatlog.listMembers(conversationId)) {
    if (member.kind !== "bot") continue;
    const avatarId = avatarIdForBotParticipant(member.id);
    if (avatarId) return avatarId;
  }
  return null;
}

export type ReadTarget =
  | { ok: true; conversationId: string; selfParticipant: string | null; mirror: boolean; explicit: boolean; avatarId: string | null }
  | { ok: false; status: number; error: string };

/**
 * 解析「读哪个会话」：conv 参数 + 成员资格校验。
 *
 * ★ 聊天软件与「像」业务独立：**带 conv 时完全按会话本身解析**
 *   （会话是哪位像的由会话成员决定），不读全局「当前像」；
 *   只有旧式、不带 conv 的请求才回退到"当前像的直聊"（历史兼容）。
 */
export function resolveReadConversation(
  url: URL,
  identity: { contactId: string; role: string },
  currentAvatarId: string,
): ReadTarget {
  const convParam = (url.searchParams.get("conv") ?? "").trim();
  const selfParticipant = accountForContact(identity.contactId)?.participantId ?? null;
  if (convParam === "mirror") {
    if (identity.role !== "host") return { ok: false, status: 403, error: "镜子房间只对 host 开放" };
    return { ok: true, conversationId: CHATLOG_MIRROR_CONV, selfParticipant, mirror: true, explicit: true, avatarId: null };
  }
  if (convParam) {
    const conversation = chatlog.listConversations().find((item) => item.id === convParam);
    if (!conversation) return { ok: false, status: 404, error: "没有这个会话" };
    if (!selfParticipant) return { ok: false, status: 500, error: "当前登录账号没有可用的聊天身份" };
    if (!isConversationMember(chatlog, convParam, selfParticipant)) {
      return { ok: false, status: 403, error: "你不在这个会话里" };
    }
    return {
      ok: true,
      conversationId: convParam,
      selfParticipant,
      mirror: false,
      explicit: true,
      avatarId: avatarIdForConversation(convParam),
    };
  }
  return {
    ok: true,
    conversationId: conversationIdFor(currentAvatarId, identity.contactId),
    selfParticipant,
    mirror: false,
    explicit: false,
    avatarId: currentAvatarId,
  };
}

/** 历史消息（纯 chatlog，带翻页游标）。 */
export function chatHistory(
  target: { conversationId: string; selfParticipant: string | null },
  limit: number,
  before?: number,
  beforeSeq?: number,
): Record<string, unknown>[] {
  const messages = chatlog.listMessages({
    conversationId: target.conversationId,
    limit: Number.isFinite(limit) ? limit : 50,
    ...(before !== undefined ? { before } : {}),
    ...(beforeSeq !== undefined && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
  });
  const participants = participantMap();
  return messages.map((m) => messageView(m, target.selfParticipant, participants));
}

/** 增量轮询（纯 chatlog）；typing 由宿主按 agent 忙碌状态自己算。 */
export function chatSince(
  target: { conversationId: string; selfParticipant: string | null },
  after: number,
  afterSeq: number,
): Record<string, unknown>[] {
  const all = chatlog.listMessages({ conversationId: target.conversationId, limit: 100 });
  const fresh = Number.isFinite(afterSeq) && afterSeq > 0
    ? all.filter((m) => m.seq > afterSeq)
    : all.filter((m) => m.createdAt > after);
  const participants = participantMap();
  return fresh.map((m) => messageView(m, target.selfParticipant, participants));
}

/** 会话列表（纯 chatlog + 注册表/联系人）。 */
export function listChatConversations(
  identity: { contactId: string; role: string },
): { conversations: ConversationView[]; candidates: Array<{ kind: "avatar" | "human"; id: string; name: string }> } {
  const selfParticipant = accountForContact(identity.contactId)?.participantId ?? null;
  // 直聊：每个像一条（按像的当前人格/记忆目录），会话不存在时顺手建好。
  const directRows = listAvatars().map((avatar) => ({
    avatar,
    conversationId: conversationIdFor(avatar.id, identity.contactId),
  }));
  const directIds = new Set(directRows.map((row) => row.conversationId));
  const allConversations = new Map(chatlog.listConversations().map((c) => [c.id, c]));
  const views: ConversationView[] = [];
  for (const row of directRows) {
    const conversation = allConversations.get(row.conversationId);
    if (conversation) views.push(conversationViewFor(conversation, selfParticipant ?? "", row.avatar.name));
  }
  // 真人 × 真人 的直聊（host 添加真人时建好）；标题按查看者取对方的称呼。
  for (const conversation of allConversations.values()) {
    if (conversation.kind !== "direct") continue;
    if (conversation.id === CHATLOG_MIRROR_CONV) continue;
    if (directIds.has(conversation.id)) continue;
    if (!selfParticipant || !isConversationMember(chatlog, conversation.id, selfParticipant)) continue;
    views.push(conversationViewFor(conversation, selfParticipant));
  }
  // 群聊：只要是成员就能看到（含 QQ 群；host 也能看到自己参与的群）。
  for (const conversation of allConversations.values()) {
    if (conversation.kind !== "group") continue;
    if (conversation.id === CHATLOG_MIRROR_CONV) continue;
    if (!selfParticipant || !isConversationMember(chatlog, conversation.id, selfParticipant)) continue;
    views.push(conversationViewFor(conversation, selfParticipant));
  }
  const candidates = [
    ...listAvatars().map((avatar) => ({ kind: "avatar" as const, id: avatar.id, name: avatar.name })),
    ...(identity.role === "host"
      ? listContacts()
          .filter((contact) => contact.id !== identity.contactId)
          .map((contact) => ({ kind: "human" as const, id: contact.id, name: contact.displayName }))
      : []),
  ];
  return { conversations: sortConversationViews(views), candidates };
}

export type { Contact };
