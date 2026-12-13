/** Isolated memory regressions. Each suite runs in a fresh process, with no inherited API credentials. */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const scripts = [
  "test-memory.ts", "test-memory-architecture.ts", "test-memory-surreal.ts", "test-memory-migration.ts",
  "test-memory-session.ts", "test-memory-local.ts", "test-conversation-memory.ts", "test-chat-rebuild.ts",
  "test-prompt.ts", "test-recall.ts", "test-impression.ts",
];
for (const script of scripts) {
  console.log(`\n=== ${script} ===`);
  const usesNodeTest = ["test-memory-architecture.ts", "test-memory-surreal.ts", "test-memory-migration.ts", "test-memory-local.ts", "test-conversation-memory.ts", "test-chat-rebuild.ts"].includes(script);
  const result = spawnSync(process.execPath, [
    "--no-warnings", "--experimental-strip-types", ...(usesNodeTest ? ["--test"] : []), `scripts/${script}`,
  ], {
    cwd: root,
    env: {
      PATH: process.env["PATH"] ?? "",
      PYGMALION_TEST: "1",
      PYGMALION_ENV_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    stdio: "inherit",
  });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`\nMemory regression suites: ${scripts.length}/${scripts.length} passed (isolated, no live services).`);
