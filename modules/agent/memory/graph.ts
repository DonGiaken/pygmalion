import { createHash } from "node:crypto";
import type {
  MemoryActivationRecord, MemoryBinding, MemoryEpisode, MemoryEvidence,
  MemoryRelation, MemoryWriteContext, RecallOptions,
} from "./model.ts";
import { CANONICAL_SCOPE_ID, sameMemoryValue, type MemoryChange, type MemoryRecord } from "./repository.ts";

export function memoryIdentity(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Typed domain state only. A MemoryStore owns and commits an isolated clone of this graph. */
export class MemoryGraph {
  private evidence = new Map<string, MemoryEvidence>();
  private episodes = new Map<string, MemoryEpisode>();
  private bindings = new Map<string, MemoryBinding>();
  private relations = new Map<string, MemoryRelation>();
  private activations = new Map<string, MemoryActivationRecord>();

  constructor(records: readonly MemoryRecord[] = []) {
    for (const record of records) {
      const data = structuredClone(record.data);
      switch (record.table) {
        case "memory_evidence": this.evidence.set(record.id, data as unknown as MemoryEvidence); break;
        case "memory_episode": this.episodes.set(record.id, data as unknown as MemoryEpisode); break;
        case "memory_binding": this.bindings.set(record.id, data as unknown as MemoryBinding); break;
        case "memory_relation": this.relations.set(record.id, data as unknown as MemoryRelation); break;
        case "memory_activation": this.activations.set(record.id, data as unknown as MemoryActivationRecord); break;
      }
    }
  }

  records(): MemoryRecord[] {
    const records: MemoryRecord[] = [];
    const append = <T extends object>(table: MemoryRecord["table"], values: Map<string, T>) => {
      for (const [id, data] of values) records.push({ table, id, data: structuredClone(data) as Record<string, unknown> });
    };
    append("memory_evidence", this.evidence);
    append("memory_episode", this.episodes);
    append("memory_binding", this.bindings);
    append("memory_relation", this.relations);
    append("memory_activation", this.activations);
    return records;
  }

  clone(): MemoryGraph {
    const copy = new MemoryGraph();
    copy.evidence = new Map([...this.evidence].map(([id, value]) => [id, structuredClone(value)]));
    copy.episodes = new Map([...this.episodes].map(([id, value]) => [id, structuredClone(value)]));
    copy.bindings = new Map([...this.bindings].map(([id, value]) => [id, structuredClone(value)]));
    copy.relations = new Map([...this.relations].map(([id, value]) => [id, structuredClone(value)]));
    copy.activations = new Map([...this.activations].map(([id, value]) => [id, structuredClone(value)]));
    return copy;
  }

  /** Compare this (draft/current) graph with an older snapshot without cloning the full graph twice. */
  changesFrom(previous: MemoryGraph): MemoryChange[] {
    const out: MemoryChange[] = [];
    const diff = <T extends object>(table: MemoryChange["table"], current: Map<string, T>, old: Map<string, T>) => {
      for (const [id, data] of current) {
        const before = old.get(id);
        if (!before || !sameMemoryValue(before, data)) {
          out.push({ table, id, data: structuredClone(data) as Record<string, unknown> });
        }
      }
      for (const id of old.keys()) if (!current.has(id)) out.push({ table, id, data: null });
    };
    diff("memory_evidence", this.evidence, previous.evidence);
    diff("memory_episode", this.episodes, previous.episodes);
    diff("memory_binding", this.bindings, previous.bindings);
    diff("memory_relation", this.relations, previous.relations);
    diff("memory_activation", this.activations, previous.activations);
    return out;
  }

  binding(id: string): MemoryBinding | undefined {
    const binding = this.bindings.get(id);
    return binding ? structuredClone(binding) : undefined;
  }

  visible(id: string, options: RecallOptions): boolean {
    return bindingVisibleTo(this.bindings.get(id), options);
  }

  /** Identical event IDs must never be silently reused for a different source. */
  register(context: MemoryWriteContext): void {
    const e = context.evidence;
    if (![e.id, e.scopeId, e.observerId, context.episodeId].every((v) => typeof v === "string" && v.trim()) ||
        !Number.isFinite(e.occurredAt) || !Array.isArray(e.participantIds)) {
      throw new Error("Invalid memory evidence identity/time");
    }
    const normalized: MemoryEvidence = {
      id: e.id, scopeId: e.scopeId, observerId: e.observerId,
      participantIds: [...new Set(e.participantIds)].sort(), modality: e.modality,
      source: e.source, sourceRef: e.sourceRef, occurredAt: e.occurredAt,
    };
    const existing = this.evidence.get(e.id);
    if (existing) {
      // Compare domain values, not incoming JSON object property order.
      const canonical = { id: existing.id, scopeId: existing.scopeId, observerId: existing.observerId,
        participantIds: [...new Set(existing.participantIds)].sort(), modality: existing.modality,
        source: existing.source, sourceRef: existing.sourceRef, occurredAt: existing.occurredAt };
      if (JSON.stringify(canonical) !== JSON.stringify(normalized)) {
        throw new Error("Memory evidence is immutable; use a new event ID");
      }
    }
    const episode = this.episodes.get(context.episodeId);
    if (episode && (episode.scopeId !== e.scopeId || episode.observerId !== e.observerId)) {
      throw new Error("Episode scope/observer mismatch");
    }
    if (!existing) this.evidence.set(e.id, normalized);
    if (!episode) this.episodes.set(context.episodeId, {
      scopeId: e.scopeId, observerId: e.observerId, occurredAt: e.occurredAt,
    });
  }

  /** 远程模式下把库里的既有 binding 注入本地图，后续 bind() 在其上合并证据。 */
  seedBinding(id: string, binding: MemoryBinding): void {
    if (this.bindings.has(id)) return;
    this.bindings.set(id, {
      ...binding,
      subjectIds: [...binding.subjectIds].sort(),
      evidenceIds: [...binding.evidenceIds],
    });
  }

  bind(id: string, context: MemoryWriteContext): MemoryBinding {
    const previous = this.bindings.get(id);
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
    this.register(context);
    this.bindings.set(id, binding);
    this.link(e.id, id, "supports", binding.scopeId, 1, "memory_evidence");
    this.link(context.episodeId, id, "contains", binding.scopeId, 1, "memory_episode");
    return structuredClone(binding);
  }

  inherit(id: string, parentId: string): void {
    const binding = this.binding(parentId);
    if (!binding) return;
    this.bindings.set(id, binding);
    for (const evidenceId of binding.evidenceIds) {
      this.link(evidenceId, id, "supports", binding.scopeId, 1, "memory_evidence");
    }
    this.link(binding.episodeId, id, "contains", binding.scopeId, 1, "memory_episode");
  }

  link(from: string, to: string, kind: MemoryRelation["kind"], scopeId: string,
    weight = 1, fromTable: MemoryRelation["fromTable"] = "memory_trace",
    toTable: MemoryRelation["toTable"] = "memory_trace"): void {
    const id = memoryIdentity([scopeId, fromTable, from, toTable, to, kind]);
    this.relations.set(id, { scopeId, from, to, fromTable, toTable, kind, weight });
  }

  /** Episodic co-occurrence works even when two modalities have unrelated embeddings. */
  neighbors(id: string, options: RecallOptions, limit = 24): Array<{ id: string; weight: number }> {
    if (!this.visible(id, options)) return [];
    const binding = this.bindings.get(id);
    if (!binding) return [];
    const episodes = new Set([...this.relations.values()].filter((r) =>
      r.to === id && r.kind === "contains" && r.scopeId === binding.scopeId).map((r) => r.from));
    const ids = new Set([...this.relations.values()].filter((r) =>
      episodes.has(r.from) && r.kind === "contains" && r.scopeId === binding.scopeId && r.to !== id).map((r) => r.to));
    return [...ids].sort().slice(0, limit).map((id) => ({ id, weight: 0.8 }));
  }

  activate(event: MemoryActivationRecord): boolean {
    const id = memoryIdentity([event.turnId, event.memoryId]);
    // Migrated stores may use a different record ID; domain identity remains turn + trace.
    if ([...this.activations.values()].some((old) => old.turnId === event.turnId && old.memoryId === event.memoryId)) return false;
    this.activations.set(id, { ...event });
    return true;
  }

  remove(id: string): void {
    for (const [key, r] of this.relations) {
      if ((r.from === id && r.fromTable === "memory_trace") || (r.to === id && r.toTable === "memory_trace")) this.relations.delete(key);
    }
    this.bindings.delete(id);
    for (const [key, activation] of this.activations) if (activation.memoryId === id) this.activations.delete(key);
    // Evidence belongs to the source-retention policy, not to cognitive forgetting.
  }
}

/**
 * 绑定对某次召回是否可见。
 * ★ canonical scope（人格协议出厂记忆）对该人格所有会话可见，不随会话隔离；
 *   unscoped（无 scopeId）是维护/调试 API，不是联系人边界。
 */
export function bindingVisibleTo(binding: MemoryBinding | undefined, options: RecallOptions): boolean {
  if (!options.scopeId) return true;
  return binding
    ? binding.scopeId === options.scopeId || binding.scopeId === CANONICAL_SCOPE_ID
    : options.includeLegacy === true;
}
