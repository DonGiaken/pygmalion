/**
 * 本地网页界面。
 *
 * 用法：
 *   pnpm web        # 默认 http://127.0.0.1:8787
 *
 * 设计要点：
 *   - 零依赖：只用 node:http，没有构建步骤
 *   - 服务端推送用 SSE（浏览器原生支持，不需要 WebSocket 库）
 *   - 只监听 127.0.0.1 —— 数据本地，不对外暴露
 *   - 她的多条消息按真人节奏逐条推送（复用 src/session.ts 的延迟函数）
 */

import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

import { ChatLog } from "./chatlog/index.ts";
import { chatlogPath } from "./paths.ts";
import { mirrorLine, shouldMirror } from "./mirror.ts";
import { TYPING_GRACE_MS, TYPING_IDLE_MS } from "./timing.ts";
import { buildMiraProfile, generateAsMira, sampleNoPunct, sampleTargetChars } from "./mira.ts";
import type { StyledMessage } from "./style.ts";
import { networkInterfaces } from "node:os";

import { readLlmConfig } from "./llm.ts";
import { PROJECT_ROOT } from "./paths.ts";
import {
  Session,
  interMessageDelayMs,
  thinkDelayMs,
} from "./session.ts";

const PERSONA_ID = process.env["PYGMALION_PERSONA"] ?? "virgo";
const PORT = Number(process.env["PYGMALION_PORT"] ?? 8787);
const HOST = process.env["PYGMALION_HOST"] ?? "127.0.0.1";
const SIMULATE_DELAY = (process.env["PYGMALION_DELAY"] ?? "1") !== "0";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- SSE

type SseClient = { id: number; res: ServerResponse };

const clients = new Set<SseClient>();
let nextClientId = 1;

function push(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    client.res.write(payload);
  }
}

// ---------------------------------------------------------------- 服务

const llm = readLlmConfig();
// ── 聊天记录库（独立组件；这里只是接上，不侵入记忆）──
const CHATLOG_PATH = chatlogPath();
const CHATLOG_CONV = "main";
const chatlog = ChatLog.open(CHATLOG_PATH);

const chUser = chatlog.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
const chVirgo = chatlog.upsertParticipant({ handle: PERSONA_ID, displayName: PERSONA_ID, kind: "bot" });
if (!chatlog.listConversations().some((c) => c.id === CHATLOG_CONV)) {
  chatlog.createConversation({ id: CHATLOG_CONV, title: "和她的对话", members: [chUser.id, chVirgo.id] });
}
const participantNames = new Map<string, string>([
  [chUser.id, "你"],
  [chVirgo.id, "她"],
]);

const session = new Session(PERSONA_ID, llm, {
  chatlog,
  conversationId: CHATLOG_CONV,
  selfParticipantId: chVirgo.id,
  userParticipantId: chUser.id,
  participantNames,
});

// 她开始翻记录时，让前端知道（显示"正在翻记录"）
session.onRecall = (query) => push("recall", { query });

const INDEX_PATH = join(PROJECT_ROOT, "public", "index.html");

/**
 * 每次请求都重新读 —— 16K 的文件，代价可以忽略。
 *
 * ★ 之前是启动时读进内存，结果改了前端必须重启服务才生效，
 *   手机上看到的一直是旧页面，排查时很容易误判成"没修好"。
 */
function indexHtml(): string {
  return readFileSync(INDEX_PATH, "utf8");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** 她主动开口（只在第一个客户端连上时检查一次） */
let proactiveChecked = false;

async function maybeReachOut(): Promise<void> {
  if (proactiveChecked) return;
  proactiveChecked = true;

  const decision = session.shouldReachOut();
  if (!decision.should) {
    console.log(`[pygmalion] 不主动找用户：${decision.reason}`);
    return;
  }

  try {
    const messages = await session.reachOut();
    if (messages.length === 0) return;
    console.log(`[pygmalion] 她先开口了（${decision.reason}）`);
    await pushMessages(messages, true);
  } catch (error) {
    console.error(`[pygmalion] 主动搭话失败：${(error as Error).message}`);
  }
}

/** 按真人节奏逐条推送 */
async function pushMessages(messages: string[], proactive = false): Promise<void> {
  const energy = session.energyNow();

  push("typing", { on: true });

  // ★ 先等他打完 —— 他还在敲的时候插话是最不像人的地方
  if (SIMULATE_DELAY) await waitForUserToStopTyping();

  const replyChars = messages.join("").length;
  if (SIMULATE_DELAY) await sleep(thinkDelayMs(energy, replyChars, lastUserText));

  for (const [index, message] of messages.entries()) {
    if (index > 0 && SIMULATE_DELAY) {
      await sleep(interMessageDelayMs(message));
    }
    push("message", { text: message, proactive, first: index === 0 });
  }

  push("typing", { on: false });
  push("state", session.stateSummary());

  // ★ 记忆抽取是在后台跑的，上面的 state 快照可能还没包含刚落盘的事实。
  //   等它结束再补推一次，否则界面上"她记得的事"要刷新页面才更新。
  void session
    .flush()
    .then(() => {
      push("state", session.stateSummary());
      push("memory", session.memorySummary());
    })
    .catch(() => {});
}

async function handleSend(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  let text = "";
  let mode = "virgo";
  /**
   * 客户端生成的 id。
   *
   * ★ 为什么要客户端给：本地发送必须"立刻显示"，
   *   而服务端自己生成 id 的话，前端在发出去的那一刻并不知道
   *   这句话以后叫什么名字，轮询拉回来只能靠**内容相同**去猜 ——
   *   重复内容、快速连发时必错，还得维护一个回执队列打补丁。
   *   前端生成 id 之后，认自己那句就是一次 Set 查找。
   */
  let clientId: string | null = null;
  try {
    const body = JSON.parse(raw) as { text?: unknown; mode?: unknown; clientId?: unknown };
    text = String(body.text ?? "").trim();
    mode = String(body.mode ?? "virgo");
    const cid = typeof body.clientId === "string" ? body.clientId.trim() : "";
    clientId = cid.length > 0 && cid.length <= 64 ? cid : null;
  } catch {
    json(res, 400, { error: "请求体不是合法 JSON" });
    return;
  }

  if (!text) {
    json(res, 400, { error: "空消息" });
    return;
  }

  // ── 镜子模式：用你自己的说话方式回应你 ──
  if (mode === "mira") {
    const mira = loadMira();
    if (!mira.ready) {
      json(res, 200, { ok: false, reason: mira.reason });
      return;
    }
    json(res, 202, { ok: true });
    try {
      push("typing", { on: true });
      const out = await generateAsMira(llm, mira.profile, text, {
        temperature: 1.0,
        targetChars: sampleTargetChars(mira.profile.features, mira.profile.lengths),
        noPunct: sampleNoPunct(mira.profile.features),
      });
      push("typing", { on: false });
      if (out.length === 0) {
        reportProblem("镜子这次没有输出");
        return;
      }
      for (const m of out) push("message", { text: m, mira: true });
    } catch (error) {
      push("typing", { on: false });
      reportProblem((error as Error).message);
    }
    return;
  }

  if (session.isBusy) {
    json(res, 409, { error: "她还在说上一条" });
    return;
  }

  lastUserText = text;
  lastUserTypingAt = 0; // 发出去了就不再算"正在输入"

  // 立刻返回，内容通过 SSE 推送 —— 手机端不用干等 HTTP 响应
  json(res, 202, { ok: true });

  try {
    const messages = await session.respond(text, { messageId: clientId });
    if (messages.length === 0) {
      push("typing", { on: false });
      // 她选择不回复，不是出错
      if (session.lastTurnSilent) {
        push("state", session.stateSummary());
        push("silent", {});
        return;
      }
      reportProblem("她这次没有输出");
      return;
    }
    await pushMessages(messages);
  } catch (error) {
    push("typing", { on: false });
    reportProblem((error as Error).message);
  }
}


// ---------------------------------------------------------------- 照见

/**
 * 语料只读一次。找不到就静默关闭照见功能 ——
 * 宁可没有镜子，也不要给一个错的镜子。
 */
let corpusCache: string[] | null = null;
function loadCorpus(): string[] {
  if (corpusCache) return corpusCache;
  const path = process.env["MIRA_CORPUS"] ?? join(PROJECT_ROOT, "mira", "corpus.jsonl");
  if (!existsSync(path)) {
    corpusCache = [];
    return corpusCache;
  }
  const out: string[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj["type"] !== "user/message") continue;
      const c = (obj["data"] as Record<string, unknown> | undefined)?.["content"];
      const t = Array.isArray(c)
        ? c.map((x) => String((x as Record<string, unknown>)["text"] ?? "")).join("").trim()
        : "";
      if (t && !t.startsWith("Current runtime context")) out.push(t);
    } catch {
      /* 跳过坏行 */
    }
  }
  corpusCache = out;
  return out;
}

/** 最近 n 条用户消息（从会话历史里取） */
function recentUserMessages(n: number): string[] {
  const out: string[] = [];
  for (const turn of session.recentTurns(n * 2)) {
    if (turn.role === "user") out.push(turn.content);
  }
  return out.slice(-n);
}

/**
 * Mira 档案 —— 启动时用本地语料建一次。
 *
 * ★ 没有语料就没有镜子。宁可没有，也不要给一个错的镜子（沿用 /api/mirror 的原则）。
 */
type MiraState =
  | { ready: true; profile: ReturnType<typeof buildMiraProfile>; facet: string }
  | { ready: false; reason: string };

let miraState: MiraState | null = null;

function loadMira(): MiraState {
  if (miraState) return miraState;
  const corpus = loadCorpus();
  if (corpus.length < 30) {
    miraState = {
      ready: false,
      reason: `语料不够（${corpus.length} 条，至少 30 条）。把对话记录放到 mira/corpus.jsonl。`,
    };
    return miraState;
  }
  const styled: StyledMessage[] = corpus.map((content) => ({ role: "user" as const, content }));
  const profile = buildMiraProfile(styled, "all", 10);
  miraState = { ready: true, profile, facet: "all" };
  return miraState;
}

/**
 * 用户最后一次敲键盘的时间。
 *
 * ★ 为什么放在服务端而不是前端自己等：
 *   她"在不在打字"要影响**回复时机**。前端只知道自己的状态，
 *   而决定何时发送的是服务端。所以前端只发心跳，等待由这边做。
 */
let lastUserTypingAt = 0;

/**
 * 最近一次失败。
 *
 * ★ 之前错误只走 SSE 的 problem 事件，而前端改成轮询后
 *   就没有任何通道了 —— 失败既不显示也不打日志，
 *   表现为"发了消息她没回，什么都不知道"。
 *   现在存下来给轮询取走，同时打 stderr。
 */
let lastProblem: { message: string; at: number } | null = null;

function reportProblem(message: string): void {
  lastProblem = { message, at: Date.now() };
  console.error(`[pygmalion] 出错：${message}`);
}

/** 用户最近那句话（用于判断"是不是还没说完"） */
let lastUserText = "";

async function waitForUserToStopTyping(): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const idleFor = Date.now() - lastUserTypingAt;
    // 从没打过字，或已经停手，或等太久了
    if (lastUserTypingAt === 0 || idleFor >= TYPING_IDLE_MS) return;
    if (Date.now() - startedAt >= TYPING_GRACE_MS) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}


// ---------------------------------------------------------------- 认证
/**
 * 令牌认证。
 *
 * ★ 只要进程能被别人访问到，就必须有这一层：
 *   /api/history 会返回**全部**聊天记录，/api/send 会花你的 API 额度。
 *   没有认证就上公网 = 把这两样都送给任何人。
 *
 * 用法：
 *   PYGMALION_TOKEN=<随机串> pnpm web
 *   手机打开 http://<地址>/?t=<随机串>  →  种下 cookie，之后正常访问
 *
 * 没设 PYGMALION_TOKEN 时不启用（本地开发、冒烟测试）。
 */
const AUTH_TOKEN = process.env["PYGMALION_TOKEN"] ?? "";
const COOKIE_NAME = "pyg";

function readCookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/** 返回 true 表示已放行；false 表示已经回了 401 */
function guard(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (!AUTH_TOKEN) return true;

  // 1) 带令牌的链接：种 cookie 然后重定向到干净地址（避免令牌留在历史里）
  const fromQuery = url.searchParams.get("t");
  if (fromQuery && fromQuery === AUTH_TOKEN) {
    res.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${AUTH_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
    );
    res.writeHead(302, { Location: url.pathname });
    res.end();
    return false;
  }

  // 2) 已种下的 cookie
  if (readCookie(req, COOKIE_NAME) === AUTH_TOKEN) return true;

  // 3) 命令行 / 客户端用 Bearer
  if (req.headers.authorization === `Bearer ${AUTH_TOKEN}`) return true;

  json(res, 401, { error: "需要令牌。打开 /?t=<你的 PYGMALION_TOKEN>" });
  return false;
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  // ★ 认证必须在任何路由之前
  if (!guard(req, res, url)) return;

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(indexHtml());
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const client: SseClient = { id: nextClientId++, res };
    clients.add(client);

    // 连上先给一份当前状态
    res.write(`event: ready\ndata: ${JSON.stringify(session.stateSummary())}\n\n`);
    res.write(
      `event: memory\ndata: ${JSON.stringify(session.memorySummary())}\n\n`,
    );

    const keepAlive = setInterval(() => res.write(": ping\n\n"), 25_000);

    req.on("close", () => {
      clearInterval(keepAlive);
      clients.delete(client);
    });

    void maybeReachOut();
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/mirror") {
    const latest = recentUserMessages(1)[0] ?? "";
    const line = shouldMirror(latest)
      ? mirrorLine(recentUserMessages(8), loadCorpus())
      : null;
    json(res, 200, { line });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/typing") {
    // 心跳：前端每次输入都打一下，服务端据此判断"他还在打"
    lastUserTypingAt = Date.now();
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/history") {
    // ★ 界面显示**全部**历史；但她只看到窗口内的那些（HISTORY_REPLAY）。
    //   这是两件事，不要混。
    const limitRaw = Number(url.searchParams.get("limit") ?? 50);
    const beforeRaw = url.searchParams.get("before");
    const messages = chatlog.listMessages({
      conversationId: CHATLOG_CONV,
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      ...(beforeRaw ? { before: Number(beforeRaw) } : {}),
    });
    json(res, 200, {
      messages: messages.map((m) => ({
        id: m.id,
        at: m.createdAt,
        self: m.senderId === chVirgo.id,
        text: m.content,
      })),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/since") {
    // ★ 轮询取新消息。
    //   为什么不用 SSE：Cloudflare 隧道会把 text/event-stream 缓冲住，
    //   本地正常、公网一个字节都不流（实测）。轮询任何代理都能过。
    const after = Number(url.searchParams.get("after") ?? 0);
    const fresh = chatlog
      .listMessages({ conversationId: CHATLOG_CONV, limit: 100 })
      .filter((m) => m.createdAt > after);

    json(res, 200, {
      messages: fresh.map((m) => ({
        id: m.id,
        at: m.createdAt,
        self: m.senderId === chVirgo.id,
        text: m.content,
      })),
      typing: session.isBusy,
      // 失败要让界面看见，否则"发了没回"变成无声的黑洞
      problem: lastProblem && lastProblem.at > after ? lastProblem : null,
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/state") {
    json(res, 200, {
      state: session.stateSummary(),
      memory: session.memorySummary(),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/send") {
    void handleSend(req, res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/forget") {
    void (async () => {
      const raw = await readBody(req);
      let id = "";
      try {
        id = String((JSON.parse(raw) as { id?: unknown }).id ?? "");
      } catch {
        json(res, 400, { error: "请求体不是合法 JSON" });
        return;
      }
      const removed = session.forget(id);
      json(res, removed ? 200 : 404, { ok: removed });
      if (removed) {
        // 让所有开着的页面同步更新
        push("memory", session.memorySummary());
        push("state", session.stateSummary());
      }
    })();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/reset") {
    session.resetContext();
    json(res, 200, { ok: true });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("404");
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `\n[pygmalion] 端口 ${PORT} 已被占用。\n` +
        `  可能是上一次的服务没退干净，或者你在跑第二个实例。\n` +
        `  换端口：PYGMALION_PORT=8788 pnpm web\n` +
        `  查占用：lsof -nP -iTCP:${PORT} -sTCP:LISTEN\n`,
    );
  } else {
    console.error(`\n[pygmalion] 启动失败：${error.message}\n`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const state = session.stateSummary();
  console.log(
    `\n[pygmalion] ${state.personaId} · ${state.typeLabel} · ${state.chronotype} · ${state.model}`,
  );
  console.log(`[pygmalion] 记得 ${state.factCount} 件事`);
  console.log(`[pygmalion] http://${HOST}:${PORT}`);

  // 手机访问时 127.0.0.1 是手机自己，给出局域网地址
  if (HOST === "0.0.0.0") {
    for (const list of Object.values(networkInterfaces())) {
      for (const net of list ?? []) {
        if (net.family === "IPv4" && !net.internal) {
          console.log(`[pygmalion] 手机可访问：http://${net.address}:${PORT}`);
        }
      }
    }
  }
  console.log("");
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\n[pygmalion] 保存中…");
    void session.shutdown().finally(() => {
      console.log(`[pygmalion] 已保存。她记得 ${session.memory.factCount} 件事。`);
      process.exit(0);
    });
  });
}
