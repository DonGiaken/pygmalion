/**
 * 共享类型。
 *
 * 设计依据：
 * - docs/spec-subject.md     主体四层（人格 / 状态 / 表达 / 守卫）
 * - docs/feature-social-browsing.md §3  印象而非存档
 */

/**
 * 人格领域类型已迁入独立模块 src/persona/，这里只做 re-export 保持旧引用可用。
 */
export type {
  Band,
  BigFive,
  Chronotype,
  PersonaConfig,
  Pronoun,
  TraitBands,
  TraitKey,
  Traits,
} from "./persona/types.ts";

/**
 * 关于用户的事实。
 *
 * ★ 这是"快变量"，可自动写回。见 docs/spec-subject.md §1.4
 */
export interface Fact {
  /** 可变半衰期（天），回忆稳定性不等于真实性。 */
  stability?: number;
  /** 有明确来源的新记录；旧记录缺失，不伪造身份或证据。 */
  binding?: import("./memory/model.ts").MemoryBinding;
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
   *   browse    —— 她在外面浏览看到的（见闻类，低置信度上限 0.6；
   *                和普通记忆走同一个召回池，**不补主语、不混进"关于他的事"**）
   */
  source: "user" | "inference" | "browse";
  createdAt: string;
  updatedAt: string;
  /**
   * 事实在现实中开始成立的时间（ISO）；null/缺省表示未知。
   *
   * ★ 和 createdAt 不是一回事：createdAt 是"她什么时候知道的"，
   *   validFrom/validTo 是"这件事在现实里什么时候成立"。
   *   例：今天说「我过去是程序员」——createdAt 是今天，
   *   validTo 是今天（或更早），validFrom 未知。
   */
  validFrom?: string | null;
  /** 事实不再成立的时间（ISO）；null/缺省表示未知，可能仍然成立。 */
  validTo?: string | null;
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
 * 全局情绪状态：整个像共用一份，不属于任何联系人。
 * 见 docs/plan-multi-contact.md §4.1。
 */
export interface GlobalAffect {
  /** 当前情绪 -1..1 */
  mood: number;
  /** 情绪基线：她会往这里回落 */
  moodBaseline: number;
  updatedAt: string;
}

/**
 * 一段关系（一个像 × 一个联系人）的状态。
 * 每个联系人有自己的一份，互不影响。
 */
export interface RelationState {
  /** 亲密度 0..1 */
  intimacy: number;
  /**
   * 退缩程度 0..1。
   *
   * 见 docs/spec-subject.md §5.3：用户冷淡时她的主动会后退。
   * 0 = 正常，1 = 已经不再主动找用户。
   */
  withdrawal: number;
  /** 这个用户上次说话的时间 */
  lastUserAt: string | null;
  /** 她上次和这个人说话的时间（含主动发起） */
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

/**
 * 运行时组合视图：全局状态 + 当前关系。
 * 方便现有行为/提示词代码继续读取单一对象；持久化时必须拆回 GlobalAffect / RelationState。
 */
export interface Affect extends GlobalAffect, RelationState {}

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
