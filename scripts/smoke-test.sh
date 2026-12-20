#!/usr/bin/env bash
# Compatibility entry point for isolated regressions, NOT the former HTTP E2E suite.
# Memory is SurrealDB-only in production. PYGMALION_TEST uses a process-local double;
# restarting a process cannot demonstrate durable remote memory or HTTP restart recovery.
# Do not reintroduce a local database, raw SQL memory edits, or a live-service fallback.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
case "${1:-}" in
  "") ;;
  --help|-h)
    printf '%s\n' \
      'Usage: bash scripts/smoke-test.sh' \
      'Runs typecheck and isolated test:memory regressions without live services.' \
      'Does NOT cover full HTTP/SSE/UI flows, durable cross-process restart, or real SurrealDB.' \
      'Real-server integration must be run separately with explicit disposable-service configuration.'
    exit 0
    ;;
  *)
    printf '%s\n' \
      'Unsupported smoke mode. The old SQLite-memory/HTTP monolith was retired.' \
      'Use the isolated default, or the separately documented opt-in SurrealDB integration suite.' >&2
    exit 2
    ;;
esac
if [ "$#" -gt 1 ]; then
  printf '%s\n' 'Unexpected arguments; use --help.' >&2
  exit 2
fi

printf '%s\n' \
  '=== Isolated regression checks (not full HTTP E2E) ===' \
  'No service is started; no real data directory is reset; no .env is loaded.'
pnpm --dir "$ROOT" typecheck
env -i PATH="${PATH:?}" PYGMALION_TEST=1 PYGMALION_ENV_FILE=/dev/null \
  node --no-warnings --experimental-strip-types "$ROOT/scripts/test-memory-suite.ts"
env -i PATH="${PATH:?}" PYGMALION_TEST=1 PYGMALION_ENV_FILE=/dev/null \
  node --no-warnings --experimental-strip-types "$ROOT/scripts/test-voice.ts"
printf '%s\n' \
  'PASS: typecheck + isolated memory/session/prompt + voice regressions.' \
  'NOT TESTED here: real SurrealDB persistence/restart and full HTTP/SSE/UI integration.'
