/**
 * 记忆向量健康检查 —— 换 embedding 模型（迁移）后跑。
 *
 * 检查项（发现即退出码 1）：
 *   1. 文字可重算的行（fact / image-detail）存在 NULL 向量 → 补算没跑完或全失败
 *   2. 未归档行存在多个 embedding_model → 迁移未完成（过渡期可接受，但必须可见）
 *
 * 只提示、不算失败：
 *   3. image 主行缺图向量 → 编码时失败过（原图已弃、不可补），永久走概念文字兜底
 *
 * 用法：
 *   pnpm vectorcheck               # 查默认人格 virgo
 *   pnpm vectorcheck --persona=_smoke
 * 完成判据（docs/feature-image-memory.md §6.4）：
 *   未归档行 embedding_model 全部等于目标模型，且无 NULL 向量。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const personaArg = process.argv.find((a) => a.startsWith("--persona="));
const persona = personaArg
  ? personaArg.split("=")[1]
  : (resolveDefaultPersonaId() ?? "virgo");
const dir = personaMemoryDir(persona as string);
const dbPath = join(dir, "memories.sqlite3");

console.log(`\n向量健康检查：${persona}\n  ${dbPath}\n`);

if (!existsSync(dbPath)) {
  console.log("  没有 memories.sqlite3（还不算用过）。");
  process.exit(0);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
let failed = false;

try {
  const byModel = db
    .prepare(
      "SELECT COALESCE(embedding_model,'(null)') model, kind, COUNT(*) c, " +
        "SUM(embedding IS NULL) nulls FROM memories " +
        "WHERE archived_at IS NULL AND superseded_by IS NULL GROUP BY embedding_model, kind",
    )
    .all() as Array<{ model: string; kind: string; c: number; nulls: number }>;

  if (byModel.length === 0) {
    console.log("  ✓ 库里还没有记忆");
    process.exit(0);
  }

  const models = new Set(byModel.map((r) => r.model));
  console.log("  未归档行按模型分布：");
  for (const row of byModel) {
    const flag = row.nulls > 0 ? "  ← 含 NULL 向量" : "";
    console.log(
      `    ${row.model.padEnd(32)} ${row.kind.padEnd(12)} ${String(row.c).padStart(5)} 行` +
        `  NULL×${row.nulls}${flag}`,
    );
  }

  // 1. 文字可重算的行不该有 NULL 向量
  const textNulls = db
    .prepare(
      "SELECT COUNT(*) c FROM memories WHERE kind IN ('fact','image-detail') " +
        "AND embedding IS NULL AND archived_at IS NULL AND superseded_by IS NULL",
    )
    .get() as { c: number };
  if (textNulls.c > 0) {
    console.log(`\n  ✗ ${textNulls.c} 条文字记忆缺向量（补算未完成？pnpm web 跑一会儿再查）`);
    failed = true;
  } else {
    console.log("\n  ✓ 文字记忆（fact / image-detail）无 NULL 向量");
  }

  // 2. 多模型并存 = 迁移未完成
  if (models.size > 1) {
    console.log(`  ✗ 存在 ${models.size} 个向量空间（迁移未完成，过渡期 Jaccard 兜底）`);
    failed = true;
  } else {
    console.log(`  ✓ 单一向量空间：${[...models][0]}`);
  }

  // 3. image 主行缺图向量：提示但不失败（原图已弃，不可补）
  const imgNulls = db
    .prepare(
      "SELECT COUNT(*) c FROM memories WHERE kind='image' AND embedding IS NULL " +
        "AND archived_at IS NULL",
    )
    .get() as { c: number };
  if (imgNulls.c > 0) {
    console.log(`  ! ${imgNulls.c} 条图像记忆没有图向量（编码时失败，永久走概念文字兜底）`);
  }
} finally {
  db.close();
}

console.log(failed ? "\n  结论：有问题，退出码 1" : "\n  结论：健康");
process.exitCode = failed ? 1 : 0;
