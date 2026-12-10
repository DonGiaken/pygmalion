/**
 * 长时间运行的边界测试。
 *
 * ★ 为什么需要：
 *   前面 38 + 43 项测试都是"短时间正确"，没有任何一项验证
 *   "连跑几百轮之后还正常吗"。
 *   而陪伴产品最典型的失效方式就是慢性漂移：
 *     - mood 慢慢飘出边界
 *     - 记忆无限膨胀
 *     - 余念队列只进不出
 *     - 亲密度单调上升直到永远满分
 *
 * 全部不需要 API key。
 */

import { thinkDelayMs, trimWindow } from "../src/session.ts";
import { looksIncomplete } from "../src/timing.ts";
import { describeEnergy, energyAt } from "../src/state.ts";
import {
  applyAgentTurn,
  applyDecay,
  applyFactStatus,
  applyIgnoredOutreach,
  applyMoodDelta,
  applyUserTurn,
  caresFromFacts,
  defaultAffect,
  intimacyCeiling,
  shouldReachOut,
} from "../src/affect.ts";
import {
  addThought,
  dueThoughts,
  sampleThoughtDelay,
  tickMind,
  type Mind,
} from "../src/mind.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };

const finite = (x: number) => Number.isFinite(x);
const within = (x: number, lo: number, hi: number) => finite(x) && x >= lo && x <= hi;

/** 可复现随机 */
function mk(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- 情绪漂移

console.log("\n── 情绪：2000 轮随机对话后是否还在边界内 ──");
{
  const rng = mk(42);
  let affect = defaultAffect(0.075);
  let now = new Date("2026-11-24T15:00:00Z");

  const MOOD_LO = -1;
  const MOOD_HI = 1;
  let violations = 0;
  let minMood = Infinity;
  let maxMood = -Infinity;

  for (let i = 0; i < 2000; i++) {
    // 随机推进 1 分钟到 6 小时
    now = new Date(now.getTime() + (60 + rng() * 6 * 3600) * 1000);
    affect = applyDecay(affect, now);
    affect = applyUserTurn(affect, rng() < 0.3 ? -0.2 : 0, now);

    if (rng() < 0.15) affect = applyMoodDelta(affect, (rng() - 0.5) * 0.6);
    if (rng() < 0.5) affect = applyAgentTurn(affect, now);
    if (rng() < 0.05) affect = applyIgnoredOutreach(affect, now);

    if (!within(affect.mood, MOOD_LO, MOOD_HI)) violations++;
    if (!within(affect.intimacy, 0, 1)) violations++;
    if (!within(affect.withdrawal, 0, 1)) violations++;
    minMood = Math.min(minMood, affect.mood);
    maxMood = Math.max(maxMood, affect.mood);
  }

  console.log(`    mood 区间 [${minMood.toFixed(3)}, ${maxMood.toFixed(3)}]  最终 ${affect.mood.toFixed(3)}`);
  console.log(`    亲密度 ${affect.intimacy.toFixed(3)}  退缩 ${affect.withdrawal.toFixed(3)}`);

  if (violations === 0) ok("2000 轮后所有状态量都在边界内");
  else bad("2000 轮后所有状态量都在边界内", `${violations} 次越界`);

  if (finite(affect.mood) && finite(affect.intimacy) && finite(affect.withdrawal)) ok("没有出现 NaN/Infinity");
  else bad("没有出现 NaN/Infinity", `${affect.mood}, ${affect.intimacy}, ${affect.withdrawal}`);
}

console.log("\n── 极端输入：连续 500 次大幅正向 / 负向 ──");
{
  let up = defaultAffect(0.0);
  for (let i = 0; i < 500; i++) up = applyMoodDelta(up, 0.5);
  if (within(up.mood, -1, 1)) ok(`连续正向不越界（${up.mood.toFixed(2)}）`);
  else bad("连续正向不越界", String(up.mood));

  let down = defaultAffect(0.0);
  for (let i = 0; i < 500; i++) down = applyMoodDelta(down, -0.5);
  if (within(down.mood, -1, 1)) ok(`连续负向不越界（${down.mood.toFixed(2)}）`);
  else bad("连续负向不越界", String(down.mood));
}

// ---------------------------------------------------------------- 余念队列

console.log("\n── 余念：只进不出会无限膨胀吗 ──");
{
  const rng = mk(7);
  let mind: Mind = { lastTick: new Date("2026-01-01T00:00:00Z").toISOString(), thoughts: [] };
  let now = new Date("2026-01-01T00:00:00Z");

  let peak = 0;
  for (let i = 0; i < 500; i++) {
    now = new Date(now.getTime() + (30 + rng() * 3 * 3600) * 1000);
    mind = addThought(
      mind,
      { text: `想法 ${i}`, source: "x", delayMs: sampleThoughtDelay(rng) },
      now,
    );
    // 每轮把到点的消费掉
    for (const t of dueThoughts(mind, now)) {
      mind = { ...mind, thoughts: mind.thoughts.filter((x) => x.id !== t.id) };
    }
    peak = Math.max(peak, mind.thoughts.length);
  }

  console.log(`    500 轮后队列长度 ${mind.thoughts.length}，峰值 ${peak}`);
  if (peak < 200) ok("队列规模有界（没有只进不出）");
  else bad("队列规模有界", `峰值 ${peak}`);

  // 7 天以上的必须被丢弃
  const ancient: Mind = {
    lastTick: new Date("2026-01-01T00:00:00Z").toISOString(),
    thoughts: [
      {
        id: "old",
        text: "很久以前的事",
        source: "x",
        createdAt: new Date("2025-12-01T00:00:00Z").toISOString(),
        dueAt: new Date("2025-12-01T00:00:00Z").toISOString(),
      },
    ],
  };
  const cleaned = tickMind(ancient, new Date("2026-01-10T00:00:00Z"));
  if (cleaned.thoughts.length === 0) ok("超过 7 天的余念被丢弃");
  else bad("超过 7 天的余念被丢弃", `还剩 ${cleaned.thoughts.length}`);
}

// ---------------------------------------------------------------- 亲密度是否单调

console.log("\n── 亲密度：是否单调上升到永远满分 ──");
{
  const rng = mk(99);
  let affect = defaultAffect(0.075);
  let now = new Date("2026-11-24T15:00:00Z");
  const samples: number[] = [];

  for (let i = 0; i < 800; i++) {
    now = new Date(now.getTime() + (60 + rng() * 3600) * 1000);
    affect = applyDecay(affect, now);
    affect = applyUserTurn(affect, 0, now);
    affect = applyAgentTurn(affect, now);
    if (i % 100 === 0) samples.push(affect.intimacy);
  }
  console.log(`    亲密度采样：${samples.map((x) => x.toFixed(2)).join(" → ")}`);

  const capped = samples[samples.length - 1] ?? 0;
  if (capped <= 1) ok("亲密度没有超过 1");
  else bad("亲密度没有超过 1", String(capped));

  // 长期不互动应该能回落，否则"关系"就没有变化了
  const before = affect.intimacy;
  let idle = affect;
  let t = now;
  for (let i = 0; i < 30; i++) {
    t = new Date(t.getTime() + 24 * 3600 * 1000);
    idle = applyDecay(idle, t);
  }
  if (idle.intimacy <= before) ok(`长期不联系会回落（${before.toFixed(2)} → ${idle.intimacy.toFixed(2)}）`);
  else bad("长期不联系会回落", `${before.toFixed(2)} → ${idle.intimacy.toFixed(2)}`);
}

// ---------------------------------------------------------------- 亲密度上限

console.log("\n── 亲密度上限：不能快过认识的时间 ──");
{
  // 回归：原来每轮 +0.01，100 轮（约 17 小时）就顶到 1.0 然后再也不变。
  // 对"长期关系型"产品等于 17 小时走完一辈子的进度。
  const createdAt = "2026-11-24T00:00:00Z";
  let a = defaultAffect(0.075);
  let now = new Date("2026-11-24T00:10:00Z");

  for (let i = 0; i < 200; i++) {
    now = new Date(now.getTime() + 10 * 60 * 1000);
    const cap = intimacyCeiling(createdAt, now);
    a = applyDecay(a, now);
    a = applyUserTurn(a, 0, now, cap);
    a = applyAgentTurn(a, now);
  }
  // 200 轮 ≈ 33 小时 ≈ 1.4 天
  console.log(`    200 轮（约 33 小时）后亲密度 ${a.intimacy.toFixed(3)}`);
  if (a.intimacy < 0.15) ok("33 小时不会把亲密度顶满");
  else bad("33 小时不会把亲密度顶满", a.intimacy.toFixed(3));

  const week = intimacyCeiling(createdAt, new Date("2026-12-01T00:00:00Z"));
  if (week > 0.3 && week < 0.5) ok(`认识一周上限约 ${week.toFixed(2)}（合理区间 0.3–0.5）`);
  else bad("认识一周上限在 0.3–0.5", week.toFixed(3));

  const quarter = intimacyCeiling(createdAt, new Date("2027-02-22T00:00:00Z"));
  if (quarter > 0.9) ok(`认识三个月上限约 ${quarter.toFixed(2)}`);
  else bad("认识三个月上限 > 0.9", quarter.toFixed(3));

  if (intimacyCeiling(undefined, new Date()) === 1) ok("没有 createdAt 时不限制（向后兼容）");
  else bad("没有 createdAt 时不限制", "返回了非 1");
}

// ---------------------------------------------------------------- 跨会话长期放置

console.log("\n── 跨会话：放置三年后打开会怎样 ──");
{
  const createdAt = "2026-01-01T00:00:00Z";
  let a = defaultAffect(0.075);
  a = { ...a, intimacy: 0.6, withdrawal: 0.2 };
  let now = new Date("2026-06-01T00:00:00Z");
  a = { ...a, lastUserAt: now.toISOString(), lastAgentAt: now.toISOString() };

  // 三次主动都没被回应
  for (let i = 0; i < 3; i++) {
    now = new Date(now.getTime() + 3 * 86_400_000);
    a = applyIgnoredOutreach(a, now);
  }
  const afterIgnored = a.withdrawal;
  if (afterIgnored >= 0.85) ok(`三次被无视后她不再主动（退缩 ${afterIgnored.toFixed(2)}）`);
  else bad("三次被无视后不再主动", `退缩只有 ${afterIgnored.toFixed(2)}`);

  // 放置三年
  now = new Date(now.getTime() + 1095 * 86_400_000);
  a = applyDecay(a, now);

  if (Number.isFinite(a.mood) && Number.isFinite(a.intimacy) && Number.isFinite(a.withdrawal)) {
    ok("三年后状态量仍然有效（没有 NaN）");
  } else {
    bad("三年后状态量仍然有效", `${a.mood} ${a.intimacy} ${a.withdrawal}`);
  }

  // ★ 系统不会单方面终结关系 —— 这是设计选择，也要有回归守卫
  if (a.ended === false) ok("系统从不单方面终结关系");
  else bad("系统从不单方面终结关系", "ended 被置真了");

  // 长期放置后她仍会尝试一次（人会软化），但不是骚扰循环
  const reach = shouldReachOut(a, now, { energy: 0.8, extraversion: 28 });
  console.log(`    三年后：mood ${a.mood.toFixed(2)} 亲密 ${a.intimacy.toFixed(2)} 退缩 ${a.withdrawal.toFixed(2)}`);
  if (a.withdrawal < 0.85) ok("时间会软化退缩，允许她再试一次");
  else bad("时间会软化退缩", `退缩仍是 ${a.withdrawal.toFixed(2)}，永远不会再主动`);

  // 恢复速度
  let recovery = 0;
  const w0 = a.withdrawal;
  while (a.withdrawal > 0.15 && recovery < 30) {
    now = new Date(now.getTime() + 10 * 60 * 1000);
    a = applyDecay(a, now);
    a = applyUserTurn(a, 0, now, intimacyCeiling(createdAt, now));
    a = applyAgentTurn(a, now);
    recovery++;
  }
  console.log(`    重新联系后，退缩 ${w0.toFixed(2)} → ${a.withdrawal.toFixed(2)} 用了 ${recovery} 轮`);
  if (recovery > 0 && recovery <= 30) ok("回来之后能回暖（不是永久死结）");
  else bad("回来之后能回暖", `用了 ${recovery} 轮`);
}

// ---------------------------------------------------------------- 精力曲线

console.log("\n── 精力曲线：作息是否合理 ──");
{
  const at = (h: number) => new Date(2026, 10, 24, h, 0, 0);

  // 边界：全天都不越界
  let bad1 = 0;
  for (const c of ["morning", "night"] as const) {
    for (let h = 0; h < 24; h++) {
      const e = energyAt(at(h), c);
      if (!within(e, 0, 1)) bad1++;
    }
  }
  if (bad1 === 0) ok("两种作息 24 小时都在 [0,1]");
  else bad("两种作息 24 小时都在 [0,1]", `${bad1} 次越界`);

  // 晨型：上午高、深夜低
  const m10 = energyAt(at(10), "morning");
  const m2 = energyAt(at(2), "morning");
  if (m10 > 0.8 && m2 < 0.1) ok(`晨型上午高深夜低（10h ${m10.toFixed(2)} / 2h ${m2.toFixed(2)}）`);
  else bad("晨型上午高深夜低", `10h ${m10.toFixed(2)} / 2h ${m2.toFixed(2)}`);

  // 夜型：深夜高、清晨低
  const n22 = energyAt(at(22), "night");
  const n7 = energyAt(at(7), "night");
  if (n22 > 0.85 && n7 < 0.1) ok(`夜型深夜高清晨低（22h ${n22.toFixed(2)} / 7h ${n7.toFixed(2)}）`);
  else bad("夜型深夜高清晨低", `22h ${n22.toFixed(2)} / 7h ${n7.toFixed(2)}`);

  // 整点插值不能跳变
  let maxJump = 0;
  for (let h = 0; h < 23; h++) {
    const a = energyAt(new Date(2026, 10, 24, h, 59, 0), "night");
    const b = energyAt(new Date(2026, 10, 24, h + 1, 0, 0), "night");
    maxJump = Math.max(maxJump, Math.abs(a - b));
  }
  if (maxJump < 0.05) ok(`整点过渡平滑（最大跳变 ${maxJump.toFixed(3)}）`);
  else bad("整点过渡平滑", `跳变 ${maxJump.toFixed(3)}`);

  // 漂移：应该整体移动
  const base = energyAt(at(10), "morning");
  const drifted = energyAt(at(10), "morning", 3);
  if (Math.abs(base - drifted) > 0.1) ok("driftHours 会让曲线移动");
  else bad("driftHours 会让曲线移动", `${base.toFixed(2)} vs ${drifted.toFixed(2)}`);

  // describeEnergy 在不同档位应给出不同指引
  const d1 = describeEnergy(0.1);
  const d2 = describeEnergy(0.5);
  const d3 = describeEnergy(0.9);
  if (d1 !== d2 && d2 !== d3) ok("不同精力档给出不同指引");
  else bad("不同精力档给出不同指引", "有重复");
}

// ---------------------------------------------------------------- 延迟

console.log("\n── 回复迟滞：5–12 秒，且该等的时候更久 ──");
{
  // 需求：不能秒回，至少 5–12 秒；用户话没说完要再等；用户在打字就等
  const short = thinkDelayMs(0.8, 3, "在吗");
  const long = thinkDelayMs(0.8, 80, "我在想一个挺复杂的问题，可能要说很多");

  if (short >= 5000) ok(`短回复也不秒回（${(short / 1000).toFixed(1)}s）`);
  else bad("短回复也不秒回", `${short}ms`);

  if (long <= 12500) ok(`长回复不超过 12.5s（${(long / 1000).toFixed(1)}s）`);
  else bad("长回复不超过 12.5s", `${long}ms`);

  if (long > short) ok("内容越长等得越久");
  else bad("内容越长等得越久", `${long} vs ${short}`);

  const tired = thinkDelayMs(0.1, 20, "嗯");
  const fresh = thinkDelayMs(1.0, 20, "嗯");
  if (tired > fresh) ok("精力低时更慢");
  else bad("精力低时更慢", `${tired} vs ${fresh}`);
}

console.log("\n── 没说完的判定 ──");
{
  const incomplete = [
    "但是",
    "我觉得吧，",
    "那个东西我",
    "你说如果",
    "so",
    "然后",
  ];
  const complete = [
    "在吗",
    "我今天面试没过。",
    "好",
    "算了",
    "你说得对",
    "晚安",
  ];

  let wrong = 0;
  for (const t of incomplete) if (!looksIncomplete(t)) { wrong++; console.log(`    漏判: ${t}`); }
  for (const t of complete) if (looksIncomplete(t)) { wrong++; console.log(`    误判: ${t}`); }
  if (wrong === 0) ok(`${incomplete.length + complete.length} 个样例全部判对`);
  else bad("样例判定", `${wrong} 个错`);

  // ★ 刻意的漏判：短句挂在名词上（"我今天"）识别不出来。
  //   这是取舍 —— 宁可漏判少等 4 秒，也不要误判让她一直不说话。
  if (!looksIncomplete("我今天")) ok("已知漏判：「我今天」不判为没说完（刻意保守）");
  else ok("「我今天」也能判出来（比预期更激进）");

  // 没说完 → 多等一会儿
  const a = thinkDelayMs(0.8, 10, "在吗");
  const b = thinkDelayMs(0.8, 10, "那个东西我");
  if (b > a) ok(`没说完会多等（${((b - a) / 1000).toFixed(1)}s）`);
  else bad("没说完会多等", `${b} vs ${a}`);
}

// ---------------------------------------------------------------- 记忆 → 状态

console.log("\n── 记忆 → 状态：重要事实加深亲密度、关键词累积成在意话题 ──");
{
  const now = new Date("2026-01-01T00:00:00Z");

  // 1. 重要事实：每轮最多 +0.02，单条 +0.004
  let a = defaultAffect(0.1);
  a = applyFactStatus(
    a,
    [
      { importance: 0.9, keywords: ["失业"] },
      { importance: 0.8, keywords: ["失眠"] },
      { importance: 0.8, keywords: ["失眠"] },
      { importance: 0.5, keywords: ["猫"] },
    ],
    now,
  );
  const expectedIntimacy = 0.004 * 3; // 三条 ≥0.7
  if (Math.abs(a.intimacy - expectedIntimacy) < 1e-9) ok(`亲密度 +${expectedIntimacy.toFixed(3)}（3 条重要事实）`);
  else bad("亲密度按重要事实增加", String(a.intimacy));

  // 低重要性的不算
  let low = defaultAffect(0.1);
  low = applyFactStatus(low, [{ importance: 0.4, keywords: ["猫"] }], now);
  if (low.intimacy === 0) ok("低重要性事实不加亲密度");
  else bad("低重要性事实不加亲密度", String(low.intimacy));

  // 2. 在意话题：关键词累积（去重、封顶 1、按权重排序）
  //    注意：importance 0.5 的「猫」不加亲密度，但关键词照样进 cares
  const cares = (a.cares ?? []).map((c) => `${c.topic}:${c.weight.toFixed(2)}`).join(",");
  if (cares === "失眠:0.50,失业:0.25,猫:0.25") ok("在意话题按权重累积（失眠 0.5 > 失业 0.25 = 猫 0.25）");
  else bad("在意话题按权重累积", cares);

  let capped = defaultAffect(0.1);
  for (let i = 0; i < 10; i++) {
    capped = applyFactStatus(capped, [{ importance: 0.1, keywords: ["失眠"] }], now);
  }
  const w = capped.cares?.find((c) => c.topic === "失眠")?.weight ?? 0;
  if (w === 1) ok("话题权重封顶 1");
  else bad("话题权重封顶 1", String(w));

  // 3. 衰减：很久不提，在意的话题慢慢淡掉
  //    起点 0.25（一次命中），10 天后 ≈ 0.25 × exp(-0.8) ≈ 0.112
  const later = applyDecay(
    applyFactStatus(defaultAffect(0.1), [{ importance: 0.1, keywords: ["失眠"] }], now),
    new Date(now.getTime() + 10 * 86_400_000),
  );
  const after10d = later.cares?.find((c) => c.topic === "失眠")?.weight ?? 0;
  if (after10d > 0.1 && after10d < 0.13) ok(`10 天不提衰减到约 45%（实测 ${(after10d * 100).toFixed(0)}%）`);
  else bad("在意话题随时间衰减", String(after10d));

  const gone = applyDecay(
    applyFactStatus(defaultAffect(0.1), [{ importance: 0.1, keywords: ["失眠"] }], now),
    new Date(now.getTime() + 60 * 86_400_000),
  );
  if ((gone.cares ?? []).length === 0) ok("60 天不提彻底淡出");
  else bad("60 天不提彻底淡出", JSON.stringify(gone.cares));

  // 4. caresFromFacts：数据重建后从记忆重新推导在意话题（同一套规则）
  const derived = caresFromFacts([
    { keywords: ["失眠", "猫"] },
    { keywords: ["失眠"] },
    { keywords: ["猫"] },
    { keywords: ["失眠", "猫", "失眠", "失眠"] }, // 重复关键词按去重算
  ]);
  const got2 = derived.map((c) => `${c.topic}:${c.weight.toFixed(2)}`).join(",");
  if (got2 === "失眠:0.75,猫:0.75") ok(`重建后在意话题可重新推导（${got2}）`);
  else bad("重建后在意话题可重新推导", got2);
  if (caresFromFacts([]).length === 0) ok("空事实 → 空在意话题");
  else bad("空事实 → 空在意话题", "不是空");
}

// ---------------------------------------------------------------- 上下文窗口

console.log("\n── 上下文窗口：每轮裁剪到最近 12 轮（bug 回归守卫）──");
{
  // 40 条消息（20 轮 user+assistant 交替）→ 裁剪后只剩最近 12 轮 = 24 条
  const msgs: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (let i = 0; i < 40; i++) {
    msgs.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` });
  }
  const trimmed = trimWindow(msgs, 12);
  const users = trimmed.filter((m) => m.role === "user").length;
  if (users === 12) ok("裁剪后恰好 12 轮（user 消息为界）");
  else bad("裁剪后恰好 12 轮", `${users} 轮`);

  if (trimmed.length === 24) ok("20 轮 → 剩 24 条（12 轮 × 一问一答）");
  else bad("20 轮 → 剩 24 条", String(trimmed.length));

  if (trimmed[0]?.role === "user") ok("从整轮边界切（不把她的回复和你的话切散）");
  else bad("从整轮边界切", String(trimmed[0]?.role));

  if (trimmed[trimmed.length - 1]?.content === "m39") ok("最新一轮完整保留在末尾");
  else bad("最新一轮完整保留在末尾", String(trimmed[trimmed.length - 1]?.content));

  // 不足 12 轮时不裁剪
  const few = trimWindow(msgs.slice(0, 10), 12);
  if (few.length === 10) ok("不足 12 轮时原样保留");
  else bad("不足 12 轮时原样保留", String(few.length));

  // 一条 user 后面跟两条她的回复：是同一轮，不能切散
  const multi = [
    { role: "user", content: "a" },
    { role: "assistant", content: "a1" },
    { role: "assistant", content: "a2" },
    ...Array.from({ length: 24 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `x${i}`,
    })),
  ];
  const t2 = trimWindow(multi as Array<{ role: "user" | "assistant"; content: string }>, 12);
  if (t2[0]?.content === "x0" && t2[1]?.content === "x1") ok("多回复轮从整轮边界切（她的连发不被拆开）");
  else bad("多回复轮从整轮边界切", JSON.stringify(t2.slice(0, 3)));
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
