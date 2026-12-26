/**
 * 生成一个她。
 *
 * 用法：
 *   node --experimental-strip-types src/new-persona.ts [id] [--seed=N] [--force]
 *
 * ★ 设计决定（见 docs/spec-subject.md 与用户明确要求）：
 *   人格**不换**。重新生成等于换人，所以默认拒绝覆盖已有的她。
 *   重测问卷只改变"推荐"，不改变她。
 */

import { logWarn } from "../modules/shared/log.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { generatePersona } from "../modules/agent/persona/index.ts";
import { PROJECT_ROOT, personaDir } from "../modules/shared/paths.ts";
import { syncPersonaFromDisk } from "../modules/shared/registry.ts";
import type { PersonaConfig } from "../modules/agent/types.ts";

function main(): void {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const seedArg = args.find((a) => a.startsWith("--seed="));
  const seed = seedArg ? Number(seedArg.slice("--seed=".length)) : undefined;
  const id = args.find((a) => !a.startsWith("--")) ?? "virgo";

  const dir = personaDir(id);
  const configPath = join(dir, "config.json");
  const personaPath = join(dir, "persona.md");

  if (existsSync(configPath) && !force) {
    console.error(
      [
        `"${id}" 已经存在了。`,
        "",
        "★ 人格不换 —— 重新生成等于换掉她，而记忆留不住同一个人。",
        "  如果你只是想调整生成器，先备份，或用 --force 明确覆盖。",
        "",
        `  文件：${configPath}`,
        `  记忆：${join(dir, "memory")}`,
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  const { config, markdown } = generatePersona({ id, seed });

  // ★ 保留原来的出生时间。
  //   重新生成只是为了修正**描述**，不是重新造一个她 —— 她的生日不该被重置。
  if (existsSync(configPath)) {
    try {
      const previous = JSON.parse(readFileSync(configPath, "utf8")) as PersonaConfig;
      if (previous.createdAt) {
        config.createdAt = previous.createdAt;
        console.log(`（保留原出生时间 ${previous.createdAt}）`);
      }
    } catch (error) {
      logWarn("new-persona/previous-config", error);
      /* 旧文件坏了就忽略 */
    }
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  writeFileSync(personaPath, markdown, "utf8");

  // ★ 人格是数据：写盘后同步进注册表（数据库），运行时以库为准。
  syncPersonaFromDisk(id);

  console.log(`已生成 ${id}`);
  console.log(`  类型标签：${config.typeLabel}`);
  console.log(
    `  分数：外向 ${config.traits.extraversion} · 开放 ${config.traits.openness} · ` +
      `宜人 ${config.traits.agreeableness} · 尽责 ${config.traits.conscientiousness}`,
  );
  console.log(`  作息：${config.chronotype === "night" ? "夜型" : "晨型"}`);
  console.log(`  情绪基线：${config.moodBaseline}`);
  console.log(`  ${configPath}`);
  console.log(`  ${personaPath}`);
  console.log(`\n项目根：${PROJECT_ROOT}`);
}

main();
