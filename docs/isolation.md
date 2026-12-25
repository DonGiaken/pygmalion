# 环境隔离

> 一句话：**代码和数据物理分开，测试和真实数据物理隔离。**

---

## 目录结构

```
pygmalion/
  src/ scripts/ prompts/ public/      代码（进 git）
  data/                                你的真实数据（gitignore，不进 git）
    personas/
      virgo/
        config.json  persona.md  behavior.json
        memory/
          affect.json                     关系/全局状态（affect.json 只保留全局 mood）
          chats/ minds/ virgo-state.json  旧短时缓存；只在首次加载时迁移到 Surreal 的 working owner
          impressions.jsonl  self_narrative.md
    memory-surreal/                    SurrealDB 数据目录：长期 memory_* + 独立 working owner（短时工作记忆）
    chatlogs/
      chat.sqlite3                     聊天记录 + 搜索索引
    registry.sqlite3                   人格 / 像注册表
    contacts.sqlite3                   host/guest、账号、关系状态、会话映射
```

**备份就是把 `data/` 整个拷走。**

---

## 隔离怎么保证

不是靠"记得用测试目录"——**上一版就是这样出的事**：
冒烟测试跑在真实人格目录上，mock 的假用户信息被当成用户说过的话写进记忆，
十天后她在对话里说「你说你经常失眠，做产品经理的」，用户当场否认。

现在的做法是结构性的：

```ts
// src/paths.ts
export function dataRoot(): string {
  if (isTestMode()) return join(tmpdir(), "pygmalion-test-data");  // 强制临时目录
  ...
}
```

- `PYGMALION_TEST=1` → 数据根**强制**指向系统临时目录，**不接受覆盖**
- `pnpm mira <任何测试命令>` 自动设置它
- 冒烟测试自己设 `PYGMALION_TEST=1`，并在结束时校验
  **真实数据目录一个字节都没变**（整目录文件哈希对比）

即使有人写 `PYGMALION_DATA_DIR=.../data` 去跑测试，测试模式下这个覆盖会被忽略。

---

## 自查

```bash
pnpm mira memorycheck     # 真实数据里有没有混进 mock 的假信息
```

扫描 `团子 / 产品经理 / 上海 / 失眠`（mock 的固定假用户信息）
和 `测试落库 / mock / test-fixture`（测试写入痕迹）。

发现问题退出码 1 —— 可以接进 CI。

---

## 唯一需要小心的地方

`data/` 是真实数据，**不要拿它跑任何试验性脚本**。
想试新东西，写个临时人格（测试模式下会落在临时目录），或者复制一份 `data/` 改名。
