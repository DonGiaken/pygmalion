/**
 * persona import —— 人格协议 bundle 导入器（v1：seed 目录形态）。
 *
 * 协议依据：persona-protocol/docs/persona-protocol.md v0.2。
 *
 * 边界（明确拒绝，不静默降级）：
 *  - v1 只导入 seed（出厂人格）；snapshot（活人快照）导入未实现，明确报错；
 *  - v1 只接受目录形态；.persona.tgz（含加密包）导入未实现，明确报错；
 *  - 拒绝覆盖：注册表已有该人格、人格目录已存在、或远端记忆 owner 非空 → 整体拒绝
 *    （"人格不换" —— 重新导入等于换人）；
 *  - 全部校验在写库前完成；记忆提交失败做尽力清理并回滚本地文件，保证可重试。
 *
 * 导入后的出厂记忆：
 *  - scope 保持协议占位值 "canonical"，运行时对该人格所有会话可见（graph/surreal
 *    的 scope 过滤已扩展）；
 *  - source = "canonical" 的事实由 yanshi 等管道写好人称主语，渲染层不需补主语；
 *  - 文字行向量缺省为空，由现有 reindexMissing 分批补算（逐批自动可用）。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { logError, logWarn } from "./log.ts";
import { personaDir, personaMemoryDir } from "./paths.ts";
import { getPersonaRecord, syncPersonaFromDisk } from "./registry.ts";
import { createMemoryRepository } from "./memory/surreal.ts";
import {
  validateMemoryRecords, type MemoryRecord, type MemoryRepository, type MemoryTable,
} from "./memory/repository.ts";

export const SUPPORTED_PROTOCOL_VERSION = "0.2.0";

export interface ImportOptions {
  /** 实际写入；false = 只出计划与校验（dry-run） */
  yes: boolean;
}

export interface ImportResult {
  ok: boolean;
  personaId: string;
  kind: string;
  pronoun: string;
  recordCount: number;
  errors: string[];
  warnings: string[];
  /** dry-run 时的计划动作列表 */
  plan: string[];
}

class ImportContext {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];
  readonly plan: string[] = [];
  fail(message: string): void { this.errors.push(message); }
  warn(message: string): void { this.warnings.push(message); }
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** personaId 字符集（协议 §3）：禁 /、\、..、控制字符与前导点。 */
function validPersonaId(id: unknown): id is string {
  if (typeof id !== "string" || id.trim().length === 0) return false;
  if (id.includes("/") || id.includes("\\") || id.includes("..")) return false;
  if (id.startsWith(".")) return false;
  for (const ch of id) if (ch.charCodeAt(0) < 32) return false;
  return true;
}

function readJson(dir: string, rel: string, ctx: ImportContext): unknown | null {
  const abs = join(dir, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) { ctx.fail(`缺少文件：${rel}`); return null; }
  try {
    return JSON.parse(readFileSync(abs, "utf8"));
  } catch (error) {
    ctx.fail(`JSON 解析失败：${rel}（${(error as Error).message}）`);
    return null;
  }
}

function readText(dir: string, rel: string, ctx: ImportContext): string | null {
  const abs = join(dir, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) { ctx.fail(`缺少文件：${rel}`); return null; }
  try {
    return readFileSync(abs, "utf8");
  } catch (error) {
    ctx.fail(`读取失败：${rel}（${(error as Error).message}）`);
    return null;
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      if (lstatSync(abs).isSymbolicLink()) {
        out.push(`${relative(dir, abs).split(sep).join("/")}::SYMLINK`);
        continue;
      }
      if (lstatSync(abs).isDirectory()) walk(abs);
      else out.push(relative(dir, abs).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

function checkHashes(dir: string, manifest: Record<string, unknown>, ctx: ImportContext): void {
  const files = asObj(manifest["files"]);
  if (!files) { ctx.fail("manifest.files 缺失"); return; }
  const entries = new Map(Object.entries(files));
  for (const relPath of walkFiles(dir)) {
    if (relPath === "manifest.json") continue;
    if (relPath.endsWith("::SYMLINK")) {
      ctx.fail(`bundle 内不允许符号链接：${relPath.slice(0, -"::SYMLINK".length)}`);
      continue;
    }
    const entry = entries.get(relPath);
    if (!entry) { ctx.fail(`文件未登记在 manifest.files：${relPath}`); continue; }
    const meta = asObj(entry);
    if (!meta) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(join(dir, relPath));
    } catch (error) {
      ctx.fail(`无法读取：${relPath}（${(error as Error).message}）`);
      continue;
    }
    const actualSha = sha256Hex(buf);
    if (meta["sha256"] !== actualSha) {
      ctx.fail(`哈希不匹配：${relPath}（manifest 声明 ${String(meta["sha256"]).slice(0, 16)}…，实际 ${actualSha.slice(0, 16)}…）`);
    }
    if (meta["bytes"] !== buf.length) {
      ctx.fail(`字节数不匹配：${relPath}（manifest 声明 ${String(meta["bytes"])}，实际 ${buf.length}）`);
    }
    entries.delete(relPath);
  }
  for (const [relPath] of entries) ctx.fail(`manifest.files 指向不存在的文件：${relPath}`);
}

function loadPersonaJson(dir: string, manifest: Record<string, unknown>, ctx: ImportContext): Record<string, unknown> | null {
  const persona = asObj(readJson(dir, "persona.json", ctx));
  if (!persona) return null;
  const id = persona["id"];
  if (!validPersonaId(id)) ctx.fail(`persona.json 的 id 不合法（禁 /、\\、..、控制字符与前导点）：${String(id)}`);
  if (id !== manifest["personaId"]) ctx.fail(`persona.json 的 id 与 manifest.personaId 不一致：${String(id)} ≠ ${String(manifest["personaId"])}`);
  if (typeof persona["displayName"] !== "string" || persona["displayName"].trim() === "") ctx.fail("persona.json 缺 displayName");
  const pronoun = persona["pronoun"];
  if (pronoun !== "她" && pronoun !== "他" && pronoun !== "TA") ctx.fail(`persona.json 的 pronoun 必须是 她/他/TA：${String(pronoun)}`);
  const kind = persona["kind"];
  if (kind !== "persona" && kind !== "mira" && kind !== "character") ctx.fail(`persona.json 的 kind 未注册：${String(kind)}`);
  const traits = asObj(persona["traits"]);
  if (!traits) {
    ctx.fail("persona.json 缺 traits");
  } else {
    for (const key of ["extraversion", "openness", "agreeableness", "conscientiousness"]) {
      const v = traits[key];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) ctx.fail(`traits.${key} 必须是 0–100 的数字：${String(v)}`);
    }
  }
  if (persona["chronotype"] !== "morning" && persona["chronotype"] !== "night") ctx.fail(`chronotype 必须是 morning/night：${String(persona["chronotype"])}`);
  const mood = persona["moodBaseline"];
  if (mood !== undefined && (typeof mood !== "number" || mood < -0.25 || mood > 0.25)) ctx.fail(`moodBaseline 必须在 [-0.25, 0.25]：${String(mood)}`);
  return persona;
}

function loadBehaviorJson(dir: string, ctx: ImportContext): string | null {
  const behavior = asObj(readJson(dir, "behavior.json", ctx));
  if (!behavior) return null;
  if (typeof behavior["schema"] !== "number" || behavior["schema"] < 1) ctx.fail("behavior.json 缺合法的 schema 版本号");
  if (typeof behavior["id"] !== "string") ctx.fail("behavior.json 缺 id");
  if (!asObj(behavior["turn"])) ctx.fail("behavior.json 缺 turn");
  return JSON.stringify(behavior, null, 2) + "\n";
}

function loadRecords(dir: string, ctx: ImportContext): MemoryRecord[] {
  const relPath = "memory/records.jsonl";
  const text = readText(dir, relPath, ctx);
  if (text === null) return [];
  const records: MemoryRecord[] = [];
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const seen = new Set<string>();
  lines.forEach((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      ctx.fail(`${relPath} 第 ${index + 1} 行解析失败：${(error as Error).message}`);
      return;
    }
    const row = asObj(parsed);
    if (!row) { ctx.fail(`${relPath} 第 ${index + 1} 行必须是对象`); return; }
    const table = String(row["table"]);
    const id = String(row["id"]);
    const data = asObj(row["data"]);
    if (!data) { ctx.fail(`${relPath} 第 ${index + 1} 行缺 data 对象`); return; }
    const known: MemoryTable[] = ["memory_trace", "memory_evidence", "memory_episode", "memory_binding", "memory_relation", "memory_link"];
    if (!known.includes(table as MemoryTable)) {
      ctx.fail(`${relPath} 第 ${index + 1} 行：table 不合法（memory_activation 不属于交换格式）：${table}`);
      return;
    }
    const key = `${table}:${id}`;
    if (seen.has(key)) { ctx.fail(`${relPath} 第 ${index + 1} 行：记录重复（${key}）`); return; }
    seen.add(key);
    // 交换格式内向量一律 null；sidecar 里有则写库前注入
    if (data["embedding"] !== null && data["embedding"] !== undefined) {
      ctx.fail(`${relPath} 第 ${index + 1} 行：记录内 embedding 必须为 null（向量走 embeddings.jsonl）`);
    }
    records.push({ table: table as MemoryTable, id, data });
  });
  // 与 pygmalion 权威校验等价：字段形状 + id 派生不变量 + 引用闭合（校验失败整体拒绝）
  try {
    validateMemoryRecords(records);
  } catch (error) {
    ctx.fail(`记忆记录校验失败：${(error as Error).message}`);
  }
  return records;
}

function loadEmbeddings(dir: string, records: MemoryRecord[], ctx: ImportContext): Map<string, { model: string; vector: number[] }> {
  const out = new Map<string, { model: string; vector: number[] }>();
  const relPath = "memory/embeddings.jsonl";
  if (!existsSync(join(dir, relPath))) return out;
  const text = readText(dir, relPath, ctx);
  if (text === null) return out;
  const traceIds = new Set(records.filter((r) => r.table === "memory_trace").map((r) => r.id));
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  lines.forEach((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      ctx.fail(`${relPath} 第 ${index + 1} 行解析失败：${(error as Error).message}`);
      return;
    }
    const entry = asObj(parsed);
    if (!entry) { ctx.fail(`${relPath} 第 ${index + 1} 行必须是对象`); return; }
    const id = String(entry["id"]);
    if (!traceIds.has(id)) ctx.fail(`${relPath} 第 ${index + 1} 行：id 必须是已存在的 trace id：${id}`);
    const model = entry["model"];
    if (typeof model !== "string" || model.trim() === "") ctx.fail(`${relPath} 第 ${index + 1} 行：model 必须是非空字符串`);
    const dimension = entry["dimension"];
    if (!Number.isSafeInteger(dimension) || Number(dimension) <= 0) ctx.fail(`${relPath} 第 ${index + 1} 行：dimension 必须是正整数`);
    const vector = entry["vector"];
    if (!Array.isArray(vector) || !vector.every((v) => typeof v === "number" && Number.isFinite(v))) {
      ctx.fail(`${relPath} 第 ${index + 1} 行：vector 必须是有限数字数组`);
    } else if (vector.length !== Number(dimension)) {
      ctx.fail(`${relPath} 第 ${index + 1} 行：vector 长度（${vector.length}）≠ dimension（${String(dimension)}）`);
    }
    if (typeof model === "string" && Array.isArray(vector)) out.set(id, { model, vector });
  });
  return out;
}

async function checkTarget(id: string, ctx: ImportContext, hard: boolean): Promise<number | null> {
  if (getPersonaRecord(id) !== null) {
    ctx.fail(`人格 "${id}" 已在注册表里 —— 导入等于换人，拒绝。人格不换。`);
  }
  if (existsSync(personaDir(id)) && readdirSync(personaDir(id)).length > 0) {
    ctx.fail(`人格目录已存在：${personaDir(id)} —— 拒绝覆盖（先归档再导入）。`);
  }
  const repository = createMemoryRepository(personaMemoryDir(id));
  try {
    const snapshot = await repository.load();
    if (snapshot.records.length > 0 || snapshot.revision !== 0) {
      ctx.fail(`目标 ${id} 的记忆 owner 非空（${snapshot.records.length} 条记录）—— 拒绝混合已有记忆。`);
    }
    return snapshot.revision;
  } catch (error) {
    if (hard) {
      ctx.fail(`无法检查远端记忆：${(error as Error).message}`);
    } else {
      ctx.warn(`dry-run 无法检查远端记忆（${(error as Error).message}）—— 真跑时会强制检查。`);
      logWarn("persona-import/check-target", error);
    }
    return null;
  }
}

/** 批量提交入口：优先 commitBulk（上千条记录逐条 commit 要几十分钟，见 repository 注释）。 */
function bulkCommit(repository: MemoryRepository, input: { expectedRevision: number; operationId: string; changes: Array<{ table: MemoryTable; id: string; data: Record<string, unknown> | null }> }): Promise<number> {
  if (repository.commitBulk) return repository.commitBulk(input);
  return repository.commit(input);
}

/** 记忆提交失败后的尽力清理：删除本次写入的记录，保证可重试。 */
async function cleanupRecords(repository: MemoryRepository, records: MemoryRecord[]): Promise<void> {
  try {
    const revision = await repository.getRevision?.().catch(() => null);
    if (revision === null || revision === undefined) return;
    await bulkCommit(repository, {
      expectedRevision: revision,
      operationId: randomUUID(),
      changes: records.map((r) => ({ table: r.table, id: r.id, data: null })),
    });
  } catch (error) {
    logError("persona-import/cleanup", error);
  }
}

export async function importBundle(bundleDir: string, options: ImportOptions): Promise<ImportResult> {
  const ctx = new ImportContext();
  const yes = options.yes === true;

  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    ctx.fail(`bundle 目录不存在：${bundleDir}`);
    return finish(ctx, "", "", "", 0);
  }
  const manifest = asObj(readJson(bundleDir, "manifest.json", ctx));
  if (!manifest) return finish(ctx, "", "", "", 0);

  if (manifest["protocolVersion"] !== SUPPORTED_PROTOCOL_VERSION) {
    ctx.fail(`协议版本不兼容：${String(manifest["protocolVersion"])}（本导入器支持 ${SUPPORTED_PROTOCOL_VERSION}）`);
  }
  if (manifest["artifactKind"] !== "seed") {
    ctx.fail(`v1 只支持 seed 导入；artifactKind=${String(manifest["artifactKind"])}（snapshot 导入未实现）`);
  }
  checkHashes(bundleDir, manifest, ctx);

  const persona = loadPersonaJson(bundleDir, manifest, ctx);
  if (!persona) return finish(ctx, String(manifest["personaId"] ?? ""), "", "", 0);

  const personaId = String(manifest["personaId"]);
  const kind = String(persona["kind"]);
  const pronoun = String(persona["pronoun"]);

  const behaviorJson = loadBehaviorJson(bundleDir, ctx);
  const personaMd = readText(bundleDir, "persona.md", ctx);
  const selfNarrative = readText(bundleDir, "self_narrative.md", ctx);
  if (personaMd !== null && personaMd.trim().length === 0) ctx.fail("persona.md 为空");
  if (selfNarrative !== null && selfNarrative.trim().length === 0) ctx.fail("self_narrative.md 为空");
  const lineageJson = existsSync(join(bundleDir, "lineage.json"))
    ? readText(bundleDir, "lineage.json", ctx)
    : null;

  const records = loadRecords(bundleDir, ctx);
  const embeddings = loadEmbeddings(bundleDir, records, ctx);

  // 注入 sidecar 向量到 trace 记录（写库前的最终形态）
  let vectorCount = 0;
  for (const record of records) {
    if (record.table !== "memory_trace") continue;
    const entry = embeddings.get(record.id);
    if (entry) {
      record.data["embedding"] = entry.vector;
      record.data["embeddingModel"] = entry.model;
      vectorCount++;
    }
  }

  ctx.plan.push(`导入 seed「${personaId}」（kind=${kind}，pronoun=${pronoun}，记忆 ${records.length} 条，向量 ${vectorCount} 条）`);
  ctx.plan.push(`写入 ${personaDir(personaId)}/ 的 config.json / behavior.json / persona.md / memory/self_narrative.md`);
  ctx.plan.push(`记忆入库（scope=canonical，对该人格所有会话可见；文字向量缺省由运行时逐批补算）`);
  ctx.plan.push(`同步人格注册表（kind=${kind}）`);

  const expectedRevision = await checkTarget(personaId, ctx, yes);
  if (ctx.errors.length > 0) return finish(ctx, personaId, kind, pronoun, records.length);
  if (!yes) {
    ctx.plan.push("\n确认无误后加 --yes 真跑。");
    return finish(ctx, personaId, kind, pronoun, records.length);
  }

  // ── 写库顺序：记忆先提交（失败即清理+中止，本地什么都不留）；
  //    本地文件随后；注册表最后。任何一步失败都尽力回滚，保证可重试。
  const repository = createMemoryRepository(personaMemoryDir(personaId));
  try {
    await bulkCommit(repository, {
      expectedRevision: expectedRevision ?? 0,
      operationId: randomUUID(),
      changes: records.map((r) => ({ table: r.table, id: r.id, data: r.data })),
    });
  } catch (error) {
    logError("persona-import/commit", error);
    await cleanupRecords(repository, records);
    ctx.fail(`记忆提交失败（已尽力清理，可重试）：${(error as Error).message}`);
    return finish(ctx, personaId, kind, pronoun, records.length);
  }

  try {
    mkdirSync(personaDir(personaId), { recursive: true });
    mkdirSync(personaMemoryDir(personaId), { recursive: true });
    writeFileSync(join(personaDir(personaId), "config.json"), JSON.stringify(persona, null, 2) + "\n", "utf8");
    if (behaviorJson) writeFileSync(join(personaDir(personaId), "behavior.json"), behaviorJson, "utf8");
    if (personaMd !== null) writeFileSync(join(personaDir(personaId), "persona.md"), personaMd, "utf8");
    if (selfNarrative !== null) writeFileSync(join(personaMemoryDir(personaId), "self_narrative.md"), selfNarrative, "utf8");
    if (lineageJson !== null) writeFileSync(join(personaMemoryDir(personaId), "lineage.json"), lineageJson, "utf8");
  } catch (error) {
    logError("persona-import/write-files", error);
    await cleanupRecords(repository, records);
    rmSync(personaDir(personaId), { recursive: true, force: true });
    ctx.fail(`本地文件写入失败（已回滚）：${(error as Error).message}`);
    return finish(ctx, personaId, kind, pronoun, records.length);
  }

  const synced = syncPersonaFromDisk(personaId);
  if (!synced) {
    logError("persona-import/registry", new Error("同步注册表后读不到行"));
    ctx.fail("人格注册表同步失败（文件已写入，请人工检查后清理重试）");
    return finish(ctx, personaId, kind, pronoun, records.length);
  }

  return finish(ctx, personaId, kind, pronoun, records.length);
}

function finish(ctx: ImportContext, personaId: string, kind: string, pronoun: string, recordCount: number): ImportResult {
  return {
    ok: ctx.errors.length === 0,
    personaId,
    kind,
    pronoun,
    recordCount,
    errors: ctx.errors,
    warnings: ctx.warnings,
    plan: ctx.plan,
  };
}
