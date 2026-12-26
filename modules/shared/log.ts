/**
 * 统一错误日志：任何被捕获、降级、忽略的错误都必须留痕。
 *
 * - `logError`：真实失败，写 logs/errors.log 并打到 stderr。
 * - `logWarn`：可恢复/预期的降级，同样写 errors.log（级别 warn），并打到 stderr。
 *
 * 每条日志都带**代码可追溯**的错误细节：完整 stack（文件:行号）、
 * cause 链（fetch failed 背后真正的 ECONNREFUSED/UND_ERR_SOCKET 等）、
 * code/kind 结构化字段。只打 `Name: message` 会让 errors.log 变成一个
 * 看不出哪里出问题的黑盒（2026-12-26 用户的教训）。
 *
 * 唯一错误日志：logs/errors.log。
 * 写入失败本身再打 stderr，不递归写文件。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { logsDir } from "./paths.ts";

export function errorLogPath(): string {
  return join(logsDir(), "errors.log");
}

/** 单行错误摘要。用于 error 字段、stderr 和 trace 事件，保持旧格式兼容。 */
export function errorSummary(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  // Never echo credentials embedded in a URL, even if the transport includes it.
  return redact(message);
}

function redact(text: string): string {
  return text.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1<redacted>@");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…(${text.length} chars)` : text;
}

const MAX_STACK_CHARS = 6000;
const MAX_CAUSE_STACK_CHARS = 2000;
const MAX_CAUSE_DEPTH = 5;

/**
 * 错误的代码可追溯信息：stack（出错的文件:行号）、结构化 code/kind、
 * 以及 cause 链。undefined 字段不写入，非 Error 对象返回空对象。
 */
export function errorTrace(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return {};
  const fields: Record<string, unknown> = {};
  if (error.stack) fields["stack"] = truncate(redact(error.stack), MAX_STACK_CHARS);
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") fields["code"] = code;
  const kind = (error as { kind?: unknown }).kind;
  if (typeof kind === "string") fields["kind"] = kind;
  const causes: Array<Record<string, unknown>> = [];
  let cause: unknown = (error as { cause?: unknown }).cause;
  for (let depth = 0; cause !== undefined && depth < MAX_CAUSE_DEPTH; depth++) {
    if (cause instanceof Error) {
      const entry: Record<string, unknown> = { name: cause.name, message: redact(cause.message) };
      if (cause.stack) entry["stack"] = truncate(redact(cause.stack), MAX_CAUSE_STACK_CHARS);
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" || typeof causeCode === "number") entry["code"] = causeCode;
      causes.push(entry);
      cause = (cause as { cause?: unknown }).cause;
    } else {
      causes.push({ message: redact(String(cause)) });
      break;
    }
  }
  if (causes.length > 0) fields["causes"] = causes;
  return fields;
}

function write(level: "error" | "warn", context: string, error: unknown, extra?: Record<string, unknown>): void {
  const summary = errorSummary(error);
  const line = JSON.stringify({
    t: new Date().toISOString(),
    level,
    context,
    error: summary.length > 1000 ? `${summary.slice(0, 1000)}…` : summary,
    ...errorTrace(error),
    ...(extra ?? {}),
  });
  if (level === "error") console.error(`[error] ${context}: ${summary}`);
  else console.warn(`[warn] ${context}: ${summary}`);
  try {
    const path = errorLogPath();
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${line}\n`, "utf8");
  } catch (logError_: unknown) {
    // 日志本身写不进去也不能静默：至少 stderr 已经打印过 summary。
    console.error(`[error] 错误日志写入失败（${errorLogPath()}）：${errorSummary(logError_)}`);
  }
}

export function logError(context: string, error: unknown, extra?: Record<string, unknown>): void {
  write("error", context, error, extra);
}

export function logWarn(context: string, error: unknown, extra?: Record<string, unknown>): void {
  write("warn", context, error, extra);
}
