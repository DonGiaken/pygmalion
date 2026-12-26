/**
 * 当前聊天状态 —— 短期工作记忆（缓存），不是长期记忆。
 *
 * 分两部分：
 *   - 每个会话一份 ChatState：当前话题、没接上的话头、语气/长度倾向、新话题种子。
 *   - Virgo 自己一份 VirgoState：她此刻的整体语气/话量倾向，跨会话衰减。
 *
 * ★ 放在文件里而不是 Surreal：这是"当前正在聊什么"的工作集，过期就回基准；
 *   长期事实/经历仍在 Surreal 记忆库里。这里只存 sourceMemoryIds 引用。
 * ★ 按 conversationId 分文件，多个联系人/会话各自一份，互不覆盖。
 */

import { logWarn } from "../shared/log.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ChatTone = "ordinary" | "serious" | "playful" | "tender";

export interface ChatTopic {
  id: string;
  title: string;
  summary: string;
  status: "active" | "paused";
  keywords: string[];
  /** 还没说完/还没回答的线索 */
  openLoops: string[];
  /** 指向 Surreal 记忆的 id，不复制事实正文 */
  sourceMemoryIds: string[];
  startedAt: string;
  lastActiveAt: string;
}

export interface TopicSeed {
  id: string;
  text: string;
  sourceMemoryIds: string[];
  createdAt: string;
}

export interface ChatState {
  conversationId: string;
  updatedAt: string;
  lastUserAt: string | null;
  lastAgentAt: string | null;
  topics: ChatTopic[];
  activeTopicId: string | null;
  tone: ChatTone;
  /** 短期长度乘数；1 = 基准 */
  lengthBias: number;
  pendingTopicSeeds: TopicSeed[];
}

export interface VirgoState {
  updatedAt: string;
  lastActiveAt: string | null;
  tone: ChatTone;
  lengthBias: number;
}

export const DEFAULT_TONE: ChatTone = "ordinary";
export const DEFAULT_LENGTH_BIAS = 1;
/** 距上一次聊天超过这么久，整个会话缓存回基准 */
export const CHAT_STATE_TTL_MS = 24 * 3600 * 1000;
/** Virgo 自己的短期倾向超过这么久没被任何对话刷新，也回基准 */
export const VIRGO_STATE_TTL_MS = 24 * 3600 * 1000;
/** 空闲超过 2 小时后开始向基准衰减 */
export const STATE_DECAY_AFTER_MS = 2 * 3600 * 1000;
/** 衰减半衰期 */
export const STATE_DECAY_HALF_LIFE_MS = 4 * 3600 * 1000;
/** 最多保留几个话题（1 active + 其余 paused） */
export const MAX_TOPICS = 4;
export const MAX_TOPIC_SEEDS = 3;
const MAX_TITLE = 60;
const MAX_SUMMARY = 240;
const MAX_KEYWORDS = 8;
const MAX_OPEN_LOOPS = 4;

const TONES: readonly ChatTone[] = ["ordinary", "serious", "playful", "tender"];

export function isChatTone(value: unknown): value is ChatTone {
  return typeof value === "string" && (TONES as readonly string[]).includes(value);
}

export function clampLengthBias(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LENGTH_BIAS;
  return Math.max(0.6, Math.min(1.5, value));
}

export function defaultChatState(conversationId: string, now: Date = new Date()): ChatState {
  return {
    conversationId,
    updatedAt: now.toISOString(),
    lastUserAt: null,
    lastAgentAt: null,
    topics: [],
    activeTopicId: null,
    tone: DEFAULT_TONE,
    lengthBias: DEFAULT_LENGTH_BIAS,
    pendingTopicSeeds: [],
  };
}

export function defaultVirgoState(now: Date = new Date()): VirgoState {
  return {
    updatedAt: now.toISOString(),
    lastActiveAt: null,
    tone: DEFAULT_TONE,
    lengthBias: DEFAULT_LENGTH_BIAS,
  };
}

export function safeConversationFile(conversationId: string): string {
  const safe = conversationId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60) || "conversation";
  const hash = createHash("sha256").update(conversationId).digest("hex").slice(0, 12);
  return `${safe}-${hash}.json`;
}

export function chatStatePath(memoryDir: string, conversationId: string): string {
  return join(memoryDir, "chats", safeConversationFile(conversationId));
}

export function virgoStatePath(memoryDir: string): string {
  return join(memoryDir, "virgo-state.json");
}

function parseDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** 距最后一次互动的毫秒数；没有时间则视为 0，不主动清掉刚生成的状态。 */
function idleMs(state: ChatState | VirgoState, now: Date): number {
  const stamps = "lastUserAt" in state
    ? [state.lastUserAt, state.lastAgentAt]
    : [state.lastActiveAt];
  const last = Math.max(
    ...stamps.map((value) => parseDate(value) ?? 0),
    parseDate(state.updatedAt) ?? 0,
  );
  if (last <= 0) return 0;
  return Math.max(0, now.getTime() - last);
}

function decayFactor(idle: number): number {
  if (idle <= STATE_DECAY_AFTER_MS) return 1;
  return Math.pow(0.5, (idle - STATE_DECAY_AFTER_MS) / STATE_DECAY_HALF_LIFE_MS);
}

function decayLengthBias(value: number, factor: number): number {
  return clampLengthBias(1 + (value - 1) * factor);
}

function normalizeText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeStringList(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim().slice(0, maxLength);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeTopic(raw: unknown, previous: ChatTopic | undefined, now: Date): ChatTopic | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const title = normalizeText(record["title"], MAX_TITLE);
  if (!title) return null;
  const id = previous?.id ??
    (typeof record["id"] === "string" && record["id"].trim() ? record["id"].trim() : null);
  const startedAt = previous?.startedAt ?? now.toISOString();
  const status = record["status"] === "active" ? "active" : "paused";
  const summary = normalizeText(record["summary"], MAX_SUMMARY);
  const keywords = normalizeStringList(record["keywords"], MAX_KEYWORDS, 30);
  const openLoops = normalizeStringList(record["openLoops"], MAX_OPEN_LOOPS, 120);
  const sourceMemoryIds = normalizeStringList(record["sourceMemoryIds"], 20, 120);
  return {
    id: id ?? `topic-${createHash("sha256").update(`${title}:${now.getTime()}`).digest("hex").slice(0, 12)}`,
    title,
    summary,
    status,
    keywords,
    openLoops,
    sourceMemoryIds,
    startedAt,
    lastActiveAt: status === "active" ? now.toISOString() : previous?.lastActiveAt ?? now.toISOString(),
  };
}

/** 读盘并做归一化；坏文件按空缓存处理。 */
export function loadChatState(memoryDir: string, conversationId: string, now: Date): ChatState {
  const path = chatStatePath(memoryDir, conversationId);
  const fallback = defaultChatState(conversationId, now);
  if (!existsSync(path)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ChatState>;
    const rawTopics = Array.isArray(parsed.topics) ? parsed.topics : [];
    const previousById = new Map(
      rawTopics.map((t) => [t && typeof t === "object" ? (t as ChatTopic).id : "", t as ChatTopic]),
    );
    const topics = rawTopics
      .map((raw) => sanitizeTopic(raw, previousById.get((raw as ChatTopic | undefined)?.id ?? ""), now))
      .filter((t): t is ChatTopic => t !== null);
    const active = topics.find((t) => t.status === "active");
    const state: ChatState = {
      conversationId,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : now.toISOString(),
      lastUserAt: typeof parsed.lastUserAt === "string" ? parsed.lastUserAt : null,
      lastAgentAt: typeof parsed.lastAgentAt === "string" ? parsed.lastAgentAt : null,
      topics: topics.slice(0, MAX_TOPICS),
      activeTopicId: active?.id ?? null,
      tone: isChatTone(parsed.tone) ? parsed.tone : DEFAULT_TONE,
      lengthBias: clampLengthBias(parsed.lengthBias),
      pendingTopicSeeds: Array.isArray(parsed.pendingTopicSeeds)
        ? parsed.pendingTopicSeeds
            .filter((seed): seed is TopicSeed => !!seed && typeof seed.text === "string")
            .map((seed) => ({
              id: typeof seed.id === "string" && seed.id ? seed.id : `seed-${createHash("sha256").update(seed.text).digest("hex").slice(0, 10)}`,
              text: normalizeText(seed.text, 160),
              sourceMemoryIds: normalizeStringList(seed.sourceMemoryIds, 8, 120),
              createdAt: typeof seed.createdAt === "string" ? seed.createdAt : now.toISOString(),
            }))
            .filter((seed) => seed.text.length > 0)
            .slice(0, MAX_TOPIC_SEEDS)
        : [],
    };
    return tickChatState(state, now);
  } catch (error) {
    logWarn("chat-state/loadChatState", error);
    return fallback;
  }
}

/** 时间流逝：短时语气/长度向基准衰减；太久没聊就整套清零。 */
export function tickChatState(state: ChatState, now: Date): ChatState {
  const idle = idleMs(state, now);
  if (idle >= CHAT_STATE_TTL_MS) return defaultChatState(state.conversationId, now);
  const seeds = state.pendingTopicSeeds.filter((seed) => {
    const created = parseDate(seed.createdAt);
    return created !== null && now.getTime() - created < CHAT_STATE_TTL_MS;
  });
  const factor = decayFactor(idle);
  const active = state.topics.find((t) => t.id === state.activeTopicId);
  if (factor >= 1) return {
    ...state,
    activeTopicId: active?.id ?? null,
    pendingTopicSeeds: seeds,
  };
  return {
    ...state,
    activeTopicId: active?.id ?? null,
    tone: factor < 0.5 ? DEFAULT_TONE : state.tone,
    lengthBias: decayLengthBias(state.lengthBias, factor),
    pendingTopicSeeds: seeds,
  };
}

export function loadVirgoState(memoryDir: string, now: Date): VirgoState {
  const path = virgoStatePath(memoryDir);
  const fallback = defaultVirgoState(now);
  if (!existsSync(path)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VirgoState>;
    const state: VirgoState = {
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : now.toISOString(),
      lastActiveAt: typeof parsed.lastActiveAt === "string" ? parsed.lastActiveAt : null,
      tone: isChatTone(parsed.tone) ? parsed.tone : DEFAULT_TONE,
      lengthBias: clampLengthBias(parsed.lengthBias),
    };
    return tickVirgoState(state, now);
  } catch (error) {
    logWarn("chat-state/loadVirgoState", error);
    return fallback;
  }
}

export function tickVirgoState(state: VirgoState, now: Date): VirgoState {
  const idle = idleMs(state, now);
  if (idle >= VIRGO_STATE_TTL_MS) return defaultVirgoState(now);
  const factor = decayFactor(idle);
  if (factor >= 1) return state;
  return {
    ...state,
    tone: factor < 0.5 ? DEFAULT_TONE : state.tone,
    lengthBias: decayLengthBias(state.lengthBias, factor),
  };
}

export function saveChatState(memoryDir: string, state: ChatState): void {
  const path = chatStatePath(memoryDir, state.conversationId);
  mkdirSync(join(memoryDir, "chats"), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
}

export function saveVirgoState(memoryDir: string, state: VirgoState): void {
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(virgoStatePath(memoryDir), JSON.stringify(state, null, 2), "utf8");
}

export function activeTopic(state: ChatState): ChatTopic | null {
  return state.topics.find((topic) => topic.id === state.activeTopicId) ?? null;
}

/** 用当前话题做第二个检索 query；没有话题时返回空串。 */
export function activeTopicQuery(state: ChatState): string {
  const topic = activeTopic(state);
  if (!topic) return "";
  return [topic.title, topic.summary, ...topic.keywords].filter(Boolean).join(" ");
}

/** 当前这一轮实际生效的语气：会话里的优先，没有就用她自己的整体状态。 */
export function effectiveTone(conversation: ChatState, own: VirgoState): ChatTone {
  if (conversation.tone !== DEFAULT_TONE) return conversation.tone;
  return own.tone;
}

/** 实际生效的长度倾向：会话里有自己的乘数就用它，否则用她自己的。 */
export function effectiveLengthBias(conversation: ChatState, own: VirgoState): number {
  if (conversation.lengthBias !== DEFAULT_LENGTH_BIAS) return conversation.lengthBias;
  return own.lengthBias;
}

/** 把一次会话的短期倾向轻度带给"她自己"，让它能跨会话慢慢衰减。 */
export function carryIntoVirgoState(own: VirgoState, conversation: ChatState, now: Date): VirgoState {
  return {
    updatedAt: now.toISOString(),
    lastActiveAt: now.toISOString(),
    tone: conversation.tone !== DEFAULT_TONE ? conversation.tone : own.tone,
    lengthBias: clampLengthBias(own.lengthBias + (conversation.lengthBias - own.lengthBias) * 0.25),
  };
}

/** 用户的话里出现 paused 话题的关键词时，把它重新变成 active。 */
export function activatePausedTopicForCue(state: ChatState, text: string, now: Date): ChatState {
  const cue = text.trim();
  if (!cue) return state;
  const active = state.topics.find((topic) => topic.id === state.activeTopicId);
  const activeHit = active ? topicScore(active, cue) : 0;
  const candidates = state.topics
    .filter((topic) => topic.status === "paused")
    .map((topic) => ({ topic, score: topicScore(topic, cue) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best || best.score <= activeHit) return state;
  const topics = state.topics.map((topic) => {
    if (topic.id === best.topic.id) return { ...topic, status: "active" as const, lastActiveAt: now.toISOString() };
    if (topic.id === state.activeTopicId) return { ...topic, status: "paused" as const };
    return topic;
  });
  return { ...state, topics, activeTopicId: best.topic.id, updatedAt: now.toISOString() };
}

function topicScore(topic: ChatTopic, text: string): number {
  let score = 0;
  if (topic.title && topic.title.length >= 2 && text.includes(topic.title)) score += 3;
  for (const keyword of topic.keywords) {
    if (keyword.length >= 2 && text.includes(keyword)) score += 1;
  }
  return score;
}

/**
 * 合并模型给出的话题更新。
 *
 * 模型只负责"聊到哪了"；id、上限、时间、引用合法性由代码守。
 * 模型给的 topic 没有 id 时，是新建；有 id 且匹配旧话题时，沿用旧 id。
 */
export function applyChatStateUpdate(
  previous: ChatState,
  parsed: unknown,
  options: {
    now: Date;
    allowedMemoryIds?: ReadonlySet<string>;
    onTopicSeeds?: readonly { text: string; sourceMemoryIds?: readonly string[] }[];
    userAt?: string | null;
    agentAt?: string | null;
  },
): ChatState {
  if (typeof parsed !== "object" || parsed === null) {
    return {
      ...previous,
      updatedAt: options.now.toISOString(),
      lastUserAt: options.userAt ?? previous.lastUserAt,
      lastAgentAt: options.agentAt ?? previous.lastAgentAt,
    };
  }
  const root = parsed as Record<string, unknown>;
  const previousById = new Map(previous.topics.map((topic) => [topic.id, topic]));
  // 模型没给 topics 字段（或格式坏了）时保留旧话题，不因为一次坏输出清空
  const rawTopics = Array.isArray(root["topics"]) ? root["topics"] : null;
  const topics: ChatTopic[] = rawTopics === null ? previous.topics.map((topic) => ({ ...topic })) : [];
  for (const raw of rawTopics ?? []) {
    const record = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
    const oldId = typeof record["id"] === "string" ? record["id"] : undefined;
    const previousTopic = oldId ? previousById.get(oldId) : undefined;
    const rawSourceIds = Array.isArray(record["sourceMemoryIds"])
      ? record["sourceMemoryIds"]
      : previousTopic?.sourceMemoryIds ?? [];
    const topic = sanitizeTopic(
      {
        ...record,
        // 模型编出来的 id 不认，只有匹配上一轮的 id 才沿用；否则按新建处理
        id: previousTopic ? previousTopic.id : undefined,
        sourceMemoryIds: options.allowedMemoryIds
          ? rawSourceIds.filter((id): id is string => typeof id === "string" && options.allowedMemoryIds!.has(id))
          : rawSourceIds,
      },
      previousTopic,
      options.now,
    );
    if (topic) topics.push(topic);
  }

  // 模型只列出部分话题时，不把没提到的旧话题直接丢掉（按 paused 保留，4 个上限再裁）
  if (rawTopics !== null && rawTopics.length > 0) {
    const seen = new Set(topics.map((topic) => topic.id));
    for (const topic of previous.topics) {
      if (seen.has(topic.id)) continue;
      topics.push({ ...topic, status: "paused" });
    }
  }

  // 至多一个 active；多出来的 active 降级为 paused
  const active = topics.find((topic) => topic.status === "active");
  if (active) for (const topic of topics) if (topic.id !== active.id) topic.status = "paused";
  const limited = [...topics]
    .sort((a, b) => Number(b.status === "active") - Number(a.status === "active"))
    .slice(0, MAX_TOPICS);

  const seeds: TopicSeed[] = [...previous.pendingTopicSeeds];
  const rawSeeds = Array.isArray(root["topicSeeds"]) ? root["topicSeeds"] : options.onTopicSeeds ?? [];
  for (const raw of rawSeeds) {
    if (typeof raw !== "object" || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const text = normalizeText(record["text"], 160);
    if (!text || seeds.some((seed) => seed.text === text)) continue;
    const sourceMemoryIds = normalizeStringList(record["sourceMemoryIds"], 8, 120)
      .filter((id) => !options.allowedMemoryIds || options.allowedMemoryIds.has(id));
    seeds.push({
      id: `seed-${createHash("sha256").update(`${text}:${options.now.getTime()}`).digest("hex").slice(0, 10)}`,
      text,
      sourceMemoryIds,
      createdAt: options.now.toISOString(),
    });
    if (seeds.length >= MAX_TOPIC_SEEDS) break;
  }

  return {
    conversationId: previous.conversationId,
    updatedAt: options.now.toISOString(),
    lastUserAt: options.userAt ?? previous.lastUserAt,
    lastAgentAt: options.agentAt ?? previous.lastAgentAt,
    topics: limited,
    activeTopicId: limited.find((topic) => topic.status === "active")?.id ?? null,
    tone: isChatTone(root["tone"]) ? root["tone"] : previous.tone,
    lengthBias: root["lengthBias"] === undefined ? previous.lengthBias : clampLengthBias(root["lengthBias"]),
    pendingTopicSeeds: seeds.slice(-MAX_TOPIC_SEEDS),
  };
}

/** 取出要这轮交给模型的种子，并从缓存里移除（每条只说一次机会）。 */
export function takeTopicSeeds(state: ChatState, count = 2): { state: ChatState; seeds: TopicSeed[] } {
  const seeds = state.pendingTopicSeeds.slice(0, count);
  if (seeds.length === 0) return { state, seeds };
  const ids = new Set(seeds.map((seed) => seed.id));
  return {
    state: { ...state, pendingTopicSeeds: state.pendingTopicSeeds.filter((seed) => !ids.has(seed.id)) },
    seeds,
  };
}
