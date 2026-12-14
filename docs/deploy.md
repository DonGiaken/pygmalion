# 部署到服务器

> 目标：**不依赖你家里那台 Mac**，服务跑在服务器上，手机随时能开。
>
> 部分依赖（sharp，图像要素裁剪）在镜像里安装，构建时需要能访问 npm 源；
> 运行时代码仍然零构建步骤（Node 直接跑 TypeScript）。

---

## 需要什么

| 项 | 要求 |
|---|---|
| 服务器 | 同时运行 Node 和本机 SurrealDB；建议从 2GB 内存起评估，实际容量/负载需实测（不跑模型） |
| 系统 | 任意 Linux（有 Docker 就行） |
| 域名 | 强烈建议有。没有的话见最后「没有域名」 |
| DeepSeek key | 手机和服务器都要能出网 |

> 模型名以 [官方文档](https://api-docs.deepseek.com/zh-cn/) 为准：
> `deepseek-flash`（快、便宜，对话够用）或 `deepseek-v4-pro`（更强、更贵）。
> V4 系默认开思考模式，本服务默认关掉（`LLM_THINKING=off`）——
> 实测回复一个"好"字要花 28 个 reasoning token，对聊天是纯负担。

---

## 一、准备数据

旧版数据在应用数据目录（人格、SQLite 记忆、聊天记录）。**首次迁移先把完整旧数据从 Mac 拷到服务器**；切换后长期记忆显式绑定在宿主机 `data/surrealdb/`，也在这个数据目录内；搬迁新部署须先停应用与数据库，再连同 `.local-memory/` 凭据一起完整复制，不能热拷数据库。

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

---

## 四、本机数据库与应用一起启动

**SurrealDB 就部署在这台服务器的 Docker 中，不需要云账号或手动 token。** 记忆通过 `./data/surrealdb:/data` 显式写到宿主机，SurrealKV 实际文件在 `data/surrealdb/memory/`，不使用 Docker 命名卷；数据库不发布宿主机端口，只接入与应用之间的私有 Docker 网络，不加入 nginx 共享网络。

先确保环境配置中的 `NGINX_NETWORK` 与 nginx 实际网络一致，再初始化本机随机数据库密码：

```bash
sh deploy/init-memory.sh       # 需要 openssl；生成凭据并准备 data/surrealdb/，不覆盖已有内容
```

**已有聊天记录：先重建记忆，再起应用。** 按[本机 Docker 重建步骤](<memory-surreal-migration.md#0-本机-docker服务器上直接用这一套>)停应用、备份、启动数据库，然后运行 `data-rebuild.ts --persona=virgo --yes --source-stopped`。直接写入应用使用的 owner，不需要旧记忆 SQLite、不需要 staging 或手工切换。重建会调用现有 LLM 评分和现有 embedding 接口；原来的 Qwen 配置不变。全新空白部署可直接启动：

```bash
docker compose up -d --build    # 自动起库、初始化 DB 级账号，再启动应用
docker compose logs -f pygmalion surrealdb
curl http://127.0.0.1:8791/healthz
```

初始化凭据在 `.local-memory/`，默认 owner+group 可读（0750/0640，非 world 可读），以兼容宿主机 docker 与 git 不是同一用户的情况；不再强制属主或 0700/0600，是否进一步收紧由运维自行决定。不要公开或提交；应用只拿数据库级账号，不拿数据库 root 密码，也不需要维护短期登录 token。再次执行初始化只验证复用旧凭据；缺失/损坏时会拒绝，不自动覆盖已有数据库密码。

**宿主机目录 `data/surrealdb/` 就是数据库，不能删除。** 容器重建、删除命名卷或 `down -v` 不删除这个绑定目录。Linux 上目录由数据库 UID/GID `65532:65532` 持有、权限 0700，查看和备份通常需要 sudo/root；只设置目录本身，不递归改历史文件或其他应用数据。应用容器看不到底层数据库文件，只通过 RPC 访问。若已运行上一版命名卷方案，必须先按[旧卷转移步骤](<memory-surreal-migration.md#从上一版命名卷转移仅已运行过旧-compose-时需要>)把数据复制过来，不能直接起空目录。

看到 `{"ok":true,...}` 就成了。

> ★ 2026-12-09 起有运行时依赖（sharp，要素裁剪）：它在**镜像**里安装
> （linuxmusl 预编译，构建时需要联网），compose 用匿名卷 `/app/node_modules`
> 防止被全目录挂载盖掉。改 src/prompts/persona 仍不用 rebuild；改了依赖才要
> `docker compose up -d --build`。
>
> compose 只把端口绑在 `127.0.0.1:8791`，公网直连打不到 —— 由下面的 nginx 对外提供 HTTPS。

---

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

应用数据与数据库底层文件都落在宿主机 `data/`，其中 `data/surrealdb/` 是长期记忆。凭据另在 `.local-memory/`。**物理备份在宿主机停库后进行**；应用容器为了隔离权限，看不到底层数据库文件。

```bash
# 还须停止其他 CLI/worker；备份文件放仓库外并限制权限
(
  set -eu
  docker compose stop pygmalion surrealdb
  BACKUP="../pygmalion-full-$(date +%Y%m%d-%H%M%S).tgz"
  sudo sh -c 'umask 077; tar czf "$1" data .local-memory' sh "$BACKUP"
  # 仅备份成功后启动；失败会保留停机状态供检查
  docker compose up -d pygmalion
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

逻辑快照中多个 owner 要分别备份，上传附件也须另存；上面的停库物理备份则包含整个宿主机 `data/` 与数据库凭据。所有备份应存到受保护的另一位置，不能只留在同一磁盘。已有快照导出不等于自动恢复工具；恢复演练、跨存储一致性和回滚限制见[迁移指南](<memory-surreal-migration.md#7-备份与维护变化>)。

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
