/**
 * 采样分布检查：确认表达层没有退化成常数，且长度有"动量"。
 *
 * ★ 为什么需要这个测试：
 *   "常数就是 AI 味本身"。如果采样塌缩成单一取值（永远 2 条、永远不追问、
 *   永远写 10 个字），模糊控制就失效了 —— 而这种退化在代码里看不出来，
 *   只有跑分布才能发现。
 *
 * ★ 长度这一项尤其需要测两件事：
 *   1. 长句必须**可达**。历史 bug：旧实现上限 20–30 字，
 *      而文档写着"很少：50 字以上" —— 代码根本走不到那条路径。
 *   2. 长度必须有**自相关**（动量）。真人聊开了会连着几句都长，
 *      气氛冷了会连着都短。如果每轮独立采样，自相关≈0，那是机器。
 *
 * 用法：node --experimental-strip-types scripts/check-expression.ts
 */

import { sampleTurnExpression } from "../modules/agent/expression.ts";
import { generatePersonaConfig } from "../modules/agent/persona/index.ts";
import { makeRng } from "../modules/shared/rng.ts";
import type { Affect } from "../modules/agent/types.ts";

const persona = generatePersonaConfig({ id: "virgo", seed: 20 });

function baseAffect(over: Partial<Affect> = {}): Affect {
  const baseline = persona.moodBaseline ?? 0.075;
  return {
    mood: baseline,
    moodBaseline: baseline,
    intimacy: 0.15,
    withdrawal: 0,
    lastUserAt: null,
    lastAgentAt: null,
    unansweredOutreach: 0,
    ended: false,
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

const N = 20000;

type Ctx = Parameters<typeof sampleTurnExpression>[0];

function sample(context: Omit<Ctx, "rng">) {
  const rng = makeRng(999);
  const counts = [0, 0, 0, 0];
  let ask = 0;
  let topic = 0;
  let long = 0;
  let charsTotal = 0;
  for (let i = 0; i < N; i++) {
    const result = sampleTurnExpression({ ...context, rng });
    counts[result.messageCount] = (counts[result.messageCount] ?? 0) + 1;
    if (result.ask) ask++;
    if (result.newTopic) topic++;
    if (result.sentenceChars > 45) long++;
    charsTotal += result.sentenceChars;
  }
  const pct = (n: number) => (n / N) * 100;
  return {
    one: pct(counts[1] ?? 0),
    two: pct(counts[2] ?? 0),
    three: pct(counts[3] ?? 0),
    ask: pct(ask),
    topic: pct(topic),
    long: pct(long),
    avgChars: charsTotal / N,
  };
}

/**
 * 模拟一段连续对话，返回单句字数序列。
 *
 * ★ 关键：把 verbosity 和 recentAvgChars 反馈回去 ——
 *   这正是真实运行时 src/session.ts 做的事。
 *   如果测试里不反馈，"动量"就测不出来。
 */
function simulateConversation(
  turns: number,
  options: { momentum: boolean },
): number[] {
  const rng = makeRng(2024);
  const userMessages = [
    "嗯",
    "在吗",
    "今天好累",
    "你说人为什么会舍不得扔东西",
    "我今天开会开到六点那个方案又被打回来了领导还说重做真的很烦人，你说这算什么事",
    "在干嘛",
    "哈哈",
  ];

  let verbosity = 0.3;
  let recentAvg = 20;
  const series: number[] = [];

  for (let i = 0; i < turns; i++) {
    const userText = userMessages[i % userMessages.length] ?? "嗯";
    const result = sampleTurnExpression({
      persona,
      affect: baseAffect(),
      energy: 0.8,
      userText,
      consecutiveQuestions: 0,
      verbosity,
      recentAvgChars: recentAvg,
      rng,
    });

    // momentum=false 用来做对照：固定 verbosity，等于"每轮独立采样"
    verbosity = options.momentum ? result.verbosity : 0.3;
    series.push(result.sentenceChars);

    const recent = series.slice(-4);
    recentAvg = recent.reduce((a, b) => a + b, 0) / recent.length;
  }
  return series;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

/** lag-1 自相关 */
function autocorrelation(series: readonly number[]): number {
  const n = series.length;
  if (n < 3) return 0;
  const mean = series.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const d = (series[i] ?? 0) - mean;
    den += d * d;
    if (i > 0) num += d * ((series[i - 1] ?? 0) - mean);
  }
  return den === 0 ? 0 : num / den;
}

// ---------------------------------------------------------------- 跑

const calm = sample({
  persona,
  affect: baseAffect(),
  energy: 0.8,
  userText: "今天还行",
  consecutiveQuestions: 0,
  verbosity: 0.35,
  recentAvgChars: 20,
});

const tired = sample({
  persona,
  affect: baseAffect(),
  energy: 0.15,
  userText: "今天还行",
  consecutiveQuestions: 0,
  verbosity: 0.35,
  recentAvgChars: 20,
});

const withdrawn = sample({
  persona,
  affect: baseAffect({ withdrawal: 0.7 }),
  energy: 0.8,
  userText: "今天还行",
  consecutiveQuestions: 0,
  verbosity: 0.35,
  recentAvgChars: 20,
});

const longMessage = sample({
  persona,
  affect: baseAffect(),
  energy: 0.8,
  userText: "我今天开会开到六点那个方案又被打回来了领导还说重做真的很烦人",
  consecutiveQuestions: 0,
  verbosity: 0.35,
  recentAvgChars: 20,
});

const spammed = sample({
  persona,
  affect: baseAffect(),
  energy: 0.8,
  userText: "今天还行",
  consecutiveQuestions: 2,
  verbosity: 0.35,
  recentAvgChars: 20,
});

const withMomentum = simulateConversation(4000, { momentum: true });
const withoutMomentum = simulateConversation(4000, { momentum: false });
const acWith = autocorrelation(withMomentum);
const acWithout = autocorrelation(withoutMomentum);

// ★ 长句可达性是**对话级**属性：只在话量漂到高位时才出现。
//   用固定 verbosity 的静态采样去测会误判为"不可达"。
const sortedSeries = [...withMomentum].sort((a, b) => a - b);
const convo = {
  p10: percentile(sortedSeries, 0.1),
  p50: percentile(sortedSeries, 0.5),
  p90: percentile(sortedSeries, 0.9),
  p99: percentile(sortedSeries, 0.99),
  max: sortedSeries[sortedSeries.length - 1] ?? 0,
  longRate:
    (withMomentum.filter((c) => c > 45).length / withMomentum.length) * 100,
  mean: withMomentum.reduce((a, b) => a + b, 0) / withMomentum.length,
};

// ---------------------------------------------------------------- 断言

const failures: string[] = [];

// 1. 基线必须出现多种条数
if (!(calm.one > 15 && calm.two > 15 && calm.three > 5)) {
  failures.push(
    `基线条数分布退化：1条${calm.one.toFixed(1)}% 2条${calm.two.toFixed(1)}% 3条${calm.three.toFixed(1)}%`,
  );
}

// 2. 基线要有追问，但是少数
if (!(calm.ask > 5 && calm.ask < 40)) {
  failures.push(`基线追问率异常：${calm.ask.toFixed(1)}%（应在 5–40%）`);
}

// 3. ★ 长句必须可达 —— 这是本次修的 bug（旧实现上限 20–30 字）
if (!(convo.longRate > 0.5)) {
  failures.push(
    `长句不可达：超过 45 字的只有 ${convo.longRate.toFixed(2)}%（"很少"可以，但不能是 0）`,
  );
}
if (convo.longRate > 15) {
  failures.push(`长句太多：${convo.longRate.toFixed(1)}%（"偶尔"不该变成常态）`);
}

// 4. ★ 分布要像真人聊天：中位数短，长尾存在
if (!(convo.p50 >= 6 && convo.p50 <= 20)) {
  failures.push(`中位单句字数不在"像聊天"的区间：${convo.p50} 字（应在 6–20）`);
}
if (!(convo.p90 > convo.p50 * 1.5)) {
  failures.push(
    `分布太窄，不像重尾：p50=${convo.p50} p90=${convo.p90}`,
  );
}
if (!(convo.max > 60)) {
  failures.push(`长尾不够长：最长只有 ${convo.max} 字`);
}

// 5. ★ 动量：长度序列必须有正自相关
if (!(acWith > 0.15)) {
  failures.push(
    `长度没有动量：自相关只有 ${acWith.toFixed(3)}（"聊开了话变多"没实现）`,
  );
}
// 对照组：关掉漂移后自相关应该接近 0，否则说明测的不是动量
if (acWithout > 0.1) {
  failures.push(
    `对照组自相关过高（${acWithout.toFixed(3)}），测试本身可能无效`,
  );
}
if (!(acWith > acWithout * 2)) {
  failures.push(
    `动量和对照组区分不明显：${acWith.toFixed(3)} vs ${acWithout.toFixed(3)}`,
  );
}

// 6. 状态必须真的改变行为
if (!(tired.one > 95)) failures.push(`精力极低时没有压到 1 条：${tired.one.toFixed(1)}%`);
if (!(withdrawn.one > 95)) failures.push(`退缩时没有压到 1 条：${withdrawn.one.toFixed(1)}%`);
if (!(withdrawn.ask < calm.ask)) failures.push("退缩时追问率没有下降");

// 7. 对方认真讲话时更投入
if (!(longMessage.ask > calm.ask)) {
  failures.push(
    `长消息时追问率没有上升：${longMessage.ask.toFixed(1)}% vs 基线 ${calm.ask.toFixed(1)}%`,
  );
}

// 8. 防连珠炮
if (!(spammed.ask < calm.ask * 0.5)) {
  failures.push(`连续追问没有被压制：${spammed.ask.toFixed(1)}%`);
}

const summary =
  `条数 1/${calm.one.toFixed(0)}% 2/${calm.two.toFixed(0)}% 3/${calm.three.toFixed(0)}% · ` +
  `追问${calm.ask.toFixed(0)}% · ` +
  `单句 p50=${convo.p50} p90=${convo.p90} max=${convo.max} · ` +
  `长句${convo.longRate.toFixed(1)}% · 动量${acWith.toFixed(2)}(对照${acWithout.toFixed(2)})`;

console.log(summary);
if (failures.length === 0) {
  console.log("PASS");
} else {
  for (const failure of failures) console.log(`  ✗ ${failure}`);
  console.log("FAIL");
  process.exitCode = 1;
}
