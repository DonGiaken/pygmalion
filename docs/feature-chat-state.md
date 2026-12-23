# 当前聊天状态（短期工作缓存）

> 状态：**已实现**
>
> 这不是长期记忆。长期事实/经历在 Surreal；这里存的是「现在在聊什么、她此刻的语气和话量」。
> 按 conversationId 分文件，为将来的多联系人做准备。

## 1. 两层

| 层 | 文件 | 存什么 | 生命周期 |
|---|---|---|---|
| 某个会话的缓存 | `memory/chats/<conversationId>-<hash>.json` | 当前/paused 话题、open loops、语气、长度倾向、新话题种子 | 距上次和这个人说话超过 24h 清零；2h 后开始向基准衰减 |
| Virgo 自己的状态 | `memory/virgo-state.json` | 她此刻的整体语气/长度倾向（跨会话） | 24h 没被任何对话刷新就回基准 |

- 两者都是缓存：丢了/坏了只是回到基准，不影响 Surreal 记忆、人格、长期 `affect.json`。
- `conversationId` 隔离：A 的话题、open loops、种子不会出现在 B 的提示词里。
- `sourceMemoryIds` 只引用 Surreal 记忆 id，不复制事实正文。
- 不使用 SQLite；就是 JSON 文件。

## 2. 每轮的流程

```
用户消息
  → 按时间 tick 缓存（衰减/过期）
  → paused 话题被用户 cue 到 → 恢复成 active
  → 检索：当前消息 + 当前话题 query + 话题 sourceMemoryIds
  → 提示词：当前聊天状态块
  → 正常生成回复
  → 后台更新这个话题缓存（话题摘要、open loops、语气/长度、新话题种子）
  → 轻度把会话倾向带进 Virgo 自己的状态
```

- 话题更新在**回复之后**（需要看到双方这一轮说了什么）；下一次回想前 `flush` 会等它落盘。
- 更新模型失败/格式不对：保留旧话题，只刷新时间戳。缓存失败不标记"记忆写入失败"。
- 语气和长度只在采样上做轻度调节：会话自己的倾向优先，否则用 Virgo 自己的整体倾向。
  它不覆盖长期 mood、亲密度，也不改人格。

## 3. 缓存里有什么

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

## 6. 还没做 / 边界

- 网页登录已支持 host / guest 多账号：guest 由 host 创建，不开放注册；切换账号用右上角「退出」。host/guest 身份关系、会话映射落在 `contacts.sqlite3`，host 跨 guest 的管理视图仍未做（见 plan-multi-contact.md）。
- 会话窗口已从 chatlog 按 conversationId 读取；跨会话的情绪传导走全局 mood + `virgo-state.json`。
- 余念按会话存到 `memory/minds/<safe-conversation>.json`；旧 `mind.json` 只在 host 首次启动时迁入当前会话。
- 话题摘要来自模型，是工作记忆，不是事实；它不写进 Surreal 的事实层。
- 缓存更新排在回复生成之后；如果回复最终被发送层取消，缓存可能已经按"她说了"更新过（缓存可自愈，不是记忆）。

## 7. 代码入口

- 缓存与时间：`src/chat-state.ts`
- 更新提示词：`prompts/chat-state.md`
- 更新调用：`src/extract.ts` 的 `updateChatState`
- 会话接入：`src/session.ts`（`respondTurn` / `updateChatStateAfterTurn`）
- 检索与提示词：`src/prompt.ts`（`buildContextPrompt` / `buildChatStateBlock`）
- 测试：`scripts/test-chat-state.ts`、`scripts/test-prompt.ts`、`scripts/test-memory-session.ts`
