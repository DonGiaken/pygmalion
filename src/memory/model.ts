/** Memory domain contracts. Times are epoch seconds; IDs never come from pronoun matching. */
export type EvidenceModality = "text" | "image" | "audio" | "sensor";
export type EpistemicKind = "reported" | "observed" | "inferred" | "generated";
export type RepresentationKind = "semantic" | "episodic" | "impression" | "intention";

/** A reference to an occurrence, not another copy of its raw media/text. */
export interface MemoryEvidence {
  id: string;
  scopeId: string;
  observerId: string;
  participantIds: string[];
  modality: EvidenceModality;
  source: "user" | "agent" | "external" | "inference";
  sourceRef: string | null;
  occurredAt: number;
}

export interface MemoryWriteContext {
  evidence: MemoryEvidence;
  episodeId: string;
  subjectIds?: string[];
  representation?: RepresentationKind;
  epistemic?: EpistemicKind;
}

export interface MemoryBinding {
  scopeId: string;
  observerId: string;
  subjectIds: string[];
  evidenceIds: string[];
  episodeId: string;
  representation: RepresentationKind;
  epistemic: EpistemicKind;
}

export interface RecallOptions {
  sources?: readonly string[];
  scopeId?: string;
  /** Legacy records have unknown scope; opting in is a migration decision, never implicit. */
  includeLegacy?: boolean;
  /** Only explicit self-reflection may recall without an external cue. */
  allowUncued?: boolean;
}

export interface MemoryActivation {
  turnId: string;
  ids: readonly string[];
  now: Date;
  mode: "attended" | "recalled" | "associated";
  scopeId?: string;
  includeLegacy?: boolean;
}

/** A transactional, idempotent projection batch; local outbox owns retry/ordering. */
export interface ProjectionRecord {
  table: "memory_trace" | "memory_evidence" | "memory_episode" | "memory_relation";
  id: string;
  data: Record<string, unknown> | null;
}
export interface MemoryProjection {
  /** Persist an in-flight barrier; any missing acknowledgement requires manual reconciliation. */
  readonly requiresCommitBarrier?: boolean;
  apply(records: readonly ProjectionRecord[]): Promise<void>;
}
