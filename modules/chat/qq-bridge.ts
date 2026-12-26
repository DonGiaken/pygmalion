/**
 * QQ 官方机器人（WebSocket）接入。
 *
 * 只做协议层：把 QQ 事件规整成 { 谁、在哪个群、说了什么 } 交给上层；
 * 上层负责联系人/会话/记忆。群聊的「全量消息」需要机器人在开放平台开通
 * 接收所有消息；未开通时只收 @机器人事件。
 *
 * 身份：使用事件里的 author.id（QQ 官方 OpenID，稳定），不是真实 QQ 号。
 */

import { logWarn } from "../shared/log.ts";
import { Bot, ReceiverMode, type GroupMessageEvent, type PrivateMessageEvent } from "qq-official-bot";

export type QqGroupReplyMode = "at" | "all";

export interface QqIncoming {
  kind: "private" | "group";
  /** QQ 官方 OpenID；同一 bot 下稳定，用来映射联系人。 */
  externalUserId: string;
  displayName: string;
  groupId?: string;
  groupName?: string;
  text: string;
  /** 平台消息 id；上层用它做聊天库幂等 + 去重。 */
  messageId: string;
  /** 原始事件 id（用于去重）；可能为空。 */
  eventId: string;
  attachments: Array<{ type: string; url?: string; name?: string }>;
}

export type QqMessageHandler = (incoming: QqIncoming) => Promise<string[]>;

export interface QqBridgeOptions {
  appId: string;
  appSecret: string;
  groupReplyMode: QqGroupReplyMode;
  handle: QqMessageHandler;
  log?: (message: string) => void;
}

export interface QqBridgeRuntime {
  stop(): Promise<void>;
}

interface SegmentLike {
  type?: string;
  data?: Record<string, unknown>;
}

function eventContent(event: GroupMessageEvent | PrivateMessageEvent): string {
  const raw = event as unknown as { content?: unknown; raw_message?: unknown };
  if (typeof raw.content === "string") return raw.content.trim();
  if (typeof raw.raw_message === "string") return raw.raw_message.trim();
  return "";
}

function eventAttachments(event: GroupMessageEvent | PrivateMessageEvent): QqIncoming["attachments"] {
  const segments = (event as unknown as { message?: unknown }).message;
  if (!Array.isArray(segments)) return [];
  const out: QqIncoming["attachments"] = [];
  for (const segment of segments as SegmentLike[]) {
    if (!segment || typeof segment !== "object") continue;
    const type = String(segment.type ?? "");
    if (!["image", "file", "audio", "video"].includes(type)) continue;
    const data = segment.data ?? {};
    out.push({
      type,
      url: typeof data["url"] === "string" ? data["url"] : undefined,
      name: typeof data["name"] === "string" ? data["name"] : undefined,
    });
  }
  return out;
}

function messageIdOf(event: GroupMessageEvent | PrivateMessageEvent): string {
  const raw = event as unknown as { message_id?: unknown; id?: unknown; msg_idx?: unknown };
  if (typeof raw.message_id === "string" && raw.message_id) return raw.message_id;
  if (typeof raw.id === "string" && raw.id) return raw.id;
  if (typeof raw.msg_idx === "string" && raw.msg_idx) return raw.msg_idx;
  return `${Date.now()}-${Math.random()}`;
}

export function startQqBridge(options: QqBridgeOptions): QqBridgeRuntime {
  const log = options.log ?? ((message: string) => console.log(`[qq] ${message}`));
  const bot = new Bot({
    appid: options.appId,
    secret: options.appSecret,
    intents: ["GROUP_AND_C2C_EVENT"],
    mode: ReceiverMode.WEBSOCKET,
    handleProcessErrors: false,
    removeAt: true,
    logLevel: "warn",
    maxRetry: 10,
    autoReconnect: true,
  });

  const seen = new Map<string, number>();
  const DEDUP_MS = 10 * 60_000;

  function seenBefore(key: string): boolean {
    const now = Date.now();
    const previous = seen.get(key);
    if (previous !== undefined && now - previous < DEDUP_MS) return true;
    seen.set(key, now);
    if (seen.size > 1000) {
      for (const [k, at] of seen) if (now - at > DEDUP_MS) seen.delete(k);
    }
    return false;
  }

  async function dispatch(
    event: GroupMessageEvent | PrivateMessageEvent,
    kind: "private" | "group",
    isAt: boolean,
  ): Promise<void> {
    // 群全量模式只在显式开启 all 时处理；默认收到 @ 才回应。
    if (kind === "group" && !isAt && options.groupReplyMode !== "all") return;

    const messageId = messageIdOf(event);
    const eventId = (event as unknown as { id?: unknown }).id;
    // 同一消息在「全量」与「@」事件里可能各推一次；用平台消息 id 去重。
    const dedupeKey = `${kind}:${messageId}`;
    if (seenBefore(dedupeKey)) return;

    const attachments = eventAttachments(event);
    const text = eventContent(event);
    if (!text && attachments.length === 0) return;

    const group = kind === "group" ? event as GroupMessageEvent : null;
    const incoming: QqIncoming = {
      kind,
      externalUserId: event.sender.user_id || event.sender.user_openid || event.user_id,
      displayName:
        event.sender.member_nickname?.trim() ||
        event.sender.user_name?.trim() ||
        "QQ访客",
      ...(group ? { groupId: group.group_id, groupName: group.group_name } : {}),
      text: text || "（图片/文件）",
      messageId,
      eventId: typeof eventId === "string" ? eventId : messageId,
      attachments,
    };

    try {
      const replies = await options.handle(incoming);
      for (const reply of replies) {
        if (!reply) continue;
        await (event as GroupMessageEvent | PrivateMessageEvent).reply(reply);
      }
    } catch (error) {
      log(`处理消息失败：${(error as Error).message}`);
    }
  }

  bot.on("message.private.friend", (event) => {
    void dispatch(event, "private", false);
  });
  bot.on("message.group.at", (event) => {
    void dispatch(event, "group", true);
  });
  bot.on("message.group", (event) => {
    void dispatch(event, "group", false);
  });

  void bot.start().then(
    () => log("已连接 QQ 官方机器人 WebSocket"),
    (error: unknown) => log(`连接失败：${(error as Error).message}`),
  );

  return {
    async stop(): Promise<void> {
      try {
        await bot.stop();
      } catch (error) {
        logWarn("qq-bridge/stop", error);
        /* 关闭时连接可能已经断了 */
      }
    },
  };
}
