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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export interface Thought {
  id: string;
  /** 那个想法本身，一句话 */
  text: string;
  /** 它是从哪句话长出来的（原始对话片段，用于追溯） */
  source: string;
  createdAt: string;
  dueAt: string;
}

export interface Mind {
  /** 上次推进时间 */
  lastTick: string;
  thoughts: Thought[];
}

/** 余念最多留这么久，过期的丢掉（人也忘） */
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

export function mindPath(dir: string): string {
  return join(dir, "mind.json");
}

export function loadMind(dir: string): Mind {
  const path = mindPath(dir);
  if (!existsSync(path)) {
    return { lastTick: new Date().toISOString(), thoughts: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Mind;
    return {
      lastTick: parsed.lastTick ?? new Date().toISOString(),
      thoughts: Array.isArray(parsed.thoughts) ? parsed.thoughts : [],
    };
  } catch {
    return { lastTick: new Date().toISOString(), thoughts: [] };
  }
}

export function saveMind(dir: string, mind: Mind): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(mindPath(dir), JSON.stringify(mind, null, 2), "utf8");
}

/** 推进时间：丢掉太旧的余念 */
export function tickMind(mind: Mind, now: Date): Mind {
  const cutoff = now.getTime() - MAX_AGE_MS;
  const thoughts = mind.thoughts.filter((t) => {
    const created = new Date(t.createdAt).getTime();
    return Number.isFinite(created) && created >= cutoff;
  });
  return { lastTick: now.toISOString(), thoughts };
}

/** 到点的余念，最早优先 */
export function dueThoughts(mind: Mind, now: Date): Thought[] {
  const t = now.getTime();
  return mind.thoughts
    .filter((x) => {
      const due = new Date(x.dueAt).getTime();
      return Number.isFinite(due) && due <= t;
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
  };
  return { ...mind, thoughts: [...mind.thoughts, thought] };
}

export function consumeThought(mind: Mind, id: string): Mind {
  return { ...mind, thoughts: mind.thoughts.filter((t) => t.id !== id) };
}

/** 余念延迟：20 分钟到 6 小时，偏短 */
export function sampleThoughtDelay(rng: () => number): number {
  const min = 20 * 60 * 1000;
  const max = 6 * 3600 * 1000;
  // 平方使分布偏短
  return min + Math.pow(rng(), 2) * (max - min);
}
