/**
 * 统一错误日志：任何被捕获、降级、忽略的错误都必须留痕。
 *
 * - `logError`：真实失败，写 data/errors.log 并打到 stderr。
 * - `logWarn`：可恢复/预期的降级，同样写 errors.log（级别 warn），并打到 stderr。
 *
 * 生产环境用 PYGMALION_ERROR_LOG 覆盖路径；默认 <数据根>/errors.log。
 * 写入失败本身再打 stderr，不递归写文件。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataRoot } from "./paths.ts";

export function errorLogPath(): string {
  return process.env["PYGMALION_ERROR_LOG"] || join(dataRoot(), "errors.log");
}

export function errorSummary(error: unknown): string {
  let message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  // Never echo credentials embedded in a URL, even if the transport includes it.
  message = message.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1<redacted>@");
  return message;
}

function write(level: "error" | "warn", context: string, error: unknown, extra?: Record<string, unknown>): void {
  const summary = errorSummary(error);
  const line = JSON.stringify({
    t: new Date().toISOString(),
    level,
    context,
    error: summary.length > 1000 ? `${summary.slice(0, 1000)}…` : summary,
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
