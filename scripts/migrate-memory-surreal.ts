#!/usr/bin/env -S node --experimental-strip-types
/** Dry-run by default. No dotenv loading and no implicit source discovery. */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { MemoryMigrationError, readLegacyMemory, migrateMemory } from "../src/memory/migrate.ts";
import { createSurrealMemoryRepositoryFromEnv } from "../src/memory/surreal.ts";

export const MIGRATION_USAGE = `Usage: node --experimental-strip-types scripts/migrate-memory-surreal.ts
  --source FILE --store-id PORTABLE_OWNER_PATH [--apply --source-stopped] [--projection-fenced]

Default: offline, read-only dry-run. No target or environment configuration needed.
--store-id must exactly equal the application's path relative to PYGMALION_DATA_DIR
(e.g. personas/alice/memory), even when --source is a relocated backup file.
Dry-run prints only counts, hashes, defaulting rules and migration warnings.
--apply requires PYGMALION_MEMORY_SURREAL_URL/NS/DB plus USER/PASSWORD or TOKEN (tested4.0.2).
Local Docker deployment supplies these automatically to docker compose run pygmalion.
--source-stopped acknowledges ALL old application writers have been stopped.
Use an intact SQLite file with its WAL/shm companions, or a consistent SQLite backup;
never copy just the main file from a live WAL database. The tool uses readOnly:true
and a single read transaction; it never alters, renames, deletes or checkpoints it.
A nonempty projection guard additionally requires --projection-fenced after an
operator fences/finishes the old remote request. Old projection transport tables
are not domain data and are not imported or cleared. New tables use pyg_memory_v1_*.
Target must be EMPTY, or exactly match this migration's durable import receipt.
This tool does not support facts.jsonl input or discover files in the source folder.
`;
export function parseMigrationArgs(args: string[]): { source: string; storeId: string; apply: boolean; sourceStopped: boolean; projectionFenced: boolean } | null {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) return null;
  const values = new Map<string, string | boolean>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (values.has(key)) throw new MemoryMigrationError("Duplicate migration option.");
    if (["--apply", "--source-stopped", "--projection-fenced"].includes(key)) { values.set(key, true); continue; }
    if (!["--source", "--store-id"].includes(key) || !args[i + 1] || args[i + 1]!.startsWith("--")) throw new MemoryMigrationError("Unknown or incomplete migration option; use --help.");
    values.set(key, args[++i]!);
  }
  const source = values.get("--source"), storeId = values.get("--store-id");
  if (typeof source !== "string" || typeof storeId !== "string") throw new MemoryMigrationError("Explicit --source FILE and --store-id PORTABLE_OWNER_PATH are required.");
  return { source, storeId, apply: values.get("--apply") === true, sourceStopped: values.get("--source-stopped") === true, projectionFenced: values.get("--projection-fenced") === true };
}
export async function main(args = process.argv.slice(2)): Promise<void> {
  const options = parseMigrationArgs(args);
  if (!options) { process.stdout.write(MIGRATION_USAGE); return; }
  if (options.apply && !options.sourceStopped) throw new MemoryMigrationError("--apply requires --source-stopped.");
  const source = readLegacyMemory(options.source, options.storeId);
  // The dry-run branch cannot construct a target or read any target configuration.
  const repository = options.apply ? createSurrealMemoryRepositoryFromEnv(options.storeId) : undefined;
  const report = await migrateMemory(source, repository, options);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    // Repository/migration public errors are sanitized; unexpected errors never leak payloads.
    const message = error instanceof Error && ["MemoryMigrationError", "SurrealMemoryError", "MemoryConflictError"].includes(error.name)
      ? error.message : "Memory migration failed; source was not modified.";
    process.stderr.write(message + "\n"); process.exitCode = 1;
  });
}
