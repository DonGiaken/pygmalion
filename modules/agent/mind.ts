/**
 * 余念（afterthought）—— 她的内部状态。
 *
 * ★ 为什么需要这个：
 *   v1 的每一次输出都是"用户这句话"的函数，所以她永远在回应 —— 这就是捧哏感。
 *   真人聊天最根本的不同不是节奏，是**对方脑子里有你不掌握的东西**，
 *   他说的话是脑内状态的溢出，不是对输入的函数。
 *
 *   余念就是那个"没当场说出来的东西"：对话结束后留下的一个后续想法，
 *   过一阵（几十分钟到下一次见面）才提。
 *
 * ★ 来源约束：余念只能从**真实发生过的对话**里长出来，不允许凭空编造经历。
 */

import { logWarn } from "../shared/log.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { safeConversationFile } from "./chat-state.ts";

export interface Thought {
  id: string;
  /** 那个想法本身，一句话 */
  text: string;
  /** 它是从哪句话长出来的（原始对话片段，用于追溯） */
  source: string;
  createdAt: string;
  dueAt: string;
  /** 这件事本身有多重要（余念在短时工作记忆里属于重要的一类） */
  importance?: number;
  /** 此刻有多想说；会随时间衰减 */
  impulse?: number;
  /** impulse 上次推进的时间，避免 tick 在同一时刻重复衰减 */
  impulseAt?: string;
  status?: "pending" | "offered" | "resolved";
  lastOfferedAt?: string | null;
  attempts?: number;
  expiresAt?: string;
}

export interface Mind {
  /** 上次推进时间 */
  lastTick: string;
  thoughts: Thought[];
}

/** 余念最多留这么久，过期的丢掉（人也忘） */
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** 没说的余念，冲动大约三天减半；不会无限保持"很想说" */
const IMPULSE_HALF_LIFE_MS = 3 * 24 * 3600 * 1000;
const MIN_DUE_IMPULSE = 0.15;
/** 被提供过一次但还没机会说，至少隔这么久再给下一次机会 */
const OFFER_RETRY_MS = 6 * 3600 * 1000;
const MAX_OFFERS = 4;

export function mindPath(dir: string): string {
  return join(dir, "mind.json");
}

/** 每个会话各自的余念缓存；旧 mind.json 不再作为运行时共享文件。 */
export function conversationMindPath(dir: string, conversationId: string): string {
  return join(dir, "minds", safeConversationFile(conversationId));
}

export function loadMindForConversation(
  dir: string,
  conversationId: string,
  now: Date,
  options: { legacyFallback?: boolean } = {},
): Mind {
  const path = conversationMindPath(dir, conversationId);
  if (existsSync(path)) return tickMind(loadMindFile(path), now);
  // 旧版 mind.json 属于单联系人时代的当前会话；只允许 host 的会话显式迁移。
  if (options.legacyFallback) return tickMind(loadMind(dir), now);
  return { lastTick: now.toISOString(), thoughts: [] };
}

export function saveMindForConversation(dir: string, conversationId: string, mind: Mind): void {
  const path = conversationMindPath(dir, conversationId);
  mkdirSync(join(dir, "minds"), { recursive: true });
  writeFileSync(path, JSON.stringify(mind, null, 2), "utf8");
}

function loadMindFile(path: string): Mind {
  if (!existsSync(path)) {
    return { lastTick: new Date().toISOString(), thoughts: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Mind;
    return {
      lastTick: parsed.lastTick ?? new Date().toISOString(),
      thoughts: Array.isArray(parsed.thoughts) ? parsed.thoughts : [],
    };
  } catch (error) {
    logWarn("mind/loadMind", error);
    return { lastTick: new Date().toISOString(), thoughts: [] };
  }
}

export function loadMind(dir: string): Mind {
  return loadMindFile(mindPath(dir));
}

export function saveMind(dir: string, mind: Mind): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(mindPath(dir), JSON.stringify(mind, null, 2), "utf8");
}

/** 推进时间：丢掉太旧的余念，并让没说的冲动慢慢衰减 */
export function tickMind(mind: Mind, now: Date): Mind {
  const nowMs = now.getTime();
  const thoughts = mind.thoughts
    .filter((t) => {
      const created = new Date(t.createdAt).getTime();
      if (!Number.isFinite(created)) return false;
      const expiresAt = t.expiresAt ? new Date(t.expiresAt).getTime() : created + MAX_AGE_MS;
      if (nowMs > expiresAt) return false;
      return (t.status ?? "pending") !== "resolved";
    })
    .map((t) => {
      const created = new Date(t.createdAt).getTime();
      const threshold = t.impulseAt ? new Date(t.impulseAt).getTime() : created;
      const elapsed = Number.isFinite(threshold) ? Math.max(0, nowMs - threshold) : 0;
      const factor = Math.pow(0.5, elapsed / IMPULSE_HALF_LIFE_MS);
      return {
        ...t,
        importance: t.importance ?? 0.8,
        impulse: Math.max(0.05, (t.impulse ?? 0.8) * factor),
        impulseAt: now.toISOString(),
        status: t.status ?? "pending",
        attempts: t.attempts ?? 0,
        expiresAt: t.expiresAt ?? new Date(created + MAX_AGE_MS).toISOString(),
      } as Thought;
    });
  return { lastTick: now.toISOString(), thoughts };
}

/** 到点的余念，最早优先 */
export function dueThoughts(mind: Mind, now: Date): Thought[] {
  const t = now.getTime();
  return mind.thoughts
    .filter((x) => {
      const due = new Date(x.dueAt).getTime();
      if (!Number.isFinite(due) || due > t) return false;
      if ((x.impulse ?? 0.8) < MIN_DUE_IMPULSE) return false;
      if ((x.attempts ?? 0) >= MAX_OFFERS) return false;
      const status = x.status ?? "pending";
      if (status === "pending") return true;
      if (status !== "offered") return false;
      const last = x.lastOfferedAt ? new Date(x.lastOfferedAt).getTime() : 0;
      return t - last >= OFFER_RETRY_MS;
    })
    .sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
}

export function addThought(
  mind: Mind,
  input: { text: string; source: string; delayMs: number },
  now: Date,
): Mind {
  const thought: Thought = {
    id: randomUUID(),
    text: input.text,
    source: input.source.slice(0, 200),
    createdAt: now.toISOString(),
    dueAt: new Date(now.getTime() + input.delayMs).toISOString(),
    importance: 0.8,
    impulse: 0.8,
    impulseAt: now.toISOString(),
    status: "pending",
    lastOfferedAt: null,
    attempts: 0,
    expiresAt: new Date(now.getTime() + MAX_AGE_MS).toISOString(),
  };
  return { ...mind, thoughts: [...mind.thoughts, thought] };
}

export function consumeThought(mind: Mind, id: string): Mind {
  return { ...mind, thoughts: mind.thoughts.filter((t) => t.id !== id) };
}

/** 提供过一次：记住尝试，并把冲动压一点；不立刻删除。 */
export function markThoughtOffered(mind: Mind, id: string, now: Date): Mind {
  return {
    ...mind,
    thoughts: mind.thoughts.map((t) => t.id !== id ? t : {
      ...t,
      status: "offered",
      lastOfferedAt: now.toISOString(),
      attempts: (t.attempts ?? 0) + 1,
      impulse: Math.max(0.05, (t.impulse ?? 0.8) * 0.9),
      impulseAt: now.toISOString(),
    }),
  };
}

/** 用户接住了：上一轮提供的余念退出；没被提起的那条也随这一次回应完成。 */
export function resolveOfferedThoughts(mind: Mind): Mind {
  return { ...mind, thoughts: mind.thoughts.filter((t) => (t.status ?? "pending") !== "offered") };
}

/** 余念延迟：20 分钟到 6 小时，偏短 */
export function sampleThoughtDelay(rng: () => number): number {
  const min = 20 * 60 * 1000;
  const max = 6 * 3600 * 1000;
  // 平方使分布偏短
  return min + Math.pow(rng(), 2) * (max - min);
}
