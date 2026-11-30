# 部署镜像
#
# ★ 没有构建步骤：Node 24 直接跑 TypeScript（--experimental-strip-types），
#   也没有任何运行时依赖。所以镜像就是"官方 node + 源码"。
FROM node:24-alpine

WORKDIR /app

# 只需要源码，不需要 node_modules（没有运行时依赖）
COPY package.json ./
COPY src ./src
COPY prompts ./prompts
COPY public ./public
COPY seed ./seed
COPY deploy/entrypoint.sh ./entrypoint.sh
RUN chmod +x ./entrypoint.sh

# ★ 数据目录必须挂出来：人格、记忆、聊天记录全在这里。
#   不挂的话，容器一删这些东西就没了。
ENV PYGMALION_DATA_DIR=/data
ENV PYGMALION_HOST=0.0.0.0
ENV PYGMALION_PORT=8787
ENV NODE_ENV=production

VOLUME ["/data"]
EXPOSE 8787

# 健康检查：认证之前的公开端点，方便探活
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["./entrypoint.sh"]
