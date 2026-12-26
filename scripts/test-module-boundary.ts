/**
 * 模块边界测试：聊天模块（src/chat.ts）不得与"像"的行为逻辑耦合。
 *
 * 规则（docs/agent-architecture.md「聊天模块 × 像行为模块的边界」）：
 * - chat.ts 只允许 import chatlog / contacts / conversations / registry / paths / log；
 * - 禁止 import session / memory / prompt / expression / affect / working-memory /
 *   persona 行为 / llm（生成）/ mira 等任何"像"的行为模块；
 * - 聊天记录就是聊天记录：走 SQLite，绝不触发 SurrealDB。
 *
 * 用法：node --experimental-strip-types scripts/test-module-boundary.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const chatSource = readFileSync(join(process.cwd(), "modules", "chat", "chat.ts"), "utf8");

const FORBIDDEN = [
  "./session.ts",
  "./memory.ts",
  "./memory/",
  "./prompt.ts",
  "./expression.ts",
  "./affect.ts",
  "./working-memory.ts",
  "./persona/",
  "./llm.ts",
  "./mira.ts",
  "./behavior.ts",
  "./extract.ts",
  "./chat-state.ts",
  "./state.ts",
  "./impression.ts",
  "./life.ts",
];

const ALLOWED_ONLY = [
  "chatlog/index.ts",
  "paths.ts",
  "contacts.ts",
  "conversations.ts",
  "registry.ts",
];

let failures = 0;
for (const module of FORBIDDEN) {
  if (chatSource.includes(`from "${module}`)) {
    failures++;
    console.error(`✗ chat.ts 禁止 import「像」行为模块：${module}`);
  }
}

// 每个 import 都必须来自白名单（node 内建与类型导入除外）
for (const line of chatSource.split("\n")) {
  const match = /from\s+"([^"]+)"/.exec(line);
  if (!match) continue;
  const target = match[1]!;
  const allowedFiles = ["paths", "contacts", "conversations", "registry"];
  const moduleName = target.split("/").pop()?.replace(/\.ts$/, "") ?? "";
  const isChatlog = target.includes("/chatlog/");
  if (target.startsWith("node:") || isChatlog || allowedFiles.includes(moduleName)) continue;
  failures++;
  console.error(`✗ chat.ts 的 import 不在白名单：${target}（白名单：chatlog/contacts/conversations/registry/paths）`);
}

// 禁止引用 agent 状态钩子（这些属于宿主装配层）；先剥掉注释再扫符号
const codeWithoutComments = chatSource
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");
for (const forbiddenSymbol of ["sessionFor", "Session", "MemoryStore", "WorkingMemoryStore"]) {
  if (new RegExp(`\\b${forbiddenSymbol}\\b`).test(codeWithoutComments)) {
    failures++;
    console.error(`✗ chat.ts 引用了「像」行为符号：${forbiddenSymbol}`);
  }
}

// 白名单内的模块必须真的被用到（防呆：删错 import 会导致功能缺失，这里只做存在性检查）
for (const allowed of ALLOWED_ONLY) {
  if (!chatSource.includes(`/${allowed}`)) {
    console.error(`⚠ chat.ts 未引用 ${allowed}（可能功能缺失）`);
  }
}

if (failures > 0) {
  console.error(`\n模块边界测试失败：${failures} 处违规`);
  process.exit(1);
}
console.log("PASS: 聊天模块与像行为模块边界干净（chat.ts 零 agent 依赖）");
