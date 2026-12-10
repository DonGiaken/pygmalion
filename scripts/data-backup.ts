/**
 * 数据备份：记忆库 + 聊天记录库（含 WAL/SHM）+ 人格关键文件。
 *
 * ★ 设计目标：服务器上也能跑（docker 把整个目录挂进 /app，
 *   数据在 PYGMALION_DATA_DIR=/app/data）。备份目录也在数据根下，
 *   方便整目录归档；WAL 先 checkpoint 再拷贝，得到一致快照。
 *
 * 用法：
 *   本地：  node --experimental-strip-types scripts/data-backup.ts
 *   服务器：docker compose exec pygmalion node --experimental-strip-types scripts/data-backup.ts
 *   可选参数：--keep=10（保留最近 N 份备份，默认 10）
 *
 * 产出 <dataRoot>/backups/<时间戳>/：
 *   memories.sqlite3（+ -wal/-shm）
 *   chat.sqlite3（+ -wal/-shm）
 *   personas/<id>/ 的 affect.json mind.json history.jsonl impressions.jsonl
 *     self_narrative.md facts.jsonl.migrated config.json persona.md behavior.json
 *   manifest.json（文件清单 + sha256 + 大小 + 表行数）
 *
 * 回滚：停服务 → 把备份文件拷回原位 → 启动。
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { chatlogPath, dataRoot, personaDir, personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const KEEP = (() => {
  const arg = process.argv.find((a) => a.startsWith("--keep="));
  const n = arg ? Number(arg.split("=")[1]) : 10;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10;
})();

const PERSONA = resolveDefaultPersonaId() ?? "virgo";
const ROOT = dataRoot();
const STAMP = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
const BACKUP_DIR = join(ROOT, "backups", STAMP);

// ---------------------------------------------------------------- 快照

/** 对 sqlite 库做 WAL checkpoint（TRUNCATE），让主文件自洽可拷 */
function checkpoint(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  for (let i = 0; i < 5; i++) {
    try {
      const r = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy?: number;
      };
      if (!r.busy) break;
    } catch {
      /* 忙就再来一次 */
    }
  }
  db.close();
}

interface ManifestFile {
  name: string;
  size: number;
  sha256: string;
}

function copyWithWal(src: string, destName: string, manifest: ManifestFile[]): void {
  if (!existsSync(src)) return;
  cpSync(src, join(BACKUP_DIR, destName));
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(src + suffix)) {
      cpSync(src + suffix, join(BACKUP_DIR, destName + suffix));
    }
  }
  const buf = readFileSync(src);
  manifest.push({
    name: destName,
    size: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
  });
}

/** 关键文本文件直接拷 */
function copyText(src: string, destName: string, manifest: ManifestFile[]): void {
  if (!existsSync(src)) return;
  const buf = readFileSync(src);
  const dest = join(BACKUP_DIR, destName);
  mkdirSync(join(dest, ".."), { recursive: true });
  writeFileSync(dest, buf);
  manifest.push({
    name: destName,
    size: buf.length,
    sha256: createHash("sha256").update(buf).digest("hex"),
  });
}

function tableCounts(dbPath: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!existsSync(dbPath)) return out;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);
  for (const t of tables) {
    try {
      out[t] = Number((db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get() as { n: number }).n);
    } catch {
      out[t] = -1;
    }
  }
  db.close();
  return out;
}

// ---------------------------------------------------------------- 主流程

const memDir = personaMemoryDir(PERSONA);
const memDb = join(memDir, "memories.sqlite3");
const chatDb = chatlogPath();
const pDir = personaDir(PERSONA);

mkdirSync(BACKUP_DIR, { recursive: true });
const manifest: ManifestFile[] = [];

// 1) 记忆库（WAL checkpoint 后拷贝）
if (existsSync(memDb)) {
  checkpoint(memDb);
  copyWithWal(memDb, "memories.sqlite3", manifest);
}

// 2) 聊天记录库
if (existsSync(chatDb)) {
  checkpoint(chatDb);
  copyWithWal(chatDb, "chat.sqlite3", manifest);
}

// 3) 人格与状态文件（记忆的配套）
for (const f of [
  "affect.json",
  "mind.json",
  "history.jsonl",
  "impressions.jsonl",
  "self_narrative.md",
  "facts.jsonl.migrated",
  "config.json",
  "persona.md",
  "behavior.json",
]) {
  const src = f === "persona.md" || f === "config.json" || f === "behavior.json"
    ? join(pDir, f)
    : join(memDir, f);
  copyText(src, `persona/${f}`, manifest);
}

// 4) 清单
writeFileSync(
  join(BACKUP_DIR, "manifest.json"),
  JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      dataRoot: ROOT,
      persona: PERSONA,
      memories: tableCounts(memDb),
      chatlog: tableCounts(chatDb),
      files: manifest,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

// 5) 清理旧备份（保留最近 KEEP 份）
const backupsDir = join(ROOT, "backups");
const old = readdirSync(backupsDir)
  .filter((d) => /^\d{4}-/.test(d))
  .sort()
  .reverse();
for (const d of old.slice(KEEP)) {
  rmSync(join(backupsDir, d), { recursive: true, force: true });
}

// 6) 摘要
console.log(`\n数据备份完成：${BACKUP_DIR}`);
for (const f of manifest) {
  console.log(`  ${f.name.padEnd(32)} ${(f.size / 1024).toFixed(1).padStart(9)} KB  ${f.sha256.slice(0, 12)}`);
}
console.log(`\n记忆库：${JSON.stringify(tableCounts(memDb))}`);
console.log(`聊天库：${JSON.stringify(tableCounts(chatDb))}`);
console.log(`\n回滚方式：停服务 → 把上面的文件拷回原位 → 启动。`);
console.log(`（备份目录：${relative(ROOT, BACKUP_DIR)}；保留最近 ${KEEP} 份）`);
