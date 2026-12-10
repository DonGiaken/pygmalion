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

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { cosine } from "../src/embed.ts";
import { personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const pairsArg = process.argv.find((a) => a.startsWith("--pairs="));
const PAIRS = pairsArg ? Number(pairsArg.split("=")[1]) : 300;
const persona = resolveDefaultPersonaId() ?? "virgo";
const dbPath = join(personaMemoryDir(persona), "memories.sqlite3");

const db = new DatabaseSync(dbPath, { readOnly: true });
interface Row {
  id: string;
  kind: string;
  text: string;
  embedding: Uint8Array | null;
  embedding_model: string | null;
}

const rows = db
  .prepare(
    "SELECT id, kind, text, embedding, embedding_model FROM memories " +
      "WHERE archived_at IS NULL AND superseded_by IS NULL AND embedding IS NOT NULL",
  )
  .all() as unknown as Row[];
db.close();

function vec(row: Row): Float32Array {
  const bytes = row.embedding!;
  const out = new Float32Array(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

// 按空间分组：不同模型的向量不可比（那是两个语义空间）
const byModel = new Map<string, Array<{ row: Row; vec: Float32Array }>>();
for (const row of rows) {
  const key = row.embedding_model ?? "(null)";
  const list = byModel.get(key) ?? [];
  list.push({ row, vec: vec(row) });
  byModel.set(key, list);
}

console.log(`\n相似度标定：${persona}\n`);
console.log("  按向量空间分组：");
for (const [model, list] of byModel) {
  console.log(`    ${model}  ${list.length} 条`);
}

// 简单确定性 PRNG（不用引入随机库）
let seed = 42;
function rand(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0xffffffff;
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
  改 src/memory.ts 的 SIM_MERGE / SIM_CONFLICT 后跑 pnpm mira 回归。
`);
