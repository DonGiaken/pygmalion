/**
 * persona import —— 人格协议 bundle 导入 CLI。
 *
 * 用法：
 *   pnpm persona import <bundle-dir>            # dry-run：校验 + 计划，不写任何东西
 *   pnpm persona import <bundle-dir> --yes      # 真跑
 *   pnpm persona import <file.persona.tgz> --password=… --yes   # 加密包（协议 §7.1）
 *
 * 边界：只支持 seed；snapshot 明确拒绝。口令也可用 PERSONA_PASSPHRASE 环境变量。
 * 见 src/persona-import.ts 与 persona-protocol 仓的协议 v0.2。
 */
import { importBundle } from "../modules/agent/persona-import.ts";
import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";
import { personaDir, personaMemoryDir } from "../modules/shared/paths.ts";
import { getPersonaRecord, removePersona, repairAvatarPersonaDuplicates } from "../modules/shared/registry.ts";
import { existsSync, rmSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

/** wipe —— 换人重导的显式前置：清注册表 + 删目录 + 清远端记忆（owner 全部记录）。 */
async function wipePersona(id: string): Promise<void> {
  const record = getPersonaRecord(id);
  if (record) {
    removePersona(id);
    console.log(`  已从注册表移除 ${id}`);
  } else {
    console.log(`  ${id} 不在注册表（跳过）`);
  }
  if (existsSync(personaDir(id))) {
    rmSync(personaDir(id), { recursive: true, force: true });
    console.log(`  已删除 ${personaDir(id)}`);
  }
  for (const dir of [personaMemoryDir(id), personaMemoryDir(id) + "/working"]) {
    try {
      const repository = createMemoryRepository(dir);
      console.log(`清空记忆 ${dir}…（逐表 DELETE，慢机器需要一两分钟，别以为卡死）`);
      if (repository.wipeAll) await repository.wipeAll((step) => console.log(step));
    } catch (error) {
      logWarn("persona/wipe", error);
      console.error(`  ✗ 清空 ${dir} 失败：${(error as Error).message}`);
    }
  }
  console.log(`已清空 ${id} 的记忆（远端记录 + revision 归零）。`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (sub === "repair-avatar") {
    const removed = repairAvatarPersonaDuplicates();
    console.log(removed > 0 ? `已删除 ${removed} 行跨像重复人格挂载，唯一索引已重建。` : "没有重复，无需修复。");
    return;
  }
  if (sub === "wipe") {
    const id = args[1];
    const yes = args.includes("--yes");
    if (!id || !yes) {
      console.error("用法: pnpm persona wipe <personaId> --yes（换人重导的显式前置，会清空该人格的注册表/目录/记忆）");
      process.exitCode = 2;
      return;
    }
    await wipePersona(id);
    return;
  }
  if (sub !== "import" || !args[1]) {
    console.error("用法: pnpm persona import <bundle-dir|file.persona.tgz> [--yes] [--password=…]");
    process.exitCode = 2;
    return;
  }
  const bundleArg = args[1];
  const yes = args.includes("--yes");
  const passwordArg = args.find((a) => a.startsWith("--password="))?.slice("--password=".length);

  console.log("① 解包 + 校验（大包需要一点时间，别急着以为卡死）…");
  const result = await importBundle(bundleArg, { yes, password: passwordArg });
  console.log("② 校验/写入阶段完成。");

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

main().then(() => {
  // CLI 显式退出：服务器上 SurrealDB SDK 的长连接可能把事件循环挂住，导致命令不返回。
  process.exit(process.exitCode ?? 0);
}).catch((error: unknown) => {
  console.error(`\n[错误] ${(error as Error).message}`);
  process.exit(1);
});
