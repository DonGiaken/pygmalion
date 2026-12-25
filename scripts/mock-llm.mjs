/**
 * 开发用 mock LLM 服务。
 *
 * 让整条链路在没有 API key 的情况下也能跑通、可复现。
 *
 * 用法：
 *   node scripts/mock-llm.mjs            # 监听 8899
 *   LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=x LLM_MODEL=mock pnpm chat
 *
 * 它会按 system prompt 的内容区分三类调用：
 *   - 记忆抽取   → 返回 JSON
 *   - 自我描述   → 返回一段叙述
 *   - 主对话     → 返回她的话
 * 并把每次收到的完整 system prompt 落到 MOCK_DUMP_DIR，便于检查组装结果。
 */

import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT ?? 8899);
const DUMP_DIR = process.env.MOCK_DUMP_DIR ?? "/tmp/pygmalion-mock";

mkdirSync(DUMP_DIR, { recursive: true });
let requestIndex = 0;

/** OpenAI content 可能是字符串，也可能是 text/image_url 块数组。 */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text")
    .map((part) => String(part.text ?? ""))
    .join("\n");
}

/** dump 不落 base64 原图，只保留 image_url 块存在的事实。 */
function dumpContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) =>
    part && part.type === "image_url"
      ? { type: "image_url", image_url: { ...(part.image_url ?? {}), url: "[image omitted]" } }
      : part,
  );
}

/** 测试用的确定性事实表 */
const FACT_RULES = [
  { match: /团子/, fact: { text: "养了一只叫团子的猫", confidence: 0.95, importance: 0.6, keywords: ["猫", "团子", "宠物"] } },
  { match: /产品经理|做产品/, fact: { text: "是产品经理", confidence: 0.85, importance: 0.7, keywords: ["工作", "产品经理"] } },
  { match: /上海/, fact: { text: "住在上海", confidence: 0.8, importance: 0.6, keywords: ["上海", "住"] } },
  { match: /失眠|睡不着/, fact: { text: "最近经常失眠", confidence: 0.8, importance: 0.8, keywords: ["失眠", "睡眠"] } },
];

function moodDeltaFor(text) {
  if (/谢谢|开心|好消息/.test(text)) return 0.15;
  if (/难过|烦|累死|崩溃/.test(text)) return -0.12;
  if (/滚|别烦我|不想聊/.test(text)) return -0.25;
  return 0;
}

function extractReply(userContent) {
  const facts = FACT_RULES.filter((rule) => rule.match.test(userContent)).map((rule) => rule.fact);
  return JSON.stringify({ facts, moodDelta: moodDeltaFor(userContent) });
}

const CHAT_REPLIES = [
  "嗯",
  "在的",
  "今天没干什么\n就是有点困",
  "你说得对",
  "不知道\n可能吧",
];

let chatCursor = 0;

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    // ── B 站 mock：冒烟测试把 BILI_API_BASE 指到这里，离线跑生活时刻 ──
    if (!req.url.startsWith("/v1")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.includes("popular")) {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                { title: "有人做了一期关于童年游戏的怀旧视频", stat: { view: 100, reply: 5 }, aid: 1 },
                { title: "某条视频下两拨人吵起来了", stat: { view: 200, reply: 50 }, aid: 2 },
                { title: "今天食堂的饭又翻车了", stat: { view: 300, reply: 10 }, aid: 3 },
              ],
            },
          }),
        );
      } else {
        res.end(JSON.stringify({ code: 0, data: {} }));
      }
      return;
    }

    let parsed = {};
    try {
      parsed = JSON.parse(body || "{}");
    } catch {
      /* ignore */
    }

    const messages = parsed.messages ?? [];
    // ★ 三段式：设定与资料是两个 system 消息，分类必须看**全部** system
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => contentText(m.content))
      .join("\n");
    const lastUser = contentText([...messages].reverse().find((m) => m.role === "user")?.content ?? "");

    // 把完整的 system prompt 落盘，便于检查组装结果
    requestIndex += 1;
    const dumpPath = join(DUMP_DIR, `${String(requestIndex).padStart(3, "0")}.txt`);
    writeFileSync(dumpPath, system, "utf8");
    // ★ 完整 messages 也落盘：守卫"她自己的话必须进下一轮上下文"。
    //   历史上她说过的话只进 history/chatlog、不进模型上下文，
    //   下一轮她看不见自己刚说的话，实测答非所问。
    writeFileSync(
      join(DUMP_DIR, `${String(requestIndex).padStart(3, "0")}.messages.json`),
      JSON.stringify({
        messages: messages.map((m) => ({ role: m.role, content: dumpContent(m.content) })),
      }),
      "utf8",
    );

    let content;
    let kind;

    if (system.includes("记忆抽取器")) {
      kind = "extract";
      content = extractReply(lastUser);
      // 诊断：打印这次返回了几条事实、匹配到哪句
      const parsed = JSON.parse(content);
      console.log(`[mock]   extract → ${parsed.facts.length} 条  ← ${lastUser.slice(0, 40).replace(/\n/g, " ")}`);
    } else if (system.includes("你在外面看了一圈")) {
      // ★ 生活时刻：B 站浏览的印象压缩。返回固定印象 + 记忆（2026-12 起浏览也写记忆）。
      kind = "browse";
      content = JSON.stringify({
        impressions: [{ what: "有人在认真怀念小时候的游戏", feel: 0.3, intensity: 0.4 }],
        memories: [{ text: "最近有款怀旧游戏视频火了", confidence: 0.5, importance: 0.4 }],
      });
    } else if (system.includes("图片转述")) {
      // ★ 图片转述：返回固定描述，保持确定性（不消耗 chat 队列）
      kind = "vision";
      content = "一张测试图片：上面有一只猫，背景是阳台。";
    } else if (system.includes("他刚刚在聊天里发给你一张图")) {
      // ★ 图像概念清单（docs/feature-image-memory.md §2）：返回固定 JSON，保持确定性
      kind = "vision-concepts";
      content = JSON.stringify({
        objects: ["猫", "阳台"],
        palette: ["暖色"],
        mood: "安静",
        composition: "猫在画面中央",
        caption: "他给我看过一张照片，一只猫蹲在阳台上",
      });
    } else if (system.includes("拆出画面里的主要要素")) {
      // ★ 要素检测（§11）：固定返回一个占满整图的框，冒烟图是 1×1 PNG，裁剪即整图
      kind = "vision-elements";
      content = JSON.stringify([{ label: "猫", box: [0, 0, 1000, 1000], weight: 0.8 }]);
    } else if (system.includes("自我描述")) {
      kind = "narrative";
      content = "最近话少了一些。\n他没再提那件事，我也没问。\n其实有点在意。\n就这样吧。";
    } else if (system.includes("你在回忆刚才的对话")) {
      // ★ 余念：测试里一律返回 [无]，保持确定性。
      //   不处理的话它会落进 chat 分支，吃掉预设回复队列，导致后面全部错位。
      kind = "afterthought";
      content = "[无]";
    } else if (system.includes("你在复现一个人说话的方式")) {
      // Mira（残像）生成。不消耗 chat 队列，保持确定性。
      kind = "mira";
      content = "这个我想过 大概是因为你不太想让别人看见你在意";
    } else if (system.includes("这次是你先开口的")) {
      kind = "proactive";
      content = "在干嘛";
    } else if (lastUser.includes("__EMPTY__")) {
      // 测试用：触发"模型返回空字符串"这条路径
      kind = "chat-empty";
      content = "";
    } else {
      kind = "chat";
      const reply = CHAT_REPLIES[chatCursor % CHAT_REPLIES.length] ?? "嗯";
      chatCursor += 1;
      content = reply;
    }

    console.log(`[mock] #${requestIndex} ${kind.padEnd(9)} dumped=${dumpPath}`);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content } }],
      }),
    );
  });
});

server.listen(PORT, () => {
  console.log(`[mock] listening on http://127.0.0.1:${PORT}/v1`);
  console.log(`[mock] dumping system prompts to ${DUMP_DIR}`);
});
