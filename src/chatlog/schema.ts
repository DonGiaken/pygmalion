/**
 * 聊天记录库的结构。
 *
 * ★ 这是一个**独立组件**：
 *   它不知道"人格"、"记忆"、"情绪"这些东西的存在。
 *   输入是"某个会话里，某人说了一句话"，输出是能查、能导出、能备份的记录。
 *   任何一个聊天软件都需要这一层，和具体是谁在聊无关。
 *
 * 存储：SQLite（单文件，跟着目录就能拷走）
 * 并发：WAL + 每条消息单独提交，永不整表重写
 */

export const SCHEMA_VERSION = 1;

export const DDL = `
-- 元信息（记录结构版本，便于以后迁移）
CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 参与者：真人、机器人、系统，一视同仁
CREATE TABLE IF NOT EXISTS participants (
  id           TEXT PRIMARY KEY,
  handle       TEXT NOT NULL UNIQUE,      -- 稳定标识，如 "chen" / "virgo"
  display_name TEXT,
  kind         TEXT NOT NULL DEFAULT 'human',  -- human | bot | system
  created_at   INTEGER NOT NULL
);

-- 会话
CREATE TABLE IF NOT EXISTS conversations (
  id          TEXT PRIMARY KEY,
  title       TEXT,
  kind        TEXT NOT NULL DEFAULT 'direct',  -- direct | group
  created_at  INTEGER NOT NULL,
  archived_at INTEGER
);

-- 会话成员
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  participant_id  TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  joined_at       INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, participant_id)
);

-- 消息
CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       TEXT NOT NULL REFERENCES participants(id),
  type            TEXT NOT NULL DEFAULT 'text',   -- text | image | file | system | event
  content         TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,               -- 毫秒时间戳
  reply_to        TEXT REFERENCES messages(id),
  edited_at       INTEGER,
  deleted_at      INTEGER,
  meta            TEXT                            -- JSON：延迟、模型、标记等
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_time      ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender    ON messages(sender_id, created_at);

-- 全文索引。
-- ★ 中文必须用 trigram：默认 unicode61 会把整句当成一个词，搜不到。
--   代价是查询至少要 3 个字，2 字的查询由上层回退到 LIKE。
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
  USING fts5(message_id UNINDEXED, content, tokenize='trigram');
`;

/** 全文索引的同步触发器 —— 让 FTS 和 messages 自动保持一致 */
export const FTS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(message_id, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE message_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
  DELETE FROM messages_fts WHERE message_id = old.id;
  INSERT INTO messages_fts(message_id, content) VALUES (new.id, new.content);
END;
`;
