# 功能规格（讨论稿）：从作品提取角色 —— 人格画像与经历记忆

> 状态：**讨论中**（本对话负责此子功能，先定方案后实现）
> 相关先例：`docs/mira-spec.md`、`docs/persona-registry.md`、
> `docs/memory-surreal-migration.md`、`scripts/mira-build.ts`。

---

## 0. 一句话定义

输入一部文学或影视作品（用户自备文本/字幕），自动：

1. 识别其中的**角色**；
2. 分析每个角色的人格构成，映射为与现有引擎**同构的人格**（大五 + 四维分数 +
   行为参数 + 人格说明书）——"制成像"；
3. 把角色在作品中的**经历**按故事内时间轴提取为事件，投影成该角色的记忆
   （episodic / semantic / 自我叙事），写入 **SurrealDB**；
4. 产物在人格注册表中以 `kind = character` 入册，由现有引擎**零改动直接运行**、
   可聊天。

---

## 1. 为什么能复用 mira 路线

mira build 已经是一条完整的「语料 → 可运行人格」管线：

```
语料解析(corpus.ts) → L3 风格实测(style.ts → behavior.json)
  → LLM 反推五维(mira-persona.md → config.json + persona.md)
  → 事实抽取(mira-facts.md → SurrealDB memory_trace，保留原始时间戳)
  → 自我叙事(self-narrative.md) → 状态初始化(affect/mind)
```

本功能是同一管线的"作品版"，差异只有三处：

| 维度 | mira（残像） | character（作品角色） |
|---|---|---|
| 输入 | 聊天记录（单边语料） | 作品文本（台词 + 旁白 + 动作） |
| 目标 | 用户自己 | 作品里的角色 |
| 新增阶段 | — | ① 角色识别 ② 事件时间线 ③ 角色视角投影 |

关键复用点（全部已验证可用）：

- `coerceTraits` / `personaConfigFromTraits`（`src/mira-persona.ts`）——
  五维分数 → 完整 `PersonaConfig`，分数有界、形状校验、失败整体判废；
- `extractStyle` / `behaviorFromCorpus` —— 台词文本实测出行为参数，
  符合项目铁律「提示词管不住统计性质」；
- `MemoryStore` + SurrealDB（`pyg_memory_v1_*`）—— 证据
  `source = "external"`、`sourceRef` 指向章节，天然支持"外部素材"来源；
- 人格注册表 —— `kind` 列已存在（`persona | mira`），加一个
  `character` 值即可；多人格 UI（顶栏下拉 + 人设面板）已实现。

---

## 2. 管线总览（五阶段）

### 阶段 0：素材规范化

- 格式：v1 优先**小说纯文本**（章节切分）；字幕（SRT/VTT，带时间码）与剧本
  格式列入 v2。
- 切分成**章节/场景 id**（作品内唯一），作为后续幂等、断点续跑、证据引用的锚点。
- 数据放 `data/works/<workId>/`（gitignored，用户自备，同 `mira/corpus.jsonl`
  不提交）。**不内置、不抓取受版权保护的作品内容。**

### 阶段 1：角色识别

- LLM 按批识别：名字、别名、性别/代词、身份、外貌、说话风格线索、
  与其他角色的关系；输出角色清单 + 出场章节索引。
- 名字归一化（同人多名/昵称/指代）。
- 范围开关：只做主角 vs 全部有台词的角色。

### 阶段 2：人格画像（"制成像"）

- 证据集 = 角色全部台词 + 旁白对其性格/行为的直接描写 + 他人评价。
- 五维分数：LLM 反推（温度 0，复用 `coerceTraits`）；
- 行为参数：台词文本跑 `extractStyle` / `behaviorFromCorpus` 实测
  （条数分布、长度、标点、提问率、emoji、口头禅）；
- 产出 `PersonaConfig`（`generatedBy = "character-build(work=<id>)"`）+
  `persona.md`（附原文台词摘录）+ `behavior.json`，写盘并 `syncPersonaFromDisk`。
- ⚠️ 依赖项：`prompts/` 目前**硬编码代词「她」**（persona-registry.md 已记
  TODO）。男性角色必须先给 `PersonaConfig` 加 `pronoun` 字段并模板化提示词，
  否则此功能会被卡住。

### 阶段 3：事件时间线提取（作品级，一次提取）

- 按章节分批（复用 mira `BATCH` 模式）抽取事件：故事内时间、地点、参与者、
  发生了什么、因果/前置事件。
- 时间轴坐标：**章节序号 + 章节内位置为主**；作品有明确年代/日期时记录
  `storyDate` 为辅（跨部系列、时间跳跃、闪回）。
- 每个事件带**参与者列表**和**原文引文**（`sourceRef` → 章节/行）——
  为多角色投影与记忆溯源留接口。

### 阶段 4：记忆投影（按角色）

- 角色视角过滤：只投影该角色**亲历/亲知**的事件（决定权见 §3.1）。
- episodic：事件本体（何时何地与谁发生了什么）→ 现有 fact/evidence 机制写入，
  `source = "external"`、`sourceRef = 章节`、`episode` 分组；
- semantic：角色对自身/他人/世界的稳定认知
  （「我父亲死于我七岁那年」）→ 现有 fact 语义，`validFrom/validTo` 表达
  「在故事某段成立、之后不再成立」；
- self-narrative：第一人称自我叙事（复用 `prompts/self-narrative.md` 模式）。
- **记忆时间戳策略**：故事内时间映射为**合成 epoch 时间（保序）**，与
  mira-build「用原始时间戳」同理 —— 衰减与 recall 的时间加权按**作品内先后**
  算，不按 build 当天。

### 阶段 5：入册与运行

- 注册表 `kind = "character"`，sessions 惰性创建，网页顶栏下拉即可选择；
- 引擎零改动（pronoun 解决后）。

---

## 3. 设计决定（2026-12 讨论结论，已拍板）

### 3.1 记忆边界：**亲历视角**（已定）

- 角色只记得自己在场/亲知的事 —— 角色真实、有戏剧性反讽、不泄露他人秘密；
- 提取时按出场表过滤（阶段 4 视角投影）。

### 3.2 激活点：**固定为全书完结后**（已定，架构预留）

- 她记得全部亲历，人设完整；故事时间轴照常入库；
- 可选激活点（按章节"她活到第几章"、spoiler 控制、时间旅行）列入后期，
  本版在记忆 schema 上预留故事时间坐标，不做过滤。

### 3.3 伦理定位：**角色是像，可重建；完全沉浸扮演**（已定，用户拍板）

- **可替换性**：作品角色是可重建的造像（重新 build、删除、参数可调）；
  但同一 id 的**已有聊天记忆**仍不可覆盖（同 mira `--force` 只换人格文件、
  不动记忆的底线）。
- **完全沉浸**：角色不承认自己是虚构角色，不破壁。**这是用户明确的选择**，
  与"演人"的顾虑做了取舍 —— 沉浸体验优先。
- ⚠️ 记录在案的边界：硬原则"不伪装人类"（README 原则 3）只约束活体 her，
  不适用于作品角色；但 UI 与文档必须**明确标注角色的虚构来源**（人设面板、
  角色列表），防止用户混淆"她"与"她扮演的人"。

### 3.4 构建范围：**与项目结构联动**（待定，见 §10）

- 是否独立成平行项目、是否作品级多角色，取决于"人格协议"的定法。

### 3.5 介质：**v1 小说文本优先**（已定）

- 字幕（SRT/VTT）列入 v2；vision 画面通道列入 v3。

---

## 4. SurrealDB 落库设计（两个选项）

**选项 A：完全复用 MemoryStore（v1 底线）**

- 角色记忆直接走 `personas/<charId>/memory` owner，零新表、零 schema 改动；
- evidence `source = "external"`、`sourceRef = "<workId>/<chapterId>"`，
  记忆可溯源到原文；
- 缺点：作品本体（章节/事件原文）不在库里，重跑或加角色要重新读原文。

**选项 B：新增作品本体表（演进方向）**

- 新增 `pyg_work_v1_*`（work / chapter / event / character）存作品本体：
  事件一次提取、多角色共享、单角色重建不重跑作品抽取；
- 记忆 trace 通过 evidence 的 `sourceRef` 引用本体事件；
- 建表沿用现有模式（连接时 `DEFINE TABLE IF NOT EXISTS`，幂等）。

**建议**：A 先落地跑通全链路；B 在多角色（§3.4）正式立项时演进。

---

## 5. 成本、幂等与断点续跑

- LLM 调用估算（一部 50 章小说、1 个角色）：
  角色识别 1 + 人格反推 1 + 事件抽取 ~25–50 批（每批 1–2 章）+ 自我叙事 1；
  每条记忆 1 次 embedding（4096 维）。
- 幂等键 = 章节/事件 id，可重复运行；`--limit` / `--resume` 支持；
- 默认 **DRY-RUN**（mira 模式），`--yes` 真跑；
- 错误处理按 AGENTS.md：抛出 + 写 `logs/errors.log`，抽取失败可汇总但
  持久化失败立即停止、绝不静默降级。

---

## 6. 保真与验证（怎么知道"像不像"）

项目已实测 LLM 当裁判不可靠（自洽率 50%），沿用测量文化：

- **台词分布对照**：行为参数来自实测台词，天然保真；
- **记忆保真**：事件带原文引文，抽样核对「角色记忆只含其在场事件」；
- **人格一致性**：从作品中生成问答基准集，答案必须能在原文找到依据，
  检查编造（canon 冲突检测 —— 也是守卫层的试水场景）；
- **时间线一致性**：抽取事件排序 vs 原文顺序。

---

## 7. 分阶段计划

| 阶段 | 内容 |
|---|---|
| **v1** | 小说文本、单角色、固定激活点（完结后）、CLI（`pnpm character build <work> --id=...`）、复用引擎、DRY-RUN 默认 |
| **v2** | 作品级多角色共享本体（§4 选项 B）、作品库页面、字幕格式 |
| **v3** | 激活点选择（时间旅行/spoiler 控制）、vision 画面证据、跨作品系列 |

## 8. 明确不做（v1）

- 自动抓取网络作品内容；内置任何受版权保护的文本；
- 角色外观/立绘生成（另属「像」/图像域，见 docs/discussion-multimodal-binding.md）；
- 改动人模块核心；改守卫层（可顺带试点，不作为交付项）。

---

## 9. 人格协议与项目结构（讨论中 —— 本对话的下一议题）

用户提议：**把角色提取单独做成一个平行于 Pygmalion 的项目**；两者生成的
人格符合同一个标准 —— **人格协议（Persona Protocol）**。协议目前尚未定义。

### 10.1 为什么这个方向是对的

- 提取管线（批量 LLM、长任务、成本重、可断点续跑）与聊天运行时
  （低延迟、常驻）是两种完全不同的运营形态，拆开各自演进是合理的；
- 一个"造像工厂"可以有多个宿主（Pygmalion、dafeiyu、未来的产品），
  协议是唯一的耦合点 —— 先定协议，两边就不会漂移；
- 作品素材（`data/works/`）与私人聊天数据（记忆库）本就该隔离。

### 10.2 人格协议需要覆盖什么（草案范围）

Pygmalion 已有一份**事实标准**（`PersonaConfig` + `BehaviorSpec` +
`persona.md` + 记忆 schema `pyg_memory_v1_*`），协议把它正式化并加版本：

| 部分 | 内容 | 现状 |
|---|---|---|
| identity | id / displayName / kind / pronoun / generatedBy / provenance（作品与语料来源） | 已有，缺 `pronoun` 与 provenance 字段 |
| traits | 大五 + 四维分数 + bands + typeLabel + chronotype + moodBaseline | 已是事实标准 |
| behavior | BehaviorSpec（可测参数：条数/长度/标点/提问率/emoji/词表） | 已是事实标准 |
| narrative | persona.md（人格说明书）+ self_narrative.md（第一人称） | 已是事实标准 |
| memory | 记忆记录 schema（trace/evidence/episode/binding/relation/activation/link）+ 交换格式（导出 JSONL）+ 故事时间坐标 | 运行时是 SurrealDB；交换格式待定 |
| appearance/voice | 像/音色引用（可空，v1 不含） | 已有注册表 |
| version | 协议版本号，宿主拒绝不兼容产物 | 待加 |

### 10.3 项目结构的三个选项

**A. 现在就拆独立项目（"造像工厂"平行仓库）**

- ✅ 边界最干净、各自 CI/部署独立；
- ❌ 协议必须先定死（否则两边各写一份重复的 LLM/embedding/SurrealDB 客户端、
  日志与错误处理约定），在协议还没定的今天拆仓，等于先把漂移风险建起来。

**B. Monorepo（packages/persona-protocol + packages/atelier + apps/pygmalion）**

- ✅ 一份代码库、协议是共享 package，drift 最小；
- ❌ 对当前单包结构是一次大重构（pnpm 已就绪，但 src/ 拆分、路径、测试
  全部要动），与"先跑通再拆"的节奏冲突。

**C. 先留在仓内，但按协议边界开发（推荐）**

- 提取侧（`src/character/` + `scripts/character-build.ts`）**只通过协议产物
  与运行时交互**：build 输出一份自描述的协议工件（目录或归档），
  Pygmalion 增加一个通用入口 `pnpm persona import <bundle>`；
- 协议本身作为本对话的第一交付物先行定义（草案 → 双方落库格式 → 版本号）；
- 好处：不赌项目形态 —— 协议稳定后，把提取侧整个搬出去只是"打包决策"，
  不是"架构决策"；即使永不拆分，协议也让 `mira build` 与
  `character build` 收敛到同一出口，消除两条写盘路径。

**建议**：走 **C**。本对话下一步先起草《人格协议》草案
（`docs/persona-protocol.md`），把 identity/traits/behavior/narrative/memory
交换格式与版本规则定下来；角色提取按协议实现、按协议导入。

---

## 10. 代码落点（草案，随 §9 结论调整）

```
src/character/            角色域模块（纯函数，自持，仿 src/persona、src/mira-persona.ts）
  types.ts                作品/章节/事件/角色领域类型
  work.ts                 章节切分、字幕解析、id 生成
  events.ts               事件时间线 → 记忆投影（合成时间戳、视角过滤）
scripts/character-build.ts  编排入口（仿 mira-build.ts）
prompts/character-*.md      角色识别 / 人格反推 / 事件抽取 / 自我叙事
data/works/<workId>/        用户自备素材（gitignored）
registry：personas.kind = "character"（+ works 表，若选 §4 选项 B）
```
