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

/** B 站热门 —— 国内直连可通，且有真实评论区 */
export async function fetchBilibili(limit = 8): Promise<ExternalItem[]> {
  const data = (await getJson(
    `https://api.bilibili.com/x/web-interface/popular?ps=${limit}`,
    { Referer: "https://www.bilibili.com/" },
  )) as { code?: number; data?: { list?: Array<Record<string, unknown>> } };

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

export type SourceName = "bilibili" | "hackernews";

export async function fetchExternal(
  source: SourceName,
  limit = 8,
): Promise<ExternalItem[]> {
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
    `https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(oid)}&ps=${limit}&sort=2`,
    { Referer: "https://www.bilibili.com/" },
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
