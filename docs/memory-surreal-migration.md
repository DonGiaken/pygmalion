# SurrealDB 服务、手动访问与聊天重建

## 0. 记忆存储：独立 SurrealDB 服务

记忆主库是 **独立运行的 SurrealDB 4.1.0 服务器**（Compose 服务 `surrealdb`），
应用程序通过官方 `surrealdb` SDK 连接它。数据库不再嵌入 Node 进程，因此可以像普通
数据库一样用 SurrealQL、HTTP、Surrealist 或其他客户端直接访问；应用运行时也可以查。

- 宿主机持久化目录：`./data/memory-surreal`（容器内 `/data`，`surrealkv:/data`）。
  不是 Docker 命名卷；容器重建不会删它，但手动删目录会丢。
- 应用容器只通过数据库服务访问记忆，不直接读写底层数据文件。
- 聊天记录、人格注册表、联系人、网页账号仍使用 SQLite。
- 之前嵌入式 SurrealKV 写出的数据就在 `data/memory-surreal`，**4.1.0 服务可以直接
  读取，不需要迁移或重建**。旧的 `data/surrealdb` 不再使用。
- 数据目录一次只能被一个数据库进程打开；应用现在不再打开它，只有 `surrealdb` 服务打开。

## 1. 从嵌入式版本切换到独立服务

先停旧应用（否则它仍持有 SurrealKV 目录），备份，再启动服务：

```bash
cd /www/ubuntu/pygmalion
git pull

# 1. 停应用；此时数据库数据文件才能被新服务打开
docker compose stop pygmalion

# 2. 备份（建议；停应用后执行）
BACKUP="../pygmalion-before-standalone-$(date +%Y%m%d-%H%M%S).tgz"
sudo tar czf "$BACKUP" data .local-memory

# 3. 准备/校验凭据与数据目录
sh deploy/init-memory.sh

# 4. 启动 SurrealDB、初始化数据库级账号、启动应用
docker compose up -d --build
docker compose logs --tail=100 surrealdb pygmalion
curl -sS http://127.0.0.1:8791/healthz
```

`init-memory.sh` 会在 `.local-memory/root.env` 生成/校验 root 账号，在
`.local-memory/app.env` 生成/校验应用数据库账号；不会覆盖已有数据库密码。
`memory-volume-init` 会把 `data/memory-surreal` 整体交给数据库镜像使用的 UID 65532。

## 2. 手动访问线上数据库

数据库 HTTP 端口只发布到服务器 loopback `127.0.0.1:8000`。应用运行时也可以直接查，
**不需要停 pygmalion**。

### 在服务器上直接用 `surreal sql`

```bash
docker compose exec surrealdb /surreal sql \
  --endpoint http://127.0.0.1:8000 \
  --ns pygmalion --db memory \
  --hide-welcome --pretty
```

容器内已从 `.local-memory/root.env` 注入 `SURREAL_USER` / `SURREAL_PASS`，CLI 会读取；
进入交互界面后直接输入 SurrealQL，例如：

```sql
SELECT sourceId, data.text, data.source, data.importance, data.archivedAt
FROM pyg_memory_v1_trace LIMIT 20;
```

### 从笔记本连接（SSH 隧道）

```bash
# 在笔记本上保持这个隧道开着
ssh -L 8000:127.0.0.1:8000 <user>@giaken.life
```

然后在 Surrealist（或本机 `surreal sql`）中连接：

- Endpoint：`http://localhost:8000`
- Namespace：`pygmalion`
- Database：`memory`
- 用户名：`pygmalion_bootstrap`
- 密码：服务器上 `.local-memory/root.env` 的 `SURREAL_PASS`

服务器上查看密码（不要贴到聊天/日志）：

```bash
grep '^SURREAL_PASS=' .local-memory/root.env
```

本机有 `surreal` CLI 时：

```bash
surreal sql --endpoint http://localhost:8000 \
  --user pygmalion_bootstrap --pass '<上面的密码>' \
  --ns pygmalion --db memory
```

**不要把 `127.0.0.1:8000` 改成 `0.0.0.0:8000` 直接暴露公网。** 需要远程访问时用
SSH 隧道或额外加访问控制。应用使用的是另一个数据库级账号
（`pygmalion_memory`，在 `.local-memory/app.env`），不需要 root 密码。

### 只读脚本（可选）

也可以直接读应用当前已加载的快照（仍需数据库服务可访问，不需要停应用）：

```bash
docker compose exec -T pygmalion \
  node --no-warnings --experimental-strip-types scripts/memory-inspect.ts \
  --persona=virgo --filter=名字 --limit=200 --full
```

## 2.1 语义检索（recall）

`recall` 工具现在按语义检索 **SurrealDB 里的原始聊天记忆**，不再搜索 SQLite 关键词。
查询文本会用 `EMBED_MODEL` 生成查询向量，再通过 HNSW 索引对当前 scope 下的
`pyg_memory_v1_trace` 原始消息做 KNN；`beforeAt` 仍然保证不会翻到当前或未来轮次。
没有可用查询向量时直接报错并写日志，不做文本相似度降级。`recall` 只读，不会强化
记忆或改写数据库。

- 当前 `EMBED_MODEL` 必须是 Qwen3-VL-Embedding 才会使用 Qwen3-VL 向量；线上可查
  `docker compose exec -T pygmalion sh -lc 'echo "$EMBED_MODEL"'`。
- 文本记忆、图像记忆和 `recall` 查询共用同一个 embedding 空间。换模型后旧行的
  `embeddingModel` 不同，应用会在加载/写入时自动补算；补算完成前旧行不参与语义检索。

### 手动向量查询

SurrealDB 自身不调用 embedding API；先取得和记忆同模型的查询向量，再在 SQL 里算余弦。
在服务器上用应用的 `EMBED_*` 配置生成向量：

```bash
set -a; . ./.env; set +a
curl -sS "$EMBED_BASE_URL/embeddings" \
  -H "Authorization: Bearer $EMBED_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"'"$EMBED_MODEL"'","input":["他是不是说过自己失眠"]}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["data"][0]["embedding"])'
```

把输出的数组粘贴到 `surreal sql`：

```sql
LET $q = [这里粘贴查询向量];

SELECT sourceId, data.text, data.source, data.importance,
       vector::distance::knn() AS distance
FROM pyg_memory_v1_trace
WHERE storeId = 'personas/virgo/memory'
  AND data.embedding <|20, 40|> $q
  AND data.embeddingModel = 'Qwen/Qwen3-VL-Embedding-8B'
  AND data.archivedAt == NULL
ORDER BY distance ASC
LIMIT 20;
```

应用启动时会定义 HNSW 索引：

```sql
DEFINE INDEX IF NOT EXISTS trace_embedding_hnsw ON pyg_memory_v1_trace
  FIELDS data.embedding HNSW DIMENSION 4096 DIST COSINE TYPE F32 EFC 150 M 12 M0 24;
```

查询用 `<|K, EF|>` 做 KNN，`vector::distance::knn()` 读取索引距离；不再全表取回后逐条
算 cosine。不同模型/维度的向量不能混用，查询前先用
`SELECT data.embeddingModel, array::len(data.embedding), count() ... GROUP BY` 确认实际模型。

## 3. 每条消息都记住，模型只评定强度

实时对话与历史重建共用[消息记忆入口](<../src/conversation-memory.ts>)：

1. 先保存消息原文、说话者、会话、原时间和消息 ID，形成可检索的 episodic 记忆。
   寒暄、问题、低价值细节不再由模型决定是否保留。
2. 再让模型给初始 `strength` 评分。强度有正数下限；低分只是较难想起，不是“不保存”。
3. 模型失败或响应不合法时保留已保存消息和默认强度并报告降级；数据库写失败则明确报错。
4. 每条消息新写入后，立即以消息文本检索并写回相关记忆激活；之后继续走时间衰减与检索。归档不删除原始聊天。

用户消息是 reported，助手消息是 generated；助手消息在实际发送时记入，不把未发送草稿
记成对话。embedding 逻辑不变（`EMBED_BASE_URL`/`EMBED_API_KEY`/`EMBED_MODEL`，含 Qwen）。

## 4. 历史重建

```bash
# 只读预检（离线，不连模型/数据库）
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types scripts/data-rebuild.ts --persona=virgo

# 正式重建：先停应用，再写入（数据库服务保持运行即可）
docker compose stop pygmalion
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types scripts/data-rebuild.ts \
  --persona=virgo --yes --source-stopped
docker compose up -d pygmalion
```

重建按消息 ID 幂等去重，可重复运行；`--limit=N` 只处理前 N 条；`--avatar=ID` 用于
人格与记忆宿主（像）不同的情况。重建调用现有 LLM 评分和 embedding。评分失败保留
原文和默认强度；数据库提交失败则停止，修复后原命令重跑。重建只写原文和强度，
**不会重新跑事实提炼**；已有的语义事实不会被删除或转换。

### 4.1 旧 memories.sqlite3 一次性迁移

旧 `memories.sqlite3` 运行时已经不再被读取；如果部署上还留着旧文件，先停应用，
用脚本把所有 trace/evidence/episode/binding/relation/activation/link 记录迁入 SurrealDB：

```bash
docker compose stop pygmalion
docker compose run --rm --no-deps pygmalion \
  node --no-warnings --experimental-strip-types \
  scripts/import-legacy-memory.ts --persona=virgo --apply
# 校验通过后删除旧文件
find data -type f -name 'memories.sqlite3*' -delete
docker compose up -d pygmalion
```

脚本默认 dry-run，重复执行会跳过已存在的记录；旧 id 原样保留。迁移后旧文件不再需要。

## 5. 备份与维护

停应用和数据库后做物理备份，不能热拷 SurrealKV 文件：

```bash
(
  set -eu
  docker compose stop pygmalion surrealdb
  BACKUP="../pygmalion-full-$(date +%Y%m%d-%H%M%S).tgz"
  sudo sh -c 'umask 077; tar czf "$1" data .local-memory' sh "$BACKUP"
  docker compose up -d
)
```

`data/memory-surreal` 是长期记忆；`.local-memory/` 是数据库凭据（root 与应用账号）。
`docker compose down` 不删绑定目录；手动删目录会丢库。`pnpm data:backup` 是逻辑快照，
不是物理备份的替代。

## 6. 验证

```bash
pnpm typecheck
pnpm test:memory
```

普通测试使用隔离仓储替身，不连接真实数据库；真实服务的持久化、owner 隔离和查询
直接用上面的 `surreal sql` 验证。不要用生产库做开发测试。

### 6.1 SurrealDB 读写调试 trace

在 `.env` 设 `LLM_TRACE=1` 并重启后，每次 SurrealDB 查询都会追加到 `logs/trace.log` 的 `event=surreal-query`（与 LLM、记忆事件同一个文件、同一个开关）。事件形如：

```json
{"event":"surreal-query","data":{"op":"read","stage":"revision","table":"pyg_memory_v1_owner","action":"select","sql":"SELECT data FROM pyg_memory_v1_owner WHERE storeId = $sid;","params":{"sid":"personas/virgo/memory"},"result":[[{"data":{"revision":2764}}]],"ok":true,"durationMs":5,"rows":1}}
{"event":"surreal-query","data":{"op":"write","stage":"commit","table":"pyg_memory_v1_trace","sourceId":"...","action":"upsert","index":0,"total":4,"sql":"UPSERT ...","params":{"sid":"...","id":"...","data":{"text":"...","embedding":{"vectorLength":4096,"head":[...]}}},"result":[],"ok":true,"durationMs":2}}
```

- `sql` / `params`：实际执行的 SurrealQL 和绑定参数；`result`：返回的全部行。为避免每行几 MB，向量只记长度和前 4 个数，字符串超过 4000 字符截断。
- `op`：`read` / `write` / `schema`
- `stage`：`load`（完整快照）/ `revision`（轻量检查）/ `search`（HNSW KNN 召回）/ `search-messages`（recall）/ `commit` / `schema`
- 失败时 `ok:false` 带 `error`，同时仍写 `logs/errors.log` 的 `memory/SurrealDB/*`
- 连接记 `surreal-connect`；连接、重连和会话续期由官方 `surrealdb` SDK 管理，不再有应用层认证重建事件。整个进程共享一个 SDK 客户端（`storeId: "shared"`），凭据按官方 `authentication` resolver（`when: "request"` + `cache: "until-expiry"`）逐请求解析：会话过期或被服务端失效时，由下一次请求自动重新签入，无需重启
- 记忆召回的候选和排序另外记 `memory-retrieve`（query、candidateCount、returned、ranked 分数与文本）；`recall` 工具记 `memory-recall`；提示词最终注入记 `memory-retrieved`

查看：

```bash
tail -f logs/trace.log | grep --line-buffered '"event":"surreal-query"'
tail -f logs/errors.log | grep --line-buffered 'memory/SurrealDB'
```

唯一开关是 `LLM_TRACE=1`；错误日志 `logs/errors.log` 不依赖开关。
