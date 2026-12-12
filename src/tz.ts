/**
 * 统一时区 —— 她生活在 UTC+8（用户要求；服务器是 UTC+0，不能信系统时区）。
 *
 * 用 Intl 的 timeZone 拿日期组件，与服务器系统时区无关：
 *   服务器是 UTC+0、本机是 UTC+8，输出完全一致。
 *
 * 覆盖：PYGMALION_TZ_OFFSET=8（正值 = UTC+8；负值 = UTC-х，默认 8）。
 */

export interface TzParts {
  year: number;
  month: number;
  day: number;
  /** 0=周日 … 6=周六 */
  weekday: number;
  hour: number;
  minute: number;
}

export function tzOffset(): number {
  const raw = Number(process.env["PYGMALION_TZ_OFFSET"] ?? 8);
  return Number.isFinite(raw) ? raw : 8;
}

export function tzParts(now: Date): TzParts {
  const offset = tzOffset();
  // Etc/GMT 的符号是反的：Etc/GMT-8 = UTC+8
  const sign = offset >= 0 ? "-" : "+";
  const timeZone = `Etc/GMT${sign}${Math.abs(offset)}`;

  const dtf = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(now)) {
    if (part.type !== "literal") p[part.type] = part.value;
  }

  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: Number(p["year"] ?? 0),
    month: Number(p["month"] ?? 1),
    day: Number(p["day"] ?? 1),
    weekday: Math.max(0, weekdays.indexOf(p["weekday"] ?? "")),
    hour: Number(p["hour"] ?? 0) % 24,
    minute: Number(p["minute"] ?? 0),
  };
}
