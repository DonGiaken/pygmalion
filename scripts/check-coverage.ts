/**
 * 覆盖缺口检查：哪些源文件从来没在任何测试里出现过。
 *
 * ★ 为什么需要：
 *   第 24 轮加的 web 端 Mira，到第 30 轮才补测试 —— 隔了六轮，
 *   补的时候才发现它带着一个 mock 分支缺失的问题。
 *   新功能上线时没有测试，是这三十轮里反复出现的模式。
 *
 *   这里不做覆盖率统计（那是假精确），只回答一个问题：
 *   **这个文件的名字，在三个测试文件里出现过吗？**
 *   没出现过 → 它从未被任何自动化测试碰过。
 *
 * 用法：node --experimental-strip-types scripts/check-coverage.ts [--changed]
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = new URL("..", import.meta.url).pathname;

const TEST_FILES = [
  "scripts/smoke-test.sh",
  "scripts/test-mira.ts",
  "scripts/test-longrun.ts",
  "scripts/test-memory.ts",
  "scripts/test-persona.ts",
  "scripts/test-prompt.ts",
  "scripts/test-impression.ts",
  "scripts/test-social.ts",
  "scripts/test-chatlog.ts",
  "scripts/test-recall.ts",
];

function listSources(): string[] {
  const out: string[] = [];
  for (const dir of ["src"]) {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) continue;
    for (const f of readdirSync(abs)) {
      if (f.endsWith(".ts")) out.push(`${dir}/${f}`);
    }
  }
  return out.sort();
}

function testCorpus(): string {
  return TEST_FILES.map((f) => {
    try {
      return readFileSync(join(ROOT, f), "utf8");
    } catch (error) {
          logWarn("check-coverage", error);
      return "";
    }
  }).join("\n");
}

/** 最近一次提交改动的文件（用于 --changed） */
function changedFiles(): Set<string> {
  const r = spawnSync("git", ["diff", "--name-only", "HEAD~1", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return new Set((r.stdout ?? "").split("\n").filter(Boolean));
}

function main(): void {
  const changedOnly = process.argv.includes("--changed");
  const corpus = testCorpus();
  const changed = changedOnly ? changedFiles() : null;

  const sources = listSources().filter((f) => !changed || changed.has(f));
  if (sources.length === 0) {
    console.log("没有需要检查的文件。");
    return;
  }

  const untested: string[] = [];
  for (const src of sources) {
    const base = src.replace(/^src\//, "").replace(/\.ts$/, "");
    // 测试里引用它的方式：import 路径、"src/xxx"、模块名
    const referenced =
      corpus.includes(`/${base}.ts`) ||
      corpus.includes(`${base}.ts`) ||
      corpus.includes(`src/${base}`);
    if (!referenced) untested.push(src);
  }

  console.log(`源文件 ${sources.length} 个，被测试引用 ${sources.length - untested.length} 个\n`);

  if (untested.length === 0) {
    console.log("✓ 全部有引用");
    return;
  }

  console.log("从未出现在任何测试里：");
  for (const f of untested) {
    const lines = readFileSync(join(ROOT, f), "utf8").split("\n").length;
    console.log(`  ${f.padEnd(28)} ${String(lines).padStart(4)} 行`);
  }
  console.log(
    `\n注意：这张表只回答「测试文件里有没有出现过它的名字」。` +
      `\n     没有出现 ≠ 完全没测 —— 有些模块（如 memory.ts）是被冒烟测试` +
      `\n     间接验证的。它真正说明的是：**这些文件缺少单元级的直接断言**。`,
  );
}

main();
