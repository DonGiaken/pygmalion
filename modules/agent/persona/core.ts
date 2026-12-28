/**
 * 人格模块 —— 生成与渲染逻辑。
 *
 * 依据：
 *   - docs/feature-personality-init.md §4.1 先选类型，再在类型内随机
 *   - docs/feature-personality-init.md §4.2 分数区间不贴分界线，按典型程度分档
 *   - docs/spec-subject.md §1       人格存分数，不是标签；行为不写清单
 *
 * ★ 生成 = 分数 + 分档 + 情绪基线（数据落进 config.json）；
 *   渲染 = config → persona.md（**纯函数**，不含随机）。
 *   persona.md 只有人格底色；语言风格在表达层，与本模块无关。
 */

import { makeRng } from "../../shared/rng.ts";
import {
  BANDS,
  BAND_WEIGHTS,
  BOUNDARIES,
  DIMENSIONS,
  NEUROTICISM_PROFILE,
  neuroticismBandOf,
  PROFILE,
} from "./content.ts";
import type { Band, BigFive, PersonaConfig, TraitBands, TraitKey, Traits } from "./types.ts";
import { languageName, personaLanguages } from "../language.ts";

// ---------------------------------------------------------------- 随机（区间内）

function pickBand(rng: () => number): Band {
  const roll = rng();
  let cumulative = 0;
  for (const entry of BAND_WEIGHTS) {
    cumulative += entry.weight;
    if (roll < cumulative) return entry.band;
  }
  return "moderate";
}

/**
 * 区间内均匀取整数，**排除两端边界**。
 *
 * ★ 相邻分档共享边界（如 moderate [25,40] 与 mild [40,48] 共享 40），
 *   落在边界上会让"生成时的分档"与"反查的分档"对不上。
 *   所以生成只在 [min+1, max-1] 里取，反查（bandsOf）把边界归给更极端档。
 */
function pickScore(rng: () => number, range: [number, number]): number {
  const [min, max] = range;
  return Math.floor(min + 1 + rng() * (max - min - 1));
}

// ---------------------------------------------------------------- 类型标签

/** 四维分数 → 四字母标签（仅用于展示与调试） */
export function typeLabelOf(traits: Traits): string {
  return DIMENSIONS.map((d) =>
    traits[d.key] >= 50 ? d.high : d.low,
  ).join("");
}

// ---------------------------------------------------------------- MBTI ↔ 大五

/**
 * MBTI 四字母 ↔ 大五的对应（与 DIMENSIONS 同一张表）：
 *   E/I ↔ 外向性，N/S ↔ 开放性，F/T ↔ 宜人性，J/P ↔ 尽责性。
 *
 * ★ 两者不能独立：E 人外向性一定高，I 人一定低。
 *   字母给的是"该维度的典型分"（高=67，落在 moderate 档 60-75；
 *   低=33，落在 moderate 档 25-40），而大五滑杆 ↔ 字母的边界
 *   与 typeLabelOf 一致（≥50 取高字母）。
 */
const LETTER_DIMS: Array<[string, string, TraitKey]> = [
  ["E", "I", "extraversion"],
  ["N", "S", "openness"],
  ["F", "T", "agreeableness"],
  ["J", "P", "conscientiousness"],
];
const LETTER_SCORE: Record<string, number> = {
  E: 67, I: 33, N: 67, S: 33, F: 67, T: 33, J: 67, P: 33,
};

/** 四字母（如 "ENFJ"）→ 大五典型分。字母不属于该维度时返回 null。 */
export function mbtiToTraits(label: string): Traits | null {
  const t = label.trim().toUpperCase();
  if (t.length !== 4) return null;
  const traits: Partial<Traits> = {};
  for (let i = 0; i < 4; i++) {
    const [hi, lo, key] = LETTER_DIMS[i]!;
    const ch = t[i]!;
    if (ch !== hi && ch !== lo) return null;
    traits[key] = LETTER_SCORE[ch]!;
  }
  return traits as Traits;
}

/** 大五分 → 该维度的 MBTI 字母（与 typeLabelOf 同一条 50 分界线） */
export function letterOf(key: TraitKey, score: number): string {
  const dim = LETTER_DIMS.find(([, , k]) => k === key)!;
  return score >= 50 ? dim[0] : dim[1];
}

/** 供前端渲染：每个维度的两个字母与中文名（顺序 = MBTI 顺序） */
export function mbtiDimensions(): Array<{
  key: TraitKey;
  label: string;
  high: string;
  low: string;
}> {
  return LETTER_DIMS.map(([high, low, key]) => ({
    key,
    label: DIMENSIONS.find((d) => d.key === key)?.label ?? key,
    high,
    low,
  }));
}

// ---------------------------------------------------------------- 共享公式

/**
 * 神经质 → 情绪基线。神经质高 → 基线偏低。
 *
 * ★ 公式唯一出处：随机人格与残像人格（mira）共用，
 *   别再手写第二遍（同一模式别写两遍）。
 */
export function moodBaselineOf(neuroticism: number): number {
  return Number((0.25 - (neuroticism / 100) * 0.5).toFixed(3));
}

/**
 * 分数 → 分档（mild / moderate / strong）。
 * 区间表与随机人格同一张（BANDS）。
 *
 * ★ 边界归属约定：相邻分档共享边界时（如 40 同属 low 的 mild 与 moderate），
 *   归**更极端**的档 —— 生成侧排除边界（pickScore），反查侧按
 *   strong → moderate → mild 顺序匹配，两边约定一致。
 */
export function bandsOf(traits: Traits): TraitBands {
  const out = {} as TraitBands;
  for (const key of Object.keys(BANDS) as TraitKey[]) {
    const polarity = traits[key] >= 50 ? "high" : "low";
    const ranges = BANDS[key][polarity];
    let band: Band = "moderate";
    for (const b of ["strong", "moderate", "mild"] as const) {
      const [lo, hi] = ranges[b];
      if (traits[key] >= lo && traits[key] <= hi) {
        band = b;
        break;
      }
    }
    out[key] = band;
  }
  return out;
}

// ---------------------------------------------------------------- 生成

export interface GenerateOptions {
  id: string;
  seed?: number;
}

/**
 * 生成一份人格配置。
 *
 * §4.1 先选类型，再在类型内随机：
 *   16 类型均匀选（类型的分布没有充分理由做偏），
 *   但**分档**权重压低极端值。
 */
export function generatePersonaConfig(options: GenerateOptions): PersonaConfig {
  const seed = options.seed ?? Math.floor(Math.random() * 2 ** 31);
  const rng = makeRng(seed);

  const polarity: Record<TraitKey, "low" | "high"> = {
    extraversion: rng() < 0.5 ? "high" : "low",
    openness: rng() < 0.5 ? "high" : "low",
    agreeableness: rng() < 0.5 ? "high" : "low",
    conscientiousness: rng() < 0.5 ? "high" : "low",
  };

  const traits = {} as Traits;
  const bands = {} as TraitBands;

  for (const { key } of DIMENSIONS) {
    const band = pickBand(rng);
    bands[key] = band;
    traits[key] = pickScore(rng, BANDS[key][polarity[key]][band]);
  }

  // 神经质：四维里没有对应，独立随机（不参与匹配，只影响情绪基线）
  const neuroticism = Math.round(20 + rng() * 55);
  const bigFive: BigFive = { ...traits, neuroticism };

  return {
    id: options.id,
    displayName: options.id,
    pronoun: "她",
    bigFive,
    traits,
    bands,
    typeLabel: typeLabelOf(traits),
    // 作息：初始随机二选一，之后可随用户活跃时段缓慢漂移（有上限）
    chronotype: rng() < 0.5 ? "morning" : "night",
    chronotypeDrift: 0,
    moodBaseline: moodBaselineOf(neuroticism),
    seed,
    createdAt: new Date().toISOString(),
    generatedBy: `persona(seed=${seed})`,
  };
}

// ---------------------------------------------------------------- 渲染

/**
 * config → persona.md。
 *
 * ★ 纯函数：同样的 config 永远渲染出同样的文本。
 *   人格底色按「维度 × 分档」取固定文案，不含随机、不含说话风格。
 */
export function renderPersonaMarkdown(config: PersonaConfig): string {
  const label = config.typeLabel ?? typeLabelOf(config.traits);
  const bands = config.bands ?? bandsOf(config.traits);
  const neuroticism = config.bigFive?.neuroticism;

  const bandText = DIMENSIONS.map((d) => `${d.key}=${bands[d.key]}`).join("  ");

  const scoreRows = DIMENSIONS.map(
    (d) => `| ${d.label} | ${config.traits[d.key]} | 高 = ${d.high}，低 = ${d.low} |`,
  );
  if (neuroticism !== undefined) {
    scoreRows.push(`| 神经质 | ${neuroticism} | 影响情绪基线（越高基线越低） |`);
  }

  const profileLines = DIMENSIONS.map((d) => {
    const polarity = config.traits[d.key] >= 50 ? "high" : "low";
    return `- **${d.label}** ${PROFILE[d.key][polarity][bands[d.key]]}`;
  });
  if (neuroticism !== undefined) {
    profileLines.push(`- **神经质** ${NEUROTICISM_PROFILE[neuroticismBandOf(neuroticism)]}`);
  }

  // ── 人格协议 v0.3：动机/底色/表达/外在/声音/体感/策略按结构化字段确定性渲染 ──
  const v03: string[] = [];
  if (config.motivation) {
    const m = config.motivation;
    v03.push("## 动机", "", m.mission, "");
    if (m.never.length > 0) v03.push("绝不做：", ...m.never.map((line) => `- ${line}`), "");
    if (m.letter) v03.push("## 动机自白（loveletter）", "", m.letter, "");
  }
  const dispositionLines = [...profileLines];
  if (config.disposition?.values.length) {
    dispositionLines.push(`- **价值观** ${config.disposition.values.join("；")}`);
  }
  if (config.disposition?.knowledgeBoundary) {
    dispositionLines.push(`- **知识边界** ${config.disposition.knowledgeBoundary}`);
  }
  if (config.expression) {
    v03.push("## 表达", "", config.expression.style, "");
    if (config.expression.habits.length > 0) {
      v03.push("口头禅/习惯句式：", ...config.expression.habits.map((line) => `- ${line}`), "");
    }
  }
  if (config.appearance) {
    const a = config.appearance;
    v03.push(
      "## 外在（眼）", "",
      `- 年龄：${a.age}`,
      `- 体态：${a.build}`,
      `- 面容：${a.face}`,
      `- 衣着：${a.clothing}`,
      a.marks.length > 0 ? `- 标志：${a.marks.join("；")}` : "- 标志：无",
      "",
    );
  }
  if (config.voice) {
    const v = config.voice;
    v03.push("## 声音（耳）", "", `- 音色：${v.quality}`, `- 语速：${v.pace}`, `- 习惯：${v.habit}`, "");
  }
  if (config.senses) {
    const n = config.senses;
    v03.push("## 体感（鼻舌身）", "", `- 身体/小动作：${n.body}`);
    if (n.smell) v03.push(`- 气味：${n.smell}`);
    if (n.taste) v03.push(`- 味觉：${n.taste}`);
    v03.push("");
  }
  if (config.strategies && config.strategies.length > 0) {
    v03.push("## 关系与策略", "");
    for (const strategy of config.strategies) {
      v03.push(`- **${strategy.toward}**：${strategy.attitude}`);
      for (const tactic of strategy.tactics) v03.push(`  - ${tactic}`);
    }
    v03.push("");
  }
  {
    const known = personaLanguages(config);
    const names = known.map(languageName).join("、");
    const primary = languageName(known[0] ?? "zh");
    v03.push("## 语言", "",
      `- 可对话语言：${names}。跟随用户所用语言回复（镜像）；用户用其它语言时，用主要语言（${primary}）回复。`,
      "");
  }
  if (config.safeword) {
    v03.push("## 安全词", "", `- 当用户说出「${config.safeword}」时，立刻停止扮演，明确承认：你是一个由人格包生成的角色，不是真人。不解释、不绕圈、不维持角色。`, "");
  }

  const markdown = `# ${config.displayName}

> 由人格生成器（src/persona）生成。**不要手工编辑** —— 改人格应重新生成。
> 类型标签：**${label}**（仅用于展示与调试；判断依据是下面的分数与底色）
> 分档：${bandText}

${v03.join("\n")}
## 分数

| 维度 | 分数 | 含义 |
|---|---|---|
${scoreRows.join("\n")}

## 人格底色

${dispositionLines.join("\n")}

## 边界

${BOUNDARIES.map((line) => `- ${line}`).join("\n")}
`;
  // ★ 人格底色固定文案用「她」书写；按人格代词整体替换（她 → 他/TA）。
  //   BOUNDARIES 与分数表不含代词，替换安全；pronoun 为「她」时是恒等变换。
  return config.pronoun && config.pronoun !== "她" ? markdown.replaceAll("她", config.pronoun) : markdown;
}

export function generatePersona(options: GenerateOptions): {
  config: PersonaConfig;
  markdown: string;
} {
  const config = generatePersonaConfig(options);
  return { config, markdown: renderPersonaMarkdown(config) };
}
