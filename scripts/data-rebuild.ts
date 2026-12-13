/**
 * 从只读 chatlog 重放抽取到新的 SurrealDB staging owner；绝不清空现有记忆。
 *
 * 用法：
 *   data-rebuild.ts --persona=virgo --target=virgo_rebuild_2026       # dry-run
 *   data-rebuild.ts --persona=virgo --target=virgo_rebuild_2026 --yes # 先备份源，再抽取
 *   data-rebuild.ts --persona=virgo --target=virgo_rebuild_2026 --yes --resume
 * 可选 --noise=off、--limit=N。--fresh 不再支持：从头重放请换新的 --target。
 *
 * target 是 data/personas/<target>/memory 对应的独立仓库 owner，不自动注册/切换人格。
 * 初次运行要求本地与远端目标均为空；--resume 只接受匹配的源、owner、输入及仓库 revision。
 * 本脚本不自动导入旧 SQLite、不重嵌入原始旧库、不执行远端删除。
 * 重建完成后人工审计 staging，再用显式 owner 迁移/导入工具安排切换。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { caresFromFacts, loadAffect, saveAffect } from "../src/affect.ts";
import { Extractor } from "../src/extract.ts";
import { readLlmConfig } from "../src/llm.ts";
import { MemoryStore, type NewFactInput } from "../src/memory.ts";
import { createMemoryRepository } from "../src/memory/surreal.ts";
import type { MemoryRepository, MemorySnapshot } from "../src/memory/repository.ts";
import { chatlogPath, dataRoot, personaMemoryDir, PROJECT_ROOT } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const NOISE = /排队测试|连发测试|立即显示测试|隧道测试|本地测试|冒烟|mock|测试-/;
interface Turn { seq: number; userText: string; agentText: string; atMs: number; }
interface RebuildState {
  version: 1;
  sourcePersona: string;
  targetOwner: string;
  inputHash: string;
  revision: number;
  lastSeq: number;
  turns: number;
  updatedAt: string;
}

/** 只读完整聊天快照，不通过 ChatLog.open 建库，也不只取最后 1000 条。 */
function collectTurns(persona: string): Turn[] {
  const db = new DatabaseSync(chatlogPath(), { readOnly: true });
  try {
    db.exec("BEGIN");
    const people = db.prepare("SELECT id, handle FROM participants").all() as Array<{ id: string; handle: string }>;
    const userId = people.find((p) => p.handle === "chen")?.id;
    const botId = people.find((p) => p.handle === persona)?.id;
    if (!userId || !botId) throw new Error(`聊天记录中缺少 chen 或 ${persona}，请确认源人格`);
    const messages = db.prepare(
      "SELECT rowid seq, sender_id, content, created_at FROM messages " +
      "WHERE conversation_id='main' AND deleted_at IS NULL ORDER BY rowid",
    ).all() as Array<{ seq: number; sender_id: string; content: string; created_at: number }>;
    const turns: Turn[] = [];
    let current: Turn | null = null;
    for (const message of messages) {
      if (message.sender_id === userId) {
        if (current) turns.push(current);
        current = { seq: message.seq, userText: message.content, agentText: "", atMs: message.created_at };
      } else if (message.sender_id === botId && current) {
        current.agentText += (current.agentText ? "\n" : "") + message.content;
      }
    }
    if (current) turns.push(current);
    return turns;
  } finally { db.close(); }
}

async function main(): Promise<void> {
  const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const yes = process.argv.includes("--yes");
  const resume = process.argv.includes("--resume");
  const noiseOn = !process.argv.includes("--noise=off");
  const persona = arg("persona") ?? resolveDefaultPersonaId() ?? "virgo";
  const target = arg("target");
  if (!/^[A-Za-z0-9_-]+$/.test(persona) || (target !== undefined && !/^[A-Za-z0-9_-]+$/.test(target))) {
    throw new Error("--persona / --target 必须是合法的人格 id");
  }
  if (process.argv.includes("--fresh")) throw new Error("--fresh 不会重置 SurrealDB；请指定新的 --target=ID 从头重建");
  if (target === persona) throw new Error("--target 必须是新的 staging id，不能指向源人格");
  if (yes && !target) throw new Error("写入必须显式指定 --target=新ID；禁止原地覆盖权威记忆");
  const limit = arg("limit") === undefined ? Infinity : Number(arg("limit"));
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit 必须是正整数");

  const turns = collectTurns(persona);
  const inputHash = createHash("sha256").update(JSON.stringify({ turns, noiseOn, chatlog: resolve(chatlogPath()) })).digest("hex");
  let state: RebuildState | null = null;
  let memoryDir: string | null = null;
  let statePath: string | null = null;
  let repository: ReturnType<typeof createMemoryRepository> | null = null;
  let stagingSnapshot: MemorySnapshot | null = null;
  if (target) {
    memoryDir = resolve(personaMemoryDir(target));
    const targetPersonaDir = dirname(memoryDir);
    const root = resolve(dataRoot());
    // 同时排除路径穿越和已有父目录的符号链接，避免 staging 指回真实人格。
    if (memoryDir !== resolve(root, "personas", target, "memory")) throw new Error("目标路径未通过验证");
    for (const path of [join(root, "personas"), targetPersonaDir, memoryDir]) {
      if (existsSync(path) && (lstatSync(path).isSymbolicLink() || realpathSync(path) !== resolve(path))) {
        throw new Error(`拒绝使用符号链接/重定向目标：${path}`);
      }
    }
    statePath = join(memoryDir, ".data-rebuild.json");
    repository = createMemoryRepository(memoryDir);
    const snapshot = await repository.load();
    stagingSnapshot = snapshot;
    if (resume) {
      if (!existsSync(statePath)) throw new Error("没有 staging 断点；不能对非空目标隐式续跑，请换新的 --target");
      state = JSON.parse(readFileSync(statePath, "utf8")) as RebuildState;
      if (state.version !== 1 || state.sourcePersona !== persona || state.targetOwner !== repository.storeId
        || state.inputHash !== inputHash || state.revision !== snapshot.revision
        || !Number.isSafeInteger(state.lastSeq) || state.lastSeq < 0 || !Number.isSafeInteger(state.turns) || state.turns < 0) {
        throw new Error("断点与源/owner/输入/远端 revision 不一致；拒绝覆盖，请审计后选择新的 --target");
      }
    } else if (snapshot.records.length > 0 || snapshot.revision !== 0
      || (existsSync(targetPersonaDir) && readdirSync(targetPersonaDir).length > 0)) {
      throw new Error("目标本地目录或 SurrealDB owner 非空。选择新的 --target；仅匹配断点可用 --resume。删除目录不能重置远端记忆。");
    }
  } else if (resume) {
    throw new Error("--resume 需要 --target=ID");
  }
  let plan = turns.filter((turn) => turn.seq > (state?.lastSeq ?? 0));
  const skipped = noiseOn ? plan.filter((turn) => NOISE.test(turn.userText)).length : 0;
  if (noiseOn) plan = plan.filter((turn) => !NOISE.test(turn.userText));
  plan = plan.slice(0, limit);
  console.log(`\n记忆重建：${persona} → ${target ?? "（请指定新 --target）"}（${yes ? "写入 staging" : "DRY-RUN"}）`);
  console.log(`  共 ${turns.length} 轮；过滤噪音 ${skipped} 轮；本次 ${plan.length} 轮`);
  if (!yes) {
    for (const turn of plan.slice(0, 10)) console.log(`  #${turn.seq} ${new Date(turn.atMs).toISOString()} ${turn.userText.slice(0, 40)}`);
    console.log("确认后加 --yes --target=新ID；备份源后仅写 staging。不会自动切换 owner 或删除远端记忆。");
    return;
  }
  if (!plan.length) { console.log("没有需要处理的轮次。"); return; }
  if (!memoryDir || !statePath || !repository || !stagingSnapshot) throw new Error("缺少 staging 目标");

  const backup = spawnSync(process.execPath, ["--experimental-strip-types", join(PROJECT_ROOT, "scripts/data-backup.ts"), `--persona=${persona}`], {
    stdio: "inherit", env: process.env,
  });
  if (backup.status !== 0) throw new Error(`源备份失败，中止重建${backup.error ? `：${backup.error.message}` : ""}`);
  const extractor = new Extractor(readLlmConfig());
  mkdirSync(memoryDir, { recursive: true });
  const targetRepository = repository;
  const validatedSnapshot = stagingSnapshot;
  let revision = validatedSnapshot.revision;
  let firstLoad = true;
  // 首次加载使用刚通过空目标/断点验证的快照，后续提交以其 revision 做 CAS。
  // 预检与备份之间若有人写目标，不允许 load 悄悄接纳他人的新记忆再混入重建。
  const stagingRepository: MemoryRepository = {
    storeId: targetRepository.storeId,
    async load() {
      if (firstLoad) { firstLoad = false; return structuredClone(validatedSnapshot); }
      const current = await targetRepository.load();
      if (current.revision !== revision) throw new Error("staging 被其他写入者修改；停止，不自动混合记忆");
      return current;
    },
    async commit(operation) {
      revision = await targetRepository.commit(operation);
      return revision;
    },
  };
  const memory = new MemoryStore(memoryDir, undefined, undefined, stagingRepository);
  await memory.load();
  let completed = state?.turns ?? 0;
  let lastSeq = state?.lastSeq ?? 0;
  let added = 0;
  let merged = 0;
  const saveState = async (): Promise<void> => {
    await memory.flushEmbeddings();
    await stagingRepository.load(); // revision 与本进程最后确认的提交必须一致。
    const next: RebuildState = {
      version: 1, sourcePersona: persona, targetOwner: stagingRepository.storeId, inputHash,
      revision, lastSeq, turns: completed, updatedAt: new Date().toISOString(),
    };
    writeFileSync(statePath!, JSON.stringify(next, null, 2) + "\n", "utf8");
  };
  await saveState();
  for (const turn of plan) {
    try {
      const result = await extractor.extract(turn.userText, turn.agentText);
      const sec = Math.floor(turn.atMs / 1000);
      const inputs: NewFactInput[] = result.facts.map((fact) => ({ ...fact, createdAt: sec, updatedAt: sec }));
      if (inputs.length) {
        const result = await memory.addFacts(inputs);
        added += result.added;
        merged += result.merged;
      }
      completed++;
      lastSeq = turn.seq;
      await saveState();
      console.log(`  #${turn.seq} · 累计 ${completed} 轮 · 新增 ${added} · 合并 ${merged}`);
    } catch (error: unknown) {
      throw new Error(`#${turn.seq} 失败，停止且不跳过此轮：${error instanceof Error ? error.message : String(error)}。检查断点后 --resume；revision 不匹配时请换新 target。`);
    }
  }
  const affectPath = join(memoryDir, "affect.json");
  const affect = loadAffect(affectPath, 0.1);
  affect.cares = caresFromFacts(memory.topByImportance(100));
  saveAffect(affectPath, affect);
  console.log(`\nstaging 完成：owner=${repository.storeId}，新增 ${added} · 合并 ${merged}。源记忆未改动。`);
  console.log("请先用 data:audit / vectorcheck --persona=目标ID 审计，再显式安排 owner 导入/切换；仅复制目录不能切换 SurrealDB 记忆。");
}

main().catch((error: unknown) => {
  console.error(`[重建失败] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
