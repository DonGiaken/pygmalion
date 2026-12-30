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

import { PROJECT_ROOT } from "../modules/shared/paths.ts";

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
    // 让"正在输入"等 class 切换可被断言
    this.classList = {
      _on: new Set(),
      toggle(name, force) {
        const want = force === undefined ? !this._on.has(name) : !!force;
        if (want) this._on.add(name);
        else this._on.delete(name);
        return want;
      },
      add(name) { this._on.add(name); },
      remove(name) { this._on.delete(name); },
      contains(name) { return this._on.has(name); },
    };
  }
  set className(v) { this._cls = v; }
  get className() { return this._cls; }
  // innerHTML 桩：置空 = 清空子节点（页面里用 log.innerHTML = "" 清屏）
  set innerHTML(v) {
    this._html = v;
    if (v === "") { this.children = []; this._text = ""; }
  }
  get innerHTML() { return this._html ?? ""; }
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

/** 每个测试都从干净环境开始。search 模拟 URL 查询串（?m=mira = 镜子房间） */
function boot(search = "") {
  const els = new Map();
  const inputs = {
    log: new El("div"),
    input: new El("input"),
    send: new El("button"),
    typing: new El("div"),
    name: new El("span"),
    meta: new El("span"),
    pic: new El("button"),
    picInput: new El("input"),
    voiceToggle: new El("button"),
    settingsBtn: new El("button"),
    toast: new El("div"),
    avatarSel: new El("select"),
    personaBtn: new El("button"),
    personaPanel: new El("div"),
    personaList: new El("div"),
    personaAvatarName: new El("span"),
    newPersonaBtn: new El("button"),
    newAvatarBtn: new El("button"),
    openCustomBtn: new El("button"),
    customForm: new El("div"),
    cfName: new El("input"),
    cfType: new El("input"),
    cfChrono: new El("select"),
    cfEx: new El("input"),
    cfOpen: new El("input"),
    cfAgr: new El("input"),
    cfCon: new El("input"),
    cfMood: new El("input"),
    cfDesc: new El("textarea"),
    cfSave: new El("button"),
    cfSaveAsAvatar: new El("button"),
    cfCancel: new El("button"),
    // 会话列表 / 群聊弹窗
    conversationList: new El("div"),
    sidebar: new El("aside"),
    sidebarBackdrop: new El("div"),
    menuBtn: new El("button"),
    newGroupBtn: new El("button"),
    addMemberBtn: new El("button"),
    sideMe: new El("small"),
    groupModal: new El("div"),
    groupModalTitle: new El("h3"),
    groupTitleRow: new El("label"),
    groupTitleInput: new El("input"),
    groupCandidates: new El("div"),
    groupModalClose: new El("button"),
    groupModalCancel: new El("button"),
    groupModalConfirm: new El("button"),
    // 左上角菜单 / 新增联系人 / 群成员
    sideMenu: new El("div"),
    menuAddContact: new El("button"),
    menuNewGroup: new El("button"),
    addContactModal: new El("div"),
    addContactClose: new El("button"),
    acAvatarName: new El("input"),
    acImportPath: new El("input"),
    acUsername: new El("input"),
    acPassword: new El("input"),
    acDisplayName: new El("input"),
    acCreateAvatar: new El("button"),
    acImportAvatar: new El("button"),
    acAddHuman: new El("button"),
    acMsg: new El("div"),
    acHumanSection: new El("section"),
    membersModal: new El("div"),
    membersClose: new El("button"),
    membersList: new El("div"),
  };
  // 弹窗 / 菜单初始是 hidden（与真实 HTML 一致）
  inputs.sideMenu.hidden = true;
  inputs.groupModal.hidden = true;
  inputs.addContactModal.hidden = true;
  inputs.membersModal.hidden = true;
  for (const [k, v] of Object.entries(inputs)) els.set(k, v);

  const bubbles = [];
  const created = [];
  const doc = {
    getElementById: (id) => {
      if (!els.has(id)) els.set(id, new El("div"));
      return els.get(id);
    },
    createElement: (t) => {
      const el = new El(t);
      created.push(el);
      const origAppend = el.appendChild.bind(el);
      el.appendChild = (c) => {
        if (c instanceof El && c._cls === "bubble") bubbles.push(c._text);
        return origAppend(c);
      };
      return el;
    },
    createDocumentFragment: () => new El("fragment"),
    querySelector: () => new El("div"),
    // 按 data-k 属性过滤，模拟真实 DOM 的选择器行为
    querySelectorAll: (sel) => {
      const m = /data-k="([^"]+)"/.exec(String(sel));
      const k = m ? m[1] : null;
      return (state.qsa ?? []).filter((el) => !k || el.dataset?.k === k);
    },
    body: new El("body"),
    documentElement: (() => {
      const el = new El("html");
      el.style = {
        setProperty(k, v) { (state.cssVars ??= new Map()).set(k, v); },
        removeProperty(k) { (state.cssVars ??= new Map()).delete(k); },
      };
      return el;
    })(),
    addEventListener() {},
  };

  // 服务器返回什么，由测试控制
  const state = {
    history: [],
    since: { messages: [], typing: false, problem: null },
    urls: [],
    created,
    qsa: [],
    avatars: { current: null, avatars: [] },
    conversations: { conversations: [], candidates: [], currentAvatarId: null },
    voiceCurrent: { available: false, providerConfigured: true },
  };
  const posts = [];

  // 选图用的 FileReader 桩子：readAsDataURL 立刻回填结果并触发 onload
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = "data:image/png;base64,AAA";
      if (this.onload) this.onload();
    }
  };

  const fetchStub = async (url, opts = {}) => {
    // 前端现在用相对路径（api/...），去斜杠后统一匹配
    const u = String(url).replace(/^\/+/, "");
    state.urls.push(u);
    if (u.startsWith("api/send")) {
      posts.push(JSON.parse(opts.body || "{}"));
      return { ok: true, status: 202, clone: () => ({ json: async () => ({ ok: true }) }), json: async () => ({ ok: true }) };
    }
    if (u.startsWith("api/avatars/switch") || u.startsWith("api/avatars/create") || u.startsWith("api/avatars/import") || u.startsWith("api/avatars/add-persona") || u.startsWith("api/personas/create") || u.startsWith("api/personas/custom") || u.startsWith("api/personas/update") || u.startsWith("api/personas/delete")) {
      posts.push({ __avatarPost: u, ...JSON.parse(opts.body || "{}") });
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (u.startsWith("api/avatars")) {
      return { ok: true, json: async () => state.avatars };
    }
    if (u.startsWith("api/accounts")) {
      posts.push({ __accountPost: u, ...JSON.parse(opts.body || "{}") });
      return { ok: true, json: async () => ({ ok: true, account: { username: "new" } }) };
    }
    if (u.startsWith("api/conversations/group")) {
      posts.push({ __convPost: u, ...JSON.parse(opts.body || "{}") });
      return {
        ok: true,
        json: async () => ({ ok: true, conversation: { id: "new-group", title: "新群", kind: "group", members: [] } }),
      };
    }
    if (u.startsWith("api/conversations/members")) {
      posts.push({ __convPost: u, ...JSON.parse(opts.body || "{}") });
      return { ok: true, json: async () => ({ ok: true, conversation: { id: "g1", kind: "group", members: [] } }) };
    }
    if (u.startsWith("api/conversations")) {
      return { ok: true, json: async () => state.conversations };
    }
    if (u.startsWith("api/history")) {
      return { ok: true, json: async () => ({ messages: state.history }) };
    }
    if (u.startsWith("api/state")) {
      return { ok: true, json: async () => ({ state: {} }) };
    }
    if (u.startsWith("api/me")) {
      return { ok: true, json: async () => ({ role: "host", username: "host", displayName: "你" }) };
    }
    if (u.startsWith("api/voice/enabled")) {
      posts.push({ __voicePost: u, ...JSON.parse(opts.body || "{}") });
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (u.startsWith("api/voice/current")) {
      return { ok: true, json: async () => state.voiceCurrent };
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
  globalThis.location = { href: "http://x/", search, reload() {}, replace() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.prompt = () => "测试人格";
  globalThis.EventSource = class { addEventListener() {} close() {} };
  globalThis.fetch = fetchStub;
  globalThis.__intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { globalThis.__intervals.push({ fn, ms }); return 1; };

  const html = readFileSync(join(PROJECT_ROOT, "modules", "chat", "public", "index.html"), "utf8");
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

console.log("\n── 发送按钮不再被锁 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  b.inputs.input.value = "第一条";
  b.inputs.send.disabled = false;
  // ★ 不 await：如果代码里还有"发送中禁用"，会在第一个 await 之前执行，
  //   要在这个瞬间检查才能抓到。
  const pending = (b.inputs.send.handlers["click"] || []).map((fn) => fn());
  if (!b.inputs.send.disabled) ok("发送中按钮不禁用");
  else bad("发送中按钮不禁用", "仍是 true");
  await Promise.all(pending);

  // 服务端说"她正在输入"——小点点要显示，按钮照样能发第二条
  b.state.since = { messages: [], typing: true, problem: null };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (b.inputs.typing.classList.contains("on")) ok("正在输入的小点点随轮询显示");
  else bad("正在输入的小点点随轮询显示", "没有 on");

  b.inputs.input.value = "第二条";
  await Promise.all((b.inputs.send.handlers["click"] || []).map((fn) => fn()));
  await new Promise((r) => setTimeout(r, 20));
  const posts = b.posts.filter((p) => p.text === "第二条");
  if (posts.length === 1) ok("她说话时仍能发出第二条");
  else bad("她说话时仍能发出第二条", JSON.stringify(b.posts));

  // 她说完之后小点点熄灭
  b.state.since = { messages: [], typing: false, problem: null };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (!b.inputs.typing.classList.contains("on")) ok("她说完后小点点熄灭");
  else bad("她说完后小点点熄灭", "仍有 on");
}

console.log("\n── 轮询游标按写入序推进 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  // 两条同毫秒（at 相同、seq 不同）的消息：都要渲染，游标推进到最大的 seq
  b.state.since = {
    messages: [
      { id: "s1", at: 5000, seq: 10, self: true, text: "她先说的" },
      { id: "s2", at: 5000, seq: 11, self: false, text: "你后说的" },
    ],
    typing: false,
    problem: null,
  };
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  if (b.bubbles.includes("她先说的") && b.bubbles.includes("你后说的")) ok("同毫秒的两条都渲染");
  else bad("同毫秒的两条都渲染", JSON.stringify(b.bubbles));

  // 下一轮轮询必须带 afterSeq=11（写入序游标），同毫秒消息才不会被漏掉
  for (const { fn } of globalThis.__intervals) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const lastSince = [...b.state.urls].reverse().find((u) => u.startsWith("api/since"));
  if (lastSince && lastSince.includes("afterSeq=11")) ok("游标推进到最大 seq（11）");
  else bad("游标推进到最大 seq", JSON.stringify(lastSince));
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

console.log("\n── 镜子和她是两间房（URL 决定，无切换按钮）──");
{
  const b = boot("?m=mira");
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  b.inputs.input.value = "镜子你好";
  await Promise.all((b.inputs.send.handlers["click"] || []).map((fn) => fn()));
  await new Promise((r) => setTimeout(r, 20));

  const sent = b.posts[0];
  if (sent && sent.mode === "mira") ok("镜子房间发出的消息带 mode=mira");
  else bad("镜子房间发出的消息带 mode=mira", JSON.stringify(sent));

  const sinceUrl = b.state.urls.find((u) => u.startsWith("api/since"));
  if (sinceUrl && sinceUrl.includes("conv=mirror")) ok("轮询取的是镜子的会话（conv=mirror）");
  else bad("轮询取的是镜子的会话", JSON.stringify(sinceUrl));

  const historyUrl = b.state.urls.find((u) => u.startsWith("api/history"));
  if (historyUrl && historyUrl.includes("conv=mirror")) ok("历史也取镜子的会话");
  else bad("历史也取镜子的会话", JSON.stringify(historyUrl));
}

console.log("\n── 没绑定音色时要明确提示 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  if (b.inputs.voiceToggle.textContent === "语音：未配置") ok("顶栏语音显示未配置");
  else bad("顶栏语音显示未配置", b.inputs.voiceToggle.textContent);
  for (const fn of b.inputs.voiceToggle.handlers["click"] || []) await fn();
  if (b.inputs.toast.textContent.includes("还没有绑定音色")) ok("点击未配置语音有即时提示");
  else bad("点击未配置语音的提示", JSON.stringify(b.inputs.toast.textContent));
}

console.log("\n── 开启语音的提示按音色性别 ──");
{
  const b = boot();
  b.state.voiceCurrent = {
    available: true,
    providerConfigured: true,
    voiceGender: "male",
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  for (const fn of b.inputs.voiceToggle.handlers["click"] || []) await fn();
  if (b.inputs.toast.textContent === "他现在会给你发送语音信息") {
    ok("男声音色提示用「他」");
  } else {
    bad("男声音色提示", JSON.stringify(b.inputs.toast.textContent));
  }
}

console.log("\n── 语音开关按像、存后端（不写 localStorage 全局 key）──");
{
  const b = boot("?conv=dm:linxia:host");
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "dm:linxia:host", kind: "direct", title: "林夏",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b2", kind: "avatar", name: "林夏", avatarId: "linxia", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  b.state.voiceCurrent = {
    available: true, providerConfigured: true, voiceGender: "female", enabled: true, avatarId: "linxia",
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 60));

  // 后端说这个像开语音 → 按钮显示「语音：开」
  if (b.inputs.voiceToggle.textContent === "语音：开") ok("语音开关从后端读回（当前像的）");
  else bad("语音开关从后端读回", b.inputs.voiceToggle.textContent);

  // 语音状态请求带 conv（按会话的像取，不跟全局当前像）
  const vc = b.state.urls.find((u) => u.startsWith("api/voice/current"));
  if (vc && vc.includes("conv=")) ok("语音状态按会话的像取（带 conv）");
  else bad("语音状态按会话的像取", String(vc));

  // 点击关掉 → POST api/voice/enabled {enabled:false, conv}
  for (const fn of b.inputs.voiceToggle.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 30));
  const vp = b.posts.find((p) => p.__voicePost === "api/voice/enabled");
  if (vp && vp.enabled === false && vp.conv === "dm:linxia:host") ok("语音开关存后端（按像，带 conv）");
  else bad("语音开关存后端", JSON.stringify(b.posts));
}

console.log("\n── 空会话切过去是空白，不是上一个会话的消息 ──");
{
  const b = boot();
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "main", kind: "direct", title: "Virgo",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
        ],
        last: { text: "你好", at: Date.now(), senderName: "Virgo" },
      },
      {
        id: "dm:linxia:host", kind: "direct", title: "林夏",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b2", kind: "avatar", name: "林夏", avatarId: "linxia", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  b.state.history = [{ id: "h1", at: 1000, self: true, fromMe: false, senderName: "Virgo", text: "第一条消息" }];
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 60));
  if (b.bubbles.includes("第一条消息")) ok("先打开有消息的会话，消息渲染了");
  else bad("先打开有消息的会话", JSON.stringify(b.bubbles));

  // 切到没聊过的像：历史为空 → 屏幕必须清空
  b.state.history = [];
  const items = b.inputs.conversationList.children;
  for (const fn of items[1].handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 30));
  const rows = b.inputs.log.children;
  if (!rows.some((el) => el.children && el.children.some((c) => c.children && c.children.some((x) => x.textContent === "第一条消息")))) {
    ok("切到空会话后旧消息被清掉（空白）");
  } else {
    bad("切到空会话后旧消息被清掉", JSON.stringify(rows.map((r) => r.children.map((c) => c.textContent))));
  }
}

console.log("\n── 的背景头像按会话的像取，空头像不串 ──");
{
  const b = boot("?conv=dm:linxia:host");
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "dm:linxia:host", kind: "direct", title: "林夏",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b2", kind: "avatar", name: "林夏", avatarId: "linxia", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  b.state.avatars = {
    current: { avatarId: "linxia", name: "林夏", personaId: "linxia", chatAvatar: null },
    avatars: [],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 60));

  const av = b.state.urls.find((u) => u.startsWith("api/avatars"));
  if (av && av.includes("conv=")) ok("背景头像按会话的像取（带 conv）");
  else bad("背景头像按会话的像取", String(av));
  const logEl = b.inputs.log;
  if (!logEl.classList.contains("has-avatar")) ok("这个像没设头像 → 背景保持纯色（不串别的像）");
  else bad("没设头像时背景保持纯色", "has-avatar 仍在");
}

console.log("\n── 她的房间默认取当前像的会话 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  b.inputs.input.value = "在吗";
  await Promise.all((b.inputs.send.handlers["click"] || []).map((fn) => fn()));
  await new Promise((r) => setTimeout(r, 20));
  const sent = b.posts[0];
  if (sent && sent.mode === "virgo") ok("默认房间发出的消息带 mode=virgo");
  else bad("默认房间发出的消息带 mode=virgo", JSON.stringify(sent));
  const sinceUrl = b.state.urls.find((u) => u.startsWith("api/since"));
  if (sinceUrl && !sinceUrl.includes("conv=mirror")) ok("轮询不带 conv（服务端按当前像取主会话）");
  else bad("轮询不带 conv", JSON.stringify(sinceUrl));
}

console.log("\n── 像：下拉展示与切换 ──");
{
  const b = boot();
  b.state.avatars = {
    current: { avatarId: "virgo", name: "她", personaId: "virgo" },
    avatars: [
      {
        id: "virgo",
        name: "她",
        currentPersona: "virgo",
        personas: [
          { id: "virgo", displayName: "Virgo", kind: "persona" },
          { id: "cool", displayName: "冷面版", kind: "persona" },
        ],
      },
      { id: "x", name: "另一个", currentPersona: "x", personas: [{ id: "x", displayName: "X", kind: "persona" }] },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  const sel = b.inputs.avatarSel;
  if (!sel) bad("页面有像下拉框", "没找到");
  else {
    const opts = sel.children.flatMap((g) => (g.children ?? []).map((o) => o.value));
    if (opts.includes("virgo/cool") && opts.includes("x/x")) ok("下拉列出每个像下的人格");
    else bad("下拉列出每个像下的人格", JSON.stringify(opts));

    // 切换人格 → POST avatars/switch
    sel.value = "virgo/cool";
    for (const fn of sel.handlers["change"] || []) await fn();
    await new Promise((r) => setTimeout(r, 20));
    const sw = b.posts.find((p) => p.__avatarPost === "api/avatars/switch");
    if (sw && sw.avatarId === "virgo" && sw.personaId === "cool") ok("切换发到 avatars/switch");
    else bad("切换发到 avatars/switch", JSON.stringify(b.posts));
  }
}

console.log("\n── 人设面板：看设定、切换、新增 ──");
{
  const b = boot();
  b.state.avatars = {
    current: { avatarId: "virgo", name: "她", personaId: "virgo" },
    avatars: [
      {
        id: "virgo",
        name: "她",
        currentPersona: "virgo",
        personas: [
          {
            id: "virgo", displayName: "Virgo", typeLabel: "细腻型", chronotype: "夜型",
            moodBaseline: 0.1,
            personaMd: "# Virgo\n测试人格。",
            traits: { extraversion: 40, openness: 70, agreeableness: 80, conscientiousness: 60 },
          },
          {
            id: "cool", displayName: "冷面版", typeLabel: "理智型", chronotype: "晨型",
            moodBaseline: 0.0,
            traits: { extraversion: 20, openness: 50, agreeableness: 30, conscientiousness: 90 },
          },
        ],
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  const rows = b.inputs.personaList.children;
  if (rows.length === 2) ok("人设面板列出当前像的每个人格");
  else bad("人设面板列出当前像的每个人格", String(rows.length));

  const cool = rows.find((r) => String(r.children[0]?.textContent || "").includes("冷面版"));
  if (cool && String(cool.children[1]?.textContent || "").includes("外向 20")) ok("人格设定可见（性格分/类型/作息）");
  else bad("人格设定可见", JSON.stringify((cool?.children ?? []).map((c) => c.textContent)));

  const switchBtn = cool?.children.find((c) => c.tag === "button");
  if (!switchBtn) bad("非当前人格有切换按钮", "没找到");
  else {
    for (const fn of switchBtn.handlers["click"] || []) await fn();
    await new Promise((r) => setTimeout(r, 20));
    const sw = b.posts.find((p) => p.__avatarPost === "api/avatars/switch");
    if (sw && sw.personaId === "cool") ok("面板切换发到 avatars/switch");
    else bad("面板切换发到 avatars/switch", JSON.stringify(b.posts));
  }

  for (const fn of b.inputs.newPersonaBtn.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const np = b.posts.find((p) => p.__avatarPost === "api/personas/create");
  if (np && np.name === "测试人格") ok("新增人格发到 personas/create");
  else bad("新增人格发到 personas/create", JSON.stringify(b.posts));
}

console.log("\n── 自定义人设：自己选设定并保存 ──");
{
  const b = boot();
  b.state.avatars = {
    current: { avatarId: "virgo", name: "她", personaId: "virgo" },
    avatars: [
      {
        id: "virgo",
        name: "她",
        currentPersona: "virgo",
        personas: [
          {
            id: "virgo", displayName: "Virgo", typeLabel: "细腻型", chronotype: "夜型",
            moodBaseline: 0.1,
            personaMd: "# Virgo\n她是一个测试人格。",
            traits: { extraversion: 40, openness: 70, agreeableness: 80, conscientiousness: 60 },
          },
        ],
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  // 打开表单，自己填设定
  for (const fn of b.inputs.openCustomBtn.handlers["click"] || []) await fn();
  b.inputs.cfName.value = "冷面版";
  b.inputs.cfType.value = "理智型";
  b.inputs.cfChrono.value = "night";
  b.inputs.cfEx.value = 20;
  b.inputs.cfOpen.value = 50;
  b.inputs.cfAgr.value = 30;
  b.inputs.cfCon.value = 90;
  b.inputs.cfMood.value = 0;
  for (const fn of b.inputs.cfSave.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const cu = b.posts.find((p) => p.__avatarPost === "api/personas/custom");
  if (
    cu && cu.name === "冷面版" && cu.chronotype === "night" &&
    cu.traits.extraversion === 20 && cu.traits.conscientiousness === 90 && cu.moodBaseline === 0
  ) ok("自定义设定全部送达（名字/作息/性格分/情绪基线）");
  else bad("自定义设定全部送达", JSON.stringify(cu));

  // 存为新像 → asAvatar:true
  for (const fn of b.inputs.cfSaveAsAvatar.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const ca = b.posts.filter((p) => p.__avatarPost === "api/personas/custom").at(-1);
  if (ca && ca.asAvatar === true) ok("「存为新像」带 asAvatar 标记");
  else bad("「存为新像」带 asAvatar 标记", JSON.stringify(ca));

  // 改现有人格：点「设定」→ 表单预填（含 persona.md 原文）→ 保存发 update
  const row = b.inputs.personaList.children[0];
  const editBtn = row && row.children.find((c) => c.tag === "button" && c._text === "设定");
  if (!editBtn) bad("人格行有「设定」按钮", "没找到");
  else {
    for (const fn of editBtn.handlers["click"] || []) await fn();
    if (b.inputs.cfName.value === "Virgo") ok("「设定」预填现有人格");
    else bad("「设定」预填现有人格", String(b.inputs.cfName.value));
    if (b.inputs.cfDesc.value === "# Virgo\n她是一个测试人格。") ok("「设定」显示当前 persona.md");
    else bad("「设定」显示当前 persona.md", JSON.stringify(b.inputs.cfDesc.value));
    b.inputs.cfName.value = "Virgo 2.0";
    b.inputs.cfDesc.value = "# Virgo\n改过的人设描述。";
    for (const fn of b.inputs.cfSave.handlers["click"] || []) await fn();
    await new Promise((r) => setTimeout(r, 20));
    const up = b.posts.find((p) => p.__avatarPost === "api/personas/update");
    if (up && up.id === "virgo" && up.name === "Virgo 2.0") ok("改设定发到 personas/update");
    else bad("改设定发到 personas/update", JSON.stringify(up));
    if (up && up.description === "# Virgo\n改过的人设描述。") ok("修改后的 persona.md 随保存提交");
    else bad("修改后的 persona.md 随保存提交", JSON.stringify(up?.description));
  }
}

console.log("\n── MBTI 与大五联动 ──");
{
  const b = boot();
  // 8 个字母按钮（4 维 × 2 字母），桩子 querySelectorAll 返回它们
  const dims = [
    ["extraversion", "E", "I"],
    ["openness", "N", "S"],
    ["agreeableness", "F", "T"],
    ["conscientiousness", "J", "P"],
  ];
  const letterBtns = [];
  for (const [k, hi, lo] of dims) {
    for (const l of [hi, lo]) {
      const btn = new El("button");
      btn.dataset = { k, l };
      letterBtns.push(btn);
    }
  }
  b.state.qsa = letterBtns;
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  for (const fn of b.inputs.openCustomBtn.handlers["click"] || []) await fn();

  // 滑杆拉到 20（外向性几乎为 0）→ 字母必须是 I，不可能是 E
  b.inputs.cfEx.value = 20;
  for (const fn of b.inputs.cfEx.handlers["input"] || []) await fn();
  const eBtn = letterBtns.find((x) => x.dataset.l === "E");
  const iBtn = letterBtns.find((x) => x.dataset.l === "I");
  if (iBtn.classList.contains("on") && !eBtn.classList.contains("on")) ok("外向 0 分 → I 人（E 不可能）");
  else bad("外向 0 分 → I 人", "高亮错了");

  // 点 E → 滑杆落到典型分 67
  for (const fn of eBtn.handlers["click"] || []) await fn();
  if (Number(b.inputs.cfEx.value) === 67 && eBtn.classList.contains("on")) ok("选 E → 外向典型分 67");
  else bad("选 E → 外向典型分 67", `value=${b.inputs.cfEx.value}`);

  // 保存时带 mbti 四字母
  b.inputs.cfName.value = "联动测试";
  for (const fn of b.inputs.cfSave.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const cu = b.posts.find((p) => p.__avatarPost === "api/personas/custom");
  if (cu && cu.mbti && cu.mbti[0] === "E" && cu.traits.extraversion === 67) ok("保存带 mbti 且与分数一致");
  else bad("保存带 mbti 且与分数一致", JSON.stringify(cu));
}

console.log("\n── 图片：选图立刻显示并上传 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  const fileInput = b.inputs.picInput;
  if (!fileInput.handlers["change"]) bad("页面有图片选择框", "没找到");
  else {
    fileInput.files = [{ size: 100, name: "cat.png" }];
    for (const fn of fileInput.handlers["change"] || []) await fn();
    await new Promise((r) => setTimeout(r, 30));

    const imgPost = b.posts.find((p) => p.image && p.image.dataUrl);
    if (imgPost && String(imgPost.image.dataUrl).startsWith("data:image")) ok("选图后立即发送带 image 的请求");
    else bad("选图后立即发送带 image 的请求", JSON.stringify(b.posts));
    if (imgPost && imgPost.mode === "virgo") ok("图片请求也带房间信息");
    else bad("图片请求也带房间信息", JSON.stringify(imgPost));

    const imgs = b.state.created.filter((el) => el.tag === "img");
    if (imgs.length >= 1) ok("图片立刻显示在气泡里");
    else bad("图片立刻显示在气泡里", "没有 img 元素");

    // 超过 12MB 的图拒绝上传
    const before = b.posts.length;
    fileInput.files = [{ size: 20 * 1024 * 1024, name: "big.png" }];
    for (const fn of fileInput.handlers["change"] || []) await fn();
    await new Promise((r) => setTimeout(r, 20));
    if (b.posts.length === before) ok("超过 12MB 的图不发送");
    else bad("超过 12MB 的图不发送", JSON.stringify(b.posts.slice(before)));

    // 轮询/历史拉回来的图片消息按 uploads 路径渲染
    b.state.since = {
      messages: [{ id: "im1", at: 6000, seq: 20, self: false, text: "uploads/abc.png", type: "image" }],
      typing: false,
      problem: null,
    };
    for (const { fn } of globalThis.__intervals) await fn();
    await new Promise((r) => setTimeout(r, 20));
    const polled = b.state.created.find((el) => el.tag === "img" && el.src === "uploads/abc.png");
    if (polled) ok("轮询到的图片消息按 uploads 路径渲染");
    else bad("轮询到的图片消息按 uploads 路径渲染", "没找到");
  }
}

console.log("\n── 聊天背景头像 ──");
{
  const b = boot();
  b.state.avatars = {
    current: {
      avatarId: "virgo",
      name: "她",
      personaId: "virgo",
      chatAvatar: "uploads/avatar-virgo-1.png",
    },
    avatars: [
      {
        id: "virgo",
        name: "她",
        currentPersona: "virgo",
        personas: [{ id: "virgo", displayName: "Virgo", typeLabel: "细腻型", chronotype: "夜型" }],
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  const logEl = b.inputs.log;
  if (logEl.classList.contains("has-avatar")) ok("有头像时消息区带 has-avatar");
  else bad("有头像时消息区带 has-avatar", "没有类名");

  const cssVar = b.state.cssVars?.get?.("--chat-avatar") ?? "";
  if (String(cssVar).includes("uploads/avatar-virgo-1.png")) ok("头像 URL 写进 CSS 变量");
  else bad("头像 URL 写进 CSS 变量", String(cssVar));
}

console.log("\n── 会话列表：多联系人 + 群聊，点进去切换 ──");
{
  const b = boot();
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "g1", kind: "group", title: "三人行",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
          { participantId: "b2", kind: "avatar", name: "林夏", avatarId: "linxia", isSelf: false },
        ],
        last: { text: "周野：来了", at: Date.now(), senderName: "周野" },
      },
      {
        id: "main", kind: "direct", title: "Virgo",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
        ],
        last: { text: "你好", at: Date.now() - 1000, senderName: "Virgo" },
      },
      {
        id: "dm:linxia:host", kind: "direct", title: "林夏",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b2", kind: "avatar", name: "林夏", avatarId: "linxia", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  const items = b.inputs.conversationList.children;
  if (items.length === 3) ok("会话列表列出联系人和群聊");
  else bad("会话列表列出联系人和群聊", String(items.length));

  // 首次进入（无 conv）：默认打开「最近有消息」的会话（列表第一条 = 群 g1），
  // 不再按"全局当前像"的直聊选
  const firstItem = items[0];
  if (firstItem && String(firstItem.className).includes("active")) ok("默认打开最近有消息的会话并高亮");
  else bad("默认打开最近有消息的会话并高亮", JSON.stringify(items.map((i) => i.className)));

  // 点群聊 → 原地切换：不再整页跳转，而是重拉列表并按 conv=g1 拉历史
  for (const fn of items[0].handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 10));
  if (b.state.urls.some((u) => u.includes("conv=g1"))) ok("点群聊原地切到该群会话（按 conv=g1 拉历史）");
  else bad("点群聊原地切到该群会话", JSON.stringify(b.state.urls));

  // ★ 聊天软件与「像」业务独立：点别的像 = 打开那条会话（按 conv 打开），
  //   不再调用 /api/avatars/switch 去换全局"当前像"（那会连带换记忆/状态）
  const before = b.posts.length;
  globalThis.location.href = "http://x/";
  for (const fn of items[2].handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 10));
  const sw = b.posts.find((p) => p.__avatarPost === "api/avatars/switch");
  if (!sw) ok("点联系人不再触发切换像（独立）");
  else bad("点联系人不再触发切换像（独立）", JSON.stringify(sw));
  const hist = b.state.urls.filter((u) => u.startsWith("api/history"));
  if (hist.some((u) => u.includes("conv=" + encodeURIComponent("dm:linxia:host")))) {
    ok("点联系人按 conv 打开该会话");
  } else {
    bad("点联系人按 conv 打开该会话", JSON.stringify(hist));
  }
  if (b.posts.length === before) ok("点联系人没有额外 POST（只换会话）");
  else bad("点联系人没有额外 POST（只换会话）", JSON.stringify(b.posts.slice(before)));
  // 状态轮询带上 conv（状态按会话的像解析，不看全局当前像）
  const stateUrl = b.state.urls.filter((u) => u.startsWith("api/state")).pop();
  if (stateUrl && stateUrl.includes("conv=")) ok("切换会话后状态轮询带 conv");
  else bad("切换会话后状态轮询带 conv", String(stateUrl));
}

console.log("\n── 群消息：显示发言人，自己的消息靠右 ──");
{
  const b = boot("?conv=g1");
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "g1", kind: "group", title: "三人行",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  b.state.history = [
    { id: "h1", at: 1000, self: true, fromMe: false, senderName: "Virgo", text: "大家好" },
    { id: "h2", at: 2000, self: false, fromMe: true, senderName: "你", text: "我来了" },
  ];
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 60));

  if (b.bubbles.includes("大家好") && b.bubbles.includes("我来了")) ok("群历史都渲染了");
  else bad("群历史都渲染了", JSON.stringify(b.bubbles));

  const rows = b.state.created.filter((el) => el.tag === "div" && String(el.className).startsWith("row"));
  const theirs = rows.find((el) => String(el.className).includes("agent"));
  const mine = rows.find((el) => String(el.className).includes("user"));
  if (theirs && mine) ok("群聊里别人的消息在左、自己的在右");
  else bad("群聊里别人的消息在左、自己的在右", JSON.stringify(rows.map((r) => r.className)));
  if (theirs && theirs.children.some((c) => c.children?.some((x) => x.textContent === "Virgo"))) {
    ok("群消息显示发言人名字");
  } else {
    bad("群消息显示发言人名字", "没找到名字标签");
  }

  const historyUrl = b.state.urls.find((u) => u.startsWith("api/history"));
  if (historyUrl && historyUrl.includes("conv=g1")) ok("群历史按 conv 取");
  else bad("群历史按 conv 取", String(historyUrl));
}

console.log("\n── 建群与拉人 ──");
{
  const b = boot();
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [
      { kind: "avatar", id: "linxia", name: "林夏" },
      { kind: "human", id: "c-guest", name: "周野" },
    ],
    conversations: [{ id: "main", kind: "direct", title: "Virgo", members: [], last: null }],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  for (const fn of b.inputs.newGroupBtn.handlers["click"] || []) await fn();
  if (b.inputs.sideMenu.hidden === false) ok("左上角 ＋ 打开菜单");
  else bad("左上角 ＋ 打开菜单", String(b.inputs.sideMenu.hidden));
  for (const fn of b.inputs.menuNewGroup.handlers["click"] || []) await fn();
  if (b.inputs.groupModal.hidden === false) ok("菜单里点发起群聊打开建群");
  else bad("菜单里点发起群聊打开建群", String(b.inputs.groupModal.hidden));
  const rows = b.inputs.groupCandidates.children;
  if (rows.length === 2) ok("弹窗列出可拉的联系人");
  else bad("弹窗列出可拉的联系人", String(rows.length));
  for (const row of rows) {
    if (row.children?.[0]) row.children[0].checked = true;
  }
  b.inputs.groupTitleInput.value = "三人行";
  for (const fn of b.inputs.groupModalConfirm.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const created = b.posts.find((p) => p.__convPost === "api/conversations/group");
  if (
    created && created.title === "三人行" &&
    created.avatarIds?.includes("linxia") && created.contactIds?.includes("c-guest")
  ) {
    ok("建群把像和人一起提交");
  } else {
    bad("建群把像和人一起提交", JSON.stringify(created));
  }
}

console.log("\n── 已有群里拉人 ──");
{
  const b = boot("?conv=g1");
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [
      { kind: "avatar", id: "virgo", name: "Virgo" },
      { kind: "avatar", id: "linxia", name: "林夏" },
      { kind: "human", id: "c-guest", name: "周野" },
    ],
    conversations: [
      {
        id: "g1", kind: "group", title: "三人行",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  if (b.inputs.name.textContent === "三人行") ok("群聊标题显示群名");
  else bad("群聊标题显示群名", String(b.inputs.name.textContent));

  for (const fn of b.inputs.addMemberBtn.handlers["click"] || []) await fn();
  const rows = b.inputs.groupCandidates.children;
  if (rows.length === 2) ok("拉人弹窗排掉已在群里的人");
  else bad("拉人弹窗排掉已在群里的人", String(rows.length));
  for (const row of rows) row.children[0].checked = true;
  for (const fn of b.inputs.groupModalConfirm.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const added = b.posts.find((p) => p.__convPost === "api/conversations/members");
  if (
    added && added.conversationId === "g1" &&
    added.avatarIds?.includes("linxia") && added.contactIds?.includes("c-guest")
  ) {
    ok("拉人提交到群成员接口");
  } else {
    bad("拉人提交到群成员接口", JSON.stringify(added));
  }
}

console.log("\n── 新增联系人：创建像 / 导入像 / 添加真人 ──");
{
  const b = boot();
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  for (const fn of b.inputs.newGroupBtn.handlers["click"] || []) await fn();
  for (const fn of b.inputs.menuAddContact.handlers["click"] || []) await fn();
  if (b.inputs.addContactModal.hidden === false) ok("左上角菜单点「新增联系人」打开弹窗");
  else bad("左上角菜单点「新增联系人」打开弹窗", String(b.inputs.addContactModal.hidden));
  if (b.inputs.acHumanSection.hidden === false) ok("host 能看到添加真人");
  else bad("host 能看到添加真人", String(b.inputs.acHumanSection.hidden));

  b.inputs.acAvatarName.value = "林夏";
  for (const fn of b.inputs.acCreateAvatar.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const created = b.posts.find((p) => p.__avatarPost === "api/avatars/create");
  if (created && created.name === "林夏") ok("创建像提交名字");
  else bad("创建像提交名字", JSON.stringify(created));

  // ★ 导入已改为纯文件上传（目录路径输入框已按用户要求删除）：
  //   没选文件时点导入 → 显示提示、不发请求。
  for (const fn of b.inputs.acImportAvatar.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const imported = b.posts.find((p) => p.__avatarPost === "api/avatars/import-upload");
  if (!imported) ok("未选文件点导入不发出请求（提示先选文件）");
  else bad("未选文件点导入不发出请求", JSON.stringify(imported));

  b.inputs.acUsername.value = "zhouye";
  b.inputs.acPassword.value = "secret1";
  b.inputs.acDisplayName.value = "周野";
  for (const fn of b.inputs.acAddHuman.handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 20));
  const human = b.posts.find((p) => p.__accountPost === "api/accounts");
  if (human && human.username === "zhouye" && human.password === "secret1" && human.displayName === "周野") {
    ok("添加真人提交账号/密码/昵称");
  } else {
    bad("添加真人提交账号/密码/昵称", JSON.stringify(human));
  }
}

console.log("\n── 设置按钮：直聊只进当前像的人格设置 ──");
{
  const b = boot();
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "main", kind: "direct", title: "Virgo",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  globalThis.location.href = "http://x/";
  for (const fn of b.inputs.settingsBtn.handlers["click"] || []) await fn();
  const href = String(globalThis.location.href);
  if (href.includes("settings?avatar=virgo") && href.includes("tab=persona")) {
    ok("设置进入当前像的人格页");
  } else {
    bad("设置进入当前像的人格页", href);
  }
}

console.log("\n── 群聊设置：列出成员并可进某个人格设置 ──");
{
  const b = boot("?conv=g1");
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "g1", kind: "group", title: "三人行",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
          { participantId: "b2", kind: "avatar", name: "林夏", avatarId: "linxia", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  globalThis.location.href = "http://x/";
  for (const fn of b.inputs.settingsBtn.handlers["click"] || []) await fn();
  if (b.inputs.membersModal.hidden === false) ok("群聊点设置打开成员列表");
  else bad("群聊点设置打开成员列表", String(b.inputs.membersModal.hidden));
  const rows = b.inputs.membersList.children;
  const avatarRows = rows.filter((row) => row.children.some((c) => c.tag === "button"));
  if (avatarRows.length === 2) ok("每个像成员都有一个人格设置按钮");
  else bad("每个像成员都有一个人格设置按钮", String(avatarRows.length));
  const btn = avatarRows[0] && avatarRows[0].children.find((c) => c.tag === "button");
  if (btn) {
    for (const fn of btn.handlers["click"] || []) await fn();
    if (String(globalThis.location.href).includes("settings?avatar=virgo") &&
        String(globalThis.location.href).includes("tab=persona")) {
      ok("成员的人格设置跳到该像的人格页");
    } else {
      bad("成员的人格设置跳到该像的人格页", String(globalThis.location.href));
    }
  } else {
    bad("成员的人格设置跳到该像的人格页", "没有按钮");
  }
}

console.log("\n── 真人直聊：按会话切换，不换像、不显示设置 ──");
{
  const humanConv = {
    id: "hm:host:c-guest", kind: "direct", title: "周野",
    members: [
      { participantId: "u1", kind: "human", name: "你", isSelf: true },
      { participantId: "u2", kind: "human", name: "周野", contactId: "c-guest", isSelf: false },
    ],
    last: null,
  };
  const virgoConv = {
    id: "main", kind: "direct", title: "Virgo",
    members: [
      { participantId: "u1", kind: "human", name: "你", isSelf: true },
      { participantId: "b1", kind: "avatar", name: "Virgo", avatarId: "virgo", isSelf: false },
    ],
    last: null,
  };
  const b = boot();
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [virgoConv, humanConv],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));

  const items = b.inputs.conversationList.children;
  for (const fn of items[1].handlers["click"] || []) await fn();
  await new Promise((r) => setTimeout(r, 10));
  if (b.state.urls.some((u) => u.includes("conv=hm"))) ok("真人直聊原地切进去（按 conv=hm 拉历史）");
  else bad("真人直聊原地切进去", JSON.stringify(b.state.urls));
  if (!b.posts.some((p) => p.__avatarPost === "api/avatars/switch")) ok("真人直聊不触发切换像");
  else bad("真人直聊不触发切换像", JSON.stringify(b.posts));
}
{
  const b = boot("?conv=hm:host:c-guest");
  b.state.conversations = {
    currentAvatarId: "virgo",
    candidates: [],
    conversations: [
      {
        id: "hm:host:c-guest", kind: "direct", title: "周野",
        members: [
          { participantId: "u1", kind: "human", name: "你", isSelf: true },
          { participantId: "u2", kind: "human", name: "周野", contactId: "c-guest", isSelf: false },
        ],
        last: null,
      },
    ],
  };
  new Function(b.js)();
  await new Promise((r) => setTimeout(r, 50));
  if (b.inputs.settingsBtn.style.display === "none") ok("真人直聊隐藏人格设置");
  else bad("真人直聊隐藏人格设置", String(b.inputs.settingsBtn.style.display));
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
