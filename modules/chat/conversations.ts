/**
 * 会话列表与群成员：把聊天库里的会话整理成界面能直接用的形状。
 *
 * 这一层只负责「怎么显示」：成员如何映射、最后一条消息是什么、群标题怎么来。
 * 「谁能看谁」由 server 的请求身份决定，不在这里做。
 */
import type { ChatLog, Conversation, Participant } from "../shared/chatlog/index.ts";

export interface ConversationMemberView {
  participantId: string;
  kind: "human" | "avatar";
  name: string;
  avatarId?: string;
  contactId?: string;
  isSelf: boolean;
}

export interface ConversationView {
  id: string;
  kind: "direct" | "group";
  title: string;
  members: ConversationMemberView[];
  last: { text: string; at: number; senderName: string } | null;
}

export interface MemberDescriptor {
  kind: "human" | "avatar";
  name: string;
  avatarId?: string;
  contactId?: string;
}

export type MemberResolver = (participant: Participant) => MemberDescriptor | null;

/** 当前登录者是不是这个会话的成员（权限判断的基础）。 */
export function isConversationMember(
  chatlog: ChatLog,
  conversationId: string,
  participantId: string,
): boolean {
  return chatlog.listMembers(conversationId).some((member) => member.id === participantId);
}

/**
 * 直聊会话懒补成员（幂等）：多联系人改造前创建的旧会话（如 "main"）没有
 * conversation_members 行 —— 不补的话，历史接口 403「你不在这个会话里」，
 * 列表里也看不到旧对话。只在会话已存在时补，不创建新会话。
 */
export function ensureDirectMembership(
  chatlog: ChatLog,
  conversationId: string,
  memberIds: readonly string[],
): void {
  if (!chatlog.listConversations().some((c) => c.id === conversationId)) return;
  for (const participantId of memberIds) {
    chatlog.addMember(conversationId, participantId);
  }
}

/** 会话列表里的一行预览：图片用占位，文字压成一行并截断。 */
export function previewText(message: { type: string; content: string }): string {
  if (message.type === "image") return "[图片]";
  const text = message.content.replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/**
 * 组装一个会话视图。
 *
 * title 传了就用（直聊用像的名字，历史遗留标题不该盖过它）；
 * 没传才退回会话自己的标题，再退回按成员自动起名（和微信一样：群名来自成员）。
 */
export function buildConversationView(
  chatlog: ChatLog,
  input: {
    conversation: Conversation;
    selfParticipantId: string;
    resolveMember: MemberResolver;
    resolveName: (participant: Participant) => string;
    title?: string | null;
  },
): ConversationView {
  const { conversation, selfParticipantId, resolveMember, resolveName } = input;
  const rawMembers = chatlog.listMembers(conversation.id);
  const members: ConversationMemberView[] = [];
  for (const participant of rawMembers) {
    const resolved = resolveMember(participant);
    if (!resolved) continue;
    members.push({
      participantId: participant.id,
      kind: resolved.kind,
      name: resolved.name,
      ...(resolved.avatarId ? { avatarId: resolved.avatarId } : {}),
      ...(resolved.contactId ? { contactId: resolved.contactId } : {}),
      isSelf: participant.id === selfParticipantId,
    });
  }

  const title = (input.title ?? conversation.title ?? "").trim() || defaultTitle(conversation, members);
  const lastMessage = chatlog.listMessages({ conversationId: conversation.id, limit: 1 })[0];
  let last: ConversationView["last"] = null;
  if (lastMessage) {
    const sender = rawMembers.find((member) => member.id === lastMessage.senderId);
    last = {
      text: previewText(lastMessage),
      at: lastMessage.createdAt,
      senderName: sender ? resolveName(sender) : lastMessage.senderId,
    };
  }
  return { id: conversation.id, kind: conversation.kind, title, members, last };
}

function defaultTitle(conversation: Conversation, members: ConversationMemberView[]): string {
  const others = members.filter((member) => !member.isSelf);
  if (conversation.kind === "direct") return others[0]?.name ?? conversation.id;
  const names = others.slice(0, 4).map((member) => member.name);
  const extra = others.length > 4 ? " 等" : "";
  return names.length > 0 ? `${names.join("、")}${extra}` : "群聊";
}

/** 最近有消息的排前面；没消息的保持原顺序（稳定排序）。 */
export function sortConversationViews(views: ConversationView[]): ConversationView[] {
  return views
    .map((view, index) => ({ view, index }))
    .sort((a, b) => {
      const diff = (b.view.last?.at ?? 0) - (a.view.last?.at ?? 0);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((entry) => entry.view);
}
