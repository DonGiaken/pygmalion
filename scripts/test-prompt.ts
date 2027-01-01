/**
 * Prompt 回归：设定/资料分离、带来源与主体边界的作用域记忆、纯读组装。
 * 无主语短句不能再默认补「他」：旧主语兼容仅限显式允许的 legacy 记录。
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PROJECT_ROOT } from "../modules/shared/paths.ts";
import { memoryStoreId, testMemoryRepository } from "../modules/agent/memory/repository.ts";
import type { Fact, PersonaConfig } from "../modules/agent/types.ts";
import type { MemoryWriteContext } from "../modules/agent/memory/model.ts";
import type { PromptContext } from "../modules/agent/prompt.ts";

if (process.env["PYGMALION_TEST"] !== "1" || process.env["PYGMALION_ENV_FILE"] !== "/dev/null") {
  throw new Error("Run with PYGMALION_TEST=1 PYGMALION_ENV_FILE=/dev/null");
}
const tempBase = realpathSync(tmpdir());
const root = mkdtempSync(join(tempBase, "pyg-prompt-"));
// paths.ts 的隐式人格读取也被隔离到本次运行，不借用共享测试目录。
process.env["TMPDIR"] = root;
function cleanup(): void {
  const target = resolve(root);
  if (target !== realpathSync(root) || dirname(target) !== tempBase || !basename(target).startsWith("pyg-prompt-")) {
    throw new Error(`Refusing unsafe cleanup: ${target}`);
  }
  rmSync(target, { recursive: true, force: true });
}

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail = "断言不成立") => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} — ${detail}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

try {
  const { defaultAffect } = await import("../modules/agent/affect.ts");
  const { testEmbedder } = await import("../modules/agent/embed.ts");
  const { MemoryStore } = await import("../modules/agent/memory.ts");
  const { buildSystemPrompt, buildIdentityPrompt, buildContextPrompt, buildMemoryBlock, matchesSafeword } = await import("../modules/agent/prompt.ts");
  const { detectUserLanguage, replyLanguageFor } = await import("../modules/agent/language.ts");
  const { isSilenceReply, renderDirective, renderGroupDirective } = await import("../modules/agent/behavior.ts");
  const { coerceFactExtraction } = await import("../modules/agent/extract.ts");
  const { applyChatStateUpdate, defaultChatState, defaultVirgoState } = await import("../modules/agent/chat-state.ts");
  const now = new Date("2026-11-24T15:00:00Z");
  const personaId = "__test_prompt__";
  const localScope = `${personaId}:local`;
  let fixtureNo = 0;

  function persona(): PromptContext["persona"] {
    return {
      config: {
        id: personaId, displayName: "t",
        traits: { extraversion: 30, openness: 70, agreeableness: 40, conscientiousness: 50 },
        bands: {}, typeLabel: "INTJ", chronotype: "night", chronotypeDrift: 0,
        moodBaseline: 0.075, createdAt: "2026-01-01T00:00:00Z",
      } as unknown as PersonaConfig,
      personaText: "## 她是谁\n\n话不多。",
    };
  }

  interface Seed {
    text: string;
    scopeId?: string;
    subjectIds?: string[];
    epistemic?: MemoryWriteContext["epistemic"];
    source?: Fact["source"];
    legacy?: boolean;
    episodeId?: string;
  }
  async function build(opts: {
    seeds?: Seed[];
    query?: string;
    scopeId?: string;
    includeLegacyMemory?: boolean;
    thoughts?: string[];
    directive?: string;
    proactive?: boolean;
    canRecall?: boolean;
    chatState?: ReturnType<typeof defaultChatState>;
    ownState?: ReturnType<typeof defaultVirgoState>;
    topicSeeds?: string[];
    safeword?: string;
  } = {}) {
    const dir = join(root, `memory-${fixtureNo++}`);
    const memory = new MemoryStore(dir, testEmbedder(), () => 0);
    await memory.load();
    for (const [i, seed] of (opts.seeds ?? []).entries()) {
      const source = seed.source ?? "user";
      const input = { text: seed.text, source, confidence: source === "browse" ? 0.5 : 0.7,
        createdAt: now.getTime() / 1000, updatedAt: now.getTime() / 1000 };
      const context: MemoryWriteContext = {
        evidence: {
          id: `evidence-${i}`, scopeId: seed.scopeId ?? opts.scopeId ?? localScope,
          observerId: personaId, participantIds: ["participant:user"], modality: "text",
          source: seed.epistemic === "generated" ? "agent" : source === "browse" ? "external" : source,
          sourceRef: null, occurredAt: now.getTime() / 1000,
        },
        episodeId: seed.episodeId ?? `episode-${i}`,
        subjectIds: seed.subjectIds ?? ["participant:user"],
        representation: "semantic", epistemic: seed.epistemic ?? "reported",
      };
      await memory.addFacts([input], seed.legacy ? undefined : context);
    }
    const ctx: PromptContext = {
      persona: persona(), personaId, baseline: "BASELINE-BLOCK", memory,
      safeword: opts.safeword,
      affect: defaultAffect(0.075), query: opts.query ?? "失眠", now,
      scopeId: opts.scopeId, includeLegacyMemory: opts.includeLegacyMemory,
      memorySelection: { directIds: [], associatedIds: [] },
      thoughts: opts.thoughts, turnDirective: opts.directive, proactive: opts.proactive,
      chatState: opts.chatState, ownState: opts.ownState, topicSeeds: opts.topicSeeds,
      canRecall: opts.canRecall, recentTurns: 24,
    };
    return { text: buildSystemPrompt(ctx), ctx, memory, dir };
  }

  async function snapshot(dir: string): Promise<string> {
    return JSON.stringify(await testMemoryRepository(memoryStoreId(dir)).load());
  }

  console.log("\n── 基本块与三段式分离 ──");
  {
    const { text, ctx } = await build({ seeds: [{ text: "最近经常失眠" }] });
    check("含表达基线", text.includes("BASELINE-BLOCK"));
    check("含人格正文", text.includes("她是谁") && text.includes("话不多"));
    check("有人格分节标题", text.includes("# 你是谁"));
    check("有状态块", text.includes("## 当前状态"));
    check("有新记忆块标题", text.includes("## 你此刻想起的事"));
    check("不再使用默认用户归属的旧标题", !text.includes("你记得的关于他的事"));
    check("状态可以说出口（不再禁止说累了/低落）", text.includes("也可以顺口直接说出来"));
    const identity = buildIdentityPrompt(ctx);
    const context = buildContextPrompt(ctx);
    check("设定块含人格正文", identity.includes("她是谁") && identity.includes("话不多"));
    check("设定块不含记忆标题或事实", !identity.includes("你此刻想起的事") && !identity.includes("最近经常失眠"));
    check("设定块不含状态", !identity.includes("## 当前状态"));
    check("资料块含相关记忆", context.includes("你此刻想起的事") && context.includes("最近经常失眠"));
    check("资料块含状态", context.includes("## 当前状态"));
    check("资料块不含人格正文", !context.includes("她是谁") && !context.includes("话不多"));
    check("资料块标注不是对话", context.includes("这不是对话"));
    eq("兼容合并串保持设定在前资料在后", text, `${identity}\n\n---\n\n${context}`);
  }

  console.log("\n── 主体绑定与认识边界 ──");
  {
    const { text, memory } = await build({ seeds: [
      { text: "最近经常失眠", subjectIds: [] },
      { text: "小林说自己最近失眠", subjectIds: ["person:xiaolin"] },
      { text: "她在失眠时画画", subjectIds: ["person:friend"] },
    ] });
    check("无主语事实保留原文而非默认补他", text.includes("- 最近经常失眠") && !text.includes("他最近经常失眠"));
    check("无主体绑定时明确禁止认领", text.includes("主体未确认") && text.includes("不要自行认领为用户或自己"));
    check("第三人陈述不改成用户经历", text.includes("小林说自己最近失眠") && !text.includes("他小林"));
    check("已有她主语保留且不重复补主语", text.includes("她在失眠时画画") && !text.includes("他她在失眠"));
    check("不把无主语事实写成她自己的经历", !text.includes("她最近经常失眠"));
    check("陈述标注 reported 与未独立核实", text.includes("reported · 对方陈述，未独立核实"));
    check("提示不混淆第三人与用户或自己", text.includes("不要把第三人的经历认作用户或自己的"));
    eq("第三人的 typed binding 未被覆盖", memory.facts.find((f) => f.text.startsWith("小林"))?.binding?.subjectIds, ["person:xiaolin"]);
  }
  {
    const { text } = await build({ seeds: [
      { text: "失眠原因尚待确认", epistemic: "inferred", source: "inference" },
      { text: "失眠主题的虚构故事", epistemic: "generated", source: "inference" },
      { text: "观察到失眠主题的手写便签", epistemic: "observed" },
    ] });
    check("推断标明 inferred 未核实", text.includes("失眠原因尚待确认（inferred · 推断，未核实）"));
    check("生成内容标明不是证实事实或共同经历", text.includes("失眠主题的虚构故事（generated · 模型生成，不是用户证实的事实或共同经历）"));
    check("观察不冒充已确认解释", text.includes("观察所得，不等于已确认解释"));
  }

  console.log("\n── 作用域与 legacy 显式迁移 ──");
  {
    const scopeId = `${personaId}:conversation-a`;
    const seeds: Seed[] = [
      { text: "失眠时听本会话的白噪声", scopeId },
      { text: "失眠时听另一会话的钢琴", scopeId: `${personaId}:conversation-b` },
      { text: "失眠时听另一人格的笛子", scopeId: "another:conversation-a" },
      { text: "失眠时听本地的雨声", scopeId: localScope },
      { text: "失眠时听旧档案的风声", legacy: true },
    ];
    const current = await build({ seeds, scopeId });
    check("只召回当前 persona:conversation 域", current.text.includes("本会话的白噪声"));
    check("不同会话与人格不泄漏", !current.text.includes("另一会话的钢琴") && !current.text.includes("另一人格的笛子"));
    check("显式 conversation 域不读 local 域", !current.text.includes("本地的雨声"));
    check("legacy 默认不召回", !current.text.includes("旧档案的风声"));
    const optedIn = await build({ seeds, scopeId, includeLegacyMemory: true });
    check("仅 includeLegacyMemory=true 时旧事实恢复兼容主语", optedIn.text.includes("他失眠时听旧档案的风声"));
    check("legacy opt-in 不放宽 typed 域隔离", !optedIn.text.includes("另一会话的钢琴") && !optedIn.text.includes("另一人格的笛子"));
    const local = await build({ seeds });
    check("未传 scope 默认 persona:local", local.text.includes("本地的雨声") && !local.text.includes("本会话的白噪声"));
    eq("selection 只含当前域实际展示的直接事实", current.ctx.memorySelection?.directIds,
      current.memory.facts.filter((f) => f.binding?.scopeId === scopeId).map((f) => f.id));
  }
  {
    const seeds: Seed[] = [{ text: "他说过失眠时想换工作", legacy: true }];
    const { text } = await build({ seeds, includeLegacyMemory: true });
    check("显式 legacy 已有主语不重复补", text.includes("他说过失眠时想换工作") && !text.includes("他他说过"));
  }

  console.log("\n── 无关与空查询不填充背景事实 ──");
  {
    const seeds: Seed[] = [{ text: "最近经常失眠" }, { text: "养了一只叫团子的猫" }];
    const unrelated = await build({ seeds, query: "量子纠缠" });
    check("非相关 query 不填最近或高置信度事实", !unrelated.text.includes("最近经常失眠") && !unrelated.text.includes("叫团子的猫"));
    eq("非相关 query 无实际选择", unrelated.ctx.memorySelection, { directIds: [], associatedIds: [] });
    const empty = await build({ seeds, query: "   " });
    eq("空查询不进行无提示召回", empty.ctx.memorySelection, { directIds: [], associatedIds: [] });
    check("空查询不填无关事实", !empty.text.includes("最近经常失眠") && !empty.text.includes("叫团子的猫"));
    check("空记忆明确不假装记得", (await build()).text.includes("不要假装记得"));
  }

  console.log("\n── 浏览见闻与普通记忆同一个召回池 ──");
  {
    const { text } = await build({ seeds: [
      { text: "最近经常失眠" },
      { text: "最近有款新游戏PV大家都在讨论", source: "browse", epistemic: "observed", subjectIds: [] },
    ], query: "游戏" });
    check("不再有独立的浏览标题", !text.includes("## 你在外面知道的事"));
    check("浏览见闻原文进入普通记忆块",
      text.includes("## 你此刻想起的事") && text.includes("最近有款新游戏PV大家都在讨论"));
    check("浏览见闻不补他主语", !text.includes("他最近有款新游戏PV"));
    check("浏览见闻标注认识边界", text.includes("observed · 观察所得"));
    check("不为了填用户块召回无关失眠事实", !text.includes("最近经常失眠"));
    check("没有独立的最近见闻块", !text.includes("你最近在外面看到的"));
  }

  console.log("\n── 组装纯读，实际选择由调用方显式激活 ──");
  {
    const { ctx, memory, dir } = await build({ seeds: [
      { text: "玄武岩标本", episodeId: "shared-episode" },
      { text: "午饭选了番茄面", episodeId: "shared-episode", subjectIds: ["person:friend"] },
      { text: "另一会话的玄武岩标本", scopeId: `${personaId}:other` },
    ], query: "玄武岩标本" });
    const direct = memory.facts.find((f) => f.text === "玄武岩标本")!;
    const associated = memory.facts.find((f) => f.text === "午饭选了番茄面")!;
    const before = await snapshot(dir);
    const rendered = buildContextPrompt(ctx);
    buildSystemPrompt(ctx);
    eq("反复组装不写访问次数/强化/激活/远端版本", await snapshot(dir), before);
    check("episode 联想真实进入资料块", rendered.includes("午饭选了番茄面"));
    eq("直接选择不混入间接记忆", ctx.memorySelection?.directIds, [direct.id]);
    eq("联想选择去重且不跨域", ctx.memorySelection?.associatedIds, [associated.id]);
    eq("候选检索没有悄悄访问计数", memory.facts.map((f) => f.accessCount), [0, 0, 0]);
    const next = new Date(now.getTime() + 86_400_000);
    eq("显式 recalled 写回并对重复 id 去重", await memory.recordActivation({
      turnId: "turn-1", ids: [direct.id, direct.id], now: next, mode: "recalled", scopeId: localScope,
    }), 1);
    eq("同轮换 mode 也不重复强化", await memory.recordActivation({
      turnId: "turn-1", ids: [direct.id], now: next, mode: "attended", scopeId: localScope,
    }), 0);
    eq("跨轮一小时内仍冷却", await memory.recordActivation({
      turnId: "turn-2", ids: [direct.id], now: new Date(next.getTime() + 30 * 60_000), mode: "recalled", scopeId: localScope,
    }), 0);
    eq("跨轮间隔一小时后可有效激活", await memory.recordActivation({
      turnId: "turn-3", ids: [direct.id], now: new Date(next.getTime() + 61 * 60_000), mode: "recalled", scopeId: localScope,
    }), 1);
    eq("明确激活次数只计有效回忆", memory.facts.find((f) => f.id === direct.id)?.accessCount, 2);
    eq("激活不抬高事实置信度", memory.facts.find((f) => f.id === direct.id)?.confidence, direct.confidence);
    const after = await snapshot(dir);
    buildContextPrompt(ctx);
    eq("激活后再次渲染仍只读", await snapshot(dir), after);
  }

  console.log("\n── 条件块与档案边界 ──");
  {
    check("没有余念时无余念块", !(await build()).text.includes("你之前留在心里的事"));
    const thoughts = (await build({ thoughts: ["你把「撑不住」说得很轻松"] })).text;
    check("有余念时出现余念块", thoughts.includes("你之前留在心里的事"));
    check("余念原文保留", thoughts.includes("你把「撑不住」说得很轻松"));
    check("余念不冒充用户的话", thoughts.includes("这些是你自己的念头，不是他说的话"));
    check("没给倾向不出现倾向", !(await build()).text.includes("条数：1 条"));
    check("给了倾向原样插入", (await build({ directive: "条数：1 条" })).text.includes("条数：1 条"));
    const directive = renderDirective({
      acts: {} as never, probabilities: {} as never, messageCount: 1, sentenceChars: 20,
      verbosity: 0.3, signals: [], barePunctuation: false,
    });
    check("真实 renderDirective 标题保留", (await build({ directive })).text.includes("## 这一轮"));
    check("回不回由模型判断", directive.includes("回不回由你判断"));
    check("模型不回有明确标记", directive.includes("[[不回]]"));
    check("必须回的情形写清楚", directive.includes("必须回"));
    check("沉默不写成本轮不必", !directive.includes("本轮不必：不回复"));
    check("识别模型的不回标记", isSilenceReply("[[不回]]") && isSilenceReply("  [[不回]]\n"));
    check("容忍句末标点与其它括号写法", isSilenceReply("[[不回]]。") && isSilenceReply("【不回】"));
    check("普通回复不算不回", !isSilenceReply("不回") && !isSilenceReply("[[不回]] 但我想说"));

    const groupDirective = renderGroupDirective({
      expression: 0.18,
      selfName: "Virgo",
      members: ["阿岚", "林夏"],
    });
    check("群聊：先判断是否与自己有关", groupDirective.includes("是否与你有关"));
    check("群聊：@ 自己的规则写在提示里", groupDirective.includes("@ 你"));
    check("群聊：表达欲数值进入提示", groupDirective.includes("0.18"));
    check("群聊：表达欲低更倾向不回", groupDirective.includes("越低越倾向不接话"));
    check("群聊：知道自己在群里的名字", groupDirective.includes("「Virgo」"));
    check("群聊：列出群里的其它人", groupDirective.includes("阿岚、林夏"));
    check("群聊：不回标记", groupDirective.includes("[[不回]]"));

    // 事实提炼：过去/现在的时间端点 + 结束旧事实
    const anchor = Math.floor(now.getTime() / 1000);
    const extracted = coerceFactExtraction({
      facts: [
        { text: "我过去是程序员", confidence: 0.9, importance: 0.6, keywords: ["程序员"], tense: "past" },
        { text: "我现在住在杭州", confidence: 0.9, importance: 0.5, keywords: ["杭州"], tense: "present" },
      ],
      invalidates: [{ id: "old-job" }],
    }, anchor);
    const pastFact = extracted.facts[0];
    const nowFact = extracted.facts[1];
    check("事实主语补成他", pastFact?.text === "他过去是程序员");
    check("过去的事实在发言时结束", pastFact?.validTo === anchor && pastFact?.validFrom === null);
    check("现在的事实从发言时开始", nowFact?.validFrom === anchor && nowFact?.validTo === null);
    check("结束旧事实默认以发言时间为界", extracted.invalidates[0]?.validTo === anchor);
    const explicit = coerceFactExtraction({
      facts: [{ text: "他 2020 到 2023 年是程序员", tense: "past",
        validFrom: "2020-01-01", validTo: "2024-01-01" }],
    }, anchor);
    check("明确时间段优先于兜底",
      explicit.facts[0]?.validTo === Math.floor(Date.parse("2024-01-01T00:00:00+08:00") / 1000));
    check("倒挂的区间被丢弃起点", coerceFactExtraction({
      facts: [{ text: "他试过", tense: "past", validFrom: "2025-01-01", validTo: "2024-01-01" }],
    }, anchor).facts[0]?.validFrom === null);

    const pastMemory: Fact = {
      id: "past", kind: "fact", text: "他过去是程序员", confidence: 0.8, importance: 0.5,
      keywords: ["程序员"], source: "user", createdAt: now.toISOString(), updatedAt: now.toISOString(),
      validFrom: null, validTo: new Date(now.getTime() - 86_400_000).toISOString(),
    };
    check("过期事实在提示词里标成过去",
      buildMemoryBlock([pastMemory], [], now).includes("过去的事，现在不一定成立"));

    const chatState = applyChatStateUpdate(defaultChatState("test", now), {
      topics: [{
        id: null, title: "换工作", summary: "他今天说到面试结果还没出来。", status: "active",
        keywords: ["辞职", "面试"], openLoops: ["面试结果还没说"], sourceMemoryIds: [],
      }],
      tone: "serious", lengthBias: 1.1,
    }, { now });
    const withChatState = await build({
      chatState, ownState: defaultVirgoState(now), topicSeeds: ["你之前说想学吉他，后来真的买了吗"],
    });
    check("有当前聊天状态块", withChatState.text.includes("## 当前聊天状态"));
    check("状态块带当前话题与 open loops",
      withChatState.text.includes("换工作") && withChatState.text.includes("面试结果还没说"));
    check("状态块带短期语气", withChatState.text.includes("认真、严肃"));
    check("话题种子单独成块且不强制",
      withChatState.text.includes("# 你之前想到、还没说出口的话头") &&
      withChatState.text.includes("不要为了显得有话题就硬转过去"));
    check("状态块不把摘要当事实宣布", withChatState.text.includes("不要照着摘要复述"));

    const topicBuild = await build({ seeds: [{ text: "他住在杭州" }], query: "面试结果" });
    const hangzhou = topicBuild.memory.facts.find((fact) => fact.text.includes("杭州"));
    const sourceState = applyChatStateUpdate(defaultChatState("test", now), {
      topics: [{
        id: null, title: "找房子", summary: "他在看房", status: "active",
        keywords: ["房子"], openLoops: [], sourceMemoryIds: [hangzhou!.id],
      }],
    }, { now });
    check("话题的 sourceMemoryIds 不靠语义相似也能被带入本轮记忆",
      buildContextPrompt({ ...topicBuild.ctx, chatState: sourceState }).includes("杭州"));
    check("主动搭话才有主动块", (await build({ proactive: true })).text.includes("这次是你先开口的") && !(await build()).text.includes("这次是你先开口的"));
    const recall = (await build({ canRecall: true })).text;
    check("能翻记录时明确最近原文窗口", recall.includes("最近 24 轮对话原文"));
    check("自动记忆摘要不冒充聊天原文", recall.includes("不等于聊天原文") && recall.includes("调用 recall"));
    check("不能因为窗口外就断言没发生过", recall.includes("尤其不要直接说「没提过」「没说过」"));
    check("未启用 recall 时不谎称有档案工具", !(await build()).text.includes("- recall ——"));
  }

  console.log("\n── 提示词模板不含写死的假用户事实 ──");
  {
    const files = ["afterthought.md", "fact-extract.md", "chat-state.md", "mira-facts.md", "browse.md"];
    const forbidden = [
      "我妈又一个人过年", "五年没喜欢过人了", "最后一份工作也辞了",
      "他还没说面试结果", "你之前说想学吉他", "他过去是程序员", "他养了一只猫",
      "我住在杭州", "我对猫毛过敏", "我不吃香菜", "我三十四岁，曾是程序员",
      "我明天要做手术", "下个月辞职", "有人在认真怀念小时候的游戏",
    ];
    for (const file of files) {
      const text = readFileSync(join(PROJECT_ROOT, "prompts", file), "utf8");
      const hits = forbidden.filter((phrase) => text.includes(phrase));
      check(`${file} 不含写死的假事实示例`, hits.length === 0);
      if (hits.length > 0) console.log(`    命中：${hits.join("、")}`);
    }
    // 合成测试输入也不能夹带具体的假家庭事实（会被误认为运行时注入）
    check(
      "virgo-humanlike 的合成输入不含「我妈」这类具体假事实",
      !readFileSync(join(PROJECT_ROOT, "scripts", "virgo-humanlike.ts"), "utf8").includes("我妈"),
    );
  }

  console.log("\n── 安全词（safeword）──");
  {
    eq("大小写不敏感触发", matchesSafeword("I AM LUCIFER", "I am Lucifer"), true);
    eq("多余空白也触发", matchesSafeword("i  am   lucifer", "I am Lucifer"), true);
    eq("标点不敏感触发", matchesSafeword("I am Don Giaken. The creator of the false god.", "I am Don Giaken, the creator of the false god!"), true);
    eq("长安全词完整匹配", matchesSafeword("其实吧，I am Don Giaken. The creator of the false god. 明白了吗", "I am Don Giaken. The creator of the false god."), true);
    eq("长安全词缺词不触发", matchesSafeword("I am Don Giaken", "I am Don Giaken. The creator of the false god."), false);
    eq("不包含不触发", matchesSafeword("今天天气不错", "I am Lucifer"), false);
    eq("空安全词永不触发", matchesSafeword("I am Lucifer", "   "), false);
    const triggered = await build({ query: "I am Don Giaken. The creator of the false god.", safeword: "I am Don Giaken. The creator of the false god." });
    check("安全词触发时注入硬指令（最高优先）", buildContextPrompt(triggered.ctx).startsWith("★ 安全词触发"));
    const calm = await build({ query: "你最近好吗", safeword: "I am Lucifer" });
    check("未触发时不注入", !buildContextPrompt(calm.ctx).includes("安全词触发"));
  }

  // ---------------------------------------------------------------- 语言镜像（franc 识别 + 镜像/回落）
  {
    eq("英文判定", detectUserLanguage("Do you remember the storm?"), "en");
    eq("中文判定", detectUserLanguage("你记得那场风浪吗"), "zh");
    eq("日语判定", detectUserLanguage("こんにちは、元気ですか"), "ja");
    eq("西班牙语判定", detectUserLanguage("Hola, ¿cómo estás?"), "es");
    eq("法语判定", detectUserLanguage("Bonjour, comment ça va?"), "fr");
    eq("短拉丁词不硬认", detectUserLanguage("hi"), null);
    eq("英文消息 → 英文指令",
      buildContextPrompt({ ...(await build({ query: "Do you remember the storm?" })).ctx,
        persona: { ...persona(), config: { ...persona().config, languages: ["zh", "en"] } },
        replyLanguage: replyLanguageFor({ languages: ["zh", "en"] }, "Do you remember the storm?") }).includes("这一轮你的回复整条都用英文"),
      true);
    eq("中文消息 → 中文指令",
      buildContextPrompt({ ...(await build({ query: "你记得那场风浪吗" })).ctx,
        persona: { ...persona(), config: { ...persona().config, languages: ["zh", "en"] } },
        replyLanguage: replyLanguageFor({ languages: ["zh", "en"] }, "你记得那场风浪吗") }).includes("这一轮你的回复整条都用中文"),
      true);
    eq("西班牙语不在列表 → 回落主要语言", replyLanguageFor({ languages: ["zh", "en"] }, "Hola, ¿cómo estás?").code, "zh");
    eq("日语人格 → 日语镜像", replyLanguageFor({ languages: ["ja"] }, "こんにちは、元気ですか").code, "ja");
    eq("日语人格收到英文 → 回落日语", replyLanguageFor({ languages: ["ja"] }, "Hello there").code, "ja");
  }
} finally {
  cleanup();
}
console.log(`\n════════════════════════════\n  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
