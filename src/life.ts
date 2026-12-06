/**
 * 生活时刻 —— 她在赛博空间里的"今天"。
 *
 * 见 docs/feature-social-browsing.md 与 docs/agent-architecture.md：
 *   ★ 你出门拿外卖会想到要分享的事；她没有物理世界，所以给她
 *     定时、预算内的公开内容浏览（先 B 站，纯只读），形成的印象
 *     就是她主动开口与聊天时的素材。
 *
 * 原则：
 *   - 只读：不发帖、不评论、不点赞、不关注（互动审批链一概不做）
 *   - 印象而非存档：detail 永远为空，只记得大概和感受
 *   - 预算与节律：精力低不刷、距离上次浏览不够久不刷、失败静默跳过
 *   - 数值与状态落盘（memory/life.json），不在内存里漂
 *
 * 零新依赖：纯 node fetch + 现有 LLM 客户端，直接跑在服务进程内。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parseJsonLoose } from "./extract.ts";
import { addImpression } from "./impression.ts";
import { chat, traceEvent, type LlmConfig } from "./llm.ts";
import { PROJECT_ROOT } from "./paths.ts";
import { fetchBilibili } from "./social.ts";
import { energyAt } from "./state.ts";
import type { PersonaConfig } from "./types.ts";

/** 每个时刻最多看多少条（用户拍板：多点） */
const BROWSE_LIMIT = Number(process.env["PYGMALION_BROWSE_LIMIT"] ?? 10);
/** 每个时刻最多留多少条印象 */
const MAX_IMPRESSIONS = 3;
/** 两次浏览的最小间隔（小时）——"生活时刻"不连轴转 */
const MIN_INTERVAL_HOURS = Number(process.env["PYGMALION_BROWSE_INTERVAL_HOURS"] ?? 4);

function lifePath(dir: string): string {
  return join(dir, "life.json");
}

interface LifeState {
  lastBrowseAt: number | null;
}

function loadLife(dir: string): LifeState {
  const path = lifePath(dir);
  if (!existsSync(path)) return { lastBrowseAt: null };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LifeState>;
    return {
      lastBrowseAt:
        typeof parsed.lastBrowseAt === "number" && Number.isFinite(parsed.lastBrowseAt)
          ? parsed.lastBrowseAt
          : null,
    };
  } catch {
    return { lastBrowseAt: null };
  }
}

function saveLife(dir: string, state: LifeState): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(lifePath(dir), JSON.stringify(state, null, 2), "utf8");
}

/**
 * 现在该不该出去看一圈。
 *
 * 挂靠精力曲线：她睡着的时候不刷；距离上次浏览太近不刷。
 */
export function shouldBrowse(
  dir: string,
  config: PersonaConfig,
  now: Date,
): { should: boolean; reason: string } {
  const energy = energyAt(now, config.chronotype, config.chronotypeDrift);
  if (energy < 0.25) {
    return { should: false, reason: "她这个点基本是睡着的" };
  }
  const last = loadLife(dir).lastBrowseAt;
  if (last !== null && now.getTime() - last < MIN_INTERVAL_HOURS * 3_600_000) {
    return { should: false, reason: "离上次出去看世界还不够久" };
  }
  return { should: true, reason: "" };
}

/** 把 LLM 输出的印象 JSON 归一化（防御：坏输出 = 空） */
export function coerceBrowseImpressions(
  parsed: unknown,
): Array<{ what: string; feel: number; intensity: number }> {
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ what: string; feel: number; intensity: number }> = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const what = typeof record["what"] === "string" ? record["what"].trim().slice(0, 40) : "";
    if (!what) continue;
    const clamp = (v: unknown) => {
      const n = typeof v === "number" && !Number.isNaN(v) ? v : 0;
      return Math.max(-1, Math.min(1, n));
    };
    out.push({ what, feel: clamp(record["feel"]), intensity: clamp(record["intensity"]) });
  }
  return out.slice(0, MAX_IMPRESSIONS);
}

export interface BrowseResult {
  fetched: number;
  kept: number;
  skippedReason?: string;
}

/**
 * 出去看一圈：抓取 B 站热门 → LLM 压成印象 → 落盘。
 *
 * ★ 任何一步失败都静默跳过（B 站偶发 -352 风控、LLM 超时都不算什么）——
 *   她那天就少看一个视频，无感。绝不重试。
 */
export async function browseOnce(
  llm: LlmConfig,
  dir: string,
  config: PersonaConfig,
  now: Date,
): Promise<BrowseResult> {
  const gate = shouldBrowse(dir, config, now);
  if (!gate.should) return { fetched: 0, kept: 0, skippedReason: gate.reason };

  const items = await fetchBilibili(BROWSE_LIMIT);
  if (items.length === 0) return { fetched: 0, kept: 0, skippedReason: "什么都没读到" };

  const prompt = readFileSync(join(PROJECT_ROOT, "prompts", "browse.md"), "utf8");
  const payload = items.map((i) => `- ${i.title}`).join("\n");
  const raw = await chat(
    llm,
    [
      { role: "system", content: prompt },
      { role: "user", content: payload },
    ],
    { temperature: 0.7 },
  );

  const impressions = coerceBrowseImpressions(parseJsonLoose(raw));
  for (const imp of impressions) {
    addImpression(
      dir,
      {
        what: imp.what,
        who: "bilibili 热门",
        feel: imp.feel,
        intensity: imp.intensity,
        decay: "normal",
        source: "bilibili",
      },
      now,
    );
  }

  saveLife(dir, { lastBrowseAt: now.getTime() });
  traceEvent("browse", { fetched: items.length, kept: impressions.length });
  return { fetched: items.length, kept: impressions.length };
}
