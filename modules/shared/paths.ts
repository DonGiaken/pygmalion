/**
 * 路径解析。
 *
 * ★ 核心原则：**代码和数据物理分开，测试和真实数据物理隔离。**
 *
 *   代码          src/  scripts/  prompts/  public/
 *   运行时数据    data/                     ← 用户的真实数据只在这里
 *                   personas/<id>/config.json persona.md behavior.json memory/
 *                   chatlogs/chat.sqlite3
 *
 *   测试          PYGMALION_TEST=1 时，数据根**强制**指向系统临时目录。
 *                 所以测试在物理上不可能碰到真实数据 ——
 *                 不依赖"我记得用测试目录"，那正是之前出事的原因。
 *
 *   覆盖          PYGMALION_DATA_DIR=/some/place（仅非测试模式生效）
 */

import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 真实数据的默认位置（跟着仓库走，方便整个拷走） */
const DEFAULT_DATA_ROOT = join(PROJECT_ROOT, "data");

/** 是不是测试模式 */
export function isTestMode(): boolean {
  return process.env["PYGMALION_TEST"] === "1";
}

/**
 * 数据根目录。
 *
 * 测试模式下一律是临时目录，且**不接受覆盖**——
 * 否则一句 PYGMALION_DATA_DIR=…/data 就能让测试写进真实数据。
 */
export function dataRoot(): string {
  if (isTestMode()) {
    return join(tmpdir(), "pygmalion-test-data");
  }
  const override = process.env["PYGMALION_DATA_DIR"];
  return override ? resolve(override) : DEFAULT_DATA_ROOT;
}

/** 真实数据根（不管测试模式）—— 用于"测试绝不能碰这里"的断言。 */
export function realDataRoot(): string {
  const override = process.env["PYGMALION_DATA_DIR"];
  return override ? resolve(override) : DEFAULT_DATA_ROOT;
}

/** 断言某个路径不在真实数据目录里。测试用它保护自己。 */
export function assertNotRealData(path: string): void {
  if (!isTestMode()) return;
  const real = realDataRoot();
  const target = resolve(path);
  if (target === real || target.startsWith(real + sep)) {
    throw new Error(
      `测试模式下拒绝访问真实数据目录：${target}\n` +
        `（真实目录是 ${real}；测试应该用临时目录）`,
    );
  }
}

export function personasRoot(): string {
  return join(dataRoot(), "personas");
}

export function personaDir(personaId: string): string {
  return join(personasRoot(), personaId);
}

export function personaMemoryDir(personaId: string): string {
  return join(personaDir(personaId), "memory");
}

/** 音色样本：上传的原始音频只落在数据目录，不随代码/备份脚本外泄。 */
export function voiceSamplesRoot(): string {
  return join(dataRoot(), "voices", "samples");
}

/** 聊天记录库的位置（独立组件，和人格数据同级但分开） */
/** 运行日志目录：与 data 分开，默认 <项目根>/logs。 */
export function logsDir(): string {
  if (isTestMode()) return join(tmpdir(), "pygmalion-test-logs");
  return join(PROJECT_ROOT, "logs");
}

export function chatlogPath(): string {
  const override = process.env["CHATLOG_DB"];
  if (override) return resolve(override);
  return join(dataRoot(), "chatlogs", "chat.sqlite3");
}

/**
 * 人格注册表的位置（src/registry.ts）。
 *
 * ★ 人格/行为/记忆都是数据：注册表存所有人格的 id、active 标记与
 *   配置全文，运行时以它为源；data/personas/<id>/ 下的文件是磁盘副本
 *   （工具链与备份直接读文件）。
 */
export function registryPath(): string {
  return join(dataRoot(), "registry.sqlite3");
}

/** 联系人（host / guest）、账号、像↔联系人会话映射与关系状态。 */
export function contactsPath(): string {
  return join(dataRoot(), "contacts.sqlite3");
}
