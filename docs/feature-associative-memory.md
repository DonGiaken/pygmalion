# 联想式记忆：第一轮增量实现

> **状态：领域分层与隔离回归已落地；后续已按用户要求用 SurrealDB 完全替换记忆 SQLite。它是唯一记忆主库，不再是可选投影。**
> 本文描述实际代码边界。旧文档由 AI 撰写，其中“用户拍板”“用户原话”等历史归因不能当作本轮授权；用户已明确表示未必认可。此次仅落实基本认同的增量架构，不替用户决定原始资料保留、重构失真和自主反思策略。

## 1. 三种东西分开

| 层 | 记录什么 | 不允许混淆成什么 |
| --- | --- | --- |
| 来源事件 evidence | 稳定事件 ID、原始发生时间、观察者、实际参与者、scope、模态、来源引用 | 模型生成内容不是新的外部见证；引用也不等于已保存完整原文 |
| 记忆表征 representation | 可检索的摘要/概念、主体绑定、认识状态、重要性、置信度、可及性、稳定性、修订关系 | 抽取结果不是客观事实；反复读到不意味着更真实 |
| 当轮激活 activation | 哪一轮实际呈现/有意回想了哪些记忆，以及回想模式 | 调试面板、纯预览不是有效复习 |

`reported / observed / inferred / generated` 显式区分转述、观察、推断、生成。当前用户文本抽取为 reported，视觉概念是 inferred，共享话题抽取强制 inference/generated；模型不能自行把共享生成内容标成用户事实。图像生成结果不会反写成原始观察证据。

证据元数据不可变：同一 ID 重放必须保持同样字段，字段顺序/参与者顺序不影响幂等性。它保存的是来源引用，**不是新的原始资料存档系统**；来源地址可用性、快照保留与隐私擦除仍待单独决定。

## 2. 身份与归属

- 对话 scope 为 `personaId:conversationId`；无聊天记录的本地会话为 `personaId:local`。
- `observerId` 是人格 ID；参与者取实际聊天系统 ID；未知 `subjectIds` 留空，不用“我/他/你”等代词猜主体。
- 同源重复只有在文本、来源及绑定的 scope/observer/subjects/representation/epistemic 一致时去重。原事件的旧表征已归档或被修订后，重放不会把它重新激活。
- 余弦相似只产生候选/联想，**不证明身份一致、事实成立或两句话矛盾**。不再按相似度拼接文本、提升置信度或自动“改口”。
- `reviseFact` 是显式、有来源的新版本写入：保留旧表征，以 `revises` 边相连；即使新文本与另一条相同，也不借用那条的身份/版本。

**这是记忆检索边界，不是全产品多联系人隔离已经完成。** 当前 Web 已支持 host / guest 多账号登录（guest 由 host 创建、不开放注册）；host/guest 身份关系、原始窗口、聊天缓存、余念按 conversationId 分区，关系状态按（像、联系人）存 `contacts.sqlite3`。同像的人格仍共用物理目录，记忆 scope 暂保持 `personaId:conversationId`（切人格时的共享语义是另一个待定项）。双向确认合并、操作账本、注入防护、host 跨 guest 管理视图等仍未实现（见 plan-multi-contact.md）。

旧记忆没有被猜测归属，也不会自动上传。`includeLegacy` 是显式兼容开关；现在只对 host 的当前会话启用，guest 永远不开启。未带 scope 的 MemoryStore API 保留为维护接口，不应当用作联系人访问控制。

## 3. 检索、联想和真正的写回

每条真实到达的用户消息、每条实际发送的助手消息，都以该消息文本为线索检索并写回相关记忆激活；主动发言使用最近用户文本/余念，不以空 query 随机装满资料。用户问题会先经过一次独立的 [记忆查询规划器](../prompts/memory-query-planner.md) LLM 请求：它只返回语义查询 `query`、可选 `createdFrom/createdTo` 和 `sources` 白名单，不返回 SQL、表名、scope 或 ID；代码校验后把这些条件绑定进固定的 HNSW SurrealQL。规划器输入包含当前问题和最近 6 条对话消息（`recentMessages`），所以“再想想呢”会结合上一句“我上周去了哪里”恢复完整查询；最近的用户消息也用于日历解析，助手说过的话只作上下文，不作为事实。模型仍负责意图/口语改写和来源判断；`上上周的周末` 这类日历算术由确定性 [relative-time.ts](../src/relative-time.ts) 校验并覆盖，因为模型日期算术不可靠。有时间范围的召回最多取 100 条候选，避免“上上周我干了啥”只看到最相似的 12 条。规划失败会记错误并退回原句语义检索。检索先过滤 scope/source/归档/旧版本，再过滤相关度，最后排序。向量仅在模型标识与维数都一致时比较；没有可比向量就不命中，不做词法降级。空、非有限、维度不匹配的向量不参与余弦；查询向量生成失败直接报错。

工程初值如下，并非经过心理学实验标定的“人脑定律”：

```text
accessibility(now) = strength × 2 ** (-days / stability)
score = relevance × (0.55 + 0.30 × accessibility + 0.15 × importance)
initial stability = 7 / 30 / 90 days, according to importance
archive threshold = 0.02
```

- 真半衰期：经过一个 stability，强度恰好减半。读取按需计算，不需要定时遍历改写全库。
- `confidence` 表达认识上的确定性，不参与上述可及性强化。
- 每条用户消息到达、每条助手消息实际发送时，都以消息文本检索并记录 attended/associated 激活；提示词检索到的记忆也写回激活。它是可观测的注意代理，不宣称证明模型内部真正使用了每一项。
- 同 `(turnId, memoryId)` 持久去重；不同轮也有一小时冷却。直接激活增量 0.08、联想 0.04，强度最多 1；间隔参与稳定性增长，最多 3650 天。沉默、空回复或生成失败不再撤回用户消息已发生的强化；调试面板和纯预览不算。
- 用户主动调用图像回想时显式记录 recalled；读取主图/要素/相似候选本身不改访问次数。
- 同 episode 的表征可通过 `contains` 产生联想，即使图文向量正交；已有语义联想同步为 `associated`。扩散有跳数/总量预算，不能把整库串进 prompt。

即时印象层仍是独立的、小时级 freshness 模型，保留其 0.05 裁剪阈值。本轮没有把它与天级 MemoryStore 或情绪状态强行合并。

## 4. 当前接入了什么

- 文本与图像复用真实消息 ID/时间，图文共享同一轮 episode。重复发送/抽取不重新制造发生时间。
- 图像主行、细节与要素继承同一来源/身份；图像事件及相同要素重放幂等，删除主表征级联删除子表征和相关边。
- 排队发送、主动发言、图像查询使用捕获的 Session/scope；切换 avatar 后不会把旧回复写进新会话。按消息 ID 查图时，读取像素/调用远端编码前先检查会话和发送者。
- 现有浏览事件有 external 来源和 scope，表征保持 browse/inferred；热门页引用不代表已经保留了当时页面快照。
- 对话档案查询是**有意翻原始记录**，不因年代久远把真实命中隐藏或伪装成模糊记忆；仍限制当前会话、严格 beforeAt、最多 200 条和 120 字节选，不补写档案之外的细节。
- 生成图与记忆图的余弦仅叫“语义相似度”，不再显示为“还原度”；它不能评估细节真实性。

模态契约有 text/image/audio/sensor，但**音频、触觉、IMU 编码与融合尚未实现**。图文同空间也不意味着未来所有传感器天然同空间；跨模态 episode/显式关系可先承担关联。当前未检查或切换部署的 embedding 配置，也没有执行真实数据重嵌入。

## 5. SurrealDB 唯一记忆主库

独立 SurrealDB 4.1.0 服务（应用通过官方 `surrealdb` SDK 连接）保存表征、evidence、episode、binding、typed relation、激活 ledger 和联想 link；SQLite 记忆读写、outbox 和可选投影已移除。聊天记录/人格注册表仍是 SQLite。数据库可手动用 SurrealQL/Surrealist 访问，端口只发布到服务器 loopback。

领域操作在隔离草稿上计算；单进程串行提交（MemoryStore 的 mutation 链）保证单写者，ACK 成功后才发布缓存。写入、加载、遗忘、激活和异步向量持久化都必须 await；纯检索只读已提交快照。并发冲突刷新后拒绝原操作，不静默覆盖；未知提交不自动重试，不能把失败解释为“本地已经记住”。

实际表使用 `pyg_memory_v1_*` 前缀。关系使用图记录，向量保留原模型/维数。自动召回先由 SurrealDB 的 HNSW 索引做 KNN，再在 Node 里按 scope/source/可及性重排；`recall` 同样走 HNSW，不再把全表取出来逐条算 cosine。写入与图事务仍由 owner 的原子快照保证，不宣称已经实现分页或大规模负载验证。

生产模式连接 Compose 的 `surrealdb` 服务，数据绑定在宿主机 `data/memory-surreal/`。普通测试模式只用隔离仓储替身。新部署、手动访问、从聊天记录重建、备份和测试边界详见[SurrealDB 主库与迁移指南](<memory-surreal-migration.md>)。记忆内容会发送到这台本机数据库服务。

## 6. 数据与删除边界

旧 `memories.sqlite3` 已一次性迁入 SurrealDB 并删除；运行时只读写 SurrealDB，不再打开旧 SQLite。聊天记录/人格注册表仍是 SQLite。普通开发测试仍使用隔离仓储替身，不读取真实数据。

`forget` 是表征及相关边/子表征删除；自然淡忘是归档标记。二者都**不等于完整隐私擦除**：聊天记录、上传文件、来源 evidence、备份和已经发送的副本需要独立保留/删除策略。原始资料保留期限、主动反思/情绪巩固、可接受重构失真仍待后续讨论。

## 7. 验证与代码入口

```bash
pnpm typecheck
pnpm test:memory
```

记忆套件由独立子进程依次运行，清空继承的 API 凭证环境，固定测试模式与空环境文件；测试自行创建并校验临时目录后清理。不读取真实数据，也不调用真实 embedding/Surreal 服务。

覆盖纯读快照、精确去重、主体/scope/认识边界、证据不可变与原子性、真实半衰期、激活去重/冷却、修订历史、图像级联、embedding 在途遗忘及故障回滚、草稿不可见、双 Store 并发 CAS、失 ACK/晚请求、会话成功/失败/沉默/重放、档案与独立印象层。协议单测使用替身；普通测试的“重开”只在同进程内。真实数据库的持久化与查询用 SurrealDB CLI 手动验证，见迁移指南。

主要实现：[领域契约](<../src/memory/model.ts>)、[领域图](<../src/memory/graph.ts>)、[MemoryStore](<../src/memory.ts>)、[Surreal adapter](<../src/memory/surreal.ts>)、[会话接入](<../src/session.ts>)、[prompt 边界](<../src/prompt.ts>)。测试入口：[隔离套件](<../scripts/test-memory-suite.ts>)、[一次性真实服务集成](<../scripts/test-memory-integration.ts>)。

## 8. 后续讨论（不代表已经实现或批准）

[跨感官记忆讨论稿](discussion-multimodal-binding.md)：区分多感官整合与意识理论，讨论情景绑定、语义对齐、共享工作空间三种桥梁。仅记录研究依据和待讨论建议，不授权实施、模型更换或资料保留策略变更。
