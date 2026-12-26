/**
 * 记忆污染自检。
 *
 * ★ 为什么需要这个：
 *   `scripts/mock-llm.mjs` 里有一组固定的假用户信息（团子、产品经理、上海、失眠）。
 *   测试跑在真实人格目录上时，这些假信息会被当成"用户说过的话"写进 memory，
 *   然后她会**在之后的对话里把它们当成事实说出来**。
 *
 *   2026-10-14 真实发生过：她说了"你说你经常失眠，做产品经理的"，
 *   用户当场回 "No, that's not me, that's someone else."
 *
 *   光清理一次不够 —— 只要测试还会碰真实目录，就会再犯。
 *   这个检查可以在出事后第一时间发现，也可以进 CI。
 *
 * 用法：
 *   pnpm mira memorycheck              # 查默认人格 virgo
 *   pnpm mira memorycheck --persona=_smoke
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";

import { personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";

/** mock 服务会用来冒充用户的固定假信息 */
const MOCK_FIXTURES = ["团子", "产品经理", "上海", "失眠"];

/** 明显是测试写入的痕迹 */
const TEST_MARKERS = ["测试落库", "mock", "test-fixture"];

interface Finding {
  file: string;
  line: number;
  term: string;
  text: string;
}

function scan(dir: string): Finding[] {
  const findings: Finding[] = [];
  if (!existsSync(dir)) return findings;

  for (const file of readdirSync(dir)) {
    const full = join(dir, file);
    if (!/\.(jsonl|json|md)$/.test(file)) continue;

    const content = readFileSync(full, "utf8");
    content.split("\n").forEach((line, index) => {
      if (!line.trim()) return;
      for (const term of [...MOCK_FIXTURES, ...TEST_MARKERS]) {
        if (line.includes(term)) {
          findings.push({ file, line: index + 1, term, text: line.slice(0, 100) });
        }
      }
    });
  }
  return findings;
}

/** 直接读取权威仓库的一致快照，不加载 MemoryStore、不触发补算。 */
async function scanMemory(dir: string): Promise<Finding[]> {
  const repository = createMemoryRepository(dir);
  const snapshot = await repository.load();
  console.log(`  SurrealDB owner=${repository.storeId} revision=${snapshot.revision}\n`);
  const findings: Finding[] = [];
  for (const row of snapshot.records) {
    // 同时检查 trace 与独立的 evidence/episode 等图记录。
    const text = JSON.stringify(row.data);
    for (const term of [...MOCK_FIXTURES, ...TEST_MARKERS]) {
      if (text.includes(term)) {
        findings.push({ file: `SurrealDB/${row.table}/${row.id}`, line: 0, term, text: text.slice(0, 100) });
      }
    }
  }
  return findings;
}

const personaArg = process.argv.find((a) => a.startsWith("--persona="));
const persona = personaArg ? personaArg.slice("--persona=".length) : (resolveDefaultPersonaId() ?? "virgo");
if (!/^[A-Za-z0-9_-]+$/.test(persona)) throw new Error("--persona 必须是合法的人格 id");
const dir = personaMemoryDir(persona);

console.log(`\n扫描 ${persona} 的记忆目录：${dir}\n`);

// 本地目录不存在不代表远端 owner 没有记忆。
const findings = [...scan(dir), ...await scanMemory(dir).catch((error: unknown) => {
  console.error(`[记忆检查失败] ${error instanceof Error ? error.message : String(error)}\n请配置 SurrealDB；本工具不会回退到历史 SQLite。`);
  process.exit(1);
})];

if (findings.length === 0) {
  console.log("  ✓ 未发现 mock 测试数据或测试标记");
  process.exit(0);
}

console.log(`  ✗ 发现 ${findings.length} 处可疑内容：\n`);
for (const f of findings) {
  console.log(`    ${f.file}:${f.line}  「${f.term}」`);
  console.log(`      ${f.text}`);
}
console.log(`
  ★ 这些很可能是测试数据被写进了真实人格的记忆。
    她会把它们当成"用户说过的话"，在之后的对话里当事实说出来。
    处理：先做包含 SurrealDB 快照的 data:backup；人工确认为假后通过
    记忆领域 API 的 forget/delete 操作处理，并检查关联事实、证据和图关系。
    不要修改旧 memories.sqlite3：它不是当前权威库，本工具也不会迁移它。
`);

process.exitCode = 1;
