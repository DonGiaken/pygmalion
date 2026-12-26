/**
 * 联系人（自然人）注册表。
 *
 * ★ 一个部署只有一个 host（主人），其余都是 guest（访客/宾客）。
 *   - contacts: 自然人身份（host 唯一 + N 个 guest）
 *   - accounts: 渠道账号 → 自然人（一个 guest 可以有多个渠道账号）
 *   - avatar_contacts: 每个「像 × 联系人」的 direct 会话
 *   - contact_relations: 每段关系的长期状态（亲密度/退缩/在意话题/…）
 *
 * 聊天原文仍归 chatlog，长期记忆仍归 SurrealDB；这里只做身份、会话映射和关系状态。
 */

import { logWarn } from "./log.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { contactsPath } from "./paths.ts";
import type { RelationState } from "../agent/types.ts";

export type ContactRole = "host" | "guest";

export interface Contact {
  id: string;
  displayName: string;
  role: ContactRole;
  createdAt: string;
  updatedAt: string;
}

export interface ContactAccount {
  participantId: string;
  contactId: string;
  channel: string;
  createdAt: string;
  updatedAt: string;
}

export interface AvatarContact {
  avatarId: string;
  contactId: string;
  conversationId: string;
  createdAt: string;
  updatedAt: string;
}

export interface WebAccount {
  id: string;
  username: string;
  passwordHash: string;
  contactId: string;
  role: ContactRole;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelAccount {
  channel: string;
  externalId: string;
  contactId: string;
  displayName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GroupConversation {
  channel: string;
  externalId: string;
  avatarId: string;
  conversationId: string;
  groupName: string | null;
  createdAt: string;
  updatedAt: string;
}

const DDL = `
CREATE TABLE IF NOT EXISTS contacts (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('host', 'guest')),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_one_host ON contacts(role) WHERE role = 'host';

CREATE TABLE IF NOT EXISTS accounts (
  participant_id TEXT PRIMARY KEY,
  contact_id     TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel        TEXT NOT NULL DEFAULT 'web',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS accounts_contact ON accounts(contact_id);

CREATE TABLE IF NOT EXISTS avatar_contacts (
  avatar_id       TEXT NOT NULL,
  contact_id      TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (avatar_id, contact_id),
  UNIQUE (avatar_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS web_accounts (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  contact_id    TEXT NOT NULL UNIQUE REFERENCES contacts(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('host', 'guest')),
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS web_accounts_one_host ON web_accounts(role) WHERE role = 'host';

CREATE TABLE IF NOT EXISTS channel_accounts (
  channel      TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  contact_id   TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  display_name TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (channel, external_id)
);
CREATE INDEX IF NOT EXISTS channel_accounts_contact ON channel_accounts(contact_id);

CREATE TABLE IF NOT EXISTS group_conversations (
  channel         TEXT NOT NULL,
  external_id     TEXT NOT NULL,
  avatar_id       TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  group_name      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (channel, external_id, avatar_id),
  UNIQUE (conversation_id)
);

CREATE TABLE IF NOT EXISTS contact_relations (
  avatar_id  TEXT NOT NULL,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (avatar_id, contact_id)
);
`;

let db: DatabaseSync | null = null;
const nowIso = () => new Date().toISOString();

function open(): DatabaseSync {
  if (db) return db;
  const path = contactsPath();
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(DDL);
  return db;
}

function rowToContact(row: Record<string, unknown>): Contact {
  return {
    id: String(row["id"]),
    displayName: String(row["display_name"]),
    role: String(row["role"]) === "host" ? "host" : "guest",
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export function getContact(id: string): Contact | null {
  const row = open().prepare("SELECT * FROM contacts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? rowToContact(row) : null;
}

export function listContacts(): Contact[] {
  return (open().prepare(
    "SELECT * FROM contacts ORDER BY CASE role WHEN 'host' THEN 0 ELSE 1 END, created_at",
  ).all() as Array<Record<string, unknown>>).map(rowToContact);
}

export function getHostContact(): Contact | null {
  const row = open().prepare("SELECT * FROM contacts WHERE role = 'host'").get() as Record<string, unknown> | undefined;
  return row ? rowToContact(row) : null;
}

export function contactForParticipant(participantId: string): Contact | null {
  const row = open().prepare(
    `SELECT c.* FROM contacts c JOIN accounts a ON a.contact_id = c.id WHERE a.participant_id = ?`,
  ).get(participantId) as Record<string, unknown> | undefined;
  return row ? rowToContact(row) : null;
}

export function accountForContact(contactId: string): ContactAccount | null {
  const row = open().prepare(
    "SELECT * FROM accounts WHERE contact_id = ? ORDER BY created_at LIMIT 1",
  ).get(contactId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    participantId: String(row["participant_id"]),
    contactId: String(row["contact_id"]),
    channel: String(row["channel"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

/** 绑定渠道账号；一个账号只属于一个联系人，已有绑定时不覆盖（同人换号需显式合并）。 */
export function bindAccount(participantId: string, contactId: string, channel = "web"): boolean {
  const at = nowIso();
  const info = open().prepare(
    `INSERT OR IGNORE INTO accounts (participant_id, contact_id, channel, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(participantId, contactId, channel, at, at);
  return Number(info.changes ?? 0) > 0;
}

/**
 * 确保部署里有唯一的 host，并把这个账号绑给 host。
 * 已有 host 时只尝试补绑（账号已属于别人时不抢）。
 */
export function ensureHostContact(input: {
  participantId: string;
  displayName?: string;
  channel?: string;
  id?: string;
}): Contact {
  const existing = getHostContact();
  if (existing) {
    if (input.participantId) bindAccount(input.participantId, existing.id, input.channel ?? "web");
    return existing;
  }
  const id = input.id ?? "host";
  if (getContact(id)) throw new Error(`联系人 id 已被占用：${id}`);
  const at = nowIso();
  open().prepare(
    "INSERT INTO contacts (id, display_name, role, created_at, updated_at) VALUES (?, ?, 'host', ?, ?)",
  ).run(id, input.displayName ?? "你", at, at);
  if (input.participantId) bindAccount(input.participantId, id, input.channel ?? "web");
  return getContact(id)!;
}

/**
 * 新账号默认是陌生人 → 一个 guest 联系人。
 * 同一账号再次调用返回原来的联系人，不重复建人。
 */
export function ensureGuestContact(input: {
  participantId: string;
  displayName?: string;
  channel?: string;
}): Contact {
  const known = contactForParticipant(input.participantId);
  if (known) return known;
  const id = `guest-${randomUUID()}`;
  const at = nowIso();
  const d = open();
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(
      "INSERT INTO contacts (id, display_name, role, created_at, updated_at) VALUES (?, ?, 'guest', ?, ?)",
    ).run(id, input.displayName?.trim() || input.participantId.slice(0, 12), at, at);
    d.prepare(
      "INSERT INTO accounts (participant_id, contact_id, channel, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(input.participantId, id, input.channel ?? "web", at, at);
    d.exec("COMMIT");
  } catch (error) {
    d.exec("ROLLBACK");
    throw error;
  }
  return getContact(id)!;
}

export function avatarContact(avatarId: string, contactId: string): AvatarContact | null {
  const row = open().prepare(
    "SELECT * FROM avatar_contacts WHERE avatar_id = ? AND contact_id = ?",
  ).get(avatarId, contactId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    avatarId: String(row["avatar_id"]),
    contactId: String(row["contact_id"]),
    conversationId: String(row["conversation_id"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export function ensureAvatarContact(avatarId: string, contactId: string, conversationId: string): AvatarContact {
  const existing = avatarContact(avatarId, contactId);
  if (existing) return existing;
  if (!getContact(contactId)) throw new Error(`没有这个联系人：${contactId}`);
  const at = nowIso();
  open().prepare(
    `INSERT INTO avatar_contacts (avatar_id, contact_id, conversation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(avatarId, contactId, conversationId, at, at);
  return avatarContact(avatarId, contactId)!;
}

export function listAvatarContacts(avatarId: string): Array<AvatarContact & { contact: Contact }> {
  const rows = open().prepare(
    `SELECT ac.*, c.display_name, c.role, c.created_at AS contact_created_at, c.updated_at AS contact_updated_at
     FROM avatar_contacts ac JOIN contacts c ON c.id = ac.contact_id
     WHERE ac.avatar_id = ? ORDER BY CASE c.role WHEN 'host' THEN 0 ELSE 1 END, c.created_at`,
  ).all(avatarId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    avatarId: String(row["avatar_id"]),
    contactId: String(row["contact_id"]),
    conversationId: String(row["conversation_id"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
    contact: {
      id: String(row["contact_id"]),
      displayName: String(row["display_name"]),
      role: String(row["role"]) === "host" ? "host" : "guest",
      createdAt: String(row["contact_created_at"]),
      updatedAt: String(row["contact_updated_at"]),
    },
  }));
}

function rowToWebAccount(row: Record<string, unknown>): WebAccount {
  return {
    id: String(row["id"]),
    username: String(row["username"]),
    passwordHash: String(row["password_hash"]),
    contactId: String(row["contact_id"]),
    role: String(row["role"]) === "host" ? "host" : "guest",
    disabled: Number(row["disabled"]) !== 0,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export function countWebAccounts(): number {
  return Number((open().prepare("SELECT COUNT(*) AS n FROM web_accounts").get() as { n: number }).n);
}

export function getWebAccountByUsername(username: string): WebAccount | null {
  const row = open().prepare("SELECT * FROM web_accounts WHERE username = ? COLLATE NOCASE").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToWebAccount(row) : null;
}

export function getWebAccountById(id: string): WebAccount | null {
  const row = open().prepare("SELECT * FROM web_accounts WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToWebAccount(row) : null;
}

export function getWebAccountByContact(contactId: string): WebAccount | null {
  const row = open().prepare("SELECT * FROM web_accounts WHERE contact_id = ?").get(contactId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToWebAccount(row) : null;
}

export function listWebAccounts(): WebAccount[] {
  return (open().prepare("SELECT * FROM web_accounts ORDER BY created_at").all() as Array<Record<string, unknown>>)
    .map(rowToWebAccount);
}

export function createWebAccount(input: {
  username: string;
  passwordHash: string;
  contactId: string;
  role?: ContactRole;
}): WebAccount {
  const username = input.username.trim();
  if (!username) throw new Error("用户名不能为空");
  const contact = getContact(input.contactId);
  if (!contact) throw new Error(`没有这个联系人：${input.contactId}`);
  const role = input.role ?? contact.role;
  if (role !== contact.role) throw new Error("网页账号角色必须和联系人的 host/guest 一致");
  const id = `web-${randomUUID()}`;
  const at = nowIso();
  open().prepare(
    `INSERT INTO web_accounts (id, username, password_hash, contact_id, role, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(id, username, input.passwordHash, input.contactId, role, at, at);
  return getWebAccountById(id)!;
}

export function setWebAccountPassword(id: string, passwordHash: string): boolean {
  const info = open().prepare(
    "UPDATE web_accounts SET password_hash = ?, updated_at = ? WHERE id = ?",
  ).run(passwordHash, nowIso(), id);
  return Number(info.changes ?? 0) > 0;
}

export function setWebAccountDisabled(id: string, disabled: boolean): boolean {
  const info = open().prepare(
    "UPDATE web_accounts SET disabled = ?, updated_at = ? WHERE id = ?",
  ).run(disabled ? 1 : 0, nowIso(), id);
  return Number(info.changes ?? 0) > 0;
}

function rowToChannelAccount(row: Record<string, unknown>): ChannelAccount {
  return {
    channel: String(row["channel"]),
    externalId: String(row["external_id"]),
    contactId: String(row["contact_id"]),
    displayName: row["display_name"] === null ? null : String(row["display_name"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function rowToGroupConversation(row: Record<string, unknown>): GroupConversation {
  return {
    channel: String(row["channel"]),
    externalId: String(row["external_id"]),
    avatarId: String(row["avatar_id"]),
    conversationId: String(row["conversation_id"]),
    groupName: row["group_name"] === null ? null : String(row["group_name"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export function channelAccountContact(channel: string, externalId: string): Contact | null {
  const row = open().prepare(
    `SELECT c.* FROM contacts c JOIN channel_accounts a ON a.contact_id = c.id
     WHERE a.channel = ? AND a.external_id = ?`,
  ).get(channel, externalId) as Record<string, unknown> | undefined;
  return row ? rowToContact(row) : null;
}

export function getChannelAccount(channel: string, externalId: string): ChannelAccount | null {
  const row = open().prepare(
    "SELECT * FROM channel_accounts WHERE channel = ? AND external_id = ?",
  ).get(channel, externalId) as Record<string, unknown> | undefined;
  return row ? rowToChannelAccount(row) : null;
}

export function bindChannelAccount(input: {
  channel: string;
  externalId: string;
  contactId: string;
  displayName?: string;
}): ChannelAccount {
  if (!getContact(input.contactId)) throw new Error(`没有这个联系人：${input.contactId}`);
  const externalId = input.externalId.trim();
  if (!externalId) throw new Error("渠道账号 externalId 不能为空");
  const at = nowIso();
  open().prepare(
    `INSERT INTO channel_accounts (channel, external_id, contact_id, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel, external_id) DO UPDATE SET
       contact_id = excluded.contact_id,
       display_name = COALESCE(excluded.display_name, channel_accounts.display_name),
       updated_at = excluded.updated_at`,
  ).run(input.channel, externalId, input.contactId, input.displayName?.trim() || null, at, at);
  return getChannelAccount(input.channel, externalId)!;
}

export function listChannelAccounts(contactId?: string): ChannelAccount[] {
  const rows = contactId
    ? open().prepare("SELECT * FROM channel_accounts WHERE contact_id = ? ORDER BY created_at").all(contactId)
    : open().prepare("SELECT * FROM channel_accounts ORDER BY created_at").all();
  return (rows as Array<Record<string, unknown>>).map(rowToChannelAccount);
}

export function findGroupConversation(
  channel: string,
  externalId: string,
  avatarId: string,
): GroupConversation | null {
  const row = open().prepare(
    "SELECT * FROM group_conversations WHERE channel = ? AND external_id = ? AND avatar_id = ?",
  ).get(channel, externalId, avatarId) as Record<string, unknown> | undefined;
  return row ? rowToGroupConversation(row) : null;
}

export function saveGroupConversation(input: {
  channel: string;
  externalId: string;
  avatarId: string;
  conversationId: string;
  groupName?: string;
}): GroupConversation {
  const at = nowIso();
  open().prepare(
    `INSERT INTO group_conversations
       (channel, external_id, avatar_id, conversation_id, group_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel, external_id, avatar_id) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       group_name = COALESCE(excluded.group_name, group_conversations.group_name),
       updated_at = excluded.updated_at`,
  ).run(
    input.channel,
    input.externalId,
    input.avatarId,
    input.conversationId,
    input.groupName?.trim() || null,
    at,
    at,
  );
  return findGroupConversation(input.channel, input.externalId, input.avatarId)!;
}

export function loadRelationState(avatarId: string, contactId: string): RelationState | null {
  const row = open().prepare(
    "SELECT state_json FROM contact_relations WHERE avatar_id = ? AND contact_id = ?",
  ).get(avatarId, contactId) as { state_json?: string } | undefined;
  if (!row?.state_json) return null;
  try {
    const parsed = JSON.parse(row.state_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as RelationState : null;
  } catch (error) {
    logWarn("contacts/loadRelationState", error);
    return null;
  }
}

export function saveRelationState(avatarId: string, contactId: string, state: RelationState): void {
  const at = nowIso();
  open().prepare(
    `INSERT INTO contact_relations (avatar_id, contact_id, state_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(avatar_id, contact_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
  ).run(avatarId, contactId, JSON.stringify(state), at, at);
}

/** 测试用：清空联系人/账号/关系表并关闭句柄。 */
export function resetContactsForTest(): void {
  if (db) {
    db.exec("DELETE FROM group_conversations");
    db.exec("DELETE FROM channel_accounts");
    db.exec("DELETE FROM web_accounts");
    db.exec("DELETE FROM contact_relations");
    db.exec("DELETE FROM avatar_contacts");
    db.exec("DELETE FROM accounts");
    db.exec("DELETE FROM contacts");
    db.close();
    db = null;
    return;
  }
  try {
    rmSync(contactsPath(), { force: true });
  } catch (error) {
    logWarn("contacts/reset", error);
    /* 文件不存在就算了 */
  }
}
