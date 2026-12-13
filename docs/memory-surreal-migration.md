# 记忆主库切换到 SurrealDB

## 0. 本机 Docker：服务器上直接用这一套

**无需 SurrealDB 云账号，无需手动 token。** [Compose](<../docker-compose.yml>) 在同一台服务器启动 SurrealDB 4.0.2，通过 `./data/surrealdb:/data` 把记忆写入宿主机可见目录（实际文件在 `data/surrealdb/memory/`），不使用 Docker 命名卷；数据库只接入私有内部网络，不发布任何宿主机端口、不接入 nginx 网络。应用使用初始化时生成的数据库级账号密码，不依赖短期登录 token。

**已启动过上一版 `surreal-memory` 命名卷方案的，先看本节末尾的转移步骤，不要直接启动一个空目录。**

已有 SQLite Docker 部署，在项目目录执行（示例为 `virgo`；源路径和 owner 必须对应实际记忆目录）：

```bash
# 1. 生成本机随机凭据并准备宿主机 data/surrealdb/；重复执行不覆盖旧内容
sh deploy/init-memory.sh

# 2. 停止旧应用；其他 CLI/worker/旧投影 writer 也必须停止
# 此时不要启动新版本应用，否则空目标会触发旧记忆保护
# 如当前用 systemd/pm2 等部署，改用对应的停服务命令
docker compose stop pygmalion surrealdb

# 3. 停写/停库后备份完整目录，包含 WAL/shm；备份放在仓库外
# Linux 上数据库目录归 UID 65532，备份使用 sudo（已是 root 时可省略）
sudo cp -a data "../pygmalion-data-backup-$(date +%Y%m%d-%H%M%S)"

# 4. 只起本机数据库及账号初始化，不启动应用
docker compose up -d memory-init
docker compose build pygmalion

# 5. 预检（--no-deps 避免连带启动服务，CLI 默认不连接数据库）
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types scripts/migrate-memory-surreal.ts \
  --source data/personas/virgo/memory/memories.sqlite3 \
  --store-id personas/virgo/memory

# 6. 预检通过后导入；不要跳过上面的停写/备份
docker compose run --rm pygmalion \
  node --no-warnings --experimental-strip-types scripts/migrate-memory-surreal.ts \
  --source data/personas/virgo/memory/memories.sqlite3 \
  --store-id personas/virgo/memory --apply --source-stopped

# 7. 看到 applied，再启动新应用；每个实际记忆 owner 都要分别迁移
docker compose up -d pygmalion
```

全新空白部署不需要迁移，只需生成凭据后 `docker compose up -d --build`。仍需原有应用配置（LLM、Web 登录、`NGINX_NETWORK`），但不用填写任何 Surreal token。主机不需要安装 Node/pnpm；凭据初始化需要 `sh`、`openssl` 和常规 POSIX 工具。

- `.local-memory/` 保存随机凭据，权限为目录 0700/文件 0600，已排除 Git 与镜像构建；请在受保护的位置备份，不删除重建来“重置密码”。应用不会获得 root 凭据，初始化只创建缺失账号，不覆盖已有账号。
- 数据库显式绑定宿主机 `./data/surrealdb` 到容器 `/data`。初始化脚本创建目录并拒绝符号链接；Compose 禁止静默创建缺失的绑定路径。启动时只调整此目录本身为数据库 UID/GID `65532:65532`、权限 0700，不递归修改已有文件，也不改其他应用数据目录。
- 容器重启、重建甚至 `down -v` 都不会删除宿主机绑定目录；但手动删目录仍会丢库。相同部署目录改 Compose 项目名不会换数据库；**不要用多个项目同时打开同一数据库目录**。更换部署目录仍须迁移文件。
- 物理备份须先停应用和数据库，再从宿主机完整复制 `data/` 与 `.local-memory/`；Linux 上通常需要 sudo/root。应用容器内的数据库底层目录已被遮蔽，不能从应用容器打包它。主机损坏仍会丢数据，备份必须另存。
- 直接在宿主机跑 `pnpm web` 不会自动连接这个未发布端口的数据库；本方案的应用、迁移和维护均通过 Compose 执行。

### 从上一版命名卷转移（仅已运行过旧 Compose 时需要）

上一版数据仍在 Docker 命名卷（通常 `<旧项目名>_surreal-memory`），修改挂载不会自动搬数据。**保留原来的 `.local-memory/` 凭据，停止全部 writer 和数据库，确认旧卷名后再复制到空目录；不要删除旧卷或重建密码。** 下列操作不需要重新跑 SQLite 导入：

```bash
# 先列出并人工确认旧卷名；不要猜、不要使用 volume prune
docker volume ls --filter name=surreal-memory
```

```bash
# 在项目目录执行。整个过程失败即停止；旧卷只读且保留。
(
  set -eu
  OLD_VOLUME='填入你确认的旧卷名'
  docker volume inspect "${OLD_VOLUME:?}" >/dev/null
  docker compose stop pygmalion surrealdb
  # 其他 CLI/worker 也必须停；不要让旧 Compose 项目还在使用此卷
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

启动后核对原有记忆，再决定旧卷的长期保留策略。复制中途失败会保留部分目标文件，不能跳过空目录检查强行覆盖；先核对两边状态。切换后新增写入只在宿主机目录中，旧卷不能作为无损直接回滚目标。

## 1. 已实现的边界

本轮是用户明确要求的**记忆系统存储替换**，不是把旧投影改个名字：

- SurrealDB 4.x 是唯一记忆权威存储；运行时不打开旧 SQLite 记忆库，不保留 outbox、双写或生产内存回退。
- 表征（含向量/元信息）、来源 evidence、episode、binding、typed relation、激活 ledger、联想 link 全部持久化到 SurrealDB。
- **聊天记录与人格注册表仍是 SQLite**；情绪、印象、叙事、最近对话窗口、上传文件等本地文件不在本轮替换范围。
- scope、观察者、主体、reported/observed/inferred/generated 边界保持；存储升级不授权猜测旧记忆归属、不代表完整多联系人隔离或新的多感官模型实现。
- 没有运行真实数据迁移、重嵌入或修改部署凭证。

实现入口：[仓储契约](<../src/memory/repository.ts>)、[SurrealDB 适配器](<../src/memory/surreal.ts>)、[领域存储](<../src/memory.ts>)、[迁移实现](<../src/memory/migrate.ts>)、[迁移 CLI](<../scripts/migrate-memory-surreal.ts>)。

## 2. 部署配置与数据位置

本机 Compose 已自动配置。**仅自行部署或宿主机直连**需要手填以下连接项，见[环境模板](<../.env.example>)；认证选择数据库级 USER/PASSWORD 或 TOKEN，不能同时设置：

```dotenv
PYGMALION_MEMORY_SURREAL_URL=http://127.0.0.1:8000
PYGMALION_MEMORY_SURREAL_NS=pygmalion
PYGMALION_MEMORY_SURREAL_DB=memory
PYGMALION_MEMORY_SURREAL_USER=pygmalion_memory
PYGMALION_MEMORY_SURREAL_PASSWORD=<database-user-password>
# 或使用 PYGMALION_MEMORY_SURREAL_TOKEN，删除上面两项
```

- 实测版本为 **SurrealDB 4.0.2 HTTP `/rpc`**；不要把这当作已兼容其他 4.x 或 2.x/3.x，升级服务版本应重跑集成验证。
- 本机 loopback 可用 HTTP，其他地址默认必须 HTTPS。唯一额外例外是 Compose 显式设置 `PYGMALION_MEMORY_SURREAL_DOCKER_LOCAL=1` 后允许精确的 `http://surrealdb:8000`（或 `/rpc`）私有服务地址；不是对任意内网/公网 HTTP 放行。禁止 URL 内凭证、查询串、片段和重定向。容器中的 `127.0.0.1` 指容器本身。
- namespace/database 标识限 ASCII 字母、数字、下划线、点和连字符。每次 RPC 明确选择目标库，避免认证会话丢失 header 作用域。
- 本机部署由一次性初始化容器准备 namespace/database 和数据库级 OWNER 账号，应用以 Basic 认证，每次请求明确认证作用域，不需要登录 token 续期。它只能管理目标库；数据库 root 凭据仅给数据库和初始化容器。自行部署也应创建数据库级账号，不把 root 密码给应用。
- 适配器幂等初始化专用表，账号或 token 需要目标库的定义表和读写权限；表不设为匿名公开。TOKEN 模式仍不自动刷新令牌。
- 表征、向量、来源及参与者 ID 发往配置的服务；默认 Compose 目标在本机。自行改成远程服务后不能再宣称数据库数据只在本机。LLM/embedding 外部请求是否出机仍由各自配置决定。
- 每个记忆 owner 的 ID 是记忆目录相对 `PYGMALION_DATA_DIR` 的路径，例如 `personas/alice/memory`。整体搬迁数据根不会换 owner；改相对路径会换 owner。Web 中多个 persona 共用 avatar 的物理记忆目录，迁移应按实际目录/owner，而非盲目按 persona 列表重复导入。
- 物理表使用 `pyg_memory_v1_*` 前缀，含 owner/revision 和 operation receipt。旧可选投影的 `memory_*` 表不是新主库；新代码不会使用或删除它们。

没有配置或连接失败会明确报错；已有旧记忆文件而目标 owner 为空时，正常启动会拒绝并提示显式迁移，不会偷偷上传或把旧库当备用读源。

## 3. 事务、异步和故障语义

一次领域修改在隔离草稿上计算；表征、图、激活和 owner 版本在**同一 SurrealDB 事务**提交，收到匹配的持久回执后才发布内存快照。

- `load/refresh` 异步取得一致快照；纯检索和 prompt 组装只读已提交快照，不隐式强化或写向量。
- 写操作均返回 Promise；`Session.ready()` 等待初始加载，发送/浏览/图片/遗忘入口等待对应写入。后台生成记忆的失败由 `flush/shutdown` 暴露，不能报告“本地已经保存”。
- 同 owner 并发写以 revision CAS 冲突保护；冲突刷新并拒绝原操作，不自动重算或吞掉冲突。独立会话在回合/查询边界显式刷新。
- 每笔提交有唯一 operation ID 和内容摘要。显式重放完全相同操作可取回原回执；相同 ID 的不同内容被拒绝。
- 超时、断线、ACK 丢失是**结果未知**，不是“数据库肯定没写”。实例停止后续写入，必须先刷新/对账；CAS 保证晚到旧请求不能覆盖已提交的新版本。高层不自动重发未知请求。
- 这不是端到端 exactly-once 传输。会话遇到后台持久化失败后保留失败状态，需要检查数据库并重建/重新加载会话；不要把已有生成回复误当作记忆已保存。

可选 `PYGMALION_MEMORY_SURREAL_TIMEOUT_MS` 为请求超时毫秒，默认 10000、有效范围 1..120000；延长等待不是未知提交可重试的保证。[官方 RPC 文档](https://surrealdb.com/docs/reference/protocols/rpc-protocol)列出请求体限制；大库还需检查服务器 `SURREAL_HTTP_MAX_RPC_BODY_SIZE` 和代理限制，不能只调客户端超时。

目前检索仍在进程内对完整已提交快照执行，尚未实现远端 ANN、分页加载、容量/延迟压测、receipt 回收、在线跨 owner 迁移或备份恢复自动化。原子整库迁移适合可装入内存、可在单笔事务/代理请求限制内处理的数据；超大库应先评估，不能靠删行分批绕过完整性校验。

## 4. 迁移前的准备

1. **停止所有旧版本 writer**，包括 Web/CLI、维护脚本、后台 worker 和旧投影发送进程。
2. 留好独立的一致性备份：SQLite 运行 WAL 时，只拷贝主文件不完整。应使用 SQLite 在线备份机制，或停服务后保留主文件及对应 WAL/shm。不能复制一个仍变化的主文件当备份。
3. 为每个实际记忆目录确定 portable owner。迁移复制出来的备份时，owner 仍须是应用的原相对目录，不能用备份文件路径推导。
4. 目标 owner 必须为空。使用与旧投影不同的新前缀仍不能替代停旧服务；未确认旧投影请求还需完成/隔离。
5. 当前脚本支持具有 `memories` 表的旧 SQLite 格式（含历史缺失可选列）；**不直接支持仅有 `facts.jsonl` 的更早格式**。这种源会明确拒绝，不能把空导入当成功。应另行审阅转换方案，或用旧版本在隔离副本上转换后再迁移。

迁移器只读取明确指定的 SQLite 源，不枚举相邻目录，不加载部署环境文件，不调用 LLM/embedding，不改名、不删除、不 checkpoint 旧库。

## 5. 先离线 dry-run

```bash
pnpm memory:migrate \
  --source /absolute/consistent-backup/memories.sqlite3 \
  --store-id personas/alice/memory
```

默认 dry-run **不需要 SurrealDB 配置，也不连接目标库**。它不是目标权限/连通性检查。报告包含：

- 各逻辑表行数；包括归档、旧修订、图像和激活，不只迁活跃事实。
- owner hash、每条记录 ID hash/内容 hash、整体内容 hash；不打印记忆正文、原始 ID 或向量。
- 旧字段缺失时应用的显式兼容默认值：如 stability 依据重要性取 7/30/90 天，历史 group/meta/strengthAt 等按旧契约补 null。
- 旧 outbox/guard 的数量和需人工处理的警告；这些是旧传输状态，不是记忆领域数据，不导入也不清空。

错误类型、损坏 JSON、非法/非有限向量、缺失必需列、悬空关系或不一致图字段都会拒绝，不静默跳过。时间仍是原 epoch 秒；保留原 ID、原版本、向量值与模型标识，**不重算、不改归属、不把旧事件时间改成迁移时间**。

## 6. 显式导入与核对

连接与认证由外部环境提供。本机 Docker 请使用第 0 节命令，Compose 会注入；CLI 自身不自动读环境文件。自行部署选择自己的环境文件时，可显式由 Node 加载：

```bash
# 先自行审阅配置和 dry-run 报告；此命令只在你决定切换后运行。
node --env-file=.env --experimental-strip-types scripts/migrate-memory-surreal.ts \
  --source /absolute/consistent-backup/memories.sqlite3 \
  --store-id personas/alice/memory \
  --apply --source-stopped
```

`--source-stopped` 是操作人确认，不是脚本能够证明没有其他机器在写。如果旧 `memory_projection_guard` 非空，还要在真正隔离/完成旧远端请求后加 `--projection-fenced`；不能为了通过检查直接勾选或删 guard。

导入行为：

1. 读取一致源快照并完整校验；源只读。
2. 检查目标 owner 为空；非空、不匹配或身份不符直接拒绝，不覆盖。
3. 单事务提交所有领域记录，expected revision 固定为 0，写持久迁移回执。
4. 重新读取目标，核对 owner、revision、条数和全量规范化内容 hash。
5. 同一源重跑只有在内容、目标状态和原迁移回执都吻合时返回 `verified-rerun`。仅有“看起来一样的数据”但没有本次迁移回执不算成功；应用启动后目标发生变化，也会拒绝按空库导入。

若出现超时/断线：不要更换 owner、删目标或盲目改源。保留原源和输出，先核对目标；完全相同的命令可依原操作回执确认是否已提交。改变源内容不能覆盖先前导入。

成功后保留源备份，再启动新应用并做人工抽查。回滚意味着停止新 writer、保存新增的 SurrealDB 状态后恢复旧版本与旧备份；**旧 SQLite 不含切换后的新增记忆，不能无损直接切回**。本脚本不是反向迁移工具。

## 7. 备份与维护变化

记忆检查、向量检查、校准、审计和备份的 pnpm 命令会加载项目可选的环境文件（已导出的环境变量优先），以使用与应用相同的连接配置。它们是面向配置目标的维护命令，不是隔离测试。**迁移 CLI 保持例外：不自动加载环境文件，dry-run 无目标连接。**

- `pnpm data:backup` 导出所选 owner 带 schema/owner/revision/records 的完整 SurrealDB 快照；聊天记录和注册表仍做一致 SQLite 备份，同时复制脚本列出的本地状态文件。不是只备份“当前可见事实”，也不是所有 owner/所有上传附件的全站备份。
- 多个存储之间没有分布式一致性事务。要获得可恢复的整体切点，应暂停 writer；物理备份还须停止数据库，再从宿主机备份完整 `data/`（包含 `data/surrealdb/`）和 `.local-memory/`。不能热拷 SurrealKV 文件，也不能从已遮蔽底层目录的应用容器打包物理库；命令见[部署备份说明](<deploy.md#六备份>)。生产应演练恢复流程。
- 诊断和向量检查脚本直接读取仓储快照，不再打开记忆 SQLite，也不触发编码服务。迁移保留原向量；正常应用加载后的缺失向量补算仍遵循原 embedding 配置，和迁移本身分离。
- `data:rebuild --persona=SOURCE --target=NEW_STAGING_ID` 重放到独立空 staging owner。拒绝原地清库、`--fresh` 和覆盖非空目标；`--resume` 仅接受匹配源摘要/owner/revision 的检查点。它是基于聊天重抽取，**不是历史记忆无损迁移**。
- 无自动恢复 CLI；备份可读不等于已完成灾难恢复演练。

## 8. 验证

```bash
pnpm typecheck
pnpm test:memory
# 显式选择：需要本机 Docker，固定版本镜像、容器内部临时持久存储，无主机挂载。
pnpm test:memory:integration
# 显式选择：复制真实 Compose 拓扑到临时项目，随机凭据/合成数据/临时宿主机目录
pnpm test:memory:local-integration
```

[隔离回归入口](<../scripts/test-memory-suite.ts>) 对各套件使用独立进程、空环境文件、清空继承凭证。普通 `PYGMALION_TEST=1` 只使用共享进程内仓储替身，不连接服务、也不保证跨 OS 进程持久性。测试包含来源/绑定/激活、向量异步失败、草稿可见性、并发 CAS、未知 ACK、迁移/只读 WAL、会话失败传播与纯 prompt。

[真实服务集成入口](<../scripts/test-memory-integration.ts>) 仅访问自己创建的 loopback Docker 容器：固定 SurrealDB 4.0.2、随机测试凭证、无主机数据挂载、子进程清空应用配置、合成 SQLite 源，结束删除该容器与临时目录。不连接已有实例、不读取真实数据。本轮已通过：真实 RPC、原生关系/联想边、首次与已有 owner 并发 CAS、原子失败回滚、服务已提交后丢 ACK 与精确重放、SQLite 迁移与回读、UUID/日期样式文本及 Float32 含负零保真。还实际重启了容器内数据库服务，确认图、向量、记录与迁移回执保留。这仍不能替代生产权限、备份恢复、网络分区/崩溃恢复/负载测试。

[本机部署集成入口](<../scripts/test-memory-local-integration.ts>) 从实际 Compose 定义构造独立临时项目，保留数据库/初始化/私有网络/应用凭据与挂载配置，不启动真实 LLM 应用。只使用随机测试凭据、合成 SQLite、临时宿主机绑定目录；检查运行中容器的实际 bind 类型和源路径、宿主机目录中的数据库文件，验证数据库级 Basic 权限、root 凭据及底层数据库文件不进入应用、迁移及回读，以及整套 `down --volumes` 后重建并重复初始化的数据持久性。数据库无发布端口，清理仅针对本次随机项目标签资源及已验证的临时目录。普通隔离套件还覆盖凭据生成幂等、权限/符号链接拒绝、认证配置和初始化失败不自动重试查询。

[旧 smoke 入口](<../scripts/smoke-test.sh>) 已改为安全兼容包装器。旧的直接 SQL 修改记忆、重启后检查测试库的整套 HTTP 冒烟不再适用；不能把新包装器通过说成原来的完整 HTTP E2E 覆盖。
