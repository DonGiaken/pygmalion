# 聊天记录库（独立组件）

> **不依赖人格、记忆、情绪。** 任何聊天软件都需要这一层。
> 位置：`src/chatlog/`，库文件 `chatlogs/chat.sqlite3`（已 gitignore）

---

## 为什么是 SQLite

真实聊天软件的客户端**全部是 SQLite**：iMessage 的 `chat.db`、WhatsApp、
Signal、微信本地库、Telegram 客户端 TDLib。服务端才用 Postgres/MySQL/Cassandra。

单机、单用户、要能整个拷走 —— SQLite 是标准答案，不是妥协。

用 Node 24 内置的 `node:sqlite`：**零依赖**。
（备选 `better-sqlite3` 要编译，这台 Intel Mac 在 `cryptography` 上栽过，不赌。）

> 本地 Docker 里有 MySQL，但为一个单人测试的聊天记录额外常驻一个服务进程
> 不划算。若以后要多端/远程，再换 —— 接口是隔离的。

---

## 为什么不复用原来的 history.jsonl

**因为旧实现会丢数据。**

`writeJsonl()` 每次整文件重写。实测：

```
两个会话各写一条 → 最后文件里只剩 ['B 说的话']
'A 说的话' 丢了
```

只要网页和命令行同时开着，先写的那边就被覆盖。
新库用 WAL + 每条消息单独 INSERT，**永不整表重写**，
`pnpm mira chatlogtest` 里有一条专门的并发守卫。

---

## 表结构

```
participants            真人 / 机器人 / 系统，一视同仁
conversations           会话（direct / group）
conversation_members    成员
messages                id / conversation_id / sender_id / type / content
                        created_at(ms) / reply_to / edited_at / deleted_at / meta(JSON)
messages_fts            FTS5 全文索引（trigram 分词）
```

三个索引：`(conversation_id, created_at)`、`(created_at)`、`(sender_id, created_at)`。

---

## 两条实现上的坑

### 1. 中文搜索必须用 trigram

FTS5 默认的 `unicode61` 分词器会把整句中文当成**一个词**，搜不到任何东西。
换成 `tokenize='trigram'` 才对，代价是**查询至少 3 个字**。

所以 `search()` 做了回退：<3 字走 `LIKE '%...%'`。
单用户规模下这个回退完全够用，实测「面试」这种 2 字词能命中。

### 2. 删除是软删除

`deleteMessage()` 只置 `deleted_at`：
不出现在列表里，但**导出仍保留**。
聊天记录是证据，不该真的消失。

---

## 用法

```bash
pnpm chatlog init                     # 建库
pnpm chatlog append chen "今天面试没过"
pnpm chatlog list --limit=20
pnpm chatlog search 第二轮             # 3 字走全文索引
pnpm chatlog search 面试               # 2 字回退 LIKE
pnpm chatlog export                   # → chatlogs/export.jsonl
pnpm chatlog export --md              # → chatlogs/export.md
pnpm chatlog stats
```

---

## 和人格侧的边界

| | 人格侧 `virgo/memory/` | 记录侧 `chatlogs/` |
|---|---|---|
| 内容 | 事实、情绪、余念、见闻 | 原始对话 |
| 依赖 | 不知道 chatlog 存在 | 不 import memory |
| 删除 | 不影响记录 | 导出不需要人格 |

**现在的接线方式**：`Session` 把每条真实到达/真正发出的消息写入 chatlog；
启动时按 `conversationId` 从 chatlog 载入最近 24 个用户轮次的原文窗口。
长期记忆仍在记忆侧，两者通过消息 id / scope 关联，不把聊天库揉进记忆库。
旧的 `memory/history.jsonl` 窗口文件已停止读写；旧数据用一次性迁移脚本导入 chatlog。

---

## 测试

`pnpm mira chatlogtest` —— 18 项，不需要 API key。

覆盖：基本读写、**并发不丢**、全文搜索（FTS + LIKE 回退）、
软删除、导出（JSONL/Markdown）、`reply_to` 与 `meta` 往返。
