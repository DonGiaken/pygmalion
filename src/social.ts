/**
 * 外部世界接触 —— 抓取公开内容。
 *
 * 见 docs/feature-social-browsing.md：
 *   §2.1 只要**公开的、一对多的、内容型的**
 *   §2.3 坦白身份（不在抓取端做任何伪装，只是正常读公开内容）
 *
 * ★ 为什么要可插拔：
 *   X 需要代理（当前这台机器上代理没开），B 站和 HN 直连就通。
 *   所以先接能通的源，X 等代理起来再挂 —— 不把整个功能卡在一条路上。
 */

export interface ExternalComment {
  /** 别人说的话（公开评论），只用来形成印象，不存档 */
  text: string;
  likes: number;
}

export interface ExternalItem {
  /** 标题 / 一句话内容（公开内容，不是私聊） */
  title: string;
  /** 来源类型，用于印象的 who 字段 */
  source: string;
  /** 有没有真实的他人回应（评论/弹幕），决定"被回应"这件事成不成立 */
  hasReplies: boolean;
  /** 热度，用来决定她会不会注意到 */
  heat: number;
  /** 内部 id，取评论用；不对外暴露 */
  oid?: string;
}

import { execFile } from "node:child_process";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

async function getJson(url: string, extraHeaders: Record<string, string> = {}): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json", ...extraHeaders },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** B 站接口基地址（测试可指向 mock）；cookie 用你自己的账号（只读请求头，不提交 git） */
const BILI_API_BASE = (process.env["BILI_API_BASE"] ?? "https://api.bilibili.com").replace(/\/+$/, "");
const BILI_COOKIE = process.env["BILI_COOKIE"] ?? "";

/** B 站热门 —— 国内直连可通，且有真实评论区 */
export async function fetchBilibili(limit = 8): Promise<ExternalItem[]> {
  const data = (await getJson(`${BILI_API_BASE}/x/web-interface/popular?ps=${limit}`, {
    Referer: "https://www.bilibili.com/",
    // ★ 带账号 cookie：裸请求会 -352 风控（实测带 buvid3 就通）。
    ...(BILI_COOKIE ? { Cookie: BILI_COOKIE } : {}),
  })) as { code?: number; data?: { list?: Array<Record<string, unknown>> } };

  if (data.code !== 0) throw new Error(`B 站接口返回 code=${String(data.code)}`);

  return (data.data?.list ?? []).map((v) => {
    const stat = (v["stat"] ?? {}) as Record<string, number>;
    return {
      title: String(v["title"] ?? "").slice(0, 80),
      source: "bilibili",
      hasReplies: Number(stat["reply"] ?? 0) > 0,
      heat: Number(stat["view"] ?? 0),
      oid: String(v["aid"] ?? ""),
    };
  }).filter((x) => x.title.length > 0);
}

/** Hacker News 头条 —— 备用源，直连可通 */
export async function fetchHackerNews(limit = 5): Promise<ExternalItem[]> {
  const ids = (await getJson("https://hacker-news.firebaseio.com/v0/topstories.json")) as number[];
  const out: ExternalItem[] = [];
  for (const id of (ids ?? []).slice(0, limit)) {
    const item = (await getJson(`https://hacker-news.firebaseio.com/v0/item/${id}.json`)) as Record<
      string,
      unknown
    >;
    if (!item || typeof item["title"] !== "string") continue;
    out.push({
      title: item["title"].slice(0, 80),
      source: "hackernews",
      hasReplies: Number(item["descendants"] ?? 0) > 0,
      heat: Number(item["score"] ?? 0),
    });
  }
  return out;
}

export type SourceName = "bilibili" | "hackernews" | "x";

/**
 * X（Twitter）时间线。
 *
 * ★ 为什么不用 twikit：
 *   实测 twikit 2.3.0 / 2.3.3 对现在的 X 都已失效 ——
 *   它去首页 HTML 里找 `ondemand.s.<hash>a.js` 来算 x-client-transaction-id，
 *   而 X 现在不再用 `<script src=abs.twimg.com>` 引这些资源了（首页 136KB，
 *   零处匹配），于是抛 "Couldn't get KEY_BYTE indices"。
 *   这是库跟不上站点，不是配置问题。
 *
 * 走的是 `i/api/2/timeline/home.json` —— 只要 cookie + bearer + csrf，
 * 不需要 transaction id，实测 200 且返回真实推文。
 *
 * cookie 从环境变量读：
 *   TWIKIT_AUTH_TOKEN / TWIKIT_CT0   （沿用 .x-cookies 的名字）
 *   X_PROXY                          形如 http://127.0.0.1:19384
 */
const X_BEARER =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

export function xReady(): { ok: boolean; reason?: string } {
  if (!process.env["TWIKIT_AUTH_TOKEN"] || !process.env["TWIKIT_CT0"]) {
    return { ok: false, reason: "缺 TWIKIT_AUTH_TOKEN / TWIKIT_CT0" };
  }
  return { ok: true };
}

/**
 * 把 X 的 home.json 解析成条目。纯函数，便于测试。
 *
 * 结构：globalObjects.tweets / globalObjects.users
 * 注意字段是 `text` 不是 `full_text`（实测 2026-11）。
 */
export function parseXTimeline(json: unknown, limit = 8): ExternalItem[] {
  // 防御：接口可能返回 null 或非对象（被风控时会）
  if (json === null || typeof json !== "object") return [];
  const parsed = json as {
    globalObjects?: {
      tweets?: Record<string, Record<string, unknown>>;
      users?: Record<string, Record<string, unknown>>;
    };
  };

  const tweets = parsed.globalObjects?.tweets ?? {};
  const users = parsed.globalObjects?.users ?? {};

  const rows: Array<ExternalItem & { fav: number }> = [];
  for (const t of Object.values(tweets)) {
    const text = String(t["text"] ?? "").replace(/\s+/g, " ").trim();
    // 转推不算"她看到的新东西"
    if (!text || text.startsWith("RT @")) continue;
    const u = users[String(t["user_id_str"] ?? "")] ?? {};
    rows.push({
      title: text.slice(0, 90),
      source: "x",
      hasReplies: Number(t["reply_count"] ?? 0) > 0,
      heat: Number(t["favorite_count"] ?? 0),
      fav: Number(t["favorite_count"] ?? 0),
    });
  }

  // 热度高的更像"会被注意到"
  rows.sort((a, b) => b.fav - a.fav);
  return rows.slice(0, limit).map(({ fav: _fav, ...rest }) => rest);
}

export async function fetchX(limit = 8): Promise<ExternalItem[]> {
  const ready = xReady();
  if (!ready.ok) throw new Error(ready.reason ?? "X 未配置");

  const auth = process.env["TWIKIT_AUTH_TOKEN"] as string;
  const ct0 = process.env["TWIKIT_CT0"] as string;
  const proxy = process.env["X_PROXY"];

  const args = [
    "-s", "-m", "15",
    ...(proxy ? ["-x", proxy] : []),
    "-H", `Cookie: auth_token=${auth}; ct0=${ct0}`,
    "-H", `Authorization: Bearer ${X_BEARER}`,
    "-H", `X-Csrf-Token: ${ct0}`,
    `https://x.com/i/api/2/timeline/home.json?limit=${Math.max(limit * 3, 20)}`,
  ];

  const raw = await new Promise<string>((resolve, reject) => {
    execFile("curl", args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });

  return parseXTimeline(JSON.parse(raw), limit);
}

export async function fetchExternal(
  source: SourceName,
  limit = 8,
): Promise<ExternalItem[]> {
  if (source === "x") return fetchX(limit);
  return source === "bilibili" ? fetchBilibili(limit) : fetchHackerNews(limit);
}

/**
 * B 站某条视频的热门评论。
 *
 * ★ 这才是"外部互动"里真正有分量的部分：
 *   不是内容本身，而是**别人怎么反应**。
 *   她看到的是一群真人对一件事说的话。
 */
export async function fetchBilibiliComments(
  oid: string,
  limit = 6,
): Promise<ExternalComment[]> {
  const data = (await getJson(
    `${BILI_API_BASE}/x/v2/reply?type=1&oid=${encodeURIComponent(oid)}&ps=${limit}&sort=2`,
    {
      Referer: "https://www.bilibili.com/",
      ...(BILI_COOKIE ? { Cookie: BILI_COOKIE } : {}),
    },
  )) as { code?: number; data?: { replies?: Array<Record<string, unknown>> } };

  if (data.code !== 0) return [];

  return (data.data?.replies ?? [])
    .map((r) => {
      const content = (r["content"] ?? {}) as Record<string, unknown>;
      return {
        text: String(content["message"] ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
        likes: Number(r["like"] ?? 0),
      };
    })
    .filter((c) => c.text.length > 0);
}
