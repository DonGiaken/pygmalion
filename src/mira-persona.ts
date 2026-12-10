/**
 * Mira build —— 语料 → 与 virgo 同构的人格参数（纯函数层）。
 *
 * ★ 与 src/mira.ts（残像仿写）的分工：
 *   mira.ts 生成"单条像他的话"；这里把**整个语料**映射成一份可运行的人格：
 *   behavior.json 的可测量参数全部由 L3 特征直接换算，不靠提示词，
 *   因为项目里已反复实测：提示词管不住统计性质（docs/mira-spec.md §5.1.4）。
 *
 * 全部纯函数、无 IO —— scripts/mira-build.ts 只负责编排。
 */

import { defaultBehavior, type BehaviorSpec, type CountModel, type LengthSpec } from "./behavior.ts";
import { BANDS, typeLabelOf } from "./persona-gen.ts";
import { bigrams, type StyleFeatures } from "./style.ts";
import type { Band, Chronotype, PersonaConfig, TraitBands, TraitKey, Traits } from "./types.ts";

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** 排序后的数组取分位数（线性插值） */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] ?? 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const w = pos - lo;
  return (sorted[lo] ?? 0) * (1 - w) + (sorted[hi] ?? 0) * w;
}

// ---------------------------------------------------------------- 条数分布拟合

/**
 * 用幂律截断模型 P(k) ∝ k^-α · e^(-k/κ) 拟合"每轮发几条"的实测分布。
 *
 * ★ 为什么网格搜而不是闭式解：样本少（几十轮），闭式估计不稳；
 *   网格 + KS 距离至少保证返回的是"这批数据下最接近的模型"。
 *   样本太小时（<8 轮）直接退回默认 —— 拟合噪声比默认值更糟。
 */
export function fitMessageCount(
  turnSizes: readonly number[],
  max = 30,
): CountModel {
  const sizes = turnSizes.filter((k) => k >= 1);
  const observedMax = Math.max(1, ...sizes);
  const K = Math.min(max, observedMax);

  if (sizes.length < 8) {
    return { _model: "powerlaw_cutoff", alpha: 1.8, cutoff: 12, max: K };
  }

  const hist = new Array<number>(K + 1).fill(0);
  for (const k of sizes) hist[Math.min(k, K)] = (hist[Math.min(k, K)] ?? 0) + 1;
  const total = sizes.length;

  const cdfOf = (weights: readonly number[]): number[] => {
    let acc = 0;
    return weights.map((w) => (acc += w));
  };
  const empCdf = cdfOf(hist.slice(1).map((c) => c / total));

  let best: { alpha: number; cutoff: number; ks: number } | null = null;
  for (let alpha = 1.2; alpha <= 3.51; alpha += 0.1) {
    for (let cutoff = 2; cutoff <= 20; cutoff += 1) {
      const raw = Array.from({ length: K }, (_, i) =>
        Math.pow(i + 1, -alpha) * Math.exp(-(i + 1) / cutoff),
      );
      const sum = raw.reduce((a, b) => a + b, 0);
      const modelCdf = cdfOf(raw.map((w) => w / sum));
      let ks = 0;
      for (let k = 0; k < K; k++) {
        ks = Math.max(ks, Math.abs((empCdf[k] ?? 0) - (modelCdf[k] ?? 0)));
      }
      const a = Math.round(alpha * 10) / 10;
      if (!best || ks < best.ks - 1e-9) best = { alpha: a, cutoff, ks };
    }
  }

  return {
    _model: "powerlaw_cutoff",
    alpha: best?.alpha ?? 1.8,
    cutoff: best?.cutoff ?? 12,
    max: K,
  };
}

// ---------------------------------------------------------------- 长度分布映射

/**
 * 实测长度分布 → sentenceChars。
 *
 * ★ sigma 从四分位距反推（对数正态：IQR = 2 × 0.6745σ）；
 *   tailP / tailScale 从原始长度直接量，不用拟合 —— 真实分布是
 *   "多数很短 + 极少数极长"的混合，单一对数正态会把长尾压掉。
 */
export function lengthSpecFromLengths(lengths: readonly number[]): LengthSpec {
  const base = defaultBehavior().turn.sentenceChars;
  const xs = [...lengths].filter((n) => n > 0).sort((a, b) => a - b);
  if (xs.length === 0) return base;

  const q50 = quantile(xs, 0.5);
  const q25 = quantile(xs, 0.25);
  const q75 = quantile(xs, 0.75);
  const p10 = quantile(xs, 0.1);
  const p90 = quantile(xs, 0.9);

  const sigma =
    q25 > 0 && q75 > q25
      ? clamp(Math.log(q75 / q25) / (2 * 0.6745), 0.2, 1.2)
      : base.sigma;

  // 长尾：比中位 3 倍还长的消息占多少 → tailP；p90 相对中位的倍数 → tailScale
  const tailShare = xs.filter((n) => n > q50 * 3).length / xs.length;
  const tailP = clamp(tailShare, 0.04, 0.4);
  const tailScale = clamp(q50 > 0 ? p90 / q50 : 2, 1.5, 8);

  return {
    median: Math.max(1, Math.round(q50)),
    sigma,
    min: clamp(Math.floor(p10), 1, 8),
    tailP,
    tailScale,
    userElasticity: base.userElasticity,
    userRefChars: base.userRefChars,
    userFactorMin: base.userFactorMin,
    userFactorMax: base.userFactorMax,
  };
}

// ---------------------------------------------------------------- 词表

/**
 * 高频二元组（中文按字切）。功能词/自我指涉类二元组会被过滤 ——
 * 要的是**口头禅**，不是"的了是在"。
 */
const STOP_BIGRAMS = new Set([
  "的了", "的时", "的是", "的人", "是什", "么的", "样的", "关于", "之前", "另外",
  "开始", "是在", "我不", "我你", "你我", "我想", "我觉得", "感觉", "觉得",
  "就是", "不是", "这个", "那个", "一个", "什么", "怎么", "为什么", "因为",
  "所以", "但是", "如果", "然后", "还是", "可能", "应该", "可以", "自己",
  "我们", "你们", "他们", "没有", "真的", "有点", "时候", "现在", "知道",
  "这样", "那样", "已经", "其实", "不过", "而且", "或者", "东西", "事情",
]);

/**
 * 英文功能词。中英混写用户的语料里这些词会霸榜（i/the/to/and…），
 * 但它们不携带任何个人特征，必须滤掉。
 */
const STOP_ENGLISH = new Set([
  "the", "and", "you", "that", "what", "with", "have", "from", "this",
  "are", "was", "were", "for", "not", "but", "all", "can", "get", "got",
  "just", "like", "know", "want", "need", "think", "maybe", "really",
  "thing", "going", "about", "would", "could", "should", "been", "being",
  "has", "had", "his", "her", "him", "she", "they", "them", "their",
  "when", "where", "which", "who", "why", "how", "will", "don", "didn",
  "doesn", "won", "out", "there", "here", "some", "any", "than", "then",
]);

export function extractLexicon(
  messages: readonly string[],
  n = 14,
  minCount = 3,
): string[] {
  const counts = new Map<string, number>();
  for (const text of messages) {
    for (const g of bigrams(text)) {
      if (STOP_BIGRAMS.has(g)) continue;
      // ★ 只收两类 token：纯中文二元组、≥3 字母的纯英文词。
      //   其余全是滑窗碎片（'s、e.、，但、的，、t'）或单字，不带个人特征。
      if (/^[\u4e00-\u9fff]{2}$/.test(g)) {
        counts.set(g, (counts.get(g) ?? 0) + 1);
        continue;
      }
      if (/^[a-z]{3,}$/.test(g) && !STOP_ENGLISH.has(g)) {
        counts.set(g, (counts.get(g) ?? 0) + 1);
      }
    }
  }
  const picked = [...counts.entries()]
    .filter(([, c]) => c >= minCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([g]) => g);
  return picked;
}

// ---------------------------------------------------------------- behavior.json

/**
 * 可测量的特征 → behavior.json。
 *
 * ★ 以 defaultBehavior() 为底，只覆盖**语料里量得到的**参数：
 *   条数分布、长度分布、无标点率、提问率、emoji 率、词表。
 *   对向行为（comfort / giveAdvice / silence）需要对话语境，
 *   单边语料量不到 —— 留默认值，不假装测得出来。
 */
export function behaviorFromCorpus(
  style: StyleFeatures,
  turnSizes: readonly number[],
  lengths: readonly number[],
  lexicon: readonly string[],
): BehaviorSpec {
  const spec = defaultBehavior();
  spec.id = "mira";
  spec.turn.messageCount = fitMessageCount(turnSizes);
  spec.turn.sentenceChars = lengthSpecFromLengths(lengths);
  spec.turn.barePunctuationRate = clamp(style.punctuation.none, 0, 0.8);
  spec.acts["askQuestion"] = clamp(style.endQuestion, 0.01, 0.6);
  spec.acts["useEmoji"] = clamp(style.emoji, 0, 0.4);
  if (lexicon.length > 0) spec.lexicon = [...lexicon];
  return spec;
}

// ---------------------------------------------------------------- config.json

/** LLM 推断出的五维分数（供 coerceTraits 校验形状） */
export interface MiraTraits {
  extraversion: number;
  openness: number;
  agreeableness: number;
  conscientiousness: number;
  neuroticism: number;
}

const TRAIT_KEYS: Array<keyof MiraTraits> = [
  "extraversion",
  "openness",
  "agreeableness",
  "conscientiousness",
  "neuroticism",
];

/**
 * 宽松地解析 LLM 输出的五维分数。
 * 任何一维不是数就整体判废 —— 人格参数缺一维比猜一个更诚实。
 */
export function coerceTraits(parsed: unknown): MiraTraits | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const root = parsed as Record<string, unknown>;
  const out = {} as MiraTraits;
  for (const key of TRAIT_KEYS) {
    const v = root[key];
    if (typeof v !== "number" || Number.isNaN(v)) return null;
    out[key] = clamp(Math.round(v), 5, 95);
  }
  return out;
}

/** 消息时间戳 → 作息。夜型 = 22:00–06:00 的消息占多数。 */
export function chronotypeFromTimes(atMs: readonly number[]): Chronotype {
  let night = 0;
  let total = 0;
  for (const t of atMs) {
    if (t <= 0) continue;
    const h = new Date(t).getHours();
    total++;
    if (h >= 22 || h < 6) night++;
  }
  if (total === 0) return "night";
  return night / total > 0.5 ? "night" : "morning";
}

/** 五维分数 → 完整 PersonaConfig（情绪基线沿用 persona-gen 的公式） */
export function personaConfigFromTraits(
  id: string,
  traits: MiraTraits,
  options: { chronotype?: Chronotype; createdAt?: string; corpusLabel?: string } = {},
): PersonaConfig {
  const four: Traits = {
    extraversion: traits.extraversion,
    openness: traits.openness,
    agreeableness: traits.agreeableness,
    conscientiousness: traits.conscientiousness,
  };
  const moodBaseline = Number((0.25 - (traits.neuroticism / 100) * 0.5).toFixed(3));
  return {
    id,
    displayName: id,
    bigFive: { ...traits },
    traits: four,
    bands: bandsOf(four),
    typeLabel: typeLabelOf(four),
    chronotype: options.chronotype ?? "night",
    chronotypeDrift: 0,
    moodBaseline,
    createdAt: options.createdAt ?? new Date().toISOString(),
    generatedBy: options.corpusLabel ? `mira-build(corpus=${options.corpusLabel})` : "mira-build",
  };
}

// ---------------------------------------------------------------- 分档

/**
 * 分数 → 分档（mild / moderate / strong）。
 * 区间表直接用 persona-gen.ts 导出的 BANDS，与随机人格同一张表。
 */
export function bandsOf(traits: Traits): TraitBands {
  const out = {} as TraitBands;
  for (const key of Object.keys(BANDS) as TraitKey[]) {
    const polarity = traits[key] >= 50 ? "high" : "low";
    const ranges = BANDS[key][polarity];
    let band: Band = "moderate";
    for (const b of ["mild", "moderate", "strong"] as const) {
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
