/**
 * 参数化的行为模型。
 *
 * ★ 设计原则（用户要求）：
 *   "所有法条都是概率" —— 行为写成 0–1 的频率，不是禁令。
 *   每个行为有基准 p，情境用乘性系数调节，代码每轮真实采样。
 *
 * 与 src/expression.ts 的关系：
 *   expression.ts 是写死在代码里的调参；这里是**数据驱动**的同一套机制，
 *   每人一份 behavior.json。采样器复用 expression.ts 的启发式与 verbosity 漂移。
 */

import { logWarn } from "../shared/log.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { driftVerbosity, looksLikeQuestion, looksNegative } from "./expression.ts";
import { personaDir } from "../shared/paths.ts";
import { loadBehaviorFromRegistry } from "../shared/registry.ts";
import type { Affect } from "./types.ts";

// ---------------------------------------------------------------- 类型

export type ActName =
  | "silence"
  | "askQuestion"
  | "giveAdvice"
  | "summarizeUser"
  | "comfort"
  | "disagree"
  | "expressOwnFeeling"
  | "useEmoji"
  | "initiateTopic"
  | "bringOwnThing";

/** 条数的分布参数：幂律 × 指数截断，无硬上限（max 只是数值安全边界） */
export interface CountModel {
  _model?: string;
  alpha: number;
  cutoff: number;
  max: number;
}

export interface LengthSpec {
  median: number;
  sigma: number;
  min: number;
  /**
   * @deprecated 不再封顶。
   * 长度是一条概率分布，尾巴没有上限 —— 长回复靠的是低概率，不是一条硬线。
   * 字段保留只为兼容旧配置，代码里不再使用。
   */
  max?: number;
  /** 长尾概率 */
  tailP: number;
  /** 长尾基础倍数 */
  tailScale: number;
  /**
   * 用户输入长度对回复长度的弹性。
   *
   * ★ 要的是"用户说得越多，她回得越长"是一个**连续概率**，
   *   不是"超过 40 字就 ×1.25"这种阈值开关。
   *   实际倍率 = (用户字数 / userRefChars) ^ userElasticity，再夹到下面区间。
   *   0 = 完全无关；0.3~0.5 = 温和跟随；1 = 一比一。
   */
  userElasticity?: number;
  /** 参考长度：用户说这么多字时，倍率为 1 */
  userRefChars?: number;
  userFactorMin?: number;
  userFactorMax?: number;
}

export interface BehaviorSpec {
  schema: number;
  id: string;
  turn: {
    messageCount: CountModel;
    messageCountBySignal?: Record<string, CountModel | string>;
    /** 完全不打标点的消息比例 */
    barePunctuationRate?: number;
    sentenceChars: LengthSpec;
  };
  acts: Record<string, number>;
  modifiers: Record<string, Array<{ when: string; x: number }>>;
  bounds: Record<string, [number, number]>;
  lengthModifiers: Record<string, number>;
  /** 她反复用的词（真人会有口头禅，模型倾向于换着说法） */
  lexicon?: string[];
  /** 余念配置 */
  afterthought?: { attemptRate: number; maxLength: number };
  /**
   * 记忆 → 行为：记忆里持续出现某些主题时，对行为概率的乘数。
   * 作用在 modifiers 之后、bounds 之前；x 的 key 是 act 名或 "afterthought"。
   */
  memoryModifiers?: Array<{ topics: string[]; x: Record<string, number> }>;
}

export interface BehaviorContext {
  userText: string;
  energy: number;
  affect: Affect;
  consecutiveQuestions: number;
  verbosity: number;
  /**
   * 近期记忆事实的关键词集合 —— "记忆 → 行为"通道。
   * memoryModifiers 里命中的主题会乘到对应行为（或 afterthought）的概率上。
   */
  memoryTopics?: ReadonlySet<string>;
}

/**
 * 模型选择"这一轮不回"时只输出这个标记。
 *
 * ★ 回不回由模型判断，不是代码掷骰子（人类作者批注：
 *   「应当由 LLM 判定，该句是否可以『不回答』。某些话语是期待回应的。」）。
 *   代码只做两件事：把"可以不回"写进提示，以及认出这个标记。
 */
export const SILENCE_REPLY = "[[不回]]";

/** 识别模型输出的"不回"标记；容忍代码块、首尾空白与句末标点 */
export function isSilenceReply(raw: string): boolean {
  const t = raw
    .trim()
    .replace(/^```[a-zA-Z]*\s*/, "")
    .replace(/```$/, "")
    .trim()
    .replace(/[。.!！?？]+$/u, "");
  // 模型偶尔会换一种括号写法；只在整条内容就是这几个标记时才算不回
  return t === SILENCE_REPLY || t === "【不回】" || t === "（不回）" || t === "<不回>";
}

export interface TurnSample {
  /** 本轮触发的行为 */
  acts: Record<ActName, boolean>;
  /** 采样时实际使用的概率（已应用 modifiers 与 bounds），便于调试与验证 */
  probabilities: Record<ActName, number>;
  messageCount: number;
  sentenceChars: number;
  /** 更新后的 verbosity，调用方存回 */
  verbosity: number;
  /** 本轮命中的情境标签，便于排查 */
  signals: string[];
  /** 这一轮要不要完全不打标点 */
  barePunctuation: boolean;
}

// ---------------------------------------------------------------- 加载

/**
 * 缺省行为模型。
 *
 * ★ 为什么必须有默认值：
 *   new-persona.ts 生成的新人格不带 behavior.json，
 *   而 loadBehavior 原来直接抛 ENOENT —— 结果是**每个新生人格一启动就崩**。
 *   实测冒烟测试 26 项全红，根因就是这里。
 *
 *   这些数来自 v1 的 expression.ts 常量，是"老行为"的等价复刻。
 */
export function defaultBehavior(): BehaviorSpec {
  return {
    schema: 1,
    id: "default",
    turn: {
      // 条数是幂律模型（P(k) ∝ k^-α · e^(-k/κ)），不是离散表
      messageCount: { alpha: 1.8, cutoff: 12, max: 30 },
      sentenceChars: {
        median: 15,
        sigma: 0.45,
        min: 3,
        tailP: 0.06,
        tailScale: 2.4,
        userElasticity: 0.35,
        userRefChars: 15,
        userFactorMin: 0.4,
        userFactorMax: 4,
      },
      barePunctuationRate: 0.1,
    },
    acts: {
      silence: 0.1,
      askQuestion: 0.18,
      giveAdvice: 0.06,
      summarizeUser: 0.02,
      comfort: 0.55,
      disagree: 0.12,
      expressOwnFeeling: 0.25,
      useEmoji: 0.05,
      initiateTopic: 0.08,
      bringOwnThing: 0.22,
    },
    modifiers: {},
    bounds: {},
    lengthModifiers: {},
  };
}

export function loadBehavior(personaDir: string): BehaviorSpec {
  const path = join(personaDir, "behavior.json");
  if (!existsSync(path)) return defaultBehavior();
  try {
    return JSON.parse(readFileSync(path, "utf8")) as BehaviorSpec;
  } catch (error) {
    logWarn("behavior/loadBehavior", error);
    // 文件坏了也不该让人格无法启动
    return defaultBehavior();
  }
}

/**
 * 按人格 id 加载行为模型 —— **注册表（数据库）优先，文件兜底**。
 * 与 loadPersona 同一原则：行为也是数据，运行时以库为准。
 */
export function loadBehaviorForPersona(personaId: string): BehaviorSpec {
  const fromDb = loadBehaviorFromRegistry(personaId);
  if (fromDb) return fromDb;
  return loadBehavior(personaDir(personaId));
}

// ---------------------------------------------------------------- 情境判定

/** 把当前情境算成一组布尔标签，供 modifiers 的 when 引用 */
export function computeSignals(ctx: BehaviorContext): Set<string> {
  const { userText, energy, affect } = ctx;
  const text = userText;

  const signals = new Set<string>();

  if (looksNegative(text)) signals.add("userNegative");
  if (/难过|想哭|崩溃|撑不住|难受|委屈|孤独|没意思/.test(text)) signals.add("userSad");
  if (looksLikeQuestion(text)) signals.add("userAsked");
  if (text.length > 40) signals.add("userInputLong");
  // 你说的是一句招呼或一个语气词时，她不该长篇大论
  if (text.trim().length < 8) signals.add("userInputTiny");
  if (/你说呢|我是不是|我该不该|你觉得我|我这样对吗|是不是我/.test(text)) {
    signals.add("userAsksValidation");
  }
  if (/怎么办|该怎么|给点建议|你说我要|帮我想/.test(text)) {
    signals.add("userExplicitAsk");
  }
  if (energy < 0.2) signals.add("energyLt20");
  if (energy < 0.3) signals.add("energyLt30");
  if (energy < 0.45) signals.add("energyLt45");
  if (affect.withdrawal > 0.6) signals.add("withdrawalGt60");
  if (affect.intimacy > 0.5) signals.add("intimacyGt50");
  if (ctx.consecutiveQuestions >= 2) signals.add("consecutiveQGe2");

  return signals;
}

// ---------------------------------------------------------------- 采样

/**
 * p' = clamp(p × Π(命中的乘数), bounds)。
 *
 * ★ 不只 acts 用它：余念的 attemptRate 也走这一套（key 是 "afterthought"），
 *   这样"行为概率随状态实时变"对**所有**概率一视同仁，没有例外。
 *   extra：记忆命中（memoryModifiers）给出的额外乘数，和 modifiers 一视同仁。
 */
export function applyModifiers(
  base: number,
  rules: ReadonlyArray<{ when: string; x: number }> | undefined,
  signals: ReadonlySet<string>,
  bounds: [number, number] | undefined,
  extra = 1,
): number {
  let p = base * extra;
  for (const rule of rules ?? []) {
    if (signals.has(rule.when)) p *= rule.x;
  }
  const [lo, hi] = bounds ?? [0, 1];
  return Math.min(hi, Math.max(lo, p));
}

/**
 * 记忆命中给出的乘数表：对每个行为（或 afterthought），
 * 把所有 topics 命中 memoryTopics 的规则乘起来。
 */
export function memoryMultipliers(
  spec: BehaviorSpec,
  memoryTopics: ReadonlySet<string> | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!memoryTopics || memoryTopics.size === 0) return out;
  for (const rule of spec.memoryModifiers ?? []) {
    if (!rule.topics.some((t) => memoryTopics.has(t))) continue;
    for (const [key, x] of Object.entries(rule.x)) {
      out[key] = (out[key] ?? 1) * x;
    }
  }
  return out;
}

/**
 * 从幂律 + 指数截断分布采样条数。
 *
 * P(k) ∝ k^-alpha · exp(-k/cutoff)，k ∈ [1, max]
 * 归一化后累积成 CDF，二分查找。
 */
export function sampleCount(model: CountModel, rng: () => number): number {
  const { alpha, cutoff, max } = model;
  const weights: number[] = [];
  let total = 0;
  for (let k = 1; k <= max; k++) {
    const w = Math.pow(k, -alpha) * Math.exp(-k / cutoff);
    weights.push(w);
    total += w;
  }
  let roll = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    roll -= weights[i] ?? 0;
    if (roll <= 0) return i + 1;
  }
  return max;
}

/** 标准正态（Box–Muller） */
function gaussian(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function sampleTurn(
  spec: BehaviorSpec,
  ctx: BehaviorContext,
  rng: () => number,
): TurnSample {
  const signals = computeSignals(ctx);

  // ★ 记忆 → 行为：memoryTopics 命中的主题，给对应行为的概率乘系数。
  //   和状态信号（modifiers）叠加，最后统一夹 bounds —— 三条输入一条公式。
  const memoryX = memoryMultipliers(spec, ctx.memoryTopics);

  // --- 每个 act 独立采样 ---
  const acts = {} as Record<ActName, boolean>;
  const probabilities = {} as Record<ActName, number>;
  for (const [name, base] of Object.entries(spec.acts)) {
    if (name.startsWith("_")) continue;
    const act = name as ActName;
    const p = applyModifiers(
      base,
      spec.modifiers[name],
      signals,
      spec.bounds[name],
      memoryX[name],
    );
    probabilities[act] = p;
    acts[act] = rng() < p;
  }

  // --- 沉默：只作为给模型的倾向，不再由代码直接吞掉整轮 ---
  // ★ 人类作者批注：回不回应当由 LLM 判断（某些话语是期待回应的）。
  //   代码这里只保留环境变量钩子，用来验证"沉默时也不能丢抽取"。
  //   acts.silence 仍按状态采样，renderDirective 会把它当成"此刻不太想接"的提示。
  if (process.env["PYGMALION_FORCE_SILENCE"] === "1") {
    return {
      acts,
      probabilities,
      messageCount: 0,
      sentenceChars: 0,
      verbosity: ctx.verbosity,
      signals: [...signals],
      barePunctuation: false,
    };
  }

  // --- 条数：情境覆盖优先，幂律分布 ---
  let countModel = spec.turn.messageCount;
  for (const [signal, model] of Object.entries(
    spec.turn.messageCountBySignal ?? {},
  )) {
    if (signal.startsWith("_")) continue;
    if (signals.has(signal) && typeof model === "object") {
      countModel = model;
      break;
    }
  }
  let messageCount = sampleCount(countModel, rng);

  // --- 单句字数：对数正态 ---
  const len = spec.turn.sentenceChars;
  let median = len.median;
  for (const [when, factor] of Object.entries(spec.lengthModifiers)) {
    if (when.startsWith("_")) continue;
    if (signals.has(when)) median *= factor;
  }
  // ★ 用户说得越多，她回得越长的概率越高。
  //   连续函数，不是阈值：短一句自然短回，长一段才可能长回。
  const userChars = ctx.userText.trim().length;
  const refChars = Math.max(1, len.userRefChars ?? 15);
  const elasticity = len.userElasticity ?? 0.35;
  const rawFactor = Math.pow(Math.max(userChars, 1) / refChars, elasticity);
  const userFactor = Math.min(
    len.userFactorMax ?? 4,
    Math.max(len.userFactorMin ?? 0.4, rawFactor),
  );
  median *= userFactor;

  let chars = Math.round(median * Math.exp(len.sigma * gaussian(rng)));

  // ★ 幂律尾巴：没有上限，只是越长概率越低。
  //   u 均匀 → u^-0.5 是 α=2 的帕累托，长尾衰减慢于指数，
  //   所以"很长"不是被禁止的，而是低概率事件。
  if (rng() < len.tailP) {
    const u = Math.max(rng(), 1e-6);
    chars = Math.round(chars * len.tailScale * Math.pow(u, -0.5));
  }

  chars = Math.max(len.min, chars);

  // 单句很长时，一条说完更自然
  if (chars >= 55) messageCount = 1;

  // --- verbosity 漂移（复用已有实现，让长度成簇） ---
  const verbosity = driftVerbosity(
    ctx.verbosity,
    {
      userTextLength: ctx.userText.length,
      recentAvgChars: chars,
      energy: ctx.energy,
      moodDelta: ctx.affect.mood - ctx.affect.moodBaseline,
      withdrawal: ctx.affect.withdrawal,
    },
    rng,
  );

  return {
    acts,
    probabilities,
    messageCount,
    sentenceChars: chars,
    verbosity,
    signals: [...signals],
    barePunctuation:
      ctx.userText.trim().length > 0 &&
      rng() < (spec.turn.barePunctuationRate ?? 0),
  };
}

// ---------------------------------------------------------------- 渲染

function pct(p: number): string {
  return `${(p * 100).toFixed(0)}%`;
}

/**
 * 长度指令。
 *
 * ★ 关键修正：以前写「单句长度：目标 67 字」，模型会试图说一个 67 字的长句 ——
 *   中文里没人这么说话，所以它干脆压回十几字。
 *   真人写 60 字是"三个短句放在同一条里"，不是"一个 60 字的句子"。
 *   所以这里要同时给出**总长度**和**句子数**。
 */
function sentenceGuide(chars: number, messageCount: number): string {
  const multi = messageCount > 1;
  const suffix = multi
    ? `（${messageCount} 条里至少有一条是这个长度，其余可以短）`
    : "（写在同一条里，不要拆成多条发）";

  if (chars >= 45 && messageCount > 1) {
    const sentences = Math.max(3, Math.round(chars / 20));
    return [
      `发 ${messageCount} 条：第一条只要几个字（应一声），第二条写 ${chars} 字，`,
      `由 ${sentences} 句组成，把话说完。`,
    ].join("\n");
  }

  if (chars >= 45) {
    const sentences = Math.max(3, Math.round(chars / 20));
    return [
      `这一条写 ${chars} 字，由 ${sentences} 句组成：`,
      `① 一句判断 ② 一个具体观察 ③ 一句收口`,
      `三层连在一起写，不要加序号。${suffix}`,
    ].join("\n");
  }

  if (chars <= 20) {
    return `这一条写 ${chars} 字，一两句话${suffix}。`;
  }
  const sentences = Math.max(2, Math.round(chars / 20));
  return `这一条写 ${chars} 字，由 ${sentences} 句组成${suffix}。`;
}

/**
 * 把采样结果渲染成给模型的指令。
 *
 * ★ 两件事分开：
 *   - "是什么样的人" → persona.md（散文）
 *   - "这一轮怎么做" → 这里（数字算出来的）
 */
export function renderDirective(sample: TurnSample, spec?: BehaviorSpec): string {
  const chars = sample.sentenceChars;

  const lines = [
    "## 这一轮",
    "",
    `条数：${sample.messageCount} 条`,
    sentenceGuide(chars, sample.messageCount),
  ];

  const on: string[] = [];
  const off: string[] = [];

  const label: Record<ActName, string> = {
    silence: "不回复",
    askQuestion: "问一个具体的问题",
    giveAdvice: "给建议",
    summarizeUser: "总结他说的话",
    comfort: "安慰他 / 说这件事很难",
    disagree: "表明你不同意",
    expressOwnFeeling: "说一点你自己的感受",
    useEmoji: "可以带个表情",
    initiateTopic: "起一个新话头",
    bringOwnThing: "把你自己的某件事带进对话（不是在回应他）",
  };

  for (const [name, value] of Object.entries(sample.acts)) {
    // 沉默不再由代码决定，也不写进"本轮不必" —— 否则会变成"必须回"。
    if (name === "silence") continue;
    (value ? on : off).push(label[name as ActName]);
  }

  if (on.length > 0) lines.push(`本轮倾向：${on.join("；")}`);
  if (off.length > 0) lines.push(`本轮不必：${off.join("；")}`);

  lines.push(
    "",
    "## 回不回",
    "",
    "回不回由你判断，不是必须回。",
    "他提问、求助、说自己在难受，或者明显在等你回应的时候，必须回。",
    "如果他只是「嗯」「哦」「好」这类语气词、或者像在自言自语，你可以不回。",
    `如果决定这一轮不回：只输出 ${SILENCE_REPLY}，不要写别的话，也不要解释。`,
  );
  if (sample.acts.silence) {
    lines.push("（你此刻也不太想接，但这条该不该回，还是由你看完他的话来定。）");
  }

  if ((spec?.lexicon?.length ?? 0) > 0) {
    lines.push(
      "",
      `# 你的口头禅`,
      "",
      `你反复用这几个词，不换说法：${spec!.lexicon!.join("、")}`,
      `真人会一直用同样的词，不会为了显得有文化就换同义词。**允许重复。**`,
    );
  }

  lines.push(
    "",
    "（按这个来。除非当场明显不合适，否则不要偏离。）",
    "（长度是硬指标：明显短于目标会显得敷衍。）",
  );

  return lines.join("\n");
}

/**
 * 群聊的额外指令。
 *
 * ★ 是否"与自己有关"由模型读内容判断；@ 自己的处理规则写在提示里，
 *   不在代码里做关键词匹配 —— 代码只提供上下文、表达欲数值和沉默标记。
 */
export function renderGroupDirective(input: {
  expression: number;
  selfName?: string;
  members?: readonly string[];
}): string {
  const value = Math.max(0, Math.min(1, input.expression));
  const lines = [
    "## 群聊",
    "",
    "这是多人群聊，不是一对一。群里每条新消息都会送到你面前；先判断它是否与你有关：",
    "- 有人 @ 你：一定与你有关，应该回。",
    "- 没 @ 你：看内容是不是在跟你说话、问你、提到你相关的事，或者你确实有话想接；别人之间与你无关的闲话，可以不回。",
    `- 你现在的表达欲是 ${value.toFixed(2)}（0 最低，1 最高）。最近说得越多，表达欲越低；越低越倾向不接话，把话让给别人。`,
    `- 不回时只输出 ${SILENCE_REPLY}，不要解释。`,
  ];
  if (input.selfName) lines.push("", `你在群里的名字是「${input.selfName}」。`);
  if (input.members && input.members.length > 0) {
    lines.push(`群里还有：${input.members.join("、")}。`);
  }
  return lines.join("\n");
}

/** 调试用：把概率表压成一行 */
export function summarizeProbabilities(sample: TurnSample): string {
  return Object.entries(sample.probabilities)
    .map(([k, v]) => `${k}=${pct(v)}`)
    .join(" ");
}
