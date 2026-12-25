# 记忆层改造：语义向量（v2，历史说明）

> **已被部分取代**：当前行为见 [联想式记忆增量实现](feature-associative-memory.md)。本文历史上的“与用户讨论确定”不视作已获认可的决策。相似度合并/自动改口、含置信度的旧检索公式等均不再适用；消息到达/发送即检索并强化相关记忆保留；存储已改为独立 SurrealDB 记忆主库，旧 `memories.sqlite3` 已一次性迁入并删除，见[部署与迁移指南](<memory-surreal-migration.md>)；聊天记录/注册表仍为 SQLite。

> 状态：**已实现**。取代旧版「JSONL + 关键词重合检索」。
> 决策记录（与用户逐条讨论确定）：云端 embedding、存储本机、
> 全局匹配而非 top-k 取行、连续谱不分硬层、固化状态机后置。

---

## 0. 一句话

记忆条目 = 文本 + **语义向量** + 强度/重要性/置信度/情绪标记；
检索 = **每条记忆都参与打分**（全局匹配），分数由
「语义相似 × 时间衰减 × 重要性 × 置信度」合成 —— 不再按字面重合挑前几条。

## 1. 与旧版的分工

| | 旧版 | 新版 |
|---|---|---|
| 存储 | `facts.jsonl` 每行一个 JSON | `memory/memories.sqlite3` 单表 + 向量 BLOB |
| 检索 | 关键词重合 + 时间衰减 + 重要性 | **语义余弦**（同模型向量）+ 同样的时间衰减与重要性 |
| 去重/改口 | 文本重合阈值 0.85 / 0.5 | 优先余弦（0.92 / 0.65）；没有可比向量时不做相似度合并 |
| 遗忘 | 移到 `facts.archive.jsonl` | 行内打 `archived_at` 标记（仍在库里，可查可救） |

- 对话窗口现在由聊天库按 `conversationId` 回放；`history.jsonl` 已停用。
- 旧 `facts.jsonl` 首次打开时自动迁入 sqlite，成功后原地改名
  `facts.jsonl.migrated` —— 数据不删，只是不再是活的数据源。
- 印象层（`impressions.jsonl`）暂未迁移：它是「见闻」不是「事实」，
  按 freshness 衰减而非语义检索，语义化收益低。

## 2. 表结构（memories）

```
id / kind / text / embedding(BLOB, float32 小端, L2 归一化) / embedding_model
strength        -- 当前强度：后续「衰减与强化」策略的作用对象（本版恒为 1）
importance / confidence / valence(-1..1) / intensity(0..1)
keywords / source / revision / superseded_by
archived_at     -- 淡出标记（遗忘 = 归档，不是删除）
created_at / updated_at / last_accessed_at / access_count
```

连续谱设计：**没有"短期表/长期表"**，短期/长期是强度与年龄的派生视图
（与 spec-subject §1.1「分数不是标签」同一原则）。

## 3. 检索公式（全局匹配）

```
score = 0.45 × 语义相似
      + 0.30 × exp(-天数/30)          ← 30 天半衰期
      + 0.25 × 重要性 × 置信度
```

- 语义相似 = 查询向量与记忆向量的余弦（两条都已 L2 归一化 → 点积）；
- **只有 embedding_model 和维数一致的行参与余弦**；没有可比向量就不命中，不做词法降级；
- 所有未归档事实都参与打分，取前 N —— 数据量千条级，暴力全局匹配几毫秒，
  **不需要向量数据库 / ANN**（性能论证见 §5）。

## 4. embedding 来源与降级链

| 条件 | 用哪个 embedder |
|---|---|
| `EMBED_BASE_URL` + `EMBED_API_KEY` + `EMBED_MODEL` 齐全 | 云端（OpenAI 兼容 `/embeddings`） |
| 缺 key / 网络失败 | **没有兜底**：不生成向量，检索直接报错并写日志 |
| `PYGMALION_TEST=1` | 测试专用确定性向量（只用于离线测试） |

配置示例（.env）：

```
EMBED_BASE_URL=https://api.siliconflow.cn/v1
EMBED_API_KEY=...
EMBED_MODEL=BAAI/bge-m3
```

★ 换 `EMBED_MODEL` = 换向量空间：旧行会在下次 load / flush 时**自动重新 embed**。
★ 隐私边界：被 embed 的**记忆条目文本**（不是聊天原文）会出网给 embedding 服务；
原文永远留在本机 sqlite。

## 5. 性能论证（为什么不上向量库）

实测与预估：facts 现在 4 条；5 年每日使用 ≈ 1 千~1 万条；
bge-m3 1024 维 float32 = 4KB/条 → 1 万条 40MB，全量驻内存。

- 检索延迟：1 万条暴力点积 ≈ 几毫秒（预算 100ms，LLM 生成 1.7s+ 完全掩盖）
- QPS：< 10（单用户串行聊天，每轮 1~3 次检索）
- 写入：每天 < 100 条，云端 embed **批量异步补算**（`flushEmbeddings` 在会话退出时兜底）
- 结论：10 万条以内都不需要 ANN；到量了再考虑 sqlite-vec / LanceDB。

## 6. 云端补算与失败语义

- `addFacts` 先把行落库（embedding 为空），再排队异步补算 —— 写入永不因网络阻塞；
- 补算失败保留 NULL，下次（新写入 / load / flush）自动重试，不重发已成功的批次；
- 查询侧 `prepareQuery` 每次对话前先算好当前这句话的向量（云端一次调用，15s 超时），
  失败则直接抛错并写 `errors.log`，本轮不检索 —— **不再用词法相似度假装还有记忆**。

## 7. 回归守卫

- `pnpm mira memory`：34 项（去重/改口/遗忘/持久化/语义排序/访问记账/归档/迁移/
  云端异步补算/换模型重算），全部不联网。
- 冒烟测试：记忆断言全部改为查 sqlite（`mem_live` / `mem_grep`），
  归档断言改为 `archived_at IS NOT NULL`。
- `pnpm mira memorycheck`：污染自检现在同时扫 jsonl/md **和** memories 表。

## 8. 未做（后续话题，按讨论顺序）

- ~~记忆分层动力学：强度衰减、回忆强化~~ → **已实现（2026-12）**：艾宾浩斯衰减
  `R(t)=strength×e^(-t/半衰期)`，半衰期按 importance 三档（90/30/7 天）；
  直接回忆 +0.08、联想带出 +0.04，封顶 1.0，`strength_at` 作衰减锚点。
- ~~联想（记忆关联）~~ → **已实现 v1**：语义扩散 1~2 跳，权重 =
  相似度 × 0.5^跳数 × 源印象分 × 候选印象分，**按权重概率采样**
  （印象分越高越容易被联想到），第 1 跳 ≤4、第 2 跳 ≤3、共 ≤6；
  跨 kind（fact + image 主行），资料块单独小节「连带想起来的」。
- ~~改写~~ → 合并时**优先追加**（`mergeText`：互不包含 → "旧；新"，
  新更完整 → 用新的）；改口仍走 conflict 带 revision 标记。
- 固化阈值（candidate → consolidated 状态机）
- 情绪维度参与检索（mood-congruent recall；字段已就位：`valence` / `intensity`）
- 印象层迁入同一张表
- L1~L3「记忆影响行为与人格」（记忆信号 → behavior.json modifiers、信念层）
