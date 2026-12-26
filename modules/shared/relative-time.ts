/**
 * Deterministic calendar resolution for common Chinese relative-time phrases.
 *
 * This is not the query planner: the model still translates intent and sources.
 * Date arithmetic is done here because an LLM regularly miscomputes weekends
 * (e.g. treating "上上周的周末" as the weekend before that week).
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

function range(fromMs: number, toMs: number, label: string): TimeRange {
  return { from: fromMs / 1000, to: toMs / 1000, label };
}

function weekRange(text: string, now: Date): TimeRange | null {
  const p = tzParts(now);
  const today = localMidnight(p.year, p.month, p.day);
  const dayMs = 86_400_000;
  const daysSinceMonday = (p.weekday + 6) % 7;
  const weekStart = today - daysSinceMonday * dayMs;
  const weekend = /周末/.test(text);
  const two = /上上周|上上个星期|上上星期/.test(text);
  const one = /上周|上个星期|上星期|上周末|上个周末/.test(text);
  const current = /这周|本周|这个星期|这星期|这周末|本周末|这个周末/.test(text);
  const weeks = two ? -2 : one ? -1 : current ? 0 : undefined;
  if (weeks === undefined) return null;
  const start = weekStart + weeks * 7 * dayMs;
  if (weekend) return range(start + 5 * dayMs, start + 7 * dayMs, `${two ? "上上周" : one ? "上周" : "本周"}周末`);
  return range(start, start + 7 * dayMs, two ? "上上周" : one ? "上周" : "本周");
}

export function relativeTimeRange(text: string, now: Date): TimeRange | null {
  const week = weekRange(text, now);
  if (week) return week;

  const p = tzParts(now);
  const today = localMidnight(p.year, p.month, p.day);
  const dayMs = 86_400_000;

  if (/前天/.test(text)) return range(today - 2 * dayMs, today - dayMs, "前天");
  if (/昨天/.test(text)) return range(today - dayMs, today, "昨天");
  if (/今天|今日/.test(text)) return range(today, today + dayMs, "今天");

  if (/上上个月/.test(text)) {
    return range(localMidnight(p.year, p.month - 2, 1), localMidnight(p.year, p.month - 1, 1), "上上个月");
  }
  if (/上个月|上月/.test(text)) {
    return range(localMidnight(p.year, p.month - 1, 1), localMidnight(p.year, p.month, 1), "上个月");
  }
  return null;
}
