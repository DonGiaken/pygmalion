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
  /** Optional event/message time window, epoch seconds; [from, to). */
  createdFrom?: number;
  createdTo?: number;
}

export interface MemoryActivation {
  turnId: string;
  ids: readonly string[];
  now: Date;
  mode: "attended" | "recalled" | "associated";
  scopeId?: string;
  includeLegacy?: boolean;
}

/** Canonical durable representation. All timestamps remain epoch seconds, not ISO strings. */
export interface MemoryTrace {
  id: string;
  kind: string;
  text: string;
  embedding: number[] | null;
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
  /** 现实有效期的起止（epoch 秒）；缺失/null = 未知。 */
  validFrom?: number | null;
  validTo?: number | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number | null;
  accessCount: number;
  strengthAt: number | null;
  stability: number;
  meta: string | null;
  groupId: string | null;
}

export interface MemoryEpisode {
  scopeId: string;
  observerId: string;
  occurredAt: number;
}

export interface MemoryRelation {
  scopeId: string;
  from: string;
  to: string;
  fromTable: "memory_trace" | "memory_evidence" | "memory_episode";
  toTable: "memory_trace";
  kind: "supports" | "contains" | "revises" | "associated";
  weight: number;
}

export interface MemoryActivationRecord {
  turnId: string;
  memoryId: string;
  mode: MemoryActivation["mode"];
  at: number;
}

export interface MemoryLink {
  aId: string;
  bId: string;
  strength: number;
  kind: string;
  createdAt: number;
  lastAccessedAt: number | null;
  accessCount: number;
}
