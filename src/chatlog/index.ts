/**
 * 聊天记录库 —— 独立组件。
 *
 * 见 ./schema.ts 的说明：这一层不认识人格、记忆、情绪。
 * 任何聊天软件都能用同一套接口。
 *
 * 设计要点：
 *   - WAL + 每条消息单独提交：并发写入不会互相覆盖（JSONL 整文件重写会）
 *   - 只 INSERT / 只 UPDATE 单行，永不整表重写
 *   - 中文搜索用 FTS5 trigram，<3 字回退 LIKE
 */

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { DDL, FTS_TRIGGERS, SCHEMA_VERSION } from "./schema.ts";

export type ParticipantKind = "human" | "bot" | "system";
export type ConversationKind = "direct" | "group";
export type MessageType = "text" | "image" | "file" | "system" | "event";

export interface Participant {
  id: string;
  handle: string;
  displayName: string | null;
  kind: ParticipantKind;
}

export interface Conversation {
  id: string;
  title: string | null;
  kind: ConversationKind;
  createdAt: number;
  archivedAt: number | null;
}

export interface Message {
  id: string;
  conversationId: string;
  senderId: string;
  type: MessageType;
  content: string;
  createdAt: number;
  replyTo: string | null;
  meta: Record<string, unknown> | null;
  /**
   * 写入序号（表 rowid），严格单调递增。
   *
   * ★ 为什么要有它：createdAt 是毫秒时间戳，**两条消息完全可能同毫秒**
   *   （连发两条、排队模式下到达即写库时尤其常见）。
   *   只按 createdAt 排序时，并列的消息顺序没有定义；
   *   分页用 `created_at < before` 会把跨页的并列消息永久跳过。
   *   轮询 / 翻页一律用 seq 当游标，时序才有保证。
   */
  seq: number;
}

export interface AppendMessageInput {
  /**
   * 消息 id。默认由服务端生成。
   *
   * ★ 允许客户端指定，是为了"本地先显示"能干净地成立：
   *   客户端生成 id → 立刻显示 → 带同一个 id 上传。
   *   之后轮询拉回来时按 id 就能认出是自己刚发的那条，
   *   不需要靠"内容相同"去猜（重复内容/快速连发时必错）。
   *   同时天然幂等：同一个 id 重试不会写两条。
   */
  id?: string;
  conversationId: string;
  senderId: string;
  content: string;
  type?: MessageType;
  /** 毫秒时间戳；不传就用当前时间 */
  createdAt?: number;
  replyTo?: string | null;
  meta?: Record<string, unknown>;
}

interface MessageRow {
  seq: number;
  id: string;
  conversation_id: string;
  sender_id: string;
  type: string;
  content: string;
  created_at: number;
  reply_to: string | null;
  meta: string | null;
}

export class ChatLog {
  private db: DatabaseSync;
  readonly path: string;

  private constructor(db: DatabaseSync, path: string) {
    this.db = db;
    this.path = path;
  }

  /**
   * 打开（或创建）一个聊天记录库。
   *
   * 会在必要时建表。WAL 让读写互不阻塞，并且断电后能恢复。
   */
  static open(path: string): ChatLog {
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);

    // 并发与持久性：WAL + 正常同步（不是 FULL，本地够用且快很多）
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    // 两个进程同时写时，等一等而不是直接报错
    db.exec("PRAGMA busy_timeout = 5000");

    db.exec(DDL);
    db.exec(FTS_TRIGGERS);

    const row = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'version'")
      .get() as { value?: string } | undefined;
    if (!row) {
      db.prepare("INSERT INTO schema_meta (key, value) VALUES ('version', ?)").run(
        String(SCHEMA_VERSION),
      );
    }

    return new ChatLog(db, path);
  }

  close(): void {
    this.db.close();
  }

  // ------------------------------------------------------------ 参与者

  upsertParticipant(input: {
    handle: string;
    displayName?: string;
    kind?: ParticipantKind;
    id?: string;
  }): Participant {
    const existing = this.db
      .prepare("SELECT id, handle, display_name, kind FROM participants WHERE handle = ?")
      .get(input.handle) as
      | { id: string; handle: string; display_name: string | null; kind: string }
      | undefined;

    if (existing) {
      if (input.displayName !== undefined) {
        this.db
          .prepare("UPDATE participants SET display_name = ? WHERE id = ?")
          .run(input.displayName, existing.id);
      }
      return {
        id: existing.id,
        handle: existing.handle,
        displayName: input.displayName ?? existing.display_name,
        kind: existing.kind as ParticipantKind,
      };
    }

    const id = input.id ?? randomUUID();
    this.db
      .prepare(
        "INSERT INTO participants (id, handle, display_name, kind, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, input.handle, input.displayName ?? null, input.kind ?? "human", Date.now());
    return {
      id,
      handle: input.handle,
      displayName: input.displayName ?? null,
      kind: (input.kind ?? "human") as ParticipantKind,
    };
  }

  listParticipants(): Participant[] {
    const rows = this.db
      .prepare("SELECT id, handle, display_name, kind FROM participants ORDER BY created_at, id")
      .all() as Array<{ id: string; handle: string; display_name: string | null; kind: string }>;
    return rows.map((r) => ({
      id: r.id,
      handle: r.handle,
      displayName: r.display_name,
      kind: r.kind as ParticipantKind,
    }));
  }

  addMember(conversationId: string, participantId: string): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO conversation_members (conversation_id, participant_id, joined_at) VALUES (?, ?, ?)",
      )
      .run(conversationId, participantId, Date.now());
  }

  listMembers(conversationId: string): Participant[] {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.handle, p.display_name, p.kind
         FROM participants p JOIN conversation_members m ON m.participant_id = p.id
         WHERE m.conversation_id = ? ORDER BY m.joined_at, m.rowid`,
      )
      .all(conversationId) as Array<{ id: string; handle: string; display_name: string | null; kind: string }>;
    return rows.map((r) => ({
      id: r.id,
      handle: r.handle,
      displayName: r.display_name,
      kind: r.kind as ParticipantKind,
    }));
  }

  // ------------------------------------------------------------ 会话

  createConversation(input: {
    title?: string;
    kind?: ConversationKind;
    members?: string[];
    id?: string;
  } = {}): Conversation {
    const id = input.id ?? randomUUID();
    const createdAt = Date.now();
    this.db
      .prepare("INSERT INTO conversations (id, title, kind, created_at) VALUES (?, ?, ?, ?)")
      .run(id, input.title ?? null, input.kind ?? "direct", createdAt);

    for (const member of input.members ?? []) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO conversation_members (conversation_id, participant_id, joined_at) VALUES (?, ?, ?)",
        )
        .run(id, member, createdAt);
    }

    return {
      id,
      title: input.title ?? null,
      kind: (input.kind ?? "direct") as ConversationKind,
      createdAt,
      archivedAt: null,
    };
  }

  listConversations(): Conversation[] {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.title, c.kind, c.created_at, c.archived_at,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS n
         FROM conversations c ORDER BY c.created_at DESC`,
      )
      .all() as Array<{
      id: string;
      title: string | null;
      kind: string;
      created_at: number;
      archived_at: number | null;
      n: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      kind: r.kind as ConversationKind,
      createdAt: r.created_at,
      archivedAt: r.archived_at,
    }));
  }

  // ------------------------------------------------------------ 消息

  /**
   * 追加一条消息。
   *
   * ★ 单条 INSERT + 自动提交 —— 这是"绝不丢记录"的关键。
   *   旧实现（JSONL）每次整文件重写，两个进程同时写会互相覆盖。
   */
  appendMessage(input: AppendMessageInput): Message {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const meta = input.meta ? JSON.stringify(input.meta) : null;

    // OR IGNORE：同一个 id 重复提交（网络重试）不会写两条
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, conversation_id, sender_id, type, content, created_at, reply_to, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.conversationId,
        input.senderId,
        input.type ?? "text",
        input.content,
        createdAt,
        input.replyTo ?? null,
        meta,
      );

    return {
      id,
      conversationId: input.conversationId,
      senderId: input.senderId,
      type: (input.type ?? "text") as MessageType,
      content: input.content,
      createdAt,
      replyTo: input.replyTo ?? null,
      meta: input.meta ?? null,
      seq: Number(info.lastInsertRowid),
    };
  }

  listMessages(options: {
    conversationId: string;
    limit?: number;
    /** 只取这个时间之前（用于翻页） */
    before?: number;
    /**
     * before 那条消息的 seq（rowid）。
     *
     * ★ 必须和 before 成对传：同毫秒写进的多条消息，光靠 `created_at < before`
     *   会把跨页边界的并列消息跳过。复合游标 (created_at, rowid) 才不漏不重。
     *   只传 before（老调用方）时保持旧行为。
     */
    beforeSeq?: number;
    includeDeleted?: boolean;
  }): Message[] {
    const limit = Math.max(1, Math.min(1000, options.limit ?? 50));
    const clauses = ["conversation_id = ?", "deleted_at IS NULL"];
    const params: Array<string | number> = [options.conversationId];
    if (options.before !== undefined) {
      if (options.beforeSeq !== undefined) {
        // 复合游标：时间在前，或时间相同但写入序在前
        clauses.push("(created_at < ? OR (created_at = ? AND rowid < ?))");
        params.push(options.before, options.before, options.beforeSeq);
      } else {
        clauses.push("created_at < ?");
        params.push(options.before);
      }
    }
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT rowid AS seq, * FROM messages WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as unknown as MessageRow[];

    // 返回按写入序正序，方便直接读
    return rows.reverse().map(rowToMessage);
  }

  /** 按 id 取一条消息（/api/find-similar 用 messageId 找回图片路径） */
  getMessage(id: string): Message | null {
    const row = this.db
      .prepare("SELECT rowid AS seq, * FROM messages WHERE id = ?")
      .get(id) as unknown as MessageRow | undefined;
    return row ? rowToMessage(row) : null;
  }

  /** 软删除：保留记录，但不出现在列表里 */
  deleteMessage(id: string): boolean {
    const r = this.db
      .prepare("UPDATE messages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
      .run(Date.now(), id);
    return Number(r.changes ?? 0) > 0;
  }

  // ------------------------------------------------------------ 搜索

  /**
   * 全文搜索。
   *
   * ★ 中文限制：FTS5 的 trigram 分词要求查询至少 3 个字。
   *   2 个字的查询（"失眠""面试"）回退到 LIKE —— 单用户规模下完全够用。
   */
  search(
    query: string,
    options: { conversationId?: string; limit?: number } = {},
  ): Message[] {
    const q = query.trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(200, options.limit ?? 30));

    let rows: MessageRow[];
    if ([...q].length >= 3) {
      const clauses = ["m.deleted_at IS NULL"];
      const params: Array<string | number> = [q];
      if (options.conversationId) {
        clauses.push("m.conversation_id = ?");
        params.push(options.conversationId);
      }
      params.push(limit);
      rows = this.db
        .prepare(
          `SELECT m.rowid AS seq, m.* FROM messages m
           JOIN messages_fts f ON f.message_id = m.id
           WHERE f.content MATCH ? AND ${clauses.join(" AND ")}
           ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
        )
        .all(...params) as unknown as MessageRow[];
    } else {
      const clauses = ["deleted_at IS NULL", "content LIKE ?"];
      const params: Array<string | number> = [`%${q}%`];
      if (options.conversationId) {
        clauses.push("conversation_id = ?");
        params.push(options.conversationId);
      }
      params.push(limit);
      rows = this.db
        .prepare(
          `SELECT rowid AS seq, * FROM messages WHERE ${clauses.join(" AND ")}
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(...params) as unknown as MessageRow[];
    }

    return rows.map(rowToMessage);
  }

  // ------------------------------------------------------------ 导出与统计

  /** 导出成 JSONL（一行一条，便于备份和迁移） */
  exportJsonl(conversationId?: string): string {
    const rows = conversationId
      ? (this.db
          .prepare(
            "SELECT rowid AS seq, * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid",
          )
          .all(conversationId) as unknown as MessageRow[])
      : (this.db
          .prepare("SELECT rowid AS seq, * FROM messages ORDER BY created_at, rowid")
          .all() as unknown as MessageRow[]);
    return rows.map((r) => JSON.stringify(rowToMessage(r))).join("\n") + (rows.length ? "\n" : "");
  }

  /** 导出成可读的对话记录 */
  exportMarkdown(conversationId: string): string {
    const conv = this.db
      .prepare("SELECT title FROM conversations WHERE id = ?")
      .get(conversationId) as { title?: string } | undefined;
    const names = new Map<string, string>();
    for (const p of this.db
      .prepare("SELECT id, handle, display_name FROM participants")
      .all() as Array<{ id: string; handle: string; display_name: string | null }>) {
      names.set(p.id, p.display_name ?? p.handle);
    }

    const lines = [`# ${conv?.title ?? conversationId}`, ""];
    for (const m of this.listMessages({ conversationId, limit: 1000 })) {
      const who = names.get(m.senderId) ?? m.senderId;
      const t = new Date(m.createdAt).toISOString().replace("T", " ").slice(0, 19);
      lines.push(`**${who}** · ${t}`);
      lines.push("");
      lines.push(m.content || "（空）");
      lines.push("");
    }
    return lines.join("\n");
  }

  stats(): { conversations: number; messages: number; participants: number } {
    const one = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n);
    return {
      conversations: one("SELECT COUNT(*) n FROM conversations"),
      messages: one("SELECT COUNT(*) n FROM messages"),
      participants: one("SELECT COUNT(*) n FROM participants"),
    };
  }
}

function rowToMessage(r: MessageRow): Message {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    senderId: r.sender_id,
    type: r.type as MessageType,
    content: r.content,
    createdAt: r.created_at,
    replyTo: r.reply_to,
    meta: r.meta ? (JSON.parse(r.meta) as Record<string, unknown>) : null,
    seq: r.seq,
  };
}
