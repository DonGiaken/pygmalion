/**
 * 只读检查 SurrealDB 记忆向量；不加载 MemoryStore、不自动补算或迁移。
 * 用法：pnpm vectorcheck [--persona=virgo]
 * fact / image-detail 缺向量、多个模型或损坏的向量都会退出 1。
 */
import { personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";
import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";

interface Row {
  kind: string;
  embedding: number[] | null;
  embeddingModel: string | null;
  archivedAt: number | null;
  supersededBy: string | null;
}

async function main(): Promise<void> {
  const persona = process.argv.find((a) => a.startsWith("--persona="))?.slice("--persona=".length)
    ?? resolveDefaultPersonaId() ?? "virgo";
  if (!/^[A-Za-z0-9_-]+$/.test(persona)) throw new Error("--persona 必须是合法的人格 id");
  const repository = createMemoryRepository(personaMemoryDir(persona));
  const snapshot = await repository.load();
  const rows = snapshot.records.filter((r) => r.table === "memory_trace")
    .map((r) => r.data as unknown as Row);
  const live = rows.filter((r) => r.archivedAt == null && r.supersededBy == null);
  console.log(`\n向量健康检查：${persona}\n  SurrealDB owner=${repository.storeId} revision=${snapshot.revision}\n`);
  if (live.length === 0) {
    console.log("  ✓ SurrealDB 中没有在役记忆；历史 SQLite 不会被自动读取或迁移。");
    return;
  }

  const byModel = new Map<string, { model: string; kind: string; count: number; nulls: number }>();
  for (const row of live) {
    const model = row.embeddingModel ?? "(null)";
    const key = JSON.stringify([model, row.kind]);
    const group = byModel.get(key) ?? { model, kind: row.kind, count: 0, nulls: 0 };
    group.count++;
    if (row.embedding == null) group.nulls++;
    byModel.set(key, group);
  }
  console.log("  未归档行按模型分布：");
  for (const row of byModel.values()) {
    console.log(`    ${row.model.padEnd(32)} ${row.kind.padEnd(12)} ${String(row.count).padStart(5)} 行  NULL×${row.nulls}`);
  }

  let failed = false;
  const textNulls = live.filter((r) => ["fact", "image-detail"].includes(r.kind) && r.embedding == null).length;
  if (textNulls > 0) {
    console.log(`\n  ✗ ${textNulls} 条文字记忆缺向量；请先核对模型配置，再显式执行经批准的补算流程。本检查不补算。`);
    failed = true;
  } else {
    console.log("\n  ✓ 文字记忆（fact / image-detail）无 NULL 向量");
  }
  const invalid = live.filter((r) => r.embedding != null && (
    !Array.isArray(r.embedding) || r.embedding.length === 0 || r.embedding.some((v) => !Number.isFinite(v))
  )).length;
  if (invalid > 0) {
    console.log(`  ✗ ${invalid} 条记忆的向量为空或含无效分量`);
    failed = true;
  }
  const dimensions = new Map<string, Set<number>>();
  for (const row of live) {
    if (!Array.isArray(row.embedding) || row.embedding.length === 0) continue;
    const model = row.embeddingModel ?? "(null)";
    const dims = dimensions.get(model) ?? new Set<number>();
    dims.add(row.embedding.length);
    dimensions.set(model, dims);
  }
  for (const [model, dims] of dimensions) {
    if (dims.size > 1) {
      console.log(`  ✗ 模型 ${model} 内混有不同维度：${[...dims].join(", ")}`);
      failed = true;
    }
  }
  const models = new Set([...byModel.values()].map((r) => r.model));
  if (models.size > 1 || models.has("(null)")) {
    console.log(`  ✗ 向量模型不统一或未标记：${[...models].join(", ")}`);
    failed = true;
  } else {
    console.log(`  ✓ 单一向量空间：${[...models][0]}`);
  }
  const imageNulls = live.filter((r) => r.kind === "image" && r.embedding == null).length;
  if (imageNulls > 0) console.log(`  ! ${imageNulls} 条图像记忆没有图向量（不可从已丢弃的原图补算，不参与语义检索）`);
  console.log(failed ? "\n  结论：有问题，退出码 1" : "\n  结论：健康");
  process.exitCode = failed ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(`[向量检查失败] ${error instanceof Error ? error.message : String(error)}\n请配置 SurrealDB 连接；本工具不会回退到历史 SQLite。`);
  process.exitCode = 1;
});
