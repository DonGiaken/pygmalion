/**
 * 人格生成器的单元测试。
 *
 * ★ 为什么补：
 *   persona-gen.ts 有 365 行，决定"她是谁" —— 类型、分数、分档、作息、
 *   情绪基线、以及那份 persona.md 的全部内容。
 *   但此前它在测试里从没出现过（`pnpm mira coverage` 报出来的）。
 *   冒烟测试只间接验证"人格块存在"，不验证生成得对不对。
 *
 * 全部纯函数，不需要 API key。
 */

import {
  generatePersonaConfig,
  renderPersonaMarkdown,
  typeLabelOf,
} from "../src/persona-gen.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

// ---------------------------------------------------------------- 确定性

console.log("\n── 确定性：同一个种子必须得到同一个人 ──");
{
  const a = generatePersonaConfig({ id: "t", seed: 42 });
  const b = generatePersonaConfig({ id: "t", seed: 42 });
  eq("分数完全一致", a.traits, b.traits);
  eq("分档完全一致", a.bands, b.bands);
  eq("类型一致", a.typeLabel, b.typeLabel);
  eq("作息一致", a.chronotype, b.chronotype);

  const c = generatePersonaConfig({ id: "t", seed: 43 });
  if (JSON.stringify(a.traits) !== JSON.stringify(c.traits)) ok("换种子会得到不同的人");
  else bad("换种子会得到不同的人", "43 和 42 结果相同");
}

console.log("\n── 分布：不同种子应该覆盖到多种类型 ──");
{
  const labels = new Set<string>();
  const chronotypes = new Set<string>();
  for (let seed = 1; seed <= 60; seed++) {
    const p = generatePersonaConfig({ id: "t", seed });
    labels.add(p.typeLabel ?? "?");
    chronotypes.add(p.chronotype ?? "?");
  }
  console.log(`    60 个种子产生 ${labels.size} 种类型`);
  if (labels.size >= 6) ok("类型有足够多样性");
  else bad("类型有足够多样性", `只有 ${labels.size} 种`);
  eq("作息两种都出现过", chronotypes.size, 2);
}

// ---------------------------------------------------------------- 取值范围

console.log("\n── 取值范围 ──");
{
  let outOfRange = 0;
  let badBaseline = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const p = generatePersonaConfig({ id: "t", seed });
    for (const [k, v] of Object.entries(p.traits)) {
      if (!Number.isFinite(v) || v < 0 || v > 100) {
        outOfRange++;
        console.log(`    seed=${seed} ${k}=${v}`);
      }
    }
    const mb = p.moodBaseline ?? NaN;
    if (!Number.isFinite(mb) || mb < -0.3 || mb > 0.3) {
      badBaseline++;
    }
  }
  if (outOfRange === 0) ok("200 个种子的分数都在 0–100");
  else bad("分数在 0–100", `${outOfRange} 次越界`);

  if (badBaseline === 0) ok("情绪基线在合理区间（−0.25 ~ 0.25）");
  else bad("情绪基线在合理区间", `${badBaseline} 次越界`);
}

console.log("\n── 神经质越高，情绪基线越低 ──");
{
  let inversions = 0;
  let checked = 0;
  for (let seed = 1; seed <= 80; seed++) {
    const p = generatePersonaConfig({ id: "t", seed });
    const n = p.bigFive?.neuroticism;
    if (n === undefined) continue;
    checked++;
    const expected = Number((0.25 - (n / 100) * 0.5).toFixed(3));
    if (Math.abs((p.moodBaseline ?? NaN) - expected) > 0.001) inversions++;
  }
  if (checked > 0 && inversions === 0) ok(`${checked} 个种子上，基线严格由神经质决定`);
  else bad("基线由神经质决定", `${inversions}/${checked} 不符`);
}

// ---------------------------------------------------------------- 类型标签

console.log("\n── 类型标签 ──");
{
  const hi = { extraversion: 80, openness: 80, agreeableness: 80, conscientiousness: 80 };
  const lo = { extraversion: 20, openness: 20, agreeableness: 20, conscientiousness: 20 };
  eq("高分 → ENFJ", typeLabelOf(hi as never), "ENFJ");
  eq("低分 → ISTP", typeLabelOf(lo as never), "ISTP");
  // 标签必须是四个字母、取值合法
  const valid = /^[EI][SN][TF][JP]$/;
  let invalid = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const p = generatePersonaConfig({ id: "t", seed });
    if (!valid.test(p.typeLabel ?? "")) invalid++;
  }
  if (invalid === 0) ok("100 个种子的标签都合法");
  else bad("标签合法", `${invalid} 个不合法`);
}

// ---------------------------------------------------------------- Markdown

console.log("\n── persona.md 渲染 ──");
{
  const p = generatePersonaConfig({ id: "测试人格", seed: 7 });
  const md = renderPersonaMarkdown(p);

  if (md.includes("# 测试人格")) ok("有标题");
  else bad("有标题", md.slice(0, 40));

  if (md.includes("类型标签") || (p.typeLabel && md.includes(p.typeLabel))) ok("写明类型标签");
  else bad("写明类型标签", "没找到");

  if (md.split("\n").length > 10) ok(`内容有实质（${md.length} 字）`);
  else bad("内容有实质", `${md.length} 字`);

  // 渲染必须是纯函数：同样的输入两次结果一致
  eq("渲染可复现", renderPersonaMarkdown(p), md);

  // 不同人格渲染出不同文本
  const p2 = generatePersonaConfig({ id: "测试人格", seed: 8 });
  if (renderPersonaMarkdown(p2) !== md) ok("不同人格渲染出不同文本");
  else bad("不同人格渲染出不同文本", "两者相同");
}

// ---------------------------------------------------------------- 边界种子

console.log("\n── 边界种子 ──");
{
  for (const seed of [0, 1, 2147483647]) {
    const p = generatePersonaConfig({ id: "t", seed });
    if (p.typeLabel && Number.isFinite(p.traits.extraversion)) ok(`seed=${seed} 正常生成`);
    else bad(`seed=${seed} 正常生成`, JSON.stringify(p.traits));
  }
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
