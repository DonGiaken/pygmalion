/**
 * 回复迟滞 —— 她不该秒回。
 *
 * ★ 为什么这是"像人"的一部分：
 *   秒回是机器最明显的特征之一。真人有输入成本：
 *   读到、想一想、组织语言、打字。这段时间不是浪费，是**存在感的证据**。
 *
 * 三条规则：
 *   1. 基本迟滞 5–12 秒（内容越长越久）
 *   2. 用户的话看起来没说完 → 再多等一会儿，让他把话说完
 *   3. 用户正在打字 → 一直等到他停下来
 */

/** 基本的迟滞区间（毫秒） */
export const DELAY_MIN_MS = 5_000;
export const DELAY_MAX_MS = 12_000;

/** 用户还在打字时，最多额外等这么久 */
export const TYPING_GRACE_MS = 12_000;

/** 判定"还在打字"的静默阈值：最后一次输入之后这么久才算停 */
export const TYPING_IDLE_MS = 1_800;

/** 没说完时的额外等待 */
export const INCOMPLETE_EXTRA_MS = 4_000;

/** 句尾这些标点说明话没说完 */
const OPEN_ENDED_PUNCT = /[，,、；;：:…\-—（(【\[]$/u;

/** 句尾这些词说明还有下文 */
const TRAILING_CONNECTORS = [
  "但是", "但", "不过", "而且", "然后", "因为", "所以", "如果", "要是",
  "还有", "就是", "其实", "只是", "或者", "以及", "对了", "另外",
  "and", "but", "because", "so", "if", "or",
];

/**
 * 这段话看起来说完了吗？
 *
 * ★ 只做保守判断：宁可漏判（少等），不要误判（把完整的话当成没说完，
 *   结果她一直不说话，用户以为坏了）。
 */
export function looksIncomplete(text: string): boolean {
  const t = text.trim();
  if (!t) return false;

  // 很短且没有句末标点：可能是刚起头（"我今天" / "那个"）
  const hasTerminal = /[。！？!?…~～]$/u.test(t);
  if (OPEN_ENDED_PUNCT.test(t)) return true;

  const lower = t.toLowerCase();
  for (const c of TRAILING_CONNECTORS) {
    if (lower.endsWith(c)) return true;
  }

  // 句尾挂在这些字上，说明话被截断了
  //   ★ 故意**不包含**"了/的/吗/吧" —— "算了""在吗"都是说完的话。
  //   宁可漏判（少等一点），也不要误判（把完整的话当成没说完，
  //   结果她一直不说话，用户会以为坏了）。
  const midSentenceTail = /[我你他她它和跟把被是在很太不没都就还]\s*$/u;
  if (!hasTerminal && midSentenceTail.test(t)) return true;

  return false;
}

export interface DelayOptions {
  /** 0..1 */
  energy: number;
  /** 她这一轮要说的总字数 */
  replyChars: number;
  /** 用户刚发的那句话 */
  userText: string;
  /** 用户此刻是否还在打字 */
  userTyping?: boolean;
}

/**
 * 算这一轮该等多久。
 *
 * 返回的只是"她自己这一侧"的迟滞；用户仍在打字的等待由调用方
 * 用 TYPING_GRACE_MS 另外处理（因为那要轮询，不是一次算出来的）。
 */
export function replyDelayMs(options: DelayOptions): number {
  const { energy, replyChars, userText } = options;

  // 基本：5 秒起，内容越长越久，封顶 12 秒
  const byLength = DELAY_MIN_MS + Math.min(DELAY_MAX_MS - DELAY_MIN_MS, replyChars * 70);

  // 精力低的时候反应慢一点（但不超过 1.2 秒，否则半夜永远不回）
  const byEnergy = (1 - Math.max(0, Math.min(1, energy))) * 1_200;

  // 他没说完 → 多等一会儿，把话留给他
  const byIncomplete = looksIncomplete(userText) ? INCOMPLETE_EXTRA_MS : 0;

  const total = byLength + byEnergy + byIncomplete;
  return Math.round(Math.max(DELAY_MIN_MS, Math.min(DELAY_MAX_MS + INCOMPLETE_EXTRA_MS, total)));
}
