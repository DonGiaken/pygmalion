/** 项目根目录。单独放一个模块，避免 prompt.ts 与 extract.ts 互相依赖。 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function personaDir(personaId: string): string {
  return join(PROJECT_ROOT, personaId);
}

export function personaMemoryDir(personaId: string): string {
  return join(personaDir(personaId), "memory");
}
