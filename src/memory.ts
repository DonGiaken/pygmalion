/**
 * Associative memory, first incremental implementation (docs/feature-associative-memory.md).
 * Evidence/episodes, mutable representations and transient activations are distinct.
 * SQLite remains authoritative; an optional durable outbox projects typed nodes/edges to SurrealDB.
 * Retrieval is read-only. Explicit successful-turn activation affects accessibility/stability,
 * never truth confidence. Legacy data remains unbound until an explicit migration is approved.
 * Embeddings are candidate signals: same model AND dimensions, otherwise lexical fallback.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  bigramVector,
  cosine,
  EMBED_BATCH_LIMIT,
  getEmbedder,
  isSyncEmbedder,
  type Embedder,
} from "./embed.ts";
import { rngFromEnv } from "./rng.ts";
import type { Fact, Turn } from "./types.ts";
import { atomic, MemoryGraph } from "./memory/graph.ts";
import { createSurrealMemoryProjectionFromEnv } from "./memory/surreal.ts";
import type { MemoryActivation, MemoryBinding, MemoryProjection, MemoryWriteContext, RecallOptions } from "./memory/model.ts";
export type { MemoryWriteContext, RecallOptions } from "./memory/model.ts";

// ---------------------------------------------------------------- 文本工具

/**
 * 中文没有空格，用**字符二元组**做轻量分词。
 * 对"猫""面试""妈妈"这类短词的共现判断够用，且不需要引入分词库。
 * 现在只用于：降级检索、改口/冲突判断的兜底相似度。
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

let warned = false;
function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(message);
}

// ---------------------------------------------------------------- 相似度阈值

/** Engineering defaults for associative candidates; not empirically calibrated truth boundaries. */
const SIM_ASSOC = 0.65; // Candidate association threshold, not a truth/contradiction boundary.
/** Lexical association fallback threshold. */
const LINK_JAC = 0.3;
/** 每条记忆最多带几条联觉联想（避免资料块膨胀） */
const LINK_LIMIT = 3;

// ---------------------------------------------------------------- 印象动力学（可调整的工程初值）

/** Explicit direct activation boost, bounded and cooldown-gated. */
const RECALL_BOOST = 0.08;
/** 被联想"带出"的强化量 —— 间接想起，比直接回忆弱一半 */
const ASSOC_BOOST = 0.04;
/** 扩散一跳的权重衰减 */
const HOP_DECAY = 0.5;
/** 扩散阈值（同空间余弦；降级 Jaccard 用 LINK_JAC） */
const SPREAD_THRESHOLD = 0.45;
/** 扩散总上限与每跳上限（联想是受限的，不能把全库串进 prompt） */
const SPREAD_MAX = 6;
const HOP1_MAX = 4;
const HOP2_MAX = 3;

/**
 * Initial stability / true half-life (days), an engineering heuristic rather than a neuroscience claim.
 * Importance ≥0.7 → 90 days; ≥0.4 → 30 days; otherwise 7 days.
 * R(t) = strength × 2^(-days/stability); meaningful spaced activations may extend stability.
 */
export function halfLifeDays(importance: number): number {
  if (importance >= 0.7) return 90;
  if (importance >= 0.4) return 30;
  return 7;
}

/**
 * Legacy text utility; ingestion no longer concatenates records by semantic similarity.
 * 互不包含 → "旧；新"追加；新文本更完整 → 用新的；旧更完整 → 不动。
 */
export function mergeText(oldText: string, nextText: string): string {
  if (!oldText.includes(nextText) && !nextText.includes(oldText)) {
    return `${oldText}；${nextText}`;
  }
  if (nextText.length > oldText.length) return nextText;
  return oldText;
}

/** 按权重无放回抽样（权重即"被联想到的概率"，印象分越高越容易被带出） */
function weightedSample<T extends { weight: number }>(
  pool: readonly T[],
  take: number,
  rng: () => number,
): T[] {
  const items = [...pool];
  const out: T[] = [];
  while (out.length < take && items.length > 0) {
    const total = items.reduce((sum, it) => sum + it.weight, 0);
    if (total <= 0) break;
    let roll = rng() * total;
    let index = 0;
    for (let i = 0; i < items.length; i++) {
      roll -= items[i]!.weight;
      if (roll <= 0) {
        index = i;
        break;
      }
    }
    const chosen = items.splice(index, 1)[0];
    if (chosen) out.push(chosen);
  }
  return out;
}

// ---------------------------------------------------------------- 存储行

interface Row {
  id: string;
  kind: string;
  text: string;
  embedding: Float32Array | null;
  embeddingModel: string | null;
  strength: number;
  importance: number;
  confidence: number;
  valence: number | null;
  intensity: number | null;
  keywords: string[];
  source: string;
  revision: number;
  supersededBy: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number | null;
  accessCount: number;
  /** strength 的锚点时间（秒）：衰减从这里起算，每次强化时刷新 */
  strengthAt: number | null;
  /** 可随有效回忆增长的半衰期（天），与事实置信度无关。 */
  stability: number;
  /** 图像记忆主行的结构化印象（palette/mood/composition/尺寸），JSON 文本 */
  meta: string | null;
  /** 图像概念行 → 主行 id（image-detail → image） */
  groupId: string | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'fact',
  text TEXT NOT NULL,
  embedding BLOB,
  embedding_model TEXT,
  strength REAL NOT NULL DEFAULT 1,
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.7,
  valence REAL,
  intensity REAL,
  keywords TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'user',
  revision INTEGER NOT NULL DEFAULT 1,
  superseded_by TEXT,
  meta TEXT,
  group_id TEXT,
  archived_at REAL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  last_accessed_at REAL,
  access_count INTEGER NOT NULL DEFAULT 0,
  strength_at REAL,
  stability REAL
);
CREATE INDEX IF NOT EXISTS memories_live ON memories(kind, archived_at);
CREATE INDEX IF NOT EXISTS memories_group ON memories(group_id);
`;

/**
 * 联觉链接表：文字事实 ↔ 图像记忆的关联（docs/feature-image-memory.md §10）。
 * a_id 恒为 fact、b_id 恒为 image（一对一条，kind 固定 'fact-image'）。
 */
const LINKS_DDL = `
CREATE TABLE IF NOT EXISTS memory_links (
  a_id TEXT NOT NULL,
  b_id TEXT NOT NULL,
  strength REAL NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'fact-image',
  created_at REAL NOT NULL,
  last_accessed_at REAL,
  access_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (a_id, b_id)
);
CREATE INDEX IF NOT EXISTS memory_links_a ON memory_links(a_id);
CREATE INDEX IF NOT EXISTS memory_links_b ON memory_links(b_id);
`;

export interface NewFactInput {
  text: string;
  confidence?: number;
  importance?: number;
  keywords?: string[];
  valence?: number | null;
  intensity?: number | null;
  /**
   * 来源（默认 "user"）。见 types.ts Fact.source。
   *
   * 外部见闻允许进 representations；当前实现将 browse 的 confidence/importance
   * 夹在低档。这是可调整的工程策略，不是已确认的产品定律。
   */
  source?: "user" | "inference" | "browse";
  /**
   * 原始发生时间（epoch 秒）。
   *
   * ★ 只有"历史重放重建"会传：把聊天记录里那条消息的时间作为记忆的
   *   发生时间，衰减与 recall 的时间加权才按**真实过去**计算，
   *   而不是按"重建当天"算 —— 否则旧记忆会被当成昨天刚发生的。
   *   日常抽取不传，默认取写入时刻。
   */
  createdAt?: number;
  updatedAt?: number;
}

/**
 * 浏览见闻的置信度 / 重要性硬区间。
 *
 * ★ 无论 LLM 输出什么，落库时都被夹在这里（写入与合并都夹）：
 *   "相对清楚的可以不高，但要有" —— 有，但永远是低权重。
 */
export const BROWSE_CONF_RANGE: readonly [number, number] = [0.3, 0.6];
export const BROWSE_IMP_RANGE: readonly [number, number] = [0.2, 0.5];

/** 图查要素的一次命中（docs/feature-image-memory.md §11.3） */
export interface ElementMatch {
  elementId: string;
  imageId: string;
  caption: string;
  label: string;
  sim: number;
}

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
  writeFileSync(
    path,
    rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""),
    "utf8",
  );
}

function toIso(epoch: number): string {
  return new Date(epoch * 1000).toISOString();
}

// ---------------------------------------------------------------- MemoryStore

export class MemoryStore {
  dir: string;
  /** 对话窗口（工作记忆），与长期记忆分开存 */
  history: Turn[] = [];

  private db: DatabaseSync | null = null;
  private graph!: MemoryGraph;
  private projection: MemoryProjection | null;
  private dataVersion: number | null = null;
  private rows: Row[] = [];
  private embedder: Embedder;
  private embedChain: Promise<void> = Promise.resolve();
  private lastQueryText = "";
  private lastQueryVec: Float32Array | null = null;
  /** 联觉链接（fact ↔ image），内存镜像，写时同步 */
  private linkRows: Array<{ aId: string; bId: string; strength: number }> = [];
  /** 联想扩散的采样随机源（测试注入确定性种子） */
  private assocRng: () => number;

  constructor(dir: string, embedder?: Embedder, rng?: () => number, projection?: MemoryProjection | null) {
    this.dir = dir;
    // 可注入（测试用假云端 embedder，验证异步补算链路）
    this.embedder = embedder ?? getEmbedder();
    this.assocRng = rng ?? rngFromEnv();
    this.projection = projection === undefined ? createSurrealMemoryProjectionFromEnv() : projection;
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private open(): DatabaseSync {
    if (this.db) {
      const version = Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
      if (this.dataVersion !== version) {
        this.rows = this.readRows(this.db);
        this.linkRows = this.readLinks(this.db);
        this.dataVersion = version;
      }
      return this.db;
    }
    mkdirSync(this.dir, { recursive: true });
    const db = new DatabaseSync(this.path("memories.sqlite3"));
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA busy_timeout=5000");
    // ★ 顺序不能换：旧库（没有 meta / group_id 列）必须先 ALTER 补列，
    //   再跑 DDL —— 因为 DDL 里的 CREATE INDEX memories_group ON memories(group_id)
    //   要求列已存在。新库表还没建，ALTER 会失败，幂等吞掉即可。
    //   （2026-12-08 服务器部署踩过：反着来会 "no such column: group_id" 启动崩溃。）
    for (const stmt of [
      "ALTER TABLE memories ADD COLUMN meta TEXT",
      "ALTER TABLE memories ADD COLUMN group_id TEXT",
      "ALTER TABLE memories ADD COLUMN strength_at REAL",
      "ALTER TABLE memories ADD COLUMN stability REAL",
    ]) {
      try {
        db.exec(stmt);
      } catch {
        /* 列已存在 / 表还不存在（新库） */
      }
    }
    db.exec(DDL);
    db.exec(LINKS_DDL);
    this.graph = new MemoryGraph(db, resolve(this.path("memories.sqlite3")));
    this.db = db;
    this.dataVersion = Number(db.prepare("PRAGMA data_version").get()!.data_version);
    return db;
  }

  // ------------------------------------------------------------ 载入与迁移

  load(): void {
    mkdirSync(this.dir, { recursive: true });
    this.history = readJsonl<Turn>(this.path("history.jsonl"));

    const db = this.open();
    this.migrateLegacyFacts(db);
    this.rows = this.readRows(db);
    this.linkRows = this.readLinks(db);
    // 缺向量 / 模型不符的行（上次云端失败、换过 EMBED_MODEL）在这里补齐
    this.reindexMissing();
  }

  /** 旧 facts.jsonl → memories 表。只做一次；成功后才把旧文件改名。 */
  private migrateLegacyFacts(db: DatabaseSync): boolean {
    const legacy = this.path("facts.jsonl");
    if (!existsSync(legacy)) return false;
    const count = db
      .prepare("SELECT COUNT(*) FROM memories")
      .get() as { "COUNT(*)": number };
    if (count["COUNT(*)"] > 0) return false;

    const facts = readJsonl<Fact>(legacy);
    for (const fact of facts) {
      this.insertRow(db, {
        kind: "fact",
        text: fact.text,
        strength: fact.strength ?? 1,
        importance: fact.importance ?? 0.5,
        confidence: fact.confidence ?? 0.7,
        valence: fact.valence ?? null,
        intensity: fact.intensity ?? null,
        keywords: fact.keywords ?? [],
        source: fact.source ?? "user",
        revision: fact.revision ?? 1,
        supersededBy: fact.supersededBy ?? null,
        createdAt: Date.parse(fact.createdAt) / 1000 || Date.now() / 1000,
        updatedAt: Date.parse(fact.updatedAt) / 1000 || Date.now() / 1000,
        id: fact.id,
      });
    }
    // 迁移成功才改名：旧文件不删，只是不再当作活数据
    renameSync(legacy, legacy + ".migrated");
    return true;
  }

  private readRows(db: DatabaseSync): Row[] {
    const stmt = db.prepare(
      "SELECT id, kind, text, embedding, embedding_model, strength, importance, " +
        "confidence, valence, intensity, keywords, source, revision, superseded_by, " +
        "meta, group_id, archived_at, created_at, updated_at, last_accessed_at, " +
        "access_count, strength_at, stability FROM memories",
    );
    const rows: Row[] = [];
    for (const r of stmt.all() as Array<Record<string, unknown>>) {
      rows.push({
        id: String(r.id),
        kind: String(r.kind),
        text: String(r.text),
        embedding: r.embedding instanceof Uint8Array && r.embedding.byteLength > 0
          ? this.blobToVec(r.embedding)
          : null,
        embeddingModel: r.embedding_model === null ? null : String(r.embedding_model),
        strength: Number(r.strength),
        importance: Number(r.importance),
        confidence: Number(r.confidence),
        valence: r.valence === null ? null : Number(r.valence),
        intensity: r.intensity === null ? null : Number(r.intensity),
        keywords: JSON.parse(String(r.keywords || "[]")) as string[],
        source: String(r.source),
        revision: Number(r.revision),
        supersededBy: r.superseded_by === null ? null : String(r.superseded_by),
        meta: r.meta === null ? null : String(r.meta),
        groupId: r.group_id === null ? null : String(r.group_id),
        archivedAt: r.archived_at === null ? null : Number(r.archived_at),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
        lastAccessedAt: r.last_accessed_at === null ? null : Number(r.last_accessed_at),
        accessCount: Number(r.access_count),
        strengthAt: r.strength_at === null ? null : Number(r.strength_at),
        stability: r.stability === null ? halfLifeDays(Number(r.importance)) : Number(r.stability),
      });
    }
    return rows;
  }

  private blobToVec(blob: Uint8Array): Float32Array | null {
    if (!blob.byteLength || blob.byteLength % 4 !== 0) return null;
    const vec = new Float32Array(blob.byteLength / 4);
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    for (let i = 0; i < vec.length; i++) {
      vec[i] = view.getFloat32(i * 4, true);
    }
    return vec.every(Number.isFinite) ? vec : null;
  }

  private vecToBlob(vec: Float32Array): Uint8Array {
    const blob = new Uint8Array(vec.length * 4);
    const view = new DataView(blob.buffer);
    for (let i = 0; i < vec.length; i++) {
      view.setFloat32(i * 4, vec[i]!, true);
    }
    return blob;
  }

  // ------------------------------------------------------------ 事实写入

  private insertRow(
    db: DatabaseSync,
    input: {
      id?: string;
      kind?: string;
      text: string;
      strength?: number;
      importance?: number;
      confidence?: number;
      valence?: number | null;
      intensity?: number | null;
      keywords?: string[];
      source?: string;
      revision?: number;
      supersededBy?: string | null;
      meta?: string | null;
      groupId?: string | null;
      createdAt: number;
      updatedAt: number;
    },
  ): Row {
    const now = Date.now() / 1000;
    const id = input.id ?? randomUUID();
    const text = input.text.trim();
    const bounded = (value: number | undefined, fallback: number, min = 0, max = 1) =>
      Math.max(min, Math.min(max, value !== undefined && Number.isFinite(value) ? value : fallback));
    const importance = bounded(input.importance, 0.5);
    const row: Row = {
      id,
      kind: input.kind ?? "fact",
      text,
      embedding: null,
      embeddingModel: null,
      strength: bounded(input.strength, 1),
      importance,
      confidence: bounded(input.confidence, 0.7),
      valence: input.valence == null ? null : bounded(input.valence, 0, -1, 1),
      intensity: input.intensity == null ? null : bounded(input.intensity, 0),
      keywords: input.keywords?.length ? input.keywords : tokenize(text).slice(0, 6),
      source: input.source ?? "user",
      revision: input.revision ?? 1,
      supersededBy: input.supersededBy ?? null,
      meta: input.meta ?? null,
      groupId: input.groupId ?? null,
      archivedAt: null,
      createdAt: input.createdAt !== undefined && Number.isFinite(input.createdAt) ? input.createdAt : now,
      updatedAt: input.updatedAt !== undefined && Number.isFinite(input.updatedAt) ? input.updatedAt : now,
      lastAccessedAt: null,
      accessCount: 0,
      strengthAt: null,
      stability: halfLifeDays(importance),
    };
    db.prepare(
      "INSERT INTO memories (id, kind, text, embedding, embedding_model, strength, " +
        "importance, confidence, valence, intensity, keywords, source, revision, " +
        "superseded_by, meta, group_id, archived_at, created_at, updated_at, " +
        "last_accessed_at, access_count, strength_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, NULL)",
    ).run(
      row.id,
      row.kind,
      row.text,
      null,
      null,
      row.strength,
      row.importance,
      row.confidence,
      row.valence,
      row.intensity,
      JSON.stringify(row.keywords),
      row.source,
      row.revision,
      row.supersededBy,
      row.meta,
      row.groupId,
      row.createdAt,
      row.updatedAt,
    );
    this.rows.push(row);
    return row;
  }

  /** 兜底 embedder 可以同步给向量；云端只能异步，先返回 null */
  private syncEmbed(text: string): Float32Array | null {
    if (isSyncEmbedder(this.embedder)) return bigramVector(text);
    return null;
  }

  private setVector(db: DatabaseSync, row: Row, vec: Float32Array): void {
    this.open();
    if (!this.rows.includes(row)) return; // deleted while an embedding request was in flight
    if (vec.length === 0 || !vec.every(Number.isFinite)) throw new Error("Invalid memory vector");
    this.mutate(() => {
      db.prepare("UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ?")
        .run(this.vecToBlob(vec), this.embedder.model, row.id);
      row.embedding = vec;
      row.embeddingModel = this.embedder.model;
      this.projectRow(row);
    });
  }

  /** Exact deduplication only: similarity is a retrieval signal, not identity or truth. */
  addFacts(inputs: readonly NewFactInput[], context?: MemoryWriteContext): { added: number; merged: number } {
    const db = this.open();
    return this.mutate(() => {
      if (context) this.graph.register(context);
      let added = 0;
      let merged = 0;
      const now = context?.evidence.occurredAt ?? Date.now() / 1000;
      for (const input of inputs) {
        const text = input.text.trim();
        if (!text) continue;
        const source = input.source ?? "user";
        const match = this.rows.find((r) => r.kind === "fact" &&
          r.text === text && r.source === source && this.sameIdentity(r.id, context) &&
          ((!r.supersededBy && !r.archivedAt) ||
            (context && this.graph.binding(r.id)?.evidenceIds.includes(context.evidence.id))));
        if (match) {
          if (context) this.graph.bind(match.id, context);
          // Replays and paraphrases are not independent evidence. No confidence/time/strength inflation.
          this.projectRow(match);
          merged++;
          continue;
        }
        const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
        const row = this.insertRow(db, {
          text, source,
          confidence: source === "browse"
            ? clamp(input.confidence ?? 0.5, ...BROWSE_CONF_RANGE) : clamp(input.confidence ?? 0.7),
          importance: source === "browse"
            ? clamp(input.importance ?? 0.3, ...BROWSE_IMP_RANGE) : clamp(input.importance ?? 0.5),
          keywords: input.keywords, valence: input.valence, intensity: input.intensity,
          createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now,
        });
        if (context) this.graph.bind(row.id, context);
        const vector = this.syncEmbed(text);
        if (vector) this.setVector(db, row, vector);
        else this.queueEmbed([row]);
        this.projectRow(row);
        this.linkFactToImages(row.id);
        added++;
      }
      return { added, merged };
    });
  }

  private sameIdentity(id: string, context?: MemoryWriteContext): boolean {
    const b = this.graph.binding(id);
    if (!context) return !b;
    return !!b && b.scopeId === context.evidence.scopeId && b.observerId === context.evidence.observerId &&
      b.epistemic === (context.epistemic ?? (context.evidence.source === "user" ? "reported" : "inferred")) &&
      b.representation === (context.representation ?? "semantic") &&
      JSON.stringify(b.subjectIds) === JSON.stringify([...new Set(context.subjectIds ?? [])].sort());
  }

  /** Explicit, evidence-backed reinterpretation. Keeps the old version and source references. */
  reviseFact(id: string, input: NewFactInput, context: MemoryWriteContext): Fact {
    this.open();
    const old = this.rows.find((r) => r.id === id && r.kind === "fact" && !r.supersededBy);
    if (!old || !this.sameIdentity(id, context)) throw new Error("Revision identity/scope mismatch");
    if (!input.text.trim() || input.text.trim() === old.text) throw new Error("Revision needs a changed representation");
    return this.mutate(() => {
      this.graph.register(context);
      // A revision is a fresh version, not a merge into an unrelated existing representation.
      const next = this.insertRow(this.open(), {
        text: input.text, source: old.source,
        confidence: Math.max(0, Math.min(1, input.confidence ?? old.confidence)),
        importance: Math.max(0, Math.min(1, input.importance ?? old.importance)),
        keywords: input.keywords, valence: input.valence ?? old.valence, intensity: input.intensity ?? old.intensity,
        createdAt: context.evidence.occurredAt, updatedAt: context.evidence.occurredAt,
        revision: old.revision + 1,
      });
      this.graph.bind(next.id, context);
      const vector = this.syncEmbed(next.text);
      if (vector) this.setVector(this.open(), next, vector);
      else this.queueEmbed([next]);
      old.supersededBy = next.id;
      this.open().prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(next.id, id);
      this.open().prepare("UPDATE memories SET revision = ? WHERE id = ?").run(next.revision, next.id);
      this.graph.link(next.id, id, "revises", context.evidence.scopeId);
      this.projectRow(old);
      this.projectRow(next);
      this.linkFactToImages(next.id);
      return this.rowToFact(next);
    });
  }

  private mutate<T>(fn: () => T): T {
    const db = this.open();
    try { return atomic(db, fn); }
    catch (error) {
      this.rows = this.readRows(db);
      this.linkRows = this.readLinks(db);
      throw error;
    }
  }

  private projectRow(row: Row): void {
    this.graph.trace(row.id, {
      ...this.rowToFact(row), embedding: row.embedding ? Array.from(row.embedding) : null,
      embeddingDimension: row.embedding?.length ?? null, strengthAt: row.strengthAt,
      archivedAt: row.archivedAt, groupId: row.groupId,
    });
  }

  async flushProjection(): Promise<void> {
    this.open();
    if (this.projection) await this.graph.flush(this.projection);
  }

  get pendingProjectionCount(): number { this.open(); return this.graph.pending; }
  get projectionCommitUnconfirmed(): boolean { this.open(); return this.graph.commitUnconfirmed; }

  // ------------------------------------------------------------ 图像记忆写入

  /**
   * 写入一条图像记忆：主行（kind='image'，图向量）+ 概念行（kind='image-detail'）。
   *
   * 与文字事实的差异（见 docs/feature-image-memory.md）：
   *   - 主行 embedding 是**图向量**，在编码时算好、这里一次落库；
   *     MemoryStore 不保存原始像素；失败以概念文字兜底，不用 caption 冒充图向量。
   *   - 概念行是文字，逐行独立 importance（细节先忘），group_id 挂到主行；
   *     回想时只聚合"还活着"的概念 → 生成图自动失真。
   *
   * @returns 主行 id
   */
  addImageMemory(input: {
    caption: string;
    concepts?: Array<{ text: string; importance?: number }>;
    vImage?: Float32Array | null;
    meta?: Record<string, unknown>;
    confidence?: number;
    importance?: number;
  }, context?: MemoryWriteContext): string {
    const db = this.open();
    return this.mutate(() => {
      if (context) {
        this.graph.register(context);
        const existing = this.rows.find((r) => r.kind === "image" && this.sameIdentity(r.id, context) &&
          this.graph.binding(r.id)?.evidenceIds.includes(context.evidence.id));
        if (existing) return existing.id;
      }
      const now = context?.evidence.occurredAt ?? Date.now() / 1000;
      const main = this.insertRow(db, {
        kind: "image",
        text: input.caption,
        confidence: input.confidence ?? 0.7,
        importance: input.importance ?? 0.6,
        meta: input.meta ? JSON.stringify(input.meta) : null,
        createdAt: now,
        updatedAt: now,
      });
      if (context) this.graph.bind(main.id, context);
      if (input.vImage) {
        this.setVector(db, main, input.vImage);
      }
      this.projectRow(main);
      // Missing image vectors never enter the TEXT queue; raw uploads have a separate retention policy.
      // Main-image retrieval can still use lexical caption matching.

      for (const concept of input.concepts ?? []) {
        const text = concept.text.trim();
        if (!text) continue;
        const detail = this.insertRow(db, {
          kind: "image-detail",
          text,
          importance: concept.importance ?? 0.3,
          confidence: input.confidence ?? 0.7,
          groupId: main.id,
          createdAt: now,
          updatedAt: now,
        });
        this.graph.inherit(detail.id, main.id);
        this.projectRow(detail);
        const vec = this.syncEmbed(detail.text);
        if (vec) {
          this.setVector(db, detail, vec);
        } else {
          this.queueEmbed([detail]);
        }
      }
      // 联觉：新图自动关联最相关的文字事实
      this.linkImageToFacts(main.id);
      return main.id;
    });
  }

  /**
   * 回想一张图：主行 + 还活着的细节概念。
   * 已归档的概念 = 她已经忘了的细节，不返回（回想时生成图会变简单）。
   */
  recallImage(id: string, options: RecallOptions = {}): {
    main: Fact | null;
    details: string[];
    meta: Record<string, unknown> | null;
    elements: Array<{ label: string; box: number[] | null; weight: number | null }>;
  } {
    this.open();
    const main = this.rows.find(
      (row) => row.id === id && row.kind === "image" && this.eligible(row, options),
    );
    if (!main) return { main: null, details: [], meta: null, elements: [] };
    const details = this.rows
      .filter(
        (row) =>
          row.kind === "image-detail" &&
          row.groupId === id &&
          !row.archivedAt &&
          !row.supersededBy,
      )
      .map((row) => row.text);
    // 要素级：还活着的要素（label + 包围框 + 显著度），回想时可见
    const elements = this.rows
      .filter(
        (row) =>
          row.kind === "image-element" &&
          row.groupId === id &&
          !row.archivedAt &&
          !row.supersededBy,
      )
      .map((row) => {
        let box: number[] | null = null;
        let weight: number | null = null;
        if (row.meta) {
          try {
            const m = JSON.parse(row.meta) as Record<string, unknown>;
            if (Array.isArray(m["box"])) box = m["box"].map(Number);
            if (typeof m["weight"] === "number") weight = m["weight"];
          } catch {
            /* 坏 meta 忽略 */
          }
        }
        return { label: row.text, box, weight };
      });
    let meta: Record<string, unknown> | null = null;
    if (main?.meta) {
      try {
        meta = JSON.parse(main.meta) as Record<string, unknown>;
      } catch {
        meta = null;
      }
    }
    return { main: main ? this.rowToFact(main) : null, details, meta, elements };
  }

  /** 按聊天消息 id 反查图像记忆行（meta.chatMessageId 在编码时挂上） */
  findImageByMessageId(messageId: string, options: RecallOptions = {}): string | null {
    this.open();
    for (const row of this.rows) {
      if (row.kind !== "image" || !row.meta || !this.eligible(row, options)) continue;
      try {
        const meta = JSON.parse(row.meta) as Record<string, unknown>;
        if (meta["chatMessageId"] === messageId) return row.id;
      } catch {
        /* 坏 meta 跳过 */
      }
    }
    return null;
  }

  // ------------------------------------------------------------ 联觉链接

  /**
   * 文字事实 ↔ 图像记忆的关联（docs/feature-image-memory.md §10）。
   *
   * 人类回忆是跨感官的：说到"团子"会闪过它蹲在窗台的照片，
   * 想起那张照片又会带出"他住在上海"。链接在写入时自动建立：
   *   - 新图落库 → 找最相关的 3 条事实
   *   - 新事实落库 → 找最相关的 3 张图
   * 相似度同空间用余弦（阈值 SIM_ASSOC），向量缺失回退 Jaccard（阈值 LINK_JAC）。
   */

  private readLinks(db: DatabaseSync): Array<{ aId: string; bId: string; strength: number }> {
    const rows = db
      .prepare("SELECT a_id, b_id, strength FROM memory_links")
      .all() as Array<{ a_id: string; b_id: string; strength: number }>;
    return rows.map((r) => ({ aId: String(r.a_id), bId: String(r.b_id), strength: Number(r.strength) }));
  }

  private insertLink(db: DatabaseSync, factId: string, imageId: string, strength: number): void {
    this.mutate(() => {
      db.prepare(
        "INSERT INTO memory_links (a_id, b_id, strength, kind, created_at) " +
          "VALUES (?, ?, ?, 'fact-image', ?) " +
          "ON CONFLICT(a_id, b_id) DO UPDATE SET strength = MAX(strength, excluded.strength)",
      ).run(factId, imageId, strength, Date.now() / 1000);
      const existing = this.linkRows.find((l) => l.aId === factId && l.bId === imageId);
      if (existing) existing.strength = Math.max(existing.strength, strength);
      else this.linkRows.push({ aId: factId, bId: imageId, strength });
      const binding = this.graph.binding(factId);
      if (binding && this.sameScope(factId, imageId)) {
        this.graph.link(factId, imageId, "associated", binding.scopeId, existing?.strength ?? strength);
      }
    });
  }

  /** 图行 ↔ 事实行的相似度：同空间余弦，否则 Jaccard（与检索同一降级链） */
  private crossSim(image: Row, fact: Row): number {
    if (image.embedding && fact.embedding && image.embeddingModel === fact.embeddingModel &&
        image.embedding.length === fact.embedding.length) {
      return Math.max(0, cosine(image.embedding, fact.embedding));
    }
    return jaccard(tokenize(image.text), tokenize(fact.text));
  }

  private linkMin(image: Row, fact: Row): number {
    const sameSpace = image.embedding && fact.embedding && image.embeddingModel === fact.embeddingModel &&
      image.embedding.length === fact.embedding.length;
    return sameSpace ? SIM_ASSOC : LINK_JAC;
  }

  /** 一张图 → 最相关的事实（最多 LINK_LIMIT 条）。返回建立的链接数 */
  linkImageToFacts(imageId: string): number {
    const db = this.open();
    const image = this.rows.find((r) => r.id === imageId && r.kind === "image" && !r.archivedAt);
    if (!image) return 0;
    const sims: Array<{ fact: Row; sim: number }> = [];
    for (const fact of this.rows) {
      if (fact.kind !== "fact" || fact.supersededBy || fact.archivedAt) continue;
      if (!this.sameScope(image.id, fact.id)) continue;
      const sim = this.crossSim(image, fact);
      if (sim >= this.linkMin(image, fact)) sims.push({ fact, sim });
    }
    sims.sort((a, b) => b.sim - a.sim);
    let n = 0;
    for (const { fact, sim } of sims.slice(0, LINK_LIMIT)) {
      this.insertLink(db, fact.id, imageId, sim);
      n++;
    }
    return n;
  }

  /** 一条事实 → 最相关的图（最多 LINK_LIMIT 张）。返回建立的链接数 */
  linkFactToImages(factId: string): number {
    const db = this.open();
    const fact = this.rows.find((r) => r.id === factId && r.kind === "fact" && !r.archivedAt);
    if (!fact) return 0;
    const sims: Array<{ image: Row; sim: number }> = [];
    for (const image of this.rows) {
      if (image.kind !== "image" || image.archivedAt) continue;
      if (!this.sameScope(image.id, fact.id)) continue;
      const sim = this.crossSim(image, fact);
      if (sim >= this.linkMin(image, fact)) sims.push({ image, sim });
    }
    sims.sort((a, b) => b.sim - a.sim);
    let n = 0;
    for (const { image, sim } of sims.slice(0, LINK_LIMIT)) {
      this.insertLink(db, fact.id, image.id, sim);
      n++;
    }
    return n;
  }

  /**
   * 查一批记忆的联觉联想。返回 Map：记忆 id → 关联的另一边。
   * 已归档/已删除的关联不返回（她忘了的东西不会"闪过"）。
   * Pure read: candidate lookup never writes access counts or reinforces memories.
   */
  associationsOf(ids: readonly string[], options: RecallOptions = {}):
    Map<string, Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string }>> {
    this.open();
    const out = new Map<string, Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string }>>();
    const byId = new Map(this.rows.map((r) => [r.id, r]));
    for (const id of new Set(ids)) {
      const seed = byId.get(id);
      if (!seed || !this.eligible(seed, options)) continue;
      const neighbors = this.graph.neighbors(id, options);
      for (const link of this.linkRows) {
        if (link.aId === id) neighbors.push({ id: link.bId, weight: link.strength });
        if (link.bId === id) neighbors.push({ id: link.aId, weight: link.strength });
      }
      const seen = new Set<string>();
      const list: Array<{ id: string; text: string; kind: string; strength: number; binding?: MemoryBinding; source?: string }> = [];
      for (const n of neighbors.sort((a, b) => b.weight - a.weight)) {
        const row = byId.get(n.id);
        if (!row || seen.has(row.id) || !this.eligible(row, options) || !this.sameScope(id, row.id)) continue;
        if (row.kind !== "fact" && row.kind !== "image") continue;
        seen.add(row.id);
        list.push({ id: row.id, text: row.text, kind: row.kind, strength: n.weight,
          binding: this.graph.binding(row.id), source: row.source });
        if (list.length === LINK_LIMIT) break;
      }
      if (list.length) out.set(id, list);
    }
    return out;
  }

  private sameScope(a: string, b: string): boolean {
    const left = this.graph.binding(a);
    const right = this.graph.binding(b);
    return left?.scopeId === right?.scopeId && left?.observerId === right?.observerId;
  }

  /** 联觉链接总数（诊断/测试用） */
  get linkCount(): number {
    return this.linkRows.length;
  }

  /** Current-model image vector for semantic comparison, not a measure of reconstruction fidelity. */
  imageVector(id: string, options: RecallOptions = {}): Float32Array | null {
    this.open();
    const row = this.rows.find((r) => r.id === id && r.kind === "image" && this.eligible(r, options));
    return row?.embeddingModel === this.embedder.model ? row.embedding : null;
  }

  /**
   * 图 → 记忆向量（编码路径，只在收到图的那一轮调用）。
   *
   * ★ 本层不持有原始像素，失败后不自动读取上传档案补算；上传保留是另一层策略。
   *   请求内重试一次；4xx（当前 EMBED_MODEL 不是多模态模型）不重试，
   *   直接放弃并一次性说明 —— 换 Qwen3-VL-Embedding 后下次发图自动恢复。
   */
  async embedImageForMemory(dataUrl: string): Promise<Float32Array | null> {
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const [vec] = await this.embedder.embedImages([dataUrl]);
        return vec ?? null;
      } catch (error) {
        lastError = (error as Error).message;
        const status = /失败 (\d{3})/.exec(lastError)?.[1];
        if (status && status.startsWith("4")) break; // 模型不支持图输入，重试无意义
      }
    }
    if (lastError.includes("失败 4")) {
      warnOnce(
        `[memory] 图向量编码失败：当前 EMBED_MODEL 可能不支持图像输入（需要多模态模型，` +
          `如 Qwen/Qwen3-VL-Embedding-8B）。\n  图像记忆仍会落库，检索走概念文字兜底。`,
      );
    }
    return null;
  }

  /** 要素编码路径用：直接批量 embed 裁片（与 embedImageForMemory 同款语义） */
  embedImages(images: string[]): Promise<(Float32Array | null)[]> {
    return this.embedder.embedImages(images);
  }

  // ------------------------------------------------------------ 要素级特征

  /**
   * 写入要素行（docs/feature-image-memory.md §11）：
   * kind='image-element'，text=label，embedding=裁片向量，group 挂主行。
   * ★ 只有拿到裁片向量的要素才落库；本层没有自动从原始资料重算的路径。
   * @returns 实际落库的要素行数
   */
  addImageElements(
    imageId: string,
    elements: readonly {
      label: string;
      box: [number, number, number, number];
      weight: number;
      vec: Float32Array;
    }[],
  ): number {
    const db = this.open();
    if (!this.rows.some((r) => r.id === imageId && r.kind === "image")) return 0;
    return this.mutate(() => {
      const now = Date.now() / 1000;
      let n = 0;
      for (const el of elements) {
        const label = el.label.trim().slice(0, 40);
        if (!label || !el.vec) continue;
        const meta = JSON.stringify({ box: el.box, weight: el.weight });
        if (this.rows.some((r) => r.kind === "image-element" && r.groupId === imageId && r.text === label && r.meta === meta)) continue;
        const row = this.insertRow(db, {
          kind: "image-element",
          text: label,
          importance: Math.max(0.15, Math.min(0.8, el.weight)),
          confidence: 0.7,
          groupId: imageId,
          meta: JSON.stringify({ box: el.box, weight: el.weight }),
          createdAt: now,
          updatedAt: now,
        });
        this.graph.inherit(row.id, imageId);
        this.setVector(db, row, el.vec);
        n++;
      }
      return n;
    });
  }

  /**
   * 图查要素（docs/feature-image-memory.md §11.3）：
   * 查询裁片向量 vs 库内全部存活的要素行（同空间余弦）。
   * 同一张图只报最像的一个要素，按相似度排序。
   */
  searchElements(queryVec: Float32Array, limit = 5, minSim = SIM_ASSOC, options: RecallOptions = {}): ElementMatch[] {
    this.open();
    const matches: ElementMatch[] = [];
    for (const row of this.rows) {
      if (row.kind !== "image-element" || row.archivedAt || row.supersededBy) continue;
      if (!this.eligible(row, options) || !row.embedding || row.embeddingModel !== this.embedder.model ||
          row.embedding.length !== queryVec.length) continue;
      const sim = Math.max(0, cosine(queryVec, row.embedding));
      if (sim < minSim) continue;
      const main = this.rows.find((r) => r.id === row.groupId && r.kind === "image");
      if (!main || main.archivedAt) continue;
      matches.push({
        elementId: row.id,
        imageId: main.id,
        caption: main.text,
        label: row.text,
        sim,
      });
    }
    matches.sort((a, b) => b.sim - a.sim);
    const seen = new Set<string>();
    const out: ElementMatch[] = [];
    for (const m of matches) {
      if (seen.has(m.imageId)) continue;
      seen.add(m.imageId);
      out.push(m);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Delete a representation and image descendants/links. Not a full source/chatlog privacy erasure. */
  forget(id: string): boolean {
    const db = this.open();
    if (!this.rows.some((r) => r.id === id)) return false;
    return this.mutate(() => {
      const ids = new Set([id]);
      // Fixed point also handles future nested image derivatives.
      for (let changed = true; changed;) {
        changed = false;
        for (const row of this.rows) if (row.groupId && ids.has(row.groupId) && !ids.has(row.id)) {
          ids.add(row.id); changed = true;
        }
      }
      for (const target of ids) {
        this.graph.remove(target);
        db.prepare("DELETE FROM memory_links WHERE a_id = ? OR b_id = ?").run(target, target);
        db.prepare("DELETE FROM memories WHERE id = ?").run(target);
      }
      this.rows = this.rows.filter((r) => !ids.has(r.id));
      this.linkRows = this.linkRows.filter((l) => !ids.has(l.aId) && !ids.has(l.bId));
      return true;
    });
  }

  /** Similarity alone cannot establish contradiction. A future verifier must supply explicit evidence. */
  detectConflicts(_facts: readonly Fact[]): Array<[Fact, Fact]> {
    return [];
  }

  // ------------------------------------------------------------ 印象动力学

  /**
   * Current accessibility: strength decayed to now with a true, adaptive half-life.
   * 锚点 = strength_at（每次强化时刷新）；旧库没有该列 → 用 updated_at。
   */
  effectiveStrength(row: Row, now: Date): number {
    const anchor = row.strengthAt ?? row.updatedAt;
    const days = Math.max(0, (now.getTime() / 1000 - anchor) / 86400);
    return Math.max(0, Math.min(1, row.strength * Math.pow(2, -days / row.stability)));
  }

  /** 公开版：按 id 查印象分（调试 / 测试 / 面板用） */
  strengthOf(id: string, now: Date = new Date(), options: RecallOptions = {}): number | null {
    this.open();
    const row = this.rows.find((r) => r.id === id);
    return row && this.graph.visible(id, options) ? this.effectiveStrength(row, now) : null;
  }

  /**
   * Explicit meaningful activation: decay first, then bounded strength/stability gain.
   * An engineering model with one-hour cooldown; no confidence or evidence inflation.
   */
  private reinforce(row: Row, alpha: number, now: Date): void {
    const db = this.open();
    const stamp = now.getTime() / 1000;
    // One-hour refractory period across turns; never move the decay anchor backwards.
    if (stamp < (row.strengthAt ?? row.createdAt) ||
        (row.lastAccessedAt !== null && stamp - row.lastAccessedAt < 3600)) return;
    const eff = this.effectiveStrength(row, now);
    const spacing = Math.min(1, Math.max(0, (stamp - (row.strengthAt ?? row.createdAt)) / 86400));
    row.strength = Math.min(1, eff + alpha);
    row.stability = Math.min(3650, row.stability * (1 + spacing * alpha * 2));
    row.strengthAt = stamp;
    row.lastAccessedAt = stamp;
    row.accessCount += 1;
    db.prepare("UPDATE memories SET strength = ?, stability = ?, strength_at = ?, last_accessed_at = ?, access_count = ? WHERE id = ?")
      .run(row.strength, row.stability, stamp, stamp, row.accessCount, row.id);
    this.projectRow(row);
  }

  /** The only recall write-back entry point: candidate retrieval and UI previews are read-only. */
  recordActivation(event: MemoryActivation): number {
    if (!event.turnId.trim() || !Number.isFinite(event.now.getTime())) throw new Error("Invalid activation event");
    return this.mutate(() => {
      let count = 0;
      const db = this.open();
      for (const id of new Set(event.ids)) {
        const row = this.rows.find((r) => r.id === id && !r.archivedAt && !r.supersededBy);
        if (!row || !this.graph.visible(id, event)) continue;
        const inserted = db.prepare("INSERT OR IGNORE INTO memory_activations VALUES (?, ?, ?, ?)")
          .run(event.turnId, id, event.mode, event.now.getTime() / 1000);
        if (Number(inserted.changes) === 0) continue;
        const previous = row.accessCount;
        this.reinforce(row, event.mode === "recalled" ? RECALL_BOOST : ASSOC_BOOST, event.now);
        if (row.accessCount > previous) count++;
      }
      return count;
    });
  }

  private eligible(row: Row, options: RecallOptions): boolean {
    return !row.archivedAt && !row.supersededBy &&
      (!options.sources || options.sources.includes(row.source)) && this.graph.visible(row.id, options);
  }

  /**
   * 联想扩散（1~2 跳，概率采样）。
   *
   * 机制（docs/feature-vector-memory.md 关联方案 A）：
   *   主记忆当激活源 → 与全库算相似度（同空间余弦 ≥0.45，否则 Jaccard ≥0.3）
   *   → 权重 = 相似度 × 0.5^跳数 × 源印象分 × 候选印象分
   *   → 按权重**概率抽样**（印象分越高越容易被联想到，像人）
   *   第 1 跳最多 4 条、第 2 跳最多 3 条、总共最多 6 条。
   * Pure candidate read. A later associated activation may apply ASSOC_BOOST.
   * 返回 Fact[]（含 kind，image 主行也算"眼前闪过"的那张）。
   */
  spread(ids: readonly string[], now: Date = new Date(), options: RecallOptions & { limit?: number } = {}): Fact[] {
    this.open();
    const limit = Math.max(0, Math.min(SPREAD_MAX, options.limit ?? SPREAD_MAX));
    const mains = ids
      .map((id) => this.rows.find((r) => r.id === id))
      .filter((r): r is Row => !!r && this.eligible(r, options));
    if (mains.length === 0) return [];

    const seen = new Set<string>(ids);
    const picked: Row[] = [];
    let sources = mains;
    const hopCaps = [0, HOP1_MAX, HOP2_MAX];

    for (let hop = 1; hop <= 2 && picked.length < limit; hop++) {
      const best = new Map<string, { row: Row; weight: number }>();
      for (const src of sources) {
        const srcStrength = this.effectiveStrength(src, now);
        const linked = new Map(this.graph.neighbors(src.id, options).map((n) => [n.id, n.weight]));
        for (const link of this.linkRows) {
          if (link.aId === src.id) linked.set(link.bId, link.strength);
          if (link.bId === src.id) linked.set(link.aId, link.strength);
        }
        for (const row of this.rows) {
          if (seen.has(row.id) || !this.eligible(row, options) || !this.sameScope(src.id, row.id)) continue;
          // 与召回同一池：文字事实 + 图像主行（概念行随主行聚合）
          if (row.kind !== "fact" && row.kind !== "image") continue;
          const sameSpace = !!src.embedding && !!row.embedding &&
            src.embeddingModel === row.embeddingModel && src.embedding.length === row.embedding.length;
          const sim = sameSpace ? Math.max(0, cosine(src.embedding!, row.embedding!))
            : jaccard(tokenize(src.text), tokenize(row.text));
          const semantic = sim >= (sameSpace ? SPREAD_THRESHOLD : LINK_JAC) ? sim : 0;
          const association = Math.max(semantic, linked.get(row.id) ?? 0);
          if (association <= 0) continue;
          const weight = association * Math.pow(HOP_DECAY, hop) * srcStrength * this.effectiveStrength(row, now);
          if (weight <= 0) continue;
          const prev = best.get(row.id);
          if (!prev || weight > prev.weight) best.set(row.id, { row, weight });
        }
      }
      const take = Math.min(hopCaps[hop]!, limit - picked.length);
      const chosen = weightedSample([...best.values()], take, this.assocRng);
      for (const c of chosen) {
        seen.add(c.row.id);
        picked.push(c.row);
      }
      sources = chosen.map((c) => c.row);
      if (sources.length === 0) break;
    }

    return picked.map((r) => this.rowToFact(r));
  }

  // ------------------------------------------------------------ 检索

  /**
   * 准备好当前查询的向量（云端模式下需要一次异步 embed）。
   *
   * ★ 必须在 buildSystemPrompt 之前 await：
   *   检索本身保持同步（buildSystemPrompt 是纯函数），
   *   查询向量在这里提前算好并缓存。
   * 失败或空查询 → 向量置空，retrieve 自动降级到 Jaccard。
   */
  async prepareQuery(query: string): Promise<void> {
    const text = query.trim();
    if (!text) {
      this.lastQueryText = "";
      this.lastQueryVec = null;
      return;
    }
    if (text === this.lastQueryText && this.lastQueryVec) return;

    if (isSyncEmbedder(this.embedder)) {
      this.lastQueryText = text;
      this.lastQueryVec = bigramVector(text);
      return;
    }
    try {
      const [vec] = await this.embedder.embed([text]);
      this.lastQueryText = text;
      this.lastQueryVec = vec ?? null;
    } catch {
      // 云端失败不阻塞聊天：这一轮降级为 Jaccard
      this.lastQueryText = text;
      this.lastQueryVec = null;
    }
  }

  /**
   * 检索与当前输入相关的事实 —— **全局匹配**。
   *
   * 每条未归档的事实都参与打分（人类的回忆是所有痕迹同时被激活，
   * 而不是只翻库里的前几条）：
   *   score = relevance × (0.55 + 0.30 × accessibility + 0.15 × importance)
   *   Apply a relevance floor first; never fill a blank/unrelated cue with arbitrary facts.
   * 语义相似 = 与查询向量的余弦（同模型）；向量缺失时回退 Jaccard。
   *
   * @param sources 只在这些来源里检索（默认全部）。
   *   prompt 组装用它把"关于他的事"与"她在外面看到的事"分开召回。
   */
  retrieve(
    query: string,
    limit: number,
    now: Date,
    options: RecallOptions = {},
  ): Fact[] {
    this.open();
    const queryText = query.trim();
    const queryVec = queryText && queryText === this.lastQueryText
      ? this.lastQueryVec
      : (isSyncEmbedder(this.embedder) && queryText ? bigramVector(queryText) : null);
    if (limit <= 0 || (!queryText && !options.allowUncued)) return [];
    const scored: Array<{ row: Row; score: number }> = [];
    for (const row of this.rows) {
      // 文字事实与图像主行都参与召回；图像概念行（image-detail）随主行聚合，不单独出池
      if ((row.kind !== "fact" && row.kind !== "image") || row.supersededBy || row.archivedAt) continue;
      if (!this.eligible(row, options)) continue;
      const vectorMatch = queryVec && row.embedding && row.embeddingModel === this.embedder.model &&
        queryVec.length === row.embedding.length;
      const lexical = jaccard(tokenize(queryText), tokenize(row.text));
      const sim = vectorMatch ? Math.max(0, cosine(queryVec!, row.embedding!)) : lexical;
      // Conservative engineering defaults, not calibrated neuroscience/model truth thresholds.
      if (queryText && sim < (vectorMatch ? 0.25 : 0.08) && lexical < 0.08) continue;
      const accessibility = this.effectiveStrength(row, now);
      const relevance = Math.max(sim, lexical);
      const score = (queryText ? relevance : 1) *
        (0.55 + 0.30 * accessibility + 0.15 * row.importance);
      scored.push({ row, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);

    return top.map(({ row }) => this.rowToFact(row));
  }

  /**
   * 按重要性取事实（用于自我描述的涌现 / 行为调节的"在意话题"）。
   *
   * ★ 默认排除浏览见闻：她在意的是**他**的事，网络见闻不该参与
   *   行为概率调制（否则刷到的热点会改她的行为倾向）。
   */
  topByImportance(limit: number, sources: readonly string[] = ["user", "inference"], options: RecallOptions = {}): Fact[] {
    this.open();
    const allowed = new Set(sources);
    const now = new Date();
    return [...this.rows]
      .filter(
        (row) =>
          row.kind === "fact" &&
          !row.supersededBy &&
          !row.archivedAt &&
          allowed.has(row.source) && this.eligible(row, options),
      )
      .sort((a, b) => b.importance * this.effectiveStrength(b, now) - a.importance * this.effectiveStrength(a, now))
      .slice(0, limit)
      .map((row) => this.rowToFact(row));
  }

  private rowToFact(row: Row): Fact {
    return {
      id: row.id,
      kind: row.kind,
      text: row.text,
      confidence: row.confidence,
      importance: row.importance,
      keywords: row.keywords,
      source: row.source as "user" | "inference" | "browse",
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      supersededBy: row.supersededBy ?? undefined,
      revision: row.revision,
      strength: row.strength,
      valence: row.valence,
      intensity: row.intensity,
      accessCount: row.accessCount,
      embeddingModel: row.embeddingModel,
      stability: row.stability,
      binding: this.graph.binding(row.id),
    };
  }

  get facts(): Fact[] {
    this.open();
    return this.rows
      .filter((row) => row.kind === "fact" && !row.supersededBy && !row.archivedAt)
      .map((row) => this.rowToFact(row));
  }

  // ------------------------------------------------------------ 遗忘

  /**
   * 归档已经很旧、且不重要的记忆。
   *
   * 见 docs/spec-subject.md：**归档而非删除**。
   * 归档 = 打 archived_at 标记：退出默认检索，但行还在，可查可救。
   */
  applyForgetting(now: Date): number {
    const db = this.open();
    let archived = 0;
    const stamp = now.getTime() / 1000;
    const mark = db.prepare("UPDATE memories SET archived_at = ? WHERE id = ?");
    for (const row of this.rows) {
      if (
        (row.kind !== "fact" && row.kind !== "image" &&
          row.kind !== "image-detail" && row.kind !== "image-element") ||
        row.archivedAt
      ) continue;
      // Same curve as retrieval and activation, never a separate age/confidence clock.
      if (this.effectiveStrength(row, now) < 0.02) {
        this.mutate(() => {
          mark.run(stamp, row.id);
          row.archivedAt = stamp;
          this.projectRow(row);
        });
        archived++;
      }
    }
    return archived;
  }

  get factCount(): number {
    return this.rows.filter(
      (row) => row.kind === "fact" && !row.supersededBy && !row.archivedAt,
    ).length;
  }

  // ------------------------------------------------------------ 向量后台任务

  /**
   * 云端 embedder 的写后补算。
   *
   * 行先落库（embedding 为空），再串成一条链批量补算 ——
   * 失败不阻塞聊天，下次触发（新写入 / load / flushEmbeddings）再补。
   */
  private queueEmbed(rows: readonly Row[]): void {
    if (isSyncEmbedder(this.embedder) || rows.length === 0) return;
    const ids = rows.map((row) => row.id);
    this.embedChain = this.embedChain.then(() => this.embedIds(ids)).catch(() => {
      /* 链内的失败已逐批吞掉 */
    });
  }

  private async embedIds(ids: string[]): Promise<void> {
    const db = this.open();
    // ★ 只补算**文字**可重算的行（fact / image-detail）。
    //   图像/要素不能以 caption 或 label 文本假冒像素向量；这里不读取原始上传。
    //   其缺失/旧模型向量须另行确认重算，主行暂走概念文字兜底。
    const pending = this.rows.filter(
      (row) =>
        ids.includes(row.id) &&
        (row.kind === "fact" || row.kind === "image-detail") &&
        (!row.embedding || row.embeddingModel !== this.embedder.model) &&
        !row.archivedAt,
    );
    if (pending.length === 0) return;

    const total = pending.length;
    let done = 0;
    for (let i = 0; i < pending.length; i += EMBED_BATCH_LIMIT) {
      const batch = pending.slice(i, i + EMBED_BATCH_LIMIT);
      try {
        const texts = batch.map((row) => row.text);
        const vecs = await this.embedder.embed(texts);
        for (let k = 0; k < batch.length; k++) {
          const vec = vecs[k];
          const row = batch[k]!;
          if (vec && row.text === texts[k] && !row.archivedAt && !row.supersededBy) this.setVector(db, row, vec);
        }
        for (const row of batch) {
          if (!this.rows.includes(row) || row.archivedAt || row.supersededBy) continue;
          if (row.kind === "fact") this.linkFactToImages(row.id);
        }
        done += batch.length;
      } catch {
        // 本批失败：保留旧向量/NULL，下次再补。一行失败不拖垮其余批次。
      }
      // 迁移期间要能看见进度（docs/feature-image-memory.md §6.4）
      if (total > EMBED_BATCH_LIMIT && (i / EMBED_BATCH_LIMIT) % 10 === 0) {
        console.log(`[memory] 向量补算 ${done}/${total}（${Math.round((done / total) * 100)}%）`);
      }
    }
  }

  /** 补齐所有缺向量 / 模型不符的行（启动时与写后都会走这里） */
  private reindexMissing(): void {
    const db = this.open();
    const textKinds = ["fact", "image-detail"];
    if (isSyncEmbedder(this.embedder)) {
      for (const row of this.rows) {
        if (!textKinds.includes(row.kind) || row.archivedAt) continue;
        if (!row.embedding || row.embeddingModel !== this.embedder.model) {
          this.setVector(db, row, bigramVector(row.text));
        }
      }
      this.warnMissingImageVectors();
      return;
    }
    const missing = this.rows.filter(
      (row) =>
        textKinds.includes(row.kind) &&
        !row.archivedAt &&
        (!row.embedding || row.embeddingModel !== this.embedder.model),
    );
    this.queueEmbed(missing);
    this.warnMissingImageVectors();
  }

  /** 缺失图向量不会被文字补算队列悄悄替换；原始图片重算需另行确认。 */
  private warnMissingImageVectors(): void {
    const missing = this.rows.filter(
      (row) => row.kind === "image" && !row.embedding && !row.archivedAt,
    ).length;
    if (missing === 0) return;
    warnOnce(
      `[memory] ${missing} 条图像记忆没有图向量；当前不自动读取原图重算。\n` +
        "  这些记忆的检索将走概念文字兜底（语义质量降级）。",
    );
  }

  /** 等所有在途的向量补算落地（会话退出前调用，别让新记忆丢向量） */
  async flushEmbeddings(): Promise<void> {
    this.reindexMissing();
    await this.embedChain;
  }

  // ------------------------------------------------------------ 对话窗口

  saveFacts(): void {
    // 兼容旧调用：sqlite 写是即时的，这里无需整文件回写。
    // （向量补算的落盘用 flushEmbeddings，由会话退出路径负责。）
  }

  saveHistory(): void {
    writeJsonl(this.path("history.jsonl"), this.history);
  }

  appendTurn(turn: Turn): void {
    this.history.push(turn);
  }

  /** 最近 n 轮，按时间正序 */
  recentTurns(n: number): Turn[] {
    return this.history.slice(-n);
  }
}
