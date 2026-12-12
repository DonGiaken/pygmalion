/**
 * 人格模块 —— 公共出口。
 *
 * ★ 独立模块：不依赖项目的表达层、状态层、记忆层。
 *   随机人格（new-persona）与残像人格（mira）都从这里取类型、分档、公式。
 */

export { BANDS, BAND_WEIGHTS, BOUNDARIES, DIMENSIONS, NEUROTICISM_PROFILE, PROFILE, neuroticismBandOf } from "./content.ts";
export type { DimensionMeta, NeuroticismBand } from "./content.ts";

export {
  bandsOf,
  generatePersona,
  generatePersonaConfig,
  mbtiToTraits,
  moodBaselineOf,
  renderPersonaMarkdown,
  typeLabelOf,
} from "./core.ts";
export type { GenerateOptions } from "./core.ts";

export type { Band, BigFive, Chronotype, PersonaConfig, TraitBands, TraitKey, Traits } from "./types.ts";
