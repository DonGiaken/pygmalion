# Agent 架构与请求结构规范

> 状态：**生效中**。2026-12-04 由用户明确提出，是对所有 LLM 调用结构的约束。
> 本文档的优先级高于其它文档中关于 prompt 组装方式的描述。

---

## 0. 目标（用户原话）

> 我需要实现的是一个类似 agent 的效果。

她不是一个"接话机器人"，而是一个有设定、有记忆、有状态的 agent：
每轮 = **稳定的身份与规则** + **本轮的资料与指令** + **真实的对话流**，三者分开传给模型。

## 1. 请求结构铁律（三条）

发给 LLM 的 `messages` 必须是三段分离：

```
messages = [
  { role: "system", content: 设定块 },     ← ① 她是谁、怎么说话（跨轮稳定）
  { role: "system", content: 本轮资料块 },  ← ② 记忆/状态/话题/倾向/余念/见闻（每轮变化）
  { role: "user", ... },                   ← ③ 纯对话流：只有真实对话
  { role: "assistant", ... },
  ...
]
```

**铁律：**

1. **对话流里只放对话。** user/assistant 消息的内容必须是双方真实说过的话，
   禁止把设定、记忆、指令混进对话消息。
2. **设定块里只放设定。** 她是谁、说话方式、硬约束。不放本轮记忆、不放对话。
3. **本轮资料块只放本轮。** 记忆检索结果、状态、当前聊天状态（话题/open loops）、倾向指令、余念、见闻、时间。
   头一行固定标注「以下资料不是对话」。

## 2. 为什么（发生过的事故）

旧实现把表达基线、人格、自我叙事、记忆、状态、本轮倾向、见闻、记忆边界、
余念、主动起头**全部拼成一个大 system**。后果：

- 模型分不清哪些是"资料"、哪些是"指令"、哪些是"对话"，答非所问；
- 记忆块里的旧事实会被当成当前对话内容接话（"从清单里挑一条"的老 bug）；
- 调试时无法一眼看出"她这轮到底看到了什么对话"。

## 3. 落地

| 层 | 实现 |
|---|---|
| 设定块 | `prompts/expression.md` + `<persona>/persona.md` + `memory/self_narrative.md` → [src/prompt.ts](../src/prompt.ts) `buildIdentityPrompt()` |
| 本轮资料块 | 记忆检索 + 状态 + 当前聊天状态/话题种子 + 倾向 + 余念 + 表达欲/分享欲 + 见闻 + 时间 → `buildContextPrompt()` |
| 纯对话流 | `Session.messages`（只含 user/assistant 真实对话，见 [src/session.ts](../src/session.ts)） |
| 抓包验证 | `.env` 设 `LLM_TRACE=1` 并重启 → `tail -f logs/trace.log`，`req/chat-main` 里应看到恰好两个 system 消息 + 纯对话 |
| SurrealDB 操作 | 同一个开关，同样写 `logs/trace.log`；失败同时写 `logs/errors.log` |

同一条 trace 里还会记录本轮记忆检索结果：`event=memory-retrieved` 带查询、`scopeId`、直接命中和联想命中的文本；`recall` 工具的结果记为 `event=recall-tool`。

旧 `buildSystemPrompt()`（合并串）仅保留给单元测试做兼容断言，线上路径一律走三段式。

## 4. 两阶段流水线（2026-12-06 用户确定）

每一轮的**顺序**固定：

```
收到你的消息
   ↓
① 记忆与状态更新（独立 LLM 调用）
    输入：你这句话；输出：新事实 + 情绪变化
    落库：消息原文写入 SurrealDB；语义事实在回想之后写入
    ★ 数值与状态永远留在数据库/状态文件里，LLM 只给信号，曲线是代码算的
    ★ 模型评分失败可降级为默认强度并记日志；数据库/embedding 失败必须抛出并写日志，
      不能静默用旧记忆或词法相似度继续
   ↓
② 组装提示词（从【刚更新过的】记忆与状态检索）
    三段式：设定块 / 本轮资料块（含到点的余念）/ 纯对话流
   ↓
③ 生成回复（提示词 + 对话历史）
```

与旧实现的差异：抽取从"回复后后台异步"改为"回复前同步"——
她回复时已经记得你这句话。代价是每轮多一次 LLM 调用（约 +0.3~1s）。

每条真实到达的用户消息和每条实际发送的助手消息，都会立即以该消息为线索查询并写回相关记忆的激活；不再要求回复成功或非空。

用户消息的召回前还有一次独立的查询规划请求（`src/memory-planner.ts`）：输入是当前问题 + 最近 6 条对话消息，模型只把它们翻译成 `query`、`createdFrom/createdTo`、`sources` 结构化条件；代码校验并由固定参数化 SurrealQL 执行，模型不生成 SQL。“再想想呢”这类省略句据此恢复上一轮问题。

## 5. 回归守卫

- `scripts/test-prompt.ts`：断言设定块**不含**记忆/状态内容、资料块**不含**人格正文，
  对话流与两块互不渗透。
- 冒烟测试第 3 节：grep mock dump 中设定与资料块各就各位。
- 冒烟测试第 13 节：到点的余念进资料块（"你之前留在心里的事"），不再强制发送。

---

## 聊天模块 × 像行为模块的边界（2026-12-26 定稿）

- **聊天模块**（会话列表 / 历史 / 增量轮询 / 真人互发 / 窗口切换）：只碰 **chatlog
  SQLite**（conversations、messages、members）。**任何情况下不得触发 SurrealDB 查询**，
  包括会话对象的构造——Session 对象可以建（内存里），但不得 ready/readyView/flush。
- **像行为模块**（记忆召回、工作记忆、回应生成、主动搭话、浏览见闻）：只在
  **有消息需要像回应**（或显式后台任务）时才初始化会话并访问 SurrealDB。
- 切换聊天窗口 = 纯聊天模块操作：服务端只换内存引用，零数据库查询；
  消息历史按 `conv` 走 SQLite；前端用 localStorage 缓存消息，打开即显示，服务端数据到达后校正。
- 状态轮询 `/api/state` 在会话未初始化时只返回配置文件/状态文件能算出的轻量状态，
  不得借轮询初始化工作记忆。
- 验收标准（可测试）：切换窗口、轮询、翻历史期间，trace 中 SurrealDB 查询数必须为 0。

## 聊天软件 × 像业务：完全独立（2026-12-29 用户要求）

> 原话：「聊天软件和现在的『像』的业务现在是完全独立的。如果不独立，那么必须独立。」

**聊天软件不知道「当前像」是什么。** 会话是聊天软件的一等公民；每条会话自己
决定它对应哪个像（直聊的成员里有那位像；群聊里有多个像）。

| 操作 | 依赖 | 不得依赖 |
|---|---|---|
| 打开/切换一条会话 | 会话 id（`conv`）+ 成员资格（chatlog SQLite） | 全局「当前像」`currentAvatar` |
| 拉历史 / 增量轮询 | `conv` + 消息游标（seq / at） | 全局「当前像」 |
| 会话列表 | chatlog 的 conversations + members | 全局「当前像」 |
| 发消息 | `conv` → 会话里的像 | 全局「当前像」 |
| 看状态（精力/情绪） | `conv` → 会话的像（`?conv=`） | 全局「当前像」 |
| 回想图 / 图查要素 | 消息所在会话的像 | 全局「当前像」 |

- 实现：`modules/chat/chat.ts` 的 `resolveReadConversation()` 带 `conv` 时**只按会话
  本身解析**（`avatarIdForConversation(conv)`），无 `conv` 的旧式请求才回退到
  "当前像的直聊"（历史兼容）。
- 前端：`openConversation()` 只做 `switchConversationView(conv.id)` —— **不再调用
  `/api/avatars/switch`**（那会连带换全局当前像、换记忆/状态，是之前"点不同联系人
  没切换"的根因：点完停在旧会话上）。首次进入（无 `conv`）打开"最近有消息"的那
  条会话并写进地址栏。
- 状态轮询 `/api/state?conv=<id>`：按会话的像返回状态（该像的当前人格），
  不看全局当前像。
- 「像」的业务（创建/切换像、改人格、语音、头像、记忆/状态管理）全部在
  **设置页**（`/settings`）里，由像模块负责——聊天页只做聊天。
- 验收标准（可测试）：`pnpm mira pagetest` 的「点联系人不再触发切换像（独立）」
  「点联系人按 conv 打开该会话」「切换会话后状态轮询带 conv」。

### 每个像 / 每条会话的东西互不串（2026-12-29）

| 东西 | 作用域 | 在哪里存 / 怎么取 |
|---|---|---|
| 聊天记录 | 会话（`conv`） | chatlog；切到没聊过的会话 = 空白（先清屏再拉） |
| 背景头像 | 像 | `avatar_meta: chat_avatar:<像id>`；`GET /api/avatars?conv=` 按会话的像下发，没有 = 纯色（必须清掉上一个像的 CSS 变量） |
| 语音开关（是否自动转语音） | **像**（存后端） | `avatar_meta: voice_enabled:<像id>`；`GET /api/voice/current?conv=` 读回、`POST /api/voice/enabled` 保存 —— 不写 localStorage 全局 key |
| 音色绑定 | 人格 | `persona_voices`（设置页设置） |
| 状态（精力/情绪） | 会话的像 | `GET /api/state?conv=` |

- 前端不再用 `localStorage["pyg-voice-enabled"]` 这种全局 key：刷新、换设备、轮询都以后端为准，
  按像分开（A 像开了语音、B 像没开，切到 B 就显示关）。
- 切会话时统一刷新：历史（先清屏）、状态、背景头像、语音状态。

### 没有"全局当前像"（2026-12-30 用户定稿）

- **系统里不存在"当前像"这个概念**：谁和谁在聊由**那条会话自己**决定
  （`conv` 的成员 / `?avatar=` 参数）。服务端不再有可变的 `currentAvatar`
  单例，也不再写 `avatar_meta.current_avatar` 标记。
- 请求级解析 `avatarIdFromRequest(url, conv?, explicit?)`：
  `?avatar=` / body.avatarId → `?conv=` 会话的像 → 都没有返回 null。
  `/api/state`、`/api/voice/*`、`/api/history`、`/api/since`、`/api/avatars`、
  `/api/avatars/chat-avatar`、`/api/recall-image`、`/api/find-similar`、
  `/api/personas/*` 全部走它；设置页进入时带 `?avatar=<像id>`。
- 剩余的后台任务（主动搭话 / 浏览 / 遗忘维护 / QQ 通道）用一个
  **后台任务默认像** `defaultTaskTarget`（只在显式 set 像/人格或新建像时更新），
  它不被任何请求读取，只被这些没有请求上下文的定时任务使用。
- 设置仍然**绑像**（不改）：背景头像 `chat_avatar:<像id>`、语音开关
  `voice_enabled:<像id>`、音色绑定 `persona_voices`。

### 投递通知（delivered.notice）

- 聊天层把像的一条消息真正写进聊天库之后，通过契约再发一条
  `delivered.notice`（带 messageId / groupSpeaker / avatarId / personaId）。
  像模块收到后才调用 `logAgentMessage`：更新自己的窗口、状态、驱动力
  （表达欲/分享欲下降）与自身发言记忆。
- 这样遵守"生成不等于送达"：说出去才记账；QQ 群和网页直聊/群聊共用这条路径。
- 群聊里每条消息（人类或像）都会广播给所有像；像是否接话由模型结合内容
  （是否相关、有没有 @ 自己）和表达欲判断。连发上限 `PYGMALION_GROUP_BOT_LIMIT`
  处使用 `forceSilent`：消息仍送达/记账，但不再产生下一轮回复。
- 回复前会按聊天库重建最近窗口，并排除本轮这条消息（聊天侧可能在请求到达前
  已经预记它）。这样群聊里多个像、多个发送者共用聊天库时窗口不会重复或漂移。



