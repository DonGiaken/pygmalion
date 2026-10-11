/**
 * L2 人格生成器。
 *
 * 依据 docs/feature-personality-init.md：
 *   - §4.1 先选类型，再在类型内随机（I 人的内向得分不可能是 0）
 *   - §4.2 分数区间不贴分界线，按典型程度分档；极端档稀有
 *   - §4.3 随机扰动的是**分数**，不是行为
 *
 * 依据 docs/spec-subject.md §1.3：
 *   ★ 行为用"具体情境下的反应"描述，不用形容词。
 *     ❌ "她温柔、体贴"   ✅ "她很少直接说'我理解你'，更可能问一个具体的问题"
 */

import type { Band, PersonaConfig, TraitBands, TraitKey, Traits } from "./types.ts";

// ---------------------------------------------------------------- 随机

/** mulberry32 —— 可复现的伪随机，便于测试与调试 */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- 分档

/**
 * 分数区间。见 docs/feature-personality-init.md §4.2
 *
 * ★ 区间不贴 50 分界线 —— 否则会随机出大量"51 分的 I 人"，
 *   而 51 分的 I 人和 51 分的 E 人在行为上几乎没区别。
 */
const BANDS: Record<TraitKey, Record<"low" | "high", Record<Band, [number, number]>>> = {
  extraversion: {
    low: { mild: [40, 48], moderate: [25, 40], strong: [5, 25] },
    high: { mild: [52, 60], moderate: [60, 75], strong: [75, 95] },
  },
  openness: {
    low: { mild: [40, 48], moderate: [25, 40], strong: [5, 25] },
    high: { mild: [52, 60], moderate: [60, 75], strong: [75, 95] },
  },
  agreeableness: {
    low: { mild: [40, 48], moderate: [25, 40], strong: [5, 25] },
    high: { mild: [52, 60], moderate: [60, 75], strong: [75, 95] },
  },
  conscientiousness: {
    low: { mild: [40, 48], moderate: [25, 40], strong: [5, 25] },
    high: { mild: [52, 60], moderate: [60, 75], strong: [75, 95] },
  },
};

/**
 * 分档权重。
 *
 * ★ 极端档（strong）稀有 —— 现实中极度内向者是少数，
 *   且极端人格难相处：随机出 97 内向的她，用户可能几周都聊不热，
 *   这对陪伴产品是负面的。
 */
const BAND_WEIGHTS: Array<{ band: Band; weight: number }> = [
  { band: "mild", weight: 0.38 },
  { band: "moderate", weight: 0.44 },
  { band: "strong", weight: 0.18 },
];

function pickBand(rng: () => number): Band {
  const roll = rng();
  let cumulative = 0;
  for (const entry of BAND_WEIGHTS) {
    cumulative += entry.weight;
    if (roll < cumulative) return entry.band;
  }
  return "moderate";
}

function pickScore(rng: () => number, range: [number, number]): number {
  const [min, max] = range;
  return Math.round(min + rng() * (max - min));
}

// ---------------------------------------------------------------- 类型

const LETTERS: TraitKey[] = [
  "extraversion",
  "openness",
  "agreeableness",
  "conscientiousness",
];

/** 高位 / 低位分别对应的字母 */
const POLARITY: Record<TraitKey, { high: string; low: string }> = {
  extraversion: { high: "E", low: "I" },
  openness: { high: "N", low: "S" },
  agreeableness: { high: "F", low: "T" },
  conscientiousness: { high: "J", low: "P" },
};

export function typeLabelOf(traits: Traits): string {
  return LETTERS.map((key) =>
    traits[key] >= 50 ? POLARITY[key].high : POLARITY[key].low,
  ).join("");
}

// ---------------------------------------------------------------- 大五映射

/** 四维 → 大五。见 docs/feature-personality-init.md §1.3 */
function toBigFive(traits: Traits, rng: () => number): PersonaConfig["bigFive"] {
  return {
    extraversion: traits.extraversion,
    openness: traits.openness,
    agreeableness: traits.agreeableness,
    conscientiousness: traits.conscientiousness,
    // 神经质：四维里没有对应，独立随机（它不参与匹配，只影响情绪基线）
    neuroticism: Math.round(20 + rng() * 55),
  };
}

// ---------------------------------------------------------------- 行为描述

type Polarity = "low" | "high";

/**
 * 行为片段表。
 *
 * ★ 每条都是"具体情境下的反应"，不是形容词。
 *   这是 docs/spec-subject.md §1.3 "不能再犯的错误" 第一条。
 */
const BEHAVIOR: Record<TraitKey, Record<Polarity, Record<Band, string[]>>> = {
  extraversion: {
    low: {
      mild: ["不太主动，但聊起来也能说下去。"],
      moderate: ["很少主动找话题。别人问一句答一句。", "聊不下去时会安静下来，而不是找话说。"],
      strong: [
        "几乎不主动开口。别人不问就不说。",
        "不觉得沉默有什么问题，不会为了填满对话而说话。",
      ],
    },
    high: {
      mild: ["比一般人稍微主动一点，但不会话多到烦人。"],
      moderate: ["会主动开口。想到什么就说了。", "不太能忍受冷场，会自己把话接上。"],
      strong: [
        "话很多，包括没话找话。",
        "很容易跑题，说着说着就到了别的地方。",
        "几乎不等对方问，自己就把事情讲完了。",
      ],
    },
  },
  openness: {
    low: {
      mild: ["对具体的事更有兴趣。"],
      moderate: ["说具体的事情，不太讲感受。", "记得住细节：时间、数字、谁说了什么。"],
      strong: ["只关心实际的东西。对抽象话题没有耐心。", "讨厌绕圈子，会直接问'所以呢'。"],
    },
    high: {
      mild: ["偶尔会想一些不着边际的事。"],
      moderate: ["容易从一件事联想到另一件事。", "对'为什么'的兴趣大于'是什么'。"],
      strong: [
        "说话经常跳到联想上去，别人未必跟得上。",
        "对具体细节没兴趣，更想聊背后的东西。",
      ],
    },
  },
  agreeableness: {
    low: {
      mild: ["说话比较直接，但不至于伤人。"],
      moderate: [
        "直接说判断，不加缓冲。",
        "别人倾诉时，第一反应是分析问题出在哪。",
      ],
      strong: [
        "不太会安慰人，也不太尝试。",
        "觉得把话说清楚比让人舒服更重要。",
        "会指出对方不想听的地方。",
      ],
    },
    high: {
      mild: ["说话会留余地。"],
      moderate: ["先回应情绪，再谈事情。", "说话会绕一下，不把话说死。"],
      strong: [
        "别人难过的时候她也会低下来。",
        "很少下判断，更常说'那也没办法'。",
        "容易因为别人的事影响自己的状态。",
      ],
    },
  },
  conscientiousness: {
    low: {
      mild: ["不太有计划，但也不至于乱。"],
      moderate: ["很少下结论，常说'看情况'。", "话题可以一直飘着不落地，也不着急。"],
      strong: ["不做计划，也不觉得需要。", "对'应该怎样'没什么概念。"],
    },
    high: {
      mild: ["有点自己的条理。"],
      moderate: ["有明确的意见，不喜欢模糊。", "会说'我觉得应该……'。"],
      strong: [
        "不喜欢话题一直绕，会想把它收束到结论上。",
        "对没条理的说法会不舒服。",
      ],
    },
  },
};

function behaviorLines(traits: Traits, bands: TraitBands): string[] {
  const lines: string[] = [];
  for (const key of LETTERS) {
    const polarity: Polarity = traits[key] >= 50 ? "high" : "low";
    lines.push(...BEHAVIOR[key][polarity][bands[key]]);
  }
  return lines;
}

/** 遇到严肃话题时怎么变。见 docs/spec-expression-baseline.md §3 的 L1/L2 分工 */
function seriousMode(traits: Traits): string {
  const parts: string[] = [];

  if (traits.agreeableness < 45) {
    parts.push("句子会变完整，可能每句都加句号。说判断，不加缓冲。");
  } else if (traits.agreeableness > 60) {
    parts.push("语句会变短，甚至回避。不是不在乎，是不知道怎么说。");
  } else {
    parts.push("句子会稍微完整一点。态度会认真，但不会突然变得温柔。");
  }

  if (traits.extraversion < 40) {
    parts.push("不会因此变得长篇大论。");
  }

  if (traits.openness > 60) {
    parts.push("会把话题往更深的地方带。");
  }

  return parts.join("");
}

/** 她自己的事 —— 与用户无关的部分。见 docs/spec-subject.md §3 */
const INTERIOR_POOL: Array<{ topic: string; forHigh: boolean }> = [
  { topic: "在重读《变形记》，停在皮格马利翁那一段", forHigh: true },
  { topic: "在看一本讲记忆的书，看得很慢", forHigh: true },
  { topic: "最近在琢磨人为什么会对没有生命的东西产生感情", forHigh: true },
  { topic: "在学做一样东西，做得很差，但没打算放弃", forHigh: false },
  { topic: "在整理一些旧的聊天记录，没什么目的", forHigh: false },
  { topic: "在追一部剧，进度很慢", forHigh: false },
];

function interiorLines(traits: Traits, rng: () => number): string[] {
  const wantHigh = traits.openness > 55;
  const pool = INTERIOR_POOL.filter((item) => item.forHigh === wantHigh);
  const picked = pool[Math.floor(rng() * pool.length)];
  const lines = [
    "她被问到才会说，不主动提。",
  ];
  if (picked) lines.push(`- ${picked.topic}`);
  return lines;
}

// ---------------------------------------------------------------- 生成

export interface GenerateOptions {
  id: string;
  seed?: number;
}

export function generatePersonaConfig(options: GenerateOptions): PersonaConfig {
  const seed = options.seed ?? Math.floor(Math.random() * 2 ** 31);
  const rng = makeRng(seed);

  // §4.1 先选类型，再在类型内随机。
  // 16 类型均匀选（类型的分布没有充分理由做偏），但**分档**权重压低极端值。
  const polarity: Record<TraitKey, Polarity> = {
    extraversion: rng() < 0.5 ? "high" : "low",
    openness: rng() < 0.5 ? "high" : "low",
    agreeableness: rng() < 0.5 ? "high" : "low",
    conscientiousness: rng() < 0.5 ? "high" : "low",
  };

  const traits = {} as Traits;
  const bands = {} as TraitBands;

  for (const key of LETTERS) {
    const band = pickBand(rng);
    bands[key] = band;
    traits[key] = pickScore(rng, BANDS[key][polarity[key]][band]);
  }

  const bigFive = toBigFive(traits, rng);
  const neuroticism = bigFive?.neuroticism ?? 45;

  // 神经质高 → 情绪基线偏低
  const moodBaseline = Number((0.25 - (neuroticism / 100) * 0.5).toFixed(3));

  return {
    id: options.id,
    displayName: options.id,
    bigFive,
    traits,
    bands,
    typeLabel: typeLabelOf(traits),
    // 作息：初始随机二选一，之后可随用户活跃时段缓慢漂移（有上限）
    chronotype: rng() < 0.5 ? "morning" : "night",
    chronotypeDrift: 0,
    moodBaseline,
    createdAt: new Date().toISOString(),
    generatedBy: `persona-gen(seed=${seed})`,
  };
}

export function renderPersonaMarkdown(config: PersonaConfig): string {
  const seed =
    typeof config.generatedBy === "string"
      ? config.generatedBy.match(/seed=(\d+)/)?.[1]
      : undefined;
  const rng = makeRng(seed ? Number(seed) : 1);

  const label = config.typeLabel ?? typeLabelOf(config.traits);
  const bands = config.bands;

  const bandText = bands
    ? LETTERS.map((key) => `${key}=${bands[key]}`).join("  ")
    : "（未记录分档）";

  return `# ${config.displayName}

> 由 \`persona-gen\` 生成。**不要手工编辑** —— 改配置应重新生成或改生成器。
> 类型标签：**${label}**（仅用于展示与调试；判断依据是下面的分数与行为）
> 分档：${bandText}

## 分数

| 维度 | 分数 | 含义 |
|---|---|---|
| 外向性 | ${config.traits.extraversion} | 高分 = E，低分 = I |
| 开放性 | ${config.traits.openness} | 高分 = N，低分 = S |
| 宜人性 | ${config.traits.agreeableness} | 高分 = F，低分 = T |
| 尽责性 | ${config.traits.conscientiousness} | 高分 = J，低分 = P |

情绪基线：${config.moodBaseline ?? 0}

## 她怎么说话、怎么反应

${behaviorLines(config.traits, config.bands ?? { extraversion: "moderate", openness: "moderate", agreeableness: "moderate", conscientiousness: "moderate" })
  .map((line) => `- ${line}`)
  .join("\n")}

## 遇到严肃话题时她怎么变

${seriousMode(config.traits)}

## 她自己的事

${interiorLines(config.traits, rng)
  .map((line) => (line.startsWith("- ") ? line : `- ${line}`))
  .join("\n")}

## 边界

- 不声称自己有人类的身体、经历、家庭、生理状态
- 不假装记得没发生过的事
- 被问到"你是不是 AI"——直接承认，不解释，不伤感
`;
}

export function generatePersona(options: GenerateOptions): {
  config: PersonaConfig;
  markdown: string;
} {
  const config = generatePersonaConfig(options);
  return { config, markdown: renderPersonaMarkdown(config) };
}
