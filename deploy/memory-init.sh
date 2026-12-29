#!/bin/sh
# 记忆数据库初始化（只用官方 CLI，零自造协议）：
#   1. 官方 is-ready 就绪探测（与 compose healthcheck 同一条官方命令）；
#   2. root 级 DDL（命名空间/数据库/应用用户）经官方 surreal sql 管道执行；
#   3. schema 经官方 surreal sql 管道执行（deploy/memory-schema.surql，官方 DDL）；
#   4. 以应用用户登录验证 + INFO FOR DB 验证 schema 已就位。
#
# 用法（按顺序）：
#   sh deploy/init-memory.sh        # 生成/校验凭据并准备数据目录（已有则校验后通过）
#   docker compose up -d surrealdb  # 只起数据库，等它健康（compose healthcheck=官方 is-ready）
#   sh deploy/memory-init.sh        # 本脚本：DDL + schema + 验证（全部 IF NOT EXISTS，幂等可重跑）
#   docker compose up -d --build    # 起应用（依赖 surrealdb 健康）
#
# 凭据来自 .local-memory/root.env 与 .local-memory/app.env；本脚本只读取、不回显、
# 不重置任何已存在的密码（DEFINE ... IF NOT EXISTS 绝不覆盖）。
set -eu

fail() { printf '%s\n' "Memory init refused: $1" >&2; exit 1; }

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || fail 'cannot resolve deploy directory.'
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd -P) || fail 'cannot resolve project directory.'
cd "$ROOT"

CRED_DIR="$ROOT/.local-memory"
[ -f "$CRED_DIR/root.env" ] || fail 'run `sh deploy/init-memory.sh` first (credential files are missing).'
[ -f "$CRED_DIR/app.env" ] || fail 'run `sh deploy/init-memory.sh` first (credential files are missing).'

# 与 init-memory.sh 相同的严格规则：固定用户名 + 64 位小写 hex 密码 + 两密码不同。
ROOT_USER=$(awk -F= 'NR == 1 { print $2 }' "$CRED_DIR/root.env")
ROOT_PASS=$(awk -F= 'NR == 2 { print $2 }' "$CRED_DIR/root.env")
APP_USER=$(awk -F= 'NR == 1 { print $2 }' "$CRED_DIR/app.env")
APP_PASS=$(awk -F= 'NR == 2 { print $2 }' "$CRED_DIR/app.env")
[ "$ROOT_USER" = "pygmalion_bootstrap" ] || fail 'root credential username is malformed.'
[ "$APP_USER" = "pygmalion_memory" ] || fail 'app credential username is malformed.'
for value in "$ROOT_PASS" "$APP_PASS"; do
  case "$value" in
    "" | *[!0-9a-f]*) fail 'credential passwords must be 64 lowercase hex characters.' ;;
  esac
  [ "${#value}" -eq 64 ] || fail 'credential passwords must be 64 lowercase hex characters.'
done
[ "$ROOT_PASS" != "$APP_PASS" ] || fail 'root and app credentials must be distinct.'
unset value

DB_SERVICE="surrealdb"
ENDPOINT="http://127.0.0.1:8000"

# ── 1) 就绪探测：官方 is-ready（不再自造 HTTP 轮询）。──
attempt=0
until docker compose exec -T "$DB_SERVICE" /surreal is-ready --endpoint "$ENDPOINT" >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    fail "surrealdb did not become ready within 60s; start it first with: docker compose up -d surrealdb"
  fi
  sleep 2
done
echo "[memory-init] surrealdb is ready (official is-ready)."

# ── 2) 命名空间/数据库/应用用户（root 级，IF NOT EXISTS 幂等）。
#      SurrealDB 4.1.0 的 DEFINE USER PASSWORD 只接受字面量：APP_PASS 已限定为
#      64 位小写 hex，不可能包含引号或 SQL 语句，直接内插是安全的。──
docker compose exec -T "$DB_SERVICE" /surreal sql --endpoint "$ENDPOINT" \
  --user "$ROOT_USER" --pass "$ROOT_PASS" <<SQL
DEFINE NAMESPACE IF NOT EXISTS pygmalion;
USE NS pygmalion;
DEFINE DATABASE IF NOT EXISTS memory;
USE NS pygmalion DB memory;
DEFINE USER IF NOT EXISTS pygmalion_memory ON DATABASE PASSWORD '${APP_PASS}' ROLES OWNER;
SQL
echo "[memory-init] namespace/database/user defined (idempotent)."

# ── 3) schema：官方 DDL 脚本管道执行（应用进程不做任何 DDL）。──
docker compose exec -T "$DB_SERVICE" /surreal sql --endpoint "$ENDPOINT" \
  --user "$ROOT_USER" --pass "$ROOT_PASS" --ns pygmalion --db memory < "$ROOT/deploy/memory-schema.surql"
echo "[memory-init] schema applied (idempotent)."

# ── 4) 验证：应用凭据必须能登录（数据库用户身份），且 schema 表已就位。
#       REPL 对语句错误仍会退出 0，所以这里显式核对输出，任何一步不满足都失败。──
VERIFY_OUT=$(docker compose exec -T "$DB_SERVICE" /surreal sql --endpoint "$ENDPOINT" \
  --user "$APP_USER" --pass "$APP_PASS" --auth-level db --ns pygmalion --db memory <<'SQL'
RETURN true;
INFO FOR DB;
SQL
) || fail 'verification query failed; app credentials or schema were not applied.'
printf '%s\n' "$VERIFY_OUT" | grep -q 'true' || fail 'app credentials could not sign in; existing account was not reset.'
printf '%s\n' "$VERIFY_OUT" | grep -q 'pyg_memory_v1_owner' || fail 'schema was not applied (tables missing).'
unset VERIFY_OUT

echo '[memory-init] verified: app sign-in OK, schema tables present.'
echo '[memory-init] done. Next: docker compose up -d --build'
