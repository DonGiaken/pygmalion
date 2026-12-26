/**
 * 聊天记录库的命令行入口。
 *
 * ★ 独立组件：这里没有任何人格/记忆相关的东西。
 *   它只是"往库里写一句话、把库读出来"。
 *
 * 用法：
 *   pnpm chatlog init                      建库并登记两个参与者
 *   pnpm chatlog append <谁> <内容>         追加一条（谁 = handle）
 *   pnpm chatlog list [--limit=20]          最近的对话
 *   pnpm chatlog search <关键词>            全文搜索
 *   pnpm chatlog export [--md]              导出（默认 JSONL）
 *   pnpm chatlog stats                      统计
 */

import { writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { ChatLog } from "../modules/shared/chatlog/index.ts";
import { chatlogPath } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";


const DEFAULT_CONV = "main";
/** 机器人参与者 = 当前活跃人格（人格是数据，不写死 id） */
const BOT_HANDLE = () => resolveDefaultPersonaId() ?? "virgo";

function dbPath(): string {
  return chatlogPath();
}

function open(): ChatLog {
  const path = dbPath();
  return ChatLog.open(path);
}

/** 确保有默认会话和两个常用参与者 */
function ensureSeed(log: ChatLog): void {
  log.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
  log.upsertParticipant({ handle: BOT_HANDLE(), displayName: BOT_HANDLE(), kind: "bot" });
  const convs = log.listConversations();
  if (!convs.some((c) => c.id === DEFAULT_CONV)) {
    log.createConversation({ id: DEFAULT_CONV, title: "默认会话", members: [] });
  }
}

function main(): void {
  const [cmd, ...rest] = process.argv.slice(2);
  const log = open();
  ensureSeed(log);

  switch (cmd) {
    case "init": {
      const s = log.stats();
      console.log(`库：${log.path}`);
      console.log(`  ${s.conversations} 个会话 · ${s.messages} 条消息 · ${s.participants} 个参与者`);
      break;
    }

    case "append": {
      const [handle, ...words] = rest;
      const content = words.join(" ").trim();
      if (!handle || !content) {
        console.error("用法: pnpm chatlog append <handle> <内容>");
        process.exitCode = 1;
        break;
      }
      const p = log.upsertParticipant({ handle });
      const m = log.appendMessage({
        conversationId: DEFAULT_CONV,
        senderId: p.id,
        content,
      });
      console.log(`  已写入 #${m.id.slice(0, 8)}  ${new Date(m.createdAt).toISOString()}`);
      break;
    }

    case "list": {
      const limitArg = rest.find((a) => a.startsWith("--limit="));
      const limit = limitArg ? Number(limitArg.split("=")[1]) : 20;
      const msgs = log.listMessages({ conversationId: DEFAULT_CONV, limit });
      const names = new Map<string, string>();
      for (const h of ["chen", BOT_HANDLE()]) {
        const p = log.upsertParticipant({ handle: h });
        names.set(p.id, p.displayName ?? h);
      }
      if (msgs.length === 0) {
        console.log("（还没有记录）");
        break;
      }
      for (const m of msgs) {
        const who = names.get(m.senderId) ?? m.senderId.slice(0, 8);
        const t = new Date(m.createdAt).toISOString().slice(11, 19);
        console.log(`  ${t}  ${who.padEnd(6)} ${m.content.slice(0, 60)}`);
      }
      break;
    }

    case "search": {
      const q = rest.join(" ").trim();
      if (!q) {
        console.error("用法: pnpm chatlog search <关键词>");
        process.exitCode = 1;
        break;
      }
      const hits = log.search(q, { limit: 20 });
      console.log(`  「${q}」命中 ${hits.length} 条${[...q].length < 3 ? "（2 字以下走 LIKE 回退）" : ""}`);
      for (const m of hits) {
        const t = new Date(m.createdAt).toISOString().slice(0, 19).replace("T", " ");
        console.log(`  ${t}  ${m.content.slice(0, 60)}`);
      }
      break;
    }

    case "export": {
      if (rest.includes("--md")) {
        const md = log.exportMarkdown(DEFAULT_CONV);
        const out = join(dirname(dbPath()), "export.md");
        writeFileSync(out, md, "utf8");
        console.log(`  已导出 ${out}（${md.split("\n").length} 行）`);
      } else {
        const jsonl = log.exportJsonl();
        const out = join(dirname(dbPath()), "export.jsonl");
        writeFileSync(out, jsonl, "utf8");
        console.log(`  已导出 ${out}（${jsonl.split("\n").filter(Boolean).length} 条）`);
      }
      break;
    }

    case "stats": {
      const s = log.stats();
      console.log(`  会话 ${s.conversations} · 消息 ${s.messages} · 参与者 ${s.participants}`);
      console.log(`  文件 ${existsSync(log.path) ? log.path : "（尚未创建）"}`);
      break;
    }

    default:
      console.log("用法：pnpm chatlog <init|append|list|search|export|stats>");
      if (!cmd) process.exitCode = 1;
  }

  log.close();
}

main();
