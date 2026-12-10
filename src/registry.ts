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

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { personaDir, personasRoot, registryPath } from "./paths.ts";
import type { BehaviorSpec } from "./behavior.ts";
import type { PersonaConfig } from "./types.ts";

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
  `);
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
    kind: typeof configRaw.generatedBy === "string" && configRaw.generatedBy.startsWith("mira-build")
      ? "mira"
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

  // 保证有且仅有一个 active：优先 virgo，否则按 id 排序取第一个。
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
  } catch {
    return null;
  }
}

export function loadBehaviorFromRegistry(id: string): BehaviorSpec | null {
  const rec = getPersonaRecord(id) ?? syncPersonaFromDisk(id);
  if (!rec?.behaviorJson) return null;
  try {
    return JSON.parse(rec.behaviorJson) as BehaviorSpec;
  } catch {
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
    db.close();
    db = null;
    return;
  }
  try {
    rmSync(registryPath(), { force: true });
  } catch {
    /* 文件不存在就算了 */
  }
}
