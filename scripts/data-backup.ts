/**
 * 数据备份：一个 persona owner 的完整 SurrealDB 快照 + chatlog/registry SQLite + 状态文件。
 * 用法：node --env-file=.env --experimental-strip-types scripts/data-backup.ts [--persona=ID] [--keep=10]
 *
 * memory.snapshot.json 是唯一的权威记忆备份（含所有图记录和原始向量）。
 * 不读取/迁移历史 memories.sqlite3，不把复制旧 SQLite 说成完整记忆备份。
 * 每个数据库内部一致；跨记忆、聊天、注册表与状态文件没有全局事务，需停写获得整体一致点。
 * 恢复须停服务、核对 owner/schema/version，用显式仓库导入/CAS 工具恢复 SurrealDB，
 * 再恢复本地文件。仅复制文件不会恢复远端记忆；本脚本不实现或触发恢复。
 */
import { createHash, randomUUID } from "node:crypto";
import { logWarn } from "../src/log.ts";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { chatlogPath, contactsPath, dataRoot, personaDir, personaMemoryDir, registryPath } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";
import { createMemoryRepository, MEMORY_SCHEMA } from "../src/memory/surreal.ts";

interface ManifestFile { name: string; size: number; sha256: string; }

async function main(): Promise<void> {
  const keepArg = process.argv.find((a) => a.startsWith("--keep="));
  const keep = keepArg ? Number(keepArg.slice("--keep=".length)) : 10;
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("--keep 必须是正整数");
  const persona = process.argv.find((a) => a.startsWith("--persona="))?.slice("--persona=".length)
    ?? resolveDefaultPersonaId() ?? "virgo";
  if (!/^[A-Za-z0-9_-]+$/.test(persona)) throw new Error("--persona 必须是合法的人格 id");
  const root = resolve(dataRoot());
  const memoryDir = personaMemoryDir(persona);
  const repository = createMemoryRepository(memoryDir);
  // 先读权威快照；配置/连接失败必须整次失败，不能产生看似成功的文件备份。
  const snapshot = await repository.load();
  const capturedAt = new Date().toISOString();
  const memoryCounts: Record<string, number> = {};
  for (const r of snapshot.records) memoryCounts[r.table] = (memoryCounts[r.table] ?? 0) + 1;
  const owner = { storeId: repository.storeId, persona, memoryPath: relative(root, memoryDir).split("\\").join("/") };

  mkdirSync(root, { recursive: true });
  const backupsDir = join(root, "backups");
  mkdirSync(backupsDir, { recursive: true });
  const canonicalBackups = realpathSync(backupsDir);
  if (lstatSync(backupsDir).isSymbolicLink() || dirname(canonicalBackups) !== realpathSync(root)) {
    throw new Error("拒绝使用重定向到数据根之外的 backups 目录");
  }
  const stamp = capturedAt.replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
  const backupDir = join(canonicalBackups, stamp);
  mkdirSync(backupDir); // 独占新目录，绝不覆盖以前的备份。
  const files: ManifestFile[] = [];
  function recordFile(name: string): void {
    const bytes = readFileSync(join(backupDir, name));
    files.push({ name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  function writeJson(name: string, value: unknown): void {
    writeFileSync(join(backupDir, name), JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    recordFile(name);
  }
  function copyText(src: string, name: string): void {
    if (!existsSync(src)) return;
    const dest = join(backupDir, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src), { flag: "wx" });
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
      // SQLite 自己生成一致副本；不能 checkpoint 后竞态复制主文件/WAL。
      db.prepare("VACUUM INTO ?").run(join(backupDir, name));
    } finally { db.close(); }
    recordFile(name);
    return tableCounts(join(backupDir, name));
  }

  writeJson("memory.snapshot.json", {
    format: "pygmalion.memory.snapshot",
    version: 1,
    schema: MEMORY_SCHEMA,
    backend: "surrealdb",
    owner,
    capturedAt,
    revision: snapshot.revision,
    records: snapshot.records,
  });
  const chatlog = backupSqlite(chatlogPath(), "chat.sqlite3");
  const registry = backupSqlite(registryPath(), "registry.sqlite3");
  const contacts = backupSqlite(contactsPath(), "contacts.sqlite3");
  for (const name of ["affect.json", "mind.json", "virgo-state.json", "impressions.jsonl", "life.json", "self_narrative.md", "config.json", "persona.md", "behavior.json"]) {
    const src = ["config.json", "persona.md", "behavior.json"].includes(name)
      ? join(personaDir(persona), name) : join(memoryDir, name);
    copyText(src, `persona/${name}`);
  }
  copyTree(join(memoryDir, "chats"), "persona/memory/chats");
  copyTree(join(memoryDir, "minds"), "persona/memory/minds");
  writeJson("manifest.json", {
    format: "pygmalion.data-backup", version: 2, complete: true,
    createdAt: new Date().toISOString(), dataRoot: root, persona, owner,
    memory: { file: "memory.snapshot.json", revision: snapshot.revision, tables: memoryCounts },
    chatlog, registry, contacts,
    scope: "One memory owner only; other personas/avatars require separate snapshots.",
    consistency: "Each database is internally consistent; stop application writes for cross-store consistency.",
    restore: "Explicit SurrealDB snapshot import required. Copying files alone does not restore memory.",
    files: [...files],
  });

  // 仅回收本格式的完整备份；不删除未知目录、旧格式、失败的半份或符号链接。
  const completed = readdirSync(canonicalBackups).filter((name) => {
    if (!/^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{8}$/.test(name)) return false;
    const path = resolve(canonicalBackups, name);
    if (dirname(path) !== canonicalBackups || lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) return false;
    try {
      const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")) as Record<string, unknown>;
      return manifest["format"] === "pygmalion.data-backup" && manifest["version"] === 2 && manifest["complete"] === true
        && manifest["persona"] === persona;
    } catch (error) { logWarn("data-backup", error); return false; }
  }).sort().reverse();
  for (const name of completed.slice(keep)) {
    const target = resolve(canonicalBackups, name);
    if (dirname(target) !== canonicalBackups || target === backupDir || lstatSync(target).isSymbolicLink()
      || realpathSync(target) !== target) throw new Error(`拒绝删除未验证的备份路径：${target}`);
    rmSync(target, { recursive: true });
  }
  console.log(`\n数据备份完成：${backupDir}`);
  for (const file of files) console.log(`  ${file.name.padEnd(32)} ${(file.size / 1024).toFixed(1).padStart(9)} KB  ${file.sha256.slice(0, 12)}`);
  console.log(`\nSurrealDB owner=${repository.storeId} revision=${snapshot.revision}：${JSON.stringify(memoryCounts)}`);
  console.log(`聊天库：${JSON.stringify(chatlog)}；注册表：${JSON.stringify(registry)}`);
  console.log("恢复须显式导入 memory.snapshot.json 到匹配的 SurrealDB owner；只复制文件不会恢复记忆。其他 owner 未包含。");
  console.log(`每库快照一致，跨库一致需要停写；本 persona 保留最近 ${keep} 份完整备份。`);
}

main().catch((error: unknown) => {
  console.error(`[备份失败] ${error instanceof Error ? error.message : String(error)}\n未完成备份不能用于完整恢复；请核对 SurrealDB 配置与输出目录。`);
  process.exitCode = 1;
});
