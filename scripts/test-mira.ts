/**
 * Mira 的确定性单元测试。
 *
 * ★ 为什么单独写一套：
 *   冒烟测试覆盖的是"对话链路"（要 mock LLM，跑得慢），
 *   而 Mira 这批全是纯函数 —— 风格提取、切面分类、照见判断、判别器、余念队列。
 *   纯函数出回归的成本最低、发现最快，没有测试就是纯浪费。
 *
 * 全部不需要 API key。
 *
 * 用法：node --experimental-strip-types scripts/test-mira.ts
 */

import { enforceMessageCount } from "../modules/agent/session.ts";
import {
  auc,
  crossValidate,
  messageFeatures,
  trainLogistic,
  fitStandardizer,
  applyStandardizer,
  predict,
} from "../modules/agent/discriminator.ts";
import { classifyFacet, facetConfidence, groupByFacet } from "../modules/agent/facets.ts";
import {
  addThought,
  consumeThought,
  dueThoughts,
  sampleThoughtDelay,
  tickMind,
} from "../modules/agent/mind.ts";
import { describeFeatures, sampleTargetChars, sampleNoPunct } from "../modules/agent/mira.ts";
import { mirrorLine, shouldMirror } from "../modules/agent/mirror.ts";
import { sampleCount, defaultBehavior } from "../modules/agent/behavior.ts";
import { extractStyle, bigrams } from "../modules/agent/style.ts";
import { parseCorpusLines, splitTurns } from "../modules/agent/corpus.ts";
import {
  behaviorFromCorpus,
  chronotypeFromTimes,
  coerceTraits,
  extractLexicon,
  fitMessageCount,
  lengthSpecFromLengths,
  personaConfigFromTraits,
} from "../modules/agent/mira-persona.ts";

let pass = 0;
let fail = 0;

function ok(name: string): void {
  pass++;
  console.log(`  ✓ ${name}`);
}

function bad(name: string, detail: string): void {
  fail++;
  console.log(`  ✗ ${name} — ${detail}`);
}

function eq<T>(name: string, actual: T, expected: T): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) ok(name);
  else bad(name, `期望 ${e}，实际 ${a}`);
}

function near(name: string, actual: number, expected: number, tol: number): void {
  if (Math.abs(actual - expected) <= tol) ok(name);
  else bad(name, `期望 ${expected}±${tol}，实际 ${actual.toFixed(3)}`);
}

const user = (content: string) => ({ role: "user" as const, content });

// ---------------------------------------------------------------- 风格提取

console.log("\n── 风格提取 ──");
{
  const msgs = [
    user("嗯"),                    // 无标点
    user("今天面试没过。"),          // 有句号
    user("你说我该怎么办？"),        // 有问号
    user("好"),
  ];
  const f = extractStyle(msgs, "user");
  eq("消息条数", f.messages, 4);
  near("无标点率", f.punctuation.none, 0.5, 0.01);
  near("句号率", f.punctuation.period, 0.25, 0.01);
  near("问号率", f.punctuation.question, 0.25, 0.01);
  // 长度 1/1/7/9 排序后取 floor(4*0.5)=2 → 7
  eq("中位长度", f.chars.p50, 7);
}

{
  const f = extractStyle([], "user");
  eq("空输入不崩", f.messages, 0);
  eq("空输入长度中位为 0", f.chars.p50, 0);
}

{
  eq("二元组切分", bigrams("你好"), ["你好"]);
  eq("英文按词保留", bigrams("hello world"), ["hello", "world"]);
}

// ---------------------------------------------------------------- 切面

console.log("\n── 切面分类 ──");
eq("情绪词 → emotional", classifyFacet("我最近很难受，撑不住"), "emotional");
eq("技术词 → technical", classifyFacet("这个 api 的端口配错了"), "technical");
eq("都没有 → casual", classifyFacet("今天吃了碗面"), "casual");
eq("英文情绪 → emotional", classifyFacet("I feel so lonely tonight"), "emotional");
eq(
  "长句 + 第一人称 → emotional",
  classifyFacet("I kept thinking about it last night and could not sleep at all, my mind just would not stop"),
  "emotional",
);
eq("样本量不足", facetConfidence(10), "insufficient");
eq("样本量可用", facetConfidence(80), "ok");
eq("分组总数守恒", groupByFacet(["难受", "api", "吃饭"]).reduce((s, g) => s + g.messages.length, 0), 3);

// ---------------------------------------------------------------- 照见

console.log("\n── 照见 ──");
{
  const baseline = Array.from({ length: 30 }, () => "这是一条比较长的消息，用来当基线，大概三十个字左右吧。");
  const recentShort = ["嗯", "好", "行", "在"];
  const line = mirrorLine(recentShort, baseline);
  if (line && line.includes("变短")) ok("明显变短时给出照见");
  else bad("明显变短时给出照见", `实际 ${String(line)}`);

  const same = mirrorLine(baseline.slice(0, 6), baseline);
  eq("没有变化时不出声", same, null);

  eq("样本不足时不出声", mirrorLine(["嗯", "好"], baseline), null);
  eq("痛苦时不照镜子", shouldMirror("我撑不住了"), false);
  eq("平常时照镜子", shouldMirror("今天天气不错"), true);
}

// ---------------------------------------------------------------- 判别器

console.log("\n── L1 判别器 ──");
{
  eq("完美分离 AUC = 1", auc([0.1, 0.9], [0, 1]), 1);
  eq("完全反向 AUC = 0", auc([0.9, 0.1], [0, 1]), 0);

  // 构造可分数据：正样本都回问句，负样本都是长陈述
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 40; i++) {
    X.push(messageFeatures("你说呢？"));
    y.push(1);
  }
  for (let i = 0; i < 40; i++) {
    X.push(messageFeatures("这是一个很长的陈述句，用来当做负样本，里面有逗号也有人称代词，长度明显不同。"));
    y.push(0);
  }
  const std = fitStandardizer(X);
  const model = trainLogistic(X.map((r) => applyStandardizer(r, std)), y);
  const pPos = predict(model, applyStandardizer(messageFeatures("这样对吗？"), std));
  const pNeg = predict(model, applyStandardizer(messageFeatures("这是一条很长的陈述，里面有逗号也有人称代词，长度明显不同。"), std));
  if (pPos > pNeg) ok("可分数据上正样本得分更高");
  else bad("可分数据上正样本得分更高", `正 ${pPos.toFixed(2)} 负 ${pNeg.toFixed(2)}`);

  if (crossValidate(X, y, 5).length > 0) ok("交叉验证能跑");
  else bad("交叉验证能跑", "没有折");
}

// ---------------------------------------------------------------- 余念队列

console.log("\n── 余念队列 ──");
{
  const now = new Date("2026-11-24T15:00:00Z");
  let mind = { lastTick: now.toISOString(), thoughts: [] as ReturnType<typeof addThought>["thoughts"] };

  mind = addThought(mind, { text: "测试余念", source: "原话", delayMs: -1000 }, now);
  eq("加入后有一条", mind.thoughts.length, 1);
  eq("到期后能被取出", dueThoughts(mind, now).length, 1);

  const id = mind.thoughts[0]?.id ?? "";
  mind = consumeThought(mind, id);
  eq("取出后队列清空", mind.thoughts.length, 0);

  // 超过 7 天要被丢掉（人会忘）
  const old = new Date(now.getTime() - 8 * 24 * 3600 * 1000);
  let ancient = addThought({ lastTick: old.toISOString(), thoughts: [] }, { text: "很久以前", source: "x", delayMs: 0 }, old);
  ancient = tickMind(ancient, now);
  eq("过期余念被丢弃", ancient.thoughts.length, 0);

  const d = sampleThoughtDelay(() => 0.5);
  if (d >= 20 * 60 * 1000 && d <= 6 * 3600 * 1000) ok("排期落在 20 分钟–6 小时");
  else bad("排期落在 20 分钟–6 小时", String(d));
}

// ---------------------------------------------------------------- 消息整形

console.log("\n── 消息整形 ──");
eq("一句拆成两条", enforceMessageCount(["在。怎么了。"], 2), ["在。", "怎么了。"]);
eq("三行并成一条", enforceMessageCount(["a。", "b。", "c。"], 1), ["a。b。c。"]);
eq("短句无法拆分时保持原样", enforceMessageCount(["嗯"], 2), ["嗯"]);
eq("英文间补空格", enforceMessageCount(["hello", "world"], 1), ["hello world"]);

// ---------------------------------------------------------------- 条数分布

console.log("\n── 条数分布 ──");
{
  let seed = 1;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const hist: Record<number, number> = {};
  for (let i = 0; i < 20000; i++) {
    const k = sampleCount({ alpha: 1.8, cutoff: 12, max: 30 }, rng);
    hist[k] = (hist[k] ?? 0) + 1;
  }
  const keys = Object.keys(hist).map(Number);
  eq("条数下界是 1", Math.min(...keys), 1);
  if (Math.max(...keys) <= 30) ok("不超过 max");
  else bad("不超过 max", String(Math.max(...keys)));
  const mean = Object.entries(hist).reduce((s, [k, v]) => s + Number(k) * v, 0) / 20000;
  if (mean > 1.5 && mean < 3) ok("均值在合理区间");
  else bad("均值在合理区间", mean.toFixed(2));
}

// ---------------------------------------------------------------- 默认行为模型

console.log("\n── 默认行为模型 ──");
{
  const b = defaultBehavior();
  if (b.turn.sentenceChars.median > 0) ok("默认模型有句长");
  else bad("默认模型有句长", "median 为 0");
  if (Object.keys(b.acts).length >= 8) ok("默认模型有足够动作");
  else bad("默认模型有足够动作", String(Object.keys(b.acts).length));

  const f = extractStyle([user("测试")], "user");
  const condensed = describeFeatures(f);
  if (condensed.includes("长度")) ok("describeFeatures 能生成约束");
  else bad("describeFeatures 能生成约束", condensed.slice(0, 40));

  const t = sampleTargetChars(f, [10, 20, 30]);
  if ([10, 20, 30].includes(t)) ok("目标长度从真实样本里抽");
  else bad("目标长度从真实样本里抽", String(t));

  eq("无标点采样不越界", typeof sampleNoPunct(f, () => 0.5), "boolean");
}

// ---------------------------------------------------------------- 语料解析

console.log("\n── 语料解析 ──");
{
  const raw = [
    JSON.stringify({ type: "user/message", time: 1000, data: { content: [{ type: "text", text: "你好" }] } }),
    JSON.stringify({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "在的" }] } } }),
    JSON.stringify({ type: "user/message", time: 2000, data: { content: [{ type: "text", text: "Current runtime context. snapshot" }] } }),
    JSON.stringify({ type: "session" }),
    "not json",
    JSON.stringify({ role: "user", content: "简化格式", at: "2026-01-01T00:00:00Z" }),
    JSON.stringify({ type: "user/message", data: { content: [{ type: "text", text: "   " }] } }),
  ].join("\n");
  const msgs = parseCorpusLines(raw);
  eq("解析出 3 条有效消息", msgs.length, 3);
  eq("DSH user 消息角色", msgs[0]?.role, "user");
  eq("DSH assistant 消息角色", msgs[1]?.role, "agent");
  eq("运行时上下文被过滤", msgs[2]?.content, "简化格式");
  eq("DSH 时间戳是毫秒", msgs[0]?.atMs, 1000);
  if ((msgs[2]?.atMs ?? 0) > 0) ok("简化格式 ISO 时间被解析");
  else bad("简化格式 ISO 时间被解析", String(msgs[2]?.atMs));
}

console.log("\n── 轮次切分 ──");
{
  const m = (role: "user" | "agent", content: string, atMs = 0) => ({ role, content, atMs });
  const turns = splitTurns(
    [
      m("user", "a", 0),
      m("user", "b", 0),          // 连发 → 同一轮
      m("agent", "x", 0),
      m("user", "c", 1000),       // 对方开口后 → 新一轮
      m("user", "d", 1000 + 20 * 60 * 1000), // 隔太久 → 新一轮
    ],
    "user",
  );
  eq("切成 3 轮", turns.length, 3);
  eq("第一轮两条", turns[0]?.length, 2);
  eq("第三轮因时间间隔切开", turns[2]?.length, 1);
}

// ---------------------------------------------------------------- 条数分布拟合

console.log("\n── 条数分布拟合 ──");
{
  const small = fitMessageCount([1, 2, 1]);
  eq("样本不足退回默认 alpha", small.alpha, 1.8);
  eq("样本不足退回默认 cutoff", small.cutoff, 12);

  // 绝大多数轮只有 1 条，偶尔连发 → alpha 应该偏大（尾巴轻）
  const mostlyOne = fitMessageCount([...Array(30).fill(1), 2, 3, 5]);
  if (mostlyOne.alpha >= 2.5) ok("短轮为主时 alpha 大");
  else bad("短轮为主时 alpha 大", `alpha=${mostlyOne.alpha}`);
  eq("max 取观测最大值", mostlyOne.max, 5);

  // 常有连发 → alpha 应该小（尾巴重）
  const bursty = fitMessageCount([...Array(30).fill(3), 4, 5, 6, 7]);
  if (bursty.alpha < 2.0) ok("连发为主时 alpha 小");
  else bad("连发为主时 alpha 小", `alpha=${bursty.alpha}`);

  // 单条消息也必须是合法模型（K=1 时所有模型都退化成常数，但参数要合法）
  const single = fitMessageCount([...Array(20).fill(1)]);
  if (single.alpha >= 1.2 && single.cutoff >= 2 && single.max >= 1) ok("单条退化情形参数合法");
  else bad("单条退化情形参数合法", JSON.stringify(single));
}

// ---------------------------------------------------------------- 长度映射

console.log("\n── 长度映射 ──");
{
  const spec = lengthSpecFromLengths([...Array(50).fill(10), 100, 200]);
  near("中位长度取实测", spec.median, 10, 1);
  if (spec.sigma < 1.2) ok("sigma 在合法范围");
  else bad("sigma 在合法范围", String(spec.sigma));
  if (spec.tailP >= 0.04 && spec.tailP <= 0.4) ok("tailP 在合法范围");
  else bad("tailP 在合法范围", String(spec.tailP));
  if (spec.tailScale >= 1.5) ok("长尾倍数是正的");
  else bad("长尾倍数是正的", String(spec.tailScale));

  const empty = lengthSpecFromLengths([]);
  eq("空输入退回默认 median", empty.median, defaultBehavior().turn.sentenceChars.median);
}

// ---------------------------------------------------------------- 词表

console.log("\n── 词表 ──");
{
  const lexicon = extractLexicon([
    "那就这样吧",
    "那就这样吧",
    "那就这样吧",
    "我在想这件事",
  ]);
  if (lexicon.includes("那就")) ok("高频口头禅进词表");
  else bad("高频口头禅进词表", lexicon.join(","));
  if (!lexicon.includes("这样") || !lexicon.includes("件事")) ok("功能性二元组被过滤");
  else bad("功能性二元组被过滤", lexicon.join(","));
}

// ---------------------------------------------------------------- 作息与五维

console.log("\n── 作息与五维 ──");
{
  // ★ 用本地时间构造，避免测试结果依赖机器时区
  const day = chronotypeFromTimes([new Date(2026, 0, 1, 14, 0, 0).getTime()]);
  const night = chronotypeFromTimes([
    new Date(2026, 0, 1, 23, 0, 0).getTime(),
    new Date(2026, 0, 2, 1, 0, 0).getTime(),
    new Date(2026, 0, 2, 2, 0, 0).getTime(),
  ]);
  eq("白天消息 → 晨型", day, "morning");
  eq("深夜消息为主 → 夜型", night, "night");
  eq("无时间戳退回夜型", chronotypeFromTimes([]), "night");

  const t = coerceTraits({ extraversion: 120, openness: 70, agreeableness: 30, conscientiousness: 55, neuroticism: -5 });
  eq("越界分数被夹住", t?.extraversion, 95);
  eq("低分被夹到 5", t?.neuroticism, 5);
  eq("缺维整体判废", coerceTraits({ extraversion: 1, openness: 2 }), null);
  eq("非对象判废", coerceTraits("hi"), null);

  const cfg = personaConfigFromTraits("mira", {
    extraversion: 35, openness: 75, agreeableness: 40, conscientiousness: 60, neuroticism: 50,
  }, { chronotype: "night" });
  eq("类型标签", cfg.typeLabel, "INTJ");
  near("情绪基线公式", cfg.moodBaseline ?? 0, 0, 0.01);
  if (cfg.bands && Object.keys(cfg.bands).length === 4) ok("四维都有分档");
  else bad("四维都有分档", JSON.stringify(cfg.bands));
}

// ---------------------------------------------------------------- behavior 映射

console.log("\n── behavior 映射 ──");
{
  const f = extractStyle(
    [user("行"), user("嗯嗯"), user("那怎么办？"), user("好，就这样。"), user("😀 哈哈")],
    "user",
  );
  const b = behaviorFromCorpus(f, [1, 1, 2, 2, 1], [1, 2, 5, 6, 4], ["行", "嗯嗯"]);
  eq("schema 版本", b.schema, 1);
  near("无标点率直接映射", b.turn.barePunctuationRate ?? 0, f.punctuation.none, 0.01);
  near("提问率直接映射", b.acts["askQuestion"] ?? 0, f.endQuestion, 0.01);
  near("emoji 率直接映射", b.acts["useEmoji"] ?? 0, f.emoji, 0.01);
  eq("词表透传", b.lexicon, ["行", "嗯嗯"]);
  if (b.turn.messageCount.max >= 1 && b.turn.messageCount.max <= 30) ok("条数模型合法");
  else bad("条数模型合法", JSON.stringify(b.turn.messageCount));
  if (b.turn.sentenceChars.median >= 1) ok("句长模型合法");
  else bad("句长模型合法", JSON.stringify(b.turn.sentenceChars));
}

// ---------------------------------------------------------------- 人格注册表

console.log("\n── 人格注册表 ──");
{
  const fs = await import("node:fs");
  const { personaDir } = await import("../modules/shared/paths.ts");
  const registry = await import("../modules/shared/registry.ts");
  const promptMod = await import("../modules/agent/prompt.ts");
  const behaviorMod = await import("../modules/agent/behavior.ts");

  const ID_A = "reg-test-a";
  const ID_B = "reg-test-b";
  const mk = (id: string, displayName: string, withBehavior = false) => {
    const dir = personaDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      `${dir}/config.json`,
      JSON.stringify({ id, displayName, traits: { extraversion: 50, openness: 50, agreeableness: 50, conscientiousness: 50 }, chronotype: "night", chronotypeDrift: 0, createdAt: "2026-01-01T00:00:00Z" }),
    );
    fs.writeFileSync(`${dir}/persona.md`, `# ${displayName}\n测试人格。`);
    if (withBehavior) fs.writeFileSync(`${dir}/behavior.json`, JSON.stringify({ schema: 1, id, turn: { messageCount: { alpha: 1.8, cutoff: 12, max: 30 }, sentenceChars: { median: 20, sigma: 0.5, min: 3, tailP: 0.1, tailScale: 2 } }, acts: {}, modifiers: {}, bounds: {}, lengthModifiers: {} }));
  };

  const clean = () => {
    for (const id of [ID_A, ID_B]) fs.rmSync(personaDir(id), { recursive: true, force: true });
    registry.resetRegistry();
  };
  clean();
  const envBefore = process.env["PYGMALION_PERSONA"];
  delete process.env["PYGMALION_PERSONA"];

  mk(ID_A, "甲", true);
  mk(ID_B, "乙");

  registry.syncAllFromDisk();
  const rows = registry.listPersonas();
  if (rows.length === 2) ok("磁盘人格全部进库");
  else bad("磁盘人格全部进库", `rows=${rows.length}`);

  registry.setActive(ID_A);
  eq("resolve 取 active 人格", registry.resolveDefaultPersonaId(), ID_A);

  const loaded = promptMod.loadPersona(ID_A);
  eq("loadPersona 从注册表读", loaded.config.id, ID_A);
  if (loaded.personaText.includes("测试人格")) ok("persona.md 内容在库里");
  else bad("persona.md 内容在库里", loaded.personaText.slice(0, 20));

  const beh = behaviorMod.loadBehaviorForPersona(ID_A);
  eq("behavior 从注册表读", beh.id, ID_A);
  if (beh.turn.sentenceChars.median === 20) ok("behavior 参数在库里");
  else bad("behavior 参数在库里", String(beh.turn.sentenceChars.median));

  registry.setActive(ID_B);
  eq("切换 active 后 resolve 跟随", registry.resolveDefaultPersonaId(), ID_B);

  // 删除目录 → 注册表行被修剪
  fs.rmSync(personaDir(ID_B), { recursive: true, force: true });
  registry.syncAllFromDisk();
  eq("删除的人格从库中修剪", registry.getPersonaRecord(ID_B), null);
  eq("剩下的仍是 active", registry.resolveDefaultPersonaId(), ID_A);

  // env 显式覆盖优先
  process.env["PYGMALION_PERSONA"] = ID_A;
  eq("env 覆盖优先", registry.resolveDefaultPersonaId(), ID_A);

  if (envBefore === undefined) delete process.env["PYGMALION_PERSONA"];
  else process.env["PYGMALION_PERSONA"] = envBefore;
  clean();
}

// ---------------------------------------------------------------- 结果

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
