/** Opt-in deployment test: an isolated copy of the real Compose topology, synthetic data only. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Extractor } from "../src/extract.ts";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, allowFailure = false): string {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 240_000, maxBuffer: 4 * 1024 * 1024 });
  // Compose config and container inspection can contain synthetic secrets; never dump them on failure.
  if (result.error || result.status !== 0) {
    if (allowFailure) return "";
    const detail = (result.stderr ?? "").replace(/[0-9a-f]{64}/giu, "[redacted]").replace(/Basic\s+[A-Za-z0-9+/=]+/gu, "Basic [redacted]").slice(-3000);
    throw new Error(`Fixture ${command} ${args.join(" ")} failed (exit ${result.status ?? "unknown"}). ${detail}`);
  }
  return (result.stdout + (command === "docker" && args[0] === "logs" ? result.stderr : "")).trim();
}
async function worker(): Promise<void> {
  assert.equal(process.env["PYGMALION_MEMORY_SURREAL_URL"], "http://surrealdb:8000");
  assert.equal(process.env["PYGMALION_MEMORY_SURREAL_TOKEN"], "");
  assert.equal(process.env["SURREAL_PASS"], undefined, "application must not receive root credentials");
  assert.ok(!existsSync("/app/.local-memory/root.env"), "project bind must not reveal root credentials");
  assert.deepEqual(readdirSync("/app/data/surrealdb"), [], "application must not see raw database files");
  writeFileSync("/app/data/surrealdb/application-only", "tmpfs, not the host database");
  const { createSurrealMemoryRepositoryFromEnv } = await import("../src/memory/surreal.ts");
  const { readLegacyMemory, migrateMemory } = await import("../src/memory/migrate.ts");
  const { DatabaseSync } = await import("node:sqlite");
  const source = "/app/data/synthetic.sqlite3", owner = "personas/synthetic/memory";
  const repository = createSurrealMemoryRepositoryFromEnv(owner);
  if (!existsSync(source)) {
    const db = new DatabaseSync(source);
    db.exec(`CREATE TABLE memories (id TEXT PRIMARY KEY, kind TEXT, text TEXT, embedding BLOB, embedding_model TEXT, strength REAL, importance REAL, confidence REAL, valence REAL, intensity REAL, keywords TEXT, source TEXT, revision INTEGER, superseded_by TEXT, archived_at REAL, created_at REAL, updated_at REAL, last_accessed_at REAL, access_count INTEGER);
      INSERT INTO memories VALUES ('fixture-local','fact','合成本机 Docker 迁移',NULL,NULL,0.4,0.5,0.6,NULL,NULL,'["合成"]','user',1,NULL,NULL,1000,2000,NULL,0);`);
    db.close();
  }
  const snapshot = readLegacyMemory(source, owner);
  const previous = await repository.load();
  const expected = previous.revision === 0 ? "applied" : "verified-rerun";
  assert.equal((await migrateMemory(snapshot, repository, { apply: true, sourceStopped: true })).mode, expected);
  assert.deepEqual((await repository.load()).records, snapshot.records);
  assert.equal((await migrateMemory(snapshot, repository, { apply: true, sourceStopped: true })).mode, "verified-rerun");
  // Prove the scoped account is not root: another database cannot be queried with this auth scope.
  const denied = createSurrealMemoryRepositoryFromEnv(owner, { ...process.env, PYGMALION_MEMORY_SURREAL_DB: "not_authorized" });
  await assert.rejects(() => denied.load());
  console.log(`✓ Local DB-scoped Basic auth, private network, masked root credentials, migration ${expected}`);

  // The new default path does NOT import legacy memory: replay durable messages through the shared API.
  const { MemoryStore } = await import("../src/memory.ts");
  const { rememberChatMessage } = await import("../src/conversation-memory.ts");
  const chatOwner = "personas/chat-fixture/memory", chatDir = `/app/data/${chatOwner}`;
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(join(chatDir, "memories.sqlite3"), "intentionally invalid legacy memory: must never read");
  const chatRepo = createSurrealMemoryRepositoryFromEnv(chatOwner);
  const before = await chatRepo.load();
  const store = new MemoryStore(chatDir, undefined, undefined, chatRepo);
  await store.load();
  let ratings = 0;
  const scorer = { async rateInitialStrength() { ratings++; return { initialStrength: 0.76, moodDelta: 0 }; } } as unknown as Extractor;
  const messages = [
    { id: "chat-user-1", role: "user" as const, senderId: "human", text: "嗯，明天还聊吗？" },
    { id: "chat-bot-1", role: "assistant" as const, senderId: "bot", text: "这是一条独立主动发出的消息。" },
  ].map((message, index) => ({ ...message, conversationId: "main", observerId: "chat-fixture", createdAt: 1_700_000_000_000 + index }));
  for (const message of messages) await rememberChatMessage(store, scorer, message);
  await store.flushEmbeddings();
  const saved = await chatRepo.load();
  const traces = saved.records.filter((record) => record.table === "memory_trace");
  assert.equal(traces.length, 2);
  assert.equal(ratings, before.records.length === 0 ? 2 : 0);
  assert.ok(traces.every((record) => record.data.strength === 0.76));
  for (const message of messages) assert.equal((await rememberChatMessage(store, scorer, message)).created, false);
  await store.flushEmbeddings();
  assert.deepEqual((await chatRepo.load()).records, saved.records);
  if (before.records.length) assert.deepEqual(saved.records, before.records, "recreated containers preserve message strength, vectors and clocks");
  assert.deepEqual(traces.map((record) => record.data.createdAt).sort(), messages.map((message) => message.createdAt / 1000));
  console.log("✓ Raw user/proactive messages, initial strength, vectors and replay persist without legacy import");
}
async function main(): Promise<void> {
  if (process.argv[2] === "--worker") { await worker(); return; }
  if (process.argv.length !== 3 || process.argv[2] !== "--run") throw new Error("Opt in with pnpm test:memory:local-integration; local Docker required.");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const host = run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], sourceRoot, env);
  assert.ok(host.startsWith("unix://"), "Only a local Unix Docker endpoint is supported");
  assert.ok(!process.env.DOCKER_HOST || process.env.DOCKER_HOST === host, "Unset DOCKER_HOST first");
  const parent = realpathSync(tmpdir()), root = mkdtempSync(join(parent, "pyg-local-compose-"));
  const project = `pyg-local-fixture-${randomUUID()}`, network = `${project}-shared`;
  const databaseDir = join(root, "data/surrealdb");
  const checkFixturePath = () => {
    assert.equal(realpathSync(root), root); assert.equal(dirname(root), parent); assert.ok(basename(root).startsWith("pyg-local-compose-"));
    assert.equal(realpathSync(databaseDir), databaseDir);
  };
  // Root is needed only to inspect/clean this fresh 65532-owned test directory on Linux.
  const hostDirectory = (script: string, readonly = true) => {
    checkFixturePath();
    return run("docker", ["run", "--rm", "--network", "none", "--user", "0:0", "--label", `pyg.fixture=${project}`,
      "--mount", `type=bind,source=${databaseDir},target=/data${readonly ? ",readonly" : ""}`,
      "node:24-alpine", "node", "-e", script], root, env);
  };
  const checkHostFiles = () => hostDirectory(`const fs=require('node:fs'), assert=require('node:assert/strict');
    assert.ok(fs.readdirSync('/data/memory').length > 0);
    assert.ok(!fs.existsSync('/data/application-only'));
    console.log('✓ Database files exist in the host bind directory, isolated from application writes');`);
  let configured = false, networkCreated = false;
  const compose = (...args: string[]) => run("docker", ["compose", "--project-name", project, "-f", "fixture-compose.json", ...args], root, env);
  try {
    for (const relative of ["docker-compose.yml", "deploy/init-memory.sh", "deploy/bootstrap-memory.ts", "scripts/test-memory-local-integration.ts", "src/paths.ts", "src/memory/surreal.ts", "src/memory/repository.ts", "src/memory/migrate.ts", "src/memory/model.ts"]) {
      const target = join(root, relative); mkdirSync(dirname(target), { recursive: true }); copyFileSync(join(sourceRoot, relative), target);
    }
    // Copy code only, never the real data directory, credentials, or deployment environment.
    cpSync(join(sourceRoot, "src"), join(root, "src"), { recursive: true });
    cpSync(join(sourceRoot, "prompts"), join(root, "prompts"), { recursive: true });
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, ".env"), `NGINX_NETWORK=${network}\nPYGMALION_ENV_FILE=/dev/null\n`, { mode: 0o600 });
    writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
    run("sh", ["deploy/init-memory.sh"], root, env);
    run("sh", ["deploy/init-memory.sh"], root, env); // Existing credentials are reused, not rotated.
    // Compose 2.12 emits nullable defaults (e.g. entrypoint) that its own input schema rejects.
    const config = JSON.parse(run("docker", ["compose", "--project-name", project, "config", "--format", "json"], root, env),
      (key: string, value: unknown) => value === null && ["entrypoint", "command"].includes(key) ? undefined : value);
    assert.equal(config.services.surrealdb.image, "surrealdb/surrealdb:v4.0.2");
    assert.ok(!config.services.surrealdb.ports?.length, "database must not publish host ports");
    assert.deepEqual(Object.keys(config.services.surrealdb.networks), ["memory"]);
    assert.equal(config.networks.memory.internal, true);
    assert.equal(config.volumes?.["surreal-memory"], undefined, "memory must not use a Docker-managed named volume");
    for (const service of ["surrealdb", "memory-volume-init"]) {
      const mount = config.services[service].volumes.find((v: { target: string }) => v.target === "/data");
      assert.equal(mount.type, "bind"); assert.equal(mount.source, databaseDir);
      assert.equal(mount.bind?.create_host_path ?? false, false, "missing host paths must fail, not create an empty database");
    }
    assert.equal(config.services.pygmalion.environment.SURREAL_PASS, undefined);
    // Keep the exact deployment env/network/mounts, but avoid building/running the LLM application.
    delete config.services.pygmalion.build;
    delete config.services.pygmalion.container_name;
    delete config.services.pygmalion.ports;
    config.services.pygmalion.image = "node:24-alpine";
    writeFileSync(join(root, "fixture-compose.json"), JSON.stringify(config), { mode: 0o600 });
    compose("config", "--quiet");
    configured = true;
    run("docker", ["network", "create", "--label", `pyg.fixture=${project}`, network], root, env);
    networkCreated = true;
    console.log(`Starting isolated Compose fixture ${project}`);
    compose("up", "-d", "memory-init");
    const init = compose("ps", "--all", "--quiet", "memory-init");
    const initExit = run("docker", ["wait", init], root, env);
    if (initExit !== "0") {
      // Only this isolated bootstrap's sanitized log, never environment inspection or real data.
      const log = run("docker", ["logs", init], root, env);
      throw new Error(`Fixture bootstrap failed (exit ${initExit}): ${log}`);
    }
    const args = ["run", "--rm", "--no-deps", "pygmalion", "node", "--no-warnings", "--experimental-strip-types", "scripts/test-memory-local-integration.ts", "--worker"];
    const database = compose("ps", "--quiet", "surrealdb");
    const mounts = JSON.parse(run("docker", ["inspect", "--format", "{{json .Mounts}}", database], root, env)) as Array<{ Type: string; Source: string; Destination: string }>;
    const mount = mounts.find((m) => m.Destination === "/data");
    assert.ok(mount); assert.equal(mount.Type, "bind"); assert.equal(mount.Source, databaseDir);
    console.log(compose(...args));
    console.log(checkHostFiles());
    // Destroy all fixture containers/volumes, not just restart. The HOST directory must survive.
    assert.equal(run("docker", ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', database], root, env), project);
    compose("down", "--volumes");
    console.log(checkHostFiles());
    compose("up", "-d", "memory-init");
    assert.equal(run("docker", ["wait", compose("ps", "--all", "--quiet", "memory-init")], root, env), "0");
    console.log(compose(...args));
    console.log(checkHostFiles());
    console.log("PASS: host bind mount survives full Compose teardown; scoped auth, migration and raw-file isolation verified");
  } finally {
    if (configured) {
      // Remove ONLY resources carrying this fresh fixture project label. Never use a real project name.
      assert.ok(project.startsWith("pyg-local-fixture-"));
      const ids = compose("ps", "--all", "--quiet").split(/\s+/u).filter(Boolean);
      for (const id of ids) assert.equal(run("docker", ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', id], root, env), project);
      const volumes = run("docker", ["volume", "ls", "--quiet", "--filter", `label=com.docker.compose.project=${project}`], root, env).split(/\s+/u).filter(Boolean);
      for (const volume of volumes) assert.equal(run("docker", ["volume", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}', volume], root, env), project);
      compose("down", "--volumes", "--remove-orphans");
      // Native Linux keeps uid 65532 on the host. Remove only this checked fixture's
      // database files, then restore directory ownership so the host can clean up.
      hostDirectory(`const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
        assert.equal(fs.realpathSync('/data'), '/data');
        for (const name of fs.readdirSync('/data')) {
          const target=path.resolve('/data', name);
          assert.equal(path.dirname(target), '/data'); assert.equal(fs.realpathSync(target), target);
          fs.rmSync(target, {recursive:true});
        }
        fs.chownSync('/data', ${process.getuid!()}, ${process.getgid!()}); fs.chmodSync('/data', 0o700);`, false);
    }
    if (networkCreated) {
      assert.equal(run("docker", ["network", "inspect", "--format", '{{index .Labels "pyg.fixture"}}', network], root, env), project);
      run("docker", ["network", "rm", network], root, env);
    }
    assert.equal(realpathSync(root), root); assert.equal(dirname(root), parent); assert.ok(basename(root).startsWith("pyg-local-compose-"));
    rmSync(root, { recursive: true, force: true });
  }
}
main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Local Compose fixture failed"); process.exitCode = 1; });
