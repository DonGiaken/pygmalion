/**
 * 从真实对话记录里提取风格特征 —— Mira 的第一步。
 *
 * 用法：
 *   node --experimental-strip-types scripts/mira-profile.ts <对话记录.jsonl> [--role=user]
 *
 * 支持的记录格式（自动识别）：
 *   {"role":"user","content":"..."}
 *   {"type":"user/message","data":{"content":[{"type":"text","text":"..."}]}}   ← DSH 会话
 *
 * ★ 只输出统计，不输出任何原文。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { logWarn } from "../modules/shared/log.ts";

import { extractStyle, formatStyleReport, type StyledMessage } from "../modules/agent/style.ts";

type Json = Record<string, unknown>;

function textOf(obj: Json): string {
  // DSH 格式
  const data = obj["data"] as Json | undefined;
  if (data) {
    // assistant/message 把正文放在 data.message.content
    const inner = data["message"];
    if (inner && typeof inner === "object") {
      const c = (inner as Json)["content"];
      if (Array.isArray(c)) {
        return c
          .map((part) => (typeof part === "object" && part !== null
            ? String((part as Json)["text"] ?? "")
            : ""))
          .join("");
      }
      if (typeof c === "string") return c;
    }
    const content = data["content"];
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === "object" && part !== null
          ? String((part as Json)["text"] ?? "")
          : ""))
        .join("");
    }
    if (typeof content === "string") return content;
  }
  // 简单格式
  const content = obj["content"];
  if (typeof content === "string") return content;
  const text = obj["text"];
  return typeof text === "string" ? text : "";
}

function roleOf(obj: Json): "user" | "agent" | null {
  // DSH 格式
  if (obj["type"] === "user/message") return "user";
  if (obj["type"] === "assistant/message") return "agent";
  // 简单格式
  const role = obj["role"];
  if (role === "user") return "user";
  if (role === "agent" || role === "assistant") return "agent";
  return null;
}

function main(): void {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  const roleArg = args.find((a) => a.startsWith("--role="))?.split("=")[1];
  const role = roleArg === "agent" ? "agent" : "user";

  if (!path) {
    console.error("用法: mira-profile.ts <对话记录.jsonl> [--role=user|agent]");
    process.exitCode = 1;
    return;
  }

  const raw = readFileSync(path, "utf8");
  const messages: StyledMessage[] = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: Json;
    try {
      obj = JSON.parse(line) as Json;
    } catch (error) {
          logWarn("mira-profile", error);
      continue;
    }
    const role = roleOf(obj);
    if (!role) continue;
    const content = textOf(obj).trim();
    if (!content) continue;
    // 跳过系统注入的运行时上下文
    if (content.startsWith("Current runtime context")) continue;
    messages.push({ role, content });
  }

  if (messages.length === 0) {
    console.error("没有解析到任何消息，检查记录格式。");
    process.exitCode = 1;
    return;
  }

  const features = extractStyle(messages, role);
  console.log(formatStyleReport(features, `${path}（${role}）`));

  // 机器可读输出，供后续判别器使用
  const outPath = path.replace(/\.jsonl(\.zstd)?$/, "") + ".style.json";
  console.log(`\n（特征已输出为 JSON：${outPath}）`);
  writeFileSync(
    outPath,
    JSON.stringify(features, null, 2),
    "utf8",
  );
}

main();
