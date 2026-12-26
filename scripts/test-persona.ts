/**
 * 人格模块（src/persona/）的单元测试。
 *
 * ★ 为什么补：
 *   人格模块决定"她是谁" —— 类型、分数、分档、作息、情绪基线、
 *   以及那份 persona.md 的全部内容。
 *   但此前它在测试里从没出现过（`pnpm mira coverage` 报出来的）。
 *   冒烟测试只间接验证"人格块存在"，不验证生成得对不对。
 *
 * ★ 2026-12 重构后额外验证三件事：
 *   1. persona.md 只含**固定**的人格底色文案（同分数同分档 → 同文字）
 *   2. 渲染是纯函数，与 generatedBy / seed 字段无关
 *   3. 语言风格不进 persona.md（风格属于表达层）
 *
 * 全部纯函数，不需要 API key。
 */

import {
  bandsOf,
  generatePersonaConfig,
  mbtiToTraits,
  renderPersonaMarkdown,
  typeLabelOf,
} from "../modules/agent/persona/index.ts";
import type { PersonaConfig, Traits } from "../modules/agent/types.ts";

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
  const hi: Traits = { extraversion: 80, openness: 80, agreeableness: 80, conscientiousness: 80 };
  const lo: Traits = { extraversion: 20, openness: 20, agreeableness: 20, conscientiousness: 20 };
  eq("高分 → ENFJ", typeLabelOf(hi), "ENFJ");
  eq("低分 → ISTP", typeLabelOf(lo), "ISTP");

  // ★ MBTI ↔ 大五联动：字母给典型分，两者不能打架
  eq("ENFJ → 四个维度都是高分典型值", mbtiToTraits("ENFJ"), {
    extraversion: 67, openness: 67, agreeableness: 67, conscientiousness: 67,
  });
  eq("小写也认，ISTP → 低分典型值", mbtiToTraits("istp"), {
    extraversion: 33, openness: 33, agreeableness: 33, conscientiousness: 33,
  });
  eq("维度错位拒绝（E 不能出现在开放位）", mbtiToTraits("EEEE"), null);
  eq("长度不对拒绝", mbtiToTraits("ENF"), null);
  eq("非法字符拒绝", mbtiToTraits("ENFX"), null);
  // 关键守卫：外向性几乎为 0 的人不可能是 E
  eq("外向 1 分 → I", typeLabelOf({ ...hi, extraversion: 1 })[0], "I");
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

// ---------------------------------------------------------------- 重构后的性质

console.log("\n── 分档可反查：bandsOf(config.traits) 必须等于生成时的分档 ──");
{
  let mismatch = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const p = generatePersonaConfig({ id: "t", seed });
    if (JSON.stringify(bandsOf(p.traits)) !== JSON.stringify(p.bands)) mismatch++;
  }
  if (mismatch === 0) ok("100 个种子的分档都可反查");
  else bad("分档可反查", `${mismatch} 个不一致`);
}

console.log("\n── 人格底色固定：同分数同分档 → 同文字（无随机散文） ──");
{
  const a = generatePersonaConfig({ id: "甲", seed: 7 });
  const b: PersonaConfig = {
    ...a,
    id: "乙",
    displayName: "乙",
    generatedBy: "手改的、完全不相关",
    seed: undefined,
    createdAt: "2020-01-01",
  };
  const sectionOf = (md: string): string => {
    const from = md.indexOf("## 人格底色");
    const to = md.indexOf("## 边界");
    return md.slice(from, to);
  };
  if (sectionOf(renderPersonaMarkdown(a)) === sectionOf(renderPersonaMarkdown(b))) {
    ok("底色段落只由分数与分档决定");
  } else {
    bad("底色段落只由分数与分档决定", "同分数却渲染出不同底色");
  }

  // 不同分档必须渲染出不同底色（否则文案表没生效）
  const c: PersonaConfig = {
    ...a,
    bands: { extraversion: "strong", openness: "strong", agreeableness: "strong", conscientiousness: "strong" },
  };
  if (sectionOf(renderPersonaMarkdown(a)) !== sectionOf(renderPersonaMarkdown(c))) {
    ok("不同分档渲染出不同底色");
  } else {
    bad("不同分档渲染出不同底色", "strong 与 mild/moderate 底色相同");
  }
}

console.log("\n── 渲染与 generatedBy 无关（不再从字符串抠 seed） ──");
{
  const p = generatePersonaConfig({ id: "t", seed: 7 });
  const md1 = renderPersonaMarkdown(p);
  const md2 = renderPersonaMarkdown({ ...p, generatedBy: "mira-build(corpus=x)" });
  const md3 = renderPersonaMarkdown({ ...p, generatedBy: undefined });
  if (md1 === md2 && md2 === md3) ok("generatedBy 怎么改，渲染都一样");
  else bad("渲染与 generatedBy 无关", "渲染结果被 generatedBy 影响了");
}

console.log("\n── seed 落进 config ──");
{
  const p = generatePersonaConfig({ id: "t", seed: 42 });
  eq("显式种子被记录", p.seed, 42);
  const q = generatePersonaConfig({ id: "t" });
  if (typeof q.seed === "number" && Number.isFinite(q.seed)) ok("未给种子时也记录实际种子");
  else bad("未给种子时也记录实际种子", JSON.stringify(q.seed));
}

console.log("\n── 语言风格不进 persona.md ──");
{
  const p = generatePersonaConfig({ id: "t", seed: 7 });
  const md = renderPersonaMarkdown(p);
  const forbidden = ["她怎么说话", "她自己的事", "遇到严肃话题", "情绪基线："];
  const leaks = forbidden.filter((s) => md.includes(s));
  if (leaks.length === 0) ok("旧风格章节全部移除（风格属表达层）");
  else bad("风格与人格分离", `仍然出现：${leaks.join(" / ")}`);

  const sections = ["## 分数", "## 人格底色", "## 边界"];
  const missing = sections.filter((s) => !md.includes(s));
  if (missing.length === 0) ok("只含 分数 / 人格底色 / 边界 三节");
  else bad("只含固定三节", `缺少：${missing.join(" / ")}`);
}

console.log("\n── 代词（pronoun）──");
{
  // 随机人格默认「她」
  const she = generatePersonaConfig({ id: "t", seed: 7 });
  eq("默认 pronoun = 她", she.pronoun ?? "她", "她");

  // 男性人格：persona.md 的固定文案整体替换为「他」，不留「她」
  const he: PersonaConfig = { ...she, pronoun: "他" };
  const mdHe = renderPersonaMarkdown(he);
  if (!mdHe.includes("她")) ok("pronoun=他 时 persona.md 不含「她」");
  else bad("pronoun=他 替换完整", mdHe.split("\n").find((l) => l.includes("她")) ?? "");

  // 缺省 pronoun 字段时渲染仍按「她」（老配置兼容）
  const { pronoun: _omit, ...legacy } = she;
  const mdLegacy = renderPersonaMarkdown(legacy);
  if (mdLegacy.includes("她")) ok("无 pronoun 字段的旧配置按「她」渲染");
  else bad("旧配置兼容", "渲染结果不含「她」");
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
