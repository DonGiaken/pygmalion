/** Offline tests: copied initializer in isolated temp roots; injected bootstrap transport only. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapMemory, MemoryBootstrapError } from "../deploy/bootstrap-memory.ts";

const initializer = fileURLToPath(new URL("../deploy/init-memory.sh", import.meta.url));
interface Fixture { root: string; dir: string; rootFile: string; appFile: string; run: () => ReturnType<typeof spawnSync>; }
function fixture(run: (fixture: Fixture) => void): void {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "pyg-local-memory-test-"));
  try {
    const deploy = join(root, "deploy");
    mkdirSync(deploy, { mode: 0o700 });
    const script = join(deploy, "init-memory.sh");
    copyFileSync(initializer, script);
    const dir = join(root, ".local-memory");
    run({ root, dir, rootFile: join(dir, "root.env"), appFile: join(dir, "app.env"), run: () => spawnSync("/bin/sh", [script], {
      cwd: root, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin" }, encoding: "utf8", timeout: 10_000,
    }) });
  } finally {
    const target = resolve(root);
    assert.equal(realpathSync(target), target);
    assert.equal(dirname(target), parent);
    assert.ok(basename(target).startsWith("pyg-local-memory-test-"));
    rmSync(target, { recursive: true });
  }
}
function output(result: ReturnType<typeof spawnSync>): string { return String(result.stdout ?? "") + String(result.stderr ?? ""); }
function readCredentials(file: string): string { return readFileSync(file, "utf8"); }
function privateDirectory(f: Fixture): void { mkdirSync(f.dir, { mode: 0o700 }); }
function assertRefused(f: Fixture): void {
  const result = f.run();
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(output(result), /refused/i);
}

test("initializer creates independent credentials once, preserves env and exact files on rerun", () => fixture((f) => {
  const env = join(f.root, ".env");
  writeFileSync(env, "SYNTHETIC_SENTINEL=unchanged\n", { mode: 0o600 });
  const first = f.run();
  assert.equal(first.error, undefined); assert.equal(first.status, 0, output(first));
  assert.equal(statSync(f.dir).mode & 0o777, 0o750);
  for (const file of [f.rootFile, f.appFile]) assert.equal(statSync(file).mode & 0o777, 0o640);
  const root = readCredentials(f.rootFile), app = readCredentials(f.appFile);
  assert.match(root, /^SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=[0-9a-f]{64}\n$/u);
  assert.match(app, /^PYGMALION_MEMORY_SURREAL_USER=pygmalion_memory\nPYGMALION_MEMORY_SURREAL_PASSWORD=[0-9a-f]{64}\n$/u);
  const rootSecret = root.trim().split("=").at(-1)!, appSecret = app.trim().split("=").at(-1)!;
  assert.notEqual(rootSecret, appSecret);
  const mtimes = [f.rootFile, f.appFile].map((file) => statSync(file, { bigint: true }).mtimeNs);
  const again = f.run(); assert.equal(again.status, 0, output(again));
  assert.equal(readCredentials(f.rootFile), root); assert.equal(readCredentials(f.appFile), app);
  assert.deepEqual([f.rootFile, f.appFile].map((file) => statSync(file, { bigint: true }).mtimeNs), mtimes);
  assert.equal(readFileSync(env, "utf8"), "SYNTHETIC_SENTINEL=unchanged\n");
  for (const secret of [rootSecret, appSecret]) assert.ok(!output(first).includes(secret) && !output(again).includes(secret));
  assert.equal(statSync(join(f.root, "data/surrealdb")).mode & 0o777, 0o750);
}));

test("initializer preserves host database contents and existing data directory permissions", () => fixture((f) => {
  const data = join(f.root, "data"), database = join(data, "surrealdb");
  mkdirSync(data, { mode: 0o750 }); mkdirSync(database, { mode: 0o750 });
  const marker = join(database, "synthetic-sentinel");
  writeFileSync(marker, "unchanged", { mode: 0o600 });
  const before = statSync(marker, { bigint: true }).mtimeNs;
  for (let i = 0; i < 2; i++) assert.equal(f.run().status, 0);
  assert.equal(statSync(data).mode & 0o777, 0o750);
  assert.equal(statSync(database).mode & 0o777, 0o750);
  assert.equal(readFileSync(marker, "utf8"), "unchanged");
  assert.equal(statSync(marker, { bigint: true }).mtimeNs, before);
}));

test("initializer refuses redirected or non-directory host database paths", () => {
  for (const relative of ["data", "data/surrealdb"]) for (const kind of ["symlink", "dangling", "file"]) fixture((f) => {
    const target = join(f.root, relative), outside = join(f.root, "synthetic-outside");
    mkdirSync(outside, { mode: 0o750 });
    if (relative.includes("/")) mkdirSync(dirname(target));
    if (kind === "file") writeFileSync(target, "preserve");
    else symlinkSync(kind === "dangling" ? join(outside, "missing") : outside, target);
    assertRefused(f);
    assert.equal(statSync(outside).mode & 0o777, 0o750);
    if (kind === "file") assert.equal(readFileSync(target, "utf8"), "preserve");
  });
});

test("initializer refuses empty and partial existing directories without creating credentials", () => {
  fixture((f) => { privateDirectory(f); assertRefused(f); });
  fixture((f) => {
    privateDirectory(f);
    writeFileSync(f.rootFile, `SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=${"a".repeat(64)}\n`, { mode: 0o600 });
    const before = readCredentials(f.rootFile); assertRefused(f); assert.equal(readCredentials(f.rootFile), before);
  });
});

test("initializer refuses directory, file and dangling symlinks without changing their targets", () => {
  fixture((f) => {
    const other = join(f.root, "other"); mkdirSync(other, { mode: 0o700 });
    symlinkSync(other, f.dir); assertRefused(f); assert.equal(statSync(other).mode & 0o777, 0o700);
  });
  fixture((f) => { symlinkSync(join(f.root, "absent"), f.dir); assertRefused(f); });
  for (const name of ["root.env", "app.env"]) fixture((f) => {
    privateDirectory(f);
    const other = join(f.root, "other"); writeFileSync(other, "sentinel", { mode: 0o600 });
    symlinkSync(other, join(f.dir, name)); assertRefused(f); assert.equal(readCredentials(other), "sentinel");
  });
});

test("initializer accepts relaxed permissions and hardlinks, still refuses unexpected entries", () => {
  for (const target of ["directory", "root", "app", "hardlink"]) fixture((f) => {
    assert.equal(f.run().status, 0);
    const before = [readCredentials(f.rootFile), readCredentials(f.appFile)];
    if (target === "directory") chmodSync(f.dir, 0o755);
    if (target === "root") chmodSync(f.rootFile, 0o640);
    if (target === "app") chmodSync(f.appFile, 0o644);
    if (target === "hardlink") linkSync(f.rootFile, join(f.root, "linked-secret"));
    const result = f.run();
    assert.equal(result.status, 0, output(result));
    assert.deepEqual([readCredentials(f.rootFile), readCredentials(f.appFile)], before);
    if (target === "directory") assert.equal(statSync(f.dir).mode & 0o777, 0o755);
  });
  fixture((f) => {
    assert.equal(f.run().status, 0);
    writeFileSync(join(f.dir, ".unexpected"), "sentinel");
    assertRefused(f);
  });
});

test("initializer refuses identical root and application passwords without resetting either", () => fixture((f) => {
  assert.equal(f.run().status, 0);
  const root = readCredentials(f.rootFile), value = root.trim().split("=").at(-1)!;
  const app = `PYGMALION_MEMORY_SURREAL_USER=pygmalion_memory\nPYGMALION_MEMORY_SURREAL_PASSWORD=${value}\n`;
  writeFileSync(f.appFile, app);
  assertRefused(f);
  assert.equal(readCredentials(f.rootFile), root); assert.equal(readCredentials(f.appFile), app);
}));

test("initializer parses credentials as strict data, never shell code, and never resets malformed files", () => {
  const malformed = [
    "SURREAL_USER=wrong\nSURREAL_PASS=" + "a".repeat(64) + "\n",
    "SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=short\n",
    "SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=" + "a".repeat(64),
    "SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=" + "a".repeat(64) + "\nEXTRA=1\n",
    "SURREAL_USER=pygmalion_bootstrap\nSURREAL_PASS=$(printf pwned)\n",
  ];
  for (const content of malformed) fixture((f) => {
    assert.equal(f.run().status, 0); writeFileSync(f.rootFile, content);
    const result = f.run(); assert.equal(result.status, 1);
    assert.equal(readCredentials(f.rootFile), content);
    assert.ok(!output(result).includes("$(printf pwned)")); assert.ok(!output(result).includes("a".repeat(64)));
  });
});

test("bootstrap executable rejects missing config before networking and logs no supplied credentials", () => {
  const script = fileURLToPath(new URL("../deploy/bootstrap-memory.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", script], {
    env: { PATH: process.env["PATH"] ?? "", SURREAL_PASS: "SYNTHETIC_SECRET_MUST_NOT_APPEAR" }, encoding: "utf8", timeout: 5_000,
  });
  assert.equal(result.error, undefined); assert.equal(result.status, 1);
  assert.match(output(result), /bootstrap failed/u); assert.ok(!output(result).includes("SYNTHETIC_SECRET_MUST_NOT_APPEAR"));
});

const ROOT_PASSWORD = "1".repeat(64), APP_PASSWORD = "2".repeat(64);
const environment = { SURREAL_USER: "pygmalion_bootstrap", SURREAL_PASS: ROOT_PASSWORD,
  PYGMALION_MEMORY_SURREAL_USER: "pygmalion_memory", PYGMALION_MEMORY_SURREAL_PASSWORD: APP_PASSWORD };
interface Call { url: string; init: RequestInit; }
function ok(statements: number): Response {
  return Response.json({ id: "pyg-local-memory-bootstrap-v1", result: Array.from({ length: statements }, (_, i) => ({ status: "OK", result: i === statements - 1 ? true : null })) });
}
function transport(calls: Call[], rpc?: (call: Call, index: number) => Promise<Response> | Response): typeof fetch {
  let index = 0;
  return async (input, init) => {
    const call = { url: String(input), init: init ?? {} }; calls.push(call);
    if (call.url.endsWith("/health")) return new Response(null);
    return rpc ? rpc(call, index++) : ok(index++ === 0 ? 6 : 2);
  };
}
async function rejectsRedacted(fn: () => Promise<void>): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof MemoryBootstrapError);
    for (const secret of [ROOT_PASSWORD, APP_PASSWORD, "RAW_DATABASE_SECRET", Buffer.from(`pygmalion_bootstrap:${ROOT_PASSWORD}`).toString("base64")]) assert.ok(!String(error).includes(secret));
    return true;
  });
}

test("bootstrap uses fixed endpoint, root Basic once, constrained hex literal and scoped app verification", async () => {
  const calls: Call[] = [];
  await bootstrapMemory({ ...environment, PYGMALION_MEMORY_SURREAL_URL: "https://never-contact.invalid", PYGMALION_MEMORY_SURREAL_TOKEN: "never-use" }, { fetch: transport(calls) });
  assert.equal(calls.length, 3);
  for (const call of calls) { assert.ok(call.url.startsWith("http://surrealdb:8000/")); assert.equal(call.init.redirect, "error"); assert.ok(call.init.signal instanceof AbortSignal); }
  assert.equal(calls[0]!.init.headers, undefined);
  const root = calls[1]!, app = calls[2]!;
  const rootHeaders = new Headers(root.init.headers), appHeaders = new Headers(app.init.headers);
  assert.equal(rootHeaders.get("Authorization"), `Basic ${Buffer.from(`pygmalion_bootstrap:${ROOT_PASSWORD}`).toString("base64")}`);
  assert.equal(rootHeaders.get("surreal-auth-ns"), null);
  assert.equal(appHeaders.get("Authorization"), `Basic ${Buffer.from(`pygmalion_memory:${APP_PASSWORD}`).toString("base64")}`);
  assert.equal(appHeaders.get("surreal-auth-ns"), "pygmalion"); assert.equal(appHeaders.get("surreal-auth-db"), "memory");
  assert.equal(appHeaders.get("surreal-ns"), "pygmalion"); assert.equal(appHeaders.get("surreal-db"), "memory");
  const body = JSON.parse(String(root.init.body)) as { method: string; params: [string, Record<string, unknown>] };
  assert.equal(body.method, "query");
  const [sql, variables] = body.params;
  assert.match(sql, new RegExp(`DEFINE USER IF NOT EXISTS pygmalion_memory ON DATABASE PASSWORD '${APP_PASSWORD}' ROLES OWNER`));
  assert.ok(!sql.includes(ROOT_PASSWORD)); assert.ok(!sql.includes("OVERWRITE"));
  assert.deepEqual(variables, {});
  assert.equal(sql.split(";").filter((part) => part.trim()).length, 6);
  assert.ok(!String(app.init.body).includes("DEFINE USER"));
});

test("bootstrap is repeatable without altering its create-if-absent account command", async () => {
  const calls: Call[] = [];
  for (let i = 0; i < 2; i++) await bootstrapMemory(environment, { fetch: transport(calls) });
  assert.equal(calls.length, 6); assert.equal(calls[1]!.init.body, calls[4]!.init.body);
});

test("bootstrap health retries are bounded, credential-free, and never followed by queries on failure", async () => {
  let calls = 0, waits = 0;
  await rejectsRedacted(() => bootstrapMemory(environment, { fetch: async (input, init) => {
    calls++; assert.equal(String(input), "http://surrealdb:8000/health"); assert.equal(init?.headers, undefined); assert.equal(init?.redirect, "error");
    if (calls % 2) throw new Error("RAW_DATABASE_SECRET");
    return new Response(null, { status: 503 });
  }, wait: async (ms) => { waits++; assert.equal(ms, 500); } }));
  assert.equal(calls, 60); assert.equal(waits, 59);
});

test("bootstrap retries only readiness and sends each subsequent query once", async () => {
  const calls: Call[] = []; let health = 0, waits = 0;
  const request = transport(calls);
  await bootstrapMemory(environment, { fetch: async (input, init) => {
    if (String(input).endsWith("/health") && ++health < 3) return new Response(null, { status: 503 });
    return request(input, init);
  }, wait: async () => { waits++; } });
  assert.equal(health, 3); assert.equal(waits, 2); assert.equal(calls.filter((c) => c.url.endsWith("/rpc")).length, 2);
});

test("bootstrap fails closed on every RPC protocol/status error, never retries mutations and redacts failures", async () => {
  const failures: Array<() => Response> = [
    () => new Response("RAW_DATABASE_SECRET", { status: 401 }),
    () => new Response("RAW_DATABASE_SECRET", { status: 302, headers: { Location: "https://never-contact.invalid" } }),
    () => new Response("RAW_DATABASE_SECRET"),
    () => Response.json({ id: "wrong", result: [] }),
    () => Response.json({ id: "pyg-local-memory-bootstrap-v1", error: { message: "RAW_DATABASE_SECRET" } }),
    () => Response.json({ id: "pyg-local-memory-bootstrap-v1", result: [{ status: "OK", result: true }] }),
    () => Response.json({ id: "pyg-local-memory-bootstrap-v1", result: Array.from({ length: 6 }, (_, i) => ({ status: i === 2 ? "ERR" : "OK", result: i === 5 ? true : "RAW_DATABASE_SECRET" })) }),
    () => Response.json({ id: "pyg-local-memory-bootstrap-v1", result: Array.from({ length: 6 }, () => ({ status: "OK", result: null })) }),
    () => { throw new Error("RAW_DATABASE_SECRET " + ROOT_PASSWORD); },
  ];
  for (const make of failures) {
    const calls: Call[] = [];
    await rejectsRedacted(() => bootstrapMemory(environment, { fetch: transport(calls, () => make()) }));
    assert.equal(calls.length, 2, "no mutation retry or app request after failed root query");
  }
});

test("bootstrap rejects mismatched existing app password without resetting or retrying", async () => {
  const calls: Call[] = [];
  await rejectsRedacted(() => bootstrapMemory(environment, { fetch: transport(calls, (_, index) => index === 0 ? ok(6) : new Response("RAW_DATABASE_SECRET", { status: 401 })) }));
  assert.equal(calls.length, 3);
  assert.equal(calls.filter((c) => String(c.init.body).includes("DEFINE USER")).length, 1);
});

test("bootstrap validates credentials before any network call", async () => {
  for (const changes of [{ SURREAL_USER: "wrong" }, { SURREAL_PASS: "short" }, { PYGMALION_MEMORY_SURREAL_USER: "wrong" }, { PYGMALION_MEMORY_SURREAL_PASSWORD: ROOT_PASSWORD }, { PYGMALION_MEMORY_SURREAL_PASSWORD: "'" + "a".repeat(63) }, { PYGMALION_MEMORY_SURREAL_PASSWORD: "A".repeat(64) }]) {
    let calls = 0;
    await rejectsRedacted(() => bootstrapMemory({ ...environment, ...changes }, { fetch: async () => { calls++; throw new Error("must not call"); } }));
    assert.equal(calls, 0);
  }
});
