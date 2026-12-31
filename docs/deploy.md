# 部署到服务器

> 目标：**不依赖你家里那台 Mac**，服务跑在服务器上，手机随时能开。
>
> 部分依赖（sharp，图像要素裁剪）在镜像里安装，构建时需要能访问 npm 源；
> 运行时代码仍然零构建步骤（Node 直接跑 TypeScript）。

---

## 需要什么

| 项 | 要求 |
|---|---|
| 服务器 | 运行 Node 与独立 SurrealDB 服务（Compose 管理）；建议从 2GB 内存起评估，实际容量/负载需实测（不跑模型） |
| 系统 | 任意 Linux（有 Docker 就行） |
| 域名 | 强烈建议有。没有的话见最后「没有域名」 |
| DeepSeek key | 手机和服务器都要能出网 |

> 模型名以 [官方文档](https://api-docs.deepseek.com/zh-cn/) 为准：
> `deepseek-flash`（快、便宜，对话够用）或 `deepseek-v4-pro`（更强、更贵）。
> V4 系模型的思考模式默认启用。思考会增加延迟和输出计费，
> 是否关闭由部署者自己取舍：`LLM_THINKING=off` 可显式关闭。

---

## 一、准备数据

旧版数据在应用数据目录（人格、SQLite 记忆、聊天记录）。**首次迁移先把完整旧数据从 Mac 拷到服务器**；长期记忆落在宿主机 `data/memory-surreal/`，也在这个数据目录内；搬迁新部署须先停应用和数据库再完整复制 `data/` 与 `.local-memory/`，不能热拷 SurrealKV 文件。

```bash
# 在 Mac 上
tar czf pygmalion-data.tgz -C /Users/chenjiaqing/work/agent/pygmalion data

# 传到服务器
scp pygmalion-data.tgz you@your-server:~/
```

> 不拷也行，会从空白人格开始 —— 但那 109 条对话和 4 条事实就没了。

---

## 二、放代码

```bash
# 服务器上
git clone <你的仓库> /opt/pygmalion && cd /opt/pygmalion
tar xzf ~/pygmalion-data.tgz      # 解出 data/
```

没有仓库的话，直接从 Mac 传：

```bash
rsync -av --exclude node_modules --exclude data \
  /Users/chenjiaqing/work/agent/pygmalion/ you@your-server:/opt/pygmalion/
```

---

## 三、配置

```bash
cd /opt/pygmalion
cp .env.example .env
```

编辑 `.env`，至少要这几项：

```bash
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=sk-...
LLM_MODEL=deepseek-flash

# ★ 必填：访问这个服务要登录
PYGMALION_USER=chen
PYGMALION_PASSWORD=换成你自己的密码
```

**没有认证会拒绝启动**——任何知道地址的人都能读你的全部聊天记录、花你的 API 额度。

### 认证是怎么工作的

```
浏览器 → 登录页（用户名 + 密码）
       → POST /api/login
       → 服务端校验 → 签发 30 天会话令牌
       → 写进 HttpOnly cookie（JS 读不到）
       → 之后每次请求自动带上
```

会话存在 `data/auth/sessions.json`，**重启服务不掉线**。

| 配置 | 行为 |
|---|---|
| `PYGMALION_USER` + `PYGMALION_PASSWORD` | 登录页，用户名密码换会话（推荐） |
| `PYGMALION_TOKEN` | 静态令牌，`/?t=xxx` 直接进（给脚本用） |
| 都不配 + 绑 127.0.0.1 | 不认证（本地开发） |
| 都不配 + 对外绑定 | **拒绝启动** |

安全细节：
- 密码比较用 `timingSafeEqual`，不会被时序攻击推出前缀
- 登录失败限速：每 IP 10 次 / 10 分钟，超了即使密码对也不发令牌
- 会话令牌 32 字节随机，只在签发时出现一次

改密码：直接编辑 `.env`，**立刻生效，不用重建容器、也不用重启** ——
`.env` 是以只读方式挂进容器的（`PYGMALION_AUTH_FILE=/app/.env`），
每次登录现读文件。
**已签发的会话不会自动失效**，要立刻踢掉所有人就删 `data/auth/sessions.json`。

★ 改 **LLM / EMBED 等 API key**（走环境变量的）必须**重建容器**：
`docker compose up -d pygmalion`——compose 的 `env_file` 只在创建容器时烘焙，
`docker compose restart` 不会重读；Node 的 `--env-file` 也不会覆盖已烘焙的旧值
（12-31 实测：嵌入 key 更新后仍 401，重建容器即恢复）。

---

## 四、本机应用与 SurrealDB 服务

**记忆数据库是独立 SurrealDB 服务**（Compose 的 `surrealdb`，4.1.0），
应用通过官方 SDK 连接。数据持久化在 `data/memory-surreal/`，可用
`surreal sql` / Surrealist 在应用运行时手动查询，见[手动访问](<memory-surreal-migration.md#2-手动访问线上数据库>)。

先确保环境配置中的 `NGINX_NETWORK` 与 nginx 实际网络一致，并初始化/校验数据库凭据：

```bash
sh deploy/init-memory.sh
```

**已有聊天记录：先重建记忆，再起应用。** 按[重建步骤](<memory-surreal-migration.md#4-历史重建>)停应用、备份，然后运行
`data-rebuild.ts --persona=virgo --yes --source-stopped`。直接写入应用使用的 owner，
不需要旧记忆 SQLite、不需要 staging 或手工切换。重建会调用现有 LLM 评分和 embedding；
原来的 Qwen 配置不变。全新空白部署可直接启动。

数据库初始化与 schema 全部走**官方 CLI**（应用不做任何 DDL、不手写 RPC/认证协议）：

```bash
docker compose up -d surrealdb   # 只起数据库；compose healthcheck = 官方 /surreal is-ready
sh deploy/memory-init.sh         # 官方 surreal sql：NS/DB/应用用户 + deploy/memory-schema.surql + 验证（幂等，可重跑）
docker compose up -d --build     # 起应用（依赖 surrealdb 健康）
docker compose logs -f surrealdb pygmalion
curl http://127.0.0.1:8791/healthz
```

`memory-init.sh` 的每一步都是官方命令：`is-ready` 就绪探测、`sql` 管道执行 DDL/schema、
以应用用户登录 + `INFO FOR DB` 验证。凭据只从 `.local-memory/*.env` 读取，绝不覆盖已存密码。

### 代码更新（★ 铁律：不要 rebuild）

compose 把**整个仓库目录挂载**进容器（`./:/app`），代码和人格文件就在宿主机上。
**更新代码 = `git pull` + `docker compose restart pygmalion`，两步，没有第三步。**

```bash
cd <部署目录>
git fetch && git checkout <分支> && git pull
docker compose restart pygmalion
# 确认跑的是新代码（看容器内的文件，不是宿主机）：
docker compose exec -T pygmalion sh -c 'grep -c "特征字符串" /app/src/某文件.ts'
```

只有两种例外才需要 `docker compose up -d --build`：
① 改了 `package.json` / 依赖（要装新 node_modules）；② 改了 Dockerfile / deploy/entrypoint.sh。

**宿主机目录 `data/memory-surreal/` 就是记忆库，不能删除。**
`docker compose down` 不会删除绑定目录；手动删它会丢记忆。数据库服务只把 HTTP
端口发布到 `127.0.0.1:8000`，不直接暴露公网；应用只通过数据库服务访问记忆。

> ★ 2026-12-09 起有运行时依赖（sharp，要素裁剪）：它在**镜像**里安装
> （linuxmusl 预编译，构建时需要联网），compose 用匿名卷 `/app/node_modules`
> 防止被全目录挂载盖掉。改 src/prompts/persona 仍不用 rebuild；改了依赖才要
> `docker compose up -d --build`。
>
> compose 只把端口绑在 `127.0.0.1:8791`，公网直连打不到 —— 由下面的 nginx 对外提供 HTTPS。

---

## 四点半、自动备份（每半天一次，改动快照）

`deploy/backup-cron.sh`：SurrealDB 记忆用**官方 `surreal export` 流式导出**（不整表拉进
Node，实测自造 SDK 全表导出把 512m 数据库容器打到 OOM 重启）；SQLite 三库用官方
`VACUUM INTO`；人格/状态文件直接复制。与上一份完整备份逐文件哈希比对，**无改动不落
新份**；保留最近 48 份。

```bash
# 服务器上 crontab -e 加一行（每天 03:17 / 15:17 各一次）：
17 3,15 * * *  /www/ubuntu/pygmalion/deploy/backup-cron.sh >> /www/ubuntu/pygmalion/data/logs/backup-cron.log 2>&1
```

- 备份落在 `data/backups/<时间戳>/`：`memory-export.surql`（全库）+ 三个 SQLite + `personas/`；
- 恢复：官方 `surreal import` 导回记忆，SQLite/人格文件复制回去；
- 手动跑一次：`sh deploy/backup-cron.sh`。

## 四点七五、2026-12-25 会话部署清单（本轮全部改动的上线步骤）

按顺序执行（feat/multi-contact 分支）：

```bash
# 1) pygmalion：本轮全部修复（像的模型定稿 / 记忆共通 / 远程召回下推 / 连接自愈 / 切换轻量 / 旧会话成员修复）
cd /www/ubuntu/pygmalion
git fetch && git checkout feat/multi-contact && git pull
docker compose restart pygmalion

# 2) 存量记忆 scope 迁移：旧「人格:会话」→ 像级（先 dry-run 看统计）
docker compose exec -T pygmalion node --no-warnings --experimental-strip-types scripts/migrate-avatar-scope.ts
docker compose exec -T pygmalion node --no-warnings --experimental-strip-types scripts/migrate-avatar-scope.ts --yes

# 3) yanshi：主语修复管线 + re-subject 工具
cd /www/ubuntu/yanshi && git pull
pnpm re-subject outputs/耶稣.persona --yes      # 已有包改成第一人称「我」+ persona.md 第二人称
pnpm re-subject outputs/让德雷.persona --yes

# 4) 重新导入两个像（先清旧的，再网页「从文件导入一个像」上传新 tgz）：
#    - 清：sqlite 删 personas/avatars/avatar_personas 行 + rm data/personas/<id> + SurrealDB 删该 owner 全部表
#    - 传：outputs/<id>.persona.tgz（明文包，不填密码）

# 5) 备份 crontab（每半天，官方流式导出 + 改动快照）：
17 3,15 * * *  /www/ubuntu/pygmalion/deploy/backup-cron.sh >> /www/ubuntu/pygmalion/data/logs/backup-cron.log 2>&1
```

**验证清单**（每条都应通过）：

```bash
# 新代码在跑（挂载目录，restart 即生效）
docker compose exec -T pygmalion sh -c 'grep -c avatarMemoryScope /app/src/memory/repository.ts'   # ≥1
docker compose exec -T pygmalion sh -c 'grep -c ensureDirectMembership /app/src/server.ts'          # ≥2
docker compose exec -T pygmalion sh -c 'grep -c fetchTracesByIds /app/src/memory/surreal.ts'        # ≥1

# 记忆 scope 全是像级/canonical（不应再有「人格:会话」前缀）
docker compose exec -T surrealdb /surreal sql --endpoint http://127.0.0.1:8000 --ns pygmalion --db memory --hide-welcome --pretty
SELECT data.scopeId, count() FROM pyg_memory_v1_binding WHERE storeId='personas/耶稣/memory' GROUP BY data.scopeId;

# 旧 Virgo 会话成员已补（两行）
sqlite3 data/chatlogs/chat.sqlite3 "SELECT conversation_id, participant_id FROM conversation_members WHERE conversation_id='main';"

# 人格专属约束生效（无跨像重复）
sqlite3 data/registry.sqlite3 "SELECT persona_id, count(*) FROM avatar_personas GROUP BY persona_id HAVING count(*)>1;"

# 发消息后：不再全量下载图谱（trace 里除 owner 外没有 stage=load 的记录查询）
```

**别忘了 nginx**：`chat-talk.conf` 里 upstream "chat" 解析不到会让 nginx 崩溃重启、掐断上传——修配置或启动那个容器。

## 五、nginx 反代到 /pygmalion 子路径

证书和 server 块你那边已经有了，**只要在这个域名对应的 server 里加一段 location**：

```nginx
location ^~ /pygmalion/ {
    # ★ 用 Docker 内置 DNS 动态解析，别在加载配置时把 IP 缓存死。
    #   否则容器一重建（IP 变了），nginx 还连旧 IP → 502，
    #   只能 nginx -s reload 救回来（实测踩过）。
    resolver 127.0.0.11 valid=30s ipv6=off;

    set $pygmalion_upstream pygmalion:8787;
    # 变量方式不会自动剥前缀，先 rewrite 再转发
    rewrite ^/pygmalion/(.*)$ /$1 break;
    proxy_pass http://$pygmalion_upstream;

    proxy_http_version 1.1;
    proxy_set_header Upgrade           $http_upgrade;
    proxy_set_header Connection        "upgrade";
    proxy_set_header Host              $http_host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering    off;
}
```

- 静态写法 `proxy_pass http://pygmalion:8787/` 会把 `/pygmalion/` 前缀剥掉；换成变量后
  nginx 不再做这个替换，所以上面**必须**有 `rewrite` 那行，否则后端会收到带前缀的路径而 404。
- `resolver 127.0.0.11` 是 Docker 容器网络的内置 DNS，每 30 秒重查一次：
  **容器重建后最多 30 秒自动恢复，不用 reload nginx**。
- 如果你的 nginx 不在容器里（宿主机直跑），把 resolver 换成宿主机 DNS（如 `resolver 127.0.0.53;`）。

| 按你环境改 | 说明 |
|---|---|
| `http://pygmalion:8787/` | 前提是容器和 nginx 在**同一个 docker 网络**（见下）；不同网络就写 `http://127.0.0.1:8791/` |

容器要接进 nginx 所在的网络，否则 nginx 启动时会报
`host not found in upstream "pygmalion"`：

```yaml
# docker-compose.yml
services:
  pygmalion:
    container_name: pygmalion
    networks: [dnmp]

networks:
  dnmp:
    external: true
    name: dnmp_default      # 换成 nginx 实际所在的网络
```

查网络名：

```bash
docker inspect nginx --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}'
```

`proxy_buffering off` 别去掉：前端是 1 秒轮询，nginx 默认把响应攒着发，
表现就是"她明明回了，界面要等好几秒才出现"。

> 前端已经改成相对路径（`api/...`），所以挂子路径也能正常工作，不用再配 base。

---

## 六、备份

应用数据与记忆库（独立 SurrealDB 服务）都落在宿主机 `data/`，其中 `data/memory-surreal/` 是长期记忆。**物理备份在宿主机停应用和数据库后进行**，不能热拷 SurrealKV 文件。

```bash
# 还须停止其他 CLI/worker；备份文件放仓库外并限制权限
(
  set -eu
  docker compose stop pygmalion surrealdb
  BACKUP="../pygmalion-full-$(date +%Y%m%d-%H%M%S).tgz"
  sudo sh -c 'umask 077; tar czf "$1" data .local-memory' sh "$BACKUP"
  # 仅备份成功后启动；失败会保留停机状态供检查
  docker compose up -d
)
```

保留文件属主/权限，在停服务状态下恢复，并用原凭据、同版本数据库验证后再开放写入。不能把运行中的 SurrealKV 目录直接复制走。下面是另一种按 owner 的**逻辑快照**，不是上面完整物理备份的替代品：

```bash
# 一致切点：先停止所有应用 writer，让数据库继续运行
docker compose stop pygmalion
# 导出所选 owner 的完整记忆快照，并备份聊天记录/注册表和脚本列出的状态文件
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types scripts/data-backup.ts --persona=virgo
# 核对备份成功后再启动
docker compose up -d pygmalion
```

逻辑快照中多个 owner 要分别备份，上传附件也须另存；上面的停库物理备份则包含整个宿主机 `data/` 与数据库凭据。所有备份应存到受保护的另一位置，不能只留在同一磁盘。已有快照导出不等于自动恢复工具；恢复演练、跨存储一致性和回滚限制见[迁移指南](<memory-surreal-migration.md#5-备份与维护>)。

---

## 没有域名怎么办

两个选择：

1. **Cloudflare 命名隧道**（比临时的 trycloudflare 稳）
   需要 Cloudflare 账号 + 一个域名托管在里面。建好隧道后地址固定，重启不变。
   ```bash
   cloudflared tunnel create pygmalion
   cloudflared tunnel route dns pygmalion chat.你的域名
   cloudflared tunnel run --url http://127.0.0.1:8791 pygmalion
   ```

2. **直接用 IP + 端口**（不推荐）
   令牌会在网络上明文传输。只在临时试用、且你确定没有别人能嗅探时用。

---

## 排障

| 现象 | 检查 |
|---|---|
| 一直跳登录页 | 用户名密码不对；`docker compose logs` 看有没有报限速 |
| 登录后立刻又掉 | cookie 没存住 —— 检查 nginx 的 server_name 和访问的域名是否一致 |
| 想强制所有人重新登录 | 删 `data/auth/sessions.json` 后重启 |
| 页面能开但没回复 | `docker compose logs`，现在失败会打日志也会显示在界面上 |
| 发了很多条她都没回 | 按钮不再锁：她回上一条时也能继续发，消息会排队逐条回应；持续没回应看日志 |
| 数据没了 | 检查 `data/` 有没有挂进去（`docker compose exec pygmalion ls /data`） |

---

## 人格协议 v0.3 升级（耶稣/让德雷 换新包，2026-12-26）

新包由 yanshi v0.3 重建（动机/外在/策略等必需接口 + 协议版本 0.3.0），旧包（0.2.0）**导入器直接拒绝**。升级 = 显式 wipe + 重导：

```bash
cd /www/ubuntu/pygmalion && git pull && docker compose restart pygmalion

# 1) wipe（清注册表 + 删目录 + 清远端记忆，revision 归零）
docker compose exec -T pygmalion node --experimental-strip-types scripts/persona-import.ts wipe 耶稣 --yes
docker compose exec -T pygmalion node --experimental-strip-types scripts/persona-import.ts wipe 让德雷 --yes

# 2) 上传新包（网页 设置→像→导入），或 CLI：
docker compose exec -T pygmalion node --experimental-strip-types scripts/persona-import.ts import /tmp/耶稣.persona.tgz --yes
docker compose exec -T pygmalion node --experimental-strip-types scripts/persona-import.ts import /tmp/让德雷.persona.tgz --yes

# 3) 重启生效
docker compose restart pygmalion
```

- 新包 tgz 在 yanshi 仓 `outputs/`（yanshi 重跑 `pnpm re-persona` 后 `pnpm pack` 生成）；
- 聊天记录（chatlog SQLite）不受 wipe 影响——wipe 只动人格目录与人格记忆；
- 验收：`data/personas/耶稣/persona.md` 开头有「## 动机」节；发消息能想起旧事。

---

## 依赖变更时的升级（2026-12-28：franc-min 语言识别）

新增 npm 依赖后**必须重建镜像**（restart 不够；node_modules 在镜像里）：

```bash
cd /www/ubuntu/pygmalion && git pull
docker compose build pygmalion
docker compose up -d pygmalion
```

- node_modules 已改为**具名卷** `pygmalion-node-modules`：首次 up 会从新镜像重建，旧的匿名卷自动弃用；
- 之后如果只改依赖不改 Dockerfile，可以省一次 build：
  `docker compose run --rm pygmalion sh -c 'corepack enable && pnpm install --prod --frozen-lockfile'` 再 restart；
- 判据：`docker compose exec -T pygmalion sh -c 'ls /app/node_modules/franc-min'` 有输出。

---

## 服务器导入铁律（2026-12-28 补）

- **导入期间必须停掉应用**：运行中的 pygmalion 有主动搭话/浏览定时器 + 嵌入回填自续循环，
  都在写 SurrealDB；与导入并发 = 双写流内存尖峰（这次服务器库被压崩的直接嫌疑）。
  导入用一次性容器跑（应用停着也能 exec 不了，要用 run）：

```bash
cd /www/ubuntu/pygmalion && git pull
docker compose stop pygmalion
docker compose run --rm -e PYGMALION_MEMORY_BULK_BATCH=100 pygmalion   node --experimental-strip-types scripts/persona-import.ts wipe 耶稣 --yes
docker compose run --rm -e PYGMALION_MEMORY_BULK_BATCH=100 pygmalion   node --experimental-strip-types scripts/persona-import.ts import /app/deploy/persona-upgrade/耶稣.persona.tgz --yes
docker compose start pygmalion
```

- 批量写审计结论：导入是分批的（500 条语句/RPC，`PYGMALION_MEMORY_BULK_BATCH` 50–500 可调）；
  低内存机器固定用 100。向量回填每 RPC 32 条（≈1MB）。
