/**
 * 采样分布检查：确认表达层没有退化成常数。
 *
 * ★ 为什么需要这个测试：
 *   "常数就是 AI 味本身"。如果采样塌缩成单一取值（比如永远 2 条、
 *   永远不追问），模糊控制就失效了 —— 而这种退化在代码里看不出来，
 *   只有跑分布才能发现。
 *
 * 用法：node --experimental-strip-types scripts/check-expression.ts
 * 输出第一行是摘要，最后一行是 PASS / FAIL。
 */

import { sampleTurnExpression } from "../src/expression.ts";
import { generatePersonaConfig } from "../src/persona-gen.ts";
import { makeRng } from "../src/rng.ts";
import type { Affect } from "../src/types.ts";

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

function sample(context: Parameters<typeof sampleTurnExpression>[0]) {
  const rng = makeRng(999);
  const counts = [0, 0, 0, 0];
  let ask = 0;
  let topic = 0;
  for (let i = 0; i < N; i++) {
    const result = sampleTurnExpression({ ...context, rng });
    counts[result.messageCount] = (counts[result.messageCount] ?? 0) + 1;
    if (result.ask) ask++;
    if (result.newTopic) topic++;
  }
  const pct = (n: number) => (n / N) * 100;
  return {
    one: pct(counts[1] ?? 0),
    two: pct(counts[2] ?? 0),
    three: pct(counts[3] ?? 0),
    ask: pct(ask),
    topic: pct(topic),
  };
}

const calm = sample({
  persona,
  affect: baseAffect(),
  energy: 0.8,
  userText: "今天还行",
  consecutiveQuestions: 0,
});

const tired = sample({
  persona,
  affect: baseAffect(),
  energy: 0.15,
  userText: "今天还行",
  consecutiveQuestions: 0,
});

const withdrawn = sample({
  persona,
  affect: baseAffect({ withdrawal: 0.7 }),
  energy: 0.8,
  userText: "今天还行",
  consecutiveQuestions: 0,
});

const longMessage = sample({
  persona,
  affect: baseAffect(),
  energy: 0.8,
  userText: "我今天开会开到六点那个方案又被打回来了领导还说重做真的很烦人",
  consecutiveQuestions: 0,
});

const spammed = sample({
  persona,
  affect: baseAffect(),
  energy: 0.8,
  userText: "今天还行",
  consecutiveQuestions: 2,
});

const failures: string[] = [];

// 1. 基线必须出现多种条数 —— 否则是常数
if (!(calm.one > 15 && calm.two > 15 && calm.three > 5)) {
  failures.push(
    `基线条数分布退化：1条${calm.one.toFixed(1)}% 2条${calm.two.toFixed(1)}% 3条${calm.three.toFixed(1)}%`,
  );
}

// 2. 基线要有追问，但必须是少数 —— 全问或全不问都错
if (!(calm.ask > 5 && calm.ask < 40)) {
  failures.push(`基线追问率异常：${calm.ask.toFixed(1)}%（应在 5–40%）`);
}

// 3. 状态必须真的改变行为
if (!(tired.one > 95)) {
  failures.push(`精力极低时没有压到 1 条：1条${tired.one.toFixed(1)}%`);
}
if (!(withdrawn.one > 95)) {
  failures.push(`退缩时没有压到 1 条：1条${withdrawn.one.toFixed(1)}%`);
}
if (!(withdrawn.ask < calm.ask)) {
  failures.push("退缩时追问率没有下降");
}

// 4. 对方认真讲话时，她应该更投入
if (!(longMessage.ask > calm.ask)) {
  failures.push(
    `长消息时追问率没有上升：${longMessage.ask.toFixed(1)}% vs 基线 ${calm.ask.toFixed(1)}%`,
  );
}

// 5. 防连珠炮
if (!(spammed.ask < calm.ask * 0.5)) {
  failures.push(`连续追问没有被压制：${spammed.ask.toFixed(1)}%`);
}

const summary =
  `基线 1条${calm.one.toFixed(0)}%/2条${calm.two.toFixed(0)}%/3条${calm.three.toFixed(0)}% · ` +
  `追问${calm.ask.toFixed(0)}% · 低精力压到1条${tired.one.toFixed(0)}% · ` +
  `退缩追问${withdrawn.ask.toFixed(0)}% · 长消息追问${longMessage.ask.toFixed(0)}%`;

console.log(summary);
if (failures.length === 0) {
  console.log("PASS");
} else {
  for (const failure of failures) console.log(`  ✗ ${failure}`);
  console.log("FAIL");
  process.exitCode = 1;
}
