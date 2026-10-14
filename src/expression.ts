/**
 * 表达层的模糊控制。
 *
 * ★ 核心想法（用户提出）：
 *   表达基准**不是规则，是概率**。规则产生 0% 或 100%，而**常数就是 AI 味本身**。
 *   真人所有行为都是中间值 —— 他追问，但只偶尔追问。
 *
 * ★ 为什么要在代码里采样，而不是在 prompt 里写"约 15%"：
 *   模型维持不住基准率，几轮之后必然漂成"总是"或"从不"。
 *   只有每轮真实采样、再把这一轮的倾向告诉模型，频率才守得住。
 *
 * 频率的来源是 prompts/expression.md（定性说明），
 * 这里是它**可执行、可调参**的版本。
 */

import type { Affect, PersonaConfig } from "./types.ts";

// ---------------------------------------------------------------- 可调参数

/** 基准频率。调这里就能整体改变她的"话密度"。 */
export const BASE_RATES = {
  /** 追问对方 */
  ask: 1 / 6,
  /** 主动开新话题 */
  newTopic: 1 / 10,
  /** 只回应一部分（忽略对方前面说的） */
  partial: 1 / 4,
  /** 回应对方的情绪 */
  empathize: 1 / 5,
} as const;

/** 追问的硬上限：连续问这么多轮之后强制闭嘴（防止连珠炮） */
const MAX_CONSECUTIVE_QUESTIONS = 2;

// ---------------------------------------------------------------- 类型

export type LengthBudget = "tiny" | "short" | "medium";

export interface TurnExpression {
  /** 这一轮发几条。★ 精确采样，不是区间 —— 区间会让模型每轮取同一个值 */
  messageCount: number;
  length: LengthBudget;
  ask: boolean;
  newTopic: boolean;
  partial: boolean;
  empathize: boolean;
  mustAnswer: boolean;
}

export interface ExpressionContext {
  persona: PersonaConfig;
  affect: Affect;
  energy: number;
  userText: string;
  /** 她最近连续问了几轮（含上一轮） */
  consecutiveQuestions: number;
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

// ---------------------------------------------------------------- 采样

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** 精力对"愿意多说"的影响 */
function energyFactor(energy: number): number {
  if (energy < 0.2) return 0.15;
  if (energy < 0.45) return 0.5;
  if (energy < 0.7) return 1.0;
  return 1.3;
}

export function sampleTurnExpression(context: ExpressionContext): TurnExpression {
  const { persona, affect, energy, userText, consecutiveQuestions, rng } = context;
  const { extraversion, agreeableness } = persona.traits;

  const withdrawal = affect.withdrawal;
  const moodDelta = affect.mood - affect.moodBaseline;
  const ef = energyFactor(energy);

  const negative = looksNegative(userText);
  const asked = looksLikeQuestion(userText);
  const longInput = userText.length > 40;

  // 人格对"主动程度"的乘数：外向高的人更爱开口
  const personalityGain = 0.6 + (extraversion / 100) * 0.8;

  // --- 追问 ---
  let askRate = BASE_RATES.ask * personalityGain;
  askRate *= ef;
  askRate *= 1 - withdrawal * 0.8;
  if (negative) askRate *= 1.6;
  if (longInput) askRate *= 1.3;
  if (affect.intimacy > 0.5) askRate *= 1.2;
  if (moodDelta < -0.15) askRate *= 0.6;
  // 连珠炮是 AI 味，硬压
  if (consecutiveQuestions >= MAX_CONSECUTIVE_QUESTIONS) askRate *= 0.08;

  // --- 主动开新话题 ---
  let newTopicRate = BASE_RATES.newTopic * (0.5 + extraversion / 100);
  newTopicRate *= ef;
  newTopicRate *= 1 - withdrawal;
  newTopicRate *= 0.5 + affect.intimacy; // 越熟越会起头
  if (negative) newTopicRate *= 0.3; // 对方难受时不要岔开
  if (asked) newTopicRate *= 0.2; // 对方在问，先答

  // --- 只回应一部分 ---
  let partialRate = BASE_RATES.partial;
  partialRate *= 1 + withdrawal * 0.6;
  if (energy < 0.45) partialRate *= 1.5;
  if (longInput) partialRate *= 0.6; // 对方认真讲了一段，别敷衍

  // --- 回应情绪 ---
  let empathizeRate = BASE_RATES.empathize * (0.5 + agreeableness / 100);
  empathizeRate *= negative ? 2.5 : 0.4;
  empathizeRate *= 1 - withdrawal * 0.5;
  if (energy < 0.3) empathizeRate *= 0.5;

  // --- 条数与长度 ---
  // ★ 精确采样。给区间等于没控制：模型会固定取同一个值，而**常数就是 AI 味**。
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
  if (longInput && energy > 0.45) messageCount = Math.min(3, messageCount + 1);

  let length: LengthBudget = "short";
  if (energy < 0.2) length = "tiny";
  else if (energy < 0.45) length = "short";
  else if (longInput || asked) length = rng() < 0.5 ? "medium" : "short";
  else length = rng() < 0.55 ? "short" : "tiny";

  // ★ 他问了问题，就要答到点子上。
  //   实测出现过一个词的回答（"我们上次聊到哪了" → "失眠"），
  //   那不是话少，那是没回答。
  if (asked && length === "tiny") length = "short";

  // 退缩很深的时候，一律压到最短
  if (withdrawal > 0.6) {
    messageCount = 1;
    length = "tiny";
    askRate = Math.min(askRate, 0.03);
    newTopicRate = Math.min(newTopicRate, 0.02);
  }

  return {
    messageCount,
    length,
    ask: rng() < clamp01(askRate),
    newTopic: rng() < clamp01(newTopicRate),
    partial: rng() < clamp01(partialRate),
    empathize: rng() < clamp01(empathizeRate),
    mustAnswer: asked,
  };
}

// ---------------------------------------------------------------- 注入

const LENGTH_TEXT: Record<LengthBudget, string> = {
  tiny: "很短。多数不超过 10 个字，可以有只有两三个字的",
  short: "短。多数 5–15 字",
  medium: "可以稍长一点，20–30 字。但不要写成一段",
};

/**
 * 把本轮采样结果变成给模型的倾向说明。
 *
 * 措辞注意：是"倾向"不是"命令"，而且要给模型留下不做的余地 ——
 * 否则它就变成新的规则，又回到常数。
 */
export function describeTurn(expression: TurnExpression): string {
  const lines = [
    "## 这一轮",
    "",
    `条数：${expression.messageCount} 条`,
    `长度：${LENGTH_TEXT[expression.length]}`,
  ];

  lines.push(
    expression.ask
      ? "追问：这轮可以问一个具体的问题（想问才问）"
      : "追问：这轮不用问问题",
  );

  if (expression.newTopic) {
    lines.push("新话题：可以起一个你自己的话头");
  }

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
    "（这是倾向，不是命令。如果你觉得不该这样，按你的判断来。）",
  );

  return lines.join("\n");
}
