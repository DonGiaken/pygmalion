# 对话 → 记忆 → 状态 → 行为

> **记忆部分更新**：当前以 [联想式记忆增量实现](feature-associative-memory.md) 为准。memory 保存有来源与认识边界的表征，不一律是“事实”；候选检索不写回，仅明确激活影响可及性/稳定性，不能提高真值置信度。状态与行为层仍独立，本轮未决定自主反思或情绪巩固策略。

> 三层流水线：每一次对话形成她的 memory，memory 改变她的 status，
> status（和 memory）再实时影响 behavior —— 但三者**分家**：
> memory 记事实，status 记状态，behavior 只存基准概率。

---

## 架构总览

```
对话
 ├─→ 抽取（extract.ts）─────→ memory（facts：事实 + 置信度/重要性 + 关键词）
 │         │
 │         ├─ moodDelta ────→ status（affect：情绪）
 │         └─ applyFactStatus ─→ status（亲密度、在意话题 cares）
 │
 ├─→ 时间 ──────────────────→ status 衰减（情绪回基线、亲密度回落、cares 淡化）
 │
 └─→ 每轮回复前：
       status ──computeSignals──→ modifiers ──→ behavior 概率
       memory ──关键词命中──────→ memoryModifiers ─→ behavior 概率（+ 余念）
       status + memory + persona ──────────────→ prompt 内容
```

**边界**（为什么要分开）：

- **memory** = 她记得的事实。只增不减（有归档），有置信度。
- **status**（`src/affect.ts`，落盘 `affect.json`）= 她此刻的状态：
  情绪 mood、亲密度 intimacy、退缩 withdrawal、精力 energy、
  **在意话题 cares**。会随时间衰减，每轮都变。
- **behavior**（`behavior.json`）= 人格的基准频率。整场会话不变，
  只被 status/memory 实时调制，绝不反过来改配置。

---

## 两条"记忆 →"通道（2026-12 补上）

之前只有一条窄通道：抽取出的 moodDelta 短暂作用于情绪。
**她记得的内容从来不改变状态，也从来不改变行为** ——
他失业了、失眠了，她记得事实，但状态和行为毫无反应。

### 1. 记忆 → 状态：`applyFactStatus`（src/affect.ts）

抽取到事实后（异步，不阻塞回复）：

- **亲密度**：每条 importance ≥ 0.7 的事实 +0.004，每轮封顶 +0.02。
  了解加深，关系就该加深一点。
- **在意话题 cares**：事实的关键词累积成 `{topic, weight}`，
  每个 +0.25、封顶 1、只留前 30；随 applyDecay 每天衰减约 8%，
  低于 0.05 丢掉 —— 他很久不提，她就不再总想起。
- cares 还进状态描述（`describeAffect`），影响 prompt 内容：
  "你很在意这些话题（他说起时你会更上心）：……"。

### 2. 记忆 → 行为：`memoryModifiers`（behavior.json）

每轮回复前，取**最重要的 12 条事实**的关键词，去命中配置里的主题规则：

```json
"memoryModifiers": [
  { "topics": ["失业", "被裁", "找工作"], "x": { "comfort": 1.4, "giveAdvice": 0.5 } },
  { "topics": ["失眠", "睡不着", "熬夜"],   "x": { "comfort": 1.3, "askQuestion": 0.7 } },
  { "topics": ["讨厌被问", "别问了"],       "x": { "askQuestion": 0.4 } }
]
```

命中的乘数作用在 modifiers（状态信号）之后、bounds 之前 ——
和状态调制共用同一条公式，最后统一夹紧。`x` 的 key 可以是任何 act 名，
也可以是 `"afterthought"`：**聊到她在意的事，更容易留下余念**。

---

## 为什么是"近期"记忆

记忆很大，行为调节只该看她现在最上心的那部分：
`memory.topByImportance(12)` 的关键词（和窗口/检索的取舍同一个道理）。

## 测试

- `pnpm mira check`：memoryModifiers 乘数合并、采样概率集成、无关主题不变。
- `pnpm mira longrun`：applyFactStatus 的亲密度封顶、cares 累积/封顶/衰减。
- 全部离线、确定性，不需要 API key。
