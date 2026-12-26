/**
 * Replay visible chatlog messages into the SAME owner the application uses.
 * No legacy memory import, backup subprocess, clearing, staging, or owner switch.
 *
 * Offline, read-only default (does not load .env or inspect the memory target):
 *   node --experimental-strip-types scripts/data-rebuild.ts --persona=virgo
 * Writes require the operator to stop all chatlog/owner writers first:
 *   node --env-file=.env --experimental-strip-types scripts/data-rebuild.ts --persona=virgo --yes --source-stopped
 *
 * --avatar=ID is only needed when the app's selected persona uses another avatar
 * as its owner/source bot. Default owner/source handle is --persona; observer and
 * memory scope always remain persona / persona:conversationId, as in Session.
 *
 * --limit=N bounds eligible source messages, NOT newly inserted records. After a
 * limited run, use a larger limit or omit it. --resume is an optional explanatory
 * alias: every rerun starts the read cursor at zero and the shared message API
 * deduplicates authoritative chatlog message IDs. There is no fragile local
 * checkpoint, and no second strength rating after persisted pending/failure.
 * Existing old semantic memories are neither removed nor converted.
 *
 * The reader is paged; MemoryStore still loads the full owner's cache. This is
 * NOT a claim of constant-memory rebuild overall. No content is printed.
 */
import { resolve } from "node:path";
import { logWarn } from "../modules/shared/log.ts";
import { pathToFileURL } from "node:url";
import { ChatRebuildReader, MIRROR_CONVERSATION_ID, type RebuildMessage } from "../modules/shared/chatlog/rebuild-reader.ts";
import { chatlogPath, personaMemoryDir } from "../modules/shared/paths.ts";

export class RebuildCliError extends Error {}
export interface RebuildOptions {
  persona: string;
  avatar: string;
  yes: boolean;
  sourceStopped: boolean;
  resume: boolean;
  limit: number;
}

export function parseRebuildArgs(args: readonly string[]): RebuildOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (const arg of args) {
    const match = /^--(persona|avatar|limit)=(.*)$/.exec(arg);
    if (match) {
      if (values.has(match[1]!)) throw new RebuildCliError("参数不能重复。");
      values.set(match[1]!, match[2]!);
    } else if (["--yes", "--source-stopped", "--resume"].includes(arg)) {
      if (flags.has(arg)) throw new RebuildCliError("参数不能重复。");
      flags.add(arg);
    } else {
      throw new RebuildCliError("不支持的参数。使用 --persona=ID [--avatar=ID] [--limit=N] [--yes --source-stopped] [--resume]；不再支持 staging/清空/噪音过滤参数。");
    }
  }
  const persona = values.get("persona");
  const avatar = values.get("avatar") ?? persona;
  if (!persona || !avatar || !/^[A-Za-z0-9_-]+$/.test(persona) || !/^[A-Za-z0-9_-]+$/.test(avatar)) {
    throw new RebuildCliError("必须显式指定合法的 --persona=ID；可选 --avatar=ID 使用相同 id 格式。");
  }
  const rawLimit = values.get("limit");
  const limit = rawLimit === undefined ? Infinity : Number(rawLimit);
  if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1)) {
    throw new RebuildCliError("--limit 必须是正整数。");
  }
  const yes = flags.has("--yes");
  const sourceStopped = flags.has("--source-stopped");
  if (yes && !sourceStopped) throw new RebuildCliError("写入必须同时提供 --yes --source-stopped；先停止应用和其它源/owner 写入者。");
  return { persona, avatar, yes, sourceStopped, resume: flags.has("--resume"), limit };
}

export interface ReplaySummary {
  completed: number;
  created: number;
  deduplicated: number;
  ratingFallbacks: number;
}

/** Injectable boundary for offline interruption/resume tests; no local checkpoint. */
export async function replayMessages(
  messages: Iterable<RebuildMessage>,
  planned: number,
  remember: (message: RebuildMessage) => Promise<unknown>,
  flush: () => Promise<void>,
  log: (line: string) => void = console.log,
): Promise<ReplaySummary> {
  const summary: ReplaySummary = { completed: 0, created: 0, deduplicated: 0, ratingFallbacks: 0 };
  for (const message of messages) {
    // Always show progress BEFORE persistence/model work, not only afterwards.
    log(`  #${message.seq} 开始 ${summary.completed + 1}/${planned} · ${message.role}`);
    try {
      const result = await remember(message);
      // Serial backpressure: do not accumulate an unbounded embedding queue.
      await flush();
      const status = result !== null && typeof result === "object"
        ? result as { created?: boolean; ratingFailed?: boolean } : {};
      if (status.created === true) summary.created++;
      if (status.created === false) summary.deduplicated++;
      if (status.ratingFailed) {
        summary.ratingFallbacks++;
        log(`  #${message.seq} 警告：初始评分不可用；原文已保存，保留默认强度，不自动重复评分。`);
      }
      summary.completed++;
      log(`  #${message.seq} 完成 ${summary.completed}/${planned} · 新增 ${summary.created} · 已有 ${summary.deduplicated} · 评分回退 ${summary.ratingFallbacks}`);
    } catch (error) {
          logWarn("data-rebuild", error);
      // Upstream exceptions may contain message text, HTTP bodies or credentials.
      throw new RebuildCliError(`#${message.seq} 持久化/处理失败，立即停止，未跳过后续消息。修复后原命令重跑；已持久化消息按同一 ID 去重。`);
    }
  }
  return summary;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.length === 1 && args[0] === "--help") {
    console.log("data-rebuild --persona=ID [--avatar=ID] [--limit=N] [--yes --source-stopped] [--resume]\n默认离线只读 dry-run。写入同一人格/像 owner；重跑按消息 ID 去重，不清空，不迁移旧记忆。\n--limit 限制从头扫描的合格消息数；继续有限重放请增大或去掉 limit。写入所需 .env 请仅在写入命令使用 Node --env-file=.env 加载。");
    return;
  }
  const options = parseRebuildArgs(args);
  console.log(`记忆重建 ${options.yes ? "WRITE" : "DRY-RUN（离线只读）"} · persona=${options.persona} · owner=${options.avatar}`);
  console.log("正在只读打开 chatlog 并固定 rowid 上界；尚未读取目标记忆或调用模型。");
  let reader: ChatRebuildReader;
  try { reader = new ChatRebuildReader(chatlogPath(), options.persona, options.avatar, 128, [MIRROR_CONVERSATION_ID]); }
  catch { throw new RebuildCliError("无法只读打开源 chatlog 或找不到指定 persona/avatar 的 bot 参与者；未写入目标。"); }
  try {
    console.log(`源快照已固定 · rowid <= ${reader.upperWatermark}；正在统计可见消息。`);
    const counts = reader.counts();
    const planned = Math.min(counts.eligible, options.limit);
    console.log(`总消息 ${counts.total} · 合格 ${counts.eligible} · 排除 ${counts.excluded} · 会话 ${counts.conversations} · 本次 ${planned}`);
    console.log("范围：成员/实际参与会话；保留归档、问候、主动/仅助手消息及媒体文字；排除删除、system/event、系统发送者、空白内容及镜像功能会话。不读取媒体文件。");
    if (options.resume) console.log("--resume：从头扫描，依赖权威消息 ID 幂等去重；不依赖本地断点，不重复评分。");
    if (!options.yes) {
      console.log("DRY-RUN 完成：未加载环境配置、未读取目标 owner、未发出网络请求、未写入任何数据。确认后停止源/目标写入者并加 --yes --source-stopped。");
      return;
    }
    if (planned === 0) { console.log("没有需要处理的可见消息；未打开目标。"); return; }

    // Keep all env/config/network-capable modules strictly behind write consent.
    console.log("正在加载应用同一 owner；只追加/去重，不清空、不导入旧 SQLite。目标缓存会加载完整 owner，非全流程常量内存。");
    const [{ MemoryStore }, { Extractor }, { readLlmConfig }, { rememberChatMessage }] = await Promise.all([
      import("../modules/agent/memory.ts"), import("../modules/agent/extract.ts"), import("../modules/shared/llm.ts"),
      import("../modules/agent/conversation-memory.ts"),
    ]);
    const memory = new MemoryStore(personaMemoryDir(options.avatar));
    const extractor = new Extractor(readLlmConfig());
    await memory.load();
    await memory.flushEmbeddings();
    const summary = await replayMessages(reader.messages(options.limit), planned,
      (message) => rememberChatMessage(memory, extractor, message),
      () => memory.flushEmbeddings());
    console.log(`重建完成 · 处理 ${summary.completed} · 新增 ${summary.created} · 已有 ${summary.deduplicated} · 评分回退 ${summary.ratingFallbacks}。应用继续使用同一 owner；无需切换。`);
  } finally {
    reader.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(`[重建失败] ${error instanceof RebuildCliError ? error.message : "源读取或目标操作失败，已停止；未跳过消息。检查配置/数据库后重跑，详细异常不输出以避免泄露内容或凭据。"}`);
    process.exitCode = 1;
  });
}
