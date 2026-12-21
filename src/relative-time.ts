/**
 * Resolve a small set of Chinese relative-time expressions to an absolute
 * [from, to) epoch-second range for memory retrieval. Time zone is the app's
 * configured UTC+8 convention, not the server's local time zone.
 */
import { tzOffset, tzParts } from "./tz.ts";

export interface TimeRange {
  from: number;
  to: number;
  label: string;
}

function localMidnight(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) - tzOffset() * 3600_000;
}

function rangeFromMs(fromMs: number, toMs: number, label: string): TimeRange {
  return { from: fromMs / 1000, to: toMs / 1000, label };
}

/** Longest-first so 上上周 is not read as 上周. */
const TERMS: ReadonlyArray<{ label: string; test: RegExp; weeks: number }> = [
  { label: "上上周", test: /上上周|上上个星期|上上星期/, weeks: -2 },
  { label: "上周", test: /上周|上个星期|上星期/, weeks: -1 },
  { label: "本周", test: /这周|本周|这个星期|这星期/, weeks: 0 },
];

/**
 * Returns null when the message has no supported time expression. Detecting a
 * term is intentionally conservative; a wrong range is worse than no range.
 */
export function relativeTimeRange(text: string, now: Date): TimeRange | null {
  const p = tzParts(now);
  const today = localMidnight(p.year, p.month, p.day);
  const dayMs = 86_400_000;

  if (/前天/.test(text)) return rangeFromMs(today - 2 * dayMs, today - dayMs, "前天");
  if (/昨天/.test(text)) return rangeFromMs(today - dayMs, today, "昨天");
  if (/今天|今日/.test(text)) return rangeFromMs(today, today + dayMs, "今天");

  for (const term of TERMS) {
    if (!term.test.test(text)) continue;
    // Monday-based week; tzParts weekday is Sunday=0.
    const daysSinceMonday = (p.weekday + 6) % 7;
    const currentWeek = today - daysSinceMonday * dayMs;
    const from = currentWeek + term.weeks * 7 * dayMs;
    return rangeFromMs(from, from + 7 * dayMs, term.label);
  }

  if (/上上个月/.test(text)) {
    return rangeFromMs(
      localMidnight(p.year, p.month - 2, 1),
      localMidnight(p.year, p.month - 1, 1),
      "上上个月",
    );
  }
  if (/上个月|上月/.test(text)) {
    return rangeFromMs(
      localMidnight(p.year, p.month - 1, 1),
      localMidnight(p.year, p.month, 1),
      "上个月",
    );
  }
  return null;
}
