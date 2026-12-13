# 联想式记忆：第一轮增量实现

> **状态：本地实现与隔离回归已落地；SurrealDB 是可选投影，尚未完成真实服务验证，不是存储替换。**
> 本文描述实际代码边界。旧文档由 AI 撰写，其中“用户拍板”“用户原话”等历史归因不能当作本轮授权；用户已明确表示未必认可。此次仅落实基本认同的增量架构，不替用户决定原始资料保留、重构失真和自主反思策略。

## 1. 三种东西分开

| 层 | 记录什么 | 不允许混淆成什么 |
| --- | --- | --- |
| 来源事件 evidence | 稳定事件 ID、原始发生时间、观察者、实际参与者、scope、模态、来源引用 | 模型生成内容不是新的外部见证；引用也不等于已保存完整原文 |
| 记忆表征 representation | 可检索的摘要/概念、主体绑定、认识状态、重要性、置信度、可及性、稳定性、修订关系 | 抽取结果不是客观事实；反复读到不意味着更真实 |
| 当轮激活 activation | 哪一轮实际呈现/有意回想了哪些记忆，以及回想模式 | 候选召回、调试面板、纯预览不是有效复习 |

`reported / observed / inferred / generated` 显式区分转述、观察、推断、生成。当前用户文本抽取为 reported，视觉概念是 inferred，共享话题抽取强制 inference/generated；模型不能自行把共享生成内容标成用户事实。图像生成结果不会反写成原始观察证据。

证据元数据不可变：同一 ID 重放必须保持同样字段，字段顺序/参与者顺序不影响幂等性。它保存的是来源引用，**不是新的原始资料存档系统**；来源地址可用性、快照保留与隐私擦除仍待单独决定。

## 2. 身份与归属

- 对话 scope 为 `personaId:conversationId`；无聊天记录的本地会话为 `personaId:local`。
- `observerId` 是人格 ID；参与者取实际聊天系统 ID；未知 `subjectIds` 留空，不用“我/他/你”等代词猜主体。
- 同源重复只有在文本、来源及绑定的 scope/observer/subjects/representation/epistemic 一致时去重。原事件的旧表征已归档或被修订后，重放不会把它重新激活。
- 余弦相似或字面重合只产生候选/联想，**不证明身份一致、事实成立或两句话矛盾**。不再按相似度拼接文本、提升置信度或自动“改口”。
- `reviseFact` 是显式、有来源的新版本写入：保留旧表征，以 `revises` 边相连；即使新文本与另一条相同，也不借用那条的身份/版本。

**这是记忆检索边界，不是全产品多联系人隔离已经完成。** 当前 Web 仍是每个 avatar 对应一个会话；同 avatar 的人格共用物理目录，新绑定记忆按 scope 区分，但原始短窗口、部分状态文件仍沿用原目录契约。未来多联系人要同时改窗口/状态分区。

旧记忆没有被猜测归属，也不会自动上传。`includeLegacy` 是显式兼容开关；当前单联系人 Session/Web 为兼容仍启用它。多联系人上线前必须关闭兼容或完成经确认的归属迁移。未带 scope 的 MemoryStore API 保留为维护接口，不应当用作联系人访问控制。

## 3. 检索、联想和真正的写回

每轮以用户文本为线索；主动发言使用最近用户文本/余念，不以空 query 随机装满资料。检索先过滤 scope/source/归档/旧版本，再过滤相关度，最后排序。向量仅在模型标识与维数都一致时比较，否则文字走字面降级；空、非有限、维度不匹配的向量不参与余弦。

工程初值如下，并非经过心理学实验标定的“人脑定律”：

```text
accessibility(now) = strength × 2 ** (-days / stability)
score = relevance × (0.55 + 0.30 × accessibility + 0.15 × importance)
initial stability = 7 / 30 / 90 days, according to importance
archive threshold = 0.02
```

- 真半衰期：经过一个 stability，强度恰好减半。读取按需计算，不需要定时遍历改写全库。
- `confidence` 表达认识上的确定性，不参与上述可及性强化。
- 成功、非空的最终回复才为**实际注入 prompt 的 ID**记录 attended/associated 激活。它是可观测的注意代理，不宣称证明模型内部真正使用了每一项。
- 同 `(turnId, memoryId)` 持久去重；不同轮也有一小时冷却。直接激活增量 0.08、联想 0.04，强度最多 1；间隔参与稳定性增长，最多 3650 天。失败、沉默、空结果或纯候选读取不强化。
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

## 5. SQLite 与可选 SurrealDB 投影

SQLite 仍是唯一事务源，保存表征、evidence、episode、typed relations、激活 ledger 与 outbox。领域变化和待投影变化在同一事务内；向量异步写入失败也回滚内存镜像，遗忘后的在途结果不能复活旧行。

同一进程中的多个 Store 通过 `PRAGMA data_version` 刷新行/关系缓存，按数据库绝对路径串行发送投影。**不支持多个 OS 进程同时作为该库的 writer**；也未实现分布式 worker、远端检索替换、ANN 索引部署或图关系自动推理。

投影记录包括 `memory_trace / memory_evidence / memory_episode / memory_relation`。Surreal adapter 目标为 3.x/4.x 的 `/rpc`，使用参数化 query、`type::record`、原生 `RELATE` 和事务；节点内容封装为 `{sourceId, data}`，避免占用原生 ID 字段。无配置时不创建网络连接。

outbox 的边界：

1. 按对象合并最新快照，稳定 ID；批次最多 100 个。删除为 tombstone，包含关系删除。
2. 成功后只确认发送时的 `(seq, version)`，不清掉在途产生的新版本；失败保留未完成批次。通用可确认失败的测试投影允许之后重试。
3. **Surreal 网络请求采用保守持久屏障**：发送前写 `memory_projection_guard`，远端 ACK 与本地确认全部成功才清除。任何失败或崩溃留下屏障，阻止同库所有后续自动发送（含已排队/重建的 Store）。因为客户端 timeout/abort 不能证明旧服务端事务已经停止，不能让旧请求晚提交覆盖新状态。
4. `pendingProjectionCount` 可查看待处理数量；`projectionCommitUnconfirmed` 在请求途中或异常后为 true。异常日志会明确“已暂停、需人工对账”，不会使本地聊天失败。
5. 屏障不是 exactly-once、远端排序 token 或远端一致性证明。**重启客户端不会自动解除屏障**。恢复前须停止旧 writer，确认旧请求已经结束/取消，再对账受影响对象；不能凭等待一个客户端超时就判断安全。确认安全后才由运维清除唯一 guard 行并触发 `flushProjection()`。本轮不提供自动清屏障/自动远端重建工具。
6. 尚无真实 SurrealDB 版本、权限、事务、负载集成验证。不要把该镜像当作生产读源；远端条件版本 guard、备份恢复时的 epoch 等留到真实集成时做。

配置模板见 [环境示例](../.env.example)：四项同时配置，非 loopback 地址必须 HTTPS，拒绝重定向与 URL 内凭证；错误日志不输出 token 或记忆正文。token 使用目标 namespace/database 最小必要权限。

```dotenv
PYGMALION_MEMORY_SURREAL_URL=http://127.0.0.1:8000
PYGMALION_MEMORY_SURREAL_NS=pygmalion
PYGMALION_MEMORY_SURREAL_DB=memory
PYGMALION_MEMORY_SURREAL_TOKEN=<operator-provided-token>
```

启用投影会向配置的服务发送表征、向量、来源与参与者 ID、关系，不是“所有数据始终本地”。禁用投影不会自动删除已同步的远端内容。

## 6. 数据与删除边界

本轮开发/测试没有打开真实记忆库、读取部署环境或执行重建。下次正常使用时，只会按新代码新增 SQLite 表/缺失列，不为旧记录补造主体或来源。原有旧格式导入/文字向量补算路径仍存在；它们不等于此次已经运行迁移。

`forget` 是表征删除及投影 tombstone；自然淡忘是归档标记。二者都**不等于完整隐私擦除**：聊天记录、上传文件、来源 evidence、备份和已经发送的副本需要独立保留/删除策略。原始资料保留期限、主动反思/情绪巩固、可接受重构失真仍待后续讨论。

## 7. 验证与代码入口

```bash
pnpm typecheck
pnpm test:memory
```

记忆套件由独立子进程依次运行，清空继承的 API 凭证环境，固定测试模式与空环境文件；测试自行创建并校验临时目录后清理。不读取真实数据，也不调用真实 embedding/Surreal 服务。

覆盖纯读数据库快照、精确去重、主体/scope/认识边界、证据不可变与原子性、真实半衰期、激活去重/冷却、修订历史、图像级联、embedding 在途遗忘及故障回滚、同进程双 Store、outbox 重开/失 ACK/跨批次/删除竞态、持久发送屏障与人工恢复边界、会话成功/失败/沉默/重放、档案与独立印象层。HTTP 协议验证使用替身；SQLite 重启验证是关闭句柄后重开，不是外部服务的故障演练。

主要实现：[领域契约](../src/memory/model.ts)、[事务图/outbox](../src/memory/graph.ts)、[MemoryStore](../src/memory.ts)、[Surreal adapter](../src/memory/surreal.ts)、[会话接入](../src/session.ts)、[prompt 边界](../src/prompt.ts)。测试入口：[隔离套件](../scripts/test-memory-suite.ts)。

## 8. 后续讨论（不代表已经实现或批准）

[跨感官记忆讨论稿](discussion-multimodal-binding.md)：区分多感官整合与意识理论，讨论情景绑定、语义对齐、共享工作空间三种桥梁。仅记录研究依据和待讨论建议，不授权实施、模型更换或资料保留策略变更。
