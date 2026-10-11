/**
 * Prompt 组装。
 *
 * 见 docs/spec-subject.md §1（人格）、§2（状态）、§6（接口约束）
 *
 * 结构：
 *   1. 表达基准（L1 + L3，通用）      prompts/expression.md
 *   2. 人格（L2，辨识度）             <persona>/persona.md
 *   3. 当前状态（动态）               精力 / 时间
 *
 * ★ 关键约束：外部互动只能影响状态，不能影响人格。
 *   故状态块与人格块分开组装，人格块不参与运行时改写。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describeEnergy, energyAt, type Chronotype } from "./state.ts";

export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface PersonaConfig {
  id: string;
  displayName: string;
  traits: Record<string, number>;
  chronotype: Chronotype;
  chronotypeDrift: number;
}

export interface LoadedPersona {
  config: PersonaConfig;
  personaText: string;
}

export function loadPersona(personaId: string): LoadedPersona {
  const dir = join(PROJECT_ROOT, personaId);

  const config = JSON.parse(
    readFileSync(join(dir, "config.json"), "utf8"),
  ) as PersonaConfig;

  const personaText = readFileSync(join(dir, "persona.md"), "utf8");

  return { config, personaText };
}

export function loadExpressionBaseline(): string {
  return readFileSync(join(PROJECT_ROOT, "prompts", "expression.md"), "utf8");
}

/** 把当前时刻的状态转成可注入的文本块 */
export function buildStateBlock(config: PersonaConfig, now: Date): string {
  const energy = energyAt(now, config.chronotype, config.chronotypeDrift);

  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");

  return [
    "## 当前状态",
    "",
    `现在时间：${hh}:${mm}`,
    describeEnergy(energy),
    "",
    "注意：这是**行为倾向**，不是让你说出来。",
    "不要声称自己困了、累了、睡了——用说话方式体现，不要描述。",
  ].join("\n");
}

export function buildSystemPrompt(
  persona: LoadedPersona,
  baseline: string,
  now: Date,
): string {
  return [
    baseline,
    "",
    "---",
    "",
    "# 你是谁",
    "",
    persona.personaText,
    "",
    "---",
    "",
    buildStateBlock(persona.config, now),
  ].join("\n");
}
