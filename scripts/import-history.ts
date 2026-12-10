/**
 * 把 memory/history.jsonl 里已有的对话导入聊天库。
 *
 * ★ 为什么需要这一步：
 *   聊天库是新加的，而之前的对话只存在 history.jsonl 里。
 *   界面读的是聊天库 —— 不导的话，刷新页面就是空白。
 *
 * 幂等：按 (时间戳 + 角色 + 内容) 去重，跑多次不会重复导入。
 *
 * 用法：
 *   pnpm mira import --persona=virgo
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ChatLog } from "../src/chatlog/index.ts";
import { chatlogPath, personaMemoryDir } from "../src/paths.ts";
import { resolveDefaultPersonaId } from "../src/registry.ts";

const personaArg = process.argv.find((a) => a.startsWith("--persona="));
const persona = personaArg ? personaArg.split("=")[1] : (resolveDefaultPersonaId() ?? "virgo");

const memDir = personaMemoryDir(persona as string);
const historyPath = join(memDir, "history.jsonl");

if (!existsSync(historyPath)) {
  console.error(`找不到 ${historyPath}`);
  process.exit(1);
}

interface Turn {
  role: "user" | "agent";
  content: string;
  at: string;
}

const turns: Turn[] = [];
for (const line of readFileSync(historyPath, "utf8").split("\n")) {
  if (!line.trim()) continue;
  try {
    turns.push(JSON.parse(line) as Turn);
  } catch {
    /* 跳过坏行 */
  }
}

const log = ChatLog.open(chatlogPath());
const self = log.upsertParticipant({ handle: persona as string, displayName: persona as string, kind: "bot" });
const user = log.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });

const CONV = "main";
if (!log.listConversations().some((c) => c.id === CONV)) {
  log.createConversation({ id: CONV, title: "和她的对话", members: [user.id, self.id] });
}

// 已存在的（时间戳+内容）用来去重
const existing = new Set(
  log.listMessages({ conversationId: CONV, limit: 1000 }).map((m) => `${m.createdAt}|${m.content}`),
);

let added = 0;
let skipped = 0;
for (const t of turns) {
  const at = Date.parse(t.at);
  if (!Number.isFinite(at)) continue;
  const key = `${at}|${t.content}`;
  if (existing.has(key)) {
    skipped++;
    continue;
  }
  log.appendMessage({
    conversationId: CONV,
    senderId: t.role === "user" ? user.id : self.id,
    content: t.content,
    createdAt: at,
  });
  existing.add(key);
  added++;
}

console.log(`  从 ${historyPath} 导入`);
console.log(`  新增 ${added} 条 · 已存在跳过 ${skipped} 条 · 共 ${turns.length} 条`);
console.log(`  聊天库现在共 ${log.stats().messages} 条`);
log.close();
