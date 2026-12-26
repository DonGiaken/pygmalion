/**
 * 照见 —— 把你自己量出来的变化还给你。
 *
 * 见 docs/mira-spec.md §5.4 / §5.5 / §14：
 *   - 不显示分数（有分数人就会表演自己）
 *   - 不给评价（"你太短了"不行，"你最近话变短了"可以）
 *   - 只说变化（和"你平时"比），不说绝对水平
 *   - 基线用**中位数**，不用均值（均值会被少数长消息拉高）
 *
 * ★ 为什么不用分数、不给评价：
 *   镜子的作用是让人看清，不是让人被评分。
 *   一旦有分数，用户会开始写"更像自己"的话，数据就被污染了 ——
 *   镜子被擦成了画像。
 */

import { extractStyle } from "./style.ts";

/** 明显的痛苦信号 —— 命中时这一轮不给镜子 */
export const DISTRESS =
  /难受|撑不住|崩溃|绝望|想死|活着没意思|好痛|受不了|哭|不想活|自杀|没意义/;

const styleOf = (msgs: readonly string[]) =>
  extractStyle(msgs.map((content) => ({ role: "user" as const, content })), "user");

/**
 * 生成一句照见。没有值得说的变化时返回 null —— 宁可不说，不要凑话。
 */
export function mirrorLine(
  recent: readonly string[],
  baseline: readonly string[],
): string | null {
  if (recent.length < 4) return null;

  const r = styleOf(recent);
  const b = styleOf(baseline);
  if (b.messages < 20) return null;

  const notes: string[] = [];

  // 长度：用中位数
  const ratio = r.chars.p50 / Math.max(1, b.chars.p50);
  if (ratio < 0.6) {
    notes.push(`你最近话变短了：中位 ${r.chars.p50} 字，你平时是 ${b.chars.p50} 字`);
  } else if (ratio > 1.6) {
    notes.push(`你最近说得多了：中位 ${r.chars.p50} 字，平时 ${b.chars.p50} 字`);
  }

  // 标点
  const bareDelta = r.punctuation.none - b.punctuation.none;
  if (Math.abs(bareDelta) > 0.2) {
    notes.push(
      bareDelta > 0
        ? `最近 ${(r.punctuation.none * 100).toFixed(0)}% 的消息没打标点（平时 ${(b.punctuation.none * 100).toFixed(0)}%）`
        : `最近你开始打标点了（平时 ${(b.punctuation.none * 100).toFixed(0)}% 不打）`,
    );
  }

  // 提问
  if (r.punctuation.question - b.punctuation.question < -0.05 && b.punctuation.question > 0.1) {
    notes.push(
      `最近你很少提问了（平时 ${(b.punctuation.question * 100).toFixed(0)}% 的消息里有问号）`,
    );
  }

  return notes[0] ?? null;
}

/**
 * 是否适合给镜子。
 *
 * ★ 顺序原则：一个还在崩的人照镜子，只会看见自己碎掉的样子。
 *   所以痛苦信号命中时不给。
 */
export function shouldMirror(latestUserText: string): boolean {
  return !DISTRESS.test(latestUserText);
}
