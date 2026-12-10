/**
 * 上下文组装器的单元测试。
 *
 * ★ 为什么补：
 *   prompt.ts 有 261 行，组装"她这一轮看到的全部内容"——
 *   人格、记忆、状态、余念、表达倾向。冒烟测试只用 grep 检查了几段
 *   字符串是否出现，没有验证**顺序、条件、以及那条真实发生过的 bug**。
 *
 * 那个 bug：抽取出来的事实是无主语短句（"最近经常失眠"），
 * 直接列给模型会被读成她自己的事 —— 实测她说过"我失眠快一周了"。
 * 修法是给事实补主语。这里必须有回归守卫。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultAffect } from "../src/affect.ts";
import { MemoryStore } from "../src/memory.ts";
import type { PersonaConfig } from "../src/types.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };

// ★ 单元测试走本地兜底 embedder：测试模式（生产里兜底已被禁——不写脏向量）
process.env["PYGMALION_TEST"] = "1";

// 直接调私有函数不现实，用「组装后看结果」的方式测。
const { buildSystemPrompt, buildIdentityPrompt, buildContextPrompt } =
  await import("../src/prompt.ts");

function persona(): { config: PersonaConfig; personaText: string } {
  return {
    config: {
      id: "t",
      displayName: "t",
      traits: { extraversion: 30, openness: 70, agreeableness: 40, conscientiousness: 50 },
      bands: {},
      typeLabel: "INTJ",
      chronotype: "night",
      chronotypeDrift: 0,
      moodBaseline: 0.075,
      createdAt: "2026-01-01T00:00:00Z",
    } as unknown as PersonaConfig,
    personaText: "## 她是谁\n\n话不多。",
  };
}

function build(opts: {
  facts?: string[];
  browseFacts?: string[];
  query?: string;
  thoughts?: string[];
  directive?: string;
  proactive?: boolean;
}): { text: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pyg-prompt-"));
  const mem = new MemoryStore(dir);
  mem.load();
  if (opts.facts && opts.facts.length > 0) {
    mem.addFacts(opts.facts.map((text) => ({ text })));
  }
  if (opts.browseFacts && opts.browseFacts.length > 0) {
    mem.addFacts(
      opts.browseFacts.map((text) => ({ text, confidence: 0.5, source: "browse" as const })),
    );
  }
  const ctx = {
    persona: persona(),
    personaId: "__test_nonexistent__",
    baseline: "BASELINE-BLOCK",
    memory: mem,
    affect: defaultAffect(0.075),
    query: opts.query ?? "睡不着",
    now: new Date("2026-11-24T15:00:00Z"),
    turnDirective: opts.directive,
    thoughts: opts.thoughts,
    proactive: opts.proactive,
  };
  const text = buildSystemPrompt(ctx);
  return { text, dir };
}

/** 三段式：分别组装设定块与资料块（docs/agent-architecture.md 的守卫） */
function buildSplit(opts: {
  facts?: string[];
  query?: string;
}): { identity: string; context: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pyg-prompt-"));
  const mem = new MemoryStore(dir);
  mem.load();
  if (opts.facts && opts.facts.length > 0) {
    mem.addFacts(opts.facts.map((text) => ({ text })));
  }
  const ctx = {
    persona: persona(),
    personaId: "__test_nonexistent__",
    baseline: "BASELINE-BLOCK",
    memory: mem,
    affect: defaultAffect(0.075),
    query: opts.query ?? "睡不着",
    now: new Date("2026-11-24T15:00:00Z"),
  };
  return { identity: buildIdentityPrompt(ctx), context: buildContextPrompt(ctx), dir };
}

// ---------------------------------------------------------------- 基本块

console.log("\n── 基本块 ──");
{
  const { text, dir } = build({});
  if (text.includes("BASELINE-BLOCK")) ok("含表达基线");
  else bad("含表达基线", "没找到");

  if (text.includes("她是谁") && text.includes("话不多")) ok("含人格正文");
  else bad("含人格正文", "没找到");

  if (text.includes("# 你是谁")) ok("有人格分节标题");
  else bad("有人格分节标题", "没找到");

  if (text.includes("## 当前状态")) ok("有状态块");
  else bad("有状态块", "没找到");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 记忆归属

console.log("\n── 记忆归属（真实发生过的 bug）──");
{
  const { text, dir } = build({ facts: ["最近经常失眠", "养了一只叫团子的猫"] });

  if (text.includes("他最近经常失眠")) ok("无主语事实被补上「他」");
  else bad("无主语事实被补上「他」", "没找到「他最近经常失眠」");

  if (text.includes("他养了一只叫团子的猫")) ok("第二条也补了主语");
  else bad("第二条也补了主语", "没找到");

  // 反向：不能出现"她最近经常失眠"这种归属错乱
  if (!/她最近经常失眠/.test(text)) ok("没有把她自己写进事实");
  else bad("没有把她自己写进事实", "出现了「她最近经常失眠」");

  if (text.includes("你记得的关于他的事")) ok("有记忆块标题");
  else bad("有记忆块标题", "没找到");
  rmSync(dir, { recursive: true, force: true });
}

{
  // 已经有主语的不能重复补
  const { text, dir } = build({ facts: ["他说过想换工作"] });
  if (text.includes("他说过想换工作")) ok("已有主语不重复补");
  else bad("已有主语不重复补", "没找到原文");
  if (!text.includes("他他说过")) ok("没有出现「他他」");
  else bad("没有出现「他他」", "重复补了主语");
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 记忆为空时说清楚 ──");
{
  const { text, dir } = build({});
  if (text.includes("还不多") || text.includes("不要假装记得")) ok("空记忆有明确说明");
  else bad("空记忆有明确说明", "没找到");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 条件块

console.log("\n── 条件块：给了才出现 ──");
{
  const base = build({});
  if (!base.text.includes("你之前留在心里的事")) ok("没有余念时不出现余念块");
  else bad("没有余念时不出现余念块", "出现了");
  rmSync(base.dir, { recursive: true, force: true });

  const withThoughts = build({ thoughts: ["你把「撑不住」说得很轻松"] });
  if (withThoughts.text.includes("你之前留在心里的事")) ok("有余念时出现余念块");
  else bad("有余念时出现余念块", "没出现");
  if (withThoughts.text.includes("你把「撑不住」说得很轻松")) ok("余念原文在块里");
  else bad("余念原文在块里", "没找到");
  rmSync(withThoughts.dir, { recursive: true, force: true });

  // 注意：turnDirective 是原样插入的 —— 标题（"## 这一轮"）由
  // renderDirective 自己带。测试里传裸字符串，所以断言内容而不是标题。
  const noDir = build({});
  if (!noDir.text.includes("条数：1 条")) ok("没给倾向时不出现倾向");
  else bad("没给倾向时不出现倾向", "出现了");
  rmSync(noDir.dir, { recursive: true, force: true });

  const withDir = build({ directive: "条数：1 条" });
  if (withDir.text.includes("条数：1 条")) ok("给了倾向时原样插入");
  else bad("给了倾向时原样插入", "没出现");
  rmSync(withDir.dir, { recursive: true, force: true });

  // 真·renderDirective 的输出也应该被原样带进去
  const { renderDirective } = await import("../src/behavior.ts");
  const real = renderDirective({
    acts: {} as never,
    probabilities: {} as never,
    messageCount: 1,
    sentenceChars: 20,
    verbosity: 0.3,
    signals: [],
    barePunctuation: false,
  });
  const withReal = build({ directive: real });
  if (withReal.text.includes("## 这一轮")) ok("renderDirective 的标题被保留");
  else bad("renderDirective 的标题被保留", "没找到");
  rmSync(withReal.dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 不伪装

console.log("\n── 人格边界（文档原则）──");
{
  const { text, dir } = build({});
  // 文档要求：不声称生理状态，用行为体现
  if (text.includes("不要声称自己困了") || text.includes("不声称")) ok("有「不声称生理状态」的约束");
  else bad("有「不声称生理状态」的约束", "没找到");
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 三段式分离（agent-architecture 铁律）──");
{
  const { identity, context, dir } = buildSplit({ facts: ["最近经常失眠", "养了一只叫团子的猫"] });

  // 设定块：有人格，但没有记忆和状态
  if (identity.includes("她是谁") && identity.includes("话不多")) ok("设定块含人格正文");
  else bad("设定块含人格正文", "没找到");
  if (!identity.includes("你记得的关于他的事")) ok("设定块不含记忆");
  else bad("设定块不含记忆", "记忆混进了设定块");
  if (!identity.includes("## 当前状态")) ok("设定块不含状态");
  else bad("设定块不含状态", "状态混进了设定块");

  // 资料块：有记忆和状态，但没有人格正文
  if (context.includes("你记得的关于他的事")) ok("资料块含记忆");
  else bad("资料块含记忆", "没找到");
  if (context.includes("## 当前状态")) ok("资料块含状态");
  else bad("资料块含状态", "没找到");
  if (!context.includes("她是谁") && !context.includes("话不多")) ok("资料块不含人格正文");
  else bad("资料块不含人格正文", "人格混进了资料块");
  if (context.includes("这不是对话")) ok("资料块标注了「不是对话」");
  else bad("资料块标注了「不是对话」", "没找到标注");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 浏览见闻

console.log("\n── 浏览见闻与「关于他的事」分开渲染（2026-12 用户拍板）──");
{
  const { text, dir } = build({
    facts: ["最近经常失眠"],
    browseFacts: ["最近有款新游戏PV大家都在讨论"],
    query: "游戏",
  });

  // 浏览见闻在自己的块里，**不补「他」主语**
  if (text.includes("## 你在外面知道的事")) ok("有浏览见闻块标题");
  else bad("有浏览见闻块标题", "没找到");

  if (text.includes("最近有款新游戏PV大家都在讨论")) ok("浏览见闻原文进入资料块");
  else bad("浏览见闻原文进入资料块", "没找到");

  if (!text.includes("他最近有款新游戏PV")) ok("浏览见闻没有被补「他」主语");
  else bad("浏览见闻没有被补「他」主语", "被误补成他的事");

  // 用户事实仍在自己的块里补主语，两者不混
  if (text.includes("他最近经常失眠")) ok("用户事实照常补主语");
  else bad("用户事实照常补主语", "没找到");

  // 浏览见闻块明确标注"不是关于他"
  if (text.includes("不是关于他")) ok("浏览见闻块标注「不是关于他」");
  else bad("浏览见闻块标注「不是关于他」", "没找到");
  rmSync(dir, { recursive: true, force: true });
}

{
  // 没有浏览见闻时不出现该块
  const { text, dir } = build({ facts: ["最近经常失眠"], query: "睡不着" });
  if (!text.includes("## 你在外面知道的事")) ok("没有浏览见闻时不出现该块");
  else bad("没有浏览见闻时不出现该块", "出现了");
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
