/**
 * 数据备份（本地部分）：SQLite 三库（官方 VACUUM INTO 一致副本）+ 人格/状态文件 +
 * manifest + 改动快照去重 + 保留策略。
 *
 * 记忆部分不在这里：用 SurrealDB 官方 CLI 导出（流式），见 deploy/backup-cron.sh：
 *   docker compose exec -T surrealdb /surreal export -e http://127.0.0.1:8000 \
 *     -u "$SURREAL_USER" -p "$SURREAL_PASS" --ns pygmalion --db memory - > <备份目录>/memory-export.surql
 *
 * 用法：
 *   node scripts/data-backup.ts --dir=<备份目录绝对或相对路径> [--all] [--keep=N] [--skip-unchanged]
 *   （--dir 必须已存在且位于 data/backups/ 下；备份目录里若已有 memory-export.surql 会纳入 manifest 与去重哈希）
 *
 * - --skip-unchanged：与上一份完整备份逐文件哈希比对，完全一致则不写 manifest 并删除本次目录
 *   （定时任务每半天跑，只有真的改动才占一份空间）；
 * - --keep=N：保留最近 N 份完整备份（默认 24）。
 */
import { createHash } from "node:crypto";
import { logWarn } from "../modules/shared/log.ts";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { chatlogPath, contactsPath, dataRoot, personasRoot, registryPath } from "../modules/shared/paths.ts";

interface ManifestFile { name: string; size: number; sha256: string; }

const all = process.argv.includes("--all");
const skipUnchanged = process.argv.includes("--skip-unchanged");
const keepArg = process.argv.find((a) => a.startsWith("--keep="));
const keep = keepArg ? Number(keepArg.slice("--keep=".length)) : 24;
if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("--keep 必须是正整数");
const dirArg = process.argv.find((a) => a.startsWith("--dir="))?.slice("--dir=".length);

async function main(): Promise<void> {
  const root = resolve(dataRoot());
  mkdirSync(root, { recursive: true });
  const backupsDir = join(root, "backups");
  mkdirSync(backupsDir, { recursive: true });
  const canonicalBackups = realpathSync(backupsDir);
  if (lstatSync(backupsDir).isSymbolicLink() || dirname(canonicalBackups) !== realpathSync(root)) {
    throw new Error("拒绝使用重定向到数据根之外的 backups 目录");
  }
  if (!dirArg) throw new Error("需要 --dir=<备份目录>（由 backup-cron.sh 创建；官方导出文件已放入其中）");
  // --dir 由 backup-cron.sh 以仓库根为基准传入（host 与容器内都是 data/backups/...）。
  const backupDir = resolve(process.cwd(), dirArg);
  if (dirname(backupDir) !== canonicalBackups || !lstatSync(backupDir).isDirectory()) {
    throw new Error(`备份目录必须位于 backups/ 下且已存在：${backupDir}`);
  }

  const files: ManifestFile[] = [];
  function recordFile(name: string): void {
    const bytes = readFileSync(join(backupDir, name));
    files.push({ name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  function writeJson(name: string, value: unknown): void {
    writeFileSync(join(backupDir, name), JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    recordFile(name);
  }
  function copyTree(srcDir: string, namePrefix: string): void {
    if (!existsSync(srcDir)) return;
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const src = join(srcDir, entry.name);
      const name = `${namePrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        mkdirSync(join(backupDir, name), { recursive: true });
        copyTree(src, name);
      } else if (entry.isFile()) {
        const dest = join(backupDir, name);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(src), { flag: "wx" });
        recordFile(name);
      }
    }
  }
  function tableCounts(path: string): Record<string, number> {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const counts: Record<string, number> = {};
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
      for (const { name } of tables) {
        const quoted = name.replaceAll('"', '""');
        counts[name] = Number((db.prepare(`SELECT COUNT(*) n FROM "${quoted}"`).get() as { n: number }).n);
      }
      return counts;
    } finally { db.close(); }
  }
  function backupSqlite(src: string, name: string): Record<string, number> | null {
    if (!existsSync(src)) return null;
    const db = new DatabaseSync(src, { readOnly: true });
    try {
      db.prepare("VACUUM INTO ?").run(join(backupDir, name)); // 官方一致副本，不手抄 WAL
    } finally { db.close(); }
    recordFile(name);
    return tableCounts(join(backupDir, name));
  }

  // 官方导出文件：必须已由 backup-cron.sh 用 surreal export 写入本目录（流式，不占内存）。
  const exportName = "memory-export.surql";
  if (!existsSync(join(backupDir, exportName))) {
    throw new Error(`缺少官方导出文件 ${exportName}——请用 deploy/backup-cron.sh 跑（先 /surreal export 流式导出，再执行本脚本）`);
  }
  recordFile(exportName);

  // ── SQLite 三库 + 人格文件
  const chatlog = backupSqlite(chatlogPath(), "chat.sqlite3");
  const registry = backupSqlite(registryPath(), "registry.sqlite3");
  const contacts = backupSqlite(contactsPath(), "contacts.sqlite3");
  copyTree(personasRoot(), "personas");
  void all;

  // 改动快照：与上一份完整备份逐文件比对，完全一致就不留新份。
  const digest = createHash("sha256")
    .update(files.map((f) => `${f.name}\u0000${f.sha256}`).sort().join("\u0001"))
    .digest("hex");
  const format = "pygmalion.data-backup-all";
  const manifest = {
    format,
    version: 4,
    complete: true,
    createdAt: new Date().toISOString(),
    dataRoot: root,
    mode: "all",
    memory: {
      file: exportName,
      tool: "surreal export (official CLI, streamed to stdout)",
      note: "SurrealQL 全库导出；恢复用官方 surreal import。",
    },
    chatlog, registry, contacts,
    consistency: "Each database is internally consistent; stop application writes for cross-store consistency.",
    restore: "Restore memory with official surreal import of memory-export.surql; copy files back for SQLite/persona data.",
    digest,
    files: [...files],
  };
  writeJson("manifest.json", manifest);

  // 仅回收本格式的完整备份；不删除未知目录、旧格式、失败的半份或符号链接。
  const completed = readdirSync(canonicalBackups).filter((name) => {
    if (!/^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{8}$/.test(name)) return false;
    const path = resolve(canonicalBackups, name);
    if (path === backupDir) return false; // 改动快照与**上一份**比，不是自己
    if (dirname(path) !== canonicalBackups || lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) return false;
    try {
      const m = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")) as Record<string, unknown>;
      return m["format"] === format && m["version"] === manifest.version && m["complete"] === true;
    } catch (error) { logWarn("data-backup", error); return false; }
  }).sort().reverse();

  if (skipUnchanged && completed.length > 0) {
    try {
      const latest = JSON.parse(readFileSync(join(canonicalBackups, completed[0]!, "manifest.json"), "utf8")) as Record<string, unknown>;
      if (latest["digest"] === digest) {
        rmSync(backupDir, { recursive: true });
        console.log(`无改动，跳过（与 ${completed[0]} 一致）。当前保留 ${completed.length} 份。`);
        return;
      }
    } catch (error) {
      logWarn("data-backup/skip-unchanged", error);
    }
  }

  for (const name of completed.slice(keep)) {
    const target = resolve(canonicalBackups, name);
    if (dirname(target) !== canonicalBackups || target === backupDir || lstatSync(target).isSymbolicLink()
      || realpathSync(target) !== target) throw new Error(`拒绝删除未验证的备份路径：${target}`);
    rmSync(target, { recursive: true });
  }

  console.log(`\n数据备份完成：${backupDir}（保留最近 ${keep} 份）`);
  console.log(`官方导出：${exportName}；聊天库：${JSON.stringify(chatlog)}；注册表：${JSON.stringify(registry)}；联系人：${JSON.stringify(contacts)}`);
  for (const file of files) console.log(`  ${file.name.padEnd(36)} ${(file.size / 1024).toFixed(1).padStart(9)} KB  ${file.sha256.slice(0, 12)}`);
  console.log("恢复：官方 surreal import 导回记忆；SQLite/人格文件直接复制回去。");
}

main().catch((error: unknown) => {
  console.error(`[备份失败] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
