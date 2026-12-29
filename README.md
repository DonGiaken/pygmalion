# Pygmalion

> *eburnea virgo* — 象牙少女

情感陪伴型机器人。**长期关系型**，部署内有一个 host 主人账号和若干 guest 访客联系人（各自独立聊天/关系状态）。记忆主库为**独立 SurrealDB 4.1.0 服务**，Compose 管理，数据显式绑定到 `data/memory-surreal/`，应用通过官方 SDK 连接；可用 SurrealQL/Surrealist 手动访问线上数据库；聊天记录/人格注册表/联系人/网页账号仍使用 SQLite。

> **记忆存储已切换**：旧 `memories.sqlite3` 已一次性迁入 SurrealDB 并删除；运行时只读写 SurrealDB。每条聊天消息先保存，模型只评定初始 `strength`，不决定是否记住；提炼出的事实排在**回想之后**写入，带 `validFrom` / `validTo` 现实有效期（「我过去是程序员」不等于现在也是）。原 Qwen embedding 配置继续使用；自动召回和 `recall` 使用 SurrealDB HNSW KNN。见[部署与聊天重建指南](<docs/memory-surreal-migration.md>)与[事实提炼与时间有效性](<docs/feature-fact-extraction.md>)。开发测试不读取真实聊天或调用真实模型。

> **短时工作记忆**：话题线、未说完的线索、短期语气/长度、余念和表达欲/分享欲保存在 SurrealDB 的独立 `working` owner 中，和长期记忆分开，不参与语义召回；旧 `memory/chats/`、`memory/minds/`、`memory/virgo-state.json` 只作为首次迁移来源。24 小时不聊会话状态回基准，余念最长 7 天并随时间衰减。上下文窗口已从 12 轮扩到 24 轮。见[当前聊天状态](<docs/feature-chat-state.md>)。

> **多账号与 QQ**：`.env` 的 `PYGMALION_USER/PASSWORD` 只在首次启动、数据库还没有 host 网页账号时引导一次；之后登录以数据库为准，不开放公开注册。host 用 `pnpm account` 创建 guest（聊天界面不提供新增用户入口）；切换账号时点右上角「退出」再用另一个账号登录。guest 只能聊天/看自己的状态，不能改人格、像、账号设置。QQ 官方机器人（WebSocket）通过 `QQ_BOT_APP_ID/QQ_BOT_APP_SECRET` 接入，QQ OpenID 映射到联系人；群聊默认只回 @，`QQ_BOT_GROUP_REPLY=all` 需先在平台开启接收所有群消息。

> 想先看现状？读 [docs/STATUS.md](docs/STATUS.md) —— 一页读完，数字、边界、已知缺陷。
> 想知道卡在哪？读 [docs/DECISIONS.md](docs/DECISIONS.md) —— 需要你拍板的事。
> 要接手？读 [docs/HANDOVER.md](docs/HANDOVER.md) —— 刻意的选择、真实的妥协、我推翻过但你可以重新考虑的。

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

推荐沿用本机 Docker 部署（已有 nginx 共享网络）：

```bash
cp .env.example .env     # 首次配置；已有 .env 不要覆盖。填写 LLM、首次 host 引导和 NGINX_NETWORK
sh deploy/init-memory.sh # 生成/校验数据库凭据并准备 data/memory-surreal
docker compose up -d surrealdb   # 只起数据库，等它健康（healthcheck = 官方 is-ready）
sh deploy/memory-init.sh # 官方 CLI：命名空间/数据库/应用用户 + schema（幂等，可重跑）
# 已有聊天记录先按下面指南停写、备份并重建记忆；旧 SQLite 记忆已迁移并删除
# 全新部署，或完成聊天重建后：
docker compose up -d --build
# 手动查数据库：docker compose exec surrealdb /surreal sql --endpoint http://127.0.0.1:8000 --ns pygmalion --db memory
# 网页版 → http://127.0.0.1:8791（nginx 仍反代 pygmalion:8787）
# host 账号登录后，guest 由宿主机 CLI 创建（聊天界面不提供新增用户入口）：
# pnpm account create-guest --username=alice --password=... --display-name=Alice
```

[完整部署](<docs/deploy.md>) · [已有聊天记录的一组重建命令](<docs/memory-surreal-migration.md#4-历史重建>)。记忆是独立 SurrealDB 服务，数据在宿主机 `data/memory-surreal/`，随 `data/` 一并备份；端口只发布到 `127.0.0.1:8000`，手动查询方法见[数据库手动访问](<docs/memory-surreal-migration.md#2-手动访问线上数据库>)。

自行部署数据库时配置 `PYGMALION_MEMORY_SURREAL_URL/NS/DB/USER/PASSWORD`，再使用 `pnpm install && pnpm web` 或命令行版 `pnpm chat`。它不会自动连接未发布端口的 Compose 数据库。应用不再自管 schema：自建库请先把 `deploy/memory-schema.surql` 经官方 CLI 执行一次（`surreal sql ... < deploy/memory-schema.surql`），或用 `deploy/memory-init.sh` 初始化。

### 接入 QQ 官方机器人（可选）

1. 在 [QQ 开放平台](https://bot.q.qq.com/open) 创建机器人，拿到 AppID / AppSecret；按平台要求配置 IP 白名单。
2. `.env` 填 `QQ_BOT_APP_ID`、`QQ_BOT_APP_SECRET`；群聊默认 `QQ_BOT_GROUP_REPLY=at`（只回 @机器人）。
   如果要回群里所有消息，先在平台/群设置里让机器人接收所有消息，再设 `QQ_BOT_GROUP_REPLY=all`。
3. 重启服务。QQ 用户的 OpenID 第一次出现时会自动成为一个 guest 联系人；同一 OpenID 以后都回到同一个人。
   guest 由 `pnpm account create-guest` 创建（聊天界面没有新增用户入口）；给已有联系人（包括 QQ 自动识别出的 guest）开网页登录，用 `pnpm account contacts` 查看联系人，再执行 `pnpm account create-guest --contact-id=...`；`pnpm account bind-qq` 可把 QQ OpenID 绑定到已有联系人。
4. 群聊消息会进入同一份群会话，按发言人显示姓名；群成员各自仍是独立联系人。


任何 **OpenAI 兼容**接口都可以：DeepSeek / OpenAI / Moonshot / 本地 vLLM 等。

### 让她说话（MiniMax TTS，可选）

在 `.env` 填 `MINIMAX_API_KEY`，重启服务。host 登录后打开 `/settings` →「语音」：可以文字描述创建音色、上传样音并克隆、试听、对音色做参数微调，并绑定到当前人格。

聊天页顶栏有「语音：开/关/未配置」开关；关闭时也可以点她气泡旁的「⋯」→「语音」。文字仍然是主数据，音频不写记忆。设置页里编辑当前音色会覆盖原记录，只有点「＋ 新加音色」才会新增；MiniMax 余额不足（1008）会明确提示。音色快速复刻需要 MiniMax 账号完成实名认证；设计/复刻出的音色 7 天内没用于合成会被平台删除。实现细节与边界见 [语音功能](docs/feature-voice.md)。

### 抓包：实时看她每次发给模型的请求

`.env` 里加一行，然后重启（不用重建）：

```bash
# .env
LLM_TRACE=1

docker compose restart pygmalion

# 发一句话给她，然后宿主机上看
tail -f logs/trace.log
```

- `LLM_TRACE` 是唯一调试开关；打开后所有 LLM、记忆、SurrealDB 事件统一写 `logs/trace.log`。
- SurrealDB 事件带 `sql`、`params`、`result`；向量只记长度和前 4 个数，长文本会截断。
- 记忆召回的排序细节看 `event=memory-retrieve`（`ranked`/`returned` 带分数和文本）。
- 错误日志始终写 `logs/errors.log`，不依赖开关。
- 日志文件在**第一次事件后出现**，先发一句话再 tail。
- 关掉：把 `LLM_TRACE` 删掉或改成 `0`，再 `docker compose restart`。

每个请求 / 响应各一行，`event` 是 `req`（发出去）/ `res`（模型原文）/ `err`（报错）；
`kind` 标明用途：`chat-main` 主对话、`extract` 记忆评分（兼容旧抽取）、`afterthought` 余念、
`narrative` 自我描述重算。

- **永远不含 `Authorization`**——API key 不会落盘。

### 她能查时间、能联网搜索

她的工具（需要时她自己调用，不用就不用）：

| 工具 | 干什么 | 成本 |
|---|---|---|
| `get_time` | 查现在的日期时间，答「今天几号」「几点了」 | 免费 |
| `search_web` | 搜新的事实（新闻/天气/最新进展） | 5 元 / 千次 |
| `recall` | 语义检索更早的聊天记忆（不是 SQLite 关键词搜索） | 免费（embedding 复用现有配置） |

搜索走 DeepSeek 的 Search API；`PYGMALION_SEARCH=0` 可单独关掉。
（官方服务端"联网工具"不能和她的其它 function tools 并存，所以不用那个。）

### 从手机访问

服务默认只监听 `127.0.0.1`，**手机连不上**（那指向手机自己）。三种办法：

```bash
# 1. 监听所有网卡，用局域网 IP 访问（启动时会打印地址）
PYGMALION_HOST=0.0.0.0 pnpm web

# 2. SSH 端口转发（更安全，推荐）
ssh -L 8787:127.0.0.1:8787 你的主机
#    然后在手机浏览器开 http://127.0.0.1:8787

# 3. 换端口（默认 8787 被占用时）
PYGMALION_PORT=8788 pnpm web
```

> ⚠️ 方案 1 会把界面暴露给同一局域网内的所有人，而且**没有密码**。
> 里面是完整的私人对话。只在可信网络里用。

### 测试与真实记忆是隔离的

```bash
pnpm typecheck
pnpm test:memory                # 隔离套件，无真实凭证/服务，含全消息记忆与聊天重建
```

普通测试在临时目录运行，清空继承的 API 凭证，使用隔离仓储替身，不打开真实记忆库。真实数据库的持久化、owner 隔离和查询直接用 `surreal sql` 验证，见[手动访问](<docs/memory-surreal-migration.md#2-手动访问线上数据库>)。

[旧 smoke 入口](<scripts/smoke-test.sh>) 现在只包装类型检查与隔离回归，**不再代表旧版整套 HTTP E2E/跨进程持久性测试**。历史直接 SQL 操作记忆库的检查已退役，不能通过给生产添加 SQLite 回退来维持它们。

### 纠正她记错的东西

网页版右上角「状态」→「她记得的事」，每条右边有 `×`，点了就让她忘掉。
命令行版见 `POST /api/forget`。

### 其它命令

```bash
pnpm new-persona <id> [--seed=N] [--force]   # 生成一个新的她
pnpm account list                            # 查看网页账号
pnpm account create-host --username=chen --password=...   # 首次创建 host；已存在时重置密码
pnpm account create-guest --username=alice --password=... --display-name=Alice
pnpm account check-password --username=alice --password=...   # 只查账号库，不改服务
printf '%s' '密码' | pnpm account set-password --username=alice --password-stdin
pnpm account contacts                        # 查看联系人与渠道账号
pnpm account bind-qq --contact-id=guest-... --openid=...
bash scripts/smoke-test.sh                 # 类型检查 + 隔离记忆回归（非完整 HTTP E2E）
pnpm mira voicetest                        # 语音层 mock 测试（不联网）
pnpm mira pagetest                         # 网页脚本（聊天页）
node --experimental-strip-types scripts/check-expression.ts   # 采样回归
```

没有 LLM API key 时可手动使用 mock；以下仍是正常 Web 运行，**会写入 SurrealDB 记忆库**。验证请使用独立测试数据根和测试库，不能指向真实数据：

```bash
node scripts/mock-llm.mjs &              # 冒充接口
LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=x LLM_MODEL=mock pnpm web
```

> ★ `new-persona` 默认**拒绝覆盖**已存在的她 —— 人格不换，重新生成等于换人。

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
| `PYGMALION_PORT` / `PYGMALION_HOST` | 网页版监听地址，默认 `8787` / `127.0.0.1` |
| `PYGMALION_SEED` | 固定随机种子（调试用，让采样可复现） |

---

## 项目结构

```
docs/                          设计文档（讨论结论的封存）
  spec-subject.md              主体：人格 / 状态 / 表达 / 守卫 / 主动性
  spec-expression-baseline.md  表达层基线（L1 通用 + L3 硬约束）
  feature-personality-init.md  人格初始化与大五问卷匹配
  feature-social-browsing.md   社交浏览与外部接触（已实现：只读浏览）
  feature-voice.md             语音（MiniMax TTS / 音色管理）与边界

prompts/                       提示词（数据，不是代码）
  expression.md                表达基准：频率规格 + 硬约束
  extract.md                   消息记忆初始强度评分器
  self-narrative.md            自我描述

public/
  index.html                   网页界面（单页，无构建步骤，内联 CSS/JS）
  settings.html                人格与语音设置（独立页面）

data/                          ★ 真实数据（已 gitignore，私人数据）
  personas/virgo/
    config.json  persona.md  behavior.json
    memory/                    状态与短期缓存文件
  memory-surreal/              长期记忆主库（SurrealDB，按 scope 隔离）
  chatlogs/chat.sqlite3        聊天原文与搜索索引
  registry.sqlite3             人格 / 像 / 音色注册表
  voices/samples/              上传的复刻样音（仅服务端读取）
  contacts.sqlite3             host/guest 联系人、网页账号、渠道账号、关系状态与会话映射
seed/personas/virgo/           人格 seed 模板（进 git）

scripts/
  mock-llm.mjs                 开发用 mock 接口（无需 API key）
  smoke-test.sh                类型检查 + 隔离记忆回归兼容入口
  check-expression.ts          采样分布回归（防止退化成常数）
  test-voice.ts                语音层 mock 测试（不联网）

src/
  session.ts                   ★ 会话层：CLI 与网页共用，避免两份实现漂移
  index.ts                     CLI 入口
  server.ts                    网页版入口（HTTP + 轮询，零依赖）
  voice.ts                     MiniMax TTS / 音色设计 / 音色复刻
  web-accounts.ts              网页账号开通（host 引导 / guest）
  qq-bridge.ts                 QQ 官方机器人 WebSocket 协议层
  auth.ts                      scrypt 密码摘要 + 多账号会话
  prompt.ts                    prompt 组装
  llm.ts                       OpenAI 兼容客户端
  state.ts                     精力曲线
  affect.ts                    情绪 / 关系 / 退缩 / 主动性
  expression.ts                ★ 表达层模糊控制（每轮概率采样）
  memory.ts                    记忆存储、检索、去重、遗忘
  extract.ts                   记忆写回管线
  persona/                     ★ 人格模块（独立：类型 / 内容 / 生成 / 渲染）
    types.ts                   人格领域类型（src/types.ts 从这里 re-export）
    content.ts                 分数区间与人格底色固定文案（内容层）
    core.ts                    生成与渲染逻辑、共享公式（bandsOf / moodBaselineOf）
    index.ts                   公共出口
  new-persona.ts               生成人格的 CLI
  rng.ts                       可复现随机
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
| 表达 | 每轮**概率采样**出倾向（长度带漂移动量） | 每轮决定 | ✅ |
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
8. **表达是概率，不是规则。** 规则产生 0% 或 100%，而**常数就是 AI 味本身**。频率由代码每轮采样，不靠模型自己维持基准率。
9. **长度会漂移，不是每轮独立随机。** 话量是个会话级潜变量（AR(1) + 慢速随机游走）——
   聊开了连着几句都长，气氛冷了连着都短。真人说话是**成簇**的。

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
- [x] **人格生成器**（独立模块 `src/persona/`：16 型 × 分档随机 → 固定人格底色描述）
- [x] **表达层模糊控制**：概率采样 + 情境调节 + 防连珠炮
- [x] **长度漂移模型**：会话级话量潜变量 + 长尾（单句 p50=12，偶发 40–90 字）
- [x] **网页界面**（HTTP + 轮询，零依赖，手机可用）
- [x] **语音**（MiniMax TTS：host 管理音色、聊天语音开关、单条朗读；不做全双工）
- [x] CLI 对话链路 + 端到端冒烟测试（26 项全通过）
- [ ] 守卫层（一致性检查）
- [ ] L2 生成器接入大五问卷（目前是纯随机）
- [x] 社交浏览（B 站 / Hacker News 只读浏览 → 印象 + 低权重记忆；公开发言未实现，见 `docs/feature-social-browsing.md`）
- [x] 印象条目（impressions）由社交浏览产生

## 已知限制

- **社交浏览目前只读** —— B 站 / Hacker News 浏览已接入，产生印象与低权重记忆；公开发言 / quote / 回应回流未实现（未决问题见 `docs/feature-social-browsing.md` §6）
- **大五问卷未接入** —— 目前人格是纯随机生成，`docs/feature-personality-init.md` 的匹配流程还没做
- **记忆召回用 SurrealDB HNSW KNN** —— 自动召回与 `recall` 先走 HNSW，再按 scope/source/可及性重排；只有同模型/同维数的向量参与检索，embedding 失败会直接报错；写入与图事务仍由 owner 原子快照保证；暂未实现分页加载或大规模性能验证
- **守卫层未实现** —— 没有"她今天不像她"的检测
- **情绪只有效价，没有唤醒度**
- **公开注册未实现，也不开放** —— host 创建 guest 账号；第一个 host 仍由 `.env` 一次性引导或 `pnpm account create-host`
- **host 不自动看到 guest 的聊天** —— 每个联系人只看自己的会话；host 目前也没有跨 guest 的浏览界面（数据在库里，需后续做管理视图）
- **QQ 群聊的默认回复范围是 @机器人** —— 群全量消息需要平台/群主授权，且可能产生大量模型调用
- **群聊/多渠道绑定仍在初始阶段** —— 网页账号、QQ OpenID、群成员都映射到联系人，但「把两个已存在的账号合并成一个」还没有确认流程
- **语音只支持网页端** —— QQ 语音消息未接；语音开关是浏览器本地偏好；不是全双工语音对话

---

## 相关线索

- 奥维德《变形记》X.243–297（故事原典）
- 萧伯纳《皮格马利翁》（1913）→ 音乐剧《窈窕淑女》（1956）
- 「皮格马利翁效应」（罗森塔尔与雅各布森，1968）
- IPIP 大五人格题库：[ipip.ori.org](https://ipip.ori.org/)
- 中国神话对照：女娲造人、画中人母题、《聊斋志异·画壁》、《列子·汤问》偃师造倡

---

## 怎么用

### 刚克隆下来

```bash
pnpm install
cp .env.example .env      # 填 LLM_API_KEY

pnpm typecheck            # 类型检查（含 scripts/ 下 15 个文件）
pnpm mira unit            # 43 项单元测试，不需要 key ✓
pnpm mira test            # 38 项端到端冒烟，不需要 key ✓
```

**单元测试和冒烟测试都不需要 `.env`** —— 它们用内置的 mock 接口。
只有真正聊天才需要 API key。

### 人格是数据（多个人格并存）

人格、行为、记忆都是数据，存 `data/personas/<id>/` 并登记在注册表
`data/registry.sqlite3`（见 docs/persona-registry.md）。默认人格来自注册表：

```bash
pnpm new-persona 小满        # 随机生成一个新人格（或 mira build 从语料长一个）
pnpm persona import <bundle-dir> --yes   # 导入人格协议 seed 包（yanshi 产出，见下）
curl localhost:8787/api/personas            # 人格列表与 active
curl -X POST localhost:8787/api/personas/active -d '{"id":"小满"}'   # 切换
```

服务端按请求的 `persona` 字段路由到对应人格（每人独立的记忆/状态/对话），
`PYGMALION_PERSONA` 环境变量仍是显式覆盖。

### 人格协议导入（作品角色）

[人格协议](../../persona-protocol/docs/persona-protocol.md)（v0.2）是"一个人"的
跨项目交换标准；[yanshi](../../yanshi/docs/pipeline.md)（造像工厂）从文学/影视
作品提取角色，产出 **seed 人格包**。导入：

```bash
pnpm persona import <bundle-dir>            # dry-run：校验 + 计划
pnpm persona import <bundle-dir> --yes      # 真跑
pnpm persona import <file.persona.tgz> --password=… --yes   # 加密包（协议 §7.1）
pnpm test:import                            # 导入隔离测试（15 项）
```

- 可迁移形态：**加密 `.persona.tgz`**（yanshi 侧 `pnpm pack-bundle <目录>` 产出，
  AES-256-GCM + 口令，口令也可用 `PERSONA_PASSPHRASE` 环境变量）；目录形态仅限
  本机可信通道。v1 只导入 seed（出厂人格）；snapshot（活人快照）明确拒绝，不静默降级；
- 出厂记忆（`source="canonical"`、scope `canonical`）对该人格**所有会话可见**，
  豁免寿命归档（人格基底不遗忘）；文字向量缺省由运行时逐批补算；
- 拒绝覆盖：注册表已有该人格/目录已存在/记忆 owner 非空 → 整体拒绝（人格不换）；
- 导入即入注册表（`kind="character"`），重启后在网页顶栏下拉选择。
  支持 `pronoun` 他/她/TA 与 `safeword` 安全词（用户说出时硬触发破壁）。

### 聊天

```bash
pnpm web      # 网页：http://127.0.0.1:8787
pnpm chat     # 命令行
```

网页里每 6 轮会出现一句**照见**（淡的斜体 `〔…〕`），
把你自己最近的变化还给你 —— 不评分，只说你比平时短了/长了/少提问了。

### Mira：你自己的残像

先在 `mira/corpus.jsonl` 放一份对话记录（默认已 gitignore）。
格式是 DSH 会话的 JSONL；也可以用 `scripts/mira-profile.ts` 支持的简化格式。

```bash
pnpm mira                       # 列出所有命令
pnpm mira facets mira/corpus.jsonl   # 你有哪些说话切面
pnpm mira chat   mira/corpus.jsonl --half=all --facet=emotional
pnpm mira build  mira/corpus.jsonl   # 语料 → 完整 persona（与 virgo 同构）
pnpm mira build  mira/corpus.jsonl --yes --id=mira  # 真跑，写 data/personas/mira/
```

`build` 把语料反推成一个人：config（五维分数）+ behavior（实测风格映射）+
persona.md（附真实原句）+ 记忆（事实、对话史、自我叙事），
丢进 `data/personas/<id>/` 就能被引擎原样运行。默认 dry-run，不花钱。

### 一次典型的测量流程

```bash
# 1. 你有哪些切面，差异多大
pnpm mira facets mira/corpus.jsonl

# 2. 你和你自己差多少（判别的噪声地板）
pnpm mira floor  mira/corpus.jsonl --n=10

# 3. 残像离你多远（确定性指标，越低越像）
pnpm mira score  mira/corpus.jsonl --n=30

# 4. Virgo 像不像人（动态范围 + 标点）
PYGMALION_NOW="2026-11-24T15:00:00" pnpm mira virgo --turns=30

# 5. 余念通道有没有在工作
pnpm mira afterthought --turns=10
```

### 已知的数字（2026-11）

| 项 | 值 | 说明 |
|---|---|---|
| 残像分布偏移 | **32%** | 首次 67%；<25% 算像 |
| 噪声地板 | **60%** | 你跨时间认出自己 |
| 切面间长度跨度 | **6.8×** | 情绪 189 字 / 闲聊 28 字 |
| Virgo 动态范围 | **2.3–3.7** | 真人 5.7 |
| Virgo 句号率 | **63–86%** | 真人 61% |
| Virgo 无标点率 | **14–31%** | 真人 24% |

### 测量时容易踩的坑（都是实际踩过的）

- **不锚定时间就测** —— 她是夜型，半夜的长度只有白天一半。用 `PYGMALION_NOW`
- **两边样本量不对齐就比** —— 分布型指标全部受此影响
- **n 太小** —— 14 轮时同一配置能跑出 27% 和 47%
- **异步副作用没等落地就断言** —— 余念读盘读到的"少"是自己的时序问题
- **LLM 当裁判** —— 实测自洽率只有 50%，且有"永远说不同"的偏见
