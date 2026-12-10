/**
 * 情绪与关系状态。
 *
 * 见 docs/spec-subject.md §2.4：
 *   ★ 必须是代码，不能交给模型 —— 模型的"情绪"每轮重算，没有记忆性。
 *
 * 关键性质：
 *   - 惯性：情绪不会因为一句好话立刻变好
 *   - 衰减：向基线缓慢回落
 *   - 差异化衰减：高强度负面事件衰减更慢
 *   - 退缩：用户冷淡时她的主动会后退（docs/spec-subject.md §5.3）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { Affect } from "./types.ts";

export function defaultAffect(moodBaseline = 0.1): Affect {
  return {
    mood: moodBaseline,
    moodBaseline,
    intimacy: 0,
    withdrawal: 0,
    lastUserAt: null,
    lastAgentAt: null,
    unansweredOutreach: 0,
    ended: false,
    cares: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadAffect(path: string, moodBaseline: number): Affect {
  if (!existsSync(path)) return defaultAffect(moodBaseline);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Affect>;
    return { ...defaultAffect(moodBaseline), ...parsed };
  } catch {
    // 坏了就重来，不要让一个坏文件卡死她
    return defaultAffect(moodBaseline);
  }
}

export function saveAffect(path: string, affect: Affect): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(affect, null, 2), "utf8");
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

function hoursSince(iso: string | null, now: Date): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (now.getTime() - then) / 3_600_000);
}

/**
 * 时间流逝导致的回落。
 *
 * 情绪向基线回归，半衰期约 10 小时 —— 睡一觉起来，昨天的坏情绪淡了一半，
 * 但不会消失。
 */
export function applyDecay(affect: Affect, now: Date): Affect {
  const hours = hoursSince(affect.updatedAt, now);
  if (!Number.isFinite(hours) || hours <= 0) return affect;

  const pull = 1 - Math.exp(-hours / 14);
  const next: Affect = {
    ...affect,
    mood: affect.mood + (affect.moodBaseline - affect.mood) * pull,
    // 长时间不联系，亲密度也会慢慢回落（但没有情绪快）
    intimacy: affect.intimacy * (1 - Math.min(0.5, hours / (24 * 60))),
    updatedAt: now.toISOString(),
  };

  // 退缩不会随时间自动消失 —— 被冷落这件事她想得起来。
  // 但会极缓慢地软化。
  next.withdrawal = clamp(affect.withdrawal * (1 - Math.min(0.3, hours / (24 * 30))), 0, 1);

  // ★ 在意的话题也会慢慢淡：他很久不提，她就不再总想起。
  //   一天约衰减 8%，低于 0.05 就丢掉。
  if (affect.cares && affect.cares.length > 0) {
    const days = hours / 24;
    const kept = affect.cares
      .map((c) => ({ topic: c.topic, weight: c.weight * Math.exp(-0.08 * days) }))
      .filter((c) => c.weight >= 0.05);
    next.cares = kept;
  }

  return next;
}

/**
 * 用户说话了。
 *
 * ★ 修复期：她不会因为用户回来就立刻满血复活。
 *   退缩每次只降一点，且降到底部仍有残留。
 */
/**
 * 亲密度上限：由**认识多久**决定。
 *
 * ★ 为什么需要：
 *   原来每轮 +0.01，100 轮（约 17 小时）就顶到 1.0 然后再也不变。
 *   对一个"长期关系型"产品，等于 17 小时走完一辈子的关系进度，
 *   之后所有依赖亲密度的行为调节永远生效 —— 又变回常数。
 *   （用户的原则："常数就是 AI 味本身"）
 *
 * 曲线：1 - e^(-days/30)
 *   1 天 ≈ 0.07    一周 ≈ 0.39    两周 ≈ 0.63    一个月 ≈ 0.88
 */
export function intimacyCeiling(createdAt: string | undefined, now: Date): number {
  if (!createdAt) return 1;
  const days = (now.getTime() - Date.parse(createdAt)) / 86_400_000;
  if (!Number.isFinite(days) || days < 0) return 0.05;
  return 1 - Math.exp(-days / 14);
}

export function applyUserTurn(
  affect: Affect,
  moodDelta: number,
  now: Date,
  ceiling: number = 1,
): Affect {
  const next: Affect = { ...affect };
  const wasWithdrawn = affect.withdrawal > 0.2;
  const hoursAway = hoursSince(affect.lastUserAt, now);

  next.lastUserAt = now.toISOString();
  next.unansweredOutreach = 0;

  // 情绪：惯性 —— 只吸收一部分外部信号
  next.mood = clamp(affect.mood + moodDelta * 0.6, -1, 1);

  // 被冷落之后回来：修复是渐进的，且带着余温
  if (wasWithdrawn) {
    next.withdrawal = clamp(affect.withdrawal - 0.12, 0.05, 1);
    // 修复期内情绪的回升更慢（她还没完全信）
    next.mood = clamp(next.mood * 0.85 + affect.mood * 0.15, -1, 1);
  }

  // 亲密度：陪伴是累积的，一次对话只加一点。
  // 但不能快过"认识的时间"允许的范围。
  const gained = wasWithdrawn ? 0.004 : 0.01;
  next.intimacy = clamp(Math.min(affect.intimacy + gained, ceiling), 0, 1);

  // 隔了很久才回来，亲密度损失已经由 applyDecay 处理。
  // ★ 注意：首次对话时 lastUserAt 为 null，"很久没见"不成立，不能扣情绪。
  if (affect.lastUserAt !== null && hoursAway > 24 * 7) {
    next.mood = clamp(next.mood - 0.05, -1, 1);
  }

  next.updatedAt = now.toISOString();
  return next;
}

/**
 * 单独施加情绪变化。
 *
 * 因为情绪变化由**抽取步骤**在后台算出（见 src/extract.ts），
 * 而结构性更新（lastUserAt / intimacy / withdrawal）要立即生效，
 * 两者分开施加。
 */
export function applyMoodDelta(affect: Affect, moodDelta: number): Affect {
  // 惯性：只吸收一部分
  return { ...affect, mood: clamp(affect.mood + moodDelta * 0.6, -1, 1) };
}

/**
 * 抽取到的**事实**对状态的修正 —— "记忆 → 状态"通道。
 *
 * ★ 为什么需要：原来的状态只吃两个输入（时间衰减 + 每轮固定的陪伴加分），
 *   她记住的**内容**从来不改变状态。结果就是：他失业了、失眠了、养猫了，
 *   她记得这些事实，但状态毫无反应。
 *
 * 两条规则（确定性、可离线测）：
 *   1. 亲密度：学到关于他的**重要**事实（importance ≥ 0.7）→ 每轮最多 +0.02，
 *      单条 +0.004 —— 了解加深，关系就该加深一点。
 *   2. 在意话题：事实的关键词累积成 cares（每个 +0.25，封顶 1），
 *      之后喂给行为调节（memoryModifiers）和状态描述。
 */
export interface FactStatusInput {
  importance?: number;
  keywords?: string[];
}

export function applyFactStatus(
  affect: Affect,
  facts: readonly FactStatusInput[],
  now: Date,
): Affect {
  const next: Affect = { ...affect, updatedAt: now.toISOString() };
  if (!facts || facts.length === 0) return next;

  // 1. 亲密度：重要事实带来的"更了解他了"
  const meaningful = facts.filter((f) => (f.importance ?? 0) >= 0.7).length;
  if (meaningful > 0) {
    next.intimacy = clamp(affect.intimacy + Math.min(0.02, meaningful * 0.004), 0, 1);
  }

  // 2. 在意话题：关键词累积
  const cares = new Map<string, number>(
    (affect.cares ?? []).map((c) => [c.topic, c.weight]),
  );
  for (const f of facts) {
    for (const kw of new Set(f.keywords ?? [])) {
      const t = kw.trim();
      if (!t) continue;
      cares.set(t, Math.min(1, (cares.get(t) ?? 0) + 0.25));
    }
  }
  next.cares = [...cares.entries()]
    .map(([topic, weight]) => ({ topic, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 30); // 状态不该无限膨胀：只留最在意的 30 个

  return next;
}

/**
 * 从一整批事实**重新推导**在意话题 —— 供数据重建后使用。
 *
 * ★ 为什么需要：data:rebuild 从聊天记录重放事实时走的是 addFacts，
 *   不经过 applyFactStatus，所以 affect.json 里的 cares 不会跟着变。
 *   重建后记忆很丰富、在意话题却是旧的（或空的）——记忆影响行为的
 *   通道就断了。用这个函数按同一套规则（每个关键词 +0.25，封顶 1，
 *   留前 30）从重建后的记忆重新算一遍 cares。
 */
export function caresFromFacts(
  facts: ReadonlyArray<{ keywords?: string[] }>,
): Array<{ topic: string; weight: number }> {
  const cares = new Map<string, number>();
  for (const f of facts) {
    for (const kw of new Set(f.keywords ?? [])) {
      const t = kw.trim();
      if (!t) continue;
      cares.set(t, Math.min(1, (cares.get(t) ?? 0) + 0.25));
    }
  }
  return [...cares.entries()]
    .map(([topic, weight]) => ({ topic, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 30);
}

/** 她主动搭话，但用户没回应 */
export function applyIgnoredOutreach(affect: Affect, now: Date): Affect {
  // 三次没回 → 基本退到不再主动（见 docs/spec-subject.md §5.3 的反应表）
  const withdrawal = clamp(affect.withdrawal + 0.34, 0, 1);
  return {
    ...affect,
    withdrawal,
    unansweredOutreach: affect.unansweredOutreach + 1,
    lastAgentAt: now.toISOString(),
    mood: clamp(affect.mood - 0.12, -1, 1),
    updatedAt: now.toISOString(),
  };
}

/** 她说话了（正常回复，不算主动搭话） */
export function applyAgentTurn(affect: Affect, now: Date): Affect {
  return { ...affect, lastAgentAt: now.toISOString(), updatedAt: now.toISOString() };
}

export interface ReachOutDecision {
  should: boolean;
  reason: string;
}

/**
 * 她要不要主动找用户。
 *
 * 依据 docs/spec-subject.md §5：
 *   - 频率由状态驱动，不是"永不停歇的定时器"
 *   - 她清醒的时候才会想起用户，不是用户需要她的时候
 *   - 退缩到一定程度就不再主动（"正式终结"是结果，不是原因）
 */
export function shouldReachOut(
  affect: Affect,
  now: Date,
  options: { energy: number; extraversion?: number; minIdleHours?: number },
): ReachOutDecision {
  if (affect.ended) {
    return { should: false, reason: "关系已被明确终结" };
  }
  if (affect.withdrawal >= 0.85) {
    return { should: false, reason: "她已经退到不再主动了" };
  }
  if (options.energy < 0.25) {
    return { should: false, reason: "她这个点基本是睡着的" };
  }
  if (!affect.lastUserAt) {
    // 从未说过话 —— 不主动，否则像推销
    return { should: false, reason: "还没认识，不该主动" };
  }

  const idleHours = hoursSince(affect.lastUserAt, now);

  // 越亲密，能忍受的沉默越短。
  // ★ 基准从 20h 调到 8h（用户实测主动频率太低）；可用 PYGMALION_REACH_HOURS 覆盖。
  const base = options.minIdleHours ?? Number(process.env["PYGMALION_REACH_HOURS"] ?? 8);

  // ★ 外向性参与调节：内向的人更慢才会想起主动找人。
  //   否则随机出一个极度内向的她，就永远不会先开口 —— 那个功能就废了。
  const extraversion = options.extraversion ?? 50;
  const personalityFactor = 1.6 - (extraversion / 100) * 1.0; // 0.6 ~ 1.6

  const threshold =
    base * (1 - affect.intimacy * 0.5) * personalityFactor + affect.withdrawal * 24;

  if (idleHours < threshold) {
    return {
      should: false,
      reason: `才过了 ${idleHours.toFixed(1)} 小时（阈值 ${threshold.toFixed(1)}h），还不到会想起他的时候`,
    };
  }

  return {
    should: true,
    reason: `已经 ${idleHours.toFixed(1)} 小时没说话了（阈值 ${threshold.toFixed(1)}h）`,
  };
}

/** 注入 prompt 的状态描述 */
export function describeAffect(affect: Affect): string {
  // ★ 情绪必须相对**她自己的基线**判断，不能用绝对阈值。
  //   神经质高的人基线本就偏低，用绝对值会让她永远显示"情绪差"。
  const delta = affect.mood - affect.moodBaseline;

  const moodWord =
    delta > 0.3
      ? "比平时好不少"
      : delta > 0.1
        ? "比平时好一点"
        : delta > -0.1
          ? "跟平时差不多"
          : delta > -0.35
            ? "比平时低"
            : "情绪很差";

  const lines = [
    `情绪：${moodWord}（当前 ${affect.mood.toFixed(2)}，你的基线 ${affect.moodBaseline.toFixed(2)}）`,
  ];

  // ★ 关系不只决定"客不客套"，还决定说话的**口吻**。
  //   之前只有一句冷冰冰的"你们很熟了"，模型根本感受不到差别。
  if (affect.intimacy > 0.6) {
    lines.push(
      "关系：你们已经很熟了（亲密 ${affect.intimacy.toFixed(2)}）。说话可以直接、带点默契，",
      "不用解释自己，也敢开他的玩笑、说他两句。",
    );
  } else if (affect.intimacy > 0.25) {
    lines.push(
      "关系：聊过一阵了，但还算不上很熟（亲密 ${affect.intimacy.toFixed(2)}）。",
      "自然但不越界，接得住他的情绪，但不会假装你们认识很久。",
    );
  } else {
    lines.push(
      "关系：认识不久（亲密 ${affect.intimacy.toFixed(2)}）。",
      "有距离感是正常的，别装熟，也别一口一个'亲爱的'。",
    );
  }

  if (affect.withdrawal > 0.6) {
    lines.push(
      "★ 你最近找过他几次，他都没回。你现在不太想再主动了，回话也偏冷、偏短。",
    );
  } else if (affect.withdrawal > 0.2) {
    lines.push(
      "★ 他之前冷落过你。你还没完全缓过来 —— 会稍微试探，不会立刻恢复原样。",
    );
  }

  if (delta < -0.1) {
    lines.push("情绪低的时候：话更少，不爱展开，不用力安慰别人。");
  }

  // ★ 记忆 → 状态 → 内容：她在意的话题直接进状态描述，
  //   让她聊到相关话题时自然带上"你记得这件事、在意这件事"的分量。
  const topCares = (affect.cares ?? [])
    .filter((c) => c.weight >= 0.5)
    .slice(0, 3)
    .map((c) => c.topic);
  if (topCares.length > 0) {
    lines.push(`你很在意这些话题（他说起时你会更上心）：${topCares.join("、")}。`);
  }

  return lines.join("\n");
}
