/**
 * L3 风格特征提取。
 *
 * 见 docs/mira-spec.md §5.1：
 *   L3 不负责"像不像"，只负责**差在哪** —— 逐项偏移量，不是总分。
 *
 * ★ 设计约束：
 *   - 纯函数，不读文件、不调模型，可在任何消息数组上跑
 *   - 只统计**风格**，不保留内容（输出里不出现原句）
 *   - 所有比率都是 0–1，便于后续与判别器对接
 */

export interface CharDistribution {
  count: number;
  mean: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  max: number;
}

export interface StyleFeatures {
  /** 消息条数（样本量，所有指标的置信度都依赖它） */
  messages: number;
  /** 轮数（连续同一人的消息算一轮） */
  turns: number;
  /** 每轮条数分布 */
  messagesPerTurn: CharDistribution;
  /** 单条字数分布 */
  chars: CharDistribution;

  punctuation: {
    /** 含句号 */
    period: number;
    /** 含问号 */
    question: number;
    /** 含逗号 */
    comma: number;
    /** 含省略号 */
    ellipsis: number;
    /** 完全无标点 */
    none: number;
    /** 含感叹号 */
    exclaim: number;
  };

  /** 含 emoji / 颜文字的比例 */
  emoji: number;
  /** 含拉丁字母的比例（中英混写） */
  latin: number;
  /** 含数字的比例 */
  digits: number;
  /** 以问号结尾的比例 */
  endQuestion: number;
  /**
   * 以语气词结尾的比例（合并口径，保留兼容）。
   *
   * ★ 这个口径有问题：它把**软化词**（吧呢啊哦呀）和**语法词**（了的吗）混在一起。
   *   真人的 7% 里主要的是了/的/吗；生成端多出来的才是吧/呢/啊。
   *   拿合并口径去要求生成端，会逼着模型写不通顺的句子（"我吃过"→"我吃"）。
   *   拆分见 endSoftening / endGrammatical。
   */
  endParticle: number;
  /** 以**软化**语气词结尾（吧呢啊哦呀嘛哈诶欸喔）—— 这个才是"AI 语气" */
  endSoftening: number;
  /** 以**语法/疑问**语气词结尾（了的吗）—— 这个是正常中文 */
  endGrammatical: number;

  /** 高频二元组（中文按字切），只保留前 20，用于看语言指纹 */
  topBigrams: Array<[string, number]>;
  /** 不同二元组数 / 总二元组数 —— 词汇离散度 */
  lexicalDiversity: number;
}

// ---------------------------------------------------------------- 工具

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F900}-\u{1F9FF}]/u;
const LATIN_RE = /[A-Za-z]/;
const DIGITS_RE = /[0-9]/;
const PARTICLE_RE = /[啊吧呢吗了的有哦呀嘛哈诶欸喔]$/;

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

function distribution(values: readonly number[]): CharDistribution {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    mean: sorted.length === 0 ? 0 : sum / sorted.length,
    p10: percentile(sorted, 0.1),
    p25: percentile(sorted, 0.25),
    p50: percentile(sorted, 0.5),
    p75: percentile(sorted, 0.75),
    p90: percentile(sorted, 0.9),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

/** 中文按字符二元组切分；ASCII 词整体保留 */
export function bigrams(text: string): string[] {
  const norm = text.replace(/\s+/g, " ").trim();
  const out: string[] = [];
  for (const chunk of norm.split(" ")) {
    if (!chunk) continue;
    if (/^[A-Za-z0-9]+$/.test(chunk)) {
      out.push(chunk.toLowerCase());
      continue;
    }
    if (chunk.length === 1) {
      out.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i++) out.push(chunk.slice(i, i + 2));
  }
  return out;
}

const ratio = (n: number, total: number) => (total === 0 ? 0 : n / total);

// ---------------------------------------------------------------- 主函数

export interface StyledMessage {
  role: "user" | "agent";
  content: string;
}

/**
 * 从消息序列提取风格特征。
 *
 * @param messages 按时间正序
 * @param role 只统计这个角色（Mira 要的是用户本人）
 */
export function extractStyle(
  messages: readonly StyledMessage[],
  role: "user" | "agent" = "user",
): StyleFeatures {
  const mine = messages.filter((m) => m.role === role && m.content.trim().length > 0);

  const chars = mine.map((m) => m.content.length);

  // 轮：连续同一角色的消息为一条轮
  const turnSizes: number[] = [];
  let current = 0;
  for (const m of messages) {
    if (m.role === role) current++;
    else if (current > 0) {
      turnSizes.push(current);
      current = 0;
    }
  }
  if (current > 0) turnSizes.push(current);

  let period = 0;
  let question = 0;
  let comma = 0;
  let ellipsis = 0;
  let none = 0;
  let exclaim = 0;
  let emoji = 0;
  let latin = 0;
  let digits = 0;
  let endQuestion = 0;
  let endParticle = 0;
  let endSoftening = 0;
  let endGrammatical = 0;

  const gramCount = new Map<string, number>();
  let gramTotal = 0;

  for (const m of mine) {
    const t = m.content.trim();
    if (/[。.]/.test(t)) period++;
    if (/[?？]/.test(t)) question++;
    if (/[，,]/.test(t)) comma++;
    if (/[…]{1,}|\.{3,}/.test(t)) ellipsis++;
    if (/[!！]/.test(t)) exclaim++;
    if (!/[。，,！!？?、；;：:]/.test(t)) none++;
    if (EMOJI_RE.test(t)) emoji++;
    if (LATIN_RE.test(t)) latin++;
    if (DIGITS_RE.test(t)) digits++;
    if (/[?？]$/.test(t)) endQuestion++;
    if (PARTICLE_RE.test(t)) endParticle++;
    if (/[吧呢啊哦呀嘛哈诶欸喔]$/u.test(t)) endSoftening++;
    if (/[了的吗]$/u.test(t)) endGrammatical++;

    const grams = bigrams(t);
    gramTotal += grams.length;
    for (const g of grams) gramCount.set(g, (gramCount.get(g) ?? 0) + 1);
  }

  const topBigrams = [...gramCount.entries()]
    .filter(([g]) => g.length > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  const n = mine.length;

  return {
    messages: n,
    turns: turnSizes.length,
    messagesPerTurn: distribution(turnSizes),
    chars: distribution(chars),
    punctuation: {
      period: ratio(period, n),
      question: ratio(question, n),
      comma: ratio(comma, n),
      ellipsis: ratio(ellipsis, n),
      none: ratio(none, n),
      exclaim: ratio(exclaim, n),
    },
    emoji: ratio(emoji, n),
    latin: ratio(latin, n),
    digits: ratio(digits, n),
    endQuestion: ratio(endQuestion, n),
    endParticle: ratio(endParticle, n),
    endSoftening: ratio(endSoftening, n),
    endGrammatical: ratio(endGrammatical, n),
    topBigrams,
    lexicalDiversity: gramTotal === 0 ? 0 : gramCount.size / gramTotal,
  };
}

// ---------------------------------------------------------------- 报告

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const num = (x: number) => x.toFixed(1);

/** 人读的报告（不含任何原文，只有统计） */
export function formatStyleReport(f: StyleFeatures, label: string): string {
  const lines = [
    `── ${label} ──`,
    `样本：${f.messages} 条消息 / ${f.turns} 轮`,
    "",
    "每轮条数    " +
      `均值 ${num(f.messagesPerTurn.mean)}  ` +
      `p50 ${f.messagesPerTurn.p50}  p90 ${f.messagesPerTurn.p90}  max ${f.messagesPerTurn.max}`,
    "单条字数    " +
      `均值 ${num(f.chars.mean)}  ` +
      `p10 ${f.chars.p10}  p50 ${f.chars.p50}  p90 ${f.chars.p90}  max ${f.chars.max}`,
    "",
    "标点",
    `  句号 ${pct(f.punctuation.period)}   问号 ${pct(f.punctuation.question)}   ` +
      `逗号 ${pct(f.punctuation.comma)}`,
    `  省略号 ${pct(f.punctuation.ellipsis)}   感叹号 ${pct(f.punctuation.exclaim)}   ` +
      `完全无标点 ${pct(f.punctuation.none)}`,
    "",
    "习惯",
    `  emoji ${pct(f.emoji)}   拉丁字母 ${pct(f.latin)}   数字 ${pct(f.digits)}`,
    `  以问号结尾 ${pct(f.endQuestion)}   以语气词结尾 ${pct(f.endParticle)}`,
    `  词汇离散度 ${f.lexicalDiversity.toFixed(3)}`,
    "",
    "高频二元组  " +
      f.topBigrams
        .slice(0, 10)
        .map(([g, c]) => `${g}(${c})`)
        .join(" "),
  ];
  return lines.join("\n");
}
