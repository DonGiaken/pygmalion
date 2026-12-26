/**
 * 她出去看了一圈，回来留下印象。
 *
 * 见 docs/feature-social-browsing.md §3 / §5：
 *   - 只留**印象**，不留原文（detail 永远为空）
 *   - 情绪是主字段：她记住的是"当时不舒服"，不是"对方说了什么"
 *   - 权重很低：这些只影响 state，永远不写 identity / facts
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/social-read.ts [--source=x|bilibili|hackernews] [--dry]
 *
 * X 需要 .x-cookies 里的 TWIKIT_AUTH_TOKEN / TWIKIT_CT0，以及 X_PROXY 指向代理。
 */

import { chat, readLlmConfig } from "../modules/shared/llm.ts";
import { logWarn } from "../modules/shared/log.ts";
import { addImpression, loadImpressions, prune, saveImpressions } from "../modules/agent/impression.ts";
import { fetchBilibiliComments, fetchExternal, type SourceName } from "../modules/agent/social.ts";
import { personaMemoryDir } from "../modules/shared/paths.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";

const IMPRESSION_PROMPT = `你在外面看了一圈（公开的视频、帖子和别人的评论），现在要留下**印象**。

留下 1-3 条。每条是一个极简的摘要，加上当时的感受。

## 规则

- **不要复述内容**。你记不住细节，只记得大概和感受。
- 每条「what」不超过 25 字，是一个"印象"，不是标题。
- 「feel」从 -1（很不舒服）到 1（挺有意思），0 是没感觉。
- 「intensity」从 0（很淡）到 1（挺强烈）。
- 感受要具体到**这件事给你的感觉**，不是"挺好的"这种废话。

## 例子

看到「有人做了一期关于童年游戏的怀旧视频，评论区都在讲自己小时候」
→ {"what":"有人在认真怀念小时候的游戏","feel":0.3,"intensity":0.4}

看到「某条视频下两拨人吵起来了，互相说对方是水军」
→ {"what":"网上有人为了很小的事吵得很凶","feel":-0.5,"intensity":0.6}

## 输出

只输出 JSON 数组，不要解释：

[{"what":"...","feel":0.3,"intensity":0.4}]

如果这一圈什么都没让你有感觉，输出 []。`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sourceArg = args.find((a) => a.startsWith("--source="))?.split("=")[1] as SourceName | undefined;
  const source: SourceName = sourceArg ?? "x";
  const dry = args.includes("--dry");

  console.log(`出去看一圈（${source}）…\n`);

  const items = await fetchExternal(source, 6);
  if (items.length === 0) {
    console.error("什么都没抓到。");
    process.exitCode = 1;
    return;
  }

  // 取热度最高那条的评论 —— 内容本身不重要，"别人怎么反应"才重要（B 站才有）
  let comments: Array<{ text: string; likes: number }> = [];
  const top = [...items].sort((a, b) => b.heat - a.heat)[0];
  if (source === "bilibili" && top?.oid) {
    try {
      comments = await fetchBilibiliComments(top.oid, 6);
    } catch (error) {
          logWarn("social-read", error);
      /* 取不到评论也能继续 */
    }
  }

  const digest = [
    "## 你看到的",
    ...items.map((i) => `· ${i.title}`),
    "",
    ...(comments.length > 0
      ? ["## 别人在这条下面的评论", ...comments.map((c) => `· ${c.text}`)]
      : []),
  ].join("\n");

  const raw = await chat(
    readLlmConfig(),
    [
      { role: "system", content: IMPRESSION_PROMPT },
      { role: "user", content: digest },
    ],
    { temperature: 0.9 },
  );

  let parsed: Array<{ what?: unknown; feel?: unknown; intensity?: unknown }> = [];
  try {
    const m = raw.match(/\[[\s\S]*\]/);
    parsed = m ? (JSON.parse(m[0]) as typeof parsed) : [];
  } catch (error) {
          logWarn("social-read", error);
    parsed = [];
  }

  if (parsed.length === 0) {
    console.log("这一圈没有留下印象。");
    return;
  }

  // ★ 必须写到 memory 目录 —— session 是从那里读的。
  //   写错位置的话，她会"记得"但永远想不起来。
  const dir = personaMemoryDir(resolveDefaultPersonaId() ?? "virgo");
  const now = new Date();

  console.log(`留下 ${parsed.length} 条印象：`);
  for (const p of parsed) {
    const what = String(p.what ?? "").trim();
    if (!what) continue;
    const feel = Number(p.feel ?? 0);
    const intensity = Number(p.intensity ?? 0.4);

    if (dry) {
      console.log(`  · ${what}  (feel ${feel.toFixed(2)}, 强度 ${intensity.toFixed(2)})`);
      continue;
    }

    addImpression(
      dir,
      {
        what,
        who: source === "bilibili" ? "评论区" : source === "x" ? "时间线上的人" : "陌生人",
        feel,
        intensity,
        source,
      },
      now,
    );
    console.log(`  · ${what}  (feel ${feel.toFixed(2)}, 强度 ${intensity.toFixed(2)})`);
  }

  if (!dry) {
    const all = prune(loadImpressions(dir), now);
    saveImpressions(dir, all);
    console.log(`\n现在记得 ${all.length} 件外面的事。`);
  }
}

main().catch((e) => {
  console.error(`[错误] ${(e as Error).message}`);
  process.exitCode = 1;
});
