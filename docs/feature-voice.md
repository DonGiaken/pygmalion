# 语音（MiniMax TTS / 音色管理）

> 状态：**第一版已实现**（2026-12，`feat/voice`）。
> 范围：网页端让 Virgo 说话；host 管理音色；不做全双工语音对话。

---

## 1. 目标与非目标

**目标**

- host（主账号）可以创建音色（文字描述、指定男女）、上传样音并克隆、试听音色；
- 音色可以绑定到人格；切换人格/像时音色跟着人格走；
- host 可以对音色调速、音量、音高、默认情绪和音色效果器（MiniMax `voice_modify`）做参数微调；
- 文字设计音色默认编辑当前音色：改名字/试听文本只更新本地，改描述/性别会重新生成并**覆盖当前这条**（本地不新增）；只有点「＋ 新加音色」才新建第二条；
- 音色库支持删除（MiniMax 侧删除失败只记录，本地记录仍删除，避免卡住）；
- 聊天页有全局语音开关；关闭时也可以对单条她的消息点菜单「语音」；
- 人格设置与语音设置搬到独立页面 `/settings`，不再占用聊天窗口。

**非目标**

- 全双工语音通话、麦克风输入、打断、VAD、回声消除；
- QQ 语音消息（当前 QQ 桥只发文本）；
- 训练型音色微调（MiniMax 当前没有这个接口；本页的“微调”是 TTS 参数）；
- 生成音频写入记忆或长期存档。

---

## 2. 数据流

```text
DeepSeek（文字）
  → Session.respond() 返回 string[]
  → 聊天记录落库（文字是主数据）
  → 前端轮询到她的消息
  → 语音开关开：逐条请求 /api/voice/message（按消息 id）
  → 服务端查消息、当前人格音色、MiniMax T2A
  → mp3 data URL 返回前端播放
```

- 音频不落库，也不进入 SurrealDB 记忆；重放时再次合成。
- 服务端按 `messageId` 取原文，前端不能传任意文本让服务端朗读。
- 只朗读她发出去的 `text` 消息；图片、用户消息、别人会话的消息都会被拒。
- 语音开关保存在浏览器 `localStorage`（`pyg-voice-enabled`），是**本机偏好**，不跨设备同步；
- 当前没有绑定音色时，顶栏显示「语音：未配置」；点击开关或单条「语音」都会弹即时提示，不会静默失败（MiniMax 未配置时会明确提示检查 `MINIMAX_API_KEY`）。

---

## 3. 数据模型（`data/registry.sqlite3`）

新增两张表，启动时 `CREATE TABLE IF NOT EXISTS` 自动建：

```sql
voice_profiles (
  id, name, gender, source, provider, provider_voice_id, model,
  description, preview_text, sample_path, style_json, created_at, updated_at
)
persona_voices (
  persona_id PRIMARY KEY, voice_id, updated_at
)
```

- 本地 `id` 与 MiniMax `voice_id` 分开保存；`source` 是 `design` 或 `clone`；
- `style_json` 保存 `emotion/speed/vol/pitch/voice_modify` 等参数；
- `persona_voices` 只存绑定关系；没有绑定时聊天页显示「语音：未配置」并提示先配置；创建第一个音色时设置页会自动绑定当前人格；
- 上传的样音保存在 `data/voices/samples/<local-id>.<ext>`，跟 `data/` 一起备份，仅服务端读取。

---

## 4. HTTP 接口

所有 `/api/voices*` 写操作都要求 host（`requireHost`）；聊天朗读接口允许当前登录联系人使用。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/voices` | 音色库、当前人格绑定、MiniMax 是否配置、可用情绪 |
| GET | `/api/voice/current` | 当前人格是否有可用音色（聊天页开关用） |
| POST | `/api/voices/design` | 文字描述生成音色；带 `id` 时覆盖该音色（按需重新生成） |
| POST | `/api/voices/clone` | 上传样音 → MiniMax file_id → 快速复刻 |
| POST | `/api/voices/delete` | 删除本地音色，并尽力删除 MiniMax 侧音色 |
| POST | `/api/voices/preview` | 试听指定音色（会生成 mp3，也会激活临时克隆音色） |
| POST | `/api/voices/style` | 保存音色参数微调 |
| POST | `/api/voices/assign` | 绑定/解绑当前人格音色 |
| POST | `/api/voice/message` | 按消息 id 合成一条她的文字消息 |

页面：

- `/settings`：独立设置页，标签页「语音」「人格与像」；
- `/`：聊天页保留当前状态，旧的人设控件隐藏，顶栏入口改为「设置」。

---

## 5. MiniMax 约束与实现细节

- 配置：`MINIMAX_API_KEY`；可选 `MINIMAX_BASE_URL`（默认 `https://api.minimax.cn`）与 `MINIMAX_TTS_MODEL`（默认 `speech-2.8-hd`）；
- TTS：`POST /v1/t2a_v2`，非流式、mp3/hex；支持 `voice_setting`（语速/音量/音高/情绪）和 `voice_modify`（音高/强度/音色效果器）；
- 音色设计：`POST /v1/voice_design`，`prompt` + `preview_text`，返回 `voice_id` 与 trial audio；本实现创建后另调 T2A 试听，确保临时音色被激活；
- 音色快速复刻：先 `POST /v1/files/upload`（`purpose=voice_clone`，mp3/m4a/wav，10 秒–5 分钟，≤20MB），再 `POST /v1/voice_clone`；
- 快速复刻要求 MiniMax 账号完成实名认证；克隆得到的音色若 7 天内未用于合成会被删除；
- `file_id` 可能是超过 JS 安全整数的 int64：上传响应保留十进制原文，复刻请求原样写入 JSON，避免精度丢失；
- 支持的模型与情绪：`speech-2.8` 支持 `fluent`、不支持 `whisper`；`speech-2.6` 支持 `whisper`；2.8/2.6 支持 `fluent`；
- 错误处理：HTTP 失败、`base_resp.status_code != 0`、非 JSON 响应都会抛 `VoiceProviderError` 并写日志；未配置 key 抛 `VoiceConfigError`，接口返回 503。

**没有训练型微调**：MiniMax 当前提供音色设计、快速复刻，不提供把样音继续训练成模型的接口。设置页的“音色微调”是 TTS 参数微调，不是模型训练。

**余额不足**：MiniMax 返回 `1008 insufficient balance` 是账号余额不足。音色设计/复刻出的临时音色在首次用于 TTS 合成时会收费；改提示词重新生成会生成新的临时音色。界面会把 `1008` 转成可读提示，充值后再试即可。代码不会绕过供应商计费。

---

## 6. 开始使用

```bash
# .env
MINIMAX_API_KEY=...
```

> Docker 部署时，服务启动会再从挂载的 `.env` 读取 `MINIMAX_API_KEY / MINIMAX_BASE_URL / MINIMAX_TTS_MODEL`；改完 `.env` 重启服务即可，不必重建容器。国际站需要把 `MINIMAX_BASE_URL` 设为对应地址。

```bash
pnpm web
# 打开 http://127.0.0.1:8787
# host 登录 → 顶栏「设置」→ 语音
```

在设置页：

1. 用「创建音色」文字描述生成，或「上传声音并克隆」；
2. 点「试听」确认（也会激活临时音色）；
3. 点「设为当前人格」绑定；
4. 回到聊天页，打开「语音」开关；关闭时可在单条气泡的小菜单里点「语音」。

---

## 7. 验证

```bash
pnpm typecheck
pnpm mira voicetest     # mock fetch，不联网，不花额度
pnpm mira pagetest      # 聊天页脚本
```

`voicetest` 覆盖：参数裁剪、声音设计请求、克隆的大整数 `file_id`、TTS 请求/返回、音色库 CRUD、人格绑定。

---

## 8. 已知边界

- **只支持网页端**；QQ 语音消息尚未接；
- **没有全双工**，没有自动打断/接话；当前是“先想后说”的文字对话加语音输出；
- 语音开关是浏览器本地偏好，不是账号级设置；
- **用户要求（2026-12-29）**：语音设置等设置必须按**像**、按**聊天窗口**分隔，不能用同一个变量；当前全局 `localStorage["pyg-voice-enabled"]` 与人格级 `persona_voices` 不符合该要求（见 [plan-avatar-chat.md](plan-avatar-chat.md) §1.6）；
- 当前 2C2G 部署不适合本地 TTS；本地化是后续独立任务（Qwen3-TTS / CosyVoice / GPT-SoVITS 等）；
- 旧聊天页的人设控件仍留在 DOM 里但已隐藏，用于兼容已有页面测试；新功能都在 `/settings`。
