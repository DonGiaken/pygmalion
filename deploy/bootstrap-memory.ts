/** One-shot local Docker bootstrap. Node 24 built-ins only; never reads env files. */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENDPOINT = "http://surrealdb:8000";
const NAMESPACE = "pygmalion";
const DATABASE = "memory";
const ROOT_USER = "pygmalion_bootstrap";
const APP_USER = "pygmalion_memory";
const HEALTH_ATTEMPTS = 60;
const HEALTH_TIMEOUT_MS = 1_000;
const HEALTH_DELAY_MS = 500;
const RPC_TIMEOUT_MS = 10_000;
const RPC_ID = "pyg-local-memory-bootstrap-v1";

type Environment = Readonly<Record<string, string | undefined>>;
export interface BootstrapDependencies {
  /** Explicit in-process test seam; executable entry always uses built-in fetch and fixed endpoint. */
  fetch?: typeof globalThis.fetch;
  wait?: (milliseconds: number) => Promise<void>;
}
export class MemoryBootstrapError extends Error {
  constructor(message: string) { super(message); this.name = "MemoryBootstrapError"; }
}
function fail(message: string): never { throw new MemoryBootstrapError(message); }
function password(env: Environment, key: string): string {
  const value = env[key];
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) fail("Local memory credentials are missing or malformed; run the initializer and preserve existing credentials.");
  return value;
}
function basic(user: string, pass: string): string { return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`; }
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

/** Only health GETs are retried. Initialization queries and authentication checks run at most once. */
export async function bootstrapMemory(env: Environment, dependencies: BootstrapDependencies = {}): Promise<void> {
  if (env["SURREAL_USER"] !== ROOT_USER || env["PYGMALION_MEMORY_SURREAL_USER"] !== APP_USER) fail("Local memory credential usernames are missing or malformed.");
  const rootPassword = password(env, "SURREAL_PASS");
  const appPassword = password(env, "PYGMALION_MEMORY_SURREAL_PASSWORD");
  if (rootPassword === appPassword) fail("Local memory root and application credentials must be distinct.");
  const request = dependencies.fetch ?? globalThis.fetch;
  const wait = dependencies.wait ?? ((milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds)));
  let healthy = false;
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt++) {
    try {
      const response = await request(`${ENDPOINT}/health`, { method: "GET", redirect: "error", signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      healthy = response.ok;
      await response.body?.cancel();
    } catch { /* Bounded readiness retry; no mutations or credentials sent here. */ }
    if (healthy) break;
    if (attempt + 1 < HEALTH_ATTEMPTS) await wait(HEALTH_DELAY_MS);
  }
  if (!healthy) fail("Local memory database did not become healthy within the bounded startup window.");

  async function query(sql: string, vars: Record<string, unknown>, authorization: string, scoped: boolean, statements: number): Promise<void> {
    let response: Response;
    try {
      response = await request(`${ENDPOINT}/rpc`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: authorization,
          ...(scoped ? { "surreal-auth-ns": NAMESPACE, "surreal-auth-db": DATABASE, "surreal-ns": NAMESPACE, "surreal-db": DATABASE } : {}) },
        body: JSON.stringify({ id: RPC_ID, method: "query", params: [sql, vars] }),
      });
    } catch { return fail("Local memory initialization could not confirm the database response; no automatic query retry was attempted."); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      fail("Local memory database rejected authentication or the initialization request; existing credentials were not reset.");
    }
    let payload: unknown;
    try { payload = await response.json(); } catch { return fail("Local memory database returned an unreadable response; initialization was not confirmed."); }
    if (!isObject(payload) || payload["id"] !== RPC_ID || "error" in payload || !Array.isArray(payload["result"]) || payload["result"].length !== statements) {
      fail("Local memory database returned an invalid initialization response.");
    }
    const results = payload["result"];
    // Inspect every statement: later success must not hide earlier query/auth errors.
    for (const result of results) if (!isObject(result) || result["status"] !== "OK" || !("result" in result)) fail("Local memory database rejected an initialization statement; existing credentials were not reset.");
    if ((results.at(-1) as Record<string, unknown>)["result"] !== true) fail("Local memory initialization was not confirmed by the database.");
  }

  // v4.1.0 DEFINE USER PASSWORD requires a literal, not a parameter/expression.
  // password() has restricted this to exactly 64 lowercase hex characters, so it
  // cannot contain quotes or executable SQL. Never log this request body.
  // IF NOT EXISTS is deliberate: a persisted user's password is NEVER overwritten.
  await query([
    "DEFINE NAMESPACE IF NOT EXISTS pygmalion;",
    "USE NS pygmalion;",
    "DEFINE DATABASE IF NOT EXISTS memory;",
    "USE NS pygmalion DB memory;",
    `DEFINE USER IF NOT EXISTS pygmalion_memory ON DATABASE PASSWORD '${appPassword}' ROLES OWNER;`,
    "RETURN true;",
  ].join("\n"), {}, basic(ROOT_USER, rootPassword), false, 6);
  // A mismatched existing account must fail, not silently produce an unusable deployment.
  await query("USE NS pygmalion DB memory;\nRETURN true;", {}, basic(APP_USER, appPassword), true, 2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await bootstrapMemory(process.env);
    console.log("Local memory database initialized; scoped application authentication verified.");
  } catch (error: unknown) {
    // Only our fixed messages are safe; never log raw fetch/RPC errors or credentials.
    console.error("Local memory bootstrap failed. " + (error instanceof MemoryBootstrapError ? error.message :
      "Check database health and preserve the existing private credentials; no password reset or query retry was attempted."));
    process.exitCode = 1;
  }
}
