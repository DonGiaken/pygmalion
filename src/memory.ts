/**
 * 记忆层。
 *
 * 设计依据：
 * - docs/spec-subject.md §1.4  人格锁定，记忆是快变量
 * - docs/spec-subject.md §2.4  衰减与差异化衰减
 * - docs/feature-social-browsing.md §3  印象而非存档
 * - docs/feature-personality-init.md §5  冲突消解
 *
 * ★ 本层只存"关于用户的事实"和"她的状态"，不存人格。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { Episode, Fact, Impression, Turn } from "./types.ts";

// ---------------------------------------------------------------- 文本工具

/**
 * 中文没有空格，用**字符二元组**做轻量分词。
 * 对"猫""面试""妈妈"这类短词的共现判断够用，且不需要引入分词库。
 */
export function tokenize(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();

  const tokens: string[] = [];

  for (const chunk of normalized.split(" ")) {
    if (!chunk) continue;
    // ASCII 词整体保留
    if (/^[a-z0-9]+$/.test(chunk)) {
      tokens.push(chunk);
      continue;
    }
    // 中文按二元组切分；单字也保留，便于短词匹配
    if (chunk.length === 1) {
      tokens.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i++) {
      tokens.push(chunk.slice(i, i + 2));
    }
  }

  return tokens;
}

export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function daysSince(iso: string, now: Date): number {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 0;
  return Math.max(0, (now.getTime() - then) / 86_400_000);
}

// ---------------------------------------------------------------- 存储

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // 坏行跳过，不要让一行脏数据毁掉整个记忆
    }
  }
  return out;
}

function writeJsonl<T>(path: string, rows: readonly T[]): void {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf8");
}

export interface NewFactInput {
  text: string;
  confidence?: number;
  importance?: number;
  keywords?: string[];
}

export class MemoryStore {
  dir: string;
  facts: Fact[] = [];
  impressions: Impression[] = [];
  episodes: Episode[] = [];
  history: Turn[] = [];

  constructor(dir: string) {
    this.dir = dir;
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  load(): void {
    mkdirSync(this.dir, { recursive: true });
    this.facts = readJsonl<Fact>(this.path("facts.jsonl"));
    this.impressions = readJsonl<Impression>(this.path("impressions.jsonl"));
    this.episodes = readJsonl<Episode>(this.path("episodes.jsonl"));
    this.history = readJsonl<Turn>(this.path("history.jsonl"));
  }

  saveFacts(): void {
    writeJsonl(this.path("facts.jsonl"), this.facts);
  }

  saveHistory(): void {
    writeJsonl(this.path("history.jsonl"), this.history);
  }

  saveImpressions(): void {
    writeJsonl(this.path("impressions.jsonl"), this.impressions);
  }

  saveEpisodes(): void {
    writeJsonl(this.path("episodes.jsonl"), this.episodes);
  }

  appendTurn(turn: Turn): void {
    this.history.push(turn);
  }

  /** 最近 n 轮，按时间正序 */
  recentTurns(n: number): Turn[] {
    return this.history.slice(-n);
  }

  // ------------------------------------------------------------ 事实写入

  /**
   * 写入抽取到的事实。
   *
   * 三条规则（见 docs/feature-personality-init.md §5）：
   *  1. 高度重合 → 视为重复，刷新时间与置信度，不新增
   *  2. 中度重合 → 视为**可能矛盾**，两条都保留（时间戳优先，不静默覆盖）
   *  3. 否则 → 新增
   *
   * @returns 新增的条数与更新的条数
   */
  addFacts(inputs: readonly NewFactInput[]): { added: number; merged: number } {
    let added = 0;
    let merged = 0;
    const now = new Date().toISOString();

    for (const input of inputs) {
      const text = input.text.trim();
      if (!text) continue;

      const tokens = tokenize(text);
      const keywords = input.keywords?.length ? input.keywords : tokens.slice(0, 6);

      let bestMatch: Fact | null = null;
      let bestScore = 0;

      for (const fact of this.facts) {
        if (fact.supersededBy) continue;
        const score = jaccard(tokens, tokenize(fact.text));
        if (score > bestScore) {
          bestScore = score;
          bestMatch = fact;
        }
      }

      if (bestMatch && bestScore >= 0.85) {
        // 重复：刷新，并轻微提升置信度（多次提到同一件事 → 更可信）
        bestMatch.confidence = Math.min(1, bestMatch.confidence + 0.1);
        bestMatch.updatedAt = now;
        merged++;
        continue;
      }

      const fact: Fact = {
        id: randomUUID(),
        text,
        confidence: input.confidence ?? 0.7,
        importance: input.importance ?? 0.5,
        keywords,
        source: "user",
        createdAt: now,
        updatedAt: now,
      };

      // 中度重合：标记为可能的改口，让 prompt 知道"她可能记岔了"
      if (bestMatch && bestScore >= 0.5) {
        fact.revision = (bestMatch.revision ?? 1) + 1;
      }

      this.facts.push(fact);
      added++;
    }

    this.saveFacts();
    return { added, merged };
  }

  /**
   * 删除一条事实 —— 用户纠正她记错的东西。
   *
   * ★ 直接移除，不是标记作废：用户说"忘掉这个"，就应该真的不在了。
   */
  forget(id: string): boolean {
    const before = this.facts.length;
    this.facts = this.facts.filter((fact) => fact.id !== id);
    if (this.facts.length === before) return false;
    this.saveFacts();
    return true;
  }

  /** 找出可能互相矛盾的事实对（供 prompt 提示"她可能想问一下"） */
  detectConflicts(facts: readonly Fact[]): Array<[Fact, Fact]> {
    const pairs: Array<[Fact, Fact]> = [];
    for (let i = 0; i < facts.length; i++) {
      for (let j = i + 1; j < facts.length; j++) {
        const a = facts[i];
        const b = facts[j];
        if (!a || !b) continue;
        const score = jaccard(tokenize(a.text), tokenize(b.text));
        if (score >= 0.5 && score < 0.85) pairs.push([a, b]);
      }
    }
    return pairs;
  }

  // ------------------------------------------------------------ 检索

  /**
   * 检索与当前输入相关的事实。
   *
   * 没有向量库，用「时间衰减 + 字符二元组重合 + 重要性」加权。
   * 见 docs/spec-subject.md —— 权重是核心机制。
   */
  retrieve(query: string, limit: number, now: Date): Fact[] {
    const queryTokens = tokenize(query);
    const alive = this.facts.filter((f) => !f.supersededBy);

    const scored = alive.map((fact) => {
      const age = daysSince(fact.updatedAt, now);
      // 30 天半衰期
      const recency = Math.exp(-age / 30);
      const overlap = jaccard(tokenize(fact.text), queryTokens);
      const score =
        0.30 * recency + 0.45 * overlap + 0.25 * fact.importance * fact.confidence;
      return { fact, score };
    });

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => entry.fact);
  }

  /** 按重要性取事实（用于自我描述的涌现） */
  topByImportance(limit: number): Fact[] {
    return [...this.facts]
      .filter((f) => !f.supersededBy)
      .sort((a, b) => b.importance * b.confidence - a.importance * a.confidence)
      .slice(0, limit);
  }

  // ------------------------------------------------------------ 遗忘

  /**
   * 归档已经很旧、且不重要的记忆。
   *
   * 见 docs/spec-subject.md：**归档而非删除**。
   * 遗忘必须存在，否则记忆库会变成噪音仓库。
   */
  applyForgetting(now: Date): number {
    const keep: Fact[] = [];
    const archive: Fact[] = [];
    const archivePath = this.path("facts.archive.jsonl");

    for (const fact of this.facts) {
      const age = daysSince(fact.updatedAt, now);
      // 重要的事实几乎不会忘；不重要的 60 天后归档
      const lifespanDays = 20 + fact.importance * 400 + fact.confidence * 60;
      if (age > lifespanDays) archive.push(fact);
      else keep.push(fact);
    }

    if (archive.length > 0) {
      appendFileSync(
        archivePath,
        archive.map((row) => JSON.stringify(row)).join("\n") + "\n",
        "utf8",
      );
      this.facts = keep;
      this.saveFacts();
    }

    return archive.length;
  }

  get factCount(): number {
    return this.facts.filter((f) => !f.supersededBy).length;
  }
}
