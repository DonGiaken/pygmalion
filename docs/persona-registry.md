# 人格注册表：人格、行为、记忆都是数据

> 状态：**已实现**（2026-12）。
> 起因（用户拍板）：人格/行为/记忆是数据，不能写死。系统此前只有 virgo 一个
> 主人格，将来会有人格 × 多份记忆并存 —— 运行时必须按数据库里保存的人格与
> 状态工作。

---

## 1. 审计结果：此前写死在哪

| 位置 | 写死方式 | 现状 |
|---|---|---|
| `src/index.ts` / `src/server.ts` | 默认人格 `?? "virgo"`，服务端只挂一个人格 | 从注册表解析（见 §3） |
| `src/prompt.ts` `loadPersona` | 只读 `data/personas/<id>/` 文件 | **注册表优先**，文件兜底 + 惰性同步 |
| `src/behavior.ts` | 只读文件 | `loadBehaviorForPersona(id)` 注册表优先 |
| 9 个数据工具脚本 | `process.env["PYGMALION_PERSONA"] ?? "virgo"` | `resolveDefaultPersonaId()` |
| `scripts/chatlog.ts` | bot 参与者写死 `"virgo"` | 用当前活跃人格的 id |
| `scripts/check-behavior.ts` | `loadBehavior("virgo")` | 验证**活跃人格**的 behavior |
| 人格列表 / active 切换 | 不存在（扫目录 + 改 env 重启） | `GET /api/personas`、`POST /api/personas/active` |
| 多人格并存 | 服务进程只挂一个人格 | sessions Map，惰性创建，每人独立记忆/状态/对话 |
| 写入方（new-persona / mira-build） | 只写文件 | 写文件后同步注册表 |

**仍写死、记录在案**（后续按需处理）：

1. ~~prompts 里的代词「她」（afterthought / extract / self-narrative）~~——
   **已解决（2026-12）**：`PersonaConfig.pronoun`（她/他/TA）字段 +
   `{{pronoun}}` 模板替换（`src/prompt.ts` 的 `renderPronoun`），
   persona.md 固定文案按 pronoun 整体替换；CLI 界面同步。缺省按「她」，旧配置兼容。
2. 前端 `public/index.html`：mode `"virgo"/"mira"` 与镜子房间逻辑写死（像内人格列表与切换 UI 已实现：顶栏下拉 + 人设面板）；
3. 单人类参与者 `"chen"`（server / session.attachDefaultChatLog）——
   这是**多关系**问题，属 docs/plan-multi-contact.md 的范围，与多人格正交；
4. virgo 专属 QA 脚本（virgo-humanlike / virgo-afterthought /
   check-expression / together）**有意保留** —— 它们测的是主产品 Virgo
   本身，不是"默认人格"概念；
5. `seed/personas/virgo/` 仍是唯一种子（check-behavior 的余念段读它做权威
   副本）—— 将来加种子就是加目录，注册表会自动收录。

---

## 2. 注册表（data/registry.sqlite3）

```sql
CREATE TABLE personas (
  id            TEXT PRIMARY KEY,      -- 同时是 data/personas/<id>/ 的目录名
  display_name  TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'persona',  -- persona | mira（语料残像）
  config_json   TEXT NOT NULL,         -- PersonaConfig 全文
  behavior_json TEXT,                  -- BehaviorSpec 全文（可空 → defaultBehavior）
  persona_md    TEXT NOT NULL,         -- persona.md 全文
  active        INTEGER NOT NULL DEFAULT 0,       -- 全局默认人格（至多一个）
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
```

- 位置由 `src/paths.ts` 的 `registryPath()` 给出（跟随数据根，测试模式自动隔离）。
- `data/personas/<id>/{config.json, behavior.json, persona.md}` 仍是磁盘副本：
  工具链、备份、mira 测量脚本直接读文件，不需要改动。
- **同步方向**：写入方写文件后调 `syncPersonaFromDisk(id)`；读方
  （loadPersona / loadBehaviorForPersona）读到缺行或文件更新时惰性同步；
  `syncAllFromDisk()` 会修剪目录已删除的行。老数据零迁移。

## 3. 默认人格的解析顺序

`resolveDefaultPersonaId()`：

1. `PYGMALION_PERSONA` 环境变量（显式覆盖，兼容旧用法）
2. 注册表 `active = 1` 的行
3. 磁盘上存在 `virgo`（老数据迁移期）
4. 注册表里第一个
5. `null` → 入口给出"先创建人格"的明确提示（不再 ENOENT 崩溃）

## 4. API 与运行时

| 接口 | 作用 |
|---|---|
| `GET /api/personas` | 人格列表（id / displayName / kind / active） |
| `POST /api/personas/active {id}` | 切换全局默认人格 |
| `POST /api/send {persona?: id}` | 指定人格回应（默认活跃人格） |
| `GET /api/state?persona=id` | 各人格独立的状态与记忆摘要 |
| `POST /api/forget?persona=` / `POST /api/reset?persona=` | 各人格独立的记忆操作 |

- 服务进程内 `sessions: Map<personaId, Session>` 惰性创建 —— 每个人格自己的
  长期记忆（SurrealDB：`pyg_memory_v1_*`）、状态（affect/mind）、行为采样。
- 聊天记录隔离：活跃人格沿用旧会话 id `main`（历史兼容），其他人格用
  `main:<id>`，互不串味；bot 参与者 handle = personaId。
- 关闭时遍历所有 session 各自保存。

## 5. 验证

- 单元测试 92 项（+10 注册表：入库/加载/切换/修剪/env 覆盖），冒烟 72 项，
  typecheck 全绿；
- 真实数据实测：`virgo`（active）与 `mira`（语料 build 产物）自动入库，
  `loadPersona("mira")` / `/api/state?persona=mira` 均从库加载。

## 6. 非目标（明确不做）

- 不做多关系/多人类参与者（见 plan-multi-contact.md）；不改 virgo 专属 QA 脚本的指向。像内人格列表与切换 UI 已实现（顶栏下拉 + 人设面板）。
