/**
 * 人格领域类型 —— src/persona 模块自持，不依赖项目其余代码。
 *
 * src/types.ts 从这里 re-export，旧引用不用改。
 */

/**
 * 四维分数（0-100）。
 *
 * ★ 字段名用**高分那一极**命名，避免歧义：
 *   extraversion   高 = E，低 = I
 *   openness       高 = N，低 = S
 *   agreeableness  高 = F，低 = T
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

/** 大五原始分 0-100（生成用；四维是它的映射，神经质独立随机） */
export interface BigFive {
  openness: number;
  conscientiousness: number;
  extraversion: number;
  agreeableness: number;
  neuroticism: number;
}

export type Chronotype = "morning" | "night";

/**
 * 人称代词（用于提示词模板与展示）。缺省按「她」。
 * ★ 自由字符串：他/她/它/祂/TA 等；非人生物与神明用「它」「祂」。
 *   渲染层是纯替换，不挑字；协议 schema 限 1–8 字符。
 */
export type Pronoun = string;

/** 人格协议 v0.3 · 动机（意根，最核心）：mission 必填，letter 是 loveletter 散文，never 是红线。 */
export interface PersonaMotivation {
  mission: string;
  letter: string | null;
  never: string[];
}

/** 人格协议 v0.3 · 底色补充（大五/typeLabel 已有顶层字段）。 */
export interface PersonaDisposition {
  values: string[];
  knowledgeBoundary: string;
}

/** 人格协议 v0.3 · 表达（口）。bands 已有顶层字段。 */
export interface PersonaExpression {
  style: string;
  habits: string[];
}

/** 人格协议 v0.3 · 外在（眼）。无记载的项显式写「无记载」。 */
export interface PersonaAppearance {
  age: string;
  build: string;
  face: string;
  clothing: string;
  marks: string[];
}

/** 人格协议 v0.3 · 声音（耳）。 */
export interface PersonaVoice {
  quality: string;
  pace: string;
  habit: string;
}

/** 人格协议 v0.3 · 鼻舌身。 */
export interface PersonaSenses {
  smell: string | null;
  taste: string | null;
  body: string;
}

/** 人格协议 v0.3 · 关系策略（L2.5）：对什么人用什么策略。 */
export interface PersonaStrategy {
  toward: string;
  attitude: string;
  tactics: string[];
  basis?: string[];
}

export interface PersonaConfig {
  id: string;
  displayName: string;
  /** 人称代词；缺省按「她」。见 docs/persona-registry.md（原 TODO：prompts 硬编码） */
  pronoun?: Pronoun;
  /** 人格协议 L0 的 kind（persona/mira/character）透传；注册表优先取它，否则按 generatedBy 推导。 */
  kind?: string;
  /** 安全词（协议 L0.safeword，可选）：用户说出该短语时停止沉浸、承认真实身份（prompt 组装层硬触发）。 */
  safeword?: string;
  /** 旧字段（兼容）：zh = 中文；zh+en = 中英双语。v0.3 起用 languages 列表。 */
  language?: "zh" | "zh+en";
  /** 可对话语言（ISO 639-1，第一个为主要语言）：["zh","en"] / ["ja"] / ["es"] … */
  languages?: string[];
  /** 大五原始分 0-100 */
  bigFive?: BigFive;
  traits: Traits;
  bands?: TraitBands;
  /** 由 traits 推出的四字母标签，仅用于展示与调试 */
  typeLabel?: string;
  chronotype: Chronotype;
  chronotypeDrift: number;
  /** 情绪基线，由神经质维度决定：神经质高 → 基线偏低 */
  moodBaseline?: number;
  /** 生成时的随机种子（随机人格有；LLM 反推的人格没有） */
  seed?: number;
  createdAt?: string;
  generatedBy?: string;

  // ── 人格协议 v0.3 新增（旧包缺省：渲染时对应节省略）──
  motivation?: PersonaMotivation;
  disposition?: PersonaDisposition;
  expression?: PersonaExpression;
  appearance?: PersonaAppearance;
  voice?: PersonaVoice;
  senses?: PersonaSenses;
  strategies?: PersonaStrategy[];
}
