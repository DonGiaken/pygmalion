/** Opt-in deployment test: an isolated copy of the real Compose topology, synthetic data only. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  let configured = false, networkCreated = false;
  const compose = (...args: string[]) => run("docker", ["compose", "--project-name", project, "-f", "fixture-compose.json", ...args], root, env);
  try {
    for (const relative of ["docker-compose.yml", "deploy/init-memory.sh", "deploy/bootstrap-memory.ts", "scripts/test-memory-local-integration.ts", "src/paths.ts", "src/memory/surreal.ts", "src/memory/repository.ts", "src/memory/migrate.ts", "src/memory/model.ts"]) {
      const target = join(root, relative); mkdirSync(dirname(target), { recursive: true }); copyFileSync(join(sourceRoot, relative), target);
    }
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
    console.log(compose(...args));
    // Recreate (not merely restart) the database container; the named volume must survive.
    compose("up", "-d", "--no-deps", "--force-recreate", "surrealdb");
    compose("run", "--rm", "--no-deps", "memory-init");
    console.log(compose(...args));
    console.log("PASS: real local Compose topology, scoped authentication, migration and volume persistence");
  } finally {
    if (configured) {
      // Remove ONLY resources carrying this fresh fixture project label. Never use a real project name.
      assert.ok(project.startsWith("pyg-local-fixture-"));
      const ids = compose("ps", "--all", "--quiet").split(/\s+/u).filter(Boolean);
      for (const id of ids) assert.equal(run("docker", ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', id], root, env), project);
      const volumes = run("docker", ["volume", "ls", "--quiet", "--filter", `label=com.docker.compose.project=${project}`], root, env).split(/\s+/u).filter(Boolean);
      for (const volume of volumes) assert.equal(run("docker", ["volume", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}', volume], root, env), project);
      compose("down", "--volumes", "--remove-orphans");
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
