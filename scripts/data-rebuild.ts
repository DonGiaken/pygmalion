/**
 * 记忆重建：以聊天记录为唯一源，从头重放并按新规则重新抽取记忆。
 *
 * ★ 对应 docs/plan-multi-contact.md §3.5：
 *   1. 写库前自动备份（scripts/data-backup.ts）
 *   2. 从头刷 chatlog 全量记录，按轮（用户一句 + 她的连发）重放
 *   3. 新规则：主语（他=主 / 我=她）、她的发言也入记忆、保存贪婪
 *      —— 规则本身在 prompts/extract.md
 *   4. 角色与时间：每条记忆的 created_at 用原始消息时间（不是重建当天）
 *   5. 幂等可重跑：addFacts 相似度合并 + 改口机制兜底；断点续跑
 *   6. 过滤测试噪音消息
 *
 * 用法：
 *   # 先看计划（不调 LLM、不写库）：
 *   node --env-file=.env --experimental-strip-types scripts/data-rebuild.ts
 *   # 真跑（自动备份后写库）：
 *   node --env-file=.env --experimental-strip-types scripts/data-rebuild.ts --yes
 *   # 服务器上：
 *   docker compose exec pygmalion node --env-file=.env --experimental-strip-types scripts/data-rebuild.ts --yes
 *
 * 可选参数：
 *   --yes          写库（否则 dry-run）
 *   --noise=off    不过滤测试噪音消息
 *   --fresh        忽略断点，从头重放
 *   --limit=N      只处理前 N 轮（调试用）
 *   --persona=X    重建哪个人格（默认 PYGMALION_PERSONA / virgo）
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ChatLog } from "../src/chatlog/index.ts";
import { caresFromFacts, loadAffect, saveAffect } from "../src/affect.ts";
import { Extractor } from "../src/extract.ts";
import { readLlmConfig } from "../src/llm.ts";
import { MemoryStore, type NewFactInput } from "../src/memory.ts";
import { chatlogPath, dataRoot, personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const YES = process.argv.includes("--yes");
const NOISE_ON = !process.argv.includes("--noise=off");
const FRESH = process.argv.includes("--fresh");
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const LIMIT = limitArg ? Number(limitArg.split("=")[1]) : Infinity;
const personaArg = process.argv.find((a) => a.startsWith("--persona="));
const PERSONA: string = personaArg
  ? personaArg.slice("--persona=".length)
  : (resolveDefaultPersonaId() ?? "virgo");

const NOISE = /排队测试|连发测试|立即显示测试|隧道测试|本地测试|冒烟|mock|测试-/;
const STATE_PATH = join(dataRoot(), ".data-rebuild.json");

interface Turn {
  seq: number;
  userText: string;
  agentText: string;
  atMs: number;
}

interface RebuildState {
  persona: string;
  lastSeq: number;
  turns: number;
  skipped: number;
  doneAt?: string;
}

function loadState(): RebuildState | null {
  if (!existsSync(STATE_PATH)) return null;
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as RebuildState;
  } catch {
    return null;
  }
}

function saveState(s: RebuildState): void {
  mkdirSync(join(STATE_PATH, ".."), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + "\n", "utf8");
}

/** 从聊天记录拼出轮次（用户一句 + 她的连发为一带） */
function collectTurns(
  chatlog: ChatLog,
  userHandle: string,
  botHandle: string,
): Turn[] {
  const db = new DatabaseSync(chatlogPath(), { readOnly: true });
  const ids = new Map(
    (
      db.prepare("SELECT id, handle FROM participants").all() as Array<{
        id: string;
        handle: string;
      }>
    ).map((r) => [r.handle, r.id]),
  );
  const userId = ids.get(userHandle);
  const botId = ids.get(botHandle);
  db.close();

  // 全量升序（分页拿，避免一次读太多）
  const all = chatlog.listMessages({ conversationId: "main", limit: 1000 });
  const turns: Turn[] = [];
  let current: Turn | null = null;
  let proactive = 0;

  for (const m of all) {
    if (m.senderId === userId) {
      if (current) turns.push(current);
      current = { seq: m.seq, userText: m.content, agentText: "", atMs: m.createdAt };
    } else if (m.senderId === botId) {
      if (!current) {
        proactive++; // 主动搭话（没有前置用户消息），重建时不单独成轮
        continue;
      }
      current.agentText = current.agentText ? current.agentText + "\n" + m.content : m.content;
    }
  }
  if (current) turns.push(current);
  console.log(`  拼出 ${turns.length} 轮（主动搭话 ${proactive} 条不单独成轮）`);
  return turns;
}

async function main(): Promise<void> {
  const chatlog = ChatLog.open(chatlogPath());
  const llm = readLlmConfig();

  console.log(`\n记忆重建：${PERSONA}（${YES ? "写库模式" : "DRY-RUN，不调 LLM 不写库"}）`);
  console.log(`  聊天记录：${chatlogPath()}`);
  console.log(`  记忆库：${join(personaMemoryDir(PERSONA), "memories.sqlite3")}\n`);

  const turns = collectTurns(chatlog, "chen", PERSONA);
  const state = FRESH ? null : loadState();
  let plan = turns;
  if (state && state.persona === PERSONA && state.lastSeq > 0) {
    plan = turns.filter((t) => t.seq > state.lastSeq);
    console.log(`  断点续跑：已处理到 #${state.lastSeq}，剩 ${plan.length} 轮\n`);
  }
  if (Number.isFinite(LIMIT)) plan = plan.slice(0, LIMIT);

  // 过滤测试噪音
  const skippedNoise: Turn[] = [];
  if (NOISE_ON) {
    plan = plan.filter((t) => {
      if (NOISE.test(t.userText)) {
        skippedNoise.push(t);
        return false;
      }
      return true;
    });
    console.log(`  过滤测试噪音 ${skippedNoise.length} 轮，待处理 ${plan.length} 轮\n`);
  }

  if (plan.length === 0) {
    console.log("  没有需要处理的轮次。");
    return;
  }

  if (!YES) {
    // dry-run：只展示结构与计划，不花钱
    console.log("  计划（前 10 轮）：");
    for (const t of plan.slice(0, 10)) {
      console.log(`    #${t.seq} ${new Date(t.atMs).toISOString().slice(0, 16)} 用户：${t.userText.slice(0, 30)}`);
    }
    if (plan.length > 10) console.log(`    …… 共 ${plan.length} 轮`);
    console.log("\n  确认无误后加 --yes 真跑（写库前会自动备份）。");
    return;
  }

  // 写库前必须备份
  const backup = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/data-backup.ts"], {
    stdio: "inherit",
  });
  if (backup.status !== 0) {
    console.error("\n✗ 备份失败，中止重建。");
    process.exit(1);
  }

  const extractor = new Extractor(llm);
  const memory = new MemoryStore(personaMemoryDir(PERSONA));
  memory.load();

  let added = 0;
  let merged = 0;
  let failed = 0;
  let lastSeq = state?.lastSeq ?? 0;
  let processed = 0;

  for (const turn of plan) {
    try {
      const result = await extractor.extract(turn.userText, turn.agentText);
      const sec = Math.floor(turn.atMs / 1000);
      if (result.facts.length > 0) {
        const inputs: NewFactInput[] = result.facts.map((f) => ({
          ...f,
          createdAt: sec,
          updatedAt: sec,
        }));
        const r = memory.addFacts(inputs);
        added += r.added;
        merged += r.merged;
      } else if (result.moodDelta !== 0) {
        console.log(`    #${turn.seq} 无事实（moodDelta ${result.moodDelta}，记忆重建不重放情绪）`);
      }
    } catch (error) {
      failed++;
      console.error(`    #${turn.seq} 抽取失败：${(error as Error).message.slice(0, 120)}`);
    }

    processed++;
    lastSeq = turn.seq;
    if (processed % 5 === 0 || processed === plan.length) {
      saveState({
        persona: PERSONA,
        lastSeq,
        turns: processed,
        skipped: skippedNoise.length,
        doneAt: new Date().toISOString(),
      });
      console.log(`  进度 ${processed}/${plan.length} · 新增 ${added} · 合并 ${merged} · 失败 ${failed}`);
    }
  }

  console.log(`\n重建完成：新增 ${added} 条 · 合并 ${merged} 条 · 失败 ${failed} 轮。`);

  // ★ 记忆 → 状态：重建后重新推导在意话题（cares）。
  //   重放走的是 addFacts，不经过 applyFactStatus，affect.json 里的 cares
  //   不会跟着变 —— 不重算的话，重建后的丰富记忆影响不到行为。
  //   情绪/亲密度/退缩**不动**：那是实时相处出来的关系状态，
  //   不能从事实里倒推（重建不重放情绪）。
  const topFacts = memory.topByImportance(100);
  const cares = caresFromFacts(topFacts);
  const affectPath = join(personaMemoryDir(PERSONA), "affect.json");
  const affect = loadAffect(affectPath, 0.1);
  affect.cares = cares;
  saveAffect(affectPath, affect);
  console.log(
    `在意话题重算（前 10）：${
      cares.slice(0, 10).map((c) => `${c.topic}(${c.weight.toFixed(2)})`).join(" ") || "（空）"
    }`,
  );

  console.log(`（回滚：停服务后把 backups/ 最新一份拷回原位）`);
}

main().catch((error: unknown) => {
  console.error(`\n[错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
