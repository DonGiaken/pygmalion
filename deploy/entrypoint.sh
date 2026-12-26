#!/bin/sh
# 容器入口。
#
# ★ 为什么需要它：
#   服务启动要求人格目录已经存在（config.json / persona.md / behavior.json）。
#   全新部署时 /data 是空的，直接起会崩在
#   "path: '/data/personas/virgo/config.json'"。
#   所以第一次启动先自举一个人格出来。
set -e

PERSONA="${PYGMALION_PERSONA:-virgo}"
DIR="${PYGMALION_DATA_DIR:-/data}/personas/${PERSONA}"

if [ ! -f "$DIR/config.json" ]; then
  if [ -d "/app/seed/personas/${PERSONA}" ]; then
    # ★ 优先用仓库里的人格定义 —— 那才是你要的那个她，
    #   而不是临时随机生成一个性格不同的陌生人。
    echo "[pygmalion] 首次启动：从 seed 装入人格 ${PERSONA}"
    mkdir -p "$DIR"
    cp -R "/app/seed/personas/${PERSONA}/." "$DIR/"
  else
    echo "[pygmalion] 首次启动：seed 里没有 ${PERSONA}，随机生成一个人格"
    node --no-warnings --experimental-strip-types src/new-persona.ts "$PERSONA" --seed=1 --force \
      || echo "[pygmalion] 自举失败，请手动放入人格文件到 $DIR"
  fi
fi

# ★ 启动时用挂载进来的 /app/.env（node --env-file 解析，不走 shell eval，
#   密码里有特殊字符也不会炸）。
#   这样改了 .env 只需要 `docker restart pygmalion` —— 不用 rebuild，也不用 recreate。
#   （compose 的 env_file 只在**创建容器那一刻**注入，改 .env 不重启进程是读不到的。）
if [ -f /app/.env ]; then
  exec node --env-file=/app/.env --no-warnings --experimental-strip-types apps/server.ts
fi

exec node --no-warnings --experimental-strip-types apps/server.ts
