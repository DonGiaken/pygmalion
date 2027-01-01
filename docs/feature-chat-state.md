# 当前聊天状态（短时工作记忆）

> 状态：**已实现**
>
> 这不是长期记忆。长期事实/经历在 Surreal 的 `memory_trace`；短时工作记忆是同一 SurrealDB 里独立的 `working` owner：
> 存「现在在聊什么、她此刻的语气和话量、未说出口的余念、可能发起的话题、表达欲/分享欲」。
> 两者共享数据库，但不共享查询、语义检索和遗忘：工作记忆不参与长期 recalled facts。

## 1. 两层（都在短时工作记忆里）

| 层 | 存储 | 存什么 | 生命周期 |
|---|---|---|---|
| 会话工作记忆 | Surreal `working` owner 里的会话文档 | 当前/paused 话题、open loops、语气、长度倾向、新话题种子、余念、话题候选 | 距上次和这个人说话超过 24h，会话状态回基准；余念最长 7 天，冲动随时间衰减 |
| 像自己的工作状态（每个像一份） | 这个像自己的 working owner 里的状态文档 | 这个像此刻的整体语气/长度倾向，以及表达欲/分享欲 | 只属于这个像，在它自己的会话间共享；24h 没被任何对话刷新就回基准；驱动力被满足后下降，被无视时上升 |

- 运行时读写都在 Surreal；旧的 `memory/chats/`、`memory/minds/`、`memory/virgo-state.json`
  只在第一次加载时作为迁移来源，迁移后不再写入。
- `conversationId` 隔离：A 的话题、open loops、种子不会出现在 B 的提示词里。
- `sourceMemoryIds` 只引用 Surreal 记忆 id，不复制事实正文。
- 工作记忆不生成长期 embedding，不参与语义召回；它不会因为"相似度"被混进长期记忆。
- 它不再是可以静默丢失的纯缓存：数据库读写失败会进入现有的错误日志/失败语义。

## 2. 每轮的流程

```
用户消息
  → 按时间 tick 工作记忆（衰减/过期）
  → paused 话题被用户 cue 到 → 恢复成 active
  → 检索：当前消息 + 当前话题 query + 话题 sourceMemoryIds
  → 提示词：当前聊天状态块
  → 正常生成回复
  → 后台更新这个会话工作记忆（话题摘要、open loops、语气/长度、新话题种子）
  → 轻度把会话倾向带进 Virgo 自己的状态；新的余念/话题种子增加表达欲
```

- 话题更新在**回复之后**（需要看到双方这一轮说了什么）；下一次回想前 `flush` 会等工作记忆写回。
- 更新模型失败/格式不对：保留旧话题，只刷新时间戳。工作记忆写回失败会走现有的错误日志/失败语义。
- 语气和长度只在采样上做轻度调节：会话自己的倾向优先，否则用 Virgo 自己的整体倾向。
  它不覆盖长期 mood、亲密度，也不改人格。

## 3. 会话工作记忆里有什么

```jsonc
{
  "conversationId": "main",
  "updatedAt": "...",
  "lastUserAt": "...",
  "lastAgentAt": "...",
  "topics": [
    {
      "id": "topic-...",
      "title": "换工作",
      "summary": "他最近在考虑辞职，面试结果还没出来。",
      "status": "active",            // active | paused
      "keywords": ["辞职", "面试"],
      "openLoops": ["面试结果还没说"],
      "sourceMemoryIds": ["..."],     // 指向 Surreal
      "startedAt": "...",
      "lastActiveAt": "..."
    }
  ],
  "activeTopicId": "topic-...",
  "tone": "serious",                 // ordinary | serious | playful | tender
  "lengthBias": 1.0,                 // 0.6–1.5，1 是基准
  "pendingTopicSeeds": [
    { "id": "seed-...", "text": "你之前说想学吉他，后来真的买了吗",
      "sourceMemoryIds": ["..."], "createdAt": "..." }
  ]
}
```

约束由代码守，不交给模型：

- 最多 4 个话题，最多 1 个 active，其余 paused。
- 话题 id 只能沿用已有 id，否则新建；模型编的 id 不认。
- `sourceMemoryIds` 只能是这一轮真正回想起来的 id 或旧话题已有的 id。
- 新话题种子最多 3 条；`takeTopicSeeds` 取走即从缓存移除，每条只有一次机会。

## 4. 检索和提示词

- 除用户这句话，再用 active 话题的 `title + summary + keywords` 做一次检索。
- 话题的 `sourceMemoryIds` 直接用 `getByIds` 带进本轮（仍按 scope/source 过滤），
  并作为 `spread` 的激活源。
- 提示词里有一个独立的 `## 当前聊天状态` 块：当前话题、聊到哪了、open loops、
  之前搁下的话头、这轮语气。明确告诉她这是背景，不要复述摘要，也不要宣布"我们在聊……"。
- 新话题种子只有在行为采样到 `initiateTopic`、且用户这轮不是难过/提问时才会注入，
  写成 `# 你之前想到、还没说出口的话头`；模型可以不说。用户接话后自然进入话题线。

## 5. 24 轮上下文窗口

`HISTORY_REPLAY` / `CONTEXT_WINDOW_ROUNDS` 从 12 扩到 24。
窗口负责最近对话的逐字原文；缓存负责话题线、open loops 和短期表达倾向；
Surreal 负责窗口外的长期记忆。三者不是替代关系。

代价：每轮历史 token 约翻倍；`prompt.ts` 里写出的"最近 N 轮"来自 `recentTurns`，必须与常量一致。

## 6. 短时工作记忆还有哪些

- **余念**：`mind.thoughts` 现在存进会话工作记忆文档；每条带 `importance`、`impulse`、
  `status`、`attempts`、`expiresAt`。被提供一次不立即删除；冲动约三天减半，
  用户回应后退出；到 7 天自动过期。
- **话题候选**：`topicOpportunities` 字段和聊天种子放在同一个工作记忆文档里；
  新种子会提高表达欲，主动搭话时可以把它们作为话头材料。浏览触发关联候选还没接。
- **表达欲/分享欲**：每个像各自一份，只属于这个像；在它自己的不同会话间共享，
  不是多个像共享。写了一句话、分享出去会降低
  （每送达一条像消息：表达欲 -0.04 / 分享欲 -0.03）；主动搭话被无视会升高。
  24 小时没有任何刷新就回基准（0.3 / 0.2）。它影响主动搭话阈值，也影响群聊里
  "要不要接话"：群聊提示词会给出当前表达欲数值，越低越倾向不回话。
  网页端每条像消息真正落库后经 `delivered.notice` 契约通知像模块记账，
  所以"说出去"真的会降低表达欲。
- **话题与某个人的匹配**：目前只有关系状态（亲密/退缩）和候选内容，尚未实现
  "这个话题对这个联系人是否合适"的按话题×联系人评估。

## 7. 还没做 / 边界

- 网页登录已支持 host / guest 多账号：guest 由 host 创建，不开放注册；切换账号用右上角「退出」。host/guest 身份关系、会话映射落在 `contacts.sqlite3`，host 跨 guest 的管理视图仍未做（见 plan-multi-contact.md）。
- 会话窗口已从 chatlog 按 conversationId 读取；跨会话的情绪传导走该像自己的 mood + 该像自己的状态文档。
- 余念与话题候选按会话存进工作记忆；旧 `mind.json` / `minds/*.json` / `chats/*.json` 只在 host 首次加载时迁移。
- 话题摘要来自模型，是工作记忆，不是事实；它不写进 Surreal 的事实层。
- 工作记忆更新排在回复生成之后；如果回复最终被发送层取消，它可能已经按"她说了"更新过（工作记忆可自愈，不是事实）。

## 8. 代码入口

- 会话状态结构与时间衰减：`src/chat-state.ts`
- 短时工作记忆持久化、迁移、驱动力：`src/working-memory.ts`
- 余念生命周期：`src/mind.ts`
- 更新提示词：`prompts/chat-state.md`
- 更新调用：`src/extract.ts` 的 `updateChatState`
- 会话接入：`src/session.ts`（`respondTurn` / `updateChatStateAfterTurn`）
- 检索与提示词：`src/prompt.ts`（`buildContextPrompt` / `buildChatStateBlock`）
- 测试：`scripts/test-chat-state.ts`、`scripts/test-prompt.ts`、`scripts/test-memory-session.ts`、`scripts/test-working-memory.ts`
