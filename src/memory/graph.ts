import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryBinding, MemoryProjection, MemoryWriteContext, ProjectionRecord, RecallOptions } from "./model.ts";

export const GRAPH_DDL = `
CREATE TABLE IF NOT EXISTS memory_evidence (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_episodes (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_bindings (
  memory_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, episode_id TEXT NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_binding_episode ON memory_bindings(scope_id, episode_id);
CREATE TABLE IF NOT EXISTS memory_relations (
  id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
  kind TEXT NOT NULL, weight REAL NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_relation_from ON memory_relations(scope_id, from_id);
CREATE INDEX IF NOT EXISTS memory_relation_to ON memory_relations(scope_id, to_id);
CREATE TABLE IF NOT EXISTS memory_activations (
  turn_id TEXT NOT NULL, memory_id TEXT NOT NULL, mode TEXT NOT NULL, at REAL NOT NULL,
  PRIMARY KEY(turn_id, memory_id)
);
CREATE TABLE IF NOT EXISTS memory_projection_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, object_id TEXT NOT NULL,
  data TEXT, version INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0,
  UNIQUE(table_name, object_id)
);
CREATE TABLE IF NOT EXISTS memory_projection_guard (
  id INTEGER PRIMARY KEY CHECK(id = 1), started_at REAL NOT NULL
);
`;

let savepoint = 0;
/** Savepoints keep representations, provenance and outbox changes atomic, including nested calls. */
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  const name = `memory_${++savepoint}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw error;
  }
}

function identity(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Sessions may share an avatar database. Serialize their remote writes inside this process.
// Multiple OS processes writing one memory database are intentionally not supported yet.
const projectionDrains = new Map<string, Promise<void>>();

export class MemoryGraph {
  private flushing: Promise<void> | null = null;
  private readonly db: DatabaseSync;
  private readonly coordinationKey: string;
  constructor(db: DatabaseSync, coordinationKey = "default") {
    this.db = db; this.coordinationKey = coordinationKey; db.exec(GRAPH_DDL);
  }

  binding(id: string): MemoryBinding | undefined {
    const row = this.db.prepare("SELECT body FROM memory_bindings WHERE memory_id = ?").get(id);
    return row ? JSON.parse(String(row.body)) as MemoryBinding : undefined;
  }

  visible(id: string, options: RecallOptions): boolean {
    if (!options.scopeId) return true; // unscoped maintenance/debug API, not a contact boundary
    const binding = this.binding(id);
    return binding ? binding.scopeId === options.scopeId : options.includeLegacy === true;
  }

  /** Identical event IDs must never be silently reused for a different source. */
  register(context: MemoryWriteContext): void {
    const e = context.evidence;
    if (![e.id, e.scopeId, e.observerId, context.episodeId].every((v) => typeof v === "string" && v.trim()) ||
        !Number.isFinite(e.occurredAt) || !Array.isArray(e.participantIds)) {
      throw new Error("Invalid memory evidence identity/time");
    }
    const normalized = {
      id: e.id, scopeId: e.scopeId, observerId: e.observerId,
      participantIds: [...new Set(e.participantIds)].sort(), modality: e.modality,
      source: e.source, sourceRef: e.sourceRef, occurredAt: e.occurredAt,
    };
    const body = JSON.stringify(normalized);
    const existing = this.db.prepare("SELECT body FROM memory_evidence WHERE id = ?").get(e.id);
    if (existing && existing.body !== body) throw new Error("Memory evidence is immutable; use a new event ID");
    const episode = this.db.prepare("SELECT scope_id, body FROM memory_episodes WHERE id = ?").get(context.episodeId);
    if (episode && (episode.scope_id !== e.scopeId ||
        (JSON.parse(String(episode.body)) as { observerId: string }).observerId !== e.observerId)) {
      throw new Error("Episode scope/observer mismatch");
    }
    atomic(this.db, () => {
      if (!existing) {
        this.db.prepare("INSERT INTO memory_evidence VALUES (?, ?, ?)").run(e.id, e.scopeId, body);
        this.enqueue({ table: "memory_evidence", id: e.id, data: normalized });
      }
      if (!episode) {
        const data = { scopeId: e.scopeId, observerId: e.observerId, occurredAt: e.occurredAt };
        this.db.prepare("INSERT INTO memory_episodes VALUES (?, ?, ?)")
          .run(context.episodeId, e.scopeId, JSON.stringify(data));
        this.enqueue({ table: "memory_episode", id: context.episodeId, data });
      }
    });
  }

  bind(id: string, context: MemoryWriteContext): MemoryBinding {
    const previous = this.binding(id);
    const e = context.evidence;
    if (previous && (previous.scopeId !== e.scopeId || previous.observerId !== e.observerId)) {
      throw new Error("Cannot merge memories across scopes or observers");
    }
    const binding: MemoryBinding = {
      scopeId: e.scopeId, observerId: e.observerId,
      subjectIds: [...new Set(context.subjectIds ?? [])].sort(),
      evidenceIds: [...new Set([...(previous?.evidenceIds ?? []), e.id])],
      episodeId: previous?.episodeId ?? context.episodeId,
      representation: context.representation ?? "semantic",
      epistemic: context.epistemic ?? (e.source === "user" ? "reported" : "inferred"),
    };
    atomic(this.db, () => {
      this.register(context);
      this.db.prepare("INSERT INTO memory_bindings VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET body=excluded.body")
        .run(id, binding.scopeId, binding.episodeId, JSON.stringify(binding));
      this.link(e.id, id, "supports", binding.scopeId, 1, "memory_evidence", "memory_trace");
      this.link(context.episodeId, id, "contains", binding.scopeId, 1, "memory_episode", "memory_trace");
    });
    return binding;
  }

  inherit(id: string, parentId: string): void {
    const binding = this.binding(parentId);
    if (!binding) return;
    atomic(this.db, () => {
      this.db.prepare("INSERT INTO memory_bindings VALUES (?, ?, ?, ?)")
        .run(id, binding.scopeId, binding.episodeId, JSON.stringify(binding));
      for (const evidenceId of binding.evidenceIds) {
        this.link(evidenceId, id, "supports", binding.scopeId, 1, "memory_evidence", "memory_trace");
      }
      this.link(binding.episodeId, id, "contains", binding.scopeId, 1, "memory_episode", "memory_trace");
    });
  }

  link(from: string, to: string, kind: "supports" | "contains" | "revises" | "associated", scopeId: string,
    weight = 1, fromTable = "memory_trace", toTable = "memory_trace"): void {
    const id = identity([scopeId, fromTable, from, toTable, to, kind]);
    const data = { scopeId, from, to, fromTable, toTable, kind, weight };
    this.db.prepare("INSERT INTO memory_relations VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET weight=excluded.weight, body=excluded.body")
      .run(id, scopeId, from, to, kind, weight, JSON.stringify(data));
    this.enqueue({ table: "memory_relation", id, data });
  }

  /** Episodic co-occurrence works even when two modalities have unrelated embeddings. */
  neighbors(id: string, options: RecallOptions, limit = 24): Array<{ id: string; weight: number }> {
    if (!this.visible(id, options)) return [];
    const binding = this.binding(id);
    if (!binding) return [];
    const rows = this.db.prepare(`
      SELECT DISTINCT b.to_id AS id FROM memory_relations a
      JOIN memory_relations b ON a.from_id = b.from_id AND a.scope_id = b.scope_id
      WHERE a.to_id = ? AND a.kind = 'contains' AND b.kind = 'contains'
        AND b.to_id != ? AND a.scope_id = ? ORDER BY b.to_id LIMIT ?
    `).all(id, id, binding.scopeId, limit);
    return rows.map((r) => ({ id: String(r.id), weight: 0.8 }));
  }

  trace(id: string, data: Record<string, unknown>): void {
    const binding = this.binding(id);
    // No silent upload or fabricated ownership of legacy records.
    if (binding) this.enqueue({ table: "memory_trace", id, data: { ...data, ...binding } });
  }

  remove(id: string): void {
    const hadBinding = !!this.binding(id);
    const endpoints = "(from_id = ? AND json_extract(body, '$.fromTable') = 'memory_trace') OR " +
      "(to_id = ? AND json_extract(body, '$.toTable') = 'memory_trace')";
    for (const r of this.db.prepare(`SELECT id FROM memory_relations WHERE ${endpoints}`).all(id, id)) {
      this.enqueue({ table: "memory_relation", id: String(r.id), data: null });
    }
    this.db.prepare(`DELETE FROM memory_relations WHERE ${endpoints}`).run(id, id);
    this.db.prepare("DELETE FROM memory_bindings WHERE memory_id = ?").run(id);
    this.db.prepare("DELETE FROM memory_activations WHERE memory_id = ?").run(id);
    if (hadBinding) this.enqueue({ table: "memory_trace", id, data: null });
    // Evidence belongs to the source-retention policy, not to cognitive forgetting.
  }

  private enqueue(record: ProjectionRecord): void {
    this.db.prepare(`INSERT INTO memory_projection_outbox(table_name, object_id, data) VALUES (?, ?, ?)
      ON CONFLICT(table_name, object_id) DO UPDATE SET data=excluded.data, version=version+1, attempts=0`)
      .run(record.table, record.id, record.data === null ? null : JSON.stringify(record.data));
  }

  get pending(): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM memory_projection_outbox").get()!.n);
  }

  /** True during a guarded request, or after failure/crash until manual reconciliation. */
  get commitUnconfirmed(): boolean {
    return !!this.db.prepare("SELECT 1 FROM memory_projection_guard WHERE id = 1").get();
  }

  flush(projection: MemoryProjection): Promise<void> {
    if (this.flushing) return this.flushing;
    const previous = projectionDrains.get(this.coordinationKey) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.drain(projection));
    projectionDrains.set(this.coordinationKey, task);
    this.flushing = task.finally(() => {
      this.flushing = null;
      if (projectionDrains.get(this.coordinationKey) === task) projectionDrains.delete(this.coordinationKey);
    });
    return this.flushing;
  }

  private async drain(projection: MemoryProjection): Promise<void> {
    // Checked after joining the shared queue, including when a prior request failed or the process restarted.
    if (this.commitUnconfirmed) {
      throw new Error("Memory projection has an unconfirmed remote commit; reconcile before resuming.");
    }
    // Snapshot once: ongoing writes cannot keep the caller waiting forever.
    const jobs = this.db.prepare("SELECT * FROM memory_projection_outbox ORDER BY seq").all();
    for (let offset = 0; offset < jobs.length; offset += 100) {
      const batch = jobs.slice(offset, offset + 100);
      const records = batch.map((j): ProjectionRecord => ({
        table: String(j.table_name) as ProjectionRecord["table"], id: String(j.object_id),
        data: j.data === null ? null : JSON.parse(String(j.data)) as Record<string, unknown>,
      }));
      try {
        // Persist BEFORE sending, so a crash or ambiguous HTTP failure cannot be followed by a newer
        // automatic write that an old remote transaction could later overwrite. Conservative pause,
        // not exactly-once: only an operator who has fenced/finished the old request may clear it.
        if (projection.requiresCommitBarrier) {
          this.db.prepare("INSERT INTO memory_projection_guard VALUES (1, ?)").run(Date.now() / 1000);
        }
        await projection.apply(records);
        atomic(this.db, () => {
          for (const j of batch) this.db.prepare("DELETE FROM memory_projection_outbox WHERE seq = ? AND version = ?")
            .run(j.seq!, j.version!);
          if (projection.requiresCommitBarrier) this.db.prepare("DELETE FROM memory_projection_guard WHERE id = 1").run();
        });
      } catch (error) {
        for (const j of batch) this.db.prepare("UPDATE memory_projection_outbox SET attempts=attempts+1 WHERE seq = ? AND version = ?")
          .run(j.seq!, j.version!);
        throw error; // preserve the failed batch and everything after it; no busy retry
      }
    }
  }
}
