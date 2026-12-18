# 事实提炼与时间有效性

> 状态：**已实现**
>
> 人类作者要求：需要提炼事实，但事实写入应当在回想之后；
> 事实要能表达「我过去是程序员」这种过去成立、现在不一定成立的情况。

## 1. 每轮的顺序

```
用户消息
  ↓ ① 原文先落库（不丢失，不依赖模型）
  ↓ ② 用这句话检索 SurrealDB，组装本轮提示词（回想）
  ↓ ③ 提示词已定稿后，后台提炼事实（LLM）
  ↓ ④ 新事实、旧事实的结束时间写回 SurrealDB
```

第①步是**原文记忆**（episodic，`conversation-memory.ts`），仍然在回想之前保存 ——
聊天记录和消息本身不能因为模型调用失败而丢。
第③④步是**语义事实**（semantic，`extractFactsAfterRecall`），排在回想之后，
因此新提炼出的事实不会挤进同一轮的回忆，也不会自己引用自己。

提炼时会把这轮已经回想到的旧事实（`recalled`）一起给模型，
只用于判断「用户是否明确说了某件旧事已经结束」。

主语按当前联系人确定：host 用「他」，guest 用联系人显示名；模板里的
`{{contact}}` 在运行时替换。

## 2. 事实的时间属性

每条事实除了 `createdAt`（她什么时候知道）之外，还有一组**现实有效期**：

| 字段 | 含义 | 例 |
|---|---|---|
| `validFrom` | 这件事在现实中开始成立的时间；null = 不知道 | 「2020 年开始当程序员」→ 2020-01-01 |
| `validTo` | 这件事不再成立的时间；null = 不知道/仍成立 | 「过去是程序员」→ 这句话发生的时间（上界） |

两套时间不能混：

- `createdAt` / `evidence.occurredAt`：**认知时间**（什么时候听到的）
- `validFrom` / `validTo`：**事实时间**（这件事什么时候成立）

现有 `strength` / `stability` / 归档也保留，但它是**记忆可及性衰减**，不是事实过期：
忘掉和「这件事已经不再成立」是两回事。

### 例子：我过去是程序员

用户说「我过去是程序员」：

```json
{
  "text": "他过去是程序员",
  "tense": "past",
  "validFrom": null,
  "validTo": null
}
```

代码用这句话的发生时间补齐 `validTo`（没有明确结束时间时，只能确定
「至少到这句话说完时已经不是现状」，更早的结束时间不知道）。
注入提示词时会标成：

```
- 他过去是程序员（过去的事，现在不一定成立）
```

用户后来说「我现在失业了」，且这轮回想起了上面那条：

- 新事实「他现在失业了」：`validFrom` = 这句话的时间，`validTo` = null
- 旧事实「他是程序员」：模型在 `invalidates` 里给出 id，代码把 `validTo` 设到这句话的时间

**只是说「过去是」不会自动结束现在的事实** —— 它只描述过去。
只有用户明确说「现在不是了 / 不干了 / 早就不住了」才结束旧事实。

## 3. 提炼输出

`prompts/fact-extract.md` 要求模型输出：

```json
{
  "facts": [
    {
      "text": "他过去是程序员",
      "confidence": 0.9,
      "importance": 0.6,
      "keywords": ["程序员", "职业", "过去"],
      "tense": "past",
      "validFrom": null,
      "validTo": null
    }
  ],
  "invalidates": [
    { "id": "这轮 recalled 里的某个 id", "validTo": "2026-12-16" }
  ]
}
```

- `tense` 只用于补全缺失端点：`past` → `validTo` 默认是发言时间；
  `present` → `validFrom` 默认是发言时间。
- 明确给出的日期优先；日期解析失败按 null，不编日期。
- `invalidates` 只能引用这轮 `recalled` 里出现的 id；代码还会校验 scope、
  observer、主体，不能跨会话或改掉别人的事实。
- 模型调用/解析失败 = 这轮没有提炼出东西，不阻塞对话；
  数据库写入失败仍由 `flush` 暴露。

## 4. 边界（还没做）

- 将来才发生的事（「下个月辞职」）如果模型没给出明确日期，`validFrom`/`validTo`
  都是 null；目前靠事实文本里的「下个月」保留将来感，时间过去后不会自动变成过去。
- `validFrom` / `validTo` 是区间，不表达「2020–2022 是程序员，2024 又回去」这种
  同一职业的多段历史；目前需要多条事实各带各的区间。
- 提炼和回忆各调一次模型，每轮多一次后台调用；它不阻塞回复，但会计入成本。
- 原文记忆仍在回想之前写入，所以当前这句话本身仍可能被检索回来；
  这是「原文永远不丢」和「不重复注入」之间的取舍，尚未单独过滤。

## 5. 代码入口

- 提炼：`src/extract.ts`（`extractFacts` / `coerceFactExtraction`）
- 提示词：`prompts/fact-extract.md`
- 顺序：`src/session.ts`（`extractFactsAfterRecall`，在 `buildContextPrompt` 之后）
- 写入与有效期：`src/memory.ts`（`addFacts` / `closeFacts`）、`src/memory/model.ts`
- 渲染：`src/prompt.ts`（`validityLabel`）
- 测试：`scripts/test-memory.ts`、`scripts/test-prompt.ts`、`scripts/test-memory-session.ts`
