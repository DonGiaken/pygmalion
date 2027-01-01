/**
 * 短时工作记忆 —— 和长期记忆分开的一层。
 *
 * ★ 存在同一个 SurrealDB 里，但落在独立的 working owner，记录是 kind="working"
 *   的 JSON 文档；它不参与长期记忆的 facts / retrieve / 语义检索 / 遗忘。
 *   一个会话存会话工作状态（chat-state、余念、将来可能触发话题的候选），
 *   此外每个像还有一份只属于它自己的状态（这个像的短期语气/长度，以及表达欲/分享欲；
 *   在这个像自己的会话间共享，多个像之间不共享）。
 *
 * ★ 代码里的 global / GLOBAL_DOC_ID 是历史命名，指"这个像自己的状态文档"，
 *   不是跨像共享；不同像各有自己的 memoryDir，drives 不会互相影响。
 *
 * ★ 旧的 mind.json / chats 文件只在第一次加载时迁移，之后运行时不再写。
 */

import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  DEFAULT_TONE,
  defaultChatState,
  defaultVirgoState,
  loadChatState,
  loadVirgoState,
  tickChatState,
  tickVirgoState,
  type ChatState,
  type TopicSeed,
  type VirgoState,
} from "./chat-state.ts";
import { MemoryStore } from "./memory.ts";
import { MemoryConflictError } from "./memory/repository.ts";
import { loadMindForConversation, tickMind, type Mind } from "./mind.ts";
import { logWarn } from "../shared/log.ts";

export interface WorkingDrives {
  /** 表达欲：她有些话想说/有自己的看法想说 */
  expression: number;
  /** 分享欲：她看到了/想到了什么，想分享 */
  sharing: number;
  updatedAt: string;
}

export interface ConversationWorkingMemory {
  conversationId: string;
  chatState: ChatState;
  mind: Mind;
  /**
   * 将来可以主动发起的话题候选。目前 chat-state 里的 pendingTopicSeeds 仍是
   * 回复内使用的短种子；这里是给主动搭话/更长时间跨度的候选留的位置。
   */
  topicOpportunities: TopicSeed[];
  updatedAt: string;
}

export interface GlobalWorkingMemory {
  virgoState: VirgoState;
  drives: WorkingDrives;
  updatedAt: string;
}

const WORKING_DIR_NAME = "working";
const GLOBAL_DOC_ID = "working-global";
const DRIVE_BASE_EXPRESSION = 0.3;
const DRIVE_BASE_SHARING = 0.2;
/** 多久没有刷新就把表达欲/分享欲放回基准（文档：24h 没被任何对话刷新就回基准）。 */
const DRIVE_RESET_AFTER_MS = 24 * 60 * 60 * 1000;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

export function defaultWorkingDrives(now: Date = new Date()): WorkingDrives {
  return {
    expression: DRIVE_BASE_EXPRESSION,
    sharing: DRIVE_BASE_SHARING,
    updatedAt: now.toISOString(),
  };
}

export function bumpWorkingDrive(
  drives: WorkingDrives,
  field: "expression" | "sharing",
  delta: number,
  now: Date,
): WorkingDrives {
  return {
    ...drives,
    [field]: clamp01(drives[field] + delta),
    updatedAt: now.toISOString(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function conversationDocId(conversationId: string): string {
  const hash = createHash("sha256").update(conversationId).digest("hex").slice(0, 24);
  return `working-conversation-${hash}`;
}

function normalizeConversation(raw: unknown, conversationId: string, now: Date): ConversationWorkingMemory {
  const record = isRecord(raw) ? raw : {};
  const chatRaw = isRecord(record["chatState"]) ? record["chatState"] : {};
  const mindRaw = isRecord(record["mind"]) ? record["mind"] : {};
  const chatState = tickChatState(
    { ...defaultChatState(conversationId, now), ...chatRaw } as ChatState,
    now,
  );
  const mind: Mind = tickMind(
    {
      lastTick: typeof mindRaw["lastTick"] === "string" ? mindRaw["lastTick"] : now.toISOString(),
      thoughts: Array.isArray(mindRaw["thoughts"]) ? mindRaw["thoughts"] as Mind["thoughts"] : [],
    },
    now,
  );
  return {
    conversationId,
    chatState,
    mind,
    topicOpportunities: Array.isArray(record["topicOpportunities"])
      ? record["topicOpportunities"].filter((item): item is TopicSeed => isRecord(item) && typeof item["text"] === "string")
      : [],
    updatedAt: typeof record["updatedAt"] === "string" ? record["updatedAt"] : now.toISOString(),
  };
}

function normalizeGlobal(raw: unknown, now: Date): GlobalWorkingMemory {
  const record = isRecord(raw) ? raw : {};
  const virgoRaw = isRecord(record["virgoState"]) ? record["virgoState"] : {};
  const driveRaw = isRecord(record["drives"]) ? record["drives"] : {};
  const virgoState = tickVirgoState(
    {
      ...defaultVirgoState(now),
      ...virgoRaw,
      tone: typeof virgoRaw["tone"] === "string" ? virgoRaw["tone"] : DEFAULT_TONE,
    } as VirgoState,
    now,
  );
  const driveUpdatedAt = typeof driveRaw["updatedAt"] === "string" ? driveRaw["updatedAt"] : now.toISOString();
  const driveUpdatedMs = Date.parse(driveUpdatedAt);
  const stale = Number.isFinite(driveUpdatedMs) && now.getTime() - driveUpdatedMs >= DRIVE_RESET_AFTER_MS;
  const drives: WorkingDrives = stale
    ? defaultWorkingDrives(now)
    : {
        expression: clamp01(typeof driveRaw["expression"] === "number"
          ? driveRaw["expression"] : DRIVE_BASE_EXPRESSION),
        sharing: clamp01(typeof driveRaw["sharing"] === "number"
          ? driveRaw["sharing"] : DRIVE_BASE_SHARING),
        updatedAt: driveUpdatedAt,
      };
  return { virgoState, drives, updatedAt: typeof record["updatedAt"] === "string" ? record["updatedAt"] : now.toISOString() };
}

export class WorkingMemoryStore {
  private readonly memory: MemoryStore;
  private readonly memoryDir: string;

  constructor(memoryDir: string) {
    this.memoryDir = memoryDir;
    // 独立 owner：同一个 SurrealDB，路径多一段 working，storeId 也因此独立。
    this.memory = new MemoryStore(join(memoryDir, WORKING_DIR_NAME));
  }

  async load(): Promise<void> {
    await this.memory.load();
  }

  async refresh(): Promise<void> {
    await this.memory.refresh();
  }

  async flush(): Promise<void> {
    await this.memory.flushEmbeddings();
  }

  /**
   * 读会话工作记忆；没有就从旧 mind/chats 文件迁移一次。
   * 迁移后旧文件不再被运行时写入。
   */
  async loadConversation(
    conversationId: string,
    now: Date,
    options: { legacyFallback?: boolean } = {},
  ): Promise<ConversationWorkingMemory> {
    const id = conversationDocId(conversationId);
    const raw = await this.memory.getWorkingDocument(id);
    if (raw !== null) return normalizeConversation(raw, conversationId, now);

    const chatState = loadChatState(this.memoryDir, conversationId, now);
    const mind = loadMindForConversation(this.memoryDir, conversationId, now, {
      legacyFallback: options.legacyFallback,
    });
    const migrated: ConversationWorkingMemory = {
      conversationId,
      chatState,
      mind,
      topicOpportunities: [],
      updatedAt: now.toISOString(),
    };
    await this.memory.setWorkingDocument(id, migrated);
    return normalizeConversation(migrated, conversationId, now);
  }

  async saveConversation(doc: ConversationWorkingMemory): Promise<void> {
    await this.writeWithRetry(() => this.memory.setWorkingDocument(
      conversationDocId(doc.conversationId),
      { ...doc, updatedAt: new Date().toISOString() },
    ));
  }

  async loadGlobal(now: Date): Promise<GlobalWorkingMemory> {
    const raw = await this.memory.getWorkingDocument(GLOBAL_DOC_ID);
    if (raw !== null) return normalizeGlobal(raw, now);

    const virgoState = loadVirgoState(this.memoryDir, now);
    const migrated: GlobalWorkingMemory = {
      virgoState,
      drives: defaultWorkingDrives(now),
      updatedAt: now.toISOString(),
    };
    await this.memory.setWorkingDocument(GLOBAL_DOC_ID, migrated);
    return normalizeGlobal(migrated, now);
  }

  async saveGlobal(doc: GlobalWorkingMemory): Promise<void> {
    await this.writeWithRetry(() => this.memory.setWorkingDocument(
      GLOBAL_DOC_ID,
      { ...doc, updatedAt: new Date().toISOString() },
    ));
  }

  /** 多会话共用同一个 working owner；CAS 冲突时重读再写自己那一份文档。 */
  private async writeWithRetry(write: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await write();
        return;
      } catch (error) {
        if (!(error instanceof MemoryConflictError) || attempt >= 3) throw error;
        logWarn("working-memory/retry", error);
        await this.memory.refresh();
      }
    }
  }
}
