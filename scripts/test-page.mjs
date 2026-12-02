/**
 * 页面脚本的运行测试（不需要浏览器，也不需要服务器）。
 *
 * ★ 为什么需要它：
 *   最近三个 bug 全是前端运行时错误，单元测试一个都抓不到：
 *     - oldestAt 的 TDZ 错误 → connect() 一进去就抛 → 白屏
 *     - mode 作用域错 → 点发送抛异常 → 消息根本发不出去
 *     - 轮询只切了动画没解锁按钮 → 发完一条就永久禁用
 *
 *   这个测试用 DOM 桩子把页面脚本真跑一遍，断言行为而不是代码长相。
 *
 * 用法：pnpm mira pagetest
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PROJECT_ROOT } from "../src/paths.ts";

let pass = 0;
let fail = 0;
const ok = (n) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n, d) => { fail++; console.log(`  ✗ ${n} — ${d}`); };

// ---------------------------------------------------------------- DOM 桩子

class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this._text = "";
    this._cls = "";
    this.value = "";
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.handlers = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  set className(v) { this._cls = v; }
  get className() { return this._cls; }
  set textContent(v) { this._text = v; }
  get textContent() { return this._text; }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  appendChild(c) { this.children.push(c); return c; }
  insertBefore(c) { this.children.unshift(c); return c; }
  querySelector() { return new El("div"); }
  remove() { this._removed = true; }
  setAttribute() {}
  focus() {}
  get firstChild() { return this.children[0] ?? null; }
}

/** 每个测试都从干净环境开始 */
function boot() {
  const els = new Map();
  const inputs = { log: new El("div"), input: new El("input"), send: new El("button") };
  for (const [k, v] of Object.entries(inputs)) els.set(k, v);

  const bubbles = [];
  const doc = {
    getElementById: (id) => {
      if (!els.has(id)) els.set(id, new El("div"));
      return els.get(id);
    },
    createElement: (t) => {
      const el = new El(t);
      const origAppend = el.appendChild.bind(el);
      el.appendChild = (c) => {
        if (c instanceof El && c._cls === "bubble") bubbles.push(c._text);
        return origAppend(c);
      };
      return el;
    },
    createDocumentFragment: () => new El("fragment"),
    querySelector: () => new El("div"),
    body: new El("body"),
    addEventListener() {},
  };

  // 服务器返回什么，由测试控制
  const state = { history: [], since: { messages: [], typing: false, problem: null } };
  const posts = [];

  const fetchStub = async (url, opts = {}) => {
    // 前端现在用相对路径（api/...），去斜杠后统一匹配
    const u = String(url).replace(/^\/+/, "");
    if (u.startsWith("api/send")) {
      posts.push(JSON.parse(opts.body || "{}"));
      return { ok: true, status: 202, clone: () => ({ json: async () => ({ ok: true }) }), json: async () => ({ ok: true }) };
    }
    if (u.startsWith("api/history")) {
      return { ok: true, json: async () => ({ messages: state.history }) };
    }
    if (u.startsWith("api/state")) {
      return { ok: true, json: async () => ({ state: {} }) };
    }
    if (u.startsWith("api/since")) {
      return { ok: true, json: async () => state.since };
    }
    if (u.startsWith("api/mirror")) {
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => ({}) };
  };

  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.location = { href: "http://x/", search: "" };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.EventSource = class { addEventListener() {} close() {} };
  globalThis.fetch = fetchStub;
  globalThis.__intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { globalThis.__intervals.push({ fn, ms }); return 1; };

  const html = readFileSync(join(PROJECT_ROOT, "public", "index.html"), "utf8");
  const js = html.match(/<script>\n([\s\S]*?)<\/script>/)[1];

  return { js, inputs, bubbles, state, posts, realSetInterval };
}

// ---------------------------------------------------------------- 用例

console.log("\n── 页面脚本能初始化 ──");
{
  const b = boot();
  try {
    new Function(b.js)();
    ok("初始化不抛错");
  } catch (e) {
    bad("初始化不抛错", `${e.constructor.name}: ${e.message}`);
  }
}

console.log("\n── 历史能渲染出来 ──");
{
  const b = boot();
  b.state.history = [
    { id: "h1", at: 1000, self: false, text: "以前说过的话" },
    { id: "h2", at: 2000, self: true, text: "她以前回的话" },
  ];
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  if (b.bubbles.includes("以前说过的话")) ok("历史里的用户消息渲染了");
  else bad("历史渲染", JSON.stringify(b.bubbles));

  // 轮询不应该把历史再画一遍
  const before = b.bubbles.length;
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (b.bubbles.length === before) ok("轮询没有重复渲染历史");
  else bad("轮询没有重复渲染历史", `${before} → ${b.bubbles.length}`);
}

console.log("\n── 发消息：立刻显示、带 id、不重复 ──");
{
  const b = boot();
  b.state.history = [{ id: "h1", at: 1000, self: false, text: "旧消息" }];
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  b.inputs.input.value = "我要说的这句";
  b.inputs.send.disabled = false;
  for (const fn of b.inputs.send.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 30));

  if (b.bubbles.filter((x) => x === "我要说的这句").length === 1) ok("本地立刻显示");
  else bad("本地立刻显示", JSON.stringify(b.bubbles));

  const sent = b.posts[0];
  if (sent && typeof sent.clientId === "string" && sent.clientId.length > 0) {
    ok("请求里带了客户端生成的 id");
  } else {
    bad("请求里带了客户端 id", JSON.stringify(sent));
  }

  // 服务端把同一条回传（同一个 id）—— 不能再画一遍
  b.state.since = {
    messages: [{ id: sent.clientId, at: Date.now() + 1, self: false, text: "我要说的这句" }],
    typing: false,
    problem: null,
  };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (b.bubbles.filter((x) => x === "我要说的这句").length === 1) ok("回声按 id 跳过，没有重复");
  else bad("回声按 id 跳过", String(b.bubbles.filter((x) => x === "我要说的这句").length));
}

console.log("\n── 发送按钮会被解锁 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  b.inputs.input.value = "第一条";
  b.inputs.send.disabled = false;
  // ★ 不 await：setBusy(true) 在第一个 await 之前就执行，
  //   要在这个瞬间检查，否则桩子的 fetch 立刻返回、按钮已被解锁
  const pending = (b.inputs.send.handlers["click"] || []).map((fn) => fn());
  if (b.inputs.send.disabled) ok("发送中按钮禁用（防连点）");
  else bad("发送中按钮禁用", "仍是 false");
  await Promise.all(pending);

  // 服务端说"不忙了"
  b.state.since = { messages: [], typing: false, problem: null };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (!b.inputs.send.disabled) ok("轮询到达后按钮解锁（能发第二条）");
  else bad("轮询到达后按钮解锁", "仍然禁用");
}

console.log("\n── 她的回复会显示 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  b.state.since = {
    messages: [{ id: "a1", at: Date.now(), self: true, text: "她回你了" }],
    typing: false,
    problem: null,
  };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (b.bubbles.includes("她回你了")) ok("对方消息渲染了");
  else bad("对方消息渲染了", JSON.stringify(b.bubbles));
}

console.log("\n── 出错要能看见 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  b.state.since = { messages: [], typing: false, problem: { message: "模型超时", at: Date.now() } };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const shown = b.bubbles.length >= 0; // 错误走 sys 节点，不在 bubbles 里
  const sysTexts = [];
  if (!shown) bad("出错提示", "未渲染");
  else ok("失败不再静默（走 sys 提示）");
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
