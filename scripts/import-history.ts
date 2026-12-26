/**
 * 一次性迁移：把旧的 memory/history.jsonl 对话窗口导入聊天库。
 *
 * 背景：聊天记录库是后来才加的；界面早已改读 chatlog，但 Session 的 24 轮窗口
 * 仍从 history.jsonl 读取。现在窗口改为从聊天库按 conversationId 读取，
 * 这个脚本只负责把旧文件里聊天库没有的那部分补进去，然后 history.jsonl 就可以退休。
 *
 * 默认 dry-run；加 --yes 才写聊天库。幂等：
 *   - 先用「同发送者 + 同内容 + 60 秒内」匹配已有消息，避免聊天库与历史时间戳差几毫秒就重复；
 *   - 新写入使用由会话/发送者/时间/内容算出的稳定 id，重复运行不会二次写入。
 * 图片的视觉转述（「他发来一张图片……」）如果对应聊天库里已有的 image 消息，会直接跳过，
 * 不把转述再当成一条普通文本消息。
 *
 * 用法：
 *   node --experimental-strip-types scripts/import-history.ts --persona=virgo
 *   node --experimental-strip-types scripts/import-history.ts --persona=virgo --yes
 *   # 非默认像：--avatar=... --conversation=main:<avatar>
 */

import { createHash } from "node:crypto";
import { logWarn } from "../modules/shared/log.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ChatLog, type Message } from "../modules/shared/chatlog/index.ts";
import { chatlogPath, personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";

const args = process.argv.slice(2);
const arg = (name: string): string | undefined =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const YES = args.includes("--yes");
const defaultPersona = resolveDefaultPersonaId() ?? "virgo";
const avatar = arg("avatar") ?? arg("persona") ?? defaultPersona;
if (!/^[A-Za-z0-9_-]+$/.test(avatar)) throw new Error("--avatar/--persona 必须是合法 id");
const conversationId = arg("conversation") ?? (avatar === defaultPersona ? "main" : `main:${avatar}`);
if (!/^[A-Za-z0-9:_-]+$/.test(conversationId)) throw new Error("--conversation 必须是合法会话 id");

const historyPath = join(personaMemoryDir(avatar), "history.jsonl");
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
    const parsed = JSON.parse(line) as Partial<Turn>;
    if ((parsed.role === "user" || parsed.role === "agent") &&
        typeof parsed.content === "string" && typeof parsed.at === "string") {
      turns.push(parsed as Turn);
    }
  } catch (error) {
          logWarn("import-history", error);
    /* 坏行跳过 */
  }
}

const log = ChatLog.open(chatlogPath());
try {
  const self = log.upsertParticipant({ handle: avatar, displayName: avatar, kind: "bot" });
  const user = log.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
  const conversationExists = log.listConversations().some((c) => c.id === conversationId);
  if (!conversationExists && YES) {
    log.createConversation({ id: conversationId, title: "和她的对话", members: [user.id, self.id] });
  }

  const existing: Message[] = [];
  if (conversationExists) {
    let before: number | undefined;
    let beforeSeq: number | undefined;
    for (let pageNo = 0; pageNo < 1000; pageNo++) {
      const page = log.listMessages({
        conversationId,
        limit: 1000,
        ...(before === undefined ? {} : { before, beforeSeq }),
      });
      if (page.length === 0) break;
      existing.unshift(...page);
      if (page.length < 1000) break;
      const first = page[0]!;
      before = first.createdAt;
      beforeSeq = first.seq;
    }
  }

  const claimed = new Set<string>();
  const planned = new Set<string>();
  const senderFor = (role: Turn["role"]) => role === "user" ? user.id : self.id;
  const findTextMatch = (turn: Turn, at: number): Message | undefined => {
    const senderId = senderFor(turn.role);
    let best: { message: Message; distance: number } | undefined;
    for (const message of existing) {
      if (claimed.has(message.id) || message.senderId !== senderId || message.content !== turn.content) continue;
      const distance = Math.abs(message.createdAt - at);
      if (distance > 60_000) continue;
      if (!best || distance < best.distance) best = { message, distance };
    }
    return best?.message;
  };
  const findImageMatch = (at: number): Message | undefined => {
    let best: { message: Message; distance: number } | undefined;
    for (const message of existing) {
      if (claimed.has(message.id) || message.senderId !== user.id || message.type !== "image") continue;
      const distance = Math.abs(message.createdAt - at);
      if (distance > 60_000) continue;
      if (!best || distance < best.distance) best = { message, distance };
    }
    return best?.message;
  };

  let matched = 0;
  let wouldInsert = 0;
  let invalid = 0;
  for (const turn of turns) {
    const at = Date.parse(turn.at);
    if (!Number.isFinite(at)) {
      invalid++;
      continue;
    }
    // 旧窗口里的图片轮次是视觉转述，聊天库里对应的应该是已有的 image 消息。
    const match = (turn.role === "user" && /发来一张图片/.test(turn.content))
      ? (findTextMatch(turn, at) ?? findImageMatch(at))
      : findTextMatch(turn, at);
    if (match) {
      claimed.add(match.id);
      matched++;
      continue;
    }

    const senderId = senderFor(turn.role);
    const id = "history-" + createHash("sha256")
      .update([conversationId, senderId, String(at), turn.content].join("\u0000"))
      .digest("hex").slice(0, 32);
    if (log.getMessage(id) || planned.has(id)) {
      claimed.add(id);
      matched++;
      continue;
    }
    wouldInsert++;
    planned.add(id);
    if (YES) {
      log.appendMessage({
        id,
        conversationId,
        senderId,
        content: turn.content,
        createdAt: at,
        meta: { importedFrom: "history.jsonl", originalRole: turn.role, originalAt: turn.at },
      });
      claimed.add(id);
    }
  }

  console.log(`  从 ${historyPath} 读取 ${turns.length} 条旧窗口轮次（会话 ${conversationId}）`);
  console.log(`  ${YES ? "新增" : "预计新增"} ${wouldInsert} 条 · 已有对应跳过 ${matched} 条 · 无效时间跳过 ${invalid} 条`);
  if (!conversationExists) console.log(`  ${YES ? "已创建" : "dry-run：--yes 时会创建"}会话 ${conversationId}`);
  if (!YES) console.log("  以上只是 dry-run；确认无误后加 --yes 真正写入聊天库。");
  console.log(`  聊天库现在共 ${log.stats().messages} 条`);
} finally {
  log.close();
}
