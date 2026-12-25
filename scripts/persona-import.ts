/**
 * persona import —— 人格协议 bundle 导入 CLI。
 *
 * 用法：
 *   pnpm persona import <bundle-dir>            # dry-run：校验 + 计划，不写任何东西
 *   pnpm persona import <bundle-dir> --yes      # 真跑
 *
 * v1 边界：只支持 seed 的目录形态；snapshot / .tgz / 加密包会明确拒绝。
 * 见 src/persona-import.ts 与 persona-protocol 仓的协议 v0.2。
 */
import { importBundle } from "../src/persona-import.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (sub !== "import" || !args[1]) {
    console.error("用法: pnpm persona import <bundle-dir> [--yes]");
    process.exitCode = 2;
    return;
  }
  const bundleDir = args[1];
  const yes = args.includes("--yes");

  const result = await importBundle(bundleDir, { yes });

  if (result.plan.length > 0) {
    console.log(yes ? "\n执行内容：" : "\n计划（dry-run）：");
    for (const line of result.plan) console.log(`  ${line}`);
  }
  if (result.errors.length > 0) {
    console.log(`\n错误 ${result.errors.length} 条：`);
    for (const e of result.errors) console.log(`  ✗ ${e}`);
  }
  if (result.warnings.length > 0) {
    console.log(`警告 ${result.warnings.length} 条：`);
    for (const w of result.warnings) console.log(`  ⚠ ${w}`);
  }
  if (!yes && result.ok) {
    console.log("\n校验通过。加 --yes 真跑。");
  } else if (result.ok) {
    console.log(`\n导入完成：${result.personaId}（kind=${result.kind}，pronoun=${result.pronoun}，记忆 ${result.recordCount} 条）。`);
    console.log("重启服务后可在网页顶栏选择该人格。");
  }
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(`\n[错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
