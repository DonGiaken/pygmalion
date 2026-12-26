# 部署镜像
#
# Node 24 直接跑 TypeScript（--experimental-strip-types）。
# 运行时依赖只有 sharp（要素裁剪），在镜像里装（linuxmusl 预编译二进制）——
# 宿主机那份 node_modules 是 darwin/mac 的，容器里跑不起来。
FROM node:24-alpine

WORKDIR /app

# ★ 依赖装镜像里；compose 用匿名卷 /app/node_modules 保住它不被全目录挂载盖掉
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --prod --frozen-lockfile
COPY package.json ./
COPY modules ./modules
COPY apps ./apps
COPY prompts ./prompts
COPY modules/chat/public ./modules/chat/public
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
