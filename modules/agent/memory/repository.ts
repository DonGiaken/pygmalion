import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { dataRoot, isTestMode } from "../../shared/paths.ts";
import { logWarn } from "../../shared/log.ts";

/** Durable domain records. Payloads are nested under data, so domain id/in/out are safe. */
export type MemoryTable = "memory_trace" | "memory_evidence" | "memory_episode" |
  "memory_binding" | "memory_relation" | "memory_activation" | "memory_link";

/**
 * 出厂记忆（人格协议 L4）的 scope 占位符：绑定到 "canonical" 的记忆对该人格的
 * **所有会话**可见（见 graph.recall 与 SurrealDB search 的 scope 子句），
 * 不随会话隔离。仅由 persona import 写入。
 */
export const CANONICAL_SCOPE_ID = "canonical";

/**
 * 像级 scope（定稿规则 plan-avatar-chat.md §1.5-2）：同一个像的**所有会话**
 * 共用同一个长期记忆池——不按会话/联系人硬隔离。会不会说给某个人听是泄露
 * 问题，由人格 × 状态 × 敏感度决定。没有像上下文（CLI 单人格旧路径）时
 * 才退回 `人格:会话` 的旧格式。
 */
export function avatarMemoryScope(avatarId: string): string {
  return `avatar:${avatarId}`;
}
export interface MemoryRecord {
  table: MemoryTable;
  id: string;
  data: Record<string, unknown>;
}
export interface MemorySnapshot { revision: number; records: MemoryRecord[]; }
export interface MemoryChange { table: MemoryTable; id: string; data: Record<string, unknown> | null; }
export interface MemoryCommit {
  expectedRevision: number;
  operationId: string;
  changes: MemoryChange[];
}
/**
 * Vector search is a repository capability, not an in-memory scan.
 * The returned ids are resolved against the current snapshot; distance is the
 * value produced by the SurrealDB HNSW index (cosine distance for our index).
 */
export interface MemorySearchInput {
  queryVector: number[];
  limit: number;
  model: string;
  dimension: number;
  scopeId?: string;
  includeLegacy?: boolean;
  sources?: readonly string[];
  /** trace 行的 kind 过滤（默认 ["fact", "image"]）；图查要素传 ["image-element"]。 */
  kinds?: readonly string[];
  createdFrom?: number;
  createdTo?: number;
}
export interface MemorySearchHit { id: string; distance: number; }
export interface MemoryMessageSearchInput {
  queryVector: number[];
  limit: number;
  model: string;
  dimension: number;
  scopeId: string;
  beforeAt?: number;
  createdFrom?: number;
  createdTo?: number;
}
/** One logical owner's memory; all writes are atomic and revision checked. */
export interface MemoryRepository {
  readonly storeId: string;
  load(): Promise<MemorySnapshot>;
  commit(commit: MemoryCommit): Promise<number>;
  /**
   * 批量写入（与 commit 同语义，但把多条 UPSERT 合并进少量网络往返）。
   * 导入/重建等一次写入上千条记录的场景必须用它 —— 逐条 commit 在本机
   * 实测 ≈1 秒/条，2082 条要一个小时（见 persona-import 的教训）。
   */
  commitBulk?(commit: MemoryCommit): Promise<number>;
  /** Optional cheap revision probe; lets readers skip a full snapshot when unchanged. */
  getRevision?(): Promise<number>;
  /** Database-side HNSW/KNN search. Repositories that omit it use the test-only fallback. */
  search?(input: MemorySearchInput): Promise<MemorySearchHit[]>;
  /** Database-side KNN over raw chat-message memories. */
  searchMessages?(input: MemoryMessageSearchInput): Promise<MemorySearchHit[]>;
  /**
   * 清空该 owner 的全部记录（含 revision 归零）。
   * 仅给「换人重导」这类显式运维操作用；会话运行期间禁止调用。
   */
  wipeAll?(onProgress?: (step: string) => void): Promise<void>;
}

/** Deep equality for memory values; avoids serializing large embedding arrays to JSON just to diff. */
export function sameMemoryValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (a instanceof Float32Array || b instanceof Float32Array) {
    if (!(a instanceof Float32Array) || !(b instanceof Float32Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameMemoryValue(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>, bo = b as Record<string, unknown>;
    const ak = Object.keys(ao), bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    for (const key of ak) {
      if (!Object.prototype.hasOwnProperty.call(bo, key)) return false;
      if (!sameMemoryValue(ao[key], bo[key])) return false;
    }
    return true;
  }
  return false;
}
export class MemoryConflictError extends Error {
  constructor() { super("Memory changed concurrently; reload before retrying."); this.name = "MemoryConflictError"; }
}

/** Portable under the data root. Moving a backup must not change its owner ID. */
export function memoryStoreId(dir: string): string {
  const name = relative(dataRoot(), resolve(dir)).split(sep).join("/");
  if (isTestMode()) return `test:${createHash("sha256").update(resolve(dir)).digest("hex")}`;
  if (!name || name === ".." || name.startsWith("../") || isAbsolute(name)) {
    throw new Error("Memory directory must be inside PYGMALION_DATA_DIR; custom stores require an explicit repository.");
  }
  return name;
}

/** Test double only; never a production fallback or a local durable database. */
export class InMemoryMemoryRepository implements MemoryRepository {
  readonly storeId: string;
  private snapshot: MemorySnapshot = { revision: 0, records: [] };
  private commits = new Map<string, { payload: string; revision: number }>();
  constructor(storeId: string) { this.storeId = storeId; }
  async load(): Promise<MemorySnapshot> { return structuredClone(this.snapshot); }
  async commit(commit: MemoryCommit): Promise<number> {
    const payload = memoryCommitDigest(commit);
    const previous = this.commits.get(commit.operationId);
    if (previous) {
      if (previous.payload !== payload) throw new Error("Memory operation ID reused with different contents.");
      return previous.revision;
    }
    if (this.snapshot.revision !== commit.expectedRevision) throw new MemoryConflictError();
    const records = new Map(this.snapshot.records.map((r) => [`${r.table}:${r.id}`, r]));
    for (const c of commit.changes) {
      const key = `${c.table}:${c.id}`;
      if (c.data === null) records.delete(key);
      else records.set(key, structuredClone({ table: c.table, id: c.id, data: c.data }));
    }
    validateMemoryRecords([...records.values()]);
    this.snapshot = { revision: this.snapshot.revision + 1, records: [...records.values()] };
    this.commits.set(commit.operationId, { payload, revision: this.snapshot.revision });
    return this.snapshot.revision;
  }
  /** 测试替身：与 commit 同路径（同一套校验），只差一个名字。 */
  commitBulk(commit: MemoryCommit): Promise<number> {
    return this.commit(commit);
  }
}
export const MEMORY_TABLES: readonly MemoryTable[] = ["memory_trace", "memory_evidence", "memory_episode",
  "memory_binding", "memory_relation", "memory_activation", "memory_link"];
const NODE_TABLES = new Set(["memory_trace", "memory_evidence", "memory_episode"]);
export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function isId(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function invalid(): never { throw new Error("Invalid memory record or JSON payload."); }
/** Strict JSON canonicalisation: never silently drop undefined, NaN, typed arrays, or holes. */
export function canonicalMemoryJson(value: unknown): string {
  const seen = new Set<object>();
  function encode(v: unknown): string {
    if (v === null || typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "number" && Number.isFinite(v)) return Object.is(v, -0) ? "-0.0" : JSON.stringify(v);
    if (typeof v !== "object" || seen.has(v) || Object.getOwnPropertySymbols(v).length) return invalid();
    if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return invalid();
    seen.add(v);
    const out = Array.isArray(v)
      ? `[${Array.from(v, encode).join(",")}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${encode((v as Record<string, unknown>)[k])}`).join(",")}}`;
    seen.delete(v); return out;
  }
  return encode(value);
}
export function memoryHash(value: unknown): string { return createHash("sha256").update(canonicalMemoryJson(value)).digest("hex"); }
export function memoryIdentity(parts: string[]): string { return memoryHash(parts); }
export function validateMemoryChange(change: MemoryChange): void {
  if (!isObject(change) || !MEMORY_TABLES.includes(change.table) || !isId(change.id) ||
      !(change.data === null || isObject(change.data))) invalid();
  const d = change.data;
  if (d === null) return;
  canonicalMemoryJson(d);
  const string = (k: string) => { if (!isId(d[k])) invalid(); };
  const number = (k: string) => { if (typeof d[k] !== "number" || !Number.isFinite(d[k])) invalid(); };
  const strings = (k: string) => { if (!Array.isArray(d[k]) || !d[k].every(isId)) invalid(); };
  if (change.table === "memory_trace") {
    if (d.id !== change.id || typeof d.text !== "string") invalid();
    for (const k of ["kind", "source"]) string(k);
    for (const k of ["strength", "importance", "confidence", "revision", "createdAt", "updatedAt", "accessCount", "stability"]) number(k);
    if (!Number.isSafeInteger(d.revision) || Number(d.revision) < 1 || !Number.isSafeInteger(d.accessCount) || Number(d.accessCount) < 0) invalid();
    for (const k of ["valence", "intensity", "archivedAt", "lastAccessedAt", "strengthAt"]) if (d[k] !== null) number(k);
    // 旧记录可能没有这两个字段（undefined）；有则必须是数字或 null。
    for (const k of ["validFrom", "validTo"]) if (d[k] !== undefined && d[k] !== null) number(k);
    for (const k of ["embeddingModel", "supersededBy", "groupId"]) if (d[k] !== null) string(k);
    strings("keywords");
    if (d.meta !== null) {
      if (typeof d.meta !== "string") invalid();
      try { canonicalMemoryJson(JSON.parse(d.meta as string)); } catch (error) { logWarn("memory/repository/meta", error); invalid(); }
    }
    if (d.embedding !== null && (!Array.isArray(d.embedding) || d.embedding.length === 0 ||
        !d.embedding.every((v) => typeof v === "number" && Number.isFinite(v)))) invalid();
  } else if (change.table === "memory_relation") {
    for (const k of ["from", "to", "scopeId"]) string(k);
    if (!NODE_TABLES.has(String(d.fromTable)) || !NODE_TABLES.has(String(d.toTable)) ||
        !["supports", "contains", "revises", "associated"].includes(String(d.kind))) invalid();
    const expectedFrom = d.kind === "supports" ? "memory_evidence" : d.kind === "contains" ? "memory_episode" : "memory_trace";
    if (d.fromTable !== expectedFrom || d.toTable !== "memory_trace") invalid();
    number("weight");
  } else if (change.table === "memory_link") {
    for (const k of ["aId", "bId", "kind"]) string(k);
    for (const k of ["strength", "createdAt", "accessCount"]) number(k);
    if (d.lastAccessedAt !== null) number("lastAccessedAt");
    if (!Number.isSafeInteger(d.accessCount) || Number(d.accessCount) < 0 || change.id !== memoryIdentity([String(d.aId), String(d.bId)])) invalid();
  } else if (change.table === "memory_activation") {
    for (const k of ["turnId", "memoryId"]) string(k);
    number("at");
    if (!["attended", "recalled", "associated"].includes(String(d.mode)) || change.id !== memoryIdentity([String(d.turnId), String(d.memoryId)])) invalid();
  } else {
    for (const k of ["scopeId", "observerId"]) string(k);
    if (change.table === "memory_binding") {
      string("episodeId"); strings("subjectIds"); strings("evidenceIds");
      if (!["semantic", "episodic", "impression", "intention"].includes(String(d.representation)) ||
          !["reported", "observed", "inferred", "generated"].includes(String(d.epistemic))) invalid();
    } else {
      number("occurredAt");
      if (change.table === "memory_evidence") {
        if (d.id !== change.id || !["text", "image", "audio", "sensor"].includes(String(d.modality)) ||
            !["user", "agent", "external", "inference"].includes(String(d.source))) invalid();
        strings("participantIds"); if (d.sourceRef !== null) string("sourceRef");
      }
    }
  }
}
/** Check domain references after applying a complete transaction/snapshot. */
export function validateMemoryRecords(records: MemoryRecord[]): void {
  const keys = new Set<string>();
  for (const r of records) {
    validateMemoryChange(r);
    const key = canonicalMemoryJson([r.table, r.id]);
    if (keys.has(key)) invalid(); keys.add(key);
  }
  const endpoint = (table: unknown, id: unknown) => {
    if (!keys.has(canonicalMemoryJson([table, id]))) invalid();
  };
  for (const r of records) {
    const d = r.data;
    if (r.table === "memory_relation") { endpoint(d.fromTable, d.from); endpoint(d.toTable, d.to); }
    if (r.table === "memory_link") { endpoint("memory_trace", d.aId); endpoint("memory_trace", d.bId); }
    if (r.table === "memory_binding") {
      endpoint("memory_trace", r.id); endpoint("memory_episode", d.episodeId);
      for (const e of d.evidenceIds as string[]) endpoint("memory_evidence", e);
    }
    if (r.table === "memory_activation") endpoint("memory_trace", d.memoryId);
    // Historical supersededBy/groupId may refer to intentionally forgotten records.
  }
}
export function memoryCommitDigest(commit: MemoryCommit): string {
  if (!isObject(commit) || !Number.isSafeInteger(commit.expectedRevision) || commit.expectedRevision < 0 ||
      commit.expectedRevision >= Number.MAX_SAFE_INTEGER || !isId(commit.operationId) || !Array.isArray(commit.changes)) invalid();
  const keys = new Set<string>();
  for (const c of commit.changes) {
    validateMemoryChange(c); const key = canonicalMemoryJson([c.table, c.id]);
    if (keys.has(key)) invalid(); keys.add(key);
  }
  return memoryHash(commit);
}

const testRepositories = new Map<string, InMemoryMemoryRepository>();
export function testMemoryRepository(storeId: string): InMemoryMemoryRepository {
  if (!isTestMode()) throw new Error("Test memory repository requires PYGMALION_TEST=1.");
  let repository = testRepositories.get(storeId);
  if (!repository) { repository = new InMemoryMemoryRepository(storeId); testRepositories.set(storeId, repository); }
  return repository;
}
