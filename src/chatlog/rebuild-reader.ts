/**
 * Read-only chatlog replay. This is NOT the retired memories.sqlite3 reader.
 *
 * Visibility is conversation-scoped: the source bot must be a recorded member
 * or an actual visible speaker. In particular, `main` grants no special access.
 * Archived conversations remain history. Deleted messages, system/event types,
 * system senders and blank content are excluded. All other visible content is
 * retained verbatim (including image/file captions, greetings and bot-only
 * conversations); media files and message metadata are never opened.
 *
 * Membership has no leave/visibility history in the chatlog schema, so this
 * cannot reconstruct historical join/leave ACLs. Evidence identifies the actual
 * speaker; it does not claim that every current member witnessed each message.
 * A read transaction fixes the snapshot and an upper rowid fixes the traversal.
 * Only one bounded page of messages is materialized, not the complete chatlog.
 */
import { DatabaseSync } from "node:sqlite";

/** 镜子的会话 id：与人格记忆完全分开的另一项功能。镜像模式在实时路径绕过
 *  Session（不写人格记忆），重放必须保持一致，不能把镜像对话算进人格记忆。 */
export const MIRROR_CONVERSATION_ID = "mirror";

export interface RebuildMessage {
  seq: number;
  id: string;
  conversationId: string;
  senderId: string;
  observerId: string;
  role: "user" | "assistant";
  text: string;
  /** Epoch milliseconds, as stored by chatlog (not memory's epoch seconds). */
  createdAt: number;
}

export interface RebuildCounts {
  total: number;
  eligible: number;
  conversations: number;
  excluded: number;
}

interface MessageRow {
  seq: number;
  id: string;
  conversation_id: string;
  sender_id: string;
  sender_kind: string;
  content: string;
  created_at: number;
}

// Keep the same predicate for counting and paging. Do not infer a human's id
// from a hard-coded handle (group chats can contain several human speakers).
const VISIBLE = `
  m.deleted_at IS NULL
  AND m.type NOT IN ('system', 'event')
  AND sender.kind IN ('human', 'bot')
  AND length(trim(m.content, char(9) || char(10) || char(13) || ' ')) > 0
  AND c.kind IN ('direct', 'group')
  AND (
    EXISTS (SELECT 1 FROM conversation_members member
      WHERE member.conversation_id = m.conversation_id AND member.participant_id = ?)
    OR EXISTS (SELECT 1 FROM messages own
      WHERE own.conversation_id = m.conversation_id AND own.sender_id = ?
        AND own.rowid <= ? AND own.deleted_at IS NULL
        AND own.type NOT IN ('system', 'event')
        AND length(trim(own.content, char(9) || char(10) || char(13) || ' ')) > 0)
  )`;
const FROM = `FROM messages m
  JOIN participants sender ON sender.id = m.sender_id
  JOIN conversations c ON c.id = m.conversation_id`;

export class ChatRebuildReader {
  private readonly db: DatabaseSync;
  private readonly observerId: string;
  private readonly botId: string;
  private readonly pageSize: number;
  private readonly excludeConversationIds: ReadonlySet<string>;
  private readonly exclusionClause: string;
  private readonly exclusionParams: readonly string[];
  readonly upperWatermark: number;

  constructor(path: string, observerId: string, sourceHandle = observerId, pageSize = 128,
    excludeConversationIds: Iterable<string> = []) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1024) {
      throw new Error("Invalid replay page size.");
    }
    this.observerId = observerId;
    this.pageSize = pageSize;
    this.excludeConversationIds = new Set(excludeConversationIds);
    this.exclusionParams = [...this.excludeConversationIds];
    this.exclusionClause = this.exclusionParams.length
      ? ` AND m.conversation_id NOT IN (${this.exclusionParams.map(() => "?").join(", ")})`
      : "";
    this.db = new DatabaseSync(path, { readOnly: true });
    try {
      this.db.exec("PRAGMA query_only = ON; BEGIN");
      const bot = this.db.prepare("SELECT id FROM participants WHERE handle = ? AND kind = 'bot'")
        .get(sourceHandle) as { id: string } | undefined;
      if (!bot) throw new Error("Source persona/avatar is not a bot participant in this chatlog.");
      this.botId = bot.id;
      const watermark = this.db.prepare("SELECT coalesce(max(rowid), 0) AS seq FROM messages")
        .get() as { seq: number };
      if (!Number.isSafeInteger(watermark.seq) || watermark.seq < 0) throw new Error("Invalid chatlog watermark.");
      this.upperWatermark = watermark.seq;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  counts(): RebuildCounts {
    const total = this.db.prepare("SELECT count(*) AS n FROM messages WHERE rowid <= ?")
      .get(this.upperWatermark) as { n: number };
    const eligible = this.db.prepare(`SELECT count(*) AS n, count(DISTINCT m.conversation_id) AS conversations
      ${FROM} WHERE m.rowid <= ? AND ${VISIBLE}${this.exclusionClause}`)
      .get(this.upperWatermark, this.botId, this.botId, this.upperWatermark, ...this.exclusionParams) as { n: number; conversations: number };
    return { total: total.n, eligible: eligible.n, conversations: eligible.conversations, excluded: total.n - eligible.n };
  }

  *messages(limit = Infinity): Generator<RebuildMessage> {
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Invalid replay limit.");
    const statement = this.db.prepare(`SELECT m.rowid AS seq, m.id, m.conversation_id, m.sender_id,
      sender.kind AS sender_kind, m.content, m.created_at ${FROM}
      WHERE m.rowid > ? AND m.rowid <= ? AND ${VISIBLE}${this.exclusionClause}
      ORDER BY m.rowid LIMIT ?`);
    let cursor = 0;
    let yielded = 0;
    while (yielded < limit) {
      // This .all() is deliberately bounded, never an entire-history snapshot.
      const rows = statement.all(cursor, this.upperWatermark, this.botId, this.botId,
        this.upperWatermark, ...this.exclusionParams, Math.min(this.pageSize, limit - yielded)) as unknown as MessageRow[];
      if (rows.length === 0) return;
      for (const row of rows) {
        if (!Number.isSafeInteger(row.seq) || row.seq <= cursor ||
          !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
          !row.id || !row.conversation_id || !row.sender_id || typeof row.content !== "string") {
          throw new Error("Invalid chatlog message; replay stopped without skipping it.");
        }
        cursor = row.seq;
        yielded++;
        yield {
          seq: row.seq, id: row.id, conversationId: row.conversation_id, senderId: row.sender_id,
          // Only the source bot is "assistant" (generated); every other speaker —
          // including other bots in a group — is "user" (observed/reported), matching Session.
          observerId: this.observerId, role: row.sender_id === this.botId ? "assistant" : "user",
          text: row.content, createdAt: row.created_at,
        };
      }
    }
  }

  close(): void { this.db.close(); }
}
