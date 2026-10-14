/**
 * 表达层的模糊控制。
 *
 * ★ 核心想法（用户提出）：
 *   表达基准**不是规则，是概率**。规则产生 0% 或 100%，而**常数就是 AI 味本身**。
 *
 * ★ 为什么要在代码里采样，而不是在 prompt 里写"约 15%"：
 *   模型维持不住基准率，几轮之后必然漂成"总是"或"从不"。
 *
 * ★ 长度模型（v0.3 重做）：
 *   用户指出两件事：
 *     1. 限制过于严苛 —— 旧实现只有 tiny/short/medium，
 *        上限 20–30 字，**"长句"根本不可达**（而文档里写着"很少：50 字以上"）
 *     2. 应该是"正常情况大概率不超过 N 字，但这个概率在聊天进行中会浮动"
 *
 *   所以长度不再是分档，而是一个**会漂移的潜变量 verbosity**：
 *     - AR(1) 过程，有动量 —— 聊开了会连着几句都长，气氛冷了会连着都短
 *     - 受对方消息长度、最近热度、精力、情绪、退缩调节
 *     - 映射到单句字数中心，并带**罕见长尾**
 */

import type { Affect, PersonaConfig } from "./types.ts";

// ---------------------------------------------------------------- 可调参数

/** 基准频率。调这里能整体改变她的"话密度"。 */
export const BASE_RATES = {
  ask: 1 / 6,
  newTopic: 1 / 10,
  partial: 1 / 4,
  empathize: 1 / 5,
} as const;

/** 连续追问的硬上限 */
const MAX_CONSECUTIVE_QUESTIONS = 2;

/** 单句字数模型 */
const SENTENCE = {
  /** verbosity = 0 时的单句字数中心 */
  minCenter: 3,
  /** verbosity = 1 时的单句字数中心 */
  maxCenter: 55,
  /**
   * 映射曲线的弯曲程度（>1 表示下凸）。
   *
   * ★ 用线性映射时 p50 会到 24 字 —— 太长，连"嗯""在吗"都出不来。
   *   真人聊天是**重尾**的：绝大多数很短，偶尔很长。
   *   下凸曲线让小话量真的短，只有话多时才明显拉长。
   */
  centerCurve: 1.8,
  /**
   * 长尾 —— 这就是"偶尔会出现更长的句子"。
   *
   * ★ 关键：长尾必须由话量驱动（话多的时候才容易一口气写一大段），
   *   而不是纯随机。纯随机会变成噪声源，反而把长度序列的自相关拉低。
   *   实现：verbosity 低于 tailFloor 时完全不触发，之上线性上升。
   */
  tailFloor: 0.28,
  tailSlope: 0.75,
  tailScale: 2.4,
} as const;

/**
 * verbosity 的漂移速度。
 * 越小越黏（动量越强、越像"这段时间话多/话少"）；
 * 越大越接近每轮独立（越像随机，越机械）。
 */
const VERBOSITY_ALPHA = 0.10;

/**
 * 慢速随机游走的步长。
 *
 * ★ 这是"聊天进行中，这个概率会浮动"的真正来源。
 *   只靠每轮信号驱动是不够的 —— 诊断显示那样 verbosity 的 sd 只有 0.057，
 *   引起的字数波动（±2 字）和每轮噪声（±2 字）一样大，
 *   结果长度序列的自相关被压到 0.10，"聊开了话变多"根本看不出来。
 *   随机游走会累积，撑起足够大的方差，且天然自相关。
 */
const VERBOSITY_WALK = 0.18;

/** 每轮的白色噪声（别太大，否则淹没信号） */
const VERBOSITY_NOISE = 0.03;

// ---------------------------------------------------------------- 类型

export interface TurnExpression {
  /** 这一轮发几条 */
  messageCount: number;
  /** 单句目标字数 —— **软目标，不是上限** */
  sentenceChars: number;
  ask: boolean;
  newTopic: boolean;
  partial: boolean;
  empathize: boolean;
  mustAnswer: boolean;
  /** 更新后的 verbosity，调用方要存回会话状态 */
  verbosity: number;
}

export interface ExpressionContext {
  persona: PersonaConfig;
  affect: Affect;
  energy: number;
  userText: string;
  consecutiveQuestions: number;
  /** 上一轮的 verbosity（会话级，会漂移） */
  verbosity: number;
  /** 最近几轮她自己的平均单句字数，用来算"热络度" */
  recentAvgChars: number;
  rng: () => number;
}

// ---------------------------------------------------------------- 文本判别

const NEGATIVE_HINTS =
  /难过|难受|烦|累死|崩溃|抑郁|焦虑|失眠|睡不着|不想活|没意思|失败了|被拒|分手|失业|吵|生气|委屈|孤单|孤独|想哭|撑不住/;

const QUESTION_HINTS = /[?？]|吗[。！~]?$|呢[。！~]?$|什么|怎么|为什么|为啥|哪[个里儿]|谁|多少|是不是|有没有|好不好/;

export function looksLikeQuestion(text: string): boolean {
  return QUESTION_HINTS.test(text.trim());
}

export function looksNegative(text: string): boolean {
  return NEGATIVE_HINTS.test(text);
}

// ---------------------------------------------------------------- 工具

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function energyFactor(energy: number): number {
  if (energy < 0.2) return 0.15;
  if (energy < 0.45) return 0.5;
  if (energy < 0.7) return 1.0;
  return 1.3;
}

// ---------------------------------------------------------------- 话量潜变量

export interface VerbotistySignals {
  userTextLength: number;
  recentAvgChars: number;
  energy: number;
  moodDelta: number;
  withdrawal: number;
}

/**
 * verbosity 的漂移。
 *
 * ★ 这是"在聊天进行后概率会浮动"的实现：AR(1) 过程，
 *   上一轮的值占大头，向目标缓慢靠拢，再叠一点噪声。
 *   结果就是**成簇** —— 聊开了连着几句都长，气氛冷了连着都短。
 *   如果每轮独立采样，长度序列会没有自相关，那反而不像人。
 */
export function driftVerbosity(
  previous: number,
  signals: VerbotistySignals,
  rng: () => number,
): number {
  const inputBoost = Math.min(1, signals.userTextLength / 80);
  const warmth = Math.min(1, signals.recentAvgChars / 40);
  const emotion = Math.min(1, Math.abs(signals.moodDelta) * 2);

  const target = clamp01(
    0.28 + // 基线
      0.34 * inputBoost + // 他写得多，她也愿意多说
      0.20 * (warmth - 0.5) + // 最近本来就长
      0.14 * (signals.energy - 0.5) + // 精力
      0.10 * emotion - // 情绪起伏会让人多说
      0.40 * signals.withdrawal, // 退缩压倒一切
  );

  // 慢速游走（累积，撑起方差）+ 白噪声（每轮抖动）
  const walk = (rng() - 0.5) * VERBOSITY_WALK;
  const noise = (rng() - 0.5) * VERBOSITY_NOISE;

  return clamp01(
    previous * (1 - VERBOSITY_ALPHA) +
      target * VERBOSITY_ALPHA +
      walk +
      noise,
  );
}

/**
 * 单句字数：中心随 verbosity 上升，并带罕见长尾。
 *
 * ★ 乘性噪声刻意压小（0.8–1.2）。噪声一大，verbosity 的信号就被淹没，
 *   长度序列的自相关会掉到接近 0 —— 那"聊开了话变多"就消失了。
 */
function sampleSentenceChars(verbosity: number, rng: () => number): number {
  const curved = Math.pow(verbosity, SENTENCE.centerCurve);
  const center =
    SENTENCE.minCenter + curved * (SENTENCE.maxCenter - SENTENCE.minCenter);
  let chars = Math.round(center * (0.8 + rng() * 0.4));

  // 话多才容易突然写一大段 —— 与 verbosity 正相关，而不是独立噪声
  const tailChance = Math.max(
    0,
    (verbosity - SENTENCE.tailFloor) * SENTENCE.tailSlope,
  );
  if (rng() < tailChance) chars = Math.round(chars * SENTENCE.tailScale);

  return Math.max(3, chars);
}

// ---------------------------------------------------------------- 采样

export function sampleTurnExpression(context: ExpressionContext): TurnExpression {
  const {
    persona,
    affect,
    energy,
    userText,
    consecutiveQuestions,
    rng,
  } = context;
  const { extraversion, agreeableness } = persona.traits;

  const withdrawal = affect.withdrawal;
  const moodDelta = affect.mood - affect.moodBaseline;
  const ef = energyFactor(energy);

  const negative = looksNegative(userText);
  const asked = looksLikeQuestion(userText);
  const longInput = userText.length > 40;

  const personalityGain = 0.6 + (extraversion / 100) * 0.8;

  // --- 话量潜变量先漂移一步 ---
  const verbosity = driftVerbosity(
    context.verbosity,
    {
      userTextLength: userText.length,
      recentAvgChars: context.recentAvgChars,
      energy,
      moodDelta,
      withdrawal,
    },
    rng,
  );

  // --- 追问 ---
  let askRate = BASE_RATES.ask * personalityGain;
  askRate *= ef;
  askRate *= 1 - withdrawal * 0.8;
  if (negative) askRate *= 1.6;
  if (longInput) askRate *= 1.3;
  if (affect.intimacy > 0.5) askRate *= 1.2;
  if (moodDelta < -0.15) askRate *= 0.6;
  if (consecutiveQuestions >= MAX_CONSECUTIVE_QUESTIONS) askRate *= 0.08;

  // --- 主动开新话题 ---
  let newTopicRate = BASE_RATES.newTopic * (0.5 + extraversion / 100);
  newTopicRate *= ef;
  newTopicRate *= 1 - withdrawal;
  newTopicRate *= 0.5 + affect.intimacy;
  if (negative) newTopicRate *= 0.3;
  if (asked) newTopicRate *= 0.2;

  // --- 只回应一部分 ---
  let partialRate = BASE_RATES.partial;
  partialRate *= 1 + withdrawal * 0.6;
  if (energy < 0.45) partialRate *= 1.5;
  if (longInput) partialRate *= 0.6;

  // --- 回应情绪 ---
  let empathizeRate = BASE_RATES.empathize * (0.5 + agreeableness / 100);
  empathizeRate *= negative ? 2.5 : 0.4;
  empathizeRate *= 1 - withdrawal * 0.5;
  if (energy < 0.3) empathizeRate *= 0.5;

  // --- 单句字数 ---
  let sentenceChars = sampleSentenceChars(verbosity, rng);

  // 他问问题：不能只丢一个词
  if (asked) sentenceChars = Math.max(sentenceChars, 12);

  // --- 条数 ---
  const countRoll = rng();
  let messageCount: number;
  if (energy < 0.3) {
    messageCount = 1;
  } else if (energy < 0.5) {
    messageCount = countRoll < 0.7 ? 1 : 2;
  } else if (countRoll < 0.4) {
    messageCount = 1;
  } else if (countRoll < 0.8) {
    messageCount = 2;
  } else {
    messageCount = 3;
  }

  // 单句很长的时候，一条说完更自然（一口气把话说完，不再拆）
  if (sentenceChars >= 55) messageCount = 1;
  if (longInput && energy > 0.45 && sentenceChars < 55) {
    messageCount = Math.min(3, messageCount + 1);
  }

  // 退缩很深：压到最短
  if (withdrawal > 0.6) {
    messageCount = 1;
    sentenceChars = Math.min(sentenceChars, 8);
    askRate = Math.min(askRate, 0.03);
    newTopicRate = Math.min(newTopicRate, 0.02);
  }

  return {
    messageCount,
    sentenceChars,
    ask: rng() < clamp01(askRate),
    newTopic: rng() < clamp01(newTopicRate),
    partial: rng() < clamp01(partialRate),
    empathize: rng() < clamp01(empathizeRate),
    mustAnswer: asked,
    verbosity,
  };
}

// ---------------------------------------------------------------- 注入

/** 把单句字数目标说成人话 */
export function describeSentenceChars(chars: number): string {
  const lo = Math.round(chars * 0.6);
  const hi = Math.round(chars * 1.3);

  if (chars <= 8) return "很短，多数不超过 10 个字（可以只有两三个字）";
  if (chars <= 16) return `短，单句大概 ${lo}–${hi} 字`;
  if (chars <= 32) return `正常，单句大概 ${lo}–${hi} 字`;
  if (chars <= 60) return `可以长一点，单句大概 ${lo}–${hi} 字，说到说完为止`;
  return `这轮可以写得长，单句到 ${lo}–${hi} 字都行 —— 有话说就说清楚，不用压着`;
}

/**
 * 把本轮采样结果变成给模型的倾向说明。
 *
 * 措辞是"倾向"不是"命令"，并且留了不照做的余地 ——
 * 否则它又变成新的规则，回到常数。
 */
export function describeTurn(expression: TurnExpression): string {
  const lines = [
    "## 这一轮",
    "",
    `条数：${expression.messageCount} 条`,
    `长度：${describeSentenceChars(expression.sentenceChars)}`,
  ];

  lines.push(
    expression.ask
      ? "追问：这轮可以问一个具体的问题（想问才问）"
      : "追问：这轮不用问问题",
  );

  if (expression.newTopic) lines.push("新话题：可以起一个你自己的话头");

  if (expression.partial) {
    lines.push("回应：可以只接他最后一句，不用面面俱到");
  }

  if (expression.empathize) {
    lines.push("他情绪不太好，可以回应一下 —— 但别用'我理解你'这种话");
  }

  if (expression.mustAnswer) {
    lines.push(
      "★ 他问了你问题，这轮必须回答，而且要答到点子上。",
      "  答得短可以，但不能只丢一个词或者一句不相关的话 —— 那不是话少，是没回答。",
      "  如果问的是「我们上次聊到哪了」这类关于对话本身的问题，",
      "  要凭**你们实际说过的话**回答，不要从记忆清单里挑一条。",
    );
  }

  lines.push(
    "",
    "（长度是软目标，不是上限。真需要多说的时候，写长一点没关系。）",
    "（这是倾向，不是命令。如果你觉得不该这样，按你的判断来。）",
  );

  return lines.join("\n");
}
