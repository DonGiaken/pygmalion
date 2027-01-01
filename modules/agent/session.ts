/**
 * 会话层：把"她"完整封装起来。
 *
 * CLI（src/index.ts）和网页（src/server.ts）都用这个，
 * 避免两份逻辑各自漂移。
 *
 * 这里集中了：
 *   - 人格 / 记忆 / 情绪状态的加载与保存
 *   - 每轮的表达采样与 prompt 组装
 *   - 原始对话记忆及可选强度评分的后台调度
 *   - 主动搭话的判断
 */

import { randomUUID } from "node:crypto";
import { logError, logWarn } from "../shared/log.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { replyDelayMs } from "../shared/timing.ts";
import { chatlogPath, isTestMode } from "../shared/paths.ts";
import { DEFAULT_MEMORY_SOURCES, planMemoryQuery, type MemoryQueryPlan, type PlannerMessage } from "./memory-planner.ts";
import { RECALL_TOOL, runRecall } from "./recall.ts";
import { SEARCH_TOOL, TIME_TOOL, runSearch, runTime } from "./tools.ts";
import { ChatLog, type Message } from "../shared/chatlog/index.ts";

import {
  applyAgentTurn,
  applyFactStatus,
  applyGlobalDecay,
  applyIgnoredOutreach,
  applyMoodDelta,
  applyRelationDecay,
  applyUserTurn,
  composeAffect,
  defaultAffect,
  defaultRelationState,
  intimacyCeiling,
  loadAffect,
  loadGlobalAffect,
  saveAffect,
  saveGlobalAffect,
  shouldReachOut,
  splitAffect,
} from "./affect.ts";
import {
  bindAccount,
  contactForParticipant,
  ensureAvatarContact,
  ensureHostContact,
  getContact,
  getHostContact,
  loadRelationState,
  saveRelationState,
  type ContactRole,
} from "../shared/contacts.ts";
import {
  aggregateMoodDelta,
  loadImpressions,
} from "./impression.ts";
import { Extractor, generateSelfNarrative } from "./extract.ts";
import {
  applyModifiers,
  computeSignals,
  isSilenceReply,
  loadBehaviorForPersona,
  memoryMultipliers,
  renderDirective,
  renderGroupDirective,
  sampleTurn,
  type BehaviorSpec,
} from "./behavior.ts";
import { looksLikeQuestion } from "./expression.ts";
import { buildUserMessage, chat, chatWithTools, messageText, traceEvent, type ChatMessage, type LlmConfig } from "../shared/llm.ts";
import {
  addThought,
  dueThoughts,
  markThoughtOffered,
  resolveOfferedThoughts,
  sampleThoughtDelay,
  tickMind,
  type Mind,
  type Thought,
} from "./mind.ts";
import { MemoryStore, type MemoryWriteContext } from "./memory.ts";
import { avatarMemoryScope, MemoryConflictError } from "./memory/repository.ts";
import {
  defaultChatState,
  defaultVirgoState,
  activatePausedTopicForCue,
  activeTopicQuery,
  applyChatStateUpdate,
  carryIntoVirgoState,
  effectiveLengthBias,
  takeTopicSeeds,
  tickChatState,
  type ChatState,
  type TopicSeed,
  type VirgoState,
} from "./chat-state.ts";
import { conversationMemoryContext, rememberChatMessage, type ChatMemoryInput } from "./conversation-memory.ts";
import {
  bumpWorkingDrive,
  defaultWorkingDrives,
  WorkingMemoryStore,
  type WorkingDrives,
} from "./working-memory.ts";
import { PROJECT_ROOT, personaMemoryDir } from "../shared/paths.ts";
import { replyLanguageFor } from "./language.ts";
import {
  buildContextPrompt,
  buildIdentityPrompt,
  loadExpressionBaseline,
  loadPersona,
  nowLine,
  pureTimeAnswer,
  type LoadedPersona,
  type MemorySelection,
} from "./prompt.ts";
import { activeTopic } from "./chat-state.ts";
import { rngFromEnv } from "../shared/rng.ts";
import { describeEnergy, energyAt } from "./state.ts";
import type { Affect, Fact } from "./types.ts";

/**
 * 上下文窗口：她真正看得到的最近轮数（以 user 消息为界）。
 *
 * ★ 必须和 prompt.ts 里写的「你只看得到最近 N 轮」一致（N 来自 recentTurns）。
 *   窗口从聊天库按 conversationId 读取，每轮裁剪，恒定不变。2026-12 起扩到 24 轮。
 */
const CONTEXT_WINDOW_ROUNDS = 24;
/** 有时间范围的问题（“上上周我干了啥”）要看到足够多事件，而不是只取最相近的 12 条。 */
const TIME_RANGE_MEMORY_LIMIT = 100;

/**
 * 把对话窗口裁剪到最近 maxRounds 轮（以 user 消息为界）。
 *
 * ★ 以 user 消息为界而不是按条数切：一条 user 后面跟的若干条她的回复
 *   是一轮，不能从中间切开。裁剪只从最前面整轮移除。
 */
export function trimWindow(messages: ChatMessage[], maxRounds: number): ChatMessage[] {
  let userCount = 0;
  for (const m of messages) if (m.role === "user") userCount++;
  if (userCount <= maxRounds) return messages;

  const out = [...messages];
  while (userCount > maxRounds) {
    // 移除最前面**一整轮**：先清掉轮首可能残留的她的连发（属于已删轮），
    // 再删那条 user —— 保证窗口永远从 user 消息开始。
    while (out.length > 0 && out[0]!.role !== "user") out.shift();
    out.shift();
    userCount--;
  }
  // 最后再清一次轮首残留（首轮可能恰好以 user 开头，删完会留下它的连发）
  while (out.length > 0 && out[0]!.role !== "user") out.shift();
  return out;
}

/** 每多少轮用户发言重算一次她的自我描述（网页版不会"退出"，所以不能只靠 shutdown） */
const NARRATIVE_EVERY_TURNS = 10;

interface RespondOptions {
  messageId?: string | null;
  logUserMessage?: boolean;
  /** 这一条用户消息入聊天库的时间戳；recall 只翻比它更早的记录 */
  recallBeforeAt?: number;
  /**
   * Legacy image caller compatibility. Raw chat persistence always uses the durable
   * message content; this field cannot suppress a greeting, question or image message.
   */
  extractInput?: string;
  /** 这轮随用户消息直接发给主对话模型的图片（data URL），不再用 caption 代替。 */
  images?: readonly string[];
  /**
   * 本轮给模型看的用户文本；默认用 userText。图片消息用它避免把内部检索用的
   * caption 当作用户原话塞给模型。
   */
  modelText?: string;
  /**
   * 群聊连发保护：消息照常送达、写进窗口与记忆，但这一轮不生成回复。
   * 这是"对话过多"时的硬停；平时回不回由模型结合表达欲判断。
   */
  forceSilent?: boolean;
}

/**
 * 把模型输出切成多条消息。
 * 见 prompts/expression.md —— 每条消息占一行。
 */
/**
 * 把模型输出调整成**采样出来的条数**。
 *
 * ★ 为什么需要这一步：
 *   messageCount 是有概率分布的（1/2/3），但模型经常只写一行，
 *   于是"条数"永远等于 1 —— 概率算了，从没兑现。
 *   这里做的是把采样结果落实到发送层：不是改她的意图，是让条数真的发生。
 *
 * 规则：
 *   - 条数够了：原样
 *   - 条数超了：多余的行并进最后一条
 *   - 条数不够：按句末标点切开，均匀分配到目标条数
 */

/**
 * 把几句合并成一条消息。
 *
 * ★ 不能直接用换行拼：换行会被算进长度，而且真人发的长消息是
 *   "第一句。第二句。" 这样连着的，不是三行。
 *   只在两个西文词相邻时才补空格。
 */
function joinSentences(lines: readonly string[]): string {
  let out = "";
  for (const line of lines) {
    if (out.length === 0) {
      out = line;
      continue;
    }
    const prev = out[out.length - 1] ?? "";
    const next = line[0] ?? "";
    const bothLatin = /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next);
    out += (bothLatin ? " " : "") + line;
  }
  return out;
}

export function enforceMessageCount(lines: string[], target: number): string[] {
  if (lines.length === 0) return lines;
  if (target <= 1) return [joinSentences(lines)];
  if (lines.length >= target) {
    if (lines.length === target) return lines;
    const head = lines.slice(0, target - 1);
    return [...head, joinSentences(lines.slice(target - 1))];
  }

  // 条数不够：按句子切开重新分组
  const sentences = lines
    .join("\n")
    .split(/(?<=[。！？!?…~～])/u)
    .map((part) => part.trim())
    .filter(Boolean);

  if (sentences.length <= lines.length) return lines; // 切不动就保持原样

  const groups: string[] = [];
  const per = Math.ceil(sentences.length / target);
  for (let i = 0; i < sentences.length; i += per) {
    groups.push(sentences.slice(i, i + per).join(""));
  }
  return groups.slice(0, target);
}

export function splitMessages(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^[-*•]\s+/, ""))
    .filter((line) => line.length > 0);
}

/** 她"看到消息、想一下"的时间。精力越低越慢。 */
/**
 * "看到消息、想一下"的时间。
 *
 * ★ 必须和**要说的内容量**有关。
 *   原来只跟精力有关（固定 400 + (1-energy)*2600 ≈ 3 秒），
 *   结果是回一个"在"也要等 3.75 秒 —— 那是很明显的机器感。
 *   真人回一个字是 1 秒，回一段话才是 5 秒。
 *
 *   实测（第 36 轮）：感知延迟 p50 4.82s，其中 70% 是这个模拟延迟，
 *   而不是真实的模型调用（p50 1.33s）。
 */
export function thinkDelayMs(energy: number, replyChars = 20, userText = ""): number {
  return replyDelayMs({ energy, replyChars, userText });
}

export function interMessageDelayMs(text: string): number {
  return 350 + text.length * 45;
}

export interface SessionState {
  personaId: string;
  displayName: string;
  typeLabel: string;
  chronotype: string;
  model: string;
  energy: number;
  energyText: string;
  mood: number;
  moodBaseline: number;
  intimacy: number;
  withdrawal: number;
  factCount: number;
  archived: number;
}

export class Session {
  personaId: string;
  /** 这个会话属于哪个像、哪个联系人；多联系人隔离的根。 */
  avatarId: string;
  contactId: string;
  contactRole: ContactRole;
  /** 给提示词/抽取用的当前联系人称呼：host 用「他」，guest 用显示名。 */
  contactLabel: string;
  persona: LoadedPersona;
  baseline: string;
  memory: MemoryStore;
  affect: Affect;
  llm: LlmConfig;
  memoryDir: string;
  archived: number;

  private extractor: Extractor;
  private rng: () => number;
  /** 送给模型的对话上下文（内存态窗口，启动时从聊天库回灌） */
  private messages: ChatMessage[];
  /** 同一用户消息只规划一次；到达时触发召回，组装 prompt 时复用。 */
  private memoryPlans = new Map<string, MemoryQueryPlan>();
  private proactiveSent = false;
  private userEngaged = false;
  private userTurns = 0;
  private busy = false;
  /**
   * 话量潜变量（0–1），会话级、会漂移。
   * 见 src/expression.ts 的 driftVerbosity —— 这是"聊开了话变多"的实现。
   */
  private verbosity = Number(process.env["PYGMALION_VERBOSITY"] ?? 0.3);
  /** 参数化行为模型（virgo/behavior.json） */
  private behavior: BehaviorSpec;
  /** 上一轮她是否选择了不回复（采样结果，不是出错） */
  lastTurnSilent = false;
  /** 上一轮采样出的目标字数（调试用） */
  lastTurnTargetChars = 0;
  /** 上一轮是否命中"不打标点"（调试用） */
  lastTurnBare = false;
  /** 余念统计：尝试 / 有效 / 被判无 */
  afterthoughtStats = { attempts: 0, valid: 0, discarded: 0 };
  /** 余念：没当场说出来的后续想法 */
  private mind: Mind;
  /** 当前会话的短期工作状态（话题 / 未接上的线索 / 语气 / 长度倾向） */
  private chatState: ChatState;
  /** Virgo 自己的短期状态（跨会话，会衰减回基准） */
  private virgoState: VirgoState;
  /** 短时工作记忆（Surreal 独立 owner）：余念、当前会话状态、话题候选 */
  private workingMemory: WorkingMemoryStore;
  /** 可能触发主动话题的候选（先落在工作记忆里，后续接触发链） */
  private topicOpportunities: TopicSeed[];
  /** 她自己的驱动力：表达欲 / 分享欲。只属于这个像，在这个像自己的会话间共享。 */
  private drives: WorkingDrives;

  /** 聊天记录库（注入才有"翻记录"能力；为 null 时她只能看窗口） */
  private chatlog: ChatLog | null = null;
  private chatlogConversationId: string | null = null;
  private participantNames = new Map<string, string>();
  private selfParticipantId: string | null = null;
  private userParticipantId: string | null = null;
  /** 发送层已保存、尚未轮到 respond 的消息；按真实记录 id 复用，不再双写。 */
  private pendingUserMessages = new Map<string, Message>();
  /** Source identity when chat logging is disabled/unavailable; reused by the matching respond. */
  private pendingLocalUserInputs = new Map<string, ChatMemoryInput>();
  /** 后台记忆抽取等写回必须被 flush/shutdown 等到。 */
  private pendingTasks = new Set<Promise<void>>();
  private initialization: Promise<void> | null = null;
  private memoryWriteFailure: Error | null = null;
  /** 旧的无 scope 记忆只允许 host 的当前会话兼容；guest 永远关闭。 */
  private includeLegacyMemory = false;
  /**
   * 群聊会话：一个群共享一个窗口/记忆 scope，但每收到一条消息都要把
   * contactId / userParticipantId / 关系切到当前发言者。
   */
  private groupConversation = false;

  constructor(
    personaId: string,
    llm: LlmConfig,
    chatlogOptions?: {
      chatlog: ChatLog;
      conversationId: string;
      selfParticipantId: string;
      userParticipantId: string;
      participantNames: Map<string, string>;
      /** 当前像 / 联系人；缺省时按默认像 + host 处理。 */
      avatarId?: string;
      contactId?: string;
      /** 仅 host 的旧记录兼容；guest 不应打开。 */
      includeLegacyMemory?: boolean;
      /** 群聊：不把当前发言者绑定到该群的 avatar_contacts（那是 1:1 映射）。 */
      groupConversation?: boolean;
    },
    /**
     * 记忆目录覆盖 —— 「像」用：
     * 同一个像里切换人格时，记忆目录指向像的记忆宿主（像 id），
     * 于是记忆/状态/聊天历史连贯，只有"她是谁"换了。
     */
    memoryDirOverride?: string,
  ) {
    this.personaId = personaId;
    this.llm = llm;
    this.persona = loadPersona(personaId);

    if (chatlogOptions) {
      this.chatlog = chatlogOptions.chatlog;
      this.chatlogConversationId = chatlogOptions.conversationId;
      this.selfParticipantId = chatlogOptions.selfParticipantId;
      this.userParticipantId = chatlogOptions.userParticipantId;
      this.participantNames = chatlogOptions.participantNames;
      this.groupConversation = chatlogOptions.groupConversation === true;
    } else if (process.env["PYGMALION_NO_CHATLOG"] !== "1") {
      // ★ 没显式注入时，默认也写聊天库。
      //   否则命令行聊过的话永远不出现在界面里 ——
      //   "聊天工具中显示以往所有记录"就漏了一半。
      try {
        this.attachDefaultChatLog(personaId);
      } catch (error) {
        logWarn("session/attachDefaultChatLog", error);
        /* 打不开就算了，不能因为记录功能拖垮对话 */
      }
    }
    // 身份：一个像 + 一个联系人。默认是 host；guest 必须由调用方显式指定。
    this.avatarId = chatlogOptions?.avatarId
      ?? (memoryDirOverride ? basename(memoryDirOverride) : personaId);
    const requestedContactId = chatlogOptions?.contactId;
    let contact = requestedContactId
      ? (requestedContactId === "host" ? (getHostContact() ?? getContact(requestedContactId)) : getContact(requestedContactId))
      : getHostContact();
    if (!contact) {
      if (requestedContactId && requestedContactId !== "host") {
        throw new Error(`没有这个联系人：${requestedContactId}`);
      }
      contact = ensureHostContact({
        participantId: this.userParticipantId ?? "",
        displayName: this.userParticipantId
          ? (this.participantNames.get(this.userParticipantId) ?? "你")
          : "你",
      });
    }
    this.contactId = contact.id;
    this.contactRole = contact.role;
    this.contactLabel = contact.role === "host" ? "他" : (contact.displayName.trim() || "对方");

    // 账号归属要明确；已有绑定不覆盖，避免把 root/guest 静默合并。
    // 群聊里的当前发言人可能是另一个像（bot 参与者），不是账号主人，不在这里绑定。
    if (this.userParticipantId && !this.groupConversation) {
      const mapped = contactForParticipant(this.userParticipantId);
      if (!mapped) bindAccount(this.userParticipantId, contact.id, "web");
      else if (mapped.id !== contact.id) {
        throw new Error(`账号已绑定给另一个联系人：${this.userParticipantId}`);
      }
    }
    if (this.chatlog && this.chatlogConversationId && !this.groupConversation) {
      ensureAvatarContact(this.avatarId, this.contactId, this.chatlogConversationId);
    }

    // 旧记录没有 scope，是单联系人时期的事实；只有 host 当前会话可以兼容。
    const singleContact = this.chatlog === null || (
      this.participantNames.size === 2 &&
      this.selfParticipantId !== this.userParticipantId &&
      this.participantNames.has(this.selfParticipantId ?? "") &&
      this.participantNames.has(this.userParticipantId ?? "")
    );
    this.includeLegacyMemory = !this.groupConversation && singleContact && this.contactRole === "host"
      && (chatlogOptions?.includeLegacyMemory ?? true);
    this.baseline = loadExpressionBaseline();

    this.memoryDir = memoryDirOverride ?? personaMemoryDir(personaId);
    mkdirSync(this.memoryDir, { recursive: true });

    this.memory = new MemoryStore(this.memoryDir);
    this.workingMemory = new WorkingMemoryStore(this.memoryDir);

    const now = new Date();
    this.affect = defaultAffect(this.persona.config.moodBaseline ?? 0.1, now);
    this.migrateLegacyAffect();
    this.refreshAffectFromStorage(now);
    this.archived = 0;

    this.behavior = loadBehaviorForPersona(personaId);
    // ★ 外部见闻：只在会话开始时施加一次极小的情绪偏移。
    //   每轮都施加会累积，那就不是"轻轻影响"了。
    //   spec §2.2：外部互动只能写 state，永远不写 identity / facts。
    const impressions = loadImpressions(this.memoryDir);
    if (impressions.length > 0) {
      const delta = aggregateMoodDelta(impressions, now);
      if (delta !== 0) {
        this.affect = applyMoodDelta(this.affect, delta);
        this.save();
      }
    }
    this.mind = { lastTick: now.toISOString(), thoughts: [] };
    this.chatState = defaultChatState(this.stateConversationId(), now);
    this.virgoState = defaultVirgoState(now);
    this.topicOpportunities = [];
    this.drives = defaultWorkingDrives(now);
    this.extractor = new Extractor(llm, this.persona.config.pronoun ?? "她");
    this.rng = rngFromEnv();
    this.messages = [];
  }

  /**
   * 群聊里切换当前发言者：要保留上一个发言者的关系状态，再用新发言者的
   * 关系/聊天账号继续同一份群窗口。窗口和记忆 scope 不变。
   */
  setGroupSpeaker(input: {
    contactId: string;
    userParticipantId: string;
    label: string;
    participantNames?: Map<string, string>;
  }): void {
    if (!this.groupConversation) {
      throw new Error("只有群聊会话可以切换发言者");
    }
    this.save();
    const contact = getContact(input.contactId);
    if (!contact) throw new Error(`没有这个联系人：${input.contactId}`);
    this.contactId = contact.id;
    this.contactRole = contact.role;
    this.contactLabel = input.label || (contact.role === "host" ? "他" : contact.displayName) || "群成员";
    this.userParticipantId = input.userParticipantId;
    if (input.participantNames) this.participantNames = input.participantNames;
    this.refreshAffectFromStorage(this.clock());
  }

  /** 所有入口先等待权威快照；初始化失败不伪装成空记忆。 */
  /** 视图是否已初始化过（未初始化 = 纯聊天窗口场景，绝不碰 SurrealDB）。 */
  get isViewReady(): boolean {
    return this.viewInitPromise !== null || this.initialization !== null;
  }

  /** 轻量视图初始化：加载窗口/状态，**不碰长期记忆**（切换像、状态轮询用）。
   *  长期记忆 owner 快照下载 + 向量补算是重操作——只是切换聊天对象/看面板
   *  不应该把整个记忆图谱拉进内存。真正发消息时 ready() 再补记忆加载。 */
  private viewInitPromise: Promise<void> | null = null;
  readyView(): Promise<void> {
    if (this.initialization) return this.initialization;
    if (this.viewInitPromise) return this.viewInitPromise;
    const init = (async () => {
      await this.workingMemory.load();
      const now = this.clock();
      const conversation = await this.workingMemory.loadConversation(
        this.stateConversationId(),
        now,
        { legacyFallback: this.contactRole === "host" },
      );
      const global = await this.workingMemory.loadGlobal(now);
      this.chatState = conversation.chatState;
      this.mind = conversation.mind;
      this.topicOpportunities = conversation.topicOpportunities;
      this.virgoState = global.virgoState;
      this.drives = global.drives;
      this.messages = this.recentWindowFromChatlog();
    })();
    this.viewInitPromise = init;
    init.catch((error: unknown) => {
      logError("session/init-view", error, { stack: (error as Error)?.stack });
      if (this.viewInitPromise === init) this.viewInitPromise = null;
    });
    return init;
  }

  ready(): Promise<void> {
    if (this.initialization) return this.initialization;
    const init = (async () => {
      // 视图初始化若已跑过，先补记忆部分（记忆加载是重操作，只在真正需要时做）
      if (!this.viewInitPromise) await this.readyView();
      await this.memory.load();
      // ★ 遗忘维护不在这里：它是日更型后台任务（server.ts 的定时器），
      //   会话初始化不再背全店候选扫描 + 批量 UPDATE + CAS 的成本。
      // ★ 视图初始化时记忆还没加载，窗口里的图片 caption 是占位——
      //   记忆加载完成后重建窗口，把 caption 补回来。
      this.messages = this.recentWindowFromChatlog();
    })();
    this.initialization = init;
    // 初始化失败不要永久缓存 rejected promise，允许后续请求在数据库恢复后重试。
    init.catch((error: unknown) => {
      logError("session/init", error);
      if (this.initialization === init) this.initialization = null;
    });
    return init;
  }

  /**
   * 从聊天库载入当前会话的最近窗口。
   *
   * 聊天库是原始对话的唯一持久源；长期记忆只负责语义回忆。
   * 按 conversationId 取，所以不同联系人/房间的窗口不会互相串。
   * 历史文件（history.jsonl）不再读取。
   */
  private recentWindowFromChatlog(excludeMessageId?: string): ChatMessage[] {
    if (!this.chatlog || !this.chatlogConversationId) return [];
    const collected: Message[] = [];
    let before: number | undefined;
    let beforeSeq: number | undefined;
    // 每页 200 条；只为了凑够最近 24 个用户轮次，正常会话一页就够。
    for (let pageNo = 0; pageNo < 50; pageNo++) {
      const page = this.chatlog.listMessages({
        conversationId: this.chatlogConversationId,
        limit: 200,
        ...(before === undefined ? {} : { before, beforeSeq }),
      });
      if (page.length === 0) break;
      collected.unshift(...page);
      const rounds = collected
        .filter((message) => this.isWindowMessage(message))
        .filter((message) => message.id !== excludeMessageId)
        .filter((message) => message.senderId !== this.selfParticipantId).length;
      if (rounds > CONTEXT_WINDOW_ROUNDS) break;
      if (page.length < 200) break;
      const first = page[0]!;
      before = first.createdAt;
      beforeSeq = first.seq;
    }
    const window = collected
      .filter((message) => this.isWindowMessage(message))
      .filter((message) => message.id !== excludeMessageId)
      .map((message) => ({
        role: message.senderId === this.selfParticipantId ? ("assistant" as const) : ("user" as const),
        content: this.windowContent(message),
      }));
    return trimWindow(window, CONTEXT_WINDOW_ROUNDS);
  }

  private isWindowMessage(message: Message): boolean {
    return message.type === "text" || message.type === "image";
  }

  /**
   * 聊天库里的图片消息只存附件路径；给模型的窗口必须还是她当时看到的文字。
   * 图像存储保持原样（文件 + 记忆表征），这里只按 messageId 找回 caption。
   */
  private windowContent(message: Message): string {
    if (message.type !== "image") {
      if (!this.groupConversation) return message.content;
      const name = this.speakerName(message);
      return `${name}：${message.content}`;
    }
    const isSelf = message.senderId === this.selfParticipantId;
    const options = { scopeId: this.memoryScopeId, includeLegacy: this.includeLegacyMemory };
    // ★ 视图初始化（readyView）不加载记忆：窗口里的图片标题找回依赖记忆图谱，
    //   没加载时跳过——发消息时 ready() 会加载，届时窗口重建即补齐。
    //   测试替身没有 isLoaded（undefined）按"已加载"处理，保持旧行为。
    if (this.memory.isLoaded === false) {
      return isSelf ? "（你发了一张图片）" : (this.contactLabel || "他") + "发了一张图片";
    }
    const imageId = this.memory.findImageByMessageId(message.id, options);
    const caption = imageId
      ? this.memory.recallImage(imageId, options).main?.text?.replace(/^他给我看过一张照片[，,]\s*/, "") ?? null
      : null;
    if (isSelf) return caption ? `（你发了一张图片：${caption}）` : "（你发了一张图片）";
    const from = this.groupConversation
      ? this.speakerName(message)
      : (this.contactLabel || "他");
    return caption
      ? `（${from}发来一张图片，你看到的是：${caption}）`
      : `（${from}发来一张图片，但你没能看清里面是什么）`;
  }

  private speakerName(message: Message): string {
    return this.participantNames.get(message.senderId)
      ?? (message.senderId === this.userParticipantId
        ? this.contactLabel
        : (this.groupConversation ? "群成员" : "他"));
  }

  /** 群聊里其他成员的名字（去重、不含自己），给提示词用。 */
  private groupMemberNames(): string[] {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const [participantId, name] of this.participantNames) {
      if (participantId === this.selfParticipantId) continue;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    return names;
  }

  private selfGroupName(): string {
    return this.participantNames.get(this.selfParticipantId ?? "")
      ?? this.persona.config.displayName
      ?? this.personaId;
  }

  // ------------------------------------------------------------ 查询

  /**
   * 当前时间 —— 统一入口。
   *
   * ★ 为什么不能直接用 new Date()：
   *   PYGMALION_NOW 之前只在 respond() 里生效，而 energyNow() 还在用真实时钟。
   *   结果测试锚定到 15:00 时，判断"她醒着吗"仍按真实时间（半夜）算 ——
   *   于是"久未联系她会先开口"这条测试半夜必挂、下午必过。
   *   时间锚点必须**所有地方一致**，否则等于没锚。
   */
  private clock(): Date {
    const pinned = process.env["PYGMALION_NOW"];
    return pinned ? new Date(pinned) : new Date();
  }

  /** 会话状态按 conversationId 隔离；没有聊天库的本地会话用 local。 */
  private stateConversationId(): string {
    return this.chatlogConversationId ?? "local";
  }

  /**
   * 短时工作记忆写回。旧 chats/*.json、minds/*.json 的读写已全部停掉；
   * 这里只写 SurrealDB 里的 working owner 文档。
   */
  private async persistConversationWorkingMemory(): Promise<void> {
    await this.ready();
    await this.workingMemory.saveConversation({
      conversationId: this.stateConversationId(),
      chatState: this.chatState,
      mind: this.mind,
      topicOpportunities: this.topicOpportunities,
      updatedAt: this.clock().toISOString(),
    });
  }

  private async persistGlobalWorkingMemory(): Promise<void> {
    await this.ready();
    await this.workingMemory.saveGlobal({
      virgoState: this.virgoState,
      drives: this.drives,
      updatedAt: this.clock().toISOString(),
    });
  }

  private async saveMindCache(): Promise<void> {
    await this.persistConversationWorkingMemory();
  }

  /** 同步代码里要写回这个像自己的状态时用；失败进 trackEphemeral 日志，不阻断发送。 */
  private saveGlobalSoon(): void {
    this.trackEphemeral(this.persistGlobalWorkingMemory());
  }

  /**
   * 旧 affect.json 是单联系人时代的完整状态。
   * 第一次遇到时把关系字段归给 host，文件只保留这个像自己的 mood；幂等。
   */
  private migrateLegacyAffect(): void {
    const path = join(this.memoryDir, "affect.json");
    if (!existsSync(path)) return;
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      raw = parsed as Record<string, unknown>;
    } catch (error) {
      logWarn("session/migrateLegacyAffect", error);
      return;
    }
    const legacy = ["intimacy", "withdrawal", "lastUserAt", "lastAgentAt", "unansweredOutreach", "ended", "cares"]
      .some((key) => key in raw);
    if (!legacy) return;
    const full = loadAffect(path, this.persona.config.moodBaseline ?? 0.1);
    const { global, relation } = splitAffect(full);
    const host = getHostContact();
    if (host && !loadRelationState(this.avatarId, host.id)) {
      saveRelationState(this.avatarId, host.id, relation);
    }
    saveGlobalAffect(path, global);
  }

  /** 从持久层取这个像最新的状态 + 当前关系；各自按自己的时间衰减。 */
  private refreshAffectFromStorage(now: Date): void {
    if (!this.avatarId || !this.contactId) return;
    const baseline = this.persona.config.moodBaseline ?? 0.1;
    const global = applyGlobalDecay(loadGlobalAffect(join(this.memoryDir, "affect.json"), baseline), now);
    const stored = loadRelationState(this.avatarId, this.contactId);
    const relation = applyRelationDecay(
      stored ? { ...defaultRelationState(now), ...stored } : defaultRelationState(now),
      now,
    );
    this.affect = composeAffect(global, relation);
  }

  private async saveChatStateCache(): Promise<void> {
    await this.persistConversationWorkingMemory();
  }

  private async saveVirgoStateCache(): Promise<void> {
    await this.persistGlobalWorkingMemory();
  }

  /** 缓存是 short-lived 的：失败只记账，不影响长期记忆的失败语义。 */
  private trackEphemeral(task: Promise<unknown>): void {
    const tracked = task.then(() => {}, (error) => {
      logError("session/chat-state", error);
      traceEvent("chat-state-failed", { message: String(error) });
    });
    this.pendingTasks.add(tracked);
    void tracked.then(() => this.pendingTasks.delete(tracked));
  }

  energyNow(): number {
    const config = this.persona.config;
    return energyAt(this.clock(), config.chronotype, config.chronotypeDrift);
  }

  get isBusy(): boolean {
    return this.busy;
  }

  /** 最近若干轮对话（供照见逻辑取"你最近说的话"） */
  recentTurns(n: number) {
    return this.messages.slice(-n);
  }

  /** 轻量状态（聊天窗口/轮询用）：只用配置文件与状态文件，不碰 SurrealDB。 */
  lightStateSummary(): SessionState {
    const config = this.persona.config;
    this.refreshAffectFromStorage(this.clock());
    const energy = this.energyNow();
    return {
      personaId: this.personaId,
      displayName: config.displayName ?? this.personaId,
      typeLabel: config.typeLabel ?? "?",
      chronotype: config.chronotype === "night" ? "夜型" : "晨型",
      model: this.llm.model,
      energy,
      energyText: describeEnergy(energy).split("\n")[0] ?? "",
      mood: this.affect.mood,
      moodBaseline: this.affect.moodBaseline,
      intimacy: this.affect.intimacy,
      withdrawal: this.affect.withdrawal,
      factCount: 0,
      archived: 0,
    };
  }

  stateSummary(): SessionState {
    const config = this.persona.config;
    this.refreshAffectFromStorage(this.clock());
    const energy = this.energyNow();
    return {
      personaId: this.personaId,
      displayName: config.displayName ?? this.personaId,
      typeLabel: config.typeLabel ?? "?",
      chronotype: config.chronotype === "night" ? "夜型" : "晨型",
      model: this.llm.model,
      energy,
      energyText: describeEnergy(energy).split("\n")[0] ?? "",
      mood: this.affect.mood,
      moodBaseline: this.affect.moodBaseline,
      intimacy: this.affect.intimacy,
      withdrawal: this.affect.withdrawal,
      factCount: this.memory.factCount,
      archived: this.archived,
    };
  }

  async memorySummary(): Promise<Array<{
    id: string;
    text: string;
    confidence: number;
    importance: number;
    source: string;
  }>> {
    // ★ 切换像/轮询面板时记忆可能还没加载（readyView 不碰记忆）——返回空，
    //   等真正聊过一轮、记忆加载后再显示。绝不为看面板把整个图谱拉进内存。
    if (this.memory.isLoaded === false) return [];
    // ★ 面板要能看到全部记忆（含浏览见闻），单独列出 source 便于区分
    const top = await this.memory.recallTop(50, ["user", "inference", "browse"], {
      scopeId: this.memoryScopeId,
      includeLegacy: this.includeLegacyMemory,
    });
    return top.map((fact) => ({
      id: fact.id,
      text: fact.text,
      confidence: fact.confidence,
      importance: fact.importance,
      source: fact.source,
    }));
  }

  /** 纠正她记错的东西 */
  async forget(id: string): Promise<boolean> {
    await this.ready();
    await this.memory.refresh();
    return this.memory.forget(id);
  }

  /** 她最近连续问了几轮 —— 防止连珠炮（见 src/expression.ts） */
  private countConsecutiveQuestions(): number {
    let count = 0;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const turn = this.messages[i];
      if (!turn || turn.role !== "assistant") break;
      if (looksLikeQuestion(messageText(turn))) count++;
      else break;
    }
    return count;
  }

  // ------------------------------------------------------------ 抽取

  /** 这个 Session 实际读写的聊天会话 id（群聊 / 直聊不同）。 */
  get conversationId(): string | null {
    return this.chatlogConversationId;
  }

  private get memoryScopeId(): string {
    // 定稿规则（plan-avatar-chat.md §1.5-2）：同一个像的所有会话共用记忆池。
    if (this.avatarId) return avatarMemoryScope(this.avatarId);
    return `${this.personaId}:${this.chatlogConversationId ?? "local"}`;
  }

  /** 保存/复用原始消息身份，所有重试共享同一 evidence / episode。 */
  private userMemoryInput(
    text: string,
    options: { messageId?: string | null; logUserMessage?: boolean; recallBeforeAt?: number },
    now: Date,
  ): ChatMemoryInput {
    const localInputs = this.pendingLocalUserInputs ??= new Map();
    const localInput = options.messageId ? localInputs.get(options.messageId) :
      [...localInputs.values()].find((input) => input.text === text &&
        (options.recallBeforeAt === undefined || input.createdAt === options.recallBeforeAt));
    if (localInput) {
      localInputs.delete(localInput.id);
      return localInput;
    }
    let message: Message | null = null;
    if (options.messageId) {
      message = this.pendingUserMessages.get(options.messageId) ?? null;
      if (!message && this.chatlog) {
        try {
          message = this.chatlog.getMessage(options.messageId);
        } catch (error) {
          logWarn("session/getMessage", error);
          /* 记录库故障时仍保留本轮稳定 id，但不伪造已持久化的 sourceRef。 */
        }
      }
    } else if (options.logUserMessage === false) {
      // 老发送层可能没传服务端生成的 id；只复用已排队的真实消息。
      message = [...this.pendingUserMessages.values()].find((m) =>
        m.content === text && (options.recallBeforeAt === undefined || m.createdAt === options.recallBeforeAt),
      ) ?? null;
    }
    if (message && (message.conversationId !== this.chatlogConversationId || message.senderId !== this.userParticipantId)) {
      message = null;
    }
    if (!message && options.logUserMessage !== false) {
      message = this.logToChatLog(text, true, options.messageId ?? randomUUID());
    }
    if (message) this.pendingUserMessages.delete(message.id);
    const messageId = message?.id ?? options.messageId ?? randomUUID();
    return {
      id: messageId, conversationId: message?.conversationId ?? this.chatlogConversationId ?? "local",
      senderId: message?.senderId ?? this.userParticipantId ?? "local-user",
      observerId: this.personaId, role: "user", text: message?.content ?? text,
      createdAt: message?.createdAt ?? options.recallBeforeAt ?? now.getTime(),
      scopeOverride: this.memoryScopeId,
    };
  }

  private async rememberInput(input: ChatMemoryInput, touchRelated = true): Promise<boolean> {
    await this.ready();
    try {
      await this.memory.refresh();
    } catch (error) {
      logWarn("session/remember-refresh", error);
    }
    const result = await rememberChatMessage(this.memory, this.extractor, input);
    if (result.ratingFailed) traceEvent("memory-rating-failed", { messageId: input.id });
    if (result.created && input.role === "user") {
      this.affect = applyFactStatus(this.affect, [result.fact], new Date(input.createdAt));
      if (result.moodDelta !== 0) this.affect = applyMoodDelta(this.affect, result.moodDelta);
      this.save();
    }
    // 每条新消息写完原文和初始强度后，都以此句为线索查询并激活相关记忆。
    // 不等回复成功、不等模型是否选用；这是消息到达/真正发出时的固定动作。
    if (result.created && touchRelated) await this.retrieveAndActivateForMessage(input);
    return result.created;
  }

  /**
   * 人类问题 -> 检索条件。一次独立 LLM 请求；结果按 messageId 复用。
   * 规划器只返回白名单条件，不返回 SQL；失败时退回原句语义检索并记录错误。
   */
  private planningHistory(): PlannerMessage[] {
    return this.messages
      .slice(-6)
      .map((message) => ({ role: message.role, content: messageText(message).slice(0, 1000) }))
      .filter((message) => message.content.trim().length > 0);
  }

  private async planForMessage(input: ChatMemoryInput): Promise<MemoryQueryPlan> {
    const cached = this.memoryPlans.get(input.id);
    if (cached) return cached;
    let plan: MemoryQueryPlan;
    if (input.role !== "user" || isTestMode()) {
      plan = { query: input.text, sources: [...DEFAULT_MEMORY_SOURCES] };
    } else {
      plan = await planMemoryQuery(
        input.text,
        new Date(input.createdAt),
        this.llm,
        this.planningHistory(),
      );
    }
    this.memoryPlans.set(input.id, plan);
    while (this.memoryPlans.size > 32) {
      const oldest = this.memoryPlans.keys().next().value;
      if (oldest === undefined) break;
      this.memoryPlans.delete(oldest);
    }
    return plan;
  }

  /**
   * 每条真实到达/发出的消息都做一次相关记忆检索并写回激活。
   * 消息原文已经入账；这里只负责“以此句为线索查询并增强/修改相关记忆”。
   * 用户消息的主检索在提示词组装时执行；这里用于助手消息（实际发送后）
   * 以及不走提示词的纯时间快捷路径。
   */
  private async retrieveAndActivateForMessage(input: ChatMemoryInput): Promise<void> {
    const text = input.text.trim();
    if (!text) return;
    const now = new Date(input.createdAt);
    const scopeId = this.avatarId ? avatarMemoryScope(this.avatarId) : `${input.observerId}:${input.conversationId}`;
    const plan = await this.planForMessage(input);
    const memoryQuery = plan.query;
    const baseOptions = {
      scopeId,
      includeLegacy: this.includeLegacyMemory,
      ...(plan.createdFrom === undefined ? {} : { createdFrom: plan.createdFrom }),
      ...(plan.createdTo === undefined ? {} : { createdTo: plan.createdTo }),
    };
    const options = { ...baseOptions, sources: plan.sources };
    try {
      if (plan.sources.length > 0) await this.memory.prepareRetrieval(memoryQuery, options);
    } catch (error) {
      logWarn("session/activation-retrieval", error);
    }
    const memoryLimit = plan.createdFrom !== undefined || plan.createdTo !== undefined
      ? TIME_RANGE_MEMORY_LIMIT : 12;
    // 测试替身可能没有远程召回方法：有就用（数据库下推），没有回退同步本地检索。
    const memoryAny = this.memory as MemoryStore & {
      retrieve?: (query: string, limit: number, now: Date, options: unknown) => Fact[];
      associationsOf?: (ids: readonly string[], options: unknown) => unknown;
      spread?: (ids: readonly string[], now: Date, options: unknown) => Fact[];
    };
    let direct: Fact[] = [];
    let hints: Map<string, Array<{ id: string; text: string; kind: string; strength: number; source?: string }>> = new Map();
    let related: Fact[] = [];
    try {
      direct = plan.sources.length > 0
        ? (typeof memoryAny.recallRetrieve === "function"
          ? await memoryAny.recallRetrieve(memoryQuery, memoryLimit, now, options)
          : memoryAny.retrieve?.(memoryQuery, memoryLimit, now, options) ?? [])
        : [];
      hints =
        typeof memoryAny.recallAssociations === "function"
          ? await memoryAny.recallAssociations(direct.map((fact) => fact.id), options)
          : (memoryAny.associationsOf?.(direct.map((fact) => fact.id), options)
            ?? new Map()) as Map<string, Array<{ id: string; text: string; kind: string; strength: number; source?: string }>>;
      related = typeof memoryAny.recallSpread === "function"
        ? await memoryAny.recallSpread(direct.map((fact) => fact.id), now, options)
        : memoryAny.spread?.(direct.map((fact) => fact.id), now, options) ?? [];
    } catch (error) {
      // ★ 健壮性：远程召回失败（断连/超时）降级为空召回继续本轮，
      //   绝不因一次数据库操作让整条消息失败（12-30 事故的触发点之一）。
      logWarn("session/activation-recall", error);
      direct = [];
      hints = new Map();
      related = [];
    }
    const directIds = [...new Set(direct.map((fact) => fact.id))];
    const associatedIds = [...new Set([
      ...direct.flatMap((fact) => (hints.get(fact.id) ?? []).map((hint) => hint.id)),
      ...related.map((fact) => fact.id),
    ])].filter((id) => !directIds.includes(id));
    const turnId = conversationMemoryContext(input).episodeId;
    try {
      await this.memory.recordActivation({
        turnId, now, scopeId, includeLegacy: this.includeLegacyMemory, ids: directIds, mode: "attended",
      });
    } catch (error) {
      if (error instanceof MemoryConflictError) {
        logWarn("session/activation-write", error);
      } else {
        throw error;
      }
    }
    await this.memory.recordActivation({
      turnId, now, scopeId, includeLegacy: this.includeLegacyMemory, ids: associatedIds, mode: "associated",
    });
  }

  /** 这轮真正出现在提示词里的语义事实（不把原文消息和浏览见闻当"已回想的事实"）。 */
  private async recalledForModule(selection: MemorySelection): Promise<Array<{ id: string; text: string }>> {
    const selected = [...new Set([...selection.directIds, ...selection.associatedIds])];
    if (selected.length === 0) return [];
    // 远程模式本地镜像恒空（this.memory.facts 恒 []，抽取器从未拿到回想上下文）；
    // 改走 remoteTraceByIds（DB 端按 id 取）。
    const facts = this.memory.isRemote
      ? await this.memory.remoteTraceByIds(selected, {
          scopeId: this.memoryScopeId, includeLegacy: this.includeLegacyMemory,
        })
      : this.memory.facts;
    return facts
      .filter((fact) =>
        selected.includes(fact.id) &&
        fact.kind === "fact" &&
        fact.source !== "browse" &&
        (fact.binding?.representation === "semantic" || !fact.binding))
      .slice(0, 12)
      .map((fact) => ({ id: fact.id, text: fact.text }));
  }

  /**
   * 从用户这句话提炼事实 —— **在回想之后**才写入。
   *
   * ★ 顺序是刻意的（人类作者要求）：
   *   先检索旧记忆并注入本轮提示词，再把这一轮提炼出的新事实写回。
   *   这样新事实不会立刻挤进同一轮的回忆，也不会自己引用自己。
   *   传入的 recalled 只用于判断"用户是否明确说某件旧事已经结束"。
   *   模型调用失败只是"这轮没提炼出东西"；数据库写入失败仍会由 flush 暴露。
   */
  private async extractFactsAfterRecall(
    input: ChatMemoryInput,
    context: MemoryWriteContext,
    selection: MemorySelection,
  ): Promise<void> {
    if (input.role !== "user") return;
    const recalled = await this.recalledForModule(selection);

    const result = await this.extractor.extractFacts({
      text: input.text,
      occurredAt: new Date(input.createdAt),
      recalled,
      subject: this.contactLabel,
    });
    if (result.facts.length === 0 && result.invalidates.length === 0) return;

    // 只允许结束这轮真的回忆起来、且属于当前会话的旧事实。
    const known = new Set(recalled.map((fact) => fact.id));
    const invalidates = result.invalidates.filter((item) => known.has(item.id));
    const occurredSec = Math.floor(input.createdAt / 1000);
    // 事实的发生时间 = 他说这句话的时间，不是提炼完成的时间。
    const facts = result.facts.map((fact) => ({
      ...fact,
      createdAt: occurredSec,
      updatedAt: occurredSec,
    }));

    if (facts.length > 0) {
      await this.memory.addFacts(facts, { ...context, representation: "semantic" });
    }
    if (invalidates.length > 0) {
      const closed = await this.memory.closeFacts(invalidates, context);
      traceEvent("facts-closed", { closed });
    }
    traceEvent("facts-extracted", {
      facts: facts.length,
      invalidates: invalidates.length,
      recalled: recalled.length,
    });
  }

  /**
   * 回复之后更新当前聊天状态：话题、open loops、短期语气/长度、新话题种子。
   *
   * 这是缓存，不是长期记忆；失败/格式不对时保留旧状态，只刷新时间戳。
   * 像自己的 VirgoState 只接收"这次会话留下的整体倾向"，不接收话题内容。
   */
  private async updateChatStateAfterTurn(input: {
    userText: string;
    assistantText: string;
    userAt: Date;
    agentAt: Date | null;
    memorySelection: MemorySelection;
    thoughts: readonly string[];
    now: Date;
  }): Promise<void> {
    const recalled = await this.recalledForModule(input.memorySelection);
    const raw = await this.extractor.updateChatState({
      now: input.now,
      conversationId: this.stateConversationId(),
      previous: this.chatState,
      userText: input.userText,
      assistantText: input.assistantText,
      recalled,
      thoughts: input.thoughts,
    });
    const allowedMemoryIds = new Set([
      ...recalled.map((fact) => fact.id),
      ...this.chatState.topics.flatMap((topic) => topic.sourceMemoryIds),
    ]);
    const previousSeedIds = new Set(this.chatState.pendingTopicSeeds.map((seed) => seed.id));
    const next = applyChatStateUpdate(this.chatState, raw, {
      now: input.now,
      allowedMemoryIds,
      userAt: input.userAt.toISOString(),
      agentAt: input.agentAt ? input.agentAt.toISOString() : null,
    });
    this.chatState = next;
    this.virgoState = carryIntoVirgoState(this.virgoState, next, input.now);
    const freshSeeds = next.pendingTopicSeeds.filter((seed) => !previousSeedIds.has(seed.id));
    if (freshSeeds.length > 0) {
      this.drives = bumpWorkingDrive(
        this.drives,
        "expression",
        Math.min(0.08, freshSeeds.length * 0.03),
        input.now,
      );
    }
    await this.saveChatStateCache();
    await this.saveVirgoStateCache();
    traceEvent("chat-state-updated", {
      topics: next.topics.length,
      tone: next.tone,
      lengthBias: Number(next.lengthBias.toFixed(2)),
      seeds: next.pendingTopicSeeds.length,
      written: raw !== null,
    });
  }

  /** Ingest an already durable arrival (also image messages before optional vision processing). */
  rememberLoggedMessage(message: Message): void {
    if (message.conversationId !== this.chatlogConversationId) throw new Error("Chat message conversation mismatch");
    const role = message.senderId === this.selfParticipantId ? "assistant" : "user";
    const input: ChatMemoryInput = {
      id: message.id, conversationId: message.conversationId, senderId: message.senderId,
      observerId: this.personaId, role, text: message.content, createdAt: message.createdAt,
      scopeOverride: this.memoryScopeId,
    };
    // Image chat messages store only an upload path; the caption-based touch happens
    // in respondTurn once vision has produced the caption.
    this.trackTask(
      this.rememberInput(input, message.type !== "image"),
      { task: "remember-message", messageId: message.id, role },
    );
  }

  private trackTask(task: Promise<unknown>, context: Record<string, unknown> = {}): void {
    const tracked = task.then(() => {}, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.memoryWriteFailure ??= new Error(
        `后台记忆任务失败；请查看 logs/errors.log 与 logs/trace.log，不能视为已经记住。原因：${message}`,
      );
      // The failure is re-thrown later by flush(), but that may never happen if no
      // further turn arrives. Write it here immediately so errors.log always has it.
      logError("session/memory-write", error, context);
      traceEvent("memory-write-failed", { ...context, error: message });
    });
    this.pendingTasks.add(tracked);
    void tracked.then(() => this.pendingTasks.delete(tracked));
  }

  private async activateMemory(selection: MemorySelection, turnId: string, now: Date, scopeId: string): Promise<void> {
    const context = { turnId, now, scopeId, includeLegacy: this.includeLegacyMemory };
    // 注入上下文只证明被注意；只有远端确认提交后才算写回成功。
    // ★ 激活写回是后台强化：并发冲突（CAS 重试后仍冲突）降级记日志不炸回复；
    //   真失败（如持久化错误）仍显式拒绝本轮（测试契约：不能"回复了但没记住"）。
    for (const [ids, mode] of [[selection.directIds, "attended"], [selection.associatedIds, "associated"]] as const) {
      try {
        await this.memory.recordActivation({ ...context, ids, mode });
      } catch (error) {
        if (error instanceof MemoryConflictError) {
          logWarn("session/activate-memory", error);
        } else {
          throw error;
        }
      }
    }
  }

  /**
   * 近期记忆的关键词 —— "记忆 → 行为"通道的输入。
   *
   * ★ 只取最重要的 12 条事实的关键词：记忆很大，行为调节只该看
   *   她现在最上心的那部分（和窗口/检索的取舍同一个道理）。
   */
  private async scopedTopFacts(limit: number): Promise<Fact[]> {
    // ★ 远程模式本地镜像恒空，topByImportance 恒返回 []（"记忆→行为"通道失效）；
    //   recallTop 有远程分支（DB 端排序），改走它；测试替身没有 recallTop 时退回本地实现。
    const anyMemory = this.memory as MemoryStore & { recallTop?: (l: number, s: string[], o: unknown) => Promise<Fact[]> };
    if (typeof anyMemory.recallTop === "function") {
      try {
        return await anyMemory.recallTop(limit, ["user", "inference"], {
          scopeId: this.memoryScopeId,
          includeLegacy: this.includeLegacyMemory,
        });
      } catch (error) {
        logWarn("session/scoped-top-facts", error);
        return [];
      }
    }
    return this.memory.topByImportance(limit, ["user", "inference"], {
      scopeId: this.memoryScopeId,
      includeLegacy: this.includeLegacyMemory,
    });
  }

  private async memoryTopicsForSignals(): Promise<Set<string>> {
    const topics = new Set<string>();
    for (const fact of await this.scopedTopFacts(12)) {
      for (const kw of fact.keywords ?? []) {
        if (kw.trim()) topics.add(kw.trim());
      }
    }
    return topics;
  }

/**
   * 对话结束后，可能留下一个"余念"。
   *
   * ★ 关键：它不在这轮说出来，而是排到 20 分钟–6 小时之后。
   *   到点之后，她可能不接你当前的话，直接说这件事。
   */
  private async scheduleAfterthought(userText: string, agentText: string): Promise<void> {
    // ★ attemptRate 是**基准尝试率**，不是最终概率。
    //   和 acts 一样，每轮按实时状态调制（behavior.json 的 modifiers["afterthought"]）：
    //   比如你难受时她更容易被打动（×高），没精力/退缩/只是打招呼时几乎不留余念（×低）。
    //   记忆命中的主题还能再乘一层（memoryModifiers 的 x["afterthought"]）：
    //   聊到她在意的事，更容易留下余念。
    //   触发门槛本身在 prompts/afterthought.md：只有真正打动她的才留下，
    //   拿不准就输出 [无]。有效生成率 = 调制后的尝试率 × (1 - [无]率) ——
    //   这是刻意的：余念少了才珍贵，多了就是答非所问。
    const baseRate = this.behavior.afterthought?.attemptRate ?? 0.4;
    const signals = computeSignals({
      userText,
      energy: this.energyNow(),
      affect: this.affect,
      consecutiveQuestions: this.countConsecutiveQuestions(),
      verbosity: this.verbosity,
    });
    let memoryX: Record<string, number> = {};
    try {
      memoryX = memoryMultipliers(this.behavior, await this.memoryTopicsForSignals());
    } catch (error) {
      logWarn("session/afterthought-topics", error);
    }
    const attemptRate = applyModifiers(
      baseRate,
      this.behavior.modifiers?.["afterthought"],
      signals,
      this.behavior.bounds?.["afterthought"],
      memoryX["afterthought"],
    );
    if (this.rng() > attemptRate) return;
    this.afterthoughtStats.attempts++;

    void (async () => {
      try {
        const prompt = readFileSync(
          join(PROJECT_ROOT, "prompts", "afterthought.md"),
          "utf8",
        );
        const raw = await chat(
          this.llm,
          [
            { role: "system", content: `${nowLine(this.clock())}\n\n${prompt}` },
            { role: "user", content: `他：${userText}\n\n${this.persona.config.pronoun ?? "她"}：${agentText}` },
          ],
          { temperature: 1.0 },
        );
        const text = raw.trim().replace(/^["「]|["」]$/g, "");
        const maxLength = this.behavior.afterthought?.maxLength ?? 60;
        if (!text || text.includes("[无]") || text.length > maxLength) {
          this.afterthoughtStats.discarded++;
          return;
        }
        this.afterthoughtStats.valid++;

        const at = this.clock();
        this.mind = addThought(
          this.mind,
          {
            text,
            source: userText,
            delayMs: sampleThoughtDelay(this.rng),
          },
          at,
        );
        this.drives = bumpWorkingDrive(this.drives, "expression", 0.06, at);
        await this.saveMindCache();
        await this.persistGlobalWorkingMemory();
      } catch (error) {
        logWarn("session/offerThoughts", error);
        /* 余念生成失败不影响对话 */
      }
    })();
  }

  /** 排空后台抽取/远端写回；失败必须由调用方看见，不能假称本地已保存。 */
  async flush(): Promise<void> {
    // ★ 懒会话（只切了窗口、从没说过话）没有任何待落盘任务：
    //   不为此触发 ready()——那会加载工作记忆/记忆图谱，聊天场景禁止碰 SurrealDB。
    if (!this.initialization && !this.viewInitPromise) return;
    await this.ready();
    while (this.pendingTasks.size > 0) {
      await Promise.all([...this.pendingTasks]);
    }
    await this.memory.flushEmbeddings();
    if (this.memoryWriteFailure) {
      // ★ 报告一次即清除：失败已让调用方看见（本轮拒绝），绝不允许一个瞬时
      //   失败把会话永久卡死——服务器 12-30 事故：一次 CallTerminatedError 后
      //   每轮 flush 都抛同一个旧错误，永远走不到 refresh()，死 bot 直到重启。
      const failure = this.memoryWriteFailure;
      this.memoryWriteFailure = null;
      throw failure;
    }
  }

  private save(): void {
    if (this.avatarId && this.contactId) {
      const { global, relation } = splitAffect(this.affect);
      saveGlobalAffect(join(this.memoryDir, "affect.json"), global);
      saveRelationState(this.avatarId, this.contactId, relation);
      return;
    }
    // 测试桩或旧调用没有联系人身份时保留完整文件，避免静默丢字段。
    saveAffect(join(this.memoryDir, "affect.json"), this.affect);
  }

  /**
   * 换人格后：情绪基线跟新人设走。
   *
   * ★ 「像」内切换人格时调用 —— 记忆/亲密度/退缩等关系状态保持
   *   （记忆连贯），只有"她是谁"换了，所以情绪基线（人格自带属性）
   *   要更新成新人设的基线，但当前情绪值不动。
   */
  rebaselineMood(): void {
    this.affect.moodBaseline = this.persona.config.moodBaseline ?? this.affect.moodBaseline;
    this.save();
  }

  // ------------------------------------------------------------ 主动搭话

  shouldReachOut(): { should: boolean; reason: string } {
    const now = this.clock();
    this.refreshAffectFromStorage(now);
    return shouldReachOut(this.affect, now, {
      energy: this.energyNow(),
      extraversion: this.persona.config.traits.extraversion,
      talkDrive: Math.max(this.drives.expression, this.drives.sharing),
    });
  }

  /**
   * 她主动开口。返回她说的话（空数组表示没说）。
   */
  async reachOut(): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    try {
      // ★ 余念 → 资料：主动搭话时同样把到点的念头交给她（用户要求），
      //   由她决定要不要说。每条只提供一次。
      await this.flush();
      const reachNow = this.clock();
      await this.workingMemory.refresh();
      const globalWorking = await this.workingMemory.loadGlobal(reachNow);
      this.virgoState = globalWorking.virgoState;
      this.drives = globalWorking.drives;
      this.refreshAffectFromStorage(reachNow);
      const scopeId = this.memoryScopeId;
      const turnId = `${scopeId}:outreach:${randomUUID()}`;
      const memorySelection: MemorySelection = { directIds: [], associatedIds: [] };
      this.mind = tickMind(this.mind, reachNow);
      const dueNow = dueThoughts(this.mind, reachNow).slice(0, 3);
      const offeredThoughts: string[] = [];
      for (const t of dueNow) {
        offeredThoughts.push(t.text);
        this.mind = markThoughtOffered(this.mind, t.id, reachNow);
      }
      if (offeredThoughts.length > 0) {
        await this.saveMindCache();
        traceEvent("thoughts-offered", { texts: offeredThoughts, proactive: true });
      }

      // 主动搭话也需线索：沿用最近收到的话/到点余念，不无条件扫全库。
      const lastUser = [...this.messages].reverse().find((m) => m.role === "user");
      const cue = offeredThoughts.join("\n") || (lastUser ? messageText(lastUser) : "");
      // 主动搭话同样走 HNSW 主检索；缺了这一句会在 buildContextPrompt 里
      // 抛 "No database retrieval prepared"，且只在定时主动搭话时出现。
      try {
        await this.memory.prepareRetrieval(cue, {
          scopeId, includeLegacy: this.includeLegacyMemory, sources: ["user", "inference", "browse"],
        });
      } catch (error) {
        logWarn("session/reach-retrieval", error);
      }
      const promptContext = {
        persona: this.persona,
        personaId: this.personaId,
        safeword: this.persona.config.safeword,
        baseline: this.baseline,
        memory: this.memory,
        scopeId,
        includeLegacyMemory: this.includeLegacyMemory,
        memorySelection,
        affect: this.affect,
        query: cue,
        now: reachNow,
        proactive: true,
        thoughts: offeredThoughts,
        topicSeeds: [...this.chatState.pendingTopicSeeds, ...this.topicOpportunities]
          .slice(0, 2).map((seed) => seed.text),
        chatState: this.chatState,
        ownState: this.virgoState,
        drives: this.drives,
        contactName: this.contactLabel,
        replyLanguage: replyLanguageFor(this.persona.config, cue),
      };
      // ★ 三段式（docs/agent-architecture.md）：设定 / 本轮资料 / 纯对话
      const reply = await chat(this.llm, [
        { role: "system", content: buildIdentityPrompt(promptContext) },
        { role: "system", content: buildContextPrompt(promptContext) },
        ...this.messages,
        {
          role: "user",
          content: "（现在由你先开口。按上面的要求，发一条消息。）",
        },
      ]);

      const messages = splitMessages(reply);
      if (messages.length === 0) return [];
      await this.activateMemory(memorySelection, turnId, reachNow, scopeId);

      this.proactiveSent = true;
      // Generation is not delivery. logAgentMessage records each actually sent utterance.

      return messages;
    } finally {
      this.busy = false;
    }
  }

  /** 她在外面看到了东西：分享欲会被点亮一点，之后能不能说还要过时机/关系门槛。 */
  noteBrowsing(kept: number, memorized: number): void {
    const delta = Math.min(0.2, Math.max(0, kept * 0.01 + memorized * 0.03));
    if (delta <= 0) return;
    const now = this.clock();
    this.drives = bumpWorkingDrive(this.drives, "sharing", delta, now);
    this.saveGlobalSoon();
  }

  /** 余念的只读快照：度量脚本/调试用，不参与生成。 */
  afterthoughts(): readonly Thought[] {
    return this.mind.thoughts;
  }

  /** 把当前余念都拉到到期（仅用于本地度量脚本；不写库，下一次生成时自然消费）。 */
  forceAfterthoughtsDue(): void {
    const at = this.clock().toISOString();
    this.mind = { ...this.mind, thoughts: this.mind.thoughts.map((t) => ({ ...t, dueAt: at })) };
  }

  /** 她主动搭话了，但用户始终没接 —— 记为"被无视" */
  markIgnoredOutreach(): boolean {
    if (!this.proactiveSent || this.userEngaged) return false;
    const now = this.clock();
    this.refreshAffectFromStorage(now);
    this.affect = applyIgnoredOutreach(this.affect, now);
    this.save();
    // 想说的话没被接住：欲望反而更强一点，而不是被满足。
    this.drives = bumpWorkingDrive(this.drives, "expression", 0.1, now);
    this.drives = bumpWorkingDrive(this.drives, "sharing", 0.04, now);
    this.saveGlobalSoon();
    return true;
  }

  // ------------------------------------------------------------ 对话

  /**
   * 回应用户。返回她要说的话（可能多条）。
   */

  /**
   * 往聊天记录库写一条。
   *
   * ★ 聊天库是原始记录的持久源；内存里的窗口只是当前会话的临时回放。
   *   删人格不会影响记录，导出记录也不需要人格。
   *   没注入 chatlog 时这是空操作。
   */
  private logToChatLog(
    content: string,
    fromUser: boolean,
    id?: string | null,
  ): Message | null {
    if (!this.chatlog || !this.chatlogConversationId || !this.selfParticipantId) return null;
    const senderId = fromUser ? this.userParticipantId : this.selfParticipantId;
    if (!senderId) return null;
    try {
      if (id) {
        const existing = this.chatlog.getMessage(id);
        if (existing) {
          // 同 id 重试要取原始时间/记录；别将其他会话的消息冒认成本轮证据。
          return existing.conversationId === this.chatlogConversationId && existing.senderId === senderId
            ? existing : null;
        }
      }
      return this.chatlog.appendMessage({
        ...(id ? { id } : {}),
        conversationId: this.chatlogConversationId,
        senderId,
        content,
      });
    } catch (error) {
      logError("session/logAgentMessage", error);
      /* 记录失败不该打断对话 */
      return null;
    }
  }


  /**
   * 记下她**刚刚发出去**的一条消息。
   *
   * ★ 为什么不再在 respond() 里一次性记：
   *   她的回复是多条、带间隔的（先一句短的，隔一会儿再补一句）。
   *   如果在 respond() 里就把整段写进聊天库，界面会一次性全冒出来，
   *   那种"她正在打字、一句一句发过来"的节奏就没了。
   *   所以记录点挪到真正"发出去"的那一刻 ——
   *   由发送层（网页 / 命令行）在每条的延迟之后调用。
   */
  logAgentMessage(text: string, id?: string): void {
    const message = this.logToChatLog(text, false, id);
    const at = message?.createdAt ?? this.clock().getTime();
    // The sender calls this only after delivery, including proactive/time shortcut paths.
    this.messages.push({ role: "assistant", content: text });
    this.messages = trimWindow(this.messages, CONTEXT_WINDOW_ROUNDS);
    this.refreshAffectFromStorage(new Date(at));
    this.affect = applyAgentTurn(this.affect, new Date(at));
    this.save();
    // 说出来/分享出去，会满足一点；这是这个像自己的，在它的别处会话里也会降下来。
    this.drives = bumpWorkingDrive(this.drives, "expression", -0.04, new Date(at));
    this.drives = bumpWorkingDrive(this.drives, "sharing", -0.03, new Date(at));
    this.saveGlobalSoon();
    if (message) this.rememberLoggedMessage(message);
    else {
      const input: ChatMemoryInput = {
        id: id ?? randomUUID(), conversationId: this.chatlogConversationId ?? "local",
        senderId: this.selfParticipantId ?? this.personaId, observerId: this.personaId,
        role: "assistant", text, createdAt: at,
        scopeOverride: this.memoryScopeId,
      };
      this.trackTask(this.rememberInput(input), { task: "remember-message", messageId: input.id, role: "assistant" });
    }
  }

  /**
   * 记下用户刚发的一条消息。返回写入的记录（发送层拿它的 createdAt 当 recall 截止）。
   *
   * ★ 为什么单独拆出来：
   *   网页版允许"她还在回上一条时继续发"。消息在**到达服务端那一刻**就该
   *   进聊天库 —— 记录的顺序才和真实聊天一致（先有你的两条，再有她的两条），
   *   换设备刷新也能立刻看到。而 respond() 是在排队轮到它时才跑，
   *   那时再记就晚了，所以由发送层先记、respond() 跳过重复记录。
   */
  logUserMessage(text: string, id?: string | null): Message | null {
    const message = this.logToChatLog(text, true, id ?? null);
    if (message) {
      this.pendingUserMessages.set(message.id, message);
      this.rememberLoggedMessage(message);
    } else {
      const input: ChatMemoryInput = {
        id: id ?? randomUUID(), conversationId: this.chatlogConversationId ?? "local",
        senderId: this.userParticipantId ?? "local-user", observerId: this.personaId,
        role: "user", text, createdAt: this.clock().getTime(),
        scopeOverride: this.memoryScopeId,
      };
      (this.pendingLocalUserInputs ??= new Map()).set(input.id, input);
      this.trackTask(this.rememberInput(input), { task: "remember-message", messageId: input.id, role: "user" });
    }
    return message;
  }

  /** 打开默认聊天库并接上（命令行、网页都写同一份记录） */
  private attachDefaultChatLog(personaId: string): void {
    const log = ChatLog.open(chatlogPath());
    const self = log.upsertParticipant({ handle: personaId, displayName: personaId, kind: "bot" });
    const user = log.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
    const CONV = "main";
    if (!log.listConversations().some((c) => c.id === CONV)) {
      log.createConversation({ id: CONV, title: "和她的对话", members: [user.id, self.id] });
    }
    this.chatlog = log;
    this.chatlogConversationId = CONV;
    this.selfParticipantId = self.id;
    this.userParticipantId = user.id;
    this.participantNames = new Map([
      [user.id, "你"],
      [self.id, "她"],
    ]);
  }

  /** 她开始翻记录时会被调用（前端可以显示"正在翻记录"） */
  onRecall?: (query: string) => void;

  /**
   * 生成回复 —— 允许她先"去翻一下以前的记录"。
   *
   * ★ 关键设计：
   *   对话原文只有窗口内的 CONTEXT_WINDOW_ROUNDS 轮；更早的内容可能由自动记忆带出。
   *   自动记忆不是逐字档案，要核对原话/顺序时自己查（调 recall 工具）。
   *   查不到就如实说记不清 —— 不许凭印象编。
   *
   *   最多两轮：先让她决定查不查，查完再生成。
   *   不做无限循环 —— 真人翻两次也就够了。
   */
  private async generateWithRecall(
    identityBlock: string,
    contextBlock: string,
    recallBeforeAt?: number,
    languageBlock?: string,
  ): Promise<string> {
    // ★ 三段式（docs/agent-architecture.md）：设定 / 本轮资料 / 纯对话
    const head: ChatMessage[] = [
      { role: "system", content: identityBlock },
      { role: "system", content: contextBlock },
      // 语言镜像第三条保险：紧贴对话流的独立 system 指令（工具循环里也全程在场）
      ...(languageBlock ? [{ role: "system" as const, content: languageBlock }] : []),
    ];

    if (!this.chatlog || !this.chatlogConversationId) {
      return chat(this.llm, [...head, ...this.messages]);
    }

    traceEvent("gen-head", {
      languageBlock: languageBlock ?? null,
      window: this.messages.slice(-6).map((m) => `${m.role}:${String(typeof m.content === "string" ? m.content : "(块)").slice(0, 80)}`),
    });
    const convo: ChatMessage[] = [...head, ...this.messages];

    // 三个工具：翻记录 / 查时间 / 联网搜索。
    // 搜索花钱（5 元/千次），用 PYGMALION_SEARCH=0 可以只关掉它。
    const searchOn = (process.env["PYGMALION_SEARCH"] ?? "1") !== "0";
    const toolList = searchOn ? [RECALL_TOOL, TIME_TOOL, SEARCH_TOOL] : [RECALL_TOOL, TIME_TOOL];

    for (let round = 0; round < 2; round++) {
      const result = await chatWithTools(this.llm, convo, toolList);

      if (result.toolCalls.length === 0) return result.content;

      convo.push({
        role: "assistant",
        content: result.content || "",
        tool_calls: result.toolCalls,
      });

      for (const call of result.toolCalls) {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch (error) {
          logWarn("session/toolArguments", error);
          payload = {};
        }

        let text: string;
        switch (call.function.name) {
          case "recall": {
            const query = String(payload["query"] ?? "");
            this.onRecall?.(query);
            let recalled: Awaited<ReturnType<typeof runRecall>>;
            try {
              recalled = await runRecall(
                this.memory,
                this.memoryScopeId,
                query,
                this.participantNames,
                this.clock(),
                recallBeforeAt,
                this.llm,
                this.planningHistory(),
              );
            } catch (error) {
              logError("session/recall-tool", error);
              recalled = { hits: [], text: "（记忆检索暂时不可用，这次先凭印象回答。）", vague: false };
            }
            text = recalled.text;
            traceEvent("recall-tool", {
              query,
              scopeId: this.memoryScopeId,
              beforeAt: recallBeforeAt ?? null,
              hits: recalled.hits,
            });
            break;
          }
          case "get_time":
            text = runTime(this.clock());
            break;
          case "search_web":
            text = await runSearch(String(payload["query"] ?? ""), this.llm);
            break;
          default:
            text = `（未知工具 ${call.function.name}，忽略）`;
        }

        convo.push({ role: "tool", tool_call_id: call.id, content: text });
      }
    }

    // 两轮之后还没收敛：不带工具再要一次纯文本
    return chat(this.llm, convo);
  }

  async respond(userText: string, options: RespondOptions = {}): Promise<string[]> {
    return this.respondTurn(userText, options);
  }

  /** 把本轮用户消息放进模型窗口；带图时用 content 块数组直接交给模型。 */
  private pushUserWindowMessage(text: string, images: readonly string[] = []): void {
    const content = this.groupConversation ? `${this.contactLabel}：${text}` : text;
    this.messages.push(buildUserMessage(content, images));
    this.messages = trimWindow(this.messages, CONTEXT_WINDOW_ROUNDS);
  }

  private async respondTurn(userText: string, options: RespondOptions): Promise<string[]> {
    this.lastTurnSilent = false;
    await this.ready();
    // ★ 先 refresh 再 flush：refresh 的 reload 会清 writeBlocked，
    //   避免"flush 因 writeBlocked 抛错 → 永远走不到 refresh 清标志"的死锁。
    //   同一像的其它会话可能已写入；原文写回与行为取材前先刷新。
    try {
      await this.memory.refresh();
    } catch (error) {
      logWarn("session/refresh", error);
    }
    // ★ flush 失败必须显式失败：它代表后台记忆写没落地（测试契约：拒绝而非静默）；
    //   但 flush 内部是"报告一次即清除"，下一次回合不再被同一个旧错误卡住。
    await this.flush();
    await this.workingMemory.refresh();
    // ★ 聊天库是窗口的唯一持久源：回复前按当前聊天库重建最近窗口。
    //   本轮这条消息稍后由 pushUserWindowMessage 加入，这里先排除它，避免重复
    //   （网页侧在请求到达前已经把它写进聊天库了；CLI 侧这时还没写）。
    let incomingMessageId = options.messageId ?? undefined;
    if (!incomingMessageId && options.logUserMessage === false) {
      incomingMessageId = [...this.pendingUserMessages.values()].find((message) =>
        message.content === userText
        && (options.recallBeforeAt === undefined || message.createdAt === options.recallBeforeAt),
      )?.id;
    }
    this.messages = this.recentWindowFromChatlog(incomingMessageId);

    const modelText = options.modelText ?? userText;
    const images = options.images ?? [];

    // 允许测试锚定时间，否则同样的配置在白天和半夜测出来的长度差一倍
    const now = this.clock();
    this.refreshAffectFromStorage(now);
    // 工作记忆是短时状态：先按时间衰减/过期；用户这句如果 cue 到 paused 话题，先把它接回来
    this.chatState = tickChatState(this.chatState, now);
    // 自身短期状态只属于这个像，在这个像自己的会话间共享：取工作记忆里的最新值，避免一个会话覆盖另一个。
    const globalWorking = await this.workingMemory.loadGlobal(now);
    this.virgoState = globalWorking.virgoState;
    this.drives = globalWorking.drives;
    const activatedTopic = activatePausedTopicForCue(this.chatState, userText, now);
    if (activatedTopic !== this.chatState) {
      this.chatState = activatedTopic;
      await this.saveChatStateCache();
    }
    const memoryInput = this.userMemoryInput(userText, options, now);
    const userAt = new Date(memoryInput.createdAt);
    const writeContext = conversationMemoryContext(memoryInput);
    const turnId = writeContext.episodeId;
    const scopeId = writeContext.evidence.scopeId;
    // Persist every arrival before shortcuts, silence, or reply generation. extractInput
    // affects image processing only; the durable raw message is never filtered by it.
    // ★ 原文落盘 + 激活提交是权威写路径：失败必须让本轮显式失败（可见、可重试），
    //   不能静默降级成"回复了但没记住"；健壮性由有界等待保证（失败在 20~90s 内显形）。
    await this.rememberInput(memoryInput);
    // Web image messages are ingested with only an upload path; once vision has
    // produced the caption, use that caption as the cue for related-memory activation.
    if (images.length > 0 && memoryInput.text !== userText) {
      try {
        await this.retrieveAndActivateForMessage({ ...memoryInput, text: userText });
      } catch (error) {
        logWarn("session/activate-image", error);
      }
    }

    // ★ 纯时间问题：代码直接答，不走模型。
    //   实测 deepseek-flash 在这个复杂提示词里抄不对注入的时间戳
    //   （22:37 被答成十点二十三/十点四十一/十点三十一），
    //   哪怕把要说的整句话写好让它照抄都不稳。时间必须精确到分钟，
    //   那就别让模型经手。
    //    带图时不由代码抢答，否则图片这一轮根本没被模型看到。
    const timeAnswer = images.length > 0 ? null : pureTimeAnswer(userText, now);
    if (timeAnswer) {
      const answer = timeAnswer;
      this.pushUserWindowMessage(modelText);
      return [answer];
    }
    // No model-selected fact gate or second extraction: the raw event above is authoritative.

    const config = this.persona.config;
    const energy = energyAt(now, config.chronotype, config.chronotypeDrift);

    const sample = sampleTurn(
      this.behavior,
      {
        userText,
        energy,
        affect: this.affect,
        consecutiveQuestions: this.countConsecutiveQuestions(),
        verbosity: this.verbosity,
        // ★ 记忆 → 行为：近期记忆的关键词，命中 memoryModifiers 时调概率
        memoryTopics: await this.memoryTopicsForSignals(),
      },
      this.rng,
    );
    // 漂移后的值存回会话 —— 长度才有惯性
    this.verbosity = sample.verbosity;

    // ★ 短期聊天状态只做轻度表达调节：会话自己的倾向优先，否则用她自己的整体倾向。
    //   它不覆盖长期 mood/亲密度，也不改人格。
    const lengthBias = effectiveLengthBias(this.chatState, this.virgoState);
    if (lengthBias !== 1 && sample.sentenceChars > 0) {
      sample.sentenceChars = Math.max(3, Math.round(sample.sentenceChars * lengthBias));
    }

    // 测试用：强制指定本轮目标长度，用来单独测"长目标服从度"，
    // 不受采样运气影响。
    const forced = process.env["PYGMALION_FORCE_CHARS"];
    if (forced) sample.sentenceChars = Number(forced);
    this.lastTurnTargetChars = sample.sentenceChars;
    this.lastTurnBare = sample.barePunctuation;

    // ★ 余念 → 资料（2026-12 重新定义）：到点的念头不再强制发送，
    //   写进本轮资料块，由模型自然决定提不提。提供后先保留，等用户回应/冲动衰减；
    //   她也可以在主动搭话时自己把它提出来。
    // 上一条用户消息已经接住了上一轮提供的余念：先让它们退出，再看新到期。
    this.mind = resolveOfferedThoughts(this.mind);
    this.mind = tickMind(this.mind, now);
    const dueNow = dueThoughts(this.mind, now).slice(0, 3);
    const offeredThoughts: string[] = [];
    for (const t of dueNow) {
      offeredThoughts.push(t.text);
      this.mind = markThoughtOffered(this.mind, t.id, now);
    }
    if (offeredThoughts.length > 0) {
      await this.saveMindCache();
      traceEvent("thoughts-offered", { texts: offeredThoughts });
    }

    // ★ 新话题种子：只有行为采样到"可以起新话头"、且这轮不是难过/提问时才给。
    //   她可以不接（就是不提），取走即从缓存移除 —— 和余念一样，绝不强制发送。
    let offeredTopicSeeds: string[] = [];
    const signals = new Set(sample.signals);
    if (
      sample.acts.initiateTopic &&
      this.chatState.pendingTopicSeeds.length > 0 &&
      !signals.has("userNegative") &&
      !signals.has("userSad") &&
      !signals.has("userAsked") &&
      !signals.has("userExplicitAsk")
    ) {
      const taken = takeTopicSeeds(this.chatState, 2);
      this.chatState = taken.state;
      offeredTopicSeeds = taken.seeds.map((seed) => seed.text);
      if (offeredTopicSeeds.length > 0) {
        await this.saveChatStateCache();
        traceEvent("topic-seeds-offered", { seeds: offeredTopicSeeds });
      }
    }

    // ★ 语义检索：先把查询向量和 SurrealDB HNSW KNN 候选准备好。
    //   buildContextPrompt 仍是同步纯函数，只重排本轮的数据库候选。
    const plan = await this.planForMessage(memoryInput);
    const memoryQuery = plan.query;
    const retrievalBase = {
      scopeId,
      includeLegacy: this.includeLegacyMemory,
      ...(plan.createdFrom === undefined ? {} : { createdFrom: plan.createdFrom }),
      ...(plan.createdTo === undefined ? {} : { createdTo: plan.createdTo }),
    };
    const retrievalOptions = { ...retrievalBase, sources: plan.sources };
    const topicQuery = activeTopicQuery(this.chatState);
    try {
      if (plan.sources.length > 0) await this.memory.prepareRetrieval(memoryQuery, retrievalOptions);
      if (topicQuery && plan.sources.length > 0) await this.memory.prepareRetrieval(topicQuery, retrievalOptions);
    } catch (error) {
      logWarn("session/prompt-retrieval", error);
    }

    // ★ 远程模式：召回全部下推数据库，这里异步算好注入 buildContextPrompt（保持其同步纯函数形态）。
    let precomputed: {
      facts: Fact[];
      hints: Map<string, Array<{ id: string; text: string; kind: string; strength: number }>>;
      related: Fact[];
    } | undefined;
    if (this.memory.isRemote) {
      const now = this.clock();
      const limit = plan.createdFrom !== undefined || plan.createdTo !== undefined
        ? TIME_RANGE_MEMORY_LIMIT : 12;
      let facts: Fact[] = [];
      let hints: Map<string, Array<{ id: string; text: string; kind: string; strength: number }>> = new Map();
      let related: Fact[] = [];
      try {
        facts = plan.sources.length > 0
          ? await this.memory.recallRetrieve(memoryQuery, limit, now, retrievalOptions) : [];
        const seen = new Set(facts.map((fact) => fact.id));
        if (topicQuery && plan.sources.length > 0) {
          for (const fact of await this.memory.recallRetrieve(topicQuery, 4, now, retrievalOptions)) {
            if (facts.length >= 18 || seen.has(fact.id)) continue;
            seen.add(fact.id);
            facts.push(fact);
          }
        }
        const topic = activeTopic(this.chatState);
        if (topic && topic.sourceMemoryIds.length > 0) {
          const topicFacts = await this.memory.remoteTraceByIds([...topic.sourceMemoryIds].slice(0, 3), retrievalOptions);
          for (const fact of topicFacts) {
            if (facts.length >= 18 || seen.has(fact.id)) continue;
            seen.add(fact.id);
            facts.push(fact);
          }
        }
        hints = await this.memory.recallAssociations(facts.map((fact) => fact.id), retrievalOptions);
        related = await this.memory.recallSpread(
          [...new Set([...facts.map((fact) => fact.id), ...(topic?.sourceMemoryIds ?? [])])],
          now, retrievalOptions,
        );
      } catch (error) {
        // ★ 健壮性：远程召回失败降级为空召回，回复照常生成（不注入记忆上下文）。
        logWarn("session/prompt-recall", error);
        facts = [];
        hints = new Map();
        related = [];
      }
      precomputed = { facts, hints, related };
    }

    const memorySelection: MemorySelection = { directIds: [], associatedIds: [] };
    const baseDirective = renderDirective(sample, this.behavior);
    const groupDirective = this.groupConversation
      ? renderGroupDirective({
          expression: this.drives.expression,
          selfName: this.selfGroupName(),
          members: this.groupMemberNames(),
        })
      : "";
    const turnDirective = groupDirective ? `${baseDirective}\n\n${groupDirective}` : baseDirective;
    const promptContext = {
      persona: this.persona,
      personaId: this.personaId,
      safeword: this.persona.config.safeword,
      baseline: this.baseline,
      memory: this.memory,
      scopeId,
      includeLegacyMemory: this.includeLegacyMemory,
      memorySelection,
      affect: this.affect,
      query: userText,
      memoryQuery,
      memorySources: plan.sources,
      memoryLimit: plan.createdFrom !== undefined || plan.createdTo !== undefined
        ? TIME_RANGE_MEMORY_LIMIT : 12,
      ...(precomputed ? { precomputed } : {}),
      now,
      ...(plan.createdFrom === undefined ? {} : { memoryCreatedFrom: plan.createdFrom }),
      ...(plan.createdTo === undefined ? {} : { memoryCreatedTo: plan.createdTo }),
      contactName: this.contactLabel,
      replyLanguage: replyLanguageFor(this.persona.config, userText),
      turnDirective,
      canRecall: this.chatlog !== null,
      recentTurns: CONTEXT_WINDOW_ROUNDS,
      thoughts: offeredThoughts,
      topicSeeds: offeredTopicSeeds,
      chatState: this.chatState,
      ownState: this.virgoState,
      drives: this.drives,
    };
    // ★ 三段式（docs/agent-architecture.md）：设定 / 本轮资料 / 纯对话，分开传
    const identityBlock = buildIdentityPrompt(promptContext);
    const contextBlock = buildContextPrompt(promptContext);

    // 提示词检索到的记忆也立即写回激活；与消息到达时的检索按同一 turnId
    // 去重，沉默、空回复或生成失败不再撤回已发生的强化。
    await this.activateMemory(memorySelection, turnId, now, scopeId);

    // ★ 事实提炼排在回想之后：contextBlock 已经拿到本轮要注入的旧记忆，
    //   提炼随后在后台写入，不会挤进这一轮的回忆。
    this.trackTask(this.extractFactsAfterRecall(memoryInput, writeContext, memorySelection), {
      task: "extract-facts", messageId: memoryInput.id, role: "user",
    });

    // ★ 窗口恒定：只保留最近 CONTEXT_WINDOW_ROUNDS 轮。否则服务跑得越久上下文越长，
    //   和提示词里写的窗口轮数自相矛盾（见 CONTEXT_WINDOW_ROUNDS）。
    //   语言镜像：语言提示直接附在用户消息上，模型在对话里就能看到（比资料块更强）。
    const replyLang = replyLanguageFor(this.persona.config, userText);
    const langHint = `\n（这一轮请用${replyLang.name}回复。）`;
    this.pushUserWindowMessage(modelText + langHint, images);
    // 原始用户消息已经在抽取前保存/复用，不能在这里再次追加。

    // ★ 强制沉默钩子：测试用的沉默，以及群聊连发保护触顶后的硬停。
    //   正常路径不再由代码掷骰子决定回不回 —— 那是 LLM 看完这句话之后的判断。
    if (options.forceSilent || sample.messageCount === 0) {
      this.lastTurnSilent = true;
      traceEvent("silent", { by: options.forceSilent ? "group-limit" : "force" });
      this.affect = applyUserTurn(this.affect, 0, now, intimacyCeiling(this.persona.config.createdAt, now));
      this.save();
      return [];
    }

    // 结构性状态立即生效（不依赖抽取结果）
    this.affect = applyUserTurn(this.affect, 0, now, intimacyCeiling(this.persona.config.createdAt, now));
    this.save();

    let reply: string;
    try {
      const lang = replyLanguageFor(this.persona.config, userText);
      const languageBlock = `★ 这一轮请用${lang.name}回复（用户这句话用的是${lang.name}）。`;
      reply = await this.generateWithRecall(identityBlock, contextBlock, options.recallBeforeAt, languageBlock);
    } catch (error) {
      this.messages.pop();
      throw error;
    }

    // ★ 回不回由 LLM 判断（人类作者批注：某些话语是期待回应的）。
    //   模型若只输出 [[不回]]，这一轮就是她看过、但选择不接 —— 消息已读，
    //   状态与记忆照常更新，不算一次"用户对话轮次"。
    if (isSilenceReply(reply)) {
      this.lastTurnSilent = true;
      traceEvent("silent", { by: "llm" });
      this.trackEphemeral(this.updateChatStateAfterTurn({
        userText,
        assistantText: "",
        userAt,
        agentAt: null,
        memorySelection,
        thoughts: offeredThoughts,
        now,
      }));
      this.save();
      return [];
    }

    this.userEngaged = true;
    this.userTurns++;

    // ★ 长度欠交时重试一次。
    //   实测：目标是 67 字时会写成 8 字，模型把"话少"的设定当成硬约束。
    //   提示词里写长度没用，必须在生成后检查并补救。只重试一次，避免拖长延迟。
    if (sample.sentenceChars >= 40 && reply.trim().length < sample.sentenceChars * 0.6) {
      try {
        const retry = await chat(this.llm, [
          { role: "system", content: identityBlock },
          {
            role: "system",
            content:
              contextBlock +
              `\n\n★ 你刚才那条只有 ${reply.trim().length} 字，太短了。` +
              `这一条请说到 ${sample.sentenceChars} 字左右，把话说透 —— 不是变啰嗦，是这次她真的有话要说。`,
          },
          ...this.messages,
        ]);
        // ★ 重试只准"换得更好"：空回复/比原来更短 = 重试失败，保留原来的。
        //   实测事故：目标 90 字、首答 41 字，重试返回空 → 原回复被丢弃、
        //   这一轮什么都没发出去（用户看到的是"她没回"）。
        if (retry.trim().length > reply.trim().length) {
          traceEvent("retry-replaced", { from: reply.trim().length, to: retry.trim().length });
          reply = retry;
        } else {
          traceEvent("retry-kept", { kept: reply.trim().length, retry: retry.trim().length });
        }
      } catch (error) {
        logWarn("session/retry", error);
        /* 重试失败就用原来的 */
      }
    }

    const raw = splitMessages(reply);
    if (raw.length === 0) {
      // ★ 模型偶尔会返回空。记忆与状态在第①步已经更新过，直接返回。
      this.trackEphemeral(this.updateChatStateAfterTurn({
        userText,
        assistantText: "",
        userAt,
        agentAt: null,
        memorySelection,
        thoughts: offeredThoughts,
        now,
      }));
      return [];
    }
    // ★ 兑现采样出的条数：模型只写一行时按句子切开
    let result = enforceMessageCount(raw, sample.messageCount);

    // ★ 有些消息本来就不该带标点。
    //   真人 24% 的消息完全不打标点，而模型几乎总会补上句号（实测 100% 带句号），
    //   这一条读起来非常"机器"。概率采样 + 代码执行。
    if (sample.barePunctuation) {
      result = result
        .map((m) =>
          m
            // ★ 必须去掉**所有**标点，不只是句尾。
            //   只去句尾的话，句中残留的「。」仍会被算成"有标点"（实测 0%）。
            //   真人不用标点时是用空格断句的。
            .replace(/[。，、；：！？!?,;:.]/g, " ")
            .replace(/[""'']/g, "")
            .replace(/\s+/g, " ")
            .trim(),
        )
        .filter(Boolean);
    }
    const agentText = result.join("\n");
    // 去标点后也可能只剩空白；没有真正的输出就不强化、不抽取回复。
    if (!agentText.trim()) {
      this.trackEphemeral(this.updateChatStateAfterTurn({
        userText,
        assistantText: "",
        userAt,
        agentAt: null,
        memorySelection,
        thoughts: offeredThoughts,
        now,
      }));
      return [];
    }
    // Replies may still be cancelled/partially delivered. Only logAgentMessage adds
    // actual assistant utterances to the chatlog, context and generated episodic memory.

    // 余念生成放到后台（只产出"资料"，绝不强制发送）
    // ★ 余念是后台任务：fire-and-forget；方法内部已兜底（DB 抖动不影响 respondTurn）。
    void this.scheduleAfterthought(userText, agentText);

    // 聊天状态更新也放后台：它要看到这一轮双方说了什么，下一次回想前 flush 会等它。
    this.trackEphemeral(this.updateChatStateAfterTurn({
      userText,
      assistantText: agentText,
      userAt,
      agentAt: now,
      memorySelection,
      thoughts: offeredThoughts,
      now,
    }));

    // 网页版不会"退出"结束会话，所以定期重算自我描述。
    // 自我描述是整个像自己的材料，只允许 host 会话刷新；guest 的事实不能写进去。
    if (this.contactRole === "host" && this.userTurns % NARRATIVE_EVERY_TURNS === 0) {
      void this.refreshNarrative().catch((error: unknown) => logError("session/refreshNarrative", error));
    }

    return result;
  }

  /** 清空对话上下文（**不清记忆**） */
  resetContext(): void {
    this.messages.length = 0;
  }

  // ------------------------------------------------------------ 收尾

  /** 重算她的自我描述（由记忆涌现） */
  async refreshNarrative(): Promise<string | null> {
    const narrative = await generateSelfNarrative(this.llm, {
      now: this.clock(),
      pronoun: this.persona.config.pronoun ?? "她",
      personaText: this.persona.personaText,
      facts: (await this.scopedTopFacts(10)).map((f) =>
        f.binding ? `[${f.binding.epistemic}；主体${f.binding.subjectIds.length ? "已绑定" : "未确认"}] ${f.text}` : f.text,
      ),
      affectText: [
        `情绪 ${this.affect.mood.toFixed(2)}（基线 ${this.affect.moodBaseline.toFixed(2)}）`,
        `亲密度 ${this.affect.intimacy.toFixed(2)}`,
        `退缩 ${this.affect.withdrawal.toFixed(2)}`,
      ].join("，"),
    });

    if (narrative) {
      writeFileSync(
        join(this.memoryDir, "self_narrative.md"),
        narrative + "\n",
        "utf8",
      );
    }
    return narrative;
  }

  async shutdown(): Promise<void> {
    this.markIgnoredOutreach();
    // 远端 SurrealDB 现在独立运行；退出时等待在途写回，避免进程先退出而丢记忆。
    // 不再在退出时重新生成 self narrative（那是一次没有超时的 LLM 调用）。
    await this.flush();
    this.save();
    await this.saveMindCache();
    await this.flush();
  }
}
