/**
 * Prompt 组装。
 *
 * 见 docs/spec-subject.md §1（人格）、§2（状态）、§6（接口约束）
 *
 * 结构：
 *   1. 表达基准（L1 + L3，通用）      prompts/expression.md
 *   2. 人格（L2，辨识度）             <persona>/persona.md
 *   3. 自我认知（由记忆涌现）          <persona>/memory/self_narrative.md
 *   4. 关于他（检索到的记忆）          运行时
 *   5. 当前状态（精力 / 情绪 / 关系）   运行时
 *
 * ★ 关键约束（docs/spec-subject.md §6）：
 *   外部互动与对话**只能影响状态和记忆，不能影响人格**。
 *   故人格块独立、只读，不参与任何运行时改写。
 */

import { logWarn } from "../shared/log.ts";
import { traceEvent } from "../shared/llm.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  activeTopic,
  activeTopicQuery,
  effectiveTone,
  type ChatState,
  type ChatTone,
  type VirgoState,
} from "./chat-state.ts";
import { daysSince, type MemoryStore } from "./memory.ts";
import { PROJECT_ROOT, personaDir } from "../shared/paths.ts";
import { getPersonaRecord, syncPersonaFromDisk } from "../shared/registry.ts";
import { energyAt } from "./state.ts";
import { tzParts } from "../shared/tz.ts";
import type { Affect, Fact, PersonaConfig } from "./types.ts";

export { PROJECT_ROOT };

/**
 * 给事实补上主语。
 *
 * 抽取出来的事实是无主语的短句（"最近经常失眠"），直接列给模型会被
 * **误读成她自己的事**（实测出现过"我失眠快一周了"）。补一个"他"最省事，
 * 也不会破坏已有的旧记忆。
 */
function withSubject(text: string): string {
  const trimmed = text.trim();
  if (/^(他|她|用户|对方)/.test(trimmed)) return trimmed;
  return `他${trimmed}`;
}

interface MemoryHint {
  id: string;
  text: string;
  kind: string;
  strength: number;
  binding?: Fact["binding"];
  source?: string;
  validFrom?: string | null;
  validTo?: string | null;
}

/** 新记忆不靠代词认领主体；认识边界也必须随正文一起给模型。 */
function memoryText(fact: { text: string; binding?: Fact["binding"]; source?: string }): string {
  if (!fact.binding) {
    const text = fact.source === "browse" ? fact.text : withSubject(fact.text);
    return fact.source === "inference" ? `${text}（inferred · 旧推断，未核实）` : text;
  }
  const boundaries = {
    reported: "reported · 对方陈述，未独立核实",
    observed: "observed · 观察所得，不等于已确认解释",
    inferred: "inferred · 推断，未核实",
    generated: "generated · 模型生成，不是用户证实的事实或共同经历",
  };
  const subject = fact.binding.subjectIds.length === 0 ? "；主体未确认，不要自行认领为用户或自己" : "";
  return `${fact.text.trim()}（${boundaries[fact.binding.epistemic]}${subject}）`;
}

/**
 * 现实有效期标签。
 *
 * ★ 只标"已经过去"和"还没到"两种：现在是现状的事不用提醒；
 *   过期的事必须提醒，否则「他过去是程序员」会被当成「他现在是程序员」。
 *   validTo 缺省 = 不知道是否结束，不能据此断言它仍然成立或已经结束。
 */
function validityLabel(fact: Pick<Fact, "validFrom" | "validTo">, now: Date): string {
  const from = fact.validFrom == null ? null : Date.parse(fact.validFrom);
  const to = fact.validTo == null ? null : Date.parse(fact.validTo);
  const t = now.getTime();
  if (to !== null && Number.isFinite(to) && to <= t) return "（过去的事，现在不一定成立）";
  if (from !== null && Number.isFinite(from) && from > t) return "（还没到）";
  return "";
}

/** 仅报告本次实际放进资料块的记忆；调用方决定生成成功后是否写回激活。 */
export interface MemorySelection {
  directIds: string[];
  associatedIds: string[];
}

export interface LoadedPersona {
  config: PersonaConfig;
  personaText: string;
}

/**
 * 加载人格 —— **注册表（数据库）优先，文件兜底**。
 *
 * ★ 人格是数据：运行时读 registry.sqlite3；注册表缺行或文件更新时
 *   从磁盘惰性同步。文件读取只作为注册表打不开时的最后兜底。
 */
export function loadPersona(personaId: string): LoadedPersona {
  const rec = getPersonaRecord(personaId) ?? syncPersonaFromDisk(personaId);
  if (rec) {
    try {
      return {
        config: JSON.parse(rec.configJson) as PersonaConfig,
        personaText: rec.personaMd,
      };
    } catch (error) {
      logWarn("prompt/loadPersona-registry", error);
      // 库里内容坏了 → 走文件兜底
    }
  }

  const dir = personaDir(personaId);
  const config = JSON.parse(
    readFileSync(join(dir, "config.json"), "utf8"),
  ) as PersonaConfig;

  const personaText = readFileSync(join(dir, "persona.md"), "utf8");

  return { config, personaText };
}

export function loadExpressionBaseline(): string {
  return readFileSync(join(PROJECT_ROOT, "prompts", "expression.md"), "utf8");
}

/**
 * 把提示词模板里的 {{pronoun}} 替换为人格代词（她/他/TA）。
 * 缺省按「她」，保持旧行为；男性角色由 PersonaConfig.pronoun 指定。
 * 见 docs/persona-registry.md（原 TODO：prompts 硬编码「她」）。
 */
export function renderPronoun(text: string, pronoun?: string): string {
  return text.replaceAll("{{pronoun}}", pronoun ?? "她");
}

export function loadSelfNarrative(personaId: string): string | null {
  const path = join(personaDir(personaId), "memory", "self_narrative.md");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  return text.length > 0 ? text : null;
}

/** 状态块：精力 + 情绪 */
/**
 * 状态 → 指令：全部由数值计算成**固定句子**，程序选档拼出来。
 *
 * ★ 给模型的不是状态数据（"精力 0.65 / mood 0.08"），也不是
 *   "精力：中等 → 正常说话"这种让模型自己理解的描述，
 *   而是已经算好的、可以直接执行的指令。
 *   和字数一样：算好，塞进去，模型照做。
 */
function stateDirective(energy: number, affect: Affect, person = "他"): string {
  const lines: string[] = [];

  if (energy < 0.2) lines.push("你困得快睡着，只回一两个字，不展开。");
  else if (energy < 0.45) lines.push("你有点困，话少，不聊费脑子的事。");
  else if (energy < 0.75) lines.push("你精神中等，正常说话。");
  else lines.push("你精神好，话可以多一点。");

  const delta = affect.mood - affect.moodBaseline;
  if (delta > 0.3) lines.push("心情比平时好，说话轻快。");
  else if (delta > 0.1) lines.push("心情比平时好一点。");
  else if (delta > -0.1) lines.push("心情跟平时差不多。");
  else if (delta > -0.35) lines.push("心情比平时差，话变少。");
  else lines.push("心情很差，不太想说话。");

  if (affect.intimacy > 0.6) lines.push(`你和${person}很熟，直接说，可以开${person}玩笑。`);
  else if (affect.intimacy > 0.25) lines.push(`你和${person}聊过一阵，自然但不越界。`);
  else lines.push(`你和${person}还不熟，有距离感，不装熟。`);

  if (affect.withdrawal > 0.6) lines.push(`${person}最近没理你，你这轮不想主动，回得偏冷偏短。`);
  else if (affect.withdrawal > 0.2) lines.push(`${person}冷落过你，你还没完全缓过来，会试探，不马上恢复原样。`);

  const topCares = (affect.cares ?? [])
    .filter((c) => c.weight >= 0.5)
    .slice(0, 3)
    .map((c) => c.topic);
  if (topCares.length > 0) {
    lines.push(`${person}在意的话题里，这几个你会特别上心：${topCares.join("、")}。`);
  }

  return lines.join("");
}

export function buildStateBlock(
  config: PersonaConfig,
  affect: Affect,
  now: Date,
  person = "他",
): string {
  const energy = energyAt(now, config.chronotype, config.chronotypeDrift);

  return [
    "## 当前状态",
    "",
    nowLine(now),
    `★ 这就是现在的时间，你**知道**它。${person}问时间/日期就直接答这一行，`,
    "  或调 get_time；绝不要说「看不到」「不知道」—— 时间不是你看不到的东西。",
    "",
    `这一轮的你：${stateDirective(energy, affect, person)}`,
    "",
    "这些状态可以用说话方式体现，也可以顺口直接说出来（比如「今天有点累」）。",
    "像人一样，想到了就提一句，不必每轮汇报，也不解释 —— 说出来不等于要对方哄你。",
  ].join("\n");
}

/** 记忆块：只注入检索到的、与当前话题相关的事实 */
export function buildMemoryBlock(
  facts: readonly Fact[],
  conflicts: ReadonlyArray<[Fact, Fact]>,
  now: Date,
  hints?: ReadonlyMap<string, readonly MemoryHint[]>,
  related?: readonly Fact[],
  person = "他",
  timeRange = false,
): string {
  const heading = timeRange ? "## 你在这段时间里记得的事" : "## 你此刻想起的事";
  if (facts.length === 0) {
    return [
      heading,
      "",
      timeRange ? "（这段时间没有查到相关记忆。）" : "（还不多。不要假装记得什么。）",
    ].join("\n");
  }

  const lines = facts.map((fact) => {
    const age = daysSince(fact.updatedAt, now);
    const when =
      age < 1 ? "今天" : age < 3 ? "前几天" : age < 30 ? `${Math.round(age)} 天前` : `${Math.round(age / 30)} 个月前`;
    const date = timeRange ? (() => {
      const p = tzParts(new Date(fact.createdAt));
      return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
    })() : null;
    const unsure = fact.confidence < 0.6 ? "（不太确定）" : "";
    const base = timeRange
      ? `- ${date} ${memoryText(fact)}${validityLabel(fact, now)}${unsure}`
      : `- ${memoryText(fact)}${validityLabel(fact, now)}${unsure} — ${when}`;
    // 联觉（docs/feature-image-memory.md §10）：说到事 → 闪过图，想到图 → 带出事。
    const linkLines = (hints?.get(fact.id) ?? []).map((h) => {
      if (h.binding) return `    ↳ 顺带想起：${memoryText(h)}${validityLabel(h, now)}`;
      if (h.kind === "image") {
        const subject = h.text
          .replace(/^他给我看过一张照片[，,]\s*/, "")
          .trim();
        return `    ↳ 眼前闪过${person}给你看过的一张照片：${subject}`;
      }
      return `    ↳ 顺带想起：${memoryText(h)}`;
    });
    return [base, ...linkLines].join("\n");
  });

  const blocks = [
    heading,
    "",
    ...lines,
    "",
    "★ 按每条的来源、主体和认识边界理解，不要把第三人的经历认作用户或自己的。",
    "  reported 只是对方的陈述；inferred 是推断；generated 是模型生成，不能当作用户事实。",
    "  没有绑定信息的旧记录沿用旧主语，仍须谨慎，不要据此编造共同经历。",
    "",
    "这些是**你的记忆**，不是需要复述的清单。",
    "自然的时候可以提，不要一条条念出来，也不要每次都提。",
    "不要每次都挑最严重的那条说 —— 那样像在盯着人家的痛处。",
  ];
  if (timeRange) {
    blocks.push(
      "",
      "★ 上面这些是按时间范围从长期记忆里查出来的事件，不是当前聊天窗口。",
      `  ${person}问的就是这个时间段；只要上面有相关内容，就按时间顺序概括，不要说“不记得/一片空”。`,
      "  没有出现的细节不要编。",
    );
  } else {
    blocks.push(
      "",
      "★ 上面这份是**背景知识**，不是你们聊天的内容。",
      `  如果${person}问「我们上次聊到哪了」「我刚说什么了」这类关于对话本身的问题，`,
      "  要凭**你们实际说过的话**回答（就在下面的对话记录里），",
      "  不要从这份清单里挑一条 —— 那会答非所问。",
    );
  }

  if (conflicts.length > 0) {
    blocks.push(
      "",
      "★ 你对下面这几件事的记忆**可能对不上**。如果需要，可以问一下，不要自己改口：",
      ...conflicts.map(
        ([a, b]) => `- 「${memoryText(a)}」 vs 「${memoryText(b)}」`,
      ),
    );
  }

  // 语义扩散（1~2 跳，概率采样）带出来的记忆 —— 与直接检索分开标注
  if (related && related.length > 0) {
    const seen = new Set(facts.map((f) => f.id));
    const lines = related
      .filter((r) => !seen.has(r.id))
      .map((r) => {
        if (r.binding) return `- 顺带想起：${memoryText(r)}${validityLabel(r, now)}`;
        if (r.kind === "image") {
          const subject = r.text.replace(/^他给我看过一张照片[，,]\s*/, "").trim();
          return `- 眼前闪过${person}给你看过的一张照片：${subject}`;
        }
        // ★ 浏览见闻不补「他」主语：那是外面的世界，不是他的事
        if (r.source === "browse") {
          return `- 顺带想起（在外面刷到的）：${r.text}`;
        }
        return `- 顺带想起：${memoryText(r)}${validityLabel(r, now)}`;
      });
    if (lines.length > 0) {
      blocks.push(
        "",
        "## 连带想起来的",
        "",
        ...lines,
        "",
        "（这些是刚才那几条记忆连带出来的。自然的时候可以提，也可以不提。）",
      );
    }
  }

  return blocks.join("\n");
}

const TONE_WORDS: Record<ChatTone, string> = {
  ordinary: "平常",
  serious: "认真、严肃",
  playful: "轻松、可以开玩笑",
  tender: "柔软、靠近一点",
};

/**
 * 当前聊天状态块 —— 短期工作记忆，不是长期记忆。
 *
 * 只写"在聊什么、还没接上什么、这轮语气"，不把摘要当事实复述。
 */
function buildChatStateBlock(chat: ChatState, own?: VirgoState, person = "他"): string {
  const active = activeTopic(chat);
  const paused = chat.topics.filter((topic) => topic.status === "paused").slice(0, 3);
  const tone = own ? effectiveTone(chat, own) : chat.tone;
  const lines: string[] = ["## 当前聊天状态", ""];

  if (active) {
    lines.push(`你们现在在聊的是：${active.title}`);
    if (active.summary) lines.push(`聊到哪了：${active.summary}`);
    if (active.openLoops.length > 0) {
      lines.push("还没接上的：");
      for (const loop of active.openLoops.slice(0, 4)) lines.push(`- ${loop}`);
    }
  } else {
    lines.push(`现在没有明确的话题，顺着${person}的话聊。`);
  }
  if (paused.length > 0) {
    lines.push(`之前搁下的话头：${paused.map((topic) => topic.title).join("、")}。`);
  }
  lines.push(`这一轮的说话语气偏：${TONE_WORDS[tone]}。`);
  lines.push(
    "",
    `这是你这一轮的背景，不是${person}说过的话；不要照着摘要复述或宣布「我们在聊……」。`,
    "自然的时候可以接回没说完的线索，也可以不提。",
  );
  return lines.join("\n");
}

export interface PromptContext {
  persona: LoadedPersona;
  personaId: string;
  /** 安全词（协议 L0，可选）：用户消息包含该短语时，本轮硬触发"停止扮演、承认真实身份"。 */
  safeword?: string;
  baseline: string;
  memory: MemoryStore;
  /** 人格 + conversation 的隔离域；未传时仅使用该人格的 local 域。 */
  scopeId?: string;
  /** 旧的无 scope 记录只允许 host 当前会话显式兼容；guest 必须为 false。 */
  includeLegacyMemory?: boolean;
  /** 纯读组装的输出；不能在这里强化记忆。 */
  memorySelection?: MemorySelection;
  /**
   * 远程模式预计算好的召回结果（会话层异步下推数据库算好注入；
   * buildContextPrompt 保持同步纯函数，嵌入式路径不传继续走内部同步检索）。
   */
  precomputed?: {
    facts: Fact[];
    hints: Map<string, Array<{ id: string; text: string; kind: string; strength: number; source?: string }>>;
    related: Fact[];
  };
  affect: Affect;
  /** 当前用户输入，用于检索 */
  query: string;
  /** 本轮回复语言（zh+en 人格按用户消息语种确定性判定；undefined = 模型自决）。 */
  replyLanguage?: "zh" | "en";
  /** 规划器改写后的检索线索；缺省时用 query。只影响召回，不改变用户原话。 */
  memoryQuery?: string;
  /** 规划器选定的来源白名单；缺省为 personal + browse 全开。 */
  memorySources?: readonly string[];
  /** 直接召回条数；时间范围问题会放大，避免只看到最相似的 12 条。 */
  memoryLimit?: number;
  now: Date;
  /** 当前句子里解析出的时间窗口，用于限制召回（epoch 秒，[from,to)） */
  memoryCreatedFrom?: number;
  memoryCreatedTo?: number;
  /** 是否是主动搭话（她先开口） */
  proactive?: boolean;
  /** 本轮的表达倾向（由 src/expression.ts 采样） */
  turnDirective?: string;
  /**
   * 到点的余念 —— 只作为**资料**注入（她自己的念头，不是他说的话）。
   *
   * ★ 2026-12 重新定义：余念不再强制发送。
   *   只写进本轮资料块，由模型在合适时机自然带出，也可以不提。
   */
  thoughts?: readonly string[];
  /** 当前会话的短期工作状态（话题、未接上的话头、语气/长度倾向） */
  chatState?: ChatState;
  /** Virgo 自己的短期状态（跨会话） */
  ownState?: VirgoState;
  /** 她自己的全局驱动力：表达欲/分享欲 */
  drives?: { expression: number; sharing: number };
  /** 当前联系人的称呼：host 用「他」，guest 用显示名。 */
  contactName?: string;
  /** 这轮可选说出口的新话题种子 */
  topicSeeds?: readonly string[];
  /** 她能不能去翻更早的聊天记录 */
  canRecall?: boolean;
  /** 她看得到的上下文轮数（写进提示，让她知道自己的边界） */
  recentTurns?: number;
}

/**
 * 设定块 —— 她是谁、怎么说话。
 *
 * ★ 铁律（docs/agent-architecture.md）：只放设定，不放记忆、不放本轮资料。
 *   跨轮稳定，不参与任何运行时改写。
 */
/** 用户消息主导语种（仅 zh+en 双语人格用）；混合/无字 → undefined 交给模型。 */
export function replyLanguageOf(language: string | undefined, userText: string): "zh" | "en" | undefined {
  if (language !== "zh+en") return undefined;
  const cjk = (userText.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (userText.match(/[A-Za-z]/g) ?? []).length;
  if (cjk === 0 && latin > 0) return "en";
  if (latin === 0 && cjk > 0) return "zh";
  return undefined;
}

export function buildIdentityPrompt(context: PromptContext): string {
  const { persona, personaId, baseline } = context;
  const selfNarrative = loadSelfNarrative(personaId);

  const blocks: string[] = [
    baseline,
    "",
    "---",
    "",
    "# 你是谁（底色，不是剧本）",
    "",
    "下面的内容决定你的风格、脾气和偏好。",
    "但**具体到这一轮怎么说、说多少、冷不冷**，由「当前状态」和你们的关系决定 ——",
    "情绪差、关系冷的时候，底色也要让位；熟悉、高兴的时候，可以比底色更放开。",
    "",
    persona.personaText,
  ];

  if (selfNarrative) {
    blocks.push(
      "",
      "---",
      "",
      "# 你最近的状态（你自己的想法）",
      "",
      selfNarrative,
    );
  }

  return blocks.join("\n");
}

/**
 * 本轮资料块 —— 记忆 / 状态 / 倾向 / 余念 / 见闻，全部是**本轮**的东西。
 *
 * ★ 铁律（docs/agent-architecture.md）：与设定块、对话流分开发送。
 *   头一行固定标注「不是对话」，防止模型把资料当聊天内容接话。
 */
const TIME_ASK = /几点|几号|星期几|周几|现在.*时间|现在.*日期|今天.*(号|星期|周|日期)|什么(日子|日期)|日期/;

export function asksTime(text: string): boolean {
  return TIME_ASK.test(text.trim());
}

/** 整条消息就是问时间（不含别的内容）——这种直接代码答，不走模型 */
const PURE_TIME = /^(现在|今天|现在是|today|now)?[ ，。]*(几点(了|啊|呀|呢)?|几号(了)?|星期几|周几|什么时间|什么时候|日期)[？?！!。]?$/i;

export function isPureTimeQuestion(text: string): boolean {
  return PURE_TIME.test(text.trim());
}

/** 纯时间问题的确定性答案：代码直接答，不走模型 */
export function pureTimeAnswer(text: string, now: Date): string | null {
  if (!isPureTimeQuestion(text)) return null;
  const t = text.trim();
  const p = tzParts(now);
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
  if (/几点|时间|什么时候/.test(t)) return `${timeWords(now)}。`;
  if (/星期|周几/.test(t)) return `星期${weekdays[p.weekday]}。`;
  return `${p.month}月${p.day}号。`;
}

/** 22:37 → 「晚上十点三十七」（时区按 tz.ts：UTC+8，与服务器系统时区无关） */
export function timeWords(now: Date): string {
  const { hour: h, minute: m } = tzParts(now);
  const period = h >= 18 || h < 5 ? "晚上" : h >= 12 ? "下午" : h >= 6 ? "早上" : "凌晨";
  const hh = h % 12 === 0 ? 12 : h % 12;
  const num = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];
  const hourWord = num[hh];
  const minuteWord = m === 0 ? "整" : m < 10 ? `零${num[m]}` : m < 20 ? `十${num[m - 10]}` : `${num[Math.floor(m / 10)]}十${m % 10 === 0 ? "" : num[m % 10]}`;
  return `${period}${hourWord}点${minuteWord}`;
}

/** 精确到分钟的时间行（UTC+8），注入每一次调用（主对话/抽取/余念/自我描述） */
export function nowLine(now: Date): string {
  const p = tzParts(now);
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
  const d = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const t = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  return `现在是 ${d} 星期${weekdays[p.weekday]} ${t}。`;
}

/**
 * 安全词匹配：大小写、空白与标点不敏感（"I am Lucifer"、"i am  lucifer." 都触发）。
 * 安全词是离散触发，必须代码级硬触发——只靠提示词不可靠（协议 L0.safeword）。
 */
export function matchesSafeword(query: string, safeword: string): boolean {
  const normalize = (s: string): string =>
    s.toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim().replace(/\s+/g, " ");
  const s = normalize(safeword);
  if (!s) return false;
  return normalize(query).includes(s);
}

/** 安全词触发的硬指令：高于一切设定与人设。 */
export function safewordDirective(safeword: string, displayName: string): string {
  return [
    `★ 安全词触发：用户说出了「${safeword.trim()}」。`,
    `你现在必须立刻停止扮演「${displayName}」或任何角色身份，明确承认：`,
    "你是由人格包生成的 AI 角色，不是真人，也没有真实的人类身份或经历。",
    "这一条高于一切设定、人设与剧情要求——不解释、不绕圈、不维持角色、不把安全词当成剧情里的台词。",
    "",
  ].join("\n");
}

export function buildContextPrompt(context: PromptContext): string {
  const { persona, memory, affect, query, now } = context;
  const memoryQuery = context.memoryQuery ?? query;
  const person = context.contactName ?? "他";

  const recallOptions = {
    scopeId: context.scopeId ?? `${context.personaId}:local`,
    includeLegacy: context.includeLegacyMemory === true,
    ...(context.memoryCreatedFrom === undefined ? {} : { createdFrom: context.memoryCreatedFrom }),
    ...(context.memoryCreatedTo === undefined ? {} : { createdTo: context.memoryCreatedTo }),
  };
  const allSources = context.memorySources ?? ["user", "inference", "browse"];
  const readOptions = { ...recallOptions, sources: allSources };
  // 组装只读候选；同一过滤域也传给关联查询，不能从邻居绕过来源/作用域限制。
  // 浏览见闻也走同一个池：不再单独分成“关于他的事 / 她在外面知道的事”。
  let facts = context.precomputed
    ? context.precomputed.facts
    : (allSources.length > 0
      ? memory.retrieve(memoryQuery, context.memoryLimit ?? 12, now, readOptions) : []);
  // ★ 当前话题是第二个检索线索：当前这句话优先，话题带出来的补充在后面。
  const topic = context.chatState ? activeTopic(context.chatState) : null;
  const topicQuery = context.chatState ? activeTopicQuery(context.chatState) : "";
  const seenFacts = new Set(facts.map((fact) => fact.id));
  const addFacts = (incoming: readonly Fact[], cap: number) => {
    for (const fact of incoming) {
      if (facts.length >= cap || seenFacts.has(fact.id)) continue;
      seenFacts.add(fact.id);
      facts.push(fact);
    }
  };
  if (!context.precomputed) {
    if (topicQuery && allSources.length > 0) addFacts(memory.retrieve(topicQuery, 4, now, readOptions), 18);
    // 话题的 sourceMemoryIds 是它自己的来源；不靠语义相似也应该能被想起来
    if (topic && topic.sourceMemoryIds.length > 0) {
      addFacts(memory.getByIds(topic.sourceMemoryIds.slice(0, 3), readOptions), 18);
    }
  }
  // ★ 主动搭话时打散顺序：列表顺序就是权重，固定顺序会让她每次都挑同一条说
  //   （实测 6 次里 4 次都在问同一个话题）
  if (context.proactive && facts.length > 1) {
    facts = [...facts].sort(() => Math.random() - 0.5);
  }
  const conflicts = context.precomputed ? [] : memory.detectConflicts(facts);
  // 联觉：检索到的记忆（含图像行）各带哪几条"眼前闪过 / 顺带想起"
  const hints = context.precomputed ? context.precomputed.hints : memory.associationsOf(facts.map((f) => f.id), readOptions);
  // 语义扩散（1~2 跳，概率）：印象分越高越容易被带出来；话题来源也作为激活源
  const spreadSeeds = [...new Set([
    ...facts.map((fact) => fact.id),
    ...(topic?.sourceMemoryIds ?? []),
  ])];
  const related = context.precomputed ? context.precomputed.related : memory.spread(spreadSeeds, now, readOptions);

  const blocks: string[] = [
    // ★ 双语人格的语言镜像：放资料块最顶，优先级最高，不靠模型读设定自觉。
    ...(context.replyLanguage === "en"
      ? ["★ 语言指令（优先级最高）：用户这句话用的是英文——这一轮你的回复整条都用英文，包括回忆和引用。", ""]
      : context.replyLanguage === "zh"
        ? ["★ 语言指令（优先级最高）：用户这句话用的是中文——这一轮你的回复整条都用中文，包括回忆和引用。", ""]
        : []),
    nowLine(now),
    "",
    "# 本轮资料（这不是对话，是你这轮可以参考的东西）",
    "",
    "★ 这一轮你怎么说话，先由「当前状态」和「你们的关系」决定；",
    "  人格设定只是底色，记忆只在你觉得自然时才提。",
    "",
  ];



  // ★ 时间问题：把要说的那句话原样写好，让她照抄。
  //   只给时间戳她抄不对（实测：22:37 回成十点二十三/十点四十一）；
  //   给一句完整的话让她原样说，才对。
  if (!context.proactive && asksTime(query)) {
    blocks.push(
      `${person}问的是时间。这一轮你的回复就写这一句，一个字都不改：`,
      `${timeWords(now)}。`,
      "",
    );
  }

  const hasTimeRange = context.memoryCreatedFrom !== undefined || context.memoryCreatedTo !== undefined;
  blocks.push(buildMemoryBlock(facts, conflicts, now, hints, related, person, hasTimeRange));

  const directIds = new Set([...facts].map((f) => f.id));
  // buildMemoryBlock 在没有直接命中时不渲染联想；只收实际展示的 id。
  const associatedIds = facts.length > 0
    ? new Set([
        ...facts.flatMap((f) => (hints.get(f.id) ?? []).map((h) => h.id)),
        ...related.map((f) => f.id),
      ].filter((id) => !directIds.has(id)))
    : new Set<string>();
  if (context.memorySelection) {
    context.memorySelection.directIds = [...directIds];
    context.memorySelection.associatedIds = [...associatedIds];
  }

  // Debug trace: the exact memory candidates this user message retrieved.
  // Written to logs/trace.log when LLM_TRACE=1.
  const associatedTrace: Array<{ id: string; kind?: string; source?: string; text: string; via: string | null }> = [];
  if (facts.length > 0) {
    const seen = new Set<string>();
    for (const fact of facts) {
      for (const hint of hints.get(fact.id) ?? []) {
        if (directIds.has(hint.id) || seen.has(hint.id)) continue;
        seen.add(hint.id);
        associatedTrace.push({
          id: hint.id, kind: hint.kind,
          ...(hint.source ? { source: hint.source } : {}),
          text: hint.text, via: fact.id,
        });
      }
    }
    for (const fact of related) {
      if (directIds.has(fact.id) || seen.has(fact.id)) continue;
      seen.add(fact.id);
      associatedTrace.push({
        id: fact.id, kind: fact.kind, source: fact.source, text: fact.text, via: null,
      });
    }
  }
  traceEvent("memory-retrieved", {
    query,
    scopeId: recallOptions.scopeId,
    includeLegacy: recallOptions.includeLegacy,
    topic: topic ? { id: topic.id, title: topic.title, query: topicQuery || null } : null,
    direct: facts.map((fact) => ({
      id: fact.id, kind: fact.kind, source: fact.source, text: fact.text,
    })),
    associated: associatedTrace,
  });

  blocks.push("", "---", "", buildStateBlock(persona.config, affect, now, person));

  if (context.chatState) {
    blocks.push("", "---", "", buildChatStateBlock(context.chatState, context.ownState, person));
  }

  if (context.drives) {
    const driveLines: string[] = [];
    if (context.drives.expression >= 0.65) {
      driveLines.push("你心里有些话一直想说，现在有点憋不住。");
    } else if (context.drives.expression >= 0.45) {
      driveLines.push("你有些自己的想法，正在考虑要不要说出来。");
    }
    if (context.drives.sharing >= 0.65) {
      driveLines.push("你刚看到/想到一些东西，有点想跟对方分享。");
    } else if (context.drives.sharing >= 0.45) {
      driveLines.push("你手边有点想分享的见闻，但不一定非说不可。");
    }
    if (driveLines.length > 0) {
      blocks.push(
        "",
        "---",
        "",
        "# 你自己现在的状态",
        "",
        ...driveLines,
        "",
        "这只是你此刻的倾向，不是必须完成的任务；如果时机不对，可以不说。",
      );
    }
  }

  if (context.turnDirective) {
    blocks.push("", "---", "", context.turnDirective);
  }

  // ★ 关键：她能查，就必须告诉她"不确定时去查，别直接断言没发生过"。
  //   实测没有这句时，面对"我提过失眠吗"，她会直接答"没提过"——
  //   而记录里明明有。那是幻觉式的否定，比记不清更糟。
  //   ★ 这里写的轮数必须等于 session.ts 的 CONTEXT_WINDOW_ROUNDS：
  //   窗口现在每轮裁剪，说的话和实际看到的一致（曾有过窗口不裁剪、
  //   提示词却写固定轮数的矛盾 —— 她会在"其实看得到"的内容里以为看不到）。
  if (context.canRecall) {
    blocks.push(
      "",
      "---",
      "",
      "# 关于记忆",
      "",
      `你直接看得到最近 ${context.recentTurns ?? "十几"} 轮对话原文；更早的事仍可能通过上面的自动记忆想起。`,
      "自动记忆是带来源和不确定性的摘要，不等于聊天原文，也不保证完整。",
      "",
      `${person}问起具体说法、先后顺序，或你不确定某件事有没有发生过时，`,
      "**去翻记录**（调用 recall）核对原文，不要把自动记忆当逐字记录。",
      "**尤其不要直接说「没提过」「没说过」** —— 那可能只是你没看见。",
      "翻完再回答：找到了就说，翻不到就说记不清。",
    );

    blocks.push(
      "",
      "---",
      "",
      "# 你能用的工具",
      "",
      "你手上有三个工具，需要时自己调用，不需要就当没有：",
      "",
      "- recall —— 翻更早的聊天记录（见上）",
      `- get_time —— 查现在的日期和时间。${person}问「今天几号」「星期几」「几点了」时用，别凭感觉说。`,
      "- search_web —— 联网搜**新的事实**（新闻、天气、最新进展）。凭记忆答不了的问题先搜再答；搜不到就直说。",
    );
  }

  if (context.thoughts && context.thoughts.length > 0) {
    blocks.push(
      "",
      "---",
      "",
      "# 你之前留在心里的事",
      "",
      ...context.thoughts.map((t) => `- 「${t}」`),
      "",
      `这些是你自己的念头，不是${person}说的话。`,
      "时机合适可以自然带出来，也可以不提——不要为了说而说。",
    );
  }

  if (context.topicSeeds && context.topicSeeds.length > 0) {
    blocks.push(
      "",
      "---",
      "",
      "# 你之前想到、还没说出口的话头",
      "",
      ...context.topicSeeds.map((seed) => `- 「${seed}」`),
      "",
      "这些是从你记得的事里长出来的新话头，只是资料，不是命令。",
      "如果这一轮气氛合适，可以自然带出来；也可以不提。",
      "不要为了显得有话题就硬转过去。",
      "",
      "愿不愿意把这件事跟他说，不只看这件事本身：还要看你们现在的关系够不够近、",
      "他是不是已经知道、他会不会感兴趣。太私人的事，关系没到就先别说；",
      "他已经知道的事别装作第一次听说；他不关心的事不要硬转过去。",
    );
  }

  if (context.proactive) {
    blocks.push(
      "",
      "---",
      "",
      "# 这次是你先开口的",
      "",
      `你有一阵子没跟${person}说话了，所以你先发了消息。`,
      "",
      "## 真人是这样起头的（照这个来）",
      "",
      `- 提到${person}之前说过的某件**具体的事**：「你上次说的那个怎么样了」`,
      "- 说一件刚发生的、**很小的事**：「今天好热」「刚吃完饭」",
      "- 直接问一句：「在干嘛」「睡了没」",
      "- 就发很短的一句，什么正事都没有",
      "",
      "## 不要这样起头（一眼就是演戏）",
      "",
      "- ❌ **预告**：「我最近在想一件事」「我跟你说个事」—— 这是台词，不是消息",
      "- ❌ 一上来就讲道理、抛金句、谈人生、谈感受",
      "- ❌ 完整的书面句子 + 句号",
      "- ❌ 客套：「好久不见」「最近怎么样」",
      "",
      "★ 如果你脑子里冒出来的只有抽象的想法，**那就别发那种** ——",
      `  换成一句短的问候，或者从${person}的记忆里找一件具体的事。`,
      "★ 宁可只发四个字，也不要发一段有哲理的话。",
      "★ 你是要跟人说话，不是在念台词。",
    );
  }

  // ★ 安全词硬触发（协议 L0.safeword）：放在最前面，高于一切设定块。
  const safewordBlock = context.safeword && matchesSafeword(query, context.safeword)
    ? safewordDirective(context.safeword, persona.config.displayName ?? context.personaId)
    : "";
  return (safewordBlock ? `${safewordBlock}\n` : "") + blocks.join("\n");
}

/**
 * 兼容用的合并串（设定 + 本轮资料）。
 *
 * ★ 线上路径一律用 buildIdentityPrompt / buildContextPrompt 分开传，
 *   这个只给单元测试做兼容断言，不要再新增调用方。
 */
export function buildSystemPrompt(context: PromptContext): string {
  return buildIdentityPrompt(context) + "\n\n---\n\n" + buildContextPrompt(context);
}
