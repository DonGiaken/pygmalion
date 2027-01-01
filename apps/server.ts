/**
 * 本地网页界面。
 *
 * 用法：
 *   pnpm web        # 默认 http://127.0.0.1:8787
 *
 * 设计要点：
 *   - 零依赖：只用 node:http，没有构建步骤
 *   - 服务端推送用 SSE（浏览器原生支持，不需要 WebSocket 库）
 *   - 只监听 127.0.0.1 —— 数据本地，不对外暴露
 *   - 她的多条消息按真人节奏逐条推送（复用 src/session.ts 的延迟函数）
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";

import {
  avatarIdForBotParticipant as avatarIdForBotChatParticipant,
  avatarIdForConversation,
  botIdFor, chatHistory, chatSince, chatlog, CHATLOG_MIRROR_CONV, chUser, chVirgo,
  conversationIdFor, conversationParticipantNames, conversationViewFor, HOST_CONTACT_ID,
  listChatConversations, resolveReadConversation,
} from "../modules/chat/chat.ts";
import { avatarMemoryScope } from "../modules/agent/memory/repository.ts";
import { enterInteractiveTurn, leaveInteractiveTurn } from "../modules/agent/memory.ts";
import { energyAt, type Chronotype } from "../modules/agent/state.ts";
import { isConversationMember } from "../modules/chat/conversations.ts";
import { decode, encode, inProcessPort, newId, type ContractMessage, type ImageResult, type ReplyResult } from "../modules/contract/chat-agent.ts";
import type { Message } from "../modules/shared/chatlog/index.ts";
import {
  accountForContact,
  bindAccount,
  bindChannelAccount,
  channelAccountContact,
  countWebAccounts,
  ensureGuestContact,
  findGroupConversation,
  ensureHostContact,
  getContact,
  getWebAccountByContact,
  getWebAccountById,
  getWebAccountByUsername,
  listChannelAccounts,
  listContacts,
  listWebAccounts,
  saveGroupConversation,
  setWebAccountDisabled,
  setWebAccountPassword,
  type Contact,
  type WebAccount,
} from "../modules/shared/contacts.ts";
import { Auth, hashPassword, verifyPassword, type AuthSession } from "../modules/shared/auth.ts";
import { provisionGuestWebAccount, provisionHostWebAccount } from "../modules/shared/web-accounts.ts";
import { startQqBridge, type QqBridgeRuntime, type QqIncoming } from "../modules/chat/qq-bridge.ts";
import { mirrorLine, shouldMirror } from "../modules/agent/mirror.ts";
import { TYPING_GRACE_MS, TYPING_IDLE_MS } from "../modules/shared/timing.ts";
import { buildMiraProfile, generateAsMira, sampleNoPunct, sampleTargetChars } from "../modules/agent/mira.ts";
import type { StyledMessage } from "../modules/agent/style.ts";
import { networkInterfaces } from "node:os";

import { chatVision, messageText, readLlmConfig, traceEvent } from "../modules/shared/llm.ts";
import { describeImage, imageMime, readVisionConfig } from "../modules/agent/vision.ts";
import { encodeImageElements } from "../modules/agent/elements.ts";
import { buildRecallPrompt, generateImage, readGenConfig } from "../modules/agent/gen.ts";
import { cosine } from "../modules/agent/embed.ts";
import { browseOnce, shouldBrowse } from "../modules/agent/life.ts";
import { loadPersona } from "../modules/agent/prompt.ts";
import { PROJECT_ROOT, dataRoot, personaDir, personaMemoryDir, voiceSamplesRoot } from "../modules/shared/paths.ts";
import { logError, logWarn } from "../modules/shared/log.ts";
import {
  getPersonaRecord,
  getAvatarVoiceEnabled,
  getChatAvatar,
  setAvatarVoiceEnabled,
  setChatAvatar,
  listPersonas,
  resolveDefaultPersonaId,
  setActive as setActivePersona,
  syncAllFromDisk,
  syncPersonaFromDisk,
  addPersonaToAvatar,
  removePersonaFromAvatar,
  listAvatarIdsForPersona,
  deletePersonaRecord,
  createAvatarRow,
  deleteVoice,
  getAvatar,
  listAvatars,
  resolveDefaultAvatar,
  setAvatarCurrent,
  createVoice,
  getPersonaVoiceId,
  getVoice,
  listVoices,
  setPersonaVoiceId,
  updateVoiceDefinition,
  updateVoiceStyle,
  type VoiceRecord,
} from "../modules/shared/registry.ts";
import { importBundle } from "../modules/agent/persona-import.ts";
import {
  VoiceConfigError,
  VoiceProviderError,
  cleanForSpeech,
  cloneMiniMaxVoice,
  defaultVoiceModel,
  deleteMiniMaxVoice,
  designMiniMaxVoice,
  emotionOptionsForModel,
  isMiniMaxConfigured,
  makeProviderVoiceId,
  normalizeVoiceStyle,
  parseVoiceStyle,
  serializeVoiceStyle,
  synthesizeMiniMaxSpeech,
  uploadMiniMaxSample,
  buildVoiceDesignPrompt,
  DEFAULT_PREVIEW_TEXT,
  type VoiceStyle,
} from "../modules/agent/voice.ts";
import { generatePersona, mbtiToTraits, renderPersonaMarkdown, typeLabelOf } from "../modules/agent/persona/index.ts";
import type { PersonaConfig } from "../modules/agent/persona/types.ts";
import {
  Session,
  interMessageDelayMs,
  thinkDelayMs,
} from "../modules/agent/session.ts";

// 进程级兜底要用到问题记录；它的变量必须先于处理器初始化，否则 TDZ 会把
// 原本的错误遮成 "Cannot access 'lastProblem' before initialization"。
let lastProblem: { message: string; at: number } | null = null;

/** 每个请求的登录身份；所有会话/路由必须按它过滤。 */
interface RequestIdentity {
  accountId: string | null;
  username: string;
  role: "host" | "guest";
  contactId: string;
  displayName: string;
}

const requestScope = new AsyncLocalStorage<{ identity: RequestIdentity | null }>();

// ★ 进程级兜底：SurrealDB/LLM 等后台异步失败不能让整个进程崩溃退出。
//   否则容器会陷入“崩溃→重启→重新加载整库→再崩溃”的循环，低内存机器很容易被拖死。
//   只记录错误并继续运行；数据库写入失败会在具体请求/轮询结果中明确体现。
function handleProcessFailure(message: string, event: string): void {
  // 兜底处理自身绝不能再抛异常，否则仍会把进程带崩；但失败必须留痕。
  try { reportProblem(`${event}（进程继续运行）：${message}`); } catch (error) { logError("server/processFailure/report", error); }
  try { traceEvent(event, { message }); } catch (error) { logError("server/processFailure/trace", error); }
}
process.on("unhandledRejection", (reason) => {
  handleProcessFailure(reason instanceof Error ? reason.message : String(reason), "后台异步错误");
});
process.on("uncaughtException", (error) => {
  handleProcessFailure(error instanceof Error ? error.message : String(error), "未捕获异常");
});

// ★ 人格是数据：默认人格来自注册表（数据库），env 只是显式覆盖。
const RESOLVED_PERSONA = resolveDefaultPersonaId();
if (!RESOLVED_PERSONA) {
  console.error(
    "[pygmalion] 没有任何人格。先创建一个：\n" +
      "  pnpm new-persona <id>          随机生成\n" +
      "  pnpm mira build <语料> --yes   从聊天记录长出来\n",
  );
  process.exit(1);
}
const PERSONA_ID = RESOLVED_PERSONA;
const PORT = Number(process.env["PYGMALION_PORT"] ?? 8787);
const HOST = process.env["PYGMALION_HOST"] ?? "127.0.0.1";
const SIMULATE_DELAY = (process.env["PYGMALION_DELAY"] ?? "1") !== "0";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 图片
//
// ★ 用户能发图片：文件落盘到数据根的 uploads/，聊天库记 type=image、
//   内容是可访问路径；对话时原图直接作为 image_url content 块交给主模型。
//   图像记忆仍生成 caption/概念/向量（见 src/vision.ts），但那只用于长期记忆，
//   不再把 caption 当作她这轮看到的替代文字。

const UPLOADS_DIR = join(dataRoot(), "uploads");

/** 回想时重绘的图（她的记忆，不是原图）也存数据根，跟 data/ 一起备份 */
const GEN_DIR = join(dataRoot(), "gen");

/** 单张图片上限：12 MiB（base64 之后也在接口的 48 MiB 请求体限制内） */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

const IMAGE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** 校验并解析前端传来的图片 dataURL；非法返回 null */
function parseImage(
  raw: { dataUrl?: unknown; name?: unknown } | null | undefined,
): { dataUrl: string; mime: string; name: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const dataUrl = typeof raw.dataUrl === "string" ? raw.dataUrl : "";
  const match = /^data:(image\/[a-z0-9.+-]+);base64,/.exec(dataUrl);
  if (!match || !IMAGE_EXT[match[1]!]) return null;
  const b64 = dataUrl.slice(match[0].length);
  const bytes = Math.floor((b64.length * 3) / 4);
  if (bytes > MAX_IMAGE_BYTES) return null;
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim().slice(0, 64)
      : "image";
  return { dataUrl, mime: match[1]!, name };
}

// ---------------------------------------------------------------- 出站状态
//
// ★ 这里原来是一整套 SSE 推送（clients/push/EventSource）。
//   Cloudflare 隧道会把 text/event-stream 缓冲住，公网一个字节都不流，
//   所以前端改成轮询，SSE 成了纯死代码 —— 已整体删除。
//
//   代价是"发到一半"的状态不再由推送告知，改由 /api/since 的 typing 字段轮询获得。

/** 当前正在把回复发出去的联系人（含多条之间的间隔）；按联系人隔离。 */
const sendingContacts = new Set<string>();
/** 正在输出回复的会话 id（群聊 / 直聊都按会话报"正在输入"）。 */
const sendingConversations = new Set<string>();

// ---------------------------------------------------------------- 回合队列
//
// ★ 用户任何时候都能发消息：她正在想、正在打字、甚至主动搭话说到一半，
//   新的消息都不会被拒绝（原来直接 409 "她还在说上一条"，前端也锁发送按钮）。
//   所有回合（用户的、镜子模式的、主动搭话的）都排进一条串行队列，
//   她一条接一条回应 —— Session.respond 会改写上下文窗口，
//   并发跑会互相踩踏，所以必须串行。

/** 每个联系人还在队列里等着的回合数（含正在跑的那一轮）。 */
const queuedTurnsByContact = new Map<string, number>();
/** 每个会话还在队列里等着的回合数（前端按会话显示"正在输入"）。 */
const queuedTurnsByConversation = new Map<string, number>();
let turnChain: Promise<void> = Promise.resolve();
let shuttingDown = false;

function enqueueTurn(
  run: () => Promise<void>,
  contactId: string = HOST_CONTACT_ID,
  conversationId?: string,
): void {
  if (shuttingDown) return;
  queuedTurnsByContact.set(contactId, (queuedTurnsByContact.get(contactId) ?? 0) + 1);
  if (conversationId) {
    queuedTurnsByConversation.set(conversationId, (queuedTurnsByConversation.get(conversationId) ?? 0) + 1);
  }
  turnChain = turnChain
    .then(run)
    .catch((error) => {
      sendingContacts.delete(contactId);
      if (conversationId) sendingConversations.delete(conversationId);
      reportProblem((error as Error).message);
    })
    .finally(() => {
      const left = (queuedTurnsByContact.get(contactId) ?? 1) - 1;
      if (left <= 0) queuedTurnsByContact.delete(contactId);
      else queuedTurnsByContact.set(contactId, left);
      if (conversationId) {
        const leftConv = (queuedTurnsByConversation.get(conversationId) ?? 1) - 1;
        if (leftConv <= 0) queuedTurnsByConversation.delete(conversationId);
        else queuedTurnsByConversation.set(conversationId, leftConv);
      }
    });
}

/** 把一段会话处理排进同一条串行队列，并把结果交还给调用方（QQ 桥用）。 */
function enqueueTurnResult<T>(
  run: () => Promise<T>,
  contactId: string = HOST_CONTACT_ID,
  conversationId?: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (shuttingDown) {
      reject(new Error("服务正在退出"));
      return;
    }
    enqueueTurn(async () => {
      try {
        resolve(await run());
      } catch (error) {
        reject(error);
        throw error;
      }
    }, contactId, conversationId);
  });
}

// ---------------------------------------------------------------- 服务

const llm = readLlmConfig();
// ── 聊天记录库（独立组件；这里只是接上，不侵入记忆）──


// ★ 像（Avatar）= 记忆容器 + 人格选择。
//   一个像一份连贯记忆（记忆目录 = personas/<像id>/memory，像 id 即
//   记忆宿主人格的 id）；像下挂多个人格，切换人格只换"她是谁"，
//   记忆/状态/聊天记录都留在像里。不同像之间完全分开。
//
// ★★ 系统**没有"全局当前像"**（2026-12-29 用户定稿）：
//    谁和谁在聊，由那条会话自己决定（`conv` 的成员 / `?avatar=` 参数）。
//    这里的 `fallbackAvatar` 只是"调用方什么也没指定时的兜底"，
//    在进程启动时解析一次、**运行期不再改变**（不再有 switch 去改它）。
const fallbackAvatar = resolveDefaultAvatar(RESOLVED_PERSONA);

/** 后台任务（主动搭话 / 浏览 / 遗忘维护 / QQ 通道）用的默认像。
 *  ★ 这不是"全局当前像"：**请求一律按 conv / avatarId 解析**，
 *    只有没有请求上下文的后台任务才用它。对象不变、字段可变，避免 TDZ。 */
const defaultTaskTarget = {
  avatarId: fallbackAvatar.id as string,
  personaId: fallbackAvatar.currentPersona as string,
  name: fallbackAvatar.name as string,
};
const sessions = new Map<string, Session>();
// 已排队请求仍可能持有被替换的 Session；关机也必须等它们的后台写回。
const allSessions = new Set<Session>();
/** 每个像一个 bot 参与者（跨人格稳定）：默认像沿用老的 chVirgo */


/** host 的默认会话 id：默认像沿用 "main"（历史记录兼容），其它像各自独立 */


/** 每个「像 × 联系人」一个 direct 会话；host 的 id 保持历史兼容。 */


/** 当前请求联系人的会话 id；无请求上下文（后台定时任务）时退回 host。 */
function convIdFor(avatarId: string): string {
  return conversationIdFor(avatarId, currentContactId());
}

/** 反向找：聊天库里的 bot 参与者对应哪个像。 */


/** 把聊天库参与者映射成界面认识的成员（像 / 人）。 */




/** 群聊窗口里每个发言人的名字（给 Session 带发言人标签用）。 */


/** 组装某个会话的界面视图（标题可由调用方指定，直聊用像名）。 */



/**
 * 请求级的"这条请求对应哪个像" —— **不落任何全局状态**。
 *
 * 解析顺序：
 *   1. `?avatar=` / body.avatarId 显式指定（设置页就是这样带的）；
 *   2. `?conv=` / body.conv 的会话成员（直聊 = 会话对面的像）；群聊没有单一像 →
 *      返回 null，调用方按需要处理；
 *   3. 都没有 → null（调用方决定是报错还是走后台任务的默认像）。
 */
function avatarIdFromRequest(
  url: URL,
  conv?: string | null,
  explicit?: string | null,
): string | null {
  const explicitId = (explicit ?? url.searchParams.get("avatar") ?? "").trim();
  if (explicitId) return explicitId;
  const convId = (conv ?? url.searchParams.get("conv") ?? "").trim();
  if (convId && convId !== "mirror") {
    return avatarIdForConversation(convId);
  }
  return null;
}

/** 同上，但给"必须有值"的接口用：解析不到就落到后台任务默认像（并记日志）。 */
function avatarFromRequest(
  url: URL,
  conv?: string | null,
  explicit?: string | null,
): AvatarRecord {
  const id = avatarIdFromRequest(url, conv, explicit);
  const found = id ? getAvatar(id) : null;
  if (found) return found;
  if (id) logWarn("server/avatar", new Error(`请求里的像不存在：${id}`));
  const fallback = getAvatar(defaultTaskTarget.avatarId) ?? fallbackAvatar;
  return fallback;
}

/** 直聊会话对应的像（用于按会话收发，不依赖全局"当前像"）。 */
function directTargetForConversation(
  identity: RequestIdentity,
  conversationId: string,
): { avatarId: string; personaId: string } | null {
  for (const avatar of listAvatars()) {
    if (conversationIdFor(avatar.id, identity.contactId) === conversationId) {
      return { avatarId: avatar.id, personaId: avatar.currentPersona };
    }
  }
  return null;
}

/** 群成员里的像：每个像按它当前人格回应。 */
function avatarTargetsInConversation(
  conversationId: string,
): Array<{ avatarId: string; personaId: string }> {
  const targets: Array<{ avatarId: string; personaId: string }> = [];
  const seen = new Set<string>();
  for (const participant of chatlog.listMembers(conversationId)) {
    if (participant.kind !== "bot") continue;
    const avatarId = avatarIdForBotChatParticipant(participant.id);
    if (!avatarId || seen.has(avatarId)) continue;
    const avatar = getAvatar(avatarId);
    if (!avatar) continue;
    seen.add(avatarId);
    targets.push({ avatarId, personaId: avatar.currentPersona });
  }
  return targets;
}

/** 真人 × 真人 的直聊会话 id（两个联系人排序后稳定）。 */
function humanDirectConversationId(contactA: string, contactB: string): string {
  return `hm:${[contactA, contactB].sort().join(":")}`;
}

/** 保证真人之间有一条直聊会话（host 添加真人时建好，双方都能在列表里看到）。 */
function ensureHumanDirectConversation(contactA: string, contactB: string): string {
  const a = userParticipantForContact(contactA);
  const b = userParticipantForContact(contactB);
  if (!a || !b) throw new Error("真人联系人缺少可用的聊天身份");
  const id = humanDirectConversationId(contactA, contactB);
  if (!chatlog.listConversations().some((conversation) => conversation.id === id)) {
    chatlog.createConversation({ id, kind: "direct", members: [a, b] });
  }
  return id;
}

/** 人格设定改了以后清掉该像的旧会话缓存，下一次对话按新设定重新加载。 */
function invalidateSessionsFor(avatarId: string, personaId: string): void {
  const prefix = `${avatarId}:${personaId}:`;
  for (const key of [...sessions.keys()]) {
    if (key.startsWith(prefix)) sessions.delete(key);
  }
}

/** 会话列表里一条消息的返回形状（含发言人，群聊需要）。 */




/** 把请求里可能是数组的字段收成去重后的非空字符串列表。 */
function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sessionFor(
  personaId: string,
  avatarId: string,
  fresh = false,
  contactId: string = currentContactId(),
): Session {
  const key = `${avatarId}:${personaId}:${contactId}`;
  const existing = sessions.get(key);
  if (!fresh && existing) return existing;
  const contact = getContact(contactId);
  if (!contact) throw new Error(`没有这个联系人：${contactId}`);
  const account = accountForContact(contactId);
  const userParticipantId = account?.participantId ?? (contact.role === "host" ? chUser.id : null);
  if (!userParticipantId) throw new Error(`联系人没有可用的聊天账号：${contactId}`);
  const bot = botIdFor(avatarId);
  const convId = conversationIdFor(avatarId, contactId);
  const userName = contact.role === "host" ? "你" : contact.displayName;
  const s = new Session(
    personaId,
    llm,
    {
      chatlog,
      conversationId: convId,
      selfParticipantId: bot,
      userParticipantId,
      participantNames: new Map([
        [userParticipantId, userName],
        [bot, "她"],
      ]),
      avatarId,
      contactId,
      includeLegacyMemory: contact.role === "host",
    },
    // 同像共享物理目录；状态按像÷关系、窗口/缓存按会话隔离。
    personaMemoryDir(avatarId),
  );
  // 她开始翻记录时，让前端知道（显示"正在翻记录"）。
  // 翻记录动作由 /api/since 的 problem 通道外的普通轮询反映，
  // 不再单独推送。保留回调便于以后接别的通知方式。
  s.onRecall = () => {};
  if (!fresh) sessions.set(key, s);
  allSessions.add(s);
  return s;
}

/**
 * QQ 渠道账号 → 联系人。
 *
 * 第一次见到某个 QQ OpenID 时建立一个 guest 联系人；同一 OpenID 以后都回到
 * 同一个联系人。网页账号/管理员后续可以再把这个渠道账号绑定给已有联系人。
 */
function ensureQqContact(incoming: QqIncoming): Contact {
  const known = channelAccountContact("qq", incoming.externalUserId);
  if (known) {
    if (!accountForContact(known.id)) {
      const participant = chatlog.upsertParticipant({
        handle: `qq:${incoming.externalUserId}`,
        displayName: incoming.displayName,
        kind: "human",
      });
      bindAccount(participant.id, known.id, "qq");
    }
    if (!accountForContact(known.id)) {
      throw new Error(`QQ 联系人没有可用的聊天账号：${known.id}`);
    }
    return known;
  }

  const participant = chatlog.upsertParticipant({
    handle: `qq:${incoming.externalUserId}`,
    displayName: incoming.displayName,
    kind: "human",
  });
  const contact = ensureGuestContact({
    participantId: participant.id,
    displayName: incoming.displayName,
    channel: "qq",
  });
  bindChannelAccount({
    channel: "qq",
    externalId: incoming.externalUserId,
    contactId: contact.id,
    displayName: incoming.displayName,
  });
  return contact;
}

/** QQ 群 → 当前像下的一份群会话（群消息共享窗口，成员各自是联系人）。 */
function ensureQqGroupConversation(incoming: QqIncoming, avatarId: string): string {
  const externalId = incoming.groupId;
  if (!externalId) throw new Error("QQ 群消息缺少 group openid");
  const existing = findGroupConversation("qq", externalId, avatarId);
  let conversationId = existing?.conversationId ?? `qq-group:${avatarId}:${externalId}`;
  const exists = chatlog.listConversations().some((c) => c.id === conversationId);
  if (!exists) {
    chatlog.createConversation({
      id: conversationId,
      title: incoming.groupName ? `QQ群 · ${incoming.groupName}` : "QQ群",
      kind: "group",
      members: [botIdFor(avatarId)],
    });
  }
  saveGroupConversation({
    channel: "qq",
    externalId,
    avatarId,
    conversationId,
    groupName: incoming.groupName,
  });
  return conversationId;
}

function qqGroupParticipantNames(
  conversationId: string,
  botId: string,
  speakerId: string,
  speakerLabel: string,
): Map<string, string> {
  const names = new Map<string, string>();
  for (const participant of chatlog.listMembers(conversationId)) {
    names.set(
      participant.id,
      participant.id === botId
        ? "她"
        : (participant.displayName?.trim() || (participant.kind === "bot" ? "她" : "群成员")),
    );
  }
  names.set(speakerId, speakerLabel);
  return names;
}

function groupSessionFor(
  avatarId: string,
  personaId: string,
  conversationId: string,
  speaker: { contactId: string; userParticipantId: string; label: string; participantNames: Map<string, string> },
): Session {
  const key = `${avatarId}:${personaId}:group:${conversationId}`;
  const existing = sessions.get(key);
  if (existing) return existing;
  const bot = botIdFor(avatarId);
  const s = new Session(
    personaId,
    llm,
    {
      chatlog,
      conversationId,
      selfParticipantId: bot,
      userParticipantId: speaker.userParticipantId,
      participantNames: speaker.participantNames,
      avatarId,
      contactId: speaker.contactId,
      includeLegacyMemory: false,
      groupConversation: true,
    },
    personaMemoryDir(avatarId),
  );
  s.onRecall = () => {};
  sessions.set(key, s);
  allSessions.add(s);
  return s;
}

/**
 * ★ 像行为模块的统一入口：聊天模块（含 QQ/图片/群聊）只通过 chat-agent
 *   JSON 契约调用。契约消息 encode→handle→decode 全程字节往返，
 *   将来 agent 拆成独立进程/换语言，只需要把 inProcessPort 换成 HTTP 传输。
 */
const agentPort = inProcessPort(async (message): Promise<ContractMessage> => {
  if (message.type === "reply.request") {
    try {
      const agentSession = message.groupSpeaker
        ? groupSessionFor(message.avatarId, message.personaId, message.conversationId, {
            contactId: message.groupSpeaker.contactId,
            userParticipantId: message.groupSpeaker.userParticipantId,
            label: message.groupSpeaker.label,
            participantNames: new Map(Object.entries(message.groupSpeaker.participantNames ?? {})),
          })
        : sessionFor(message.personaId, message.avatarId, false, message.contactId);
      if (message.groupSpeaker) {
        agentSession.setGroupSpeaker({
          contactId: message.groupSpeaker.contactId,
          userParticipantId: message.groupSpeaker.userParticipantId,
          label: message.groupSpeaker.label,
          participantNames: new Map(Object.entries(message.groupSpeaker.participantNames ?? {})),
        });
      }
      await agentSession.ready();
      const reply = await agentSession.respond(message.text, {
        messageId: message.messageId ?? undefined,
        logUserMessage: false,
        recallBeforeAt: message.recallBeforeAt ?? undefined,
        ...(message.images ? { images: message.images } : {}),
        ...(message.modelText != null ? { modelText: message.modelText } : {}),
        ...(message.extractInput != null ? { extractInput: message.extractInput } : {}),
        ...(message.forceSilent ? { forceSilent: true } : {}),
      });
      // 记忆抽取/落盘是 agent 侧职责；聊天侧不等它
      void agentSession.flush().catch((error) => {
        logError("server/agent-flush", error);
        reportProblem("后台记忆任务失败；请查看 logs/errors.log 与 logs/trace.log，不能视为已经记住");
      });
      return {
        type: "reply.result", id: message.id, ok: true,
        messages: reply, error: null, silent: agentSession.lastTurnSilent,
        energy: agentSession.energyNow(),
      };
    } catch (error) {
      return { type: "error", id: message.id, message: (error as Error).message };
    }
  }

  if (message.type === "delivered.notice") {
    try {
      const agentSession = message.groupSpeaker
        ? groupSessionFor(message.avatarId, message.personaId, message.conversationId, {
            contactId: message.groupSpeaker.contactId,
            userParticipantId: message.groupSpeaker.userParticipantId,
            label: message.groupSpeaker.label,
            participantNames: new Map(Object.entries(message.groupSpeaker.participantNames ?? {})),
          })
        : sessionFor(message.personaId, message.avatarId, false, message.contactId);
      if (message.groupSpeaker) {
        agentSession.setGroupSpeaker({
          contactId: message.groupSpeaker.contactId,
          userParticipantId: message.groupSpeaker.userParticipantId,
          label: message.groupSpeaker.label,
          participantNames: new Map(Object.entries(message.groupSpeaker.participantNames ?? {})),
        });
      }
      await agentSession.ready();
      agentSession.logAgentMessage(message.text, message.messageId);
      void agentSession.flush().catch((error) => {
        logError("server/delivery-notice-flush", error);
        reportProblem("像的发言已送达，但自身记忆写回失败；请查看 logs/errors.log");
      });
      return { type: "delivered.result", id: message.id, ok: true, error: null };
    } catch (error) {
      logError("server/delivery-notice", error);
      return { type: "error", id: message.id, message: (error as Error).message };
    }
  }

  if (message.type === "image.request") {
    try {
      const agentSession = sessionFor(message.personaId, message.avatarId, false, message.contactId);
      await agentSession.ready();
      await agentSession.memory.refresh();
      const logged = chatlog.getMessage(message.messageId);
      if (logged) agentSession.rememberLoggedMessage(logged);
      const turnScopeId = avatarMemoryScope(message.avatarId);
      const userParticipantId = accountForContact(message.contactId)?.participantId ?? "";
      const b64 = message.image.dataUrl.slice(message.image.dataUrl.indexOf(";base64,") + 8);
      // ① 编码：图 → 向量 + 概念清单（原图不参与记忆存储）
      const vImage = await agentSession.memory.embedImageForMemory(message.image.dataUrl);
      let concepts: Awaited<ReturnType<typeof describeImage>> = null;
      const visionCfg = readVisionConfig() ?? llm;
      try {
        concepts = await describeImage(visionCfg, b64, message.image.mime);
      } catch (error) {
        reportProblem(`图片识别失败：${(error as Error).message}`);
      }
      if (!concepts) {
        try {
          const described = await chatVision(llm, message.image.dataUrl);
          if (described?.trim()) {
            concepts = {
              objects: [], palette: [], mood: "", composition: "",
              caption: `他给我看过一张照片，${described.trim().slice(0, 200)}`,
            };
          }
        } catch (error) {
          reportProblem(`图片识别失败：${(error as Error).message}`);
        }
      }
      if (concepts) {
        const conceptRows = [...concepts.objects, ...concepts.palette].map((text) => ({ text }));
        const imageMemoryId = await agentSession.memory.addImageMemory({
          caption: concepts.caption || `${agentSession.contactLabel}给我看过一张照片`,
          concepts: conceptRows,
          vImage,
          meta: {
            mood: concepts.mood, composition: concepts.composition, palette: concepts.palette,
            bytes: b64.length, mime: message.image.mime,
            chatMessageId: logged?.id ?? null,
          },
        }, {
          evidence: {
            id: `${turnScopeId}:message:${message.messageId}:image`,
            scopeId: turnScopeId, observerId: message.personaId,
            participantIds: [userParticipantId, botIdFor(message.avatarId)],
            modality: "image", source: "user",
            sourceRef: logged ? `chatlog:${logged.id}` : `uploads/${message.image.name}`,
            occurredAt: logged ? logged.createdAt / 1000 : Date.now() / 1000,
          },
          episodeId: `${turnScopeId}:turn:${message.messageId}`,
          subjectIds: [], representation: "episodic", epistemic: "inferred",
        });
        const encoded = await encodeImageElements(
          visionCfg, b64, message.image.mime,
          (images) => agentSession.memory.embedImages(images),
        );
        if (encoded.length > 0) {
          await agentSession.memory.addImageElements(
            imageMemoryId,
            encoded.map((el) => ({ label: el.label, box: el.box, weight: el.weight, vec: el.vec })),
          );
        }
      }
      // ② 主对话直接吃原图；modelText 只放用户自己附带说的话
      const viewCaption = concepts?.caption
        ? concepts.caption.replace(/^他给我看过一张照片[，,]\s*/, "")
        : null;
      const imageQuery = viewCaption
        ? `${message.text ? message.text + "\n" : ""}（${agentSession.contactLabel}发来一张图片，你看到的是：${viewCaption}）`
        : `${message.text ? message.text + "\n" : ""}（${agentSession.contactLabel}发来一张图片，但你没能看清里面是什么）`;
      lastUserTextByContact.set(message.contactId, imageQuery);
      const messages = await agentSession.respond(imageQuery, {
        messageId: logged?.id ?? message.messageId,
        logUserMessage: false,
        recallBeforeAt: logged?.createdAt,
        images: [message.image.dataUrl],
        modelText: message.text,
        extractInput: message.text,
      });
      void agentSession.flush().catch((error) => {
        logError("server/agent-flush", error);
        reportProblem("后台记忆任务失败；请查看 logs/errors.log 与 logs/trace.log，不能视为已经记住");
      });
      return {
        type: "image.result", id: message.id, ok: true,
        messages, error: null, silent: agentSession.lastTurnSilent,
        energy: agentSession.energyNow(),
      };
    } catch (error) {
      return { type: "error", id: message.id, message: (error as Error).message };
    }
  }

  return { type: "error", id: (message as { id?: string }).id ?? null, message: "未知契约消息类型" };
});

/** 契约请求助手：encode → handle → decode，全程字节往返。 */
async function requestContract(payload: ContractMessage): Promise<ContractMessage> {
  const raw = await agentPort.handle(encode(payload));
  return decode(raw);
}

/** QQ 入站消息：聊天侧写聊天库 → 契约请求像模块 → 把她的回复写回聊天库。 */
async function respondAsQq(
  request: {
    avatarId: string;
    personaId: string;
    conversationId: string;
    contactId: string;
    userParticipantId: string;
    text: string;
    messageId: string;
    groupSpeaker?: { contactId: string; userParticipantId: string; label: string; participantNames?: Record<string, string> } | null;
  },
): Promise<string[]> {
  // 聊天侧记用户消息（纯 chatlog）
  chatlog.appendMessage({
    id: request.messageId,
    conversationId: request.conversationId,
    senderId: request.userParticipantId,
    content: request.text,
    type: "text",
  });
  const result = await requestContract({
    type: "reply.request", id: newId(),
    avatarId: request.avatarId, personaId: request.personaId,
    conversationId: request.conversationId,
    text: request.text, contactId: request.contactId, clientId: null,
    messageId: request.messageId,
    ...(request.groupSpeaker ? { groupSpeaker: request.groupSpeaker } : {}),
  });
  if (result.type === "error") {
    reportProblem(`QQ 回复失败：${result.message}`);
    return [];
  }
  if (result.type !== "reply.result") return [];
  for (const message of result.messages) {
    const row = chatlog.appendMessage({
      conversationId: request.conversationId,
      senderId: botIdFor(request.avatarId),
      content: message,
      type: "text",
    });
    const notice = await requestContract({
      type: "delivered.notice", id: newId(),
      avatarId: request.avatarId, personaId: request.personaId,
      conversationId: request.conversationId, contactId: request.contactId,
      messageId: row.id, text: message,
      ...(request.groupSpeaker ? { groupSpeaker: request.groupSpeaker } : {}),
    });
    if (notice.type === "error") {
      reportProblem(`QQ 像发言记账失败：${notice.message}`);
    } else if (notice.type === "delivered.result" && !notice.ok) {
      reportProblem(`QQ 像发言记账失败：${notice.error ?? "未知错误"}`);
    }
  }
  return result.messages;
}

async function handleQqIncoming(incoming: QqIncoming): Promise<string[]> {
  const contact = ensureQqContact(incoming);
  // ★ QQ 通道不按会话选像：固定用"后台任务的默认像"（最近一次显式设为默认的像），
  //   不读任何"全局当前像"（那个概念已删除）。
  const qqAvatar = getAvatar(defaultTaskTarget.avatarId) ?? fallbackAvatar;
  const avatarId = qqAvatar.id;
  const personaId = qqAvatar.currentPersona;

  if (incoming.kind === "private") {
    return enqueueTurnResult(async () => {
      const account = accountForContact(contact.id);
      if (!account) throw new Error(`QQ 联系人没有可用的聊天账号：${contact.id}`);
      enterInteractiveTurn();
      try {
        return await respondAsQq({
          avatarId,
          personaId,
          conversationId: conversationIdFor(avatarId, contact.id),
          contactId: contact.id,
          userParticipantId: account.participantId,
          text: incoming.text,
          messageId: `qq:${incoming.messageId}`,
        });
      } finally {
        leaveInteractiveTurn();
      }
    }, contact.id);
  }

  const groupId = incoming.groupId;
  if (!groupId) return [];
  const conversationId = ensureQqGroupConversation(incoming, avatarId);
  const account = accountForContact(contact.id);
  if (!account) throw new Error(`QQ 群成员没有可用的聊天账号：${contact.id}`);
  chatlog.addMember(conversationId, account.participantId);
  const label = contact.role === "host"
    ? "你"
    : (incoming.displayName.trim() || contact.displayName || "群成员");
  const participantNames = qqGroupParticipantNames(
    conversationId,
    botIdFor(avatarId),
    account.participantId,
    label,
  );

  return enqueueTurnResult(async () => {
    enterInteractiveTurn();
    try {
      return await respondAsQq({
        avatarId,
        personaId,
        conversationId,
        contactId: contact.id,
        userParticipantId: account.participantId,
        text: incoming.text,
        messageId: `qq:${incoming.messageId}`,
        groupSpeaker: {
          contactId: contact.id,
          userParticipantId: account.participantId,
          label,
          participantNames: Object.fromEntries(participantNames),
        },
      });
    } finally {
      leaveInteractiveTurn();
    }
  }, contact.id);
}

/** 启动保证：host 联系人存在（新部署没跑过 create-host 时，sessionFor 会因
 *  找不到联系人而抛；保证一次后 session 初始化可以正常进行）。 */
{
  const existingHost = getContact(HOST_CONTACT_ID) ?? getContact("host");
  if (!existingHost) {
    try {
      ensureHostContact({
        participantId: chUser.id,
        displayName: "你",
      });
      // host 建好后，chat.ts 的 HOST_CONTACT_ID 常量若当时求值成了 "host" 也能对上
      console.log("[pygmalion] 启动时建了 host 联系人（首次部署）");
    } catch (error) {
      logError("server/host-contact", error);
    }
  }
}

/** 当前在用的 Session（换人格/换像时整体替换；记忆目录不变则记忆连贯） */
let session = sessionFor(defaultTaskTarget.personaId, defaultTaskTarget.avatarId);
try {
  await session.ready();
} catch (error) {
  // 启动时数据库暂时不可用不应导致顶层 await 失败 → 进程退出 → 容器重启循环。
  reportProblem(`启动时记忆加载失败（服务继续运行，稍后请求会重试）：${(error as Error).message}`);
  traceEvent("startup-memory-failed", { message: (error as Error).message });
}


/** 人格的"设定摘要"——给人设面板看的（类型标签/作息/性格分/情绪基线 + persona.md 全文） */
function personaDetails(rec: {
  id: string;
  displayName: string;
  kind: string;
  configJson: string;
  personaMd?: string;
}) {
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(rec.configJson) as Record<string, unknown>;
  } catch (error) {
    logWarn("server/persona-config", error);
    /* 坏配置给空 */
  }
  const traits = (cfg.traits ?? {}) as Record<string, unknown>;
  return {
    id: rec.id,
    displayName: rec.displayName,
    kind: rec.kind,
    typeLabel: typeof cfg.typeLabel === "string" ? cfg.typeLabel : "?",
    chronotype: cfg.chronotype === "night" ? "夜型" : "晨型",
    moodBaseline: typeof cfg.moodBaseline === "number" ? cfg.moodBaseline : null,
    // ★ 人设原文：编辑界面直接展示并可修改（保存时写回 persona.md）
    personaMd: typeof rec.personaMd === "string" ? rec.personaMd : "",
    traits: {
      extraversion: Number(traits.extraversion ?? 0),
      openness: Number(traits.openness ?? 0),
      agreeableness: Number(traits.agreeableness ?? 0),
      conscientiousness: Number(traits.conscientiousness ?? 0),
    },
  };
}

/** 设置页/接口用：不把本地样本路径和内部字段直接丢给浏览器。 */
function publicVoice(record: VoiceRecord) {
  return {
    id: record.id,
    name: record.name,
    gender: record.gender,
    source: record.source,
    provider: record.provider,
    providerVoiceId: record.providerVoiceId,
    model: record.model,
    description: record.description,
    previewText: record.previewText,
    hasSample: Boolean(record.samplePath),
    style: parseVoiceStyle(record.styleJson, record.model),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function audioDataUrl(buffer: Buffer): string {
  return `data:audio/mpeg;base64,${buffer.toString("base64")}`;
}

const AUDIO_MIME_EXT: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
};

function parseAudioUpload(raw: unknown): { buffer: Buffer; mime: string; filename: string; ext: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { dataUrl?: unknown; name?: unknown };
  const dataUrl = typeof value.dataUrl === "string" ? value.dataUrl : "";
  const match = /^data:(audio\/[a-z0-9.+-]+);base64,/.exec(dataUrl);
  if (!match) return null;
  const mime = match[1]!.toLowerCase();
  const ext = AUDIO_MIME_EXT[mime];
  if (!ext) return null;
  const base64 = dataUrl.slice(match[0].length);
  if (base64.length > 32 * 1024 * 1024) return null;
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length === 0 || buffer.length > 20 * 1024 * 1024) return null;
  const name = typeof value.name === "string" ? value.name : "sample";
  const stem = name.replace(/\.[^.]+$/g, "").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 40) || "sample";
  const uploadMime = mime === "audio/mp3" ? "audio/mpeg" : mime;
  return { buffer, mime: uploadMime, filename: `${stem}.${ext}`, ext };
}

function sendVoiceError(res: ServerResponse, error: unknown, context: string): void {
  if (error instanceof VoiceConfigError) {
    logWarn(context, error);
    json(res, 503, { error: error.message });
    return;
  }
  if (error instanceof VoiceProviderError) {
    logWarn(context, error);
    json(res, 502, { error: error.message });
    return;
  }
  logError(context, error);
  json(res, 500, { error: "语音服务内部错误，已写入日志" });
}

/**
 * 运行进程内的换人格/换像：排在回合队列里，等当前这轮说完再悄悄换，
 * 不打断她正在说的话。注册表写入由调用方负责。
 */
function swapSessionTo(avatarId: string, personaId: string, avatarName: string): void {
  enqueueTurn(async () => {
    const old = session;
    await old.flush();
    // 同人格编辑也必须新建；新快照准备成功前保留旧会话和缓存映射。
    const next = sessionFor(personaId, avatarId, true);
    // ★ 聊天模块纪律：切换窗口不初始化会话——不加载工作记忆、不碰 SurrealDB。
    //   会话首次真正需要（第一条消息触发 ready()）时才做全部初始化。
    sessions.set(`${avatarId}:${personaId}:${HOST_CONTACT_ID}`, next);
    // ★ 没有"全局当前像"：这里只更新 **后台任务用的默认会话**（主动搭话 /
    //   浏览 / 遗忘维护），不改变任何请求解析——请求永远按 conv/avatarId 解析。
    defaultTaskTarget.avatarId = avatarId;
    defaultTaskTarget.personaId = personaId;
    defaultTaskTarget.name = avatarName;
    session = next;
    scheduleForgetting();
  }, HOST_CONTACT_ID);
}

const INDEX_PATH = join(PROJECT_ROOT, "modules", "chat", "public", "index.html");
const SETTINGS_PATH = join(PROJECT_ROOT, "modules", "chat", "public", "settings.html");

/**
 * 每次请求都重新读 —— 16K 的文件，代价可以忽略。
 *
 * ★ 之前是启动时读进内存，结果改了前端必须重启服务才生效，
 *   手机上看到的一直是旧页面，排查时很容易误判成"没修好"。
 */
function indexHtml(): string {
  return readFileSync(INDEX_PATH, "utf8");
}

/**
 * HTML 协商缓存：ETag 是内容哈希，前端文件一变 tag 就变；
 * 浏览器每次带 If-None-Match 验证，未变回 304（不下正文），变了回 200 全量。
 * 相比 no-store：保留"改前端不用重启、立即生效"，但页面外壳不再每次整包下载。
 */
function serveHtml(req: IncomingMessage, res: ServerResponse, html: string): void {
  const tag = `"${createHash("sha256").update(html).digest("hex").slice(0, 16)}"`;
  if (req.headers["if-none-match"] === tag) {
    res.writeHead(304, { "ETag": tag, "Cache-Control": "no-cache" });
    res.end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "ETag": tag,
  });
  res.end(html);
}

/** 人格与语音设置的独立页面；同样每次重读，改前端不用重启。 */
function settingsHtml(): string {
  return readFileSync(SETTINGS_PATH, "utf8");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** 原始二进制请求体（上传用）；超限返回 null。 */
async function readBodyBuffer(req: IncomingMessage, maxBytes = 512 * 1024 * 1024): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** 新接口共用：JSON 解析失败会留日志并回 400。 */
async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readBody(req)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("请求体必须是 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    logWarn("server/request-body", error);
    json(res, 400, { error: "请求体不是合法 JSON" });
    return null;
  }
}

/**
 * 她主动开口。
 *
 * ★ 2026-12：从"进程内只查一次"改为**每 5 分钟查一次**（用户实测主动频率太低）。
 *   防刷屏：成功开口一次后冷却 3 小时；她开口后你没回应，退缩机制照常记账。
 */
let reachOutCooldownUntil = 0;

async function maybeReachOut(): Promise<void> {
  if (Date.now() < reachOutCooldownUntil) return;

  const decision = session.shouldReachOut();
  if (!decision.should) {
    console.log(`[pygmalion] 不主动找用户：${decision.reason}`);
    return;
  }

  try {
    const outreachSession = session;
    const messages = await outreachSession.reachOut();
    if (messages.length === 0) return;
    reachOutCooldownUntil = Date.now() + 3 * 3_600_000;
    console.log(`[pygmalion] 她先开口了（${decision.reason}）`);
    await pushMessages(messages, {
      contactId: outreachSession.contactId,
      conversationId: outreachSession.conversationId ?? "",
      botParticipantId: botIdFor(outreachSession.avatarId),
      energy: outreachSession.energyNow(),
      avatarId: outreachSession.avatarId,
      personaId: outreachSession.personaId,
    });
  } catch (error) {
    console.error(`[pygmalion] 主动搭话失败：${(error as Error).message}`);
  }
}

/** 群聊发言者上下文（聊天侧 → 像模块）。 */
type GroupSpeakerContext = {
  contactId: string;
  userParticipantId: string;
  label: string;
  participantNames?: Record<string, string>;
};

interface PushMessagesOptions {
  contactId: string;
  conversationId: string;
  botParticipantId: string;
  energy: number;
  avatarId: string;
  personaId: string;
  groupSpeaker?: GroupSpeakerContext | null;
}

/**
 * 聊天侧发送：把契约返回的消息按打字节奏写进聊天库。
 *
 * ★ 只碰 chatlog —— 记忆落盘是 agent 侧的事。
 * ★ 消息写进聊天库之后还要通过契约通知 agent "真的发出去了"：
 *   agent 侧才据此更新自己的窗口/状态/驱动力/自身记忆。
 */
async function pushMessages(messages: string[], opts: PushMessagesOptions): Promise<Message[]> {
  sendingContacts.add(opts.contactId);
  if (opts.conversationId) sendingConversations.add(opts.conversationId);
  const logged: Message[] = [];
  try {
    // ★ 先等他打完 —— 他还在敲的时候插话是最不像人的地方
    if (SIMULATE_DELAY) await waitForUserToStopTyping(opts.contactId);

    const replyChars = messages.join("").length;
    if (SIMULATE_DELAY) await sleep(
      thinkDelayMs(opts.energy, replyChars, lastUserTextByContact.get(opts.contactId) ?? ""),
    );

    for (const [index, message] of messages.entries()) {
      if (index > 0 && SIMULATE_DELAY) {
        await sleep(interMessageDelayMs(message));
      }
      // ★ 记录点在这里：真正"发出去"的那一刻，而不是生成完就写库。
      const row = chatlog.appendMessage({
        conversationId: opts.conversationId,
        senderId: opts.botParticipantId,
        content: message,
        type: "text",
      });
      logged.push(row);
      const notice = await requestContract({
        type: "delivered.notice", id: newId(),
        avatarId: opts.avatarId, personaId: opts.personaId,
        conversationId: opts.conversationId, contactId: opts.contactId,
        messageId: row.id, text: message,
        ...(opts.groupSpeaker ? { groupSpeaker: opts.groupSpeaker } : {}),
      });
      if (notice.type === "error") {
        reportProblem(`像发言已送达但记账失败：${notice.message}`);
      } else if (notice.type === "delivered.result" && !notice.ok) {
        reportProblem(`像发言已送达但记账失败：${notice.error ?? "未知错误"}`);
      }
    }
  } finally {
    sendingContacts.delete(opts.contactId);
    if (opts.conversationId) sendingConversations.delete(opts.conversationId);
  }
  return logged;
}

async function handleSend(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  let text = "";
  let mode = "virgo";
  let persona = PERSONA_ID;
  /**
   * 客户端生成的 id。
   *
   * ★ 为什么要客户端给：本地发送必须"立刻显示"，
   *   而服务端自己生成 id 的话，前端在发出去的那一刻并不知道
   *   这句话以后叫什么名字，轮询拉回来只能靠**内容相同**去猜 ——
   *   重复内容、快速连发时必错，还得维护一个回执队列打补丁。
   *   前端生成 id 之后，认自己那句就是一次 Set 查找。
   */
  let clientId: string | null = null;
  let conv = "";
  let image: { dataUrl: string; mime: string; name: string } | null = null;
  let imageInvalid = false;
  try {
    const body = JSON.parse(raw) as {
      text?: unknown;
      mode?: unknown;
      persona?: unknown;
      clientId?: unknown;
      conv?: unknown;
      image?: unknown;
    };
    text = String(body.text ?? "").trim();
    mode = String(body.mode ?? "virgo");
    const pid = typeof body.persona === "string" ? body.persona.trim() : "";
    // ★ 不带 persona 时**先不定**：等 conv 解析出这条会话的像，再取那个像的
    //   当前人格（没有"全局当前像"可参考）。"" 表示"未指定"。
    persona = pid.length > 0 && pid.length <= 64 ? pid : "\u0000";
    const cid = typeof body.clientId === "string" ? body.clientId.trim() : "";
    clientId = cid.length > 0 && cid.length <= 64 ? cid : null;
    const convRaw = typeof body.conv === "string" ? body.conv.trim() : "";
    conv = convRaw.length > 0 && convRaw.length <= 128 ? convRaw : "";
    if (body.image !== undefined && body.image !== null) {
      const parsed = parseImage(body.image as { dataUrl?: unknown; name?: unknown });
      if (parsed) image = parsed;
      else imageInvalid = true;
    }
  } catch (error) {
    logWarn("server/request-body", error);
    json(res, 400, { error: "请求体不是合法 JSON" });
    return;
  }

  if (imageInvalid) {
    json(res, 400, { error: "图片无效或超过 12MB（支持 JPEG / PNG / GIF / WebP）" });
    return;
  }
  if (!text && !image) {
    json(res, 400, { error: "空消息" });
    return;
  }

  const identity = currentIdentity();
  const contact = getContact(identity.contactId);
  const actorParticipant = userParticipantForContact(identity.contactId);
  if (!contact || !actorParticipant) {
    json(res, 500, { error: "当前登录账号没有可用的聊天身份" });
    return;
  }
  // ── 镜子模式：用你自己的说话方式回应你 ──
  if (mode === "mira") {
    if (identity.role !== "host") {
      json(res, 403, { error: "镜子房间只对 host 开放" });
      return;
    }
    if (image) {
      json(res, 400, { error: "镜子还看不了图片" });
      return;
    }
    const mira = loadMira();
    if (!mira.ready) {
      json(res, 200, { ok: false, reason: mira.reason });
      return;
    }
    json(res, 202, { ok: true });
    // ★ 镜子和她各有一份记录：写进 mirror 会话，不碰 main。
    chatlog.appendMessage({
      ...(clientId ? { id: clientId } : {}),
      conversationId: CHATLOG_MIRROR_CONV,
      senderId: chUser.id,
      content: text,
    });
    enqueueTurn(async () => {
      try {
        const out = await generateAsMira(llm, mira.profile, text, {
          temperature: 1.0,
          targetChars: sampleTargetChars(mira.profile.features, mira.profile.lengths),
          noPunct: sampleNoPunct(mira.profile.features),
        });
        if (out.length === 0) {
          reportProblem("镜子这次没有输出");
          return;
        }
        for (const m of out) {
          chatlog.appendMessage({
            conversationId: CHATLOG_MIRROR_CONV,
            senderId: chVirgo.id,
            content: m,
          });
        }
      } catch (error) {
        sendingContacts.delete(HOST_CONTACT_ID);
        reportProblem((error as Error).message);
      }
    }, HOST_CONTACT_ID);
    return;
  }

  // ── 指定会话：群聊 / 直聊都按会话收发，不依赖全局「当前像」 ──
  //   ★ 没有 conv 的旧式请求才落到兜底像（defaultTaskTarget）。
  let turnAvatarId = defaultTaskTarget.avatarId;
  let turnPersonaId = persona === "\u0000" ? "" : persona;
  let turnConversationId = conversationIdFor(turnAvatarId, identity.contactId);
  if (conv) {
    const conversation = chatlog.listConversations().find((c) => c.id === conv);
    if (!conversation) {
      json(res, 404, { error: "没有这个会话" });
      return;
    }
    if (!isConversationMember(chatlog, conversation.id, actorParticipant)) {
      json(res, 403, { error: "你不在这个会话里" });
      return;
    }
    if (conversation.id === CHATLOG_MIRROR_CONV) {
      json(res, 400, { error: "镜子会话请用 mode=mira 发送" });
      return;
    }
    if (conversation.kind === "group") {
      if (image) {
        json(res, 400, { error: "群聊暂不支持发送图片" });
        return;
      }
      await handleGroupSend({ res, identity, actorParticipant, conversationId: conversation.id, text, clientId });
      return;
    }
    const target = directTargetForConversation(identity, conversation.id);
    if (!target) {
      // 真人 × 真人 的直聊：只保存消息，不触发任何像
      if (image) {
        json(res, 400, { error: "真人单聊暂不支持发送图片" });
        return;
      }
      chatlog.appendMessage({
        ...(clientId ? { id: clientId } : {}),
        conversationId: conversation.id,
        senderId: actorParticipant,
        content: text,
        type: "text",
      });
      lastUserTypingAtByContact.delete(identity.contactId);
      json(res, 202, { ok: true });
      return;
    }
    turnAvatarId = target.avatarId;
    turnPersonaId = turnPersonaId || target.personaId;
    turnConversationId = conversation.id;
  }
  // 没指定人格（或旧式请求）：用这个像的当前人格
  if (!turnPersonaId) {
    turnPersonaId = getAvatar(turnAvatarId)?.currentPersona ?? PERSONA_ID;
  }

  // ── 指定人格：注册表里有才算数，否则 400（人格是数据，不接受猜 id） ──
  if (!conv) {
    // guest 不能通过请求参数切换人格；host 可在已挂人格内选。
    if (identity.role !== "host") turnPersonaId = getAvatar(turnAvatarId)?.currentPersona ?? turnPersonaId;
    const personaRec = getPersonaRecord(turnPersonaId) ?? syncPersonaFromDisk(turnPersonaId);
    if (!personaRec) {
      json(res, 400, { error: `没有这个人格：${turnPersonaId}（可先 pnpm new-persona ${turnPersonaId}）` });
      return;
    }
    // ★ 像内切换人格：host 可以把已存在的人格挂到当前像下；guest 只能跟随当前人格。
    //   人格专属于像：挂在别的像上 → 409（plan-avatar-chat.md §1.5-4）。
    if (identity.role === "host" && !(getAvatar(turnAvatarId)?.personas ?? []).includes(turnPersonaId)) {
      try {
        addPersonaToAvatar(turnAvatarId, turnPersonaId);
      } catch (error) {
        json(res, 409, { error: (error as Error).message });
        return;
      }
    }
  } else if (!getPersonaRecord(turnPersonaId) && !syncPersonaFromDisk(turnPersonaId)) {
    json(res, 400, { error: `没有这个人格：${turnPersonaId}` });
    return;
  }
  const s = sessionFor(turnPersonaId, turnAvatarId, false, identity.contactId);
  // Capture request identity before a queued turn can outlive a UI avatar switch.
  const turnScopeId = `${turnPersonaId}:${turnConversationId}`;
  await s.ready();
  if (shuttingDown) {
    json(res, 503, { error: "服务正在退出，本次消息尚未接收，请稍后重试" });
    return;
  }

  // ── 图片消息：聊天侧只落盘+写聊天库；视觉/记忆/回应全部经契约交给像模块 ──
  if (image) {
    const img = image;
    mkdirSync(UPLOADS_DIR, { recursive: true });
    const b64 = img.dataUrl.slice(img.dataUrl.indexOf(";base64,") + 8);
    const fileName = `${randomUUID()}.${IMAGE_EXT[img.mime]}`;
    writeFileSync(join(UPLOADS_DIR, fileName), Buffer.from(b64, "base64"));

    // 聊天库记 type=image，内容是可访问路径 —— 文字描述只进她的上下文
    const logged = chatlog.appendMessage({
      ...(clientId ? { id: clientId } : {}),
      conversationId: turnConversationId,
      senderId: actorParticipant,
      content: `uploads/${fileName}`,
      type: "image",
    });

    lastUserTypingAtByContact.delete(identity.contactId);
    json(res, 202, { ok: true });

    enqueueTurn(async () => {
      try {
        const result = await requestContract({
          type: "image.request", id: newId(),
          avatarId: turnAvatarId, personaId: turnPersonaId,
          conversationId: turnConversationId,
          contactId: identity.contactId, clientId,
          messageId: logged.id, createdAt: logged.createdAt,
          text,
          image: { dataUrl: img.dataUrl, mime: img.mime, name: fileName, path: logged.content },
        });
        if (result.type !== "image.result") {
          sendingContacts.delete(identity.contactId);
          reportProblem(result.type === "error" ? result.message : "图片处理失败");
          return;
        }
        if (result.messages.length === 0) {
          sendingContacts.delete(identity.contactId);
          if (!result.silent) reportProblem(result.error ?? "她这次没有输出");
          return;
        }
        await pushMessages(result.messages, {
          contactId: identity.contactId,
          conversationId: turnConversationId,
          botParticipantId: botIdFor(turnAvatarId),
          energy: result.energy ?? 0.3,
          avatarId: turnAvatarId,
          personaId: turnPersonaId,
        });
        traceEvent("sent", { messages: result.messages });
      } catch (error) {
        sendingContacts.delete(identity.contactId);
        reportProblem((error as Error).message);
      }
    }, identity.contactId, turnConversationId);
    return;
  }

  // ★ 她还在回上一条时照样收：消息一到达就进聊天库，
  //   回应排进串行队列，轮到了再生成。不再拒绝（原来是 409）。
  //   拿写入记录的时间戳：这一轮的 recall 只许翻比它更早的，
  //   否则排队期间新发进来的话会被她"提前看到"（答非所问）。
  const logged = s.logUserMessage(text, clientId);

  lastUserTypingAtByContact.delete(identity.contactId); // 发出去了就不再算"正在输入"

  // 立刻返回，内容通过轮询拿到 —— 手机端不用干等 HTTP 响应
  json(res, 202, { ok: true });

  enqueueTurn(async () => {
    // ★ 轮到这一条时才把它设为"最近的话"：思考延迟要看的是**被回应**的那句
    lastUserTextByContact.set(identity.contactId, text);
    try {
      // ★ 模块契约：聊天模块与像行为模块之间只通过 JSON 契约通信
      //   （chat-agent.schema.json）。任何一侧重写/换语言/拆进程，线格式不变。
      const result = await requestContract({
        type: "reply.request", id: newId(),
        avatarId: turnAvatarId, personaId: turnPersonaId,
        conversationId: turnConversationId,
        text, contactId: identity.contactId, clientId,
        messageId: logged?.id ?? clientId, recallBeforeAt: logged?.createdAt,
      });
      const messages = result.type === "reply.result" && result.ok ? result.messages : [];
      if (messages.length === 0) {
        sendingContacts.delete(identity.contactId);
        // 她选择不回复，不是出错
        if (result.type === "reply.result" && result.silent) return;
        reportProblem(result.type === "error" ? result.message : "她这次没有输出");
        return;
      }
      await pushMessages(messages, {
        contactId: identity.contactId,
        conversationId: turnConversationId,
        botParticipantId: botIdFor(turnAvatarId),
        energy: result.type === "reply.result" ? (result.energy ?? 0.3) : 0.3,
        avatarId: turnAvatarId,
        personaId: turnPersonaId,
      });
      traceEvent("sent", { messages });
    } catch (error) {
      sendingContacts.delete(identity.contactId);
      reportProblem((error as Error).message);
    }
  }, identity.contactId, turnConversationId);
}

/**
 * 群聊连发保护：一次人类发言之后，像与像之间最多再自动产生多少条消息。
 *
 * 表达欲是软刹车（每说一条就释放一点，越低越倾向不回话）；
 * 这里是硬上限，模型不遵守表达欲时也不能无限聊。
 * 可用 PYGMALION_GROUP_BOT_LIMIT 覆盖（正整数）。
 */
const GROUP_BOT_MESSAGE_LIMIT = (() => {
  const raw = Number(process.env["PYGMALION_GROUP_BOT_LIMIT"] ?? 20);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 20;
})();

interface GroupBroadcastItem {
  conversationId: string;
  messageId: string;
  senderParticipantId: string;
  senderLabel: string;
  senderIsBot: boolean;
  senderAvatarId: string | null;
  text: string;
  createdAt: number;
  /** 这一段群聊关系状态归到哪个真人联系人（通常是最近发言的人类） */
  contactId: string;
}

const groupQueues = new Map<string, GroupBroadcastItem[]>();
const groupDraining = new Set<string>();
/** 每个群自上次人类发言以来产生了多少条像的消息（硬停计数）。 */
const groupBursts = new Map<string, { botMessages: number }>();

function enqueueGroupBroadcast(item: GroupBroadcastItem): void {
  let queue = groupQueues.get(item.conversationId);
  if (!queue) {
    queue = [];
    groupQueues.set(item.conversationId, queue);
  }
  queue.push(item);
  if (groupDraining.has(item.conversationId)) return;
  scheduleGroupDrain(item.conversationId, item.contactId);
}

function scheduleGroupDrain(conversationId: string, contactId: string): void {
  groupDraining.add(conversationId);
  enqueueTurn(async () => {
    const queue = groupQueues.get(conversationId);
    const item = queue?.shift();
    if (!item) {
      groupDraining.delete(conversationId);
      groupQueues.delete(conversationId);
      return;
    }
    try {
      await processGroupBroadcast(item);
    } catch (error) {
      logError("server/group-broadcast", error);
      reportProblem(`群聊广播失败：${(error as Error).message}`);
    } finally {
      if (queue && queue.length > 0) {
        // 同会话的下一条排到回合队列尾，给其它会话让路
        scheduleGroupDrain(conversationId, queue[0]!.contactId);
      } else {
        groupDraining.delete(conversationId);
        groupQueues.delete(conversationId);
      }
    }
  }, contactId, conversationId);
}

/**
 * 群里出现了一条消息（人类或另一个像）：让群里每个像都收到并判断。
 *
 * - 人类消息重置本群的连发预算；
 * - 像的消息（排除发送者自己）送达所有像；
 * - 所有像都对这条消息判断完，才把回复写进群聊，避免同一轮的回复互相影响判断；
 * - 像的回复写进群聊后又成为新的群消息，继续送给其它像（直到没人回 / 触顶）。
 */
async function processGroupBroadcast(item: GroupBroadcastItem): Promise<void> {
  const { conversationId } = item;
  let burst = groupBursts.get(conversationId);
  if (!item.senderIsBot) {
    burst = { botMessages: 0 };
    groupBursts.set(conversationId, burst);
  } else if (!burst) {
    burst = { botMessages: 0 };
    groupBursts.set(conversationId, burst);
  }
  // 像的消息在写进群聊时已经计入 burst；这里判断"这条到达后是否已经到了上限"。
  const stopAfterThis = item.senderIsBot && burst.botMessages >= GROUP_BOT_MESSAGE_LIMIT;

  const targets = avatarTargetsInConversation(conversationId).filter(
    (target) => !(item.senderIsBot && target.avatarId === item.senderAvatarId),
  );
  if (targets.length === 0) return;

  const participantNames = conversationParticipantNames(conversationId, {
    participantId: item.senderParticipantId,
    label: item.senderLabel,
  });
  const groupSpeaker: GroupSpeakerContext = {
    contactId: item.contactId,
    userParticipantId: item.senderParticipantId,
    label: item.senderLabel,
    participantNames: Object.fromEntries(participantNames),
  };

  const replies: Array<{
    target: { avatarId: string; personaId: string };
    messages: string[];
    energy: number;
  }> = [];
  for (const target of targets) {
    try {
      const result = await requestContract({
        type: "reply.request", id: newId(),
        avatarId: target.avatarId, personaId: target.personaId,
        conversationId,
        text: item.text, contactId: item.contactId, clientId: null,
        messageId: item.messageId, recallBeforeAt: item.createdAt,
        groupSpeaker,
        ...(stopAfterThis ? { forceSilent: true } : {}),
      });
      if (result.type === "error") {
        reportProblem(`群聊回复失败（${target.avatarId}）：${result.message}`);
        continue;
      }
      if (result.type !== "reply.result") continue;
      if (result.messages.length === 0) {
        if (!result.silent) reportProblem(`群聊里 ${target.avatarId} 这次没有输出`);
        continue;
      }
      replies.push({ target, messages: result.messages, energy: result.energy ?? 0.3 });
    } catch (error) {
      logError("server/group-ask", error);
      reportProblem(`群聊回复失败（${target.avatarId}）：${(error as Error).message}`);
    }
  }

  // 硬上限：一次人类发言之后，像的消息总数到上限就停。
  // 已经生成的一整条回复照常发送（不截断成半句话），但不再继续产生下一轮。
  // 表达欲是软刹车；这里是硬停，模型不遵守时也不会无限聊。
  for (const reply of replies) {
    if (burst.botMessages >= GROUP_BOT_MESSAGE_LIMIT) break;
    const avatar = getAvatar(reply.target.avatarId);
    const senderLabel = avatar?.name ?? reply.target.avatarId;
    const logged = await pushMessages(reply.messages, {
      contactId: item.contactId,
      conversationId,
      botParticipantId: botIdFor(reply.target.avatarId),
      energy: reply.energy,
      avatarId: reply.target.avatarId,
      personaId: reply.target.personaId,
      groupSpeaker,
    });
    burst.botMessages += logged.length;
    traceEvent("sent", { messages: reply.messages, avatarId: reply.target.avatarId, conversationId });
    for (const message of logged) {
      enqueueGroupBroadcast({
        conversationId,
        messageId: message.id,
        senderParticipantId: botIdFor(reply.target.avatarId),
        senderLabel,
        senderIsBot: true,
        senderAvatarId: reply.target.avatarId,
        text: message.content,
        createdAt: message.createdAt,
        contactId: item.contactId,
      });
    }
  }
}

/**
 * 群聊里人类发了一句：原文只记一次，然后广播给群里所有像。
 */
async function handleGroupSend(input: {
  res: ServerResponse;
  identity: RequestIdentity;
  actorParticipant: string;
  conversationId: string;
  text: string;
  clientId: string | null;
}): Promise<void> {
  const { res, identity, actorParticipant, conversationId, text, clientId } = input;
  const logged = chatlog.appendMessage({
    ...(clientId ? { id: clientId } : {}),
    conversationId,
    senderId: actorParticipant,
    content: text,
    type: "text",
  });
  lastUserTypingAtByContact.delete(identity.contactId);
  json(res, 202, { ok: true });

  // 群里主是普通成员：用会话里的名字（登录名 / 昵称），不把一对一里的「你」带进群。
  const speakerLabel = conversationParticipantNames(conversationId).get(actorParticipant)
    ?? getContact(identity.contactId)?.displayName
    ?? identity.displayName;
  lastUserTextByContact.set(identity.contactId, text);
  enqueueGroupBroadcast({
    conversationId,
    messageId: logged.id,
    senderParticipantId: actorParticipant,
    senderLabel: speakerLabel,
    senderIsBot: false,
    senderAvatarId: null,
    text,
    createdAt: logged.createdAt,
    contactId: identity.contactId,
  });
}


// ---------------------------------------------------------------- 照见

/**
 * 语料只读一次。找不到就静默关闭照见功能 ——
 * 宁可没有镜子，也不要给一个错的镜子。
 */
let corpusCache: string[] | null = null;
function loadCorpus(): string[] {
  if (corpusCache) return corpusCache;
  const path = process.env["MIRA_CORPUS"] ?? join(PROJECT_ROOT, "mira", "corpus.jsonl");
  if (!existsSync(path)) {
    corpusCache = [];
    return corpusCache;
  }
  const out: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj["type"] !== "user/message") continue;
      const c = (obj["data"] as Record<string, unknown> | undefined)?.["content"];
      const t = Array.isArray(c)
        ? c.map((x) => String((x as Record<string, unknown>)["text"] ?? "")).join("").trim()
        : "";
      if (t && !t.startsWith("Current runtime context")) out.push(t);
    } catch (error) {
      logWarn("server/qq-message-parse", error);
      /* 跳过坏行 */
    }
  }
  corpusCache = out;
  return out;
}

/** 最近 n 条用户消息（从会话历史里取） */
function recentUserMessages(n: number): string[] {
  const out: string[] = [];
  for (const turn of session.recentTurns(n * 2)) {
    if (turn.role === "user") out.push(messageText(turn));
  }
  return out.slice(-n);
}

/**
 * Mira 档案 —— 启动时用本地语料建一次。
 *
 * ★ 没有语料就没有镜子。宁可没有，也不要给一个错的镜子（沿用 /api/mirror 的原则）。
 */
type MiraState =
  | { ready: true; profile: ReturnType<typeof buildMiraProfile>; facet: string }
  | { ready: false; reason: string };

let miraState: MiraState | null = null;

function loadMira(): MiraState {
  if (miraState) return miraState;
  const corpus = loadCorpus();
  if (corpus.length < 30) {
    miraState = {
      ready: false,
      reason: `语料不够（${corpus.length} 条，至少 30 条）。把对话记录放到 mira/corpus.jsonl。`,
    };
    return miraState;
  }
  const styled: StyledMessage[] = corpus.map((content) => ({ role: "user" as const, content }));
  const profile = buildMiraProfile(styled, "all", 10);
  miraState = { ready: true, profile, facet: "all" };
  return miraState;
}

/**
 * 用户最后一次敲键盘的时间。
 *
 * ★ 为什么放在服务端而不是前端自己等：
 *   她"在不在打字"要影响**回复时机**。前端只知道自己的状态，
 *   而决定何时发送的是服务端。所以前端只发心跳，等待由这边做。
 */
const lastUserTypingAtByContact = new Map<string, number>();

/**
 * 最近一次失败。
 *
 * ★ 之前错误只走 SSE 的 problem 事件，而前端改成轮询后
 *   就没有任何通道了 —— 失败既不显示也不打日志，
 *   表现为"发了消息她没回，什么都不知道"。
 *   现在存下来给轮询取走，同时打 stderr。
 */
function reportProblem(message: string): void {
  // 相同错误 60 秒内只对外报告一次（底层明细在 errors.log 仍逐条记录，不留痕）；
  // lastProblem 时间仍刷新，状态面板的"最近问题"保持准确。
  const now = Date.now();
  const duplicate = lastProblem !== null && lastProblem.message === message && now - lastProblem.at < 60_000;
  lastProblem = { message, at: now };
  if (duplicate) return;
  console.error(`[pygmalion] 出错：${message}`);
  logError("server/problem", new Error(message));
}

/** 每个联系人最近那句话（用于判断"是不是还没说完"）。 */
const lastUserTextByContact = new Map<string, string>();

async function waitForUserToStopTyping(contactId: string = HOST_CONTACT_ID): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const lastAt = lastUserTypingAtByContact.get(contactId) ?? 0;
    const idleFor = Date.now() - lastAt;
    // 从没打过字，或已经停手，或等太久了
    if (lastAt === 0 || idleFor >= TYPING_IDLE_MS) return;
    if (Date.now() - startedAt >= TYPING_GRACE_MS) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}


// ---------------------------------------------------------------- 认证
/**
 * 令牌认证。
 *
 * ★ 只要进程能被别人访问到，就必须有这一层：
 *   /api/history 会返回**全部**聊天记录，/api/send 会花你的 API 额度。
 *   没有认证就上公网 = 把这两样都送给任何人。
 *
 * 用法：
 *   PYGMALION_TOKEN=<随机串> pnpm web
 *   手机打开 http://<地址>/?t=<随机串>  →  种下 cookie，之后正常访问
 *
 * 没设 PYGMALION_TOKEN 时不启用（本地开发、冒烟测试）。
 */
/**
 * 从 .env 文件读凭据。
 *
 * ★ 为什么读文件而不是只读环境变量：
 *   环境变量是容器**创建时**注入的，改 .env 必须重建容器，
 *   改密码还得停一下服务 —— 这不该是改个密码的代价。
 *
 *   把 .env 以只读方式挂进容器（docker-compose 里已配），
 *   每次登录现读文件：编辑 .env 立刻生效，不用重建、不用重启。
 *
 *   挂了文件但读不到时，退回环境变量（本地开发 / 没有挂载的情况）。
 */
function readEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    let value = t.slice(eq + 1).trim();
    // 去掉包裹的引号，否则引号会成为密码的一部分
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[t.slice(0, eq).trim()] = value;
  }
  return out;
}

const AUTH_FILE = process.env["PYGMALION_AUTH_FILE"] ?? "";

function liveCredentials(): { user: string; password: string } {
  if (AUTH_FILE) {
    const fromFile = readEnvFile(AUTH_FILE);
    if (fromFile["PYGMALION_USER"]) {
      return {
        user: fromFile["PYGMALION_USER"] ?? "",
        password: fromFile["PYGMALION_PASSWORD"] ?? "",
      };
    }
  }
  return {
    user: process.env["PYGMALION_USER"] ?? "",
    password: process.env["PYGMALION_PASSWORD"] ?? "",
  };
}

/** 首次启动时把 .env 的一次性 host 凭据写进 web_accounts；之后登录只认数据库。 */
function bootstrapHostWebAccount(): void {
  const existing = getWebAccountByContact(HOST_CONTACT_ID);
  if (existing) {
    const creds = liveCredentials();
    if (
      creds.user && creds.password &&
      (creds.user !== existing.username || !verifyPassword(creds.password, existing.passwordHash))
    ) {
      console.warn(
        `[pygmalion] .env 的 host 凭据和数据库里的 ${existing.username} 不一致；` +
        "登录以数据库为准。要改密码用 `pnpm account set-password`。",
      );
    }
    return;
  }
  const creds = liveCredentials();
  if (!creds.user || !creds.password) return;
  try {
    provisionHostWebAccount({ username: creds.user, password: creds.password });
    console.log(`[pygmalion] 已把 host 网页账号写入数据库：${creds.user}（之后 .env 凭据不再用于登录）`);
  } catch (error) {
    console.error(`[pygmalion] host 网页账号初始化失败：${(error as Error).message}`);
  }
}

bootstrapHostWebAccount();

const AUTH = new Auth({
  token: process.env["PYGMALION_TOKEN"],
  accounts: {
    findByUsername: (username) => getWebAccountByUsername(username),
    findById: (id) => getWebAccountById(id),
    count: countWebAccounts,
  },
});
AUTH.prune();

/**
 * MiniMax 的配置跟着认证一样，从运行时挂载的 .env 兜底读取。
 *
 * Docker 的 env_file 只在容器创建时注入；改了 .env 只 restart 不会刷新
 * process.env。认证密码已经走文件读取，语音 key 不应该反而要求重建容器。
 */
function loadVoiceEnvFromFile(): void {
  if (!AUTH_FILE) return;
  const fromFile = readEnvFile(AUTH_FILE);
  for (const key of ["MINIMAX_API_KEY", "MINIMAX_BASE_URL", "MINIMAX_TTS_MODEL"]) {
    const value = fromFile[key]?.trim();
    if (value) process.env[key] = value;
  }
}
loadVoiceEnvFromFile();


/**
 * 服务是不是只绑在本机。
 *
 * ★ 本地开发不该被令牌挡住：绑在 127.0.0.1 时外部根本连不上，
 *   要令牌纯属自找麻烦（实测：本地打开直接看到一串 JSON 报错）。
 *   一旦对外绑定（0.0.0.0 / 具体网卡），令牌就是必须的。
 */
const LOOPBACK_ONLY = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(HOST);

if (!LOOPBACK_ONLY && !AUTH.required) {
  console.error("");
  console.error("  ✗ 拒绝启动：对外绑定（PYGMALION_HOST=" + HOST + "）但没有配置认证。");
  console.error("    没有认证，任何知道地址的人都能读你的全部聊天记录、花你的 API 额度。");
  console.error("    设置 PYGMALION_USER + PYGMALION_PASSWORD（推荐），或 PYGMALION_TOKEN。");
  console.error("");
  process.exit(1);
}
const COOKIE_NAME = "pyg";

function readCookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/** 把请求身份写进 AsyncLocalStorage；所有路由都从这里取当前联系人。 */
function setRequestIdentity(identity: RequestIdentity): RequestIdentity {
  const store = requestScope.getStore();
  if (store) store.identity = identity;
  return identity;
}

function hostIdentity(): RequestIdentity {
  const account = getWebAccountByContact(HOST_CONTACT_ID);
  const contact = getContact(HOST_CONTACT_ID);
  return {
    accountId: account?.id ?? null,
    username: account?.username ?? "host",
    role: "host",
    contactId: HOST_CONTACT_ID,
    displayName: contact?.displayName ?? "你",
  };
}

function identityFromAuthSession(session: AuthSession): RequestIdentity | null {
  // 静态令牌 / 旧单账号会话没有 accountId：只映射成 host。
  if (!session.accountId && !session.contactId) return hostIdentity();
  const account = session.accountId ? getWebAccountById(session.accountId) : null;
  if (session.accountId && !account) return null;
  const contact = getContact(account?.contactId ?? session.contactId ?? HOST_CONTACT_ID);
  if (!contact) return null;
  return {
    accountId: account?.id ?? session.accountId ?? null,
    username: account?.username ?? session.user,
    role: contact.role,
    contactId: contact.id,
    displayName: contact.displayName,
  };
}

function currentIdentity(): RequestIdentity {
  return requestScope.getStore()?.identity ?? hostIdentity();
}

function currentContactId(): string {
  return currentIdentity().contactId;
}

function requireHost(res: ServerResponse): boolean {
  if (currentIdentity().role === "host") return true;
  json(res, 403, { error: "只有 host 可以修改人格、像或账号设置" });
  return false;
}

function publicWebAccount(account: WebAccount): Record<string, unknown> {
  const contact = getContact(account.contactId);
  return {
    id: account.id,
    username: account.username,
    contactId: account.contactId,
    role: account.role,
    displayName: contact?.displayName ?? account.username,
    disabled: account.disabled,
    createdAt: account.createdAt,
  };
}

/** 当前请求对应的联系人聊天账号（host=chen；guest=该联系人第一个渠道账号）。 */
function userParticipantForContact(contactId: string): string | null {
  return accountForContact(contactId)?.participantId ?? null;
}

/** 返回身份表示已放行；返回 null 表示已经回了 401/登录页。 */
function guard(req: IncomingMessage, res: ServerResponse, url: URL): RequestIdentity | null {
  if (!AUTH.required) return setRequestIdentity(hostIdentity());

  // 1) 静态令牌链接（给命令行 / 临时分享用）：种 cookie 后跳到干净地址
  const fromQuery = url.searchParams.get("t");
  if (fromQuery && AUTH.verify(fromQuery) && AUTH.resolve(fromQuery)?.user === "token") {
    res.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${fromQuery}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
    );
    // ★ 只摘掉令牌本身，其余参数（如 ?m=mira 的镜子房间）要保留
    url.searchParams.delete("t");
    const qs = url.searchParams.toString();
    res.writeHead(302, { Location: (url.pathname || "/") + (qs ? `?${qs}` : "") });
    res.end();
    return null;
  }

  // 2) 会话 cookie
  const cookieSession = AUTH.resolve(readCookie(req, COOKIE_NAME));
  if (cookieSession) {
    const identity = identityFromAuthSession(cookieSession);
    if (identity) return setRequestIdentity(identity);
  }

  // 3) 命令行 / 客户端用 Bearer
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const bearerSession = AUTH.resolve(bearer);
  if (bearerSession) {
    const identity = identityFromAuthSession(bearerSession);
    if (identity) return setRequestIdentity(identity);
  }

  // 给一个能输令牌的页面。直接甩 JSON 只会让人一脸问号。
  const wantsHtml = (req.headers.accept ?? "").includes("text/html");
  if (wantsHtml) {
    // 用户名 + 密码登录（也兼容直接贴静态令牌）
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0b0b0d;color:#e8e8e8;font:15px/1.7 -apple-system,system-ui,sans-serif}
  form{width:min(380px,88vw)}
  h1{font-size:17px;font-weight:500;margin:0 0 22px}
  label{display:block;font-size:12px;color:#888;margin:14px 0 6px}
  input{width:100%;padding:12px;border-radius:10px;border:1px solid #2b2b30;
        background:#151518;color:#eee;font-size:16px}
  input:focus{outline:none;border-color:#6c5ce7}
  button{margin-top:22px;width:100%;padding:13px;border-radius:10px;border:0;
         background:#6c5ce7;color:#fff;font-size:15px;font-weight:500}
  button:disabled{opacity:.5}
  #err{color:#e06c75;font-size:13px;margin-top:12px;min-height:20px}
</style></head><body>
<form id="f">
  <h1>登录</h1>
  <label>用户名</label>
  <input id="u" autocomplete="username" autocapitalize="none">
  <label>密码</label>
  <input id="p" type="password" autocomplete="current-password">
  <button id="b" type="submit">进入</button>
  <div id="err"></div>
</form>
<script>
document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const b = document.getElementById("b");
  const err = document.getElementById("err");
  b.disabled = true; err.textContent = "";
  try {
    const r = await fetch("api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user: document.getElementById("u").value,
        password: document.getElementById("p").value,
      }),
    });
    if (r.ok) { location.href = "./"; return; }
    err.textContent = "用户名或密码不对";
  } catch (error) {
    logWarn("server/login-ui", error);
    err.textContent = "连不上服务器";
  }
  b.disabled = false;
});
</script>
</body></html>`;
    res.writeHead(401, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
    return null;
  }

  json(res, 401, { error: "未认证" });
  return null;
}

const activeRequests = new Set<Promise<void>>();
const server = createServer((req, res) => {
  requestScope.run({ identity: null }, () => {
    const request = handleRequest(req, res).catch((error: unknown) => {
      reportProblem(error instanceof Error ? error.message : "请求失败");
      if (!res.headersSent) json(res, 503, { error: "请求未完成，请检查服务状态；记忆写入不能视为成功" });
      else if (!res.writableEnded) res.end();
    });
    activeRequests.add(request);
    void request.then(() => activeRequests.delete(request), () => activeRequests.delete(request));
  });
});

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (shuttingDown) {
    json(res, 503, { error: "服务正在退出，请稍后重试" });
    return;
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  // 健康检查放在认证之前，方便容器和反代探活
  if (url.pathname === "/healthz") {
    json(res, 200, { ok: true, persona: PERSONA_ID, auth: AUTH.mode, accounts: countWebAccounts() });
    return;
  }

  // 登录：用用户名密码换会话令牌
  if (req.method === "POST" && url.pathname === "/api/login") {
    await (async () => {
    const raw = await readBody(req);
    let user = "";
    let password = "";
    try {
      const body = JSON.parse(raw) as { user?: unknown; password?: unknown };
      user = String(body.user ?? "");
      password = String(body.password ?? "");
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }

    const ip = req.socket.remoteAddress ?? "unknown";
    const session = AUTH.login(ip, user, password);
    if (!session) {
      // 不区分"用户名错"和"密码错"，也不提限速 —— 不泄露信息
      json(res, 401, { error: "用户名或密码不对" });
      return;
    }
    res.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${session.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
    );
    json(res, 200, { ok: true });
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/logout") {
    AUTH.logout(readCookie(req, COOKIE_NAME));
    res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`);
    json(res, 200, { ok: true });
    return;
  }

  // ★ 认证必须在任何路由之前；guard 同时把请求身份写进 requestScope。
  if (!guard(req, res, url)) return;

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    serveHtml(req, res, indexHtml());
    return;
  }

  if (req.method === "GET" && (url.pathname === "/settings" || url.pathname === "/settings.html")) {
    serveHtml(req, res, settingsHtml());
    return;
  }

  // /api/stream（SSE）已删除：Cloudflare 隧道会缓冲 event-stream，
  // 公网一个字节都不流。前端改轮询后它就是死代码。

  // 主动搭话的检查曾经挂在 SSE 连接上；现在由定时器按需触发（见文件末尾）。
  if (req.method === "GET" && url.pathname === "/api/mirror") {
    if (currentIdentity().role !== "host") {
      json(res, 403, { error: "镜子房间只对 host 开放" });
      return;
    }
    const latest = recentUserMessages(1)[0] ?? "";
    const line = shouldMirror(latest)
      ? mirrorLine(recentUserMessages(8), loadCorpus())
      : null;
    json(res, 200, { line });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/typing") {
    // 心跳：前端每次输入都打一下，服务端据此判断"他还在打"
    lastUserTypingAtByContact.set(currentContactId(), Date.now());
    json(res, 200, { ok: true });
    return;
  }

  // 图片文件：聊天库里的 image 消息内容形如 "uploads/<name>"
  if (req.method === "GET" && url.pathname.startsWith("/uploads/")) {
    const name = url.pathname.slice("/uploads/".length);
    // 只允许纯文件名，杜绝路径穿越
    if (!name || name.includes("/") || name.includes("..") || name.includes("\\")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404");
      return;
    }
    const file = join(UPLOADS_DIR, name);
    if (!existsSync(file)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404");
      return;
    }
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    const mime =
      ext === "png" ? "image/png"
      : ext === "gif" ? "image/gif"
      : ext === "webp" ? "image/webp"
      : "image/jpeg";
    const buf = readFileSync(file);
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": buf.length,
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    res.end(buf);
    return;
  }

  // 她重绘的记忆图：回想接口产出 gen/<name>
  if (req.method === "GET" && url.pathname.startsWith("/gen/")) {
    const name = url.pathname.slice("/gen/".length);
    if (!name || name.includes("/") || name.includes("..") || name.includes("\\")) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404");
      return;
    }
    const file = join(GEN_DIR, name);
    if (!existsSync(file)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404");
      return;
    }
    const buf = readFileSync(file);
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": buf.length,
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    res.end(buf);
    return;
  }

  // ★ 回想一张图（docs/feature-image-memory.md §5）：
  //   按聊天消息 id 找到图像记忆 → 聚合存活概念 → 文生图重绘 → 语义相似度（不代表细节保真）。
  //   没配 GEN_* 时只有文字回想；生成失败同理。
  if (req.method === "POST" && url.pathname === "/api/recall-image") {
    // ★ 按消息所在会话解析像（不依赖全局"当前像"）：会话是哪个像的，
    //   回忆的就是那个像的记忆。
    let messageId = "";
    try {
      const body = JSON.parse(await readBody(req)) as { messageId?: unknown };
      messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    if (!messageId) {
      json(res, 400, { error: "缺 messageId" });
      return;
    }
    const recallMessage = chatlog.getMessage(messageId);
    const recallAvatarId =
      (recallMessage ? avatarIdForConversation(recallMessage.conversationId) : null)
      ?? (recallMessage ? avatarIdForBotChatParticipant(recallMessage.senderId) : null)
      ?? avatarIdFromRequest(url)
      ?? defaultTaskTarget.avatarId;
    const recallAvatar = getAvatar(recallAvatarId) ?? avatarFromRequest(url);
    const recallSession = sessionFor(recallAvatar.currentPersona, recallAvatar.id);
    const recallMemory = recallSession.memory;
    const recallOptions = {
      scopeId: avatarMemoryScope(recallAvatar.id),
      includeLegacy: currentIdentity().role === "host",
    };
    await recallSession.ready();
    await recallMemory.refresh();
    await (async () => {
      const imageId = recallMemory.findImageByMessageId(messageId, recallOptions);
      if (!imageId) {
        json(res, 404, { error: "这张图没有对应的记忆（可能是在图像记忆上线之前发的）" });
        return;
      }
      const { main, details, meta, elements } = recallMemory.recallImage(imageId, recallOptions);
      if (!main) {
        json(res, 404, { error: "她记不起这张图了（太久没提，记忆已经归档）" });
        return;
      }

      const prompt = buildRecallPrompt(main.text, details, meta);
      let genPath: string | null = null;
      let fidelity: number | null = null;
      const gen = readGenConfig();
      if (gen) {
        const out = await generateImage(gen, prompt);
        if (out?.b64) {
          mkdirSync(GEN_DIR, { recursive: true });
          const fileName = `${randomUUID()}.png`;
          writeFileSync(join(GEN_DIR, fileName), Buffer.from(out.b64, "base64"));
          genPath = `gen/${fileName}`;
          // Semantic similarity only; this is not evidence of visual reconstruction fidelity.
          const vImage = recallMemory.imageVector(imageId, recallOptions);
          if (vImage) {
            try {
              const vGen = await recallMemory.embedImageForMemory(
                `data:image/png;base64,${out.b64}`,
              );
              if (vGen) fidelity = Math.max(0, cosine(vImage, vGen));
            } catch (error) {
              logWarn("server/image-fidelity", error);
              fidelity = null;
            }
          }
        }
      }

      // 联觉：她想起这张图时，顺带想起的相关事实
      const links = ((await recallMemory.recallAssociations([imageId], recallOptions)).get(imageId) ?? [])
        .filter((l) => l.kind === "fact")
        .map((l) => ({ text: l.text, strength: Number(l.strength.toFixed(3)) }));

      const activationCount = await recallMemory.recordActivation({
        turnId: `image-recall:${randomUUID()}`, ids: [imageId], now: new Date(), mode: "recalled", ...recallOptions,
      });
      json(res, 200, {
        caption: main.text,
        details,
        meta,
        links,
        elements,
        recallCount: (main.accessCount ?? 0) + activationCount,
        prompt,
        fidelity: fidelity === null ? null : Number(fidelity.toFixed(3)),
        image: genPath,
      });
    })();
    return;
  }

  // ★ 图查要素（docs/feature-image-memory.md §11.3）：
  //   给一张图（image dataUrl，或已有图片消息的 messageId）→ 检测要素 →
  //   与库里全部要素行比余弦 → 返回"哪张照片、哪个要素、相似度"。
  if (req.method === "POST" && url.pathname === "/api/find-similar") {
    // ★ 按会话解析像（不依赖全局"当前像"）：搜索范围属于这条会话的像。
    const searchConvParam = (url.searchParams.get("conv") ?? "").trim();
    const searchAvatar = avatarFromRequest(url, searchConvParam);
    const searchAvatarId = searchAvatar.id;
    const searchSession = sessionFor(searchAvatar.currentPersona, searchAvatar.id);
    const searchMemory = searchSession.memory;
    const searchConversationId = searchConvParam || convIdFor(searchAvatar.id);
    const searchOptions = {
      scopeId: avatarMemoryScope(searchAvatar.id),
      includeLegacy: currentIdentity().role === "host",
    };
    const searchParticipant = userParticipantForContact(currentContactId());
    await searchSession.ready();
    await searchMemory.refresh();
    await (async () => {
      let b64 = "";
      let mime = "image/jpeg";
      try {
        const body = JSON.parse(await readBody(req)) as {
          messageId?: unknown;
          image?: unknown;
        };
        if (typeof body.messageId === "string" && body.messageId.trim()) {
          const msg = chatlog.getMessage(body.messageId.trim());
          if (!msg || msg.type !== "image" || msg.conversationId !== searchConversationId || msg.senderId !== searchParticipant) {
            json(res, 404, { error: "没有这条图片消息" });
            return;
          }
          const file = join(dataRoot(), msg.content); // content = "uploads/<name>"
          if (!existsSync(file)) {
            json(res, 404, { error: "图片文件不在了" });
            return;
          }
          b64 = readFileSync(file).toString("base64");
          const ext = msg.content.split(".").pop() ?? "";
          mime = imageMime(ext) ?? "image/jpeg";
        } else if (body.image && typeof body.image === "object") {
          const parsed = parseImage(body.image as { dataUrl?: unknown; name?: unknown });
          if (!parsed) {
            json(res, 400, { error: "图片无效或超过 12MB" });
            return;
          }
          b64 = parsed.dataUrl.slice(parsed.dataUrl.indexOf(";base64,") + 8);
          mime = parsed.mime;
        } else {
          json(res, 400, { error: "缺 messageId 或 image" });
          return;
        }
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }

      const visionCfg = readVisionConfig() ?? llm;
      const queried = await encodeImageElements(
        visionCfg,
        b64,
        mime,
        (images) => searchMemory.embedImages(images),
      );
      if (queried.length === 0) {
        json(res, 200, { matches: [], queriedElements: 0 });
        return;
      }

      const seen = new Set<string>();
      const matches: Array<{ imageId: string; caption: string; label: string; sim: number }> = [];
      for (const el of queried) {
        for (const m of await searchMemory.searchElements(el.vec, 5, undefined, searchOptions)) {
          if (seen.has(m.imageId)) continue;
          seen.add(m.imageId);
          matches.push({
            imageId: m.imageId,
            caption: m.caption,
            label: m.label,
            sim: Number(m.sim.toFixed(3)),
          });
        }
      }
      matches.sort((a, b) => b.sim - a.sim);
      json(res, 200, { matches: matches.slice(0, 5), queriedElements: queried.length });
    })();
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/history") {
    // ★ 界面显示**全部**历史；但她只看到窗口内的那些（HISTORY_REPLAY）。
    //   这是两件事，不要混。
    //   conv=mirror 取镜子的会话；conv=<会话id> 取本人是成员的任意会话
    //   （群聊 / 直聊）；不带 conv 时取当前像的直聊。
    const target = resolveReadConversation(url, currentIdentity(), avatarIdFromRequest(url) ?? "");
    if (!target.ok) {
      json(res, target.status, { error: target.error });
      return;
    }
    const limitRaw = Number(url.searchParams.get("limit") ?? 50);
    const beforeRaw = url.searchParams.get("before");
    const beforeSeqRaw = url.searchParams.get("beforeSeq");
    json(res, 200, {
      messages: chatHistory(
        target,
        Number.isFinite(limitRaw) ? limitRaw : 50,
        beforeRaw !== null ? Number(beforeRaw) : undefined,
        beforeSeqRaw !== null ? Number(beforeSeqRaw) : undefined,
      ),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/since") {
    // ★ 轮询取新消息。
    //   为什么不用 SSE：Cloudflare 隧道会把 text/event-stream 缓冲住，
    //   本地正常、公网一个字节都不流（实测）。轮询任何代理都能过。
    //   ★ 游标优先用 afterSeq（写入序，严格单调，同毫秒也不漏不重）；
    //   after 是旧客户端的回退。
    const target = resolveReadConversation(url, currentIdentity(), avatarIdFromRequest(url) ?? "");
    if (!target.ok) {
      json(res, target.status, { error: target.error });
      return;
    }
    const conv = target.conversationId;
    const after = Number(url.searchParams.get("after") ?? 0);
    const afterSeqRaw = url.searchParams.get("afterSeq");
    const afterSeq = afterSeqRaw === null ? 0 : Number(afterSeqRaw);
    // ★ 带 conv 时只看这条会话自己的忙碌状态 —— 不碰全局「当前像」
    //   （聊天软件与像业务独立；看见的"正在输入"必须是这条会话的）。
    let typing: boolean;
    if (target.explicit && !target.mirror) {
      typing = sendingConversations.has(conv) || (queuedTurnsByConversation.get(conv) ?? 0) > 0;
    } else if (target.mirror) {
      typing = sendingContacts.has(currentContactId());
    } else {
      const t = avatarFromRequest(url);
      typing = sendingContacts.has(currentContactId()) ||
        sessionFor(t.currentPersona, t.id).isBusy ||
        (queuedTurnsByContact.get(currentContactId()) ?? 0) > 0;
    }

    json(res, 200, {
      messages: chatSince(target, after, afterSeq),
      typing,
      // 失败要让界面看见，否则"发了没回"变成无声的黑洞
      problem: lastProblem && lastProblem.at > after ? lastProblem : null,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    // ★ 聊天软件与像业务独立：?conv=<会话id> 时，状态属于**那条会话的像**
    //   （按会话成员解析），不跟全局「当前像」走；带 ?persona= 仍可显式指定。
    const stateAvatar = avatarFromRequest(url);
    // ?persona= 指定人格（默认这个像的当前人格）—— 每个人格的状态各自独立
    const pid = url.searchParams.get("persona") ?? stateAvatar.currentPersona;
    const s = sessionFor(pid, stateAvatar.id);
    // ★ 聊天模块纪律（用户定稿）：状态轮询是聊天层的事，**不得**触发像系统
    //   （SurrealDB）。轮询只返回聊天层自己的数据：
    //   - 已初始化 → 配置文件/状态文件算出的轻状态（factCount 走内存缓存）；
    //   - 未初始化 → 同样只给轻状态，记忆等第一条消息的 ready() 才加载。
    //   记忆数据只允许在**用户主动操作**的接口里按需查询（如 /api/forget 校验）。
    if (s.isViewReady) {
      await s.readyView();
      json(res, 200, {
        persona: pid,
        state: s.stateSummary(),
      });
      return;
    }
    json(res, 200, {
      persona: pid,
      state: s.lightStateSummary(),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/me") {
    const identity = currentIdentity();
    json(res, 200, {
      username: identity.username,
      role: identity.role,
      contactId: identity.contactId,
      displayName: identity.displayName,
      accountId: identity.accountId,
      auth: AUTH.mode,
    });
    return;
  }

  // ── 语音：音色库、音色设计/克隆、试听、音色绑定 ──
  if (req.method === "GET" && url.pathname === "/api/voices") {
    if (!requireHost(res)) return;
    const personaId = avatarFromRequest(url).currentPersona;
    const model = defaultVoiceModel();
    json(res, 200, {
      voices: listVoices().map(publicVoice),
      personaId,
      assignedVoiceId: getPersonaVoiceId(personaId),
      providerConfigured: isMiniMaxConfigured(),
      defaultModel: model,
      emotionOptions: emotionOptionsForModel(model),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/voice/current") {
    // ★ 按会话的像解析（?conv=<会话id>）；不带 conv 才用全局当前像。
    //   语音开关也是每个像一份（存后端），前端刷新/轮询读回。
    const voiceAvatar = avatarFromRequest(url);
    const personaId = voiceAvatar.currentPersona;
    const voiceId = getPersonaVoiceId(personaId);
    const voice = voiceId ? getVoice(voiceId) : null;
    json(res, 200, {
      avatarId: voiceAvatar.id,
      personaId,
      voiceId: voice?.id ?? null,
      voiceName: voice?.name ?? null,
      voiceGender: voice?.gender ?? null,
      available: Boolean(voice),
      providerConfigured: isMiniMaxConfigured(),
      enabled: getAvatarVoiceEnabled(voiceAvatar.id),
    });
    return;
  }

  // ★ 语音开关（每个像一份，存后端）：{ enabled: true/false, conv?: 会话id }
  if (req.method === "POST" && url.pathname === "/api/voice/enabled") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const convEnabledParam = typeof body["conv"] === "string" ? body["conv"].trim() : "";
    const explicitEnabledId = typeof body["avatarId"] === "string" ? body["avatarId"].trim() : "";
    const enabledAvatarId =
      avatarIdFromRequest(url, convEnabledParam, explicitEnabledId) ?? defaultTaskTarget.avatarId;
    if (!getAvatar(enabledAvatarId)) {
      json(res, 404, { error: `没有这个像：${enabledAvatarId}` });
      return;
    }
    const enabled = body["enabled"] === true;
    setAvatarVoiceEnabled(enabledAvatarId, enabled);
    json(res, 200, { ok: true, avatarId: enabledAvatarId, enabled });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voices/design") {
    if (!requireHost(res)) return;
    const body = await readJsonBody(req, res);
    if (!body) return;
    const id = typeof body["id"] === "string" ? body["id"].trim() : "";
    const existing = id ? getVoice(id) : null;
    if (id && !existing) {
      json(res, 404, { error: "没有这个音色" });
      return;
    }
    if (existing && existing.source !== "design") {
      json(res, 400, { error: "只有文字设计的音色可以用提示词重新生成" });
      return;
    }
    const name = String(body["name"] ?? existing?.name ?? "").trim().slice(0, 40);
    const gender = String(body["gender"] ?? existing?.gender ?? "female").trim();
    const description = String(body["description"] ?? existing?.description ?? "").trim().slice(0, 1000);
    const previewText =
      String(body["previewText"] ?? "").trim().slice(0, 500) ||
      existing?.previewText ||
      DEFAULT_PREVIEW_TEXT;
    if (!name) {
      json(res, 400, { error: "音色要有个名字" });
      return;
    }
    if (!["female", "male", "neutral"].includes(gender)) {
      json(res, 400, { error: "性别只能是 female / male / neutral" });
      return;
    }
    if (!description) {
      json(res, 400, { error: "要用文字描述声音，才能生成音色" });
      return;
    }
    try {
      const model = existing?.model ?? defaultVoiceModel();
      if (existing) {
        const needsRegenerate = existing.gender !== gender || existing.description !== description;
        if (!needsRegenerate) {
          const updated = updateVoiceDefinition(existing.id, {
            name,
            gender,
            description,
            previewText,
            model,
          });
          json(res, 200, { ok: true, updated: true, regenerated: false, voice: publicVoice(updated ?? existing) });
          return;
        }
        const providerVoiceId = makeProviderVoiceId();
        const designed = await designMiniMaxVoice({
          prompt: buildVoiceDesignPrompt(gender, description),
          previewText,
          providerVoiceId,
        });
        const updated = updateVoiceDefinition(existing.id, {
          name,
          gender,
          description,
          previewText,
          providerVoiceId: designed.voiceId,
          model,
        });
        if (!updated) throw new Error("更新音色记录失败");
        try {
          await deleteMiniMaxVoice(existing.providerVoiceId, "voice_generation");
        } catch (error) {
          logWarn("server/voice-design/delete-old", error);
        }
        json(res, 200, { ok: true, updated: true, regenerated: true, voice: publicVoice(updated) });
        return;
      }
      const providerVoiceId = makeProviderVoiceId();
      const designed = await designMiniMaxVoice({
        prompt: buildVoiceDesignPrompt(gender, description),
        previewText,
        providerVoiceId,
      });
      const record = createVoice({
        id: `v_${randomUUID().replace(/-/g, "")}`,
        name,
        gender,
        source: "design",
        provider: "minimax",
        providerVoiceId: designed.voiceId,
        model,
        description,
        previewText,
        styleJson: "{}",
      });
      json(res, 200, { ok: true, updated: false, regenerated: false, voice: publicVoice(record) });
    } catch (error) {
      sendVoiceError(res, error, "server/voice-design");
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voices/delete") {
    if (!requireHost(res)) return;
    const body = await readJsonBody(req, res);
    if (!body) return;
    const id = String(body["id"] ?? "").trim();
    const record = getVoice(id);
    if (!record) {
      json(res, 404, { error: "没有这个音色" });
      return;
    }
    try {
      await deleteMiniMaxVoice(
        record.providerVoiceId,
        record.source === "clone" ? "voice_cloning" : "voice_generation",
      );
    } catch (error) {
      // 本地记录仍然删掉；MiniMax 侧失败只留痕，避免用户被一个删不掉的音色卡住。
      logWarn("server/voice-delete/provider", error);
    }
    deleteVoice(record.id);
    json(res, 200, { ok: true, deletedId: record.id });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voices/clone") {
    if (!requireHost(res)) return;
    const body = await readJsonBody(req, res);
    if (!body) return;
    const name = String(body["name"] ?? "").trim().slice(0, 40);
    const gender = String(body["gender"] ?? "female").trim();
    const previewText =
      String(body["previewText"] ?? "").trim().slice(0, 500) || DEFAULT_PREVIEW_TEXT;
    const audio = parseAudioUpload(body["sample"]);
    if (!name) {
      json(res, 400, { error: "音色要有个名字" });
      return;
    }
    if (!["female", "male", "neutral"].includes(gender)) {
      json(res, 400, { error: "性别只能是 female / male / neutral" });
      return;
    }
    if (!audio) {
      json(res, 400, {
        error: "样音无效：请上传 10 秒到 5 分钟、20MB 以内的 mp3 / m4a / wav 文件",
      });
      return;
    }
    try {
      const model = defaultVoiceModel();
      const localId = `v_${randomUUID().replace(/-/g, "")}`;
      const providerVoiceId = makeProviderVoiceId();
      const fileId = await uploadMiniMaxSample(audio);
      await cloneMiniMaxVoice({ fileId, providerVoiceId });
      let samplePath: string | null = null;
      try {
        const dir = voiceSamplesRoot();
        mkdirSync(dir, { recursive: true });
        const target = join(dir, `${localId}.${audio.ext}`);
        writeFileSync(target, audio.buffer, { mode: 0o600 });
        samplePath = join("voices", "samples", `${localId}.${audio.ext}`);
      } catch (error) {
        logWarn("server/voice-sample", error);
      }
      const record = createVoice({
        id: localId,
        name,
        gender,
        source: "clone",
        provider: "minimax",
        providerVoiceId,
        model,
        description: "",
        previewText,
        samplePath,
        styleJson: "{}",
      });
      json(res, 200, { ok: true, voice: publicVoice(record) });
    } catch (error) {
      sendVoiceError(res, error, "server/voice-clone");
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voices/style") {
    if (!requireHost(res)) return;
    const body = await readJsonBody(req, res);
    if (!body) return;
    const id = String(body["id"] ?? "").trim();
    const record = getVoice(id);
    if (!record) {
      json(res, 404, { error: "没有这个音色" });
      return;
    }
    let style: VoiceStyle;
    try {
      style = normalizeVoiceStyle(body["style"], record.model);
    } catch (error) {
      logWarn("server/voice-style", error);
      json(res, 400, { error: (error as Error).message });
      return;
    }
    const updated = updateVoiceStyle(id, serializeVoiceStyle(style));
    json(res, 200, { ok: true, voice: updated ? publicVoice(updated) : publicVoice(record) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voices/preview") {
    if (!requireHost(res)) return;
    const body = await readJsonBody(req, res);
    if (!body) return;
    const id = String(body["id"] ?? "").trim();
    const record = getVoice(id);
    if (!record) {
      json(res, 404, { error: "没有这个音色" });
      return;
    }
    try {
      const style = parseVoiceStyle(record.styleJson, record.model);
      const audio = await synthesizeMiniMaxSpeech({
        text: record.previewText.trim() || DEFAULT_PREVIEW_TEXT,
        providerVoiceId: record.providerVoiceId,
        model: record.model,
        style,
      });
      json(res, 200, { ok: true, audio: audioDataUrl(audio), voiceId: record.id });
    } catch (error) {
      sendVoiceError(res, error, "server/voice-preview");
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voices/assign") {
    if (!requireHost(res)) return;
    const body = await readJsonBody(req, res);
    if (!body) return;
    const personaId = String(
      body["personaId"] ?? avatarFromRequest(url).currentPersona,
    ).trim();
    const rawVoiceId = body["voiceId"];
    const voiceId = rawVoiceId == null ? "" : String(rawVoiceId).trim();
    if (!getPersonaRecord(personaId)) {
      json(res, 404, { error: `没有这个人格：${personaId}` });
      return;
    }
    if (voiceId && !getVoice(voiceId)) {
      json(res, 404, { error: "没有这个音色" });
      return;
    }
    setPersonaVoiceId(personaId, voiceId || null);
    json(res, 200, { ok: true, personaId, voiceId: voiceId || null });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/voice/message") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const messageId = String(body["messageId"] ?? "").trim();
    if (!messageId) {
      json(res, 400, { error: "缺少消息 id" });
      return;
    }
    const message = chatlog.getMessage(messageId);
    if (!message) {
      json(res, 404, { error: "没有这条消息" });
      return;
    }
    // ★ 按**消息所在会话**解析像（不依赖全局"当前像"）：
    //   会话里说话的那个 bot 就是这位像，音色取她当前人格绑定的音色。
    const messageAvatarId = avatarIdForConversation(message.conversationId)
      ?? avatarIdForBotChatParticipant(message.senderId);
    if (!messageAvatarId) {
      json(res, 404, { error: "没有这条消息" });
      return;
    }
    if (message.senderId !== botIdFor(messageAvatarId) || message.type !== "text") {
      json(res, 400, { error: "只能朗读她的文字消息" });
      return;
    }
    const messagePersona =
      getAvatar(messageAvatarId)?.currentPersona ?? avatarFromRequest(url).currentPersona;
    const voiceId = getPersonaVoiceId(messagePersona);
    const record = voiceId ? getVoice(voiceId) : null;
    if (!record) {
      json(res, 409, { error: "当前人格还没有绑定音色，请先到设置里选择或创建音色" });
      return;
    }
    try {
      const text = cleanForSpeech(message.content);
      if (!text) {
        json(res, 400, { error: "这条消息没有可朗读的文本" });
        return;
      }
      const style = parseVoiceStyle(record.styleJson, record.model);
      const audio = await synthesizeMiniMaxSpeech({
        text,
        providerVoiceId: record.providerVoiceId,
        model: record.model,
        style,
      });
      json(res, 200, {
        ok: true,
        audio: audioDataUrl(audio),
        voiceId: record.id,
        voiceName: record.name,
      });
    } catch (error) {
      sendVoiceError(res, error, "server/voice-message");
    }
    return;
  }

  // ── 账号管理：只有 host 能看/建/改；不提供公开注册 ──
  if (req.method === "GET" && url.pathname === "/api/accounts") {
    if (!requireHost(res)) return;
    json(res, 200, { accounts: listWebAccounts().map(publicWebAccount) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/accounts") {
    if (!requireHost(res)) return;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    const username = typeof body["username"] === "string" ? body["username"] : "";
    const password = typeof body["password"] === "string" ? body["password"] : "";
    const displayName = typeof body["displayName"] === "string" ? body["displayName"] : undefined;
    const contactId = typeof body["contactId"] === "string" ? body["contactId"] : undefined;
    try {
      const account = provisionGuestWebAccount(chatlog, { username, password, displayName, contactId });
      // 添加真人：顺手建好 host × 这个真人的直聊，双方登录后都能在列表里看到。
      let conversationId: string | null = null;
      try {
        conversationId = ensureHumanDirectConversation(currentIdentity().contactId, account.contactId);
      } catch (error) {
        logError("server/accounts-direct", error);
      }
      json(res, 200, { ok: true, account: publicWebAccount(account), conversationId });
    } catch (error) {
      logError("server/accounts", error);
      json(res, 400, { error: (error as Error).message });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/contacts") {
    if (!requireHost(res)) return;
    json(res, 200, {
      contacts: listContacts().map((contact) => {
        const web = getWebAccountByContact(contact.id);
        return {
          id: contact.id,
          displayName: contact.displayName,
          role: contact.role,
          createdAt: contact.createdAt,
          webAccount: web ? { username: web.username, disabled: web.disabled } : null,
          channels: listChannelAccounts(contact.id).map((account) => ({
            channel: account.channel,
            externalId: account.externalId,
            displayName: account.displayName,
            createdAt: account.createdAt,
          })),
        };
      }),
    });
    return;
  }

  // 把外部渠道账号（目前 QQ 官方 OpenID）显式绑定到已有联系人。
  // 这样管理员可以把一个已经聊过的 QQ 访客，或者一个网页 guest，绑成同一个人。
  if (req.method === "POST" && url.pathname === "/api/contacts/bind-channel") {
    if (!requireHost(res)) return;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    const contactId = typeof body["contactId"] === "string" ? body["contactId"] : "";
    const channel = typeof body["channel"] === "string" ? body["channel"].trim() : "";
    const externalId = typeof body["externalId"] === "string" ? body["externalId"].trim() : "";
    const displayName = typeof body["displayName"] === "string" ? body["displayName"] : undefined;
    if (!/^[a-z0-9_-]{2,20}$/.test(channel) || !externalId) {
      json(res, 400, { error: "缺 channel 或 externalId" });
      return;
    }
    const contact = getContact(contactId);
    if (!contact) {
      json(res, 404, { error: "没有这个联系人" });
      return;
    }
    const existing = channelAccountContact(channel, externalId);
    if (existing && existing.id !== contact.id) {
      json(res, 409, { error: "这个渠道账号已经绑定给另一个联系人" });
      return;
    }
    if (!accountForContact(contact.id)) {
      const participant = chatlog.upsertParticipant({
        handle: `${channel}:${externalId}`,
        displayName: displayName?.trim() || contact.displayName,
        kind: "human",
      });
      bindAccount(participant.id, contact.id, channel);
    }
    bindChannelAccount({ channel, externalId, contactId: contact.id, displayName });
    json(res, 200, { ok: true });
    return;
  }

  // ── 会话列表 / 建群 / 拉人 ────────────────────────────────
  if (req.method === "GET" && url.pathname === "/api/conversations") {
    const identity = currentIdentity();
    try {
      const { conversations, candidates } = listChatConversations(identity);
      json(res, 200, {
        conversations,
        candidates,
        currentAvatarId: defaultTaskTarget.avatarId,
      });
    } catch (error) {
      logError("server/conversations", error);
      json(res, 500, { error: (error as Error).message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/conversations/group") {
    const identity = currentIdentity();
    const selfParticipant = userParticipantForContact(identity.contactId);
    if (!selfParticipant) {
      json(res, 500, { error: "当前登录账号没有可用的聊天身份" });
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    try {
      const titleRaw = typeof body["title"] === "string" ? body["title"].trim().slice(0, 60) : "";
      const avatarIds = uniqueStrings(body["avatarIds"]);
      const contactIds = uniqueStrings(body["contactIds"]);
      if (contactIds.length > 0 && identity.role !== "host") {
        json(res, 403, { error: "只有 host 可以把其他人拉进群" });
        return;
      }
      if (avatarIds.length + contactIds.length === 0) {
        json(res, 400, { error: "群聊至少要拉一个像或一个人" });
        return;
      }
      const avatars = new Map(listAvatars().map((avatar) => [avatar.id, avatar]));
      for (const avatarId of avatarIds) {
        if (!avatars.has(avatarId)) {
          json(res, 400, { error: `没有这个像：${avatarId}` });
          return;
        }
      }
      const contacts = contactIds.map((contactId) => getContact(contactId));
      for (const [index, contact] of contacts.entries()) {
        if (!contact) {
          json(res, 400, { error: `没有这个联系人：${contactIds[index]}` });
          return;
        }
        if (!userParticipantForContact(contact.id)) {
          json(res, 400, { error: `联系人没有可用的聊天身份：${contact.displayName}` });
          return;
        }
      }
      const memberIds = [selfParticipant];
      for (const avatarId of avatarIds) memberIds.push(botIdFor(avatarId));
      for (const contact of contacts) {
        const participantId = contact ? userParticipantForContact(contact.id) : null;
        if (participantId) memberIds.push(participantId);
      }
      const names: string[] = [
        ...avatarIds.map((avatarId) => avatars.get(avatarId)?.name ?? avatarId),
        ...contacts.map((contact) => contact?.displayName ?? ""),
      ].filter((name) => name.length > 0);
      const title = titleRaw || `${names.slice(0, 4).join("、")}${names.length > 4 ? " 等" : ""}`;
      const conversationId = `group:${randomUUID()}`;
      const conversation = chatlog.createConversation({
        id: conversationId,
        title: title || undefined,
        kind: "group",
        members: [...new Set(memberIds)],
      });
      json(res, 200, { ok: true, conversation: conversationViewFor(conversation, selfParticipant) });
    } catch (error) {
      logError("server/group-create", error);
      json(res, 500, { error: (error as Error).message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/conversations/members") {
    const identity = currentIdentity();
    const selfParticipant = userParticipantForContact(identity.contactId);
    if (!selfParticipant) {
      json(res, 500, { error: "当前登录账号没有可用的聊天身份" });
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    try {
      const conversationId = typeof body["conversationId"] === "string" ? body["conversationId"].trim() : "";
      const conversation = chatlog.listConversations().find((item) => item.id === conversationId);
      if (!conversation) {
        json(res, 404, { error: "没有这个会话" });
        return;
      }
      if (conversation.kind !== "group") {
        json(res, 400, { error: "只能在群聊里拉人" });
        return;
      }
      if (!isConversationMember(chatlog, conversation.id, selfParticipant)) {
        json(res, 403, { error: "你不在这个群里" });
        return;
      }
      const avatarIds = uniqueStrings(body["avatarIds"]);
      const contactIds = uniqueStrings(body["contactIds"]);
      if (contactIds.length > 0 && identity.role !== "host") {
        json(res, 403, { error: "只有 host 可以把其他人拉进群" });
        return;
      }
      const avatars = new Map(listAvatars().map((avatar) => [avatar.id, avatar]));
      for (const avatarId of avatarIds) {
        if (!avatars.has(avatarId)) {
          json(res, 400, { error: `没有这个像：${avatarId}` });
          return;
        }
      }
      const contacts = contactIds.map((contactId) => getContact(contactId));
      for (const [index, contact] of contacts.entries()) {
        if (!contact) {
          json(res, 400, { error: `没有这个联系人：${contactIds[index]}` });
          return;
        }
        if (!userParticipantForContact(contact.id)) {
          json(res, 400, { error: `联系人没有可用的聊天身份：${contact.displayName}` });
          return;
        }
      }
      const added: string[] = [];
      for (const avatarId of avatarIds) {
        const participantId = botIdFor(avatarId);
        if (isConversationMember(chatlog, conversation.id, participantId)) continue;
        chatlog.addMember(conversation.id, participantId);
        added.push(avatars.get(avatarId)?.name ?? avatarId);
      }
      for (const contact of contacts) {
        if (!contact) continue;
        const participantId = userParticipantForContact(contact.id);
        if (!participantId) continue;
        if (isConversationMember(chatlog, conversation.id, participantId)) continue;
        chatlog.addMember(conversation.id, participantId);
        added.push(contact.displayName);
      }
      json(res, 200, {
        ok: true,
        added,
        conversation: conversationViewFor(conversation, selfParticipant),
      });
    } catch (error) {
      logError("server/group-members", error);
      json(res, 500, { error: (error as Error).message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/accounts/password") {
    if (!requireHost(res)) return;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    const id = typeof body["id"] === "string" ? body["id"] : "";
    const password = typeof body["password"] === "string" ? body["password"] : "";
    if (password.length < 6) {
      json(res, 400, { error: "密码至少 6 位" });
      return;
    }
    const account = getWebAccountById(id);
    if (!account) {
      json(res, 404, { error: "没有这个账号" });
      return;
    }
    setWebAccountPassword(account.id, hashPassword(password));
    AUTH.revokeAccount(account.id);
    json(res, 200, { ok: true, relogin: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/accounts/disable") {
    if (!requireHost(res)) return;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    const id = typeof body["id"] === "string" ? body["id"] : "";
    const disabled = body["disabled"] === true;
    const account = getWebAccountById(id);
    if (!account) {
      json(res, 404, { error: "没有这个账号" });
      return;
    }
    if (account.role === "host") {
      json(res, 400, { error: "host 账号不能在网页里禁用" });
      return;
    }
    setWebAccountDisabled(account.id, disabled);
    if (disabled) AUTH.revokeAccount(account.id);
    json(res, 200, { ok: true, account: publicWebAccount(getWebAccountById(account.id) ?? account) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/personas") {
    // ★ 人格是数据：前端从这里拿人格列表（含"设定摘要"），不写死任何 id
    syncAllFromDisk();
    const active = listPersonas().find((r) => r.active === 1)?.id ?? null;
    json(res, 200, {
      active,
      personas: listPersonas().map((r) => personaDetails(r)),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/personas/create") {
    if (!requireHost(res)) return;
    // ★ 在本像内新增人格：随机生成，加入当前像并切换过去 ——
    //   记忆/状态/聊天记录保持连贯，只有"她是谁"换成新人设。
    await (async () => {
      const raw = await readBody(req);
      let name = "";
      let avatarId = "";
      try {
        const body = JSON.parse(raw) as { name?: unknown; avatarId?: unknown };
        name = String(body.name ?? "").trim().slice(0, 32);
        avatarId = typeof body.avatarId === "string" ? body.avatarId.trim() : "";
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      try {
        const targetAvatar =
          avatarId
            ? getAvatar(avatarId)
            : avatarFromRequest(url);
        if (!targetAvatar) {
          json(res, 404, { error: `没有这个像：${avatarId}` });
          return;
        }
        const slugBase = name
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "");
        const base = slugBase || "p";
        let id = base;
        let n = 2;
        while (getPersonaRecord(id)) id = `${base}-${n++}`;
        const seed = Math.floor(Math.random() * 2 ** 31);
        const { config, markdown } = generatePersona({ id, seed });
        if (name) config.displayName = name;   // 用户给了名字就用它当人设名
        const dir = personaDir(id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
        writeFileSync(join(dir, "persona.md"), markdown, "utf8");
        syncPersonaFromDisk(id);
        try {
          addPersonaToAvatar(targetAvatar.id, id);
        } catch (error) {
          json(res, 409, { error: (error as Error).message });
          return;
        }
        setAvatarCurrent(targetAvatar.id, id);
        // ★ 只有"后台任务默认像"换人格时才动默认会话；其它像只作废旧会话
        //   （没有全局当前像，不再用"是不是当前像"来分叉）。
        if (targetAvatar.id === defaultTaskTarget.avatarId) {
          swapSessionTo(targetAvatar.id, id, targetAvatar.name);
        } else {
          invalidateSessionsFor(targetAvatar.id, id);
        }
        console.log(`[pygmalion] 像「${targetAvatar.name}」新增人格 ${id}（记忆连贯）`);
        json(res, 200, { ok: true, persona: personaDetails(getPersonaRecord(id)!) });
      } catch (error) {
        logError("server/api", error);
        json(res, 400, { error: (error as Error).message });
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/personas/custom") {
    if (!requireHost(res)) return;
    // ★ 自定义人设：用户自己选名字/标签/作息/性格分/情绪基线/描述。
    await (async () => {
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      const name = String(body.name ?? "").trim().slice(0, 32);
      if (!name) {
        json(res, 400, { error: "要有个名字" });
        return;
      }
      try {
        const slugBase = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
        const base = slugBase || "p";
        let id = base;
        let n = 2;
        while (getPersonaRecord(id) || getAvatar(id)) id = `${base}-${n++}`;

        const clampT = (v: unknown, d: number) => {
          const num = Number(v);
          return Number.isFinite(num) ? Math.max(0, Math.min(100, Math.round(num))) : d;
        };
        const rawTraits = (body.traits ?? {}) as Record<string, unknown>;
        let traits = {
          extraversion: clampT(rawTraits.extraversion, 50),
          openness: clampT(rawTraits.openness, 50),
          agreeableness: clampT(rawTraits.agreeableness, 50),
          conscientiousness: clampT(rawTraits.conscientiousness, 50),
        };
        const chronotype =
          body.chronotype === "night" ? ("night" as const) : ("morning" as const);
        const moodRaw = Number(body.moodBaseline);
        const moodBaseline = Number.isFinite(moodRaw)
          ? Math.max(-1, Math.min(1, moodRaw))
          : 0.1;
        let typeLabel = String(body.typeLabel ?? "").trim().slice(0, 16) || undefined;

        // ★ MBTI 与大五联动：给了四字母就按对应关系定分数，不允许两者打架
        //   （E 人外向性不可能为 0 —— 字母 → 典型分 67/33，标签固定为该字母）。
        const mbti = typeof body.mbti === "string" ? body.mbti.trim().toUpperCase() : "";
        if (mbti) {
          const fromLetters = mbtiToTraits(mbti);
          if (!fromLetters) {
            json(res, 400, {
              error: `不是合法的四字母：${mbti}（每位只能是对应维度的字母：E/I、N/S、F/T、J/P）`,
            });
            return;
          }
          traits = fromLetters;
          typeLabel = mbti;
        } else if (!typeLabel) {
          // 没点 MBTI 也没写标签：按滑杆分数推四字母（同一张对应表）
          typeLabel = typeLabelOf(traits);
        }

        const config = {
          id,
          displayName: name,
          traits,
          typeLabel,
          chronotype,
          chronotypeDrift: 0,
          moodBaseline,
          createdAt: new Date().toISOString(),
          generatedBy: "custom",
        };
        const description = String(body.description ?? "").trim();
        const markdown = description || renderPersonaMarkdown(config);

        const dir = personaDir(id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
        writeFileSync(join(dir, "persona.md"), markdown, "utf8");
        syncPersonaFromDisk(id);

        if (body.asAvatar === true) {
          // 存为全新像：独立人格 + 独立记忆（不写"全局当前像"）
          createAvatarRow(id, name, [id], id);
          swapSessionTo(id, id, name);
          console.log(`[pygmalion] 自定义新像「${name}」（${id}）`);
        } else {
          const avatarId = typeof body.avatarId === "string" ? body.avatarId.trim() : "";
          const targetAvatar = avatarId ? getAvatar(avatarId) : avatarFromRequest(url);
          if (!targetAvatar) {
            json(res, 404, { error: `没有这个像：${avatarId}` });
            return;
          }
          // 加进指定像：记忆保持连贯；人格专属于像 → 冲突 409
          try {
            addPersonaToAvatar(targetAvatar.id, id);
          } catch (error) {
            json(res, 409, { error: (error as Error).message });
            return;
          }
          setAvatarCurrent(targetAvatar.id, id);
          if (targetAvatar.id === defaultTaskTarget.avatarId) {
            swapSessionTo(targetAvatar.id, id, targetAvatar.name);
          } else {
            invalidateSessionsFor(targetAvatar.id, id);
          }
          console.log(`[pygmalion] 像「${targetAvatar.name}」新增自定义人格 ${id}`);
        }
        json(res, 200, { ok: true, persona: personaDetails(getPersonaRecord(id)!) });
      } catch (error) {
        logError("server/api", error);
        json(res, 400, { error: (error as Error).message });
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/personas/update") {
    if (!requireHost(res)) return;
    // ★ 改现有人格的设定：名字/标签/作息/性格分/情绪基线/描述。
    //   人格改了，像与记忆不变（当前人格被改时重新加载会话）。
    await (async () => {
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      const id = String(body.id ?? "").trim();
      const rec = getPersonaRecord(id);
      if (!id || !rec) {
        json(res, 404, { error: `没有这个人格：${id}` });
        return;
      }
      try {
        const cfg = JSON.parse(rec.configJson) as Record<string, any>;
        if (typeof body.name === "string" && body.name.trim()) {
          cfg.displayName = body.name.trim().slice(0, 32);
        }
        if (body.typeLabel !== undefined) {
          const t = String(body.typeLabel ?? "").trim().slice(0, 16);
          if (t) cfg.typeLabel = t;
          else delete cfg.typeLabel;
        }
        if (body.chronotype === "night" || body.chronotype === "morning") {
          cfg.chronotype = body.chronotype;
        }
        const rawTraits = (body.traits ?? {}) as Record<string, unknown>;
        const clampT = (v: unknown, d: number) => {
          const num = Number(v);
          return Number.isFinite(num) ? Math.max(0, Math.min(100, Math.round(num))) : d;
        };
        cfg.traits = {
          extraversion: clampT(rawTraits.extraversion, Number(cfg.traits?.extraversion ?? 50)),
          openness: clampT(rawTraits.openness, Number(cfg.traits?.openness ?? 50)),
          agreeableness: clampT(rawTraits.agreeableness, Number(cfg.traits?.agreeableness ?? 50)),
          conscientiousness: clampT(rawTraits.conscientiousness, Number(cfg.traits?.conscientiousness ?? 50)),
        };
        // ★ MBTI 与大五联动：给了四字母就按对应关系定分数与标签
        const mbti = typeof body.mbti === "string" ? body.mbti.trim().toUpperCase() : "";
        if (mbti) {
          const fromLetters = mbtiToTraits(mbti);
          if (!fromLetters) {
            json(res, 400, {
              error: `不是合法的四字母：${mbti}（每位只能是对应维度的字母：E/I、N/S、F/T、J/P）`,
            });
            return;
          }
          cfg.traits = fromLetters;
          cfg.typeLabel = mbti;
        } else if (typeof body.typeLabel === "string" && body.typeLabel.trim()) {
          cfg.typeLabel = body.typeLabel.trim().slice(0, 16);
        } else {
          // 没点 MBTI 也没写标签：按新滑杆分数推四字母
          cfg.typeLabel = typeLabelOf(cfg.traits as PersonaConfig["traits"]);
        }
        const moodRaw = Number(body.moodBaseline);
        if (Number.isFinite(moodRaw)) cfg.moodBaseline = Math.max(-1, Math.min(1, moodRaw));
        // 性格变了，旧的分档/大五推导全部作废，让 renderPersonaMarkdown 重算
        delete cfg.bands;
        delete cfg.bigFive;

        const description = String(body.description ?? "").trim();
        const markdown = description || renderPersonaMarkdown(cfg as PersonaConfig);

        const dir = personaDir(id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "config.json"), JSON.stringify(cfg, null, 2) + "\n", "utf8");
        writeFileSync(join(dir, "persona.md"), markdown, "utf8");
        syncPersonaFromDisk(id);

        // ★ 没有全局当前像：看**哪些像**正用着这个人格，逐个处理。
        for (const avatar of listAvatars()) {
          if (avatar.currentPersona !== id) continue;
          if (avatar.id === defaultTaskTarget.avatarId) {
            // 后台任务默认像：重新加载会话（像与记忆不变），情绪基线跟新设定走
            swapSessionTo(avatar.id, id, avatar.name);
          } else {
            // 其它正用着这个人格的像：清掉旧会话缓存，下次按新设定重新加载
            invalidateSessionsFor(avatar.id, id);
          }
        }
        json(res, 200, { ok: true, persona: personaDetails(getPersonaRecord(id)!) });
      } catch (error) {
        logError("server/api", error);
        json(res, 400, { error: (error as Error).message });
      }
    })();
    return;
  }

  // 删除像上的某个人格（不会把像的最后一个人格删掉）。
  if (req.method === "POST" && url.pathname === "/api/personas/delete") {
    if (!requireHost(res)) return;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch (error) {
      logWarn("server/request-body", error);
      json(res, 400, { error: "请求体不是合法 JSON" });
      return;
    }
    const avatarId = typeof body["avatarId"] === "string" ? body["avatarId"].trim() : "";
    const personaId = typeof body["personaId"] === "string" ? body["personaId"].trim() : "";
    try {
      const avatar = getAvatar(avatarId) ?? avatarFromRequest(url);
      if (!avatar) {
        json(res, 404, { error: `没有这个像：${avatarId}` });
        return;
      }
      if (!personaId) {
        json(res, 400, { error: "缺 personaId" });
        return;
      }
      if (!avatar.personas.includes(personaId)) {
        json(res, 404, { error: "这个像里没有这个人格" });
        return;
      }
      if (avatar.personas.length <= 1) {
        json(res, 400, { error: "像至少要保留一个人格" });
        return;
      }
      const wasCurrent = avatar.currentPersona === personaId;
      removePersonaFromAvatar(avatar.id, personaId);
      const remaining = avatar.personas.filter((pid) => pid !== personaId);
      const next = remaining[0]!;
      if (wasCurrent) setAvatarCurrent(avatar.id, next);
      const stillUsed = listAvatarIdsForPersona(personaId).length > 0;
      const hostOfAvatar = Boolean(getAvatar(personaId));
      if (!stillUsed && !hostOfAvatar && personaId !== PERSONA_ID) {
        deletePersonaRecord(personaId);
        rmSync(personaDir(personaId), { recursive: true, force: true });
      }
      if (avatar.id === defaultTaskTarget.avatarId) {
        if (wasCurrent) swapSessionTo(avatar.id, next, avatar.name);
      } else {
        if (wasCurrent) {
          invalidateSessionsFor(avatar.id, personaId);
          invalidateSessionsFor(avatar.id, next);
        }
      }
      json(res, 200, { ok: true, avatarId: avatar.id, removed: personaId, currentPersona: wasCurrent ? next : avatar.currentPersona });
    } catch (error) {
      logError("server/persona-delete", error);
      json(res, 400, { error: (error as Error).message });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/personas/active") {
    if (!requireHost(res)) return;
    await (async () => {
      const raw = await readBody(req);
      let id = "";
      try {
        id = String((JSON.parse(raw) as { id?: unknown }).id ?? "").trim();
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      try {
        setActivePersona(id);
        // ★ 预热：按请求的像（?avatar= / body.avatarId）或后台任务默认像
        const warmAvatarId = avatarIdFromRequest(url) ?? defaultTaskTarget.avatarId;
        await sessionFor(id, warmAvatarId).ready(); // 远端不可用不能假称预热成功
        json(res, 200, { ok: true, active: id });
      } catch (error) {
        logError("server/api", error);
        json(res, 404, { error: (error as Error).message });
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/send") {
    // 交互优先：整轮消息处理期间暂停所有后台补算（嵌入 API 与数据库让给前台）。
    enterInteractiveTurn();
    try {
      await handleSend(req, res);
    } finally {
      leaveInteractiveTurn();
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/forget") {
    await (async () => {
      const raw = await readBody(req);
      let id = "";
      try {
        id = String((JSON.parse(raw) as { id?: unknown }).id ?? "");
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      const forgetAvatar = avatarFromRequest(url);
      const s = sessionFor(url.searchParams.get("persona") ?? forgetAvatar.currentPersona, forgetAvatar.id);
      if (currentIdentity().role !== "host" && !(await s.memorySummary()).some((fact) => fact.id === id)) {
        json(res, 404, { ok: false });
        return;
      }
      const removed = await s.forget(id);
      json(res, removed ? 200 : 404, { ok: removed });
      // 删掉的事实会在下一次 /api/state 轮询里反映出来
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/reset") {
    const resetAvatar = avatarFromRequest(url);
    const s = sessionFor(url.searchParams.get("persona") ?? resetAvatar.currentPersona, resetAvatar.id);
    await s.ready();
    s.resetContext();
    json(res, 200, { ok: true });
    return;
  }

  // ── 像（Avatar）：记忆容器 + 人格选择 ──
  if (req.method === "GET" && url.pathname === "/api/avatars") {
    syncAllFromDisk();
    // ★ 这条请求对应哪个像：?conv= 的会话成员（聊天页）或 ?avatar=（设置页）；
    //   都没有 → 后台任务默认像（不再是"全局当前像"）。
    const viewAvatar = avatarFromRequest(url);
    const chatAvatar = getChatAvatar(viewAvatar.id);
    json(res, 200, {
      current: {
        avatarId: viewAvatar.id,
        name: viewAvatar.name,
        personaId: viewAvatar.currentPersona,
        chatAvatar: chatAvatar ? `uploads/${chatAvatar}` : null,
      },
      avatars: listAvatars().map((av) => ({
        id: av.id,
        name: av.name,
        currentPersona: av.currentPersona,
        chatAvatar: (() => {
          const ca = getChatAvatar(av.id);
          return ca ? `uploads/${ca}` : null;
        })(),
        personas: av.personas
          .map((p) => getPersonaRecord(p.id))
          .filter((r): r is NonNullable<typeof r> => r !== null)
          .map((r) => personaDetails(r)),
      })),
    });
    return;
  }

  // ★ 聊天背景头像：上传（dataURL）→ 落盘 uploads/ → 记录到 avatar_meta；
  //   删除头像传 {"clear": true}。
  if (req.method === "POST" && url.pathname === "/api/avatars/chat-avatar") {
    if (!requireHost(res)) return;
    await (async () => {
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      try {
        const explicitAvatarId = typeof body.avatarId === "string" ? body.avatarId.trim() : "";
        const avatarId = avatarIdFromRequest(url, null, explicitAvatarId) ?? defaultTaskTarget.avatarId;
        if (!getAvatar(avatarId)) {
          json(res, 404, { error: `没有这个像：${avatarId}` });
          return;
        }
        if (body.clear === true) {
          setChatAvatar(avatarId, null);
          json(res, 200, { ok: true, chatAvatar: null });
          return;
        }
        const parsed = parseImage(body);
        if (!parsed) {
          json(res, 400, { error: "图片无效（支持 JPEG / PNG / GIF / WebP，最大 12MB）" });
          return;
        }
        mkdirSync(UPLOADS_DIR, { recursive: true });
        const b64 = parsed.dataUrl.slice(parsed.dataUrl.indexOf(";base64,") + 8);
        const fileName = `avatar-${avatarId}-${randomUUID()}.${IMAGE_EXT[parsed.mime]}`;
        writeFileSync(join(UPLOADS_DIR, fileName), Buffer.from(b64, "base64"));
        // 旧头像文件删掉（换新的就不留旧垃圾）
        const old = getChatAvatar(avatarId);
        setChatAvatar(avatarId, fileName);
        if (old && old !== fileName) {
          try {
            const oldPath = join(UPLOADS_DIR, old);
            if (existsSync(oldPath)) rmSync(oldPath);
          } catch (error) {
            logError("server/chat-avatar-cleanup", error);
          }
        }
        json(res, 200, { ok: true, chatAvatar: `uploads/${fileName}` });
      } catch (error) {
        logError("server/chat-avatar", error);
        json(res, 400, { error: (error as Error).message });
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/avatars/switch") {
    if (!requireHost(res)) return;
    await (async () => {
      const raw = await readBody(req);
      let avatarId = "";
      let personaId = "";
      try {
        const body = JSON.parse(raw) as { avatarId?: unknown; personaId?: unknown };
        avatarId = typeof body.avatarId === "string" ? body.avatarId.trim() : "";
        personaId = typeof body.personaId === "string" ? body.personaId.trim() : "";
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      try {
        const targetAvatarId = avatarId || defaultTaskTarget.avatarId;
        const av = getAvatar(targetAvatarId);
        if (!av) throw new Error(`没有这个像：${targetAvatarId}`);
        const targetPersona = personaId || av.currentPersona;
        if (!getPersonaRecord(targetPersona)) {
          throw new Error(`注册表里没有这个人格：${targetPersona}`);
        }
        if (!av.personas.includes(targetPersona)) {
          addPersonaToAvatar(targetAvatarId, targetPersona);
        }
        // ★ 改的是**这个像**的当前人格（一个像的属性），不是"全局当前像"。
        setAvatarCurrent(targetAvatarId, targetPersona);
        const fresh = getAvatar(targetAvatarId)!;
        swapSessionTo(targetAvatarId, targetPersona, fresh.name);
        console.log(`[pygmalion] 像「${fresh.name}」切换到人格 ${targetPersona}`);
        json(res, 200, { ok: true, avatarId: targetAvatarId, personaId: targetPersona });
      } catch (error) {
        logError("server/api", error);
        json(res, 404, { error: (error as Error).message });
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/avatars/create") {
    if (!requireHost(res)) return;
    await (async () => {
      const raw = await readBody(req);
      let name = "";
      try {
        name = String((JSON.parse(raw) as { name?: unknown }).name ?? "").trim().slice(0, 32);
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      if (!name) {
        json(res, 400, { error: "要有个名字" });
        return;
      }
      try {
        // 新像 = 一个全新人格（含自己的记忆目录）+ 注册表行。
        // id 从名字派生（ASCII 可用则用；中文名用随机后缀保证唯一）。
        const slugBase = name
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "");
        const base = slugBase || "avatar";
        let id = base;
        let n = 2;
        while (getPersonaRecord(id) || getAvatar(id)) {
          id = `${base}-${n++}`;
        }
        const seed = Math.floor(Math.random() * 2 ** 31);
        const { config, markdown } = generatePersona({ id, seed });
        const dir = personaDir(id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
        writeFileSync(join(dir, "persona.md"), markdown, "utf8");
        syncPersonaFromDisk(id);
        createAvatarRow(id, name, [id], id);
        // 新像成为后台任务的默认像（主动搭话/浏览/遗忘维护用它）；
        // 请求解析仍按 conv/avatarId —— 没有"全局当前像"。
        swapSessionTo(id, id, name);
        console.log(`[pygmalion] 新建像「${name}」（${id}）：人格与记忆全新独立`);
        json(res, 200, { ok: true, avatarId: id, personaId: id, displayName: config.displayName ?? id });
      } catch (error) {
        logError("server/api", error);
        json(res, 400, { error: (error as Error).message });
      }
    })();
    return;
  }

  // ── 导入像（共用实现）：bundle 路径 → 解析/校验/落库 → 注册表 + 新像。
  async function importAvatarFromPath(res: ServerResponse, bundlePath: string, password: string | undefined): Promise<void> {
    try {
      const result = await importBundle(bundlePath, { yes: true, password });
      if (!result.ok) {
        const detail = [...result.errors, ...result.warnings].slice(0, 6).join("；");
        json(res, 400, {
          error: `导入失败：${detail || "校验未通过"}`,
          errors: result.errors,
          warnings: result.warnings,
        });
        return;
      }
      const record = getPersonaRecord(result.personaId) ?? syncPersonaFromDisk(result.personaId);
      if (!record) throw new Error(`导入后注册表里读不到人格：${result.personaId}`);
      if (getAvatar(result.personaId)) {
        throw new Error(`同名的像已经存在：${result.personaId}`);
      }
      // 像 id = 人格 id：导入时写入的记忆目录就是 personaMemoryDir(personaId)。
      const avatar = createAvatarRow(result.personaId, record.displayName || result.personaId, [result.personaId], result.personaId);
      console.log(`[pygmalion] 导入像「${avatar.name}」（${avatar.id}）：记忆 ${result.recordCount} 条`);
      json(res, 200, {
        ok: true,
        avatarId: avatar.id,
        personaId: result.personaId,
        displayName: avatar.name,
        recordCount: result.recordCount,
        warnings: result.warnings,
      });
    } catch (error) {
      logError("server/avatar-import", error);
      json(res, 400, { error: (error as Error).message });
    }
  }

  // 导入像（路径形态）：persona 协议 seed bundle（目录或加密 .persona.tgz）→ 注册表 + 新像。
  if (req.method === "POST" && url.pathname === "/api/avatars/import") {
    if (!requireHost(res)) return;
    await (async () => {
      let bundlePath = "";
      let password: string | undefined;
      try {
        const body = JSON.parse(await readBody(req)) as { path?: unknown; password?: unknown };
        bundlePath = typeof body.path === "string" ? body.path.trim() : "";
        password = typeof body.password === "string" && body.password.trim() !== "" ? body.password : undefined;
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      if (!bundlePath) {
        json(res, 400, { error: "缺 persona bundle 路径（目录或 .persona.tgz）" });
        return;
      }
      await importAvatarFromPath(res, bundlePath, password);
    })();
    return;
  }

  // 导入像（上传形态）：浏览器选文件上传 .persona.tgz → 解析 → 新像。
  // 原始二进制请求体；口令走 X-Persona-Password 头（前端已 encodeURIComponent，这里解码）。
  if (req.method === "POST" && url.pathname === "/api/avatars/import-upload") {
    if (!requireHost(res)) return;
    await (async () => {
      const passwordHeader = req.headers["x-persona-password"];
      let password: string | undefined;
      if (typeof passwordHeader === "string" && passwordHeader.trim() !== "") {
        try {
          password = decodeURIComponent(passwordHeader);
        } catch {
          password = passwordHeader; // 非法编码序列按原文处理
        }
      }
      // 文件名不依赖客户端：人格信息在包内 manifest 里，临时名固定即可。
      const filename = "upload.persona.tgz";
      const tmpDir = mkdtempSync(join(tmpdir(), "persona-upload-"));
      try {
        const buf = await readBodyBuffer(req);
        if (!buf || buf.length === 0) {
          json(res, 400, { error: "上传内容为空" });
          return;
        }
        const filePath = join(tmpDir, filename);
        writeFileSync(filePath, buf);
        await importAvatarFromPath(res, filePath, password);
      } catch (error) {
        logError("server/avatar-upload", error);
        json(res, 400, { error: (error as Error).message });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/avatars/add-persona") {
    if (!requireHost(res)) return;
    await (async () => {
      const raw = await readBody(req);
      let personaId = "";
      try {
        personaId = String((JSON.parse(raw) as { personaId?: unknown }).personaId ?? "").trim();
      } catch (error) {
        logWarn("server/request-body", error);
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      if (!getPersonaRecord(personaId)) {
        json(res, 404, { error: `注册表里没有这个人格：${personaId}` });
        return;
      }
      const addTarget = avatarFromRequest(url);
      try {
        addPersonaToAvatar(addTarget.id, personaId);
      } catch (error) {
        json(res, 409, { error: (error as Error).message });
        return;
      }
      json(res, 200, { ok: true, avatarId: addTarget.id, personaId });
    })();
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("404");
}

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `\n[pygmalion] 端口 ${PORT} 已被占用。\n` +
        `  可能是上一次的服务没退干净，或者你在跑第二个实例。\n` +
        `  换端口：PYGMALION_PORT=8788 pnpm web\n` +
        `  查占用：lsof -nP -iTCP:${PORT} -sTCP:LISTEN\n`,
    );
  } else {
    console.error(`\n[pygmalion] 启动失败：${error.message}\n`);
  }
  process.exit(1);
});

let qqRuntime: QqBridgeRuntime | null = null;

function startQqIfConfigured(): void {
  const appId = (process.env["QQ_BOT_APP_ID"] ?? "").trim();
  const appSecret = (process.env["QQ_BOT_APP_SECRET"] ?? "").trim();
  if (!appId && !appSecret) return;
  if (!appId || !appSecret) {
    console.error("[pygmalion] QQ 机器人配置不完整：需要同时设置 QQ_BOT_APP_ID 与 QQ_BOT_APP_SECRET");
    return;
  }
  const mode = (process.env["QQ_BOT_GROUP_REPLY"] ?? "at").trim() === "all" ? "all" : "at";
  qqRuntime = startQqBridge({
    appId,
    appSecret,
    groupReplyMode: mode,
    handle: handleQqIncoming,
    log: (message) => console.log(`[pygmalion] ${message}`),
  });
  console.log(`[pygmalion] QQ 官方机器人已启动（群回复模式：${mode === "all" ? "全部消息" : "仅@"}）`);
}

server.listen(PORT, HOST, () => {
  const state = session.stateSummary();
  console.log(
    `\n[pygmalion] ${state.personaId} · ${state.typeLabel} · ${state.chronotype} · ${state.model}`,
  );
  console.log(`[pygmalion] 记得 ${state.factCount} 件事`);
  console.log(`[pygmalion] 网页账号 ${countWebAccounts()} 个 · 认证模式 ${AUTH.mode}`);
  console.log(`[pygmalion] http://${HOST}:${PORT}`);

  // 手机访问时 127.0.0.1 是手机自己，给出局域网地址
  if (HOST === "0.0.0.0") {
    for (const list of Object.values(networkInterfaces())) {
      for (const net of list ?? []) {
        if (net.family === "IPv4" && !net.internal) {
          console.log(`[pygmalion] 手机可访问：http://${net.address}:${PORT}`);
        }
      }
    }
  }
  console.log("");
  startQqIfConfigured();
});

/**
 * 主动搭话检查。
 *
 * ★ 原来它挂在 SSE 连接上（每开一个页面就查一次"该不该先开口"）。
 *   SSE 删掉之后必须自己定时跑，否则她永远不会主动找你。
 *   现在和用户消息走同一条回合队列：她在主动搭话时收到你的消息，
 *   等她说完了就轮到回复你 —— 不会两条线同时开口。
 */
setInterval(() => {
  enqueueTurn(maybeReachOut, HOST_CONTACT_ID);
}, 5 * 60_000);

// ---------------------------------------------------------------- 生活时刻
//
// ★ 她在赛博空间里的"今天"：定时、预算内、只读地看一圈 B 站热门，
//   形成印象 —— 她主动开口和聊天时就有自己的素材（docs/feature-social-browsing.md）。
//   和回合走同一条串行队列，不会和回复并发踩踏。

async function browseIfTime(): Promise<void> {
  // ★ 后台任务用「默认像」（defaultTaskTarget），不读全局当前像。
  const taskAvatar = getAvatar(defaultTaskTarget.avatarId) ?? fallbackAvatar;
  const browsingSession = session;
  const personaId = taskAvatar.currentPersona;
  const avatarId = taskAvatar.id;
  const scopeId = avatarMemoryScope(avatarId);
  const browsePersonaConfig = loadPersona(personaId).config;
  const browseMemoryDir = personaMemoryDir(avatarId);
  try {
    await browsingSession.ready();
    await browsingSession.memory.refresh();
    // ★ 与 Session 共用 PYGMALION_NOW 锚点（session.clock 同款）：
    //   冒烟测试把时间固定到 15:00，夜里跑测试时若用真实时钟，
    //   "她这个点基本是睡着的"会让浏览静默跳过，§14 稳定挂掉。
    const pinned = process.env["PYGMALION_NOW"];
    const now = pinned ? new Date(pinned) : new Date();
    const gate = shouldBrowse(browseMemoryDir, browsePersonaConfig, now);
    if (!gate.should) return; // 没到时刻：每 10 分钟检查一次，不值得刷屏
    // ★ 与对话共用同一个 MemoryStore 实例：印象进 jsonl，记忆进 SurrealDB，
    //   写完后当轮检索就能想起（不会出现"记了却想不起来"的错位）。
    const eventId = `${scopeId}:browse:${now.toISOString()}`;
    const result = await browseOnce(llm, browsingSession.memory, browseMemoryDir, browsePersonaConfig, now, {
      evidence: {
        id: eventId, scopeId, observerId: personaId, participantIds: [botIdFor(avatarId)],
        modality: "text", source: "external", sourceRef: "https://www.bilibili.com/v/popular/all",
        occurredAt: now.getTime() / 1000,
      },
      episodeId: eventId, subjectIds: [], representation: "episodic", epistemic: "inferred",
    });
    await browsingSession.flush();
    browsingSession.noteBrowsing(result.kept, result.memorized);
    if (result.kept > 0 || result.memorized > 0) {
      console.log(
        `[pygmalion] 她出去看了一圈：读到 ${result.fetched} 条，` +
          `留下 ${result.kept} 条印象、${result.memorized} 条记忆`,
      );
    } else if (result.fetched > 0) {
      console.log(`[pygmalion] 她出去看了一圈：读到 ${result.fetched} 条，没有打动她的`);
    } else if (result.skippedReason) {
      console.log(`[pygmalion] 浏览跳过：${result.skippedReason}`);
    }
  } catch (error) {
    // 浏览失败不算什么：B 站风控、网络抖动都只影响"今天看到什么"，不影响她
    console.warn(`[pygmalion] 浏览失败（今天少看一点）：${(error as Error).message}`);
    traceEvent("browse-failed", { error: (error as Error).message });
  }
}

setInterval(() => {
  enqueueTurn(browseIfTime, HOST_CONTACT_ID);
}, 10 * 60_000);

// 测试钩子：启动即浏览一次，冒烟测试不用等真实调度间隔
if (process.env["PYGMALION_BROWSE_ON_BOOT"] === "1") {
  enqueueTurn(browseIfTime, HOST_CONTACT_ID);
}

/**
 * 遗忘维护：一天一次，只在"她睡着"（精力 < 15%，用户暂定阈值）时执行。
 * 精力曲线是确定性函数（作息 × 生活时区），直接算出下一次入睡时刻，到点执行；
 * 不轮询精力。跑完从 12 小时后重新扫（跳过今夜剩余睡眠窗口）排到明天；
 * 换人格/换像时重排。全店扫候选 + 批量归档 + revision 递增不放在消息路径上。
 */
const FORGET_ENERGY_THRESHOLD = 0.15;
let forgettingTimer: NodeJS.Timeout | null = null;

function nextSleepStart(sessionNow: () => Date, chronotype: Chronotype, driftHours: number, fromOffsetMs = 0): Date {
  const from = new Date(sessionNow().getTime() + fromOffsetMs);
  // 10 分钟步长扫 25 小时，找精力首次跌破阈值的时刻（入睡点）
  for (let step = 0; step <= 25 * 6; step++) {
    const candidate = new Date(from.getTime() + step * 10 * 60_000);
    if (energyAt(candidate, chronotype, driftHours) < FORGET_ENERGY_THRESHOLD) return candidate;
  }
  // 理论到不了（任何精力曲线 24 小时内必有低谷）；兜底明天此时
  return new Date(from.getTime() + 24 * 60 * 60_000);
}

async function runForgettingOncePerSleep(): Promise<void> {
  const browsingSession = session;
  try {
    await browsingSession.ready();
    await browsingSession.memory.applyForgetting(new Date());
  } catch (error) {
    logWarn("server/forgetting", error);
  }
  scheduleForgetting(12 * 60 * 60_000);
}

function scheduleForgetting(fromOffsetMs = 0): void {
  if (forgettingTimer) clearTimeout(forgettingTimer);
  const s = session;
  const at = nextSleepStart(
    () => s.clock(),
    s.persona.config.chronotype,
    s.persona.config.chronotypeDrift ?? 0,
    fromOffsetMs,
  );
  const delay = Math.max(60_000, at.getTime() - Date.now());
  forgettingTimer = setTimeout(() => {
    enqueueTurn(runForgettingOncePerSleep, HOST_CONTACT_ID);
  }, delay);
  forgettingTimer.unref?.();
}

// 启动排期：按当前人格的作息曲线算好入睡时刻，到点执行（一天一次）。
// ★ 必须放在 forgettingTimer 声明之后（模块加载顺序，TDZ）。
scheduleForgetting();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void qqRuntime?.stop();
    server.close();
    console.log("\n[pygmalion] 保存中…");
    // 等正在处理的 HTTP 请求、回合队列和后台写回完成；数据库是独立服务，
    // 不需要在本进程里关闭它。硬截止只在远端故障时兜底，避免容器无法退出。
    const deadline = setTimeout(() => {
      console.error("[pygmalion] 关闭超时，强制退出（未确认全部落盘）。");
      process.exit(1);
    }, 15_000);
    deadline.unref?.();
    void (async () => {
      try {
        await Promise.all([...activeRequests]);
        await turnChain;
        const results = await Promise.allSettled([...allSessions].map((s) => s.shutdown()));
        if (results.some((result) => result.status === "rejected")) {
          console.error("[pygmalion] 后台记忆任务失败，不能确认全部已保存。请查看 logs/errors.log 与 logs/trace.log 核对。");
          process.exit(1);
        }
        clearTimeout(deadline);
        console.log(`[pygmalion] 已保存。共 ${sessions.size} 个会话。`);
        process.exit(0);
      } catch (error) {
        logError("server/shutdown", error);
        console.error("[pygmalion] 退出时未能确认持久化，不能确认全部已保存。");
        process.exit(1);
      }
    })();
  });
}
