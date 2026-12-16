# 本机 SurrealDB 与聊天记录重建

## 0. 本机 Docker：服务器上直接用这一套

**不需要迁移旧记忆 SQLite。** 现有聊天记录是重建来源，逐条重新记入 SurrealDB。聊天记录库本身仍是 SQLite；读取原始聊天不是搬运旧记忆库。

[Compose](<../docker-compose.yml>) 在同一台服务器启动 SurrealDB 4.0.2，不需要云账号或手填 token。挂载是 `./data/surrealdb:/data`，实际数据库文件在宿主机 `data/surrealdb/memory/`，不是命名卷。数据库不发布端口，仅与应用通过私有网络通信。

### 服务器命令

在已更新代码的项目目录执行。示例人格为 `virgo`，沿用原有环境配置，**Qwen embedding 的型号、接口和 key 不需要改**。其他 CLI/worker 也须停止。SSH 不稳定时在 `tmux` 等持久终端运行重建，不要反复并发启动。

```bash
# 1. 初始化目录与凭据、停应用/库、备份、启动数据库（失败即停止）
(
  set -eu
  sh deploy/init-memory.sh
  docker compose stop pygmalion surrealdb
  BACKUP="../pygmalion-before-rebuild-$(date +%Y%m%d-%H%M%S).tgz"
  sudo sh -c 'umask 077; tar czf "$1" data .env .local-memory' sh "$BACKUP"
  docker compose up -d memory-init
  docker compose build pygmalion
)

# 2. 只读预检：只检查聊天记录，不连接模型或目标数据库
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types scripts/data-rebuild.ts --persona=virgo

# 3. 正式重建：逐条保存、评分、编码，打印进度
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types scripts/data-rebuild.ts \
  --persona=virgo --yes --source-stopped

# 4. 确认重建完成，核对输出中的评分降级数量，再启动应用
docker compose up -d pygmalion
docker compose logs --tail=100 pygmalion
```

- 全新空白部署不用重建，初始化后直接 `docker compose up -d --build`。
- 直接写入应用使用的 `personas/virgo/memory` owner，不需要 staging、目录改名或手工切换。
- 多个像分别重建。若当前人格与记忆宿主（像）不同，显式传 `--persona=人格ID --avatar=像ID`，不要把其他人的聊天混入。
- 重跑同一条命令可以继续：已保存的消息按稳定消息 ID 去重，不重复评分，不刷新发生时间、不重复强化。无需查找或删除本地断点文件。
- `--limit=N` 只处理前 N 条符合条件的消息，适合先试小批；继续全量时去掉它。`--resume` 是幂等重跑的兼容别名，不是另一种写入模式。
- 不要并行运行重建与应用。`--source-stopped` 是操作人的确认，不是脚本可以证明其他进程已经停止。
- 实际重建会向已配置的 LLM/embedding 接口发送聊天内容并产生用量；预检不会。原始聊天和旧记忆文件均不改写。

## 1. 每条消息都记住，模型只评定强度

实时对话与历史重建共用[消息记忆入口](<../src/conversation-memory.ts>)：

1. 先保存消息原文、说话者、会话、原时间和消息 ID，形成可检索的 episodic 记忆。寒暄、问题、低价值细节不再由模型决定是否保留。
2. 再让模型给初始 `strength` 评分。强度有正数下限；低分表示较难想起，不是“不保存”。
3. 模型失败或响应不合法时保留已保存的消息和默认强度，并报告降级。数据库失败则明确报错，不能声称已经记住。
4. 后续仍使用已有时间衰减、显式回忆强化和检索机制；模型的初始评分不覆盖之后的回忆强化。归档不删除原始聊天。

用户说过什么与事实是否真实是两回事：用户消息保留 reported 来源，助手消息保留 generated 来源，不能把助手编写的内容升格为用户事实。助手消息在实际发送时记入，不把未发送的草稿记成对话。

重建选择人格/像参与的会话，保留会话作用域；排除已删除消息、空消息、system/event、系统发送者，以及镜像功能的独立会话（镜像在实时路径不写人格记忆）。聊天记录中的图片/文件保留可见文本或附件引用，**不自动重新识别所有附件**；不能宣称只靠附件路径恢复了原有全部视觉概念。聊天库缺失、删掉的原文以及只存在于旧记忆库的数据不会凭空补齐。

原 embedding 逻辑不变：使用 `EMBED_BASE_URL`、`EMBED_API_KEY`、`EMBED_MODEL`；数据库更换不要求换 Qwen。新重建记忆需要重新计算向量，不复制旧记忆库里的向量。缺少完整 embedding 配置时仍会走原有本地兜底，不能把兜底效果当成 Qwen。

## 2. 重建的资源与故障边界

[重建入口](<../scripts/data-rebuild.ts>) 默认只读预检，不加载部署环境文件、不初始化目标库。宿主机直接写入时显式加载配置：

```bash
# 宿主机仅适用于已另行配置可直连数据库的环境；本机 Compose 推荐上一节命令
node --env-file=.env --experimental-strip-types scripts/data-rebuild.ts \
  --persona=virgo --yes --source-stopped
```

- 聊天读取按 rowid 分页，在只读事务及固定水位内遍历，不把整个历史 `.all()` 到数组里，不做整库原子导入。
- 按消息串行处理，模型请求前有进度，等待后台编码落盘后再推进，避免无界堆积 embedding 任务。
- 模型评分失败不会删除原文或阻塞后续消息；最终打印降级数量。已保存消息重跑不再评分，包括中断时保留默认强度的消息。
- 数据库提交失败/结果未知时停止。先检查服务，再重跑；不清库、不删聊天、不盲目重复未知提交。
- 已有 SurrealDB 其他记忆不会被清空；重建只保证新消息身份去重，不把旧语义事实自动合并为新消息。
- **仍不是无限容量方案**：当前 MemoryStore 会加载该 owner 的完整记忆快照，在进程内检索；大库仍需观察内存和延迟。分页读取聊天、逐条提交并不等于整个系统常量内存。
- 此流程重建的是记忆，不重放历史情绪变化，不把历史事件时间改成今天。

## 3. 数据库配置与持久化

本机 Compose 自动注入数据库级账号密码；应用没有数据库 root 凭据。`.local-memory/` 凭据默认 owner+group 可读（0750/0640，非 world 可读），以兼容宿主机 docker 与 git 不同用户；不再强制 0700/0600 或属主，请自行按需收紧。请与数据库一起保护，不要删除它来“重置密码”。初始化只创建缺失账号，不覆盖已有账号。

宿主机目录由[初始化脚本](<../deploy/init-memory.sh>)准备，拒绝符号链接；Compose 禁止偷偷创建缺失路径。启动时只将数据库目录本身设置为 UID/GID `65532:65532`、权限 0700，不递归改其他数据。Linux 上查看/备份通常需要 sudo。

容器重建、`down -v` 不删除宿主机绑定目录，但手动删目录会丢库。不能同时让两个数据库实例打开同一目录。应用容器屏蔽底层数据库文件，仅通过 RPC 访问；物理备份要在宿主机做。

自行部署可用数据库级 USER/PASSWORD 或 TOKEN，不能同时设置，见[环境模板](<../.env.example>)。除 loopback 与 Compose 明确允许的精确服务 URL 外，连接要求 HTTPS；认证不自动刷新 token。实测服务版本是 4.0.2，不能推定兼容所有 SurrealDB 版本。

面向 2 核 2GB 服务器，[Compose](<../docker-compose.yml>) 已给各容器加 `mem_limit`（surrealdb 512MB、pygmalion 448MB 等），并把 SurrealKV 默认按宿主机内存自动放大的块缓存压到 64MiB、memtable 压到 32MiB（`SURREAL_SURREALKV_BLOCK_CACHE_CAPACITY` / `SURREAL_SURREALKV_MAX_MEMTABLE_SIZE`），同时把后台回收周期设为 1 小时（`SURREAL_RECLAIM_INTERVAL=1h`）以减少后台任务频繁推高内存。这些限制用于保证容器失控时不会把宿主机和 SSH 拖死；不要随意移除。

每个 owner 为实际记忆目录相对数据根的路径；移动数据根不变 owner，改相对目录则会换 owner。聊天记录和人格注册表仍为 SQLite，本轮只替换记忆主库。

### 从上一版命名卷转移（仅已运行过旧 Compose 时需要）

**上一版没有部署，跳过本节。** 已运行过命名卷且要保留其中 SurrealDB 数据时，保持原凭据，停所有 writer 和数据库，确认旧卷名后只读复制；不能直接启动空目录替代旧卷。

```bash
docker volume ls --filter name=surreal-memory
(
  set -eu
  OLD_VOLUME='填入你确认的旧卷名'
  docker volume inspect "${OLD_VOLUME:?}" >/dev/null
  docker compose stop pygmalion surrealdb
  sh deploy/init-memory.sh
  HOST_DATA="$(pwd -P)/data/surrealdb"
  docker run --rm --network none --user 0:0 \
    --mount "type=volume,source=${OLD_VOLUME:?},target=/from,readonly" \
    --mount "type=bind,source=${HOST_DATA:?},target=/to" \
    node:24-alpine sh -ec '
      test -d /from/memory
      test -z "$(ls -A /to)" || { echo "Target is not empty; refusing to overwrite." >&2; exit 1; }
      cp -a /from/. /to/
      chown 65532:65532 /to
      chmod 700 /to
    '
  docker compose up -d --build pygmalion
)
```

旧卷不删除；部分复制失败时不能跳过空目录检查。新写入只在新目录中，旧卷不是无损回滚目标。这不是旧记忆 SQLite 迁移。

## 7. 备份与维护变化

完整物理备份：停止应用/worker 和数据库，再从宿主机备份 `data/` 与 `.local-memory/`，另行保护应用环境配置。不能热拷 SurrealKV 文件，不能从已屏蔽底层文件的应用容器打包数据库。详见[部署备份说明](<deploy.md#六备份>)。

`pnpm data:backup` 是所选 owner 的逻辑快照加脚本列出的聊天/注册表/本地状态备份，不是全站附件和所有 owner 的替代备份。没有自动恢复 CLI，必须演练恢复；旧 SQLite 记忆不含新版本产生的记忆，不能直接无损回滚。

旧的 `memories.sqlite3` 导入工具已移除：当前只从聊天记录重建记忆，不读取、不迁移旧记忆库。

## 8. 验证与已知限制

```bash
pnpm typecheck
pnpm test:memory
# 显式选择：固定版本、一次性 Docker、合成数据，不连接真实部署
pnpm test:memory:integration
pnpm test:memory:local-integration
```

隔离套件清空继承凭证，不读取真实聊天、环境文件或调用真实模型。真实服务测试仅连接自身创建的容器。宿主机绑定目录测试验证整套 `down --volumes` 后重建仍保留数据，应用不能读写底层数据库文件。

仓储仍使用原子事务、revision CAS、持久回执以及 ACK 后才发布缓存；不自动重试未知写入。尚未实现远端 ANN、owner 分页加载、生产容量压测和自动灾难恢复。当前验证不能代替生产资源监控或备份恢复演练。
