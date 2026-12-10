/**
 * 共享类型。
 *
 * 设计依据：
 * - docs/spec-subject.md     主体四层（人格 / 状态 / 表达 / 守卫）
 * - docs/feature-social-browsing.md §3  印象而非存档
 */

/**
 * 四维分数（0-100）。
 *
 * ★ 字段名用**高分那一极**命名，避免歧义：
 *   extraversion 高 = E，低 = I
 *   openness     高 = N，低 = S
 *   agreeableness 高 = F，低 = T
 *   conscientiousness 高 = J，低 = P
 *
 * 底层由大五映射而来，见 docs/feature-personality-init.md §1.3
 */
export interface Traits {
  extraversion: number;
  openness: number;
  agreeableness: number;
  conscientiousness: number;
}

export type TraitKey = keyof Traits;

/** 每个维度的典型程度分档。见 docs/feature-personality-init.md §4.2 */
export type Band = "mild" | "moderate" | "strong";

export type TraitBands = Record<TraitKey, Band>;

export type Chronotype = "morning" | "night";

export interface PersonaConfig {
  id: string;
  displayName: string;
  /** 生成用：大五原始分 0-100 */
  bigFive?: {
    openness: number;
    conscientiousness: number;
    extraversion: number;
    agreeableness: number;
    neuroticism: number;
  };
  traits: Traits;
  bands?: TraitBands;
  /** 由 traits 推出的四字母标签，仅用于展示与调试 */
  typeLabel?: string;
  chronotype: Chronotype;
  chronotypeDrift: number;
  /** 情绪基线，由神经质维度决定：神经质高 → 基线偏低 */
  moodBaseline?: number;
  createdAt?: string;
  generatedBy?: string;
}

/**
 * 关于用户的事实。
 *
 * ★ 这是"快变量"，可自动写回。见 docs/spec-subject.md §1.4
 */
export interface Fact {
  id: string;
  /** 记忆种类：fact 文字事实 / image 图像主行 / image-detail 概念 / image-element 要素 */
  kind?: string;
  text: string;
  /** 置信度 0-1。低置信度的事实不注入 prompt */
  confidence: number;
  /** 重要性 0-1，影响遗忘速度 */
  importance: number;
  keywords: string[];
  /**
   * 来源：
   *   user      —— 用户说过的（高权重，补「他」主语渲染）
   *   inference —— 从用户的话推出的
   *   browse    —— 她在外面浏览看到的（见闻类，低置信度上限 0.6，
   *                独立分组渲染，**不补主语、不混进"关于他的事"**）
   */
  source: "user" | "inference" | "browse";
  createdAt: string;
  updatedAt: string;
  /** 若被更新的事实取代，记录取代者的 id */
  supersededBy?: string;
  /** 被取代的次数，用于观察"她改口"的频率 */
  revision?: number;
  /**
   * 当前强度 0-1 —— 时间衰减与回忆强化的作用对象。
   * 新记忆从 1 开始；衰减/强化策略（后续话题）作用在这个数上。
   */
  strength?: number;
  /** 情绪价 -1..1；尚不参与检索打分，为"记忆影响状态"层预留 */
  valence?: number | null;
  /** 情绪强度 0..1；同上预留 */
  intensity?: number | null;
  /** 被回忆的次数（调试与后续"强化"策略用） */
  accessCount?: number;
  /** 这条记忆的向量空间标识；null 表示还没算过向量 */
  embeddingModel?: string | null;
}

/**
 * 印象条目 —— **有损、带情绪、无原文**。
 *
 * 见 docs/feature-social-browsing.md §3.2
 * ★ detail 故意为空：她无法回放，只能想起。
 *
 * 注：目前没有生产者（社交模块未实现），先保留 schema。
 */
export interface Impression {
  id: string;
  what: string;
  who: string;
  when: string;
  feel: number;
  intensity: number;
  decay: "slow" | "normal" | "fast";
  detail: null;
  createdAt: string;
}

/**
 * 情绪与关系状态。
 *
 * 见 docs/spec-subject.md §2.4 —— 必须是代码，不能交给模型。
 * 关键性质：惯性、衰减、差异化衰减。
 */
export interface Affect {
  /** 当前情绪 -1..1 */
  mood: number;
  /** 情绪基线：她会往这里回落 */
  moodBaseline: number;
  /** 亲密度 0..1 */
  intimacy: number;
  /**
   * 退缩程度 0..1。
   *
   * 见 docs/spec-subject.md §5.3：用户冷淡时她的主动会后退。
   * 0 = 正常，1 = 已经不再主动找用户。
   */
  withdrawal: number;
  /** 用户上次说话的时间 */
  lastUserAt: string | null;
  /** 她上次说话的时间（含主动发起） */
  lastAgentAt: string | null;
  /** 连续多少次主动搭话没有得到回应 */
  unansweredOutreach: number;
  /** 关系是否已被用户明确终结 */
  ended: boolean;
  /**
   * 她在意的话题（0..1 权重）—— 从抽取的事实关键词累积而来。
   *
   * ★ 这是"记忆 → 状态"的通道：她记得他反复提起什么，
   *   这些话题就变成她状态的一部分（影响行为和 prompt），
   *   和情绪/亲密度一样随时间衰减。老数据没有这个字段时按空处理。
   */
  cares?: Array<{ topic: string; weight: number }>;
  updatedAt: string;
}

export interface Episode {
  id: string;
  summary: string;
  /** 与用户相关 */
  aboutUser: boolean;
  feel: number;
  intensity: number;
  createdAt: string;
}

export interface Turn {
  role: "user" | "agent";
  content: string;
  at: string;
}
