# 嵌入式 SurrealDB 与聊天记录重建

## 0. 记忆存储：进程内嵌入式 SurrealDB

记忆主库改为**进程内嵌入式 SurrealDB（SurrealKV）**，通过官方 `surrealdb` SDK +
`@surrealdb/node` 引擎运行在 pygmalion 进程内部。不再有独立的 surrealdb 容器、
不再有 HTTP RPC 网络往返、不再有数据库账号/密码 bootstrap。

- 持久化目录默认 `<数据根>/memory-surreal`，可用 `PYGMALION_MEMORY_DIR` 覆盖；
  Docker 里是 `/app/data/memory-surreal`（宿主机可见，随 `./data` 一并备份）。
- 聊天记录与人格注册表仍是 SQLite。
- 每个进程独占自己的 SurrealKV 目录；不要同时让两个进程打开同一目录。
- 不需要迁移旧记忆 SQLite：现有聊天记录是重建来源，逐条重新记入。

## 1. 每条消息都记住；强度评分；事实提炼排在回想之后

实时对话与历史重建共用[消息记忆入口](<../src/conversation-memory.ts>)：

1. 先保存消息原文、说话者、会话、原时间和消息 ID，形成可检索的 episodic 记忆。
   寒暄、问题、低价值细节不再由模型决定是否保留。
2. 再让模型给初始 `strength` 评分。强度有正数下限；低分只是较难想起，不是“不保存”。
3. 模型失败或响应不合法时保留已保存的消息和默认强度并报告降级；数据库写失败则明确报错。
4. 之后仍走原有时间衰减、显式回忆强化和检索；归档不删除原始聊天。
5. **语义事实**在每轮**回想之后**再提炼并写入（见[事实提炼与时间有效性](<feature-fact-extraction.md>)）。
   原文仍在回想前保存（不丢），但新提炼的事实不会挤进同一轮提示词；
   事实带 `validFrom` / `validTo`，表达「过去成立、现在不一定成立」。

用户消息是 reported，助手消息是 generated；助手消息在实际发送时记入，不把未发送草稿记成对话。
embedding 逻辑不变（`EMBED_BASE_URL`/`EMBED_API_KEY`/`EMBED_MODEL`，含 Qwen）。

## 2. 历史重建

```bash
# 只读预检（离线，不连模型/数据库）
node --no-warnings --experimental-strip-types scripts/data-rebuild.ts --persona=virgo

# 正式重建（逐条保存 + 评分 + 编码；先停应用再跑）
node --env-file=.env --no-warnings --experimental-strip-types scripts/data-rebuild.ts \
  --persona=virgo --yes --source-stopped
```

- 按聊天记录 rowid 分页遍历，稳定消息 ID 幂等去重，可重跑续跑。
- `--limit=N` 只处理前 N 条符合条件的消息；继续全量时去掉它。`--resume` 是幂等别名。
- 若人格与记忆宿主（像）不同，加 `--avatar=像ID`。
- 评分失败保留原文和默认强度并计数；数据库写失败则停下重跑。

## 3. 部署

单容器，无数据库依赖：

```bash
# .env 需含 NGINX_NETWORK（nginx 所在 docker 网络名）与 LLM/EMBED 配置
docker compose up -d --build
docker compose logs -f pygmalion
```

全新空白部署直接启动即可；已有聊天记录则先跑上面的重建再用。

## 4. 备份与维护

停应用后直接备份宿主机 `data/`（含 `data/memory-surreal` 与聊天/注册表/状态文件）。
SurrealKV 文件不能热拷贝。旧 `memories.sqlite3` 已不读取、不迁移，仅聊天记录为重建来源；确认备份后可直接删除 `data/personas/*/memory/memories.sqlite3`（及 `-wal`/`-shm`）等旧文件，运行时只使用 SurrealDB。

## 5. 验证

```bash
pnpm typecheck
pnpm test:memory              # 隔离回归（离线，用内存替身）
node --no-warnings --experimental-strip-types --test scripts/test-memory-embedded.ts  # 真实嵌入式引擎
```
