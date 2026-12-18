/**
 * 只读查看当前嵌入式 SurrealDB 记忆库里实际存了什么。
 *
 * ★ 嵌入式引擎是进程内独占的：运行本脚本前必须停止 pygmalion（否则两个进程
 *   同时打开 SurrealKV 数据目录会抢文件锁）。命令示例：
 *
 *   docker compose stop pygmalion
 *   docker compose run --rm --no-deps pygmalion \
 *     node --no-warnings --experimental-strip-types scripts/memory-inspect.ts \
 *     --persona=virgo
 *   docker compose up -d pygmalion
 *
 * 只读取 repository 快照，不调用模型、不补 embedding、不写记忆。
 * 默认显示 100 条 trace；--filter=名字 只显示文本包含该子串的记录；
 * --limit=N 调整条数；--full 不截断文本。
 */
import { personaMemoryDir } from "../src/paths.ts";
import { memoryStoreId } from "../src/memory/repository.ts";
import { SurrealMemoryRepository } from "../src/memory/surreal.ts";

interface Options {
  persona: string;
  filter: string;
  limit: number;
  full: boolean;
}

function parseOptions(args: string[]): Options {
  let persona = "virgo";
  let filter = "";
  let limit = 100;
  let full = false;
  for (const arg of args) {
    if (arg === "--full") { full = true; continue; }
    if (arg === "--help") {
      console.log("用法: memory-inspect.ts [--persona=ID] [--filter=子串] [--limit=N] [--full]\n运行前请停止 pygmalion。");
      process.exit(0);
    }
    const match = /^--(persona|filter|limit)=(.*)$/.exec(arg);
    if (!match) throw new Error(`不支持的参数: ${arg}`);
    const key = match[1];
    const value = match[2] ?? "";
    if (key === "persona") persona = value;
    else if (key === "filter") filter = value;
    else if (key === "limit") {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error("--limit 必须是正整数");
      limit = n;
    }
  }
  if (!/^[A-Za-z0-9_-]+$/.test(persona)) throw new Error("--persona 必须是合法的人格 id");
  return { persona, filter, limit, full };
}

function toIso(seconds: unknown): string {
  return typeof seconds === "number" && Number.isFinite(seconds)
    ? new Date(seconds * 1000).toISOString()
    : "-";
}

function rawMeta(data: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof data["meta"] !== "string") return null;
  try {
    const meta = JSON.parse(data["meta"]) as unknown;
    return meta && typeof meta === "object" && typeof (meta as Record<string, unknown>)["rawText"] === "string"
      ? meta as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function label(data: Record<string, unknown>): string {
  const raw = rawMeta(data);
  if (raw) return data["source"] === "user" ? "原文·用户" : "原文·助手";
  return String(data["kind"] ?? "?");
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const dir = personaMemoryDir(options.persona);
  const repository = new SurrealMemoryRepository(memoryStoreId(dir));
  const snapshot = await repository.load();
  const counts: Record<string, number> = {};
  for (const record of snapshot.records) {
    counts[record.table] = (counts[record.table] ?? 0) + 1;
  }
  const traces = snapshot.records.filter((record) => record.table === "memory_trace");
  const rawCount = traces.filter((record) => rawMeta(record.data) !== null).length;
  const archivedCount = traces.filter((record) => record.data["archivedAt"] != null).length;

  console.log(`owner=${repository.storeId}`);
  console.log(`dir=${dir}`);
  console.log(`revision=${snapshot.revision} records=${snapshot.records.length}`);
  console.log(`tables=${JSON.stringify(counts)}`);
  console.log(`traces=${traces.length} (原文=${rawCount}, 其他=${traces.length - rawCount}, 已归档=${archivedCount})`);

  const keyword = options.filter.trim().toLowerCase();
  const selected = traces
    .filter((record) => !keyword || String(record.data["text"] ?? "").toLowerCase().includes(keyword))
    .slice(0, options.limit);
  console.log(`显示=${selected.length}/${traces.length}${keyword ? ` filter=${JSON.stringify(options.filter)}` : ""}\n`);

  for (const record of selected) {
    const data = record.data;
    const text = String(data["text"] ?? "");
    const shown = options.full || text.length <= 500 ? text : `${text.slice(0, 500)}…`;
    console.log(`[${label(data)}] ${toIso(data["createdAt"])} source=${String(data["source"] ?? "-")} ` +
      `strength=${String(data["strength"] ?? "-")} importance=${String(data["importance"] ?? "-")} ` +
      `archived=${data["archivedAt"] == null ? "no" : toIso(data["archivedAt"])} id=${record.id}`);
    console.log(`  ${shown}`);
  }
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
