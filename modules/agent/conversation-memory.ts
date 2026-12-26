/** Shared live/rebuild ingestion: raw evidence first, optional strength annotation second. */
import { DEFAULT_INITIAL_STRENGTH, coerceInitialStrength, type Extractor } from "./extract.ts";
import type { MemoryStore, MemoryWriteContext } from "./memory.ts";
import type { Fact } from "./types.ts";
import { logWarn } from "../shared/log.ts";

export interface ChatMemoryInput {
  id: string;
  conversationId: string;
  senderId: string;
  observerId: string;
  role: "user" | "assistant";
  text: string;
  /** Milliseconds, matching durable ChatLog messages (memory graph uses seconds). */
  createdAt: number;
  /**
   * 可选：调用方（Session）指定写入 scope。像模式下传 avatarMemoryScope(avatarId)——
   * 同一个像的所有会话共用记忆池（plan-avatar-chat.md §1.5-2）；不传时退回
   * `observerId:conversationId` 的旧会话级格式（CLI 单人格路径）。
   */
  scopeOverride?: string;
}

export interface RememberChatMessageResult {
  id: string;
  created: boolean;
  moodDelta: number;
  fact: Fact;
  ratingFailed?: boolean;
}

/** Stable per-message observed-speaker provenance, independent of mutable group membership. */
export function conversationMemoryContext(input: ChatMemoryInput): MemoryWriteContext {
  if (![input.id, input.conversationId, input.senderId, input.observerId].every((v) => typeof v === "string" && v.trim()) ||
      !Number.isFinite(input.createdAt) || !Number.isFinite(new Date(input.createdAt).getTime()) ||
      typeof input.text !== "string" || !["user", "assistant"].includes(input.role)) {
    throw new Error("Invalid chat memory identity, role, text or timestamp");
  }
  const scopeId = input.scopeOverride && typeof input.scopeOverride === "string" && input.scopeOverride.trim()
    ? input.scopeOverride
    : `${input.observerId}:${input.conversationId}`;
  return {
    evidence: {
      id: `${scopeId}:message:${input.id}:${input.role}`,
      scopeId, observerId: input.observerId, participantIds: [input.senderId],
      modality: "text", source: input.role === "user" ? "user" : "agent",
      sourceRef: input.id, occurredAt: input.createdAt / 1000,
    },
    episodeId: `${scopeId}:turn:${input.id}`,
    // The subject is the speaker of this utterance, not the subject of every quoted claim.
    subjectIds: [input.senderId], representation: "episodic",
    epistemic: input.role === "user" ? "reported" : "generated",
  };
}

export async function rememberChatMessage(
  memory: MemoryStore,
  extractor: Extractor,
  input: ChatMemoryInput,
): Promise<RememberChatMessageResult> {
  const context = conversationMemoryContext(input);
  const stored = await memory.addConversationMessage({
    text: `${input.role === "user" ? "用户" : "助手"}（${JSON.stringify(input.senderId)}）说：${input.text}`,
    rawText: input.text, role: input.role,
  }, context);
  // Includes pending/failed annotations after a crash: source completeness never depends on a model retry.
  if (!stored.created) return { ...stored, moodDelta: 0 };

  let rating;
  try {
    const raw = await extractor.rateInitialStrength(input.text, input.role, new Date(input.createdAt));
    rating = { ...coerceInitialStrength(raw), ...(raw.failed ? { failed: true } : {}) };
  } catch (error) {
    logWarn("conversation-memory/rateInitialStrength", error);
    rating = { initialStrength: DEFAULT_INITIAL_STRENGTH, moodDelta: 0, failed: true };
  }
  // Only model errors are optional; failed durable writes must reach the caller/session flush.
  const fact = await memory.rateConversationMessage(stored.id, rating.initialStrength, rating.failed);
  return { ...stored, fact, moodDelta: input.role === "user" ? rating.moodDelta : 0,
    ...(rating.failed ? { ratingFailed: true } : {}) };
}
