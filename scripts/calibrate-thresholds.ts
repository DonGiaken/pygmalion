/**
 * 相似度阈值标定 —— 换 embedding 模型后，合并/改口阈值必须重测。
 *
 * ★ 为什么（docs/feature-image-memory.md §4/§8）：
 *   SIM_MERGE=0.92 / SIM_CONFLICT=0.65 是 bge-m3 空间的经验值。
 *   Qwen3-VL-Embedding 等新空间的余弦分布不同，直接沿用会误合并/漏冲突。
 *
 * 做什么：随机采样库内同空间的记忆对，输出余弦分布的分位数，
 *   并列出相似度最高的若干对 —— 人工看这些对是不是"同一件事"，
 *   merge 阈值取"重复对"的下沿、conflict 阈值取"相关但不同"的上沿。
 *
 * 用法：
 *   pnpm calibrate                       # 默认人格 virgo，采 300 对
 *   pnpm calibrate --pairs=500
 */

import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";

import { cosine } from "../modules/agent/embed.ts";
import { personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";

const pairsArg = process.argv.find((a) => a.startsWith("--pairs="));
const PAIRS = pairsArg ? Number(pairsArg.split("=")[1]) : 300;
if (!Number.isSafeInteger(PAIRS) || PAIRS < 1) throw new Error("--pairs 必须是正整数");
const persona = process.argv.find((a) => a.startsWith("--persona="))?.slice("--persona=".length)
  ?? resolveDefaultPersonaId() ?? "virgo";
if (!/^[A-Za-z0-9_-]+$/.test(persona)) throw new Error("--persona 必须是合法的人格 id");
const repository = createMemoryRepository(personaMemoryDir(persona));
const snapshot = await repository.load();
interface Row {
  id: string;
  kind: string;
  text: string;
  embedding: number[] | null;
  embeddingModel: string | null;
  archivedAt: number | null;
  supersededBy: string | null;
}
// 只读原始快照：不调用 MemoryStore.load/flushEmbeddings，不自动补算。
const rows = snapshot.records.filter((r) => r.table === "memory_trace")
  .map((r) => ({ ...r.data, id: r.id }) as unknown as Row)
  .filter((r) => r.archivedAt == null && r.supersededBy == null && r.embedding != null);

function vec(row: Row): Float32Array {
  if (!Array.isArray(row.embedding) || row.embedding.length === 0 || row.embedding.some((v) => !Number.isFinite(v))) {
    throw new Error(`记忆 ${row.id} 的向量无效；请先运行 vectorcheck。本工具不补算。`);
  }
  return Float32Array.from(row.embedding);
}

// 按空间分组：不同模型的向量不可比（那是两个语义空间）
const byModel = new Map<string, Array<{ row: Row; vec: Float32Array }>>();
for (const row of rows) {
  const vector = vec(row);
  const key = `${row.embeddingModel ?? "(null)"} / ${vector.length}D`;
  const list = byModel.get(key) ?? [];
  list.push({ row, vec: vector });
  byModel.set(key, list);
}

console.log(`\n相似度标定：${persona}\n  SurrealDB owner=${repository.storeId} revision=${snapshot.revision}\n`);
console.log("  按向量空间分组：");
for (const [model, list] of byModel) {
  console.log(`    ${model}  ${list.length} 条`);
}

// 简单确定性 PRNG（不用引入随机库）
let seed = 42;
function rand(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}

for (const [model, list] of byModel) {
  if (list.length < 5) {
    console.log(`\n  ${model}：样本太少（${list.length}），跳过`);
    continue;
  }
  const dims = list[0]!.vec.length;
  const sims: number[] = [];
  const pairs: Array<{ sim: number; a: string; b: string }> = [];
  const n = Math.min(PAIRS, list.length * 10);
  for (let i = 0; i < n; i++) {
    const ai = Math.floor(rand() * list.length);
    let bi = Math.floor(rand() * list.length);
    if (bi === ai) bi = (bi + 1) % list.length;
    const a = list[ai]!;
    const b = list[bi]!;
    const sim = Math.max(0, cosine(a.vec, b.vec));
    sims.push(sim);
    pairs.push({
      sim,
      a: a.row.text.slice(0, 60),
      b: b.row.text.slice(0, 60),
    });
  }

  sims.sort((x, y) => x - y);
  const q = (p: number) => sims[Math.min(sims.length - 1, Math.floor(sims.length * p))]!;
  console.log(`\n  ${model}（${dims} 维，采样 ${sims.length} 对）：`);
  console.log(`    p50 ${q(0.5).toFixed(3)} · p90 ${q(0.9).toFixed(3)} · p99 ${q(0.99).toFixed(3)} · max ${q(1).toFixed(3)}`);

  console.log("    相似度最高的 10 对（人工判断是不是「同一件事」）：");
  pairs.sort((x, y) => y.sim - x.sim);
  for (const p of pairs.slice(0, 10)) {
    console.log(`      ${p.sim.toFixed(3)}  「${p.a}」 vs 「${p.b}」`);
  }
}

console.log(`
  怎么用：
    merge 阈值（≥ 合并）    ≈ 最高那批"确实重复"的对的下沿
    conflict 阈值（≥ 标记） ≈ "相关但不同"的对的上沿
  改 src/memory.ts 的 SIM_MERGE / SIM_CONFLICT 后跑 pnpm test:memory 隔离回归。
`);
