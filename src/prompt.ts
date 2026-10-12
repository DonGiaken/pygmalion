/**
 * Prompt 组装。
 *
 * 见 docs/spec-subject.md §1（人格）、§2（状态）、§6（接口约束）
 *
 * 结构：
 *   1. 表达基准（L1 + L3，通用）      prompts/expression.md
 *   2. 人格（L2，辨识度）             <persona>/persona.md
 *   3. 自我认知（由记忆涌现）          <persona>/memory/self_narrative.md
 *   4. 关于他（检索到的记忆）          运行时
 *   5. 当前状态（精力 / 情绪 / 关系）   运行时
 *
 * ★ 关键约束（docs/spec-subject.md §6）：
 *   外部互动与对话**只能影响状态和记忆，不能影响人格**。
 *   故人格块独立、只读，不参与任何运行时改写。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describeAffect } from "./affect.ts";
import { daysSince, type MemoryStore } from "./memory.ts";
import { PROJECT_ROOT, personaDir } from "./paths.ts";
import { describeEnergy, energyAt } from "./state.ts";
import type { Affect, Fact, PersonaConfig } from "./types.ts";

export { PROJECT_ROOT };

export interface LoadedPersona {
  config: PersonaConfig;
  personaText: string;
}

export function loadPersona(personaId: string): LoadedPersona {
  const dir = personaDir(personaId);

  const config = JSON.parse(
    readFileSync(join(dir, "config.json"), "utf8"),
  ) as PersonaConfig;

  const personaText = readFileSync(join(dir, "persona.md"), "utf8");

  return { config, personaText };
}

export function loadExpressionBaseline(): string {
  return readFileSync(join(PROJECT_ROOT, "prompts", "expression.md"), "utf8");
}

export function loadSelfNarrative(personaId: string): string | null {
  const path = join(personaDir(personaId), "memory", "self_narrative.md");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  return text.length > 0 ? text : null;
}

/** 状态块：精力 + 情绪 */
export function buildStateBlock(
  config: PersonaConfig,
  affect: Affect,
  now: Date,
): string {
  const energy = energyAt(now, config.chronotype, config.chronotypeDrift);

  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");

  return [
    "## 当前状态",
    "",
    `现在时间：${hh}:${mm}`,
    describeEnergy(energy),
    "",
    describeAffect(affect),
    "",
    "注意：以上是**行为倾向**，不是让你说出来。",
    "不要声称自己困了、累了、睡了 —— 用说话方式体现，不要描述。",
    "情绪也一样：情绪差的时候话变少，而不是说'我心情不好'。",
  ].join("\n");
}

/** 记忆块：只注入检索到的、与当前话题相关的事实 */
export function buildMemoryBlock(
  facts: readonly Fact[],
  conflicts: ReadonlyArray<[Fact, Fact]>,
  now: Date,
): string {
  if (facts.length === 0) {
    return [
      "## 你记得的关于他的事",
      "",
      "（还不多。不要假装记得什么。）",
    ].join("\n");
  }

  const lines = facts.map((fact) => {
    const age = daysSince(fact.updatedAt, now);
    const when =
      age < 1 ? "今天" : age < 3 ? "前几天" : age < 30 ? `${Math.round(age)} 天前` : `${Math.round(age / 30)} 个月前`;
    const unsure = fact.confidence < 0.6 ? "（不太确定）" : "";
    return `- ${fact.text}${unsure} — ${when}`;
  });

  const blocks = [
    "## 你记得的关于他的事",
    "",
    ...lines,
    "",
    "这些是**你的记忆**，不是需要复述的清单。",
    "自然的时候可以提，不要一条条念出来，也不要每次都提。",
  ];

  if (conflicts.length > 0) {
    blocks.push(
      "",
      "★ 你对下面这几件事的记忆**可能对不上**。如果需要，可以问一下，不要自己改口：",
      ...conflicts.map(
        ([a, b]) => `- 「${a.text}」 vs 「${b.text}」`,
      ),
    );
  }

  return blocks.join("\n");
}

export interface PromptContext {
  persona: LoadedPersona;
  personaId: string;
  baseline: string;
  memory: MemoryStore;
  affect: Affect;
  /** 当前用户输入，用于检索 */
  query: string;
  now: Date;
  /** 是否是主动搭话（她先开口） */
  proactive?: boolean;
  /** 本轮的表达倾向（由 src/expression.ts 采样） */
  turnDirective?: string;
}

export function buildSystemPrompt(context: PromptContext): string {
  const { persona, personaId, baseline, memory, affect, query, now } = context;

  const facts = memory.retrieve(query, 12, now);
  const conflicts = memory.detectConflicts(facts);
  const selfNarrative = loadSelfNarrative(personaId);

  const blocks: string[] = [
    baseline,
    "",
    "---",
    "",
    "# 你是谁",
    "",
    persona.personaText,
  ];

  if (selfNarrative) {
    blocks.push(
      "",
      "---",
      "",
      "# 你最近的状态（你自己的想法）",
      "",
      selfNarrative,
    );
  }

  blocks.push(
    "",
    "---",
    "",
    buildMemoryBlock(facts, conflicts, now),
    "",
    "---",
    "",
    buildStateBlock(persona.config, affect, now),
  );

  if (context.turnDirective) {
    blocks.push("", "---", "", context.turnDirective);
  }

  if (context.proactive) {
    blocks.push(
      "",
      "---",
      "",
      "# 这次是你先开口的",
      "",
      "你有一阵子没跟他说话了，所以你先发了消息。",
      "★ 不要说'好久不见''最近怎么样'这种客套话 —— 真人不这么起头。",
      "直接说你想到的那件事，或者问他一个具体的问题。",
      "如果没什么可说的，那就只说一句短的。",
    );
  }

  return blocks.join("\n");
}
