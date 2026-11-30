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
  echo "[pygmalion] 首次启动：初始化人格 ${PERSONA}"
  node --no-warnings --experimental-strip-types src/new-persona.ts "$PERSONA" --seed=1 --force \
    || echo "[pygmalion] 自举失败，请手动放入人格文件到 $DIR"
fi

exec node --no-warnings --experimental-strip-types src/server.ts
