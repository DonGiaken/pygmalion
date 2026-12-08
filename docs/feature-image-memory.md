# 图像记忆设计（向量 · 单空间）

> 状态：**讨论稿**（2026-12-07 与用户讨论确定方向，待评审后进入实现）
> 关联：docs/feature-vector-memory.md（向量记忆的既有实现）、docs/agent-architecture.md（三段式铁律）
>
> 一句话：**图像进她的记忆前先抽象成语义向量，原图即弃；回想时从抽象概念重新生成。**
> 她不存像素，只存"这张图意味着什么"——和文字事实共用同一个向量空间、同一套检索。

---

## 0. 目标（用户原话）

1. 不存完整图像，存**抽象概念**；
2. 记忆本体是**类似图片 embedding 的向量**（最好抽象化）；
3. 需要调出来的时候**重新生成**（重构不是还原，失真正是人脑的特性）；
4. **全库迁 Qwen3-VL-Embedding-8B 单空间**，注意旧数据迁移；
5. 声音不只是转文字——音频记忆是下个话题，本设计只保证入口预留。

## 1. 已拍板的决定

| 编号 | 决定 | 备注 |
|---|---|---|
| D1 | 单空间：文字事实 + 图像记忆统一用 `Qwen/Qwen3-VL-Embedding-8B`（图/文同一语义空间） | 换空间 = 全量重嵌入，见 §6 |
| D2 | 概念清单是编码**必产件** | 向量不可读、不能当生成 prompt；没有概念清单向量就是死的 |
| D3 | 文生图模型可插拔（`GEN_*`），不进记忆 schema | 换生成模型 = 换"画风"，旧记忆不受影响 |
| D4 | 还原度闭环：生成图再 embed 一次，与记忆向量比余弦 | "她记得多清楚"变成可测曲线 |
| D5 | 原图编码后即弃，连缩略图都不留 | 隐私优点：敏感照片看过即焚 |
| D6 | `kind='audio'` 入口预留，本期不做 | 存储层零改动就能扩展 |

## 2. 编码流水线（图 → 向量 + 概念）

```
收到图（base64，web 上传）
  ↓ 校验：类型 PNG/JPEG/WebP、单张 ≤10MB、单日限额（默认 20 张）
① 图 → 向量
   POST {EMBED_BASE_URL}/embeddings
   model: Qwen/Qwen3-VL-Embedding-8B
   input: { "image": "<base64>" }          ← 硅基流动契约：文本/图片/混合列表皆可
   → v_img（L2 归一化，随行记 embedding_model）
   ★ 不传 dimensions，用模型默认维度（换维度 = 换空间，与换模型同罪）
   ★ 一张图 = 一次调用（EMBED_BATCH_LIMIT=64 只适用于文本批）
② 图 → 概念清单（视觉 LLM，OpenAI 兼容 chat/completions，image_url 输入）
   指令要点：你是 Virgo，他在聊天里发给你这张图。
   只写图中确定存在的东西，不编造；核心句用"他给我看过…"视角。
   产出 JSON：
   {
     objects:   ["橘猫", "窗台"],          // 要素（可拆行，见 §3）
     palette:   ["暖色", "夕阳"],          // 色彩
     mood:      "安静、有点想家",          // 氛围
     composition: "猫在画面中央偏右",       // 构图（低重要度）
     caption:   "他给我看过一张照片，橘猫蹲在窗台上"   // 核心句（带主语铁律）
   }
  ↓ 原图丢弃；chatlog 记 type='image'（meta：尺寸/字节/编码耗时；无文件路径——没有文件）
```

**原图与聊天附件的关系（实现时对齐）**：发图文件仍作为**聊天附件**存 `data/uploads/`
（聊天记录 UI 要显示原图，这是聊天软件层的事）；**记忆层零像素**——
图像记忆只有向量 + 概念清单。两者互不相干，删掉 uploads/ 不影响她的记忆。

**失败矩阵（这一层永不阻塞聊天）：**

| 故障 | 行为 |
|---|---|
| embed 失败/超时（30s） | **请求内重试 2 次**；仍失败 → 图向量置空，**永久**走概念文字兜底（原图已弃，事后补算不可能；启动时一次性告警说明条数） |
| 视觉 LLM 失败 | 概念清单为空，重试一次；再失败 → 只有向量 + 占位句"他给我看过一张照片"，她如实说"我看到了，但说不清" |
| 本地兜底模式（无 EMBED_API_KEY） | 图向量必空（本地二元组只懂文字）→ 检索走概念文字 Jaccard，不瘫痪 |

## 3. 存储 schema（复用 memories 表，零新表）

一张图 = **一条主行 + N 条概念行**，共享现有 `memories` 表：

| 行 | kind | text | embedding | 其它 |
|---|---|---|---|---|
| 主行 | `image` | caption（带主语核心句） | v_img（Qwen3-VL-Embedding-8B） | `meta` 新列存 JSON：palette/mood/composition/原始尺寸 |
| 概念行 | `image-detail` | 单个概念（"橘猫""窗台""暖色"） | 文字向量（同模型文本塔） | `group_id` 新列 = 主行 id；importance 低（细节先忘） |

- **加两列**：`meta TEXT`（主行）、`group_id TEXT`（概念行）。DDL 用 `ALTER TABLE` 幂等追加。
- **无像素**：一行 ≈ 向量（默认维度 × 4B，实测后填）+ 几百字节文本。
- 概念拆行让**失真 = 逐概念衰减**：细节行先被 `applyForgetting` 归档，回想时只聚合存活概念 → 生成图自动变简单。MVP 可先退化为主行单行 JSON，拆行是 §9 的第二步。
- 音频将来同理：`kind='audio'` + 自己的 embedding_model，无迁移。

## 4. 检索（同空间跨模态，公式不变）

- 查询文字 → 同一模型文本塔 → v_txt（`prepareQuery` 现有路径）。
- `retrieve()` 过滤条件从 `kind='fact'` 改为 `kind IN ('fact','image')`；`image-detail` 不进检索（随主行聚合）。
- 打分公式原样：`0.45×余弦 + 0.30×时间衰减(30天半衰期) + 0.25×重要性×置信度`。
- 图-图相似 `cos(v_imgA, v_imgB)` = "串台"/merge 的自然实现（第二期）。
- `addFacts` 的文字-文字合并逻辑**不加**图行（事实不与图像记忆互相改口）；图像记忆之间的合并是第二期话题。
- ★ **阈值重标定**：`SIM_MERGE=0.92 / SIM_CONFLICT=0.65` 是 bge-m3 空间的经验值，换到 Qwen3-VL 空间**必须重测**（§8 标定脚本），标定前先用保守值并挂告警。

## 5. 回想与重构

```
命中图像记忆（检索出 kind='image' 行）
  ↓
文本回想（每轮都可用，三段式不动）
  聚合存活概念 → 本轮资料块："你想起他给你看过一张照片：橘猫蹲在窗台（你想不起窗帘的颜色）"
  ↓
图像重构（按需触发：她主动"拿给你看" / 你要求；限频防刷）
  存活概念 → 文生图（GEN_*，OpenAI 兼容 /images/generations）→ 新图 G
  G 再送进同一个 embedding 模型 → 还原度 = cos(v_G, v_mem)
  UI 标注："她的记忆 · 2026-12-07 · 第 3 次回想 · 还原度 0.61"
```

- **记忆与生成模型完全解耦**：任何文生图模型都吃概念 prompt；换模型只换画风。
- **还原度闭环**：编码当天重构是基线（预期 0.75+），衰减后概念残缺、还原度下滑——进 `pnpm mira` 测量体系，肥鱼.jpeg 当基准。
- 生成失败/超时 → 只文字回想，不阻塞；同一条记忆同日缓存生成结果，跨日重绘（"每次回想都略有不同"是特性）。
- **接口**：`POST /api/recall-image {messageId}`——按聊天消息 id 反查记忆行（meta.chatMessageId）；UI 上点你发的图即回想，气泡下方渲染重绘图 + caption + 还原度；回想即强化（accessCount 记账，与 retrieve 同口径）。

## 6. 旧数据迁移（★ 本次重点）

### 6.1 机制：现有代码已经能迁，不需要写迁移脚本

换 `EMBED_MODEL` 后，[src/memory.ts](../src/memory.ts) 的 `reindexMissing()` 发现所有旧行
`embedding_model='BAAI/bge-m3' ≠ 新模型`，自动走 `queueEmbed` 串行补算：
逐批（64 行/批）调 `/embeddings` 重嵌入，落库为新模型向量。

- 触发点：启动 load、每次新写入、`flushEmbeddings`——**重启即开始，中断可续**。
- 断点语义天然正确：已迁的行模型名已更新，未迁的行还是旧值，重跑只补剩下的。
- 失败行保留旧向量（非 NULL），下次再补；单批失败不拖垮整链。
- ★ **旧表升级顺序**：`ALTER TABLE ADD COLUMN meta/group_id` 必须在 `db.exec(DDL)` **之前**——
  DDL 里的 `CREATE INDEX memories_group ON memories(group_id)` 依赖新列；
  反着来旧库启动直接崩 `no such column: group_id`（2026-12-08 服务器部署踩过）。
  回归守卫：scripts/test-memory.ts「旧库升级」块（手工造老 schema 再打开）。
- ★ 重嵌入只覆盖**文字可重算**的行（`fact` / `image-detail`）；`image` 主行的图向量在编码时用原图算好、原图即弃，**不参与重嵌入**（缺了也无法补，走概念文字兜底并启动告警）。

### 6.2 过渡期行为（重嵌入进行中）

- 查询向量是新空间；未迁行模型不符 → `similarity()` 自动回退 **Jaccard**——检索降级不中断，她照常聊天。
- 新写入的行直接进新空间。
- 库里两种模型并存是**预期状态**，不是 bug；`embedding_model` 字段就是为这一刻存在的。

### 6.3 量级与成本

- 本地实测：4 行（bge-m3，1024 维）→ 1 批、1 次调用、秒级。
- 服务器实例按 `⌈N/64⌉` 次调用估算；文本 0.7 元/M tokens，全量重嵌入成本可忽略。
- 向量体积：1024 维 → 4KB/行；默认维度实测后更新此数。

### 6.4 可观测性（要补的代码）

`embedIds()` 目前是静默的。迁移期间需要：

- 每 10 批打一行进度日志：`[memory] 重嵌入 320/1200（26%）`；
- 新增 `scripts/check-vector.ts`（`pnpm vectorcheck`）：未归档行的模型分布、文字行 NULL 向量（=失败）、多空间并存（=未完成）；image 主行缺图向量只提示不算失败（不可补）；
- 迁移完成判据：`SELECT COUNT(*) FROM memories WHERE archived_at IS NULL AND embedding_model != 'Qwen/Qwen3-VL-Embedding-8B'` → 0。

### 6.5 操作清单（迁移当天）

1. `tar czf data-$(date +%F).tgz data`（docs/deploy.md 已有备份流程）；
2. 改 `.env`：`EMBED_MODEL=Qwen/Qwen3-VL-Embedding-8B`；
3. 重启，盯进度日志到 100%；
4. 跑 `pnpm vectorcheck` 确认零残留、单空间；
5. 跑阈值标定脚本 `pnpm calibrate`（§8），把新阈值写回代码并跑 `pnpm mira`。

**回滚**：`EMBED_MODEL` 改回 bge-m3，重启即触发反向重嵌入——机制完全对称，无需恢复数据库。

## 7. 降级矩阵（总表）

| 层级 | 故障 | 行为 |
|---|---|---|
| 编码 | embed 不可用 | 向量空 + 后台补；检索走概念文字 |
| 编码 | 视觉 LLM 不可用 | 概念空 + 重试一次；她"说不清" |
| 编码 | 超时（15s） | 同上，不阻塞回复 |
| 检索 | 无同空间向量 | Jaccard（现有机制） |
| 重构 | 文生图失败 | 只文字回想 |
| 全链路 | 无任何云 key | 图像记忆退化为"概念文字 + 本地二元组"，功能不瘫 |

## 8. 回归守卫（已落地项）

- **mock 视觉**：scripts/mock-llm.mjs 增加 `vision-concepts` 分支（按 system 里"他刚刚在聊天里发给你一张图"识别）→ 返回确定性概念 JSON，不消耗 chat 回复队列。
- **冒烟增节**（scripts/smoke-test.sh，全部无 key）：
  - 发图 → 断言 memories 表 `kind='image'` 主行（caption 含"一只猫"）+ `image-detail` 概念行落库；
  - 回想接口：按 messageId 返回 caption 与存活概念（无 GEN_*/EMBED_* 时只有文字、无图）；
  - 回想不存在的图 → 404。
- **单元**：scripts/test-memory.ts 图像记忆块——主行+概念行、回想聚合、参与检索、概念行不出池、细节先忘/核心后忘（42 项）。
- **阈值标定**：`pnpm calibrate`（scripts/calibrate-thresholds.ts）——按向量空间分组采样，输出余弦分位数与最相似 10 对，供 SIM_MERGE/SIM_CONFLICT 定值。
- **迁移健康**：`pnpm vectorcheck`（scripts/check-vector.ts）——NULL 向量残留、多空间并存、图向量缺失提示。
- 三段式断言（test-prompt）不变：概念回想进"本轮资料块"，不污染设定块与对话流。

## 9. 联觉与保存频率（2026-12-08 用户方向）

### 9.1 文字记忆 ↔ 图像记忆的关联（联觉）

人类的回忆是跨感官的：说到"团子"会闪过它蹲在窗台的照片，想起照片又带出"他住在上海"。
实现：

- **`memory_links` 表**（同库新表）：`a_id` 恒为 fact、`b_id` 恒为 image，一对一条，`strength` 取建立时的相似度，`ON CONFLICT` 取历史最大。
- **写入时自动建立**：新图落库 → 找最相关 ≤3 条事实（`linkImageToFacts`）；新事实落库 → 找最相关 ≤3 张图（`linkFactToImages`）。
- **相似度与检索同一降级链**：同空间余弦（阈值 = SIM_CONFLICT 0.65）；向量缺失回退 Jaccard（阈值 LINK_JAC = 0.3，比改口松——沾点边就"闪过"）。
- **查询即强化**：`associationsOf()` 返回联想时给链接记 access_count（与回想同口径）。
- **遗忘即断联**：已归档的记忆不再作为联想返回（她忘了的不会"闪过"）。
- **渲染**：本轮资料块里，事实带 `↳ 眼前闪过他给你看过的一张照片：…`，图像行带 `↳ 顺带想起：…`；回想接口响应带 `links`。

### 9.2 保存频率：贪婪保存，难在回想

原抽取口径"宁缺勿滥、只记稳定事实"与人类相反——人几乎存下一切，**难的是想起来**。
所以翻转：

- **prompts/extract.md 重写**：分两档——核心（importance 0.5–0.9）与细节（0.1–0.3）；细节再琐碎也记，靠低 importance 自然衰减；"宁多勿漏，不确定就低 confidence"。
- **回复后异步补记"共同时刻"**：她的话里的共同经历也抽（`他们聊到……`，importance 压到 ≤0.35），失败静默、不阻塞回复；她沉默或空回复时不抽。
- 回想端的难度不变，由检索打分（0.45 语义 + 0.30 时间衰减 + 0.25 重要性×置信度）与 `applyForgetting` 承担——存得多、想起难，符合人类。

## 11. 要素级特征（2026-12-09 用户确定方向，已实现）

> 除了整图 embedding，要把图片的**主要要素分割出来分别 embedding**。
> 用户拍板：① 裁片不留（向量即弃）；② 检测用 Qwen3-VL（VISION 通道要包围框）；
> ③ 人要素多框（人多就都框，上限 8），其他要素最多 3–4 个按显著度取；
> ④ 图片查询时，库里若有相同要素应当能查到（图查要素）。

### 11.1 流水线（编码阶段插入"检测"）

```
整图 → ① 全局 embedding（§2 已有，v_img）
     → ② 要素检测（VISION 通道，Qwen3-VL，prompts/vision-elements.md）
        输出 JSON 数组：[{label:"耳机", box:[x1,y1,x2,y2], weight:0.6}]
        · 人优先：画面里清晰可辨的人逐个框（上限 8），分不开就框群组
        · 其他要素 ≤3–4 个：面积大/与主题相关的"重点"
        · 坐标归一化 0–1000（Qwen-VL 惯例），weight=显著度 0–1
        · 宁缺毋滥：看不清的不报
     → ③ 本地裁剪（sharp，每要素一个裁片，只存在于内存）
     → ④ 裁片批量 embedding（一次调用，接口支持混合图列表）
     → ⑤ 落库 kind='image-element'（只有拿到向量才落库，见降级）
     → ⑥ 裁片即弃，不落盘
```

### 11.2 存储（复用 memories 表，新 kind）

一张图三类行共存，`group_id` 都挂主行：

| 行 | 内容 | 用途 |
|---|---|---|
| `image` 主行 | 整图全局向量 | 场景语义检索 |
| `image-detail` 概念行 | 文字概念（词向量） | 重绘 prompt 原料，可衰减 |
| **`image-element` 要素行** | **裁片向量** + label + meta{box, weight} | 像素级证据：文字→要素、图→图比对 |

- `text` = label（"耳机"/"男人"），`importance` = 由 weight 映射（显著度低 → 先忘），
  `meta` = {box, weight}；不进主检索池（随主行聚合），衰减与概念行同规则。
- ★ **裁片不留**：要素行的向量和主行图向量一样是"一次机会"——embed 失败不落库、
  不可补算。将来升级身份特征（人脸模型）时，从聊天附件 uploads/ 的原图重新提取
  （§2 的附件与记忆分层保证了这个后路）。

### 11.3 检索：文字查要素 + 图查要素

- **文字 → 要素**（内部可用）：`cos(v_txt("耳机"), v_element)` —— VL 图文同空间的
  直接红利，问的是耳机的**视觉**特征而非词面。
- **图 → 图**（新接口 `POST /api/find-similar`）：输入 = 一张图（dataUrl 或已有
  图片消息的 messageId，后者从 uploads/ 取原图）→ 检测其要素 → 每个要素与库里
  全部 `image-element` 行算余弦 → 返回 ≥ 阈值（SIM_CONFLICT 0.65 起步，标定后调）
  的匹配：`[{imageId, caption, elementLabel, sim}]`，按 sim 排序、同图去重。
- 查询图同样即用即弃。

### 11.4 降级矩阵（追加）

| 层级 | 故障 | 行为 |
|---|---|---|
| 检测 | VISION 不可用 / 检测失败 | 无要素行，退回现状（全局向量 + 文字概念） |
| 裁剪 | sharp 缺失 / 框越界 | 跳过该要素，trace 记录；其余要素照常 |
| 编码 | 要素 embed 失败 | 该要素行**不落库**（裁片已弃，不可补） |
| 兜底 | 本地二元组 embedder | 看不懂图 → 不产生要素行 |

### 11.5 实现要点（已落地）

- **新依赖 sharp**（本地裁剪，Dockerfile 装 linuxmusl 预编译；compose 匿名卷
  `/app/node_modules` 保住镜像依赖不被全目录挂载盖掉；依赖变更要
  `docker compose up -d --build`）。`cropRegion` 用动态 import——sharp 加载失败
  不拖垮服务，要素层静默降级。
- `prompts/vision-elements.md` 检测 prompt；mock-llm 有 `vision-elements` 分支返回固定框。
- 冒烟（`PYGMALION_TEST_IMAGE_EMBED=1` 确定性伪向量，无 key）：
  发图 → 断言 `kind='image-element'` 行落库（label/box 正确）、
  `/api/find-similar` 命中同要素（sim≥0.9）、无对应图消息 404。
- 单元：test-memory 要素块（落库/查同要素/无关查不到/不进主池/回想带要素/归档后查不到）。

## 10. 待定与下一步

1. ~~要素级特征（§11）实现~~ ✅ 已完成（2026-12-09）；
2. 视觉 LLM 具体型号（`VISION_*` 配置；缺省回退 deepseek-flash 原生视觉）；
3. `GEN_*` 文生图通道：复用 DSH image2 已配的那家，还是硅基流动图生成（接口已就位，填配置即生效）；
4. 新空间阈值实际值（`pnpm calibrate` 标定后回填 §4/§11.3）；
5. 图像记忆之间的串台/merge（图-图余弦已可用，第二期）；
6. 身份特征（人脸模型）：从"人"要素行升级，原图可经 uploads/ 后补提取；
7. 音频记忆：`kind='audio'`，下个话题。
