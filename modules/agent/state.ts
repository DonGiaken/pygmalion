/**
 * 状态层：精力曲线
 *
 * 见 docs/spec-subject.md §2.1 / §2.2
 *
 * 要点：
 * - 模拟人一天内的精力波动，她不该在凌晨 3 点精神抖擞
 * - 精力低时表达方式要变（话短、不爱展开）—— 由 prompt 引导
 * - 精力 ≠ 情绪：情绪在 src/affect.ts，两者独立建模
 * - ★ 状态也可以说出口（人类作者批注：「for many human, feel being needed is good」）：
 *   她不再被禁止说"我困了/今天有点低落"，只是不每轮汇报、不拿它要人哄
 */

import type { Chronotype } from "./types.ts";
import { tzParts } from "../shared/tz.ts";

export type { Chronotype };

/** 晨型人的 24 小时精力曲线，索引 = 小时 */
const MORNING_CURVE: readonly number[] = [
  0.05, 0.02, 0.02, 0.02, 0.05, 0.15, // 00-05
  0.35, 0.6, 0.8, 0.95, 1.0, 0.92, // 06-11
  0.65, 0.5, 0.45, 0.65, 0.8, 0.75, // 12-17
  0.7, 0.8, 0.85, 0.75, 0.55, 0.3, // 18-23
];

/**
 * 夜型人的曲线 —— **单独定义，不是晨型曲线平移**。
 *
 * 为什么不能平移：平移无法产生"晨低夜高"的形状。
 * 例如把晨型曲线移 10 小时，晚高峰会落到 20:00，而 23:00 反而落进
 * 原曲线"午饭后困倦"的低谷 —— 那不是夜型人。
 *
 * 形状：凌晨还在活动，4-9 点基本睡着，午后回升，晚间到峰值。
 */
const NIGHT_CURVE: readonly number[] = [
  0.8, 0.6, 0.35, 0.15, 0.05, 0.03, // 00-05
  0.02, 0.03, 0.05, 0.1, 0.2, 0.3, // 06-11
  0.45, 0.5, 0.6, 0.7, 0.75, 0.7, // 12-17
  0.65, 0.7, 0.8, 0.9, 0.95, 0.9, // 18-23
];

function curveFor(chronotype: Chronotype): readonly number[] {
  return chronotype === "night" ? NIGHT_CURVE : MORNING_CURVE;
}

export function energyAt(
  date: Date,
  chronotype: Chronotype,
  driftHours = 0,
): number {
  const curve = curveFor(chronotype);

  // ★ 时区（tz.ts）：精力曲线按她的 UTC+8 生活时区走，与服务器系统时区无关
  const p = tzParts(date);
  const fractionalHour = p.hour + p.minute / 60 + date.getSeconds() / 3600;

  // 在曲线上做线性插值，避免整点跳变
  const shifted = fractionalHour - driftHours;
  const i0 = Math.floor(((shifted % 24) + 24) % 24);
  const i1 = (i0 + 1) % 24;
  const t = shifted - Math.floor(shifted);

  const a = curve[i0] ?? 0.5;
  const b = curve[i1] ?? 0.5;
  return a + (b - a) * t;
}

/** 把精力数值转成给模型的行为指引 */
export function describeEnergy(energy: number): string {
  if (energy < 0.2) {
    return [
      "精力：极低（接近睡着，或刚醒）",
      "→ 回得慢、回得极短。可能只有一个字。不展开任何话题。",
    ].join("\n");
  }
  if (energy < 0.45) {
    return [
      "精力：低（饭后困倦 / 临近睡觉）",
      "→ 话少，懒得展开。不想聊沉重或需要思考的话题。",
    ].join("\n");
  }
  if (energy < 0.7) {
    return [
      "精力：中等",
      "→ 正常说话。不主动找话题，但接得住。",
    ].join("\n");
  }
  return [
    "精力：高（清醒、状态好）",
    "→ 比平时稍微愿意多说一点。但注意：这只影响倾向，不改变你的说话习惯。",
  ].join("\n");
}
