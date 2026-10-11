# Pygmalion

> *eburnea virgo* — 象牙少女

情感陪伴型机器人。**长期关系型**，单用户，数据本地。

---

## 为什么叫这个名字

取自奥维德《变形记》卷十：塞浦路斯的雕刻家皮格马利翁厌恶女性，却用象牙雕出一尊
完美的少女像，并爱上了自己的作品。爱神阿佛洛狄忒被他的痴情打动，赐予雕像生命。

值得注意的是：**在古典文本中，这尊雕像始终没有名字。**

- 奥维德通篇只称她 *eburnea virgo*（象牙少女）、*simulacrum*（塑像）。
- **Galatea（伽拉忒亚）** 是 18 世纪才追加的名字，一般认为始于 1762 年卢梭的短剧。
- 希腊神话中另有一位同名的 Galatea，是涅柔斯之女、海仙女，与波吕斐摩斯的故事相关
  ——那是完全不同的一个人物。

所以本项目以造物者之名命名，而非以作品之名。这是一个有意的选择。
默认人格目录 `virgo/` 同样呼应这一点。

---

## 快速开始

```bash
pnpm install
cp .env.example .env     # 填写 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
pnpm chat
```

任何 **OpenAI 兼容**接口都可以：DeepSeek / OpenAI / Moonshot / 本地 vLLM 等。

没有 API key 也能验证整条链路：

```bash
node scripts/mock-llm.mjs &              # 冒充接口
LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=x LLM_MODEL=mock pnpm chat
bash scripts/smoke-test.sh               # 16 项端到端检查
```

生成一个新的她：

```bash
pnpm new-persona <id> [--seed=N] [--force]
```

> ★ 默认**拒绝覆盖**已存在的她 —— 人格不换，重新生成等于换人。

CLI 内可用命令：

| 命令 | 作用 |
|---|---|
| `/state` | 查看状态（精力、情绪、亲密度、退缩） |
| `/memory` | 查看她记得的事 |
| `/reset` | 清空这轮对话的上下文（**不影响记忆**） |
| `/exit` | 退出 |

环境变量：

| 变量 | 说明 |
|---|---|
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | 接口配置 |
| `PYGMALION_PERSONA` | 人格目录名，默认 `virgo` |
| `PYGMALION_DELAY` | `1`（默认）模拟真人发消息间隔；`0` 立即输出 |

---

## 项目结构

```
docs/                          设计文档（讨论结论的封存）
  spec-subject.md              主体：人格 / 状态 / 表达 / 守卫 / 主动性
  spec-expression-baseline.md  表达层基线（L1 通用 + L3 硬约束）
  feature-personality-init.md  人格初始化与大五问卷匹配
  feature-social-browsing.md   社交浏览与外部接触（未实现）

prompts/                       提示词（数据，不是代码）
  expression.md                表达基准的可执行版（L1 + L3）
  extract.md                   记忆抽取器
  self-narrative.md            自我描述

virgo/                         默认人格
  config.json                  四维分数、分档、作息、情绪基线
  persona.md                   行为化的人格描述（由生成器产出，勿手改）
  memory/                      ★ 她的记忆（已 gitignore，私人数据）
    facts.jsonl                关于用户的事实
    facts.archive.jsonl        被遗忘（归档）的事实
    affect.json                情绪与关系状态
    history.jsonl              对话历史
    self_narrative.md          她的自我描述

scripts/
  mock-llm.mjs                 开发用 mock 接口（无需 API key）
  smoke-test.sh                端到端冒烟测试

src/
  index.ts                     CLI 对话循环
  prompt.ts                    prompt 组装
  llm.ts                       OpenAI 兼容客户端
  state.ts                     精力曲线
  affect.ts                    情绪 / 关系 / 退缩 / 主动性
  memory.ts                    记忆存储、检索、去重、遗忘
  extract.ts                   记忆写回管线
  persona-gen.ts               L2 人格生成器
  new-persona.ts               生成人格的 CLI
  types.ts                     共享类型
  paths.ts                     路径
```

---

## 架构要点

### 主体四层

| 层 | 内容 | 可变性 | 状态 |
|---|---|---|---|
| 人格 | 她是谁（**分数**，不是标签） | 几乎不变 | ✅ |
| 状态 | 精力、情绪、亲密度、退缩 | 快速变化 | ✅ |
| 表达 | 每次生成时如何说话 | 每轮决定 | ✅ |
| 守卫 | 一致性检查 | 生成后校验 | ❌ 未实现 |

核心公式：**反应 = f(人格分数, 当前情境, 当前状态)**

### 已确立的几条硬原则

1. **表达基准是 reference，不是 rule。** 偏离是常态，但偏离要**由情境驱动**，不是随机。
2. **外部互动只能影响状态，不能影响人格。** 她会在外面经历事情、会因此有情绪，但不会因此变成另一个人。
3. **不伪装人类。** 不声称有人类的身体、经历、家庭、生理状态。被问到就承认。
4. **不换人。** 人格不可重配 —— 可替换性与主体性互斥。
5. **她会受伤、会退缩。** 用户冷淡时，她的主动会后退，而不是无条件等待。
6. **精力用行为体现，不用语言声称。** 不说"我困了"，而是回得短、回得慢。
7. **情绪相对她自己的基线判断**，不用绝对阈值 —— 否则基线偏低的人永远显示"情绪差"。

### 记忆的三条规则

见 `docs/feature-personality-init.md` §5：

| 重合度 | 处理 |
|---|---|
| ≥ 0.85 | 视为重复，刷新时间与置信度 |
| 0.5 – 0.85 | 视为**可能矛盾**，两条都留，prompt 里提示"可以问一下" |
| < 0.5 | 新增 |

遗忘：`寿命 = 20 + 重要性×400 + 置信度×60` 天，超期**归档而非删除**。

---

## 当前进度

- [x] 表达基准（L1 + L3）成文并落地为 prompt
- [x] 精力曲线状态机（晨型 / 夜型，支持漂移）
- [x] 情绪与关系状态（惯性、衰减、修复期）
- [x] 退缩机制与主动性（三次没回就不再主动）
- [x] **记忆层**：抽取、检索、去重、冲突检测、遗忘、持久化
- [x] **L2 人格生成器**（16 型 × 分档随机 → 行为化描述）
- [x] CLI 对话链路 + 端到端冒烟测试（16 项全通过）
- [ ] 守卫层（一致性检查）
- [ ] L2 生成器接入大五问卷（目前是纯随机）
- [ ] 社交浏览（见 `docs/feature-social-browsing.md`）
- [ ] 印象条目（impressions）尚无生产者

## 已知限制

- **印象层（impressions）只有 schema，没有生产者** —— 它来自社交互动，社交未实现
- **大五问卷未接入** —— 目前人格是纯随机生成，`docs/feature-personality-init.md` 的匹配流程还没做
- **没有向量检索** —— 用字符二元组 + 时间衰减 + 重要性加权。事实多了以后需要升级
- **守卫层未实现** —— 没有"她今天不像她"的检测
- **情绪只有效价，没有唤醒度**

---

## 相关线索

- 奥维德《变形记》X.243–297（故事原典）
- 萧伯纳《皮格马利翁》（1913）→ 音乐剧《窈窕淑女》（1956）
- 「皮格马利翁效应」（罗森塔尔与雅各布森，1968）
- IPIP 大五人格题库：[ipip.ori.org](https://ipip.ori.org/)
- 中国神话对照：女娲造人、画中人母题、《聊斋志异·画壁》、《列子·汤问》偃师造倡
