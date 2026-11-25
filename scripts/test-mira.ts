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

import { enforceMessageCount } from "../src/session.ts";
import {
  auc,
  crossValidate,
  messageFeatures,
  trainLogistic,
  fitStandardizer,
  applyStandardizer,
  predict,
} from "../src/discriminator.ts";
import { classifyFacet, facetConfidence, groupByFacet } from "../src/facets.ts";
import {
  addThought,
  consumeThought,
  dueThoughts,
  sampleThoughtDelay,
  tickMind,
} from "../src/mind.ts";
import { describeFeatures, sampleTargetChars, sampleNoPunct } from "../src/mira.ts";
import { mirrorLine, shouldMirror } from "../src/mirror.ts";
import { sampleCount, defaultBehavior } from "../src/behavior.ts";
import { extractStyle, bigrams } from "../src/style.ts";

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

// ---------------------------------------------------------------- 结果

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
