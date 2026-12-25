#!/bin/sh
# 自动备份（每半天一次，改动快照）：
#   crontab -e 加一行（服务器上）：
#   17 3,15 * * *  /www/ubuntu/pygmalion/deploy/backup-cron.sh >> /www/ubuntu/pygmalion/data/logs/backup-cron.log 2>&1
#
# 行为：
#   1. SurrealDB 记忆用官方 CLI 流式导出（surreal export → memory-export.surql，不占内存、不崩库）；
#   2. SQLite 三库用官方 VACUUM INTO 一致副本；人格/状态文件复制；
#   3. 与上一份完整备份逐文件哈希比对，无改动则不落新份（改动快照）；
#   4. 保留最近 48 份完整备份，自动清理更旧的。
set -eu
cd "$(dirname "$0")/.."

mkdir -p data/logs data/backups
STAMP=$(date -u +%Y-%m-%dT%H-%M-%SZ)-$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n')
DIR="data/backups/$STAMP"
mkdir -p "$DIR"

echo "[backup-cron] $(date '+%F %T') 开始 → $DIR"

# 1) 官方流式导出（stdout 直接落盘，SurrealDB 与 Node 都不攒全表）。
#    官方镜像没有 sh，直接调 /surreal 二进制；凭据从宿主机 root.env 读。
. ./.local-memory/root.env
docker compose exec -T surrealdb /surreal export \
  -e http://127.0.0.1:8000 -u "$SURREAL_USER" -p "$SURREAL_PASS" \
  --ns pygmalion --db memory - > "$DIR/memory-export.surql"

# 2) 本地文件 + manifest + 去重 + 保留策略
docker compose exec -T pygmalion \
  node --no-warnings --experimental-strip-types scripts/data-backup.ts \
  --dir="$DIR" --all --skip-unchanged --keep=48

echo "[backup-cron] $(date '+%F %T') 完成"
