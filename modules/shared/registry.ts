/**
 * 人格注册表 —— 人格、行为、记忆都是数据，不再写死。
 *
 * ★ 为什么存在：
 *   之前整个系统默认只认识一个人格（各处写死 `"virgo"`），
 *   人格列表 = 扫 data/personas/ 目录，没有"谁是当前人格"的持久记录。
 *   现在：注册表（data/registry.sqlite3）存每个人格的 id、kind、
 *   active 标记与 config/behavior/persona.md 全文，是运行时唯一的源。
 *
 * ★ 与文件的关系：
 *   data/personas/<id>/{config.json, behavior.json, persona.md} 仍是磁盘副本
 *   （工具链、备份、mira 测量脚本直接读文件）。注册表在**读到缺失行或
 *   文件更新**时从文件惰性同步 —— 老数据不需要迁移步骤。
 *
 * ★ 写入方（new-persona / mira-build）：写文件后调用 syncPersonaFromDisk()。
 */

import { logWarn } from "./log.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { personaDir, personasRoot, registryPath } from "./paths.ts";
import type { BehaviorSpec } from "../agent/behavior.ts";
import type { PersonaConfig } from "../agent/types.ts";

export interface PersonaRecord {
  id: string;
  displayName: string;
  kind: string;
  configJson: string;
  behaviorJson: string | null;
  personaMd: string;
  active: number;
  createdAt: string;
  updatedAt: string;
}

/** 音色库：provider_voice_id 是 MiniMax 的 voice_id；本地 id 不依赖供应商。 */
export interface VoiceRecord {
  id: string;
  name: string;
  gender: string;
  source: string;
  provider: string;
  providerVoiceId: string;
  model: string;
  description: string;
  previewText: string;
  samplePath: string | null;
  styleJson: string;
  createdAt: string;
  updatedAt: string;
}

let db: DatabaseSync | null = null;

function open(): DatabaseSync {
  if (db) return db;
  const path = registryPath();
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS personas (
      id            TEXT PRIMARY KEY,
      display_name  TEXT NOT NULL,
      kind          TEXT NOT NULL DEFAULT 'persona',
      config_json   TEXT NOT NULL,
      behavior_json TEXT,
      persona_md    TEXT NOT NULL,
      active        INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS avatars (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      current_persona TEXT NOT NULL,
      created_at      TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS avatar_personas (
      avatar_id  TEXT NOT NULL,
      persona_id TEXT NOT NULL,
      PRIMARY KEY (avatar_id, persona_id)
    );
    CREATE TABLE IF NOT EXISTS avatar_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS voice_profiles (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      gender           TEXT NOT NULL,
      source           TEXT NOT NULL,
      provider         TEXT NOT NULL,
      provider_voice_id TEXT NOT NULL,
      model            TEXT NOT NULL,
      description      TEXT NOT NULL DEFAULT '',
      preview_text     TEXT NOT NULL DEFAULT '',
      sample_path      TEXT,
      style_json       TEXT NOT NULL DEFAULT '{}',
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS persona_voices (
      persona_id TEXT PRIMARY KEY,
      voice_id   TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  // ★ 定稿规则（plan-avatar-chat.md §1.5-4）：一个人格专属于一个像。
  //   数据库层兜底：persona_id 唯一。历史数据违反约束时索引建不起来——
  //   记日志（不允许静默），应用层校验仍会拒绝新的重复挂载。
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_avatar_personas_persona ON avatar_personas(persona_id);");
  } catch (error) {
    logWarn("registry/migrate", `avatar_personas 存在跨像重复人格，唯一索引未建立（先修数据再重启）：${(error as Error).message}`);
  }
  return db;
}

function rowToRecord(row: Record<string, unknown>): PersonaRecord {
  return {
    id: String(row["id"]),
    displayName: String(row["display_name"]),
    kind: String(row["kind"]),
    configJson: String(row["config_json"]),
    behaviorJson: row["behavior_json"] == null ? null : String(row["behavior_json"]),
    personaMd: String(row["persona_md"]),
    active: Number(row["active"]),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

/** 从磁盘读一个人的完整配置（文件不存在返回 null） */
function readFromDisk(id: string): PersonaRecord | null {
  const dir = personaDir(id);
  const configPath = join(dir, "config.json");
  const mdPath = join(dir, "persona.md");
  const behaviorPath = join(dir, "behavior.json");
  if (!existsSync(configPath) || !existsSync(mdPath)) return null;

  const mtime = statSync(configPath).mtimeMs;
  const createdAt = new Date(mtime).toISOString();
  const configRaw = JSON.parse(readFileSync(configPath, "utf8")) as PersonaConfig;

  let behaviorJson: string | null = null;
  if (existsSync(behaviorPath)) behaviorJson = readFileSync(behaviorPath, "utf8");

  return {
    id,
    displayName: configRaw.displayName ?? id,
    kind: typeof configRaw.kind === "string" && ["persona", "mira", "character"].includes(configRaw.kind)
      ? configRaw.kind
      : typeof configRaw.generatedBy === "string" && configRaw.generatedBy.startsWith("mira-build")
        ? "mira"
        : typeof configRaw.generatedBy === "string" &&
            (configRaw.generatedBy.startsWith("yanshi-build") || configRaw.generatedBy.startsWith("character-build"))
          ? "character"
          : "persona",
    configJson: readFileSync(configPath, "utf8"),
    behaviorJson,
    personaMd: readFileSync(mdPath, "utf8"),
    active: 0,
    createdAt: configRaw.createdAt ?? createdAt,
    updatedAt: createdAt,
  };
}

/** 把一个人的磁盘文件同步进注册表（缺行则插入，文件更新则覆盖） */
export function syncPersonaFromDisk(id: string): PersonaRecord | null {
  const fromDisk = readFromDisk(id);
  if (!fromDisk) return null;
  upsertPersona(fromDisk);
  return getPersonaRecord(id);
}

/** 扫描磁盘上所有 persona 目录，同步进注册表，并修剪已消失的行 */
export function syncAllFromDisk(): void {
  const d = open();
  const root = personasRoot();
  const ids = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    : [];

  for (const id of ids) {
    const rec = readFromDisk(id);
    if (rec) upsertPersona(rec);
  }

  // 修剪：目录没了（人格被删），注册表行也删 —— 数据一致性。
  const known = new Set(
    (d.prepare("SELECT id FROM personas").all() as Array<{ id: string }>).map((r) => r.id),
  );
  for (const id of known) {
    if (!ids.includes(id)) {
      d.prepare("DELETE FROM personas WHERE id = ?").run(id);
    }
  }

  ensureSingleActive();
}

/** 保证有且仅有一个 active：优先 virgo，否则按 id 排序取第一个。 */
export function ensureSingleActive(): void {
  const d = open();
  const rows = d.prepare("SELECT id FROM personas ORDER BY id").all() as Array<{ id: string }>;
  if (rows.length === 0) return;
  const activeCount = (
    d.prepare("SELECT COUNT(*) AS n FROM personas WHERE active = 1").get() as { n: number }
  ).n;
  if (activeCount === 1) return;
  const chosen = rows.some((r) => r.id === "virgo")
    ? "virgo"
    : (rows[0]?.id ?? "");
  if (chosen) setActive(chosen);
}

export function upsertPersona(rec: PersonaRecord): void {
  const d = open();
  d.prepare(
    `INSERT INTO personas (id, display_name, kind, config_json, behavior_json, persona_md, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       display_name = excluded.display_name,
       kind = excluded.kind,
       config_json = excluded.config_json,
       behavior_json = excluded.behavior_json,
       persona_md = excluded.persona_md,
       updated_at = excluded.updated_at`,
  ).run(
    rec.id,
    rec.displayName,
    rec.kind,
    rec.configJson,
    rec.behaviorJson,
    rec.personaMd,
    rec.active,
    rec.createdAt,
    rec.updatedAt,
  );
}

/** 修复跨像重复人格：同一 persona_id 只保留一行（优先保留 current_persona 指向它的像），
 *  删掉多余挂载后重建唯一索引。幂等；返回删除的行数。 */
export function repairAvatarPersonaDuplicates(): number {
  const d = open();
  const rows = d.prepare(
    `SELECT ap.rowid AS rowid, ap.avatar_id AS avatar_id, ap.persona_id AS persona_id, a.current_persona AS current_persona
     FROM avatar_personas ap LEFT JOIN avatars a ON a.id = ap.avatar_id
     ORDER BY ap.persona_id, CASE WHEN a.current_persona = ap.persona_id THEN 0 ELSE 1 END, ap.rowid`,
  ).all() as Array<{ rowid: number; persona_id: string }>;
  let removed = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.persona_id)) {
      d.prepare("DELETE FROM avatar_personas WHERE rowid = ?").run(row.rowid);
      removed++;
    } else {
      seen.add(row.persona_id);
    }
  }
  if (removed > 0) {
    try {
      d.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_avatar_personas_persona ON avatar_personas(persona_id);");
    } catch (error) {
      logWarn("registry/repair-avatar", error);
    }
  }
  return removed;
}

/** 显式移除人格（换人重导等运维操作）。SQLite 注册表记录 + 落盘 config.json 都由导入器/归档流程配合处理。 */
export function removePersona(id: string): void {
  const d = open();
  d.prepare("DELETE FROM personas WHERE id = ?").run(id);
  ensureSingleActive();
}

export function getPersonaRecord(id: string): PersonaRecord | null {
  const row = open().prepare("SELECT * FROM personas WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRecord(row) : null;
}

export function listPersonas(): PersonaRecord[] {
  return (open().prepare("SELECT * FROM personas ORDER BY id").all() as Array<Record<string, unknown>>).map(
    rowToRecord,
  );
}

/** 切换当前人格（全局只有一个默认人格；未来多房间可用同一张表扩展） */
export function setActive(id: string): void {
  const d = open();
  const exists = d.prepare("SELECT id FROM personas WHERE id = ?").get(id);
  if (!exists) throw new Error(`注册表里没有这个人格：${id}`);
  d.prepare("UPDATE personas SET active = 0").run();
  d.prepare("UPDATE personas SET active = 1 WHERE id = ?").run(id);
}

/**
 * 解析"现在该用哪个人格"：
 *   1. PYGMALION_PERSONA 环境变量（显式覆盖，兼容旧用法）
 *   2. 注册表里的 active 行
 *   3. 磁盘上存在 virgo → virgo（老数据迁移期）
 *   4. 注册表第一个
 *   5. null —— 调用方给"先创建人格"的提示
 */
export function resolveDefaultPersonaId(): string | null {
  const env = process.env["PYGMALION_PERSONA"];
  if (env) {
    syncPersonaFromDisk(env);
    return env;
  }
  syncAllFromDisk();
  const active = listPersonas().find((r) => r.active === 1);
  if (active) return active.id;
  if (existsSync(personaDir("virgo"))) {
    syncPersonaFromDisk("virgo");
    return "virgo";
  }
  return listPersonas()[0]?.id ?? null;
}

/** 解析出的 config（供启动日志等） */
export function loadConfigFromRegistry(id: string): PersonaConfig | null {
  const rec = getPersonaRecord(id) ?? syncPersonaFromDisk(id);
  if (!rec) return null;
  try {
    return JSON.parse(rec.configJson) as PersonaConfig;
  } catch (error) {
    logWarn("registry/loadConfig", error);
    return null;
  }
}

export function loadBehaviorFromRegistry(id: string): BehaviorSpec | null {
  const rec = getPersonaRecord(id) ?? syncPersonaFromDisk(id);
  if (!rec?.behaviorJson) return null;
  try {
    return JSON.parse(rec.behaviorJson) as BehaviorSpec;
  } catch (error) {
    logWarn("registry/loadBehavior", error);
    return null;
  }
}

/**
 * 把注册表里的内容导出成磁盘文件（供工具链 / 备份使用）。
 * 正常情况下写入方本来就写文件，这里是"以库为准时"的出口。
 */
export function exportPersonaToDisk(id: string): void {
  const rec = getPersonaRecord(id);
  if (!rec) return;
  const dir = personaDir(id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), rec.configJson, "utf8");
  writeFileSync(join(dir, "persona.md"), rec.personaMd, "utf8");
  if (rec.behaviorJson) writeFileSync(join(dir, "behavior.json"), rec.behaviorJson, "utf8");
}

/**
 * 测试用：清空注册表（删行 + 关句柄）。
 * ★ 不能靠删文件 —— 模块缓存着打开的句柄，删文件后再写会
 *   "attempt to write a readonly database"（实测踩过）。
 */
export function resetRegistry(): void {
  if (db) {
    db.exec("DELETE FROM personas");
    db.exec("DELETE FROM avatars");
    db.exec("DELETE FROM avatar_personas");
    db.exec("DELETE FROM voice_profiles");
    db.exec("DELETE FROM persona_voices");
    db.close();
    db = null;
    return;
  }
  try {
    rmSync(registryPath(), { force: true });
  } catch (error) {
    logWarn("registry/reset", error);
    /* 文件不存在就算了 */
  }
}

// ---------------------------------------------------------------- 音色
//
// 音色是「像/人格」之外的共享资产：host 创建一次，可以被多个人格绑定。
// 供应商的 voice_id 和本地 id 分开保存，将来换供应商不会破坏引用。

function rowToVoice(row: Record<string, unknown>): VoiceRecord {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    gender: String(row["gender"]),
    source: String(row["source"]),
    provider: String(row["provider"]),
    providerVoiceId: String(row["provider_voice_id"]),
    model: String(row["model"]),
    description: String(row["description"] ?? ""),
    previewText: String(row["preview_text"] ?? ""),
    samplePath: row["sample_path"] == null ? null : String(row["sample_path"]),
    styleJson: String(row["style_json"] ?? "{}"),
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

export function listVoices(): VoiceRecord[] {
  return (
    open().prepare("SELECT * FROM voice_profiles ORDER BY created_at, id").all() as Array<
      Record<string, unknown>
    >
  ).map(rowToVoice);
}

export function getVoice(id: string): VoiceRecord | null {
  const row = open().prepare("SELECT * FROM voice_profiles WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToVoice(row) : null;
}

export interface CreateVoiceInput {
  id: string;
  name: string;
  gender: string;
  source: string;
  provider: string;
  providerVoiceId: string;
  model: string;
  description: string;
  previewText: string;
  samplePath?: string | null;
  styleJson?: string;
}

export function createVoice(input: CreateVoiceInput): VoiceRecord {
  const now = new Date().toISOString();
  open()
    .prepare(
      `INSERT INTO voice_profiles
       (id, name, gender, source, provider, provider_voice_id, model, description, preview_text, sample_path, style_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.name,
      input.gender,
      input.source,
      input.provider,
      input.providerVoiceId,
      input.model,
      input.description,
      input.previewText,
      input.samplePath ?? null,
      input.styleJson ?? "{}",
      now,
      now,
    );
  return getVoice(input.id)!;
}

export function updateVoiceStyle(id: string, styleJson: string): VoiceRecord | null {
  open()
    .prepare("UPDATE voice_profiles SET style_json = ?, updated_at = ? WHERE id = ?")
    .run(styleJson, new Date().toISOString(), id);
  return getVoice(id);
}

export interface UpdateVoiceDefinitionInput {
  name: string;
  gender: string;
  description: string;
  previewText: string;
  providerVoiceId?: string;
  model?: string;
}

export function deleteVoice(id: string): VoiceRecord | null {
  const existing = getVoice(id);
  if (!existing) return null;
  const d = open();
  d.prepare("DELETE FROM persona_voices WHERE voice_id = ?").run(id);
  d.prepare("DELETE FROM voice_profiles WHERE id = ?").run(id);
  return existing;
}

/** 编辑当前音色定义：本地 id 不变，必要时代替 MiniMax 的 voice_id。 */
export function updateVoiceDefinition(id: string, input: UpdateVoiceDefinitionInput): VoiceRecord | null {
  const existing = getVoice(id);
  if (!existing) return null;
  open()
    .prepare(
      `UPDATE voice_profiles
       SET name = ?, gender = ?, description = ?, preview_text = ?,
           provider_voice_id = ?, model = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      input.name,
      input.gender,
      input.description,
      input.previewText,
      input.providerVoiceId ?? existing.providerVoiceId,
      input.model ?? existing.model,
      new Date().toISOString(),
      id,
    );
  return getVoice(id);
}

export function getPersonaVoiceId(personaId: string): string | null {
  const row = open()
    .prepare("SELECT voice_id FROM persona_voices WHERE persona_id = ?")
    .get(personaId) as { voice_id: string } | undefined;
  return row?.voice_id ?? null;
}

export function setPersonaVoiceId(personaId: string, voiceId: string | null): void {
  const d = open();
  if (voiceId === null) {
    d.prepare("DELETE FROM persona_voices WHERE persona_id = ?").run(personaId);
    return;
  }
  d.prepare(
    `INSERT INTO persona_voices (persona_id, voice_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(persona_id) DO UPDATE SET
       voice_id = excluded.voice_id,
       updated_at = excluded.updated_at`,
  ).run(personaId, voiceId, new Date().toISOString());
}

// ---------------------------------------------------------------- 像（Avatar）
//
// ★ 像 = 记忆容器 + 人格选择：
//   - 一个像有一份**连贯的记忆**（记忆目录 = personas/<像id>/memory，
//     像 id 就是"记忆宿主"人格的 id，老数据零迁移）；
//   - 一个像下挂着多个人格（avatar_personas），切换人格只换"她是谁"，
//     记忆/状态/聊天记录都留在像里；
//   - 不同像之间记忆与记录完全分开（各自的会话 id）。

export interface AvatarRecord {
  id: string;
  name: string;
  currentPersona: string;
  createdAt: string;
  personas: string[];
}

export interface AvatarWithMeta {
  id: string;
  name: string;
  currentPersona: string;
  createdAt: string;
  personas: Array<{ id: string; displayName: string; kind: string }>;
}

function rowToAvatar(row: Record<string, unknown>): AvatarRecord {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    currentPersona: String(row["current_persona"]),
    createdAt: String(row["created_at"]),
    personas: [],
  };
}

export function getAvatar(id: string): AvatarRecord | null {
  const row = open().prepare("SELECT * FROM avatars WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const av = rowToAvatar(row);
  av.personas = (
    open().prepare("SELECT persona_id FROM avatar_personas WHERE avatar_id = ? ORDER BY rowid").all(id) as Array<{
      persona_id: string;
    }>
  ).map((r) => r.persona_id);
  return av;
}

export function listAvatars(): AvatarWithMeta[] {
  const rows = open().prepare("SELECT * FROM avatars ORDER BY created_at").all() as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => {
    const av = rowToAvatar(row);
    const personas = (
      open()
        .prepare("SELECT persona_id FROM avatar_personas WHERE avatar_id = ? ORDER BY rowid")
        .all(av.id) as Array<{ persona_id: string }>
    ).map((r) => r.persona_id);
    return {
      id: av.id,
      name: av.name,
      currentPersona: av.currentPersona,
      createdAt: av.createdAt,
      personas: personas
        .map((pid) => {
          const rec = getPersonaRecord(pid);
          return rec ? { id: rec.id, displayName: rec.displayName, kind: rec.kind } : null;
        })
        .filter((p): p is { id: string; displayName: string; kind: string } => p !== null),
    };
  });
}

function insertAvatar(id: string, name: string, currentPersona: string): void {
  open()
    .prepare("INSERT INTO avatars (id, name, current_persona, created_at) VALUES (?, ?, ?, ?)")
    .run(id, name, currentPersona, new Date().toISOString());
}

export function createAvatarRow(
  id: string,
  name: string,
  personas: string[],
  currentPersona?: string,
): AvatarRecord {
  const d = open();
  if (d.prepare("SELECT id FROM avatars WHERE id = ?").get(id)) {
    throw new Error(`这个像已经存在：${id}`);
  }
  insertAvatar(id, name, currentPersona ?? personas[0] ?? id);
  for (const pid of new Set(personas)) {
    if (pid) addPersonaToAvatar(id, pid);
  }
  return getAvatar(id)!;
}

export function addPersonaToAvatar(avatarId: string, personaId: string): void {
  // ★ 定稿规则（plan-avatar-chat.md §1.5-4）：一个人格专属于一个像。
  //   挂在别的像上就拒绝，不允许两个像共用一个人格。
  const other = open()
    .prepare("SELECT avatar_id FROM avatar_personas WHERE persona_id = ? AND avatar_id != ? LIMIT 1")
    .get(personaId, avatarId) as { avatar_id: string } | undefined;
  if (other) {
    throw new Error(`人格 "${personaId}" 已经专属像 "${other.avatar_id}"——一个人格只能属于一个像`);
  }
  open()
    .prepare("INSERT OR IGNORE INTO avatar_personas (avatar_id, persona_id) VALUES (?, ?)")
    .run(avatarId, personaId);
}

/** 把人格从像上摘下来（不删人格本身；删不删由调用方按是否还有人用决定）。 */
export function removePersonaFromAvatar(avatarId: string, personaId: string): void {
  open()
    .prepare("DELETE FROM avatar_personas WHERE avatar_id = ? AND persona_id = ?")
    .run(avatarId, personaId);
}

/** 还有哪些像挂着这个人格（用于决定删除时要不要清人格本身）。 */
export function listAvatarIdsForPersona(personaId: string): string[] {
  return (
    open()
      .prepare("SELECT avatar_id FROM avatar_personas WHERE persona_id = ? ORDER BY rowid")
      .all(personaId) as Array<{ avatar_id: string }>
  ).map((row) => row.avatar_id);
}

/** 删除注册表里的人格记录及它的音色绑定（不负责删文件与记忆）。 */
export function deletePersonaRecord(personaId: string): void {
  const d = open();
  d.prepare("DELETE FROM persona_voices WHERE persona_id = ?").run(personaId);
  d.prepare("DELETE FROM personas WHERE id = ?").run(personaId);
}

export function setAvatarCurrent(avatarId: string, personaId: string): void {
  const av = getAvatar(avatarId);
  if (!av) throw new Error(`没有这个像：${avatarId}`);
  if (!av.personas.includes(personaId)) {
    throw new Error(`像 ${avatarId} 里没有人格 ${personaId}`);
  }
  open()
    .prepare("UPDATE avatars SET current_persona = ? WHERE id = ?")
    .run(personaId, avatarId);
}

/**
 * 解析"现在该用哪个像"：
 *   没有像时，用活跃人格（resolveDefaultPersonaId）建默认像 —— 老数据零迁移；
 *   像 id = 锚定人格 id，记忆目录沿用 personas/<id>/memory。
 */
export function resolveCurrentAvatar(anchorPersona: string | null): AvatarRecord {
  // ★ 显式指定人格（env / 启动参数）时以它为准：
  //   多个进程共用同一个注册表（网页服务 + 浏览服务 + CLI），
  //   不能让别的进程写下的"当前像"覆盖本进程的选择。
  if (anchorPersona) {
    const byAnchor = listAvatars().find((a) => a.personas.some((p) => p.id === anchorPersona));
    if (byAnchor) return getAvatar(byAnchor.id)!;
    syncPersonaFromDisk(anchorPersona);
    const rec = getPersonaRecord(anchorPersona);
    const av = createAvatarRow(anchorPersona, rec?.displayName ?? anchorPersona, [anchorPersona], anchorPersona);
    setCurrentAvatarId(av.id);
    return av;
  }
  const remembered = getCurrentAvatarId();
  if (remembered) {
    const av = getAvatar(remembered);
    if (av) return av;
  }
  const existing = listAvatars();
  if (existing.length > 0) {
    setCurrentAvatarId(existing[0]!.id);
    return getAvatar(existing[0]!.id)!;
  }
  const anchor = resolveDefaultPersonaId() ?? "virgo";
  syncPersonaFromDisk(anchor);
  const rec = getPersonaRecord(anchor);
  const av = createAvatarRow(anchor, rec?.displayName ?? anchor, [anchor], anchor);
  setCurrentAvatarId(av.id);
  return av;
}

export function getCurrentAvatarId(): string | null {
  const row = open().prepare("SELECT value FROM avatar_meta WHERE key = 'current_avatar'").get() as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setCurrentAvatarId(id: string): void {
  open()
    .prepare(
      "INSERT INTO avatar_meta (key, value) VALUES ('current_avatar', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(id);
}

/**
 * 聊天背景头像（每个像一份，存 avatar_meta，key = "chat_avatar:<像id>"）：
 * 值是数据根下 uploads/ 里的文件名；没有就是没设。
 */
function chatAvatarKey(avatarId: string): string {
  return `chat_avatar:${avatarId}`;
}
export function getChatAvatar(avatarId: string): string | null {
  const row = open()
    .prepare("SELECT value FROM avatar_meta WHERE key = ?")
    .get(chatAvatarKey(avatarId)) as { value: string } | undefined;
  return row?.value ?? null;
}
export function setChatAvatar(avatarId: string, fileName: string | null): void {
  const key = chatAvatarKey(avatarId);
  if (!fileName) {
    open().prepare("DELETE FROM avatar_meta WHERE key = ?").run(key);
    return;
  }
  open()
    .prepare(
      "INSERT INTO avatar_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, fileName);
}

/**
 * 语音开关（每个像一份，存 avatar_meta，key = "voice_enabled:<像id>"）：
 * true = 她的回复自动转语音；没有记录 = 关。
 * ★ 为什么存后端：一个像开、另一个像不开，要按像分开；
 *   前端刷新/换设备/轮询都要能读回当前像的设置（不能只放浏览器 localStorage）。
 */
function voiceEnabledKey(avatarId: string): string {
  return `voice_enabled:${avatarId}`;
}
export function getAvatarVoiceEnabled(avatarId: string): boolean {
  const row = open()
    .prepare("SELECT value FROM avatar_meta WHERE key = ?")
    .get(voiceEnabledKey(avatarId)) as { value: string } | undefined;
  return row?.value === "1";
}
export function setAvatarVoiceEnabled(avatarId: string, enabled: boolean): void {
  open()
    .prepare(
      "INSERT INTO avatar_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(voiceEnabledKey(avatarId), enabled ? "1" : "0");
}
