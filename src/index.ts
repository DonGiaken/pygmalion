/**
 * CLI 对话循环。
 *
 * 用法：
 *   cp .env.example .env   # 填写 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
 *   pnpm chat
 *
 * 命令：
 *   /state    查看状态（精力、情绪、关系）
 *   /memory   查看她记得的事
 *   /reset    清空对话历史（**不清记忆**）
 *   /exit     退出
 */

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  applyAgentTurn,
  applyDecay,
  applyIgnoredOutreach,
  applyMoodDelta,
  applyUserTurn,
  loadAffect,
  saveAffect,
  shouldReachOut,
} from "./affect.ts";
import { Extractor, generateSelfNarrative } from "./extract.ts";
import {
  describeTurn,
  looksLikeQuestion,
  sampleTurnExpression,
} from "./expression.ts";
import { rngFromEnv } from "./rng.ts";
import { chat, readLlmConfig, type ChatMessage } from "./llm.ts";
import { MemoryStore } from "./memory.ts";
import { personaMemoryDir } from "./paths.ts";
import {
  buildSystemPrompt,
  loadExpressionBaseline,
  loadPersona,
} from "./prompt.ts";
import { describeEnergy, energyAt } from "./state.ts";
import type { Affect, PersonaConfig } from "./types.ts";

const PERSONA_ID = process.env["PYGMALION_PERSONA"] ?? "virgo";
const SIMULATE_DELAY = (process.env["PYGMALION_DELAY"] ?? "1") !== "0";
/** 启动时回灌多少轮历史对话（让她记得最近聊过什么） */
const HISTORY_REPLAY = 12;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 把模型输出切成多条消息。
 * 见 prompts/expression.md —— 每条消息占一行。
 */
function splitMessages(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^[-*•]\s+/, ""))
    .filter((line) => line.length > 0);
}

/**
 * 模拟真人发消息的节奏。
 * ★ 不声称生理状态 —— 只是显示节奏，模型自己不会说"我困了"。
 */
async function printAsHuman(messages: string[], energy: number): Promise<void> {
  if (!SIMULATE_DELAY) {
    for (const message of messages) stdout.write(`\n${message}\n`);
    return;
  }

  const thinkDelay = 400 + (1 - energy) * 2600;
  await sleep(thinkDelay);

  for (const [index, message] of messages.entries()) {
    if (index > 0) await sleep(350 + message.length * 45);
    stdout.write(`\n${message}\n`);
  }
}

async function main(): Promise<void> {
  const llmConfig = readLlmConfig();
  const persona = loadPersona(PERSONA_ID);
  const baseline = loadExpressionBaseline();
  const config: PersonaConfig = persona.config;

  const memoryDir = personaMemoryDir(PERSONA_ID);
  mkdirSync(memoryDir, { recursive: true });

  const memory = new MemoryStore(memoryDir);
  memory.load();

  let affect: Affect = loadAffect(
    join(memoryDir, "affect.json"),
    config.moodBaseline ?? 0.1,
  );

  const now0 = new Date();
  affect = applyDecay(affect, now0);

  // 遗忘：归档很旧且不重要的记忆
  const archived = memory.applyForgetting(now0);

  const extractor = new Extractor(llmConfig);
  const rng = rngFromEnv();

  /** 她最近连续问了几轮 —— 用来防止连珠炮（见 src/expression.ts） */
  const countConsecutiveQuestions = (): number => {
    let count = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const turn = history[i];
      if (!turn || turn.role !== "assistant") break;
      if (looksLikeQuestion(turn.content)) count++;
      else break;
    }
    return count;
  };

  const energyNow = () =>
    energyAt(new Date(), config.chronotype, config.chronotypeDrift);

  stdout.write(
    `\n[pygmalion] ${PERSONA_ID} · ${config.typeLabel ?? "?"} · ` +
      `${config.chronotype === "night" ? "夜型" : "晨型"} · ${llmConfig.model}\n` +
      `[pygmalion] 记得 ${memory.factCount} 件事` +
      (archived > 0 ? `（已归档 ${archived} 件）` : "") +
      `\n[pygmalion] /state /memory /reset /exit\n`,
  );

  const rl = createInterface({ input: stdin, output: stdout });

  let closed = false;
  rl.on("close", () => {
    closed = true;
  });
  const prompt = () => {
    if (!closed) rl.prompt();
  };

  rl.on("SIGINT", () => {
    rl.close();
    stdout.write("\n");
  });

  /** 后台记忆抽取。用 pending 保证下一轮对话前已落盘 */
  let pendingExtraction: Promise<void> | null = null;

  const scheduleExtraction = (userText: string, agentText: string): void => {
    pendingExtraction = (async () => {
      const result = await extractor.extract(userText, agentText);
      if (result.facts.length > 0) {
        memory.addFacts(result.facts);
      }
      if (result.moodDelta !== 0) {
        affect = applyMoodDelta(affect, result.moodDelta);
        saveAffect(join(memoryDir, "affect.json"), affect);
      }
    })().catch(() => {
      /* 抽取失败不该打断聊天 */
    });
  };

  const flushExtraction = async (): Promise<void> => {
    if (pendingExtraction) {
      await pendingExtraction;
      pendingExtraction = null;
    }
  };

  /** 把最近的历史回灌进上下文 */
  const history: ChatMessage[] = memory
    .recentTurns(HISTORY_REPLAY)
    .map((turn) => ({
      role: turn.role === "user" ? ("user" as const) : ("assistant" as const),
      content: turn.content,
    }));

  // 这两个标志要在 try 之外声明 —— finally 里要用它们判断"她主动搭话却被无视"
  let proactiveSent = false;
  /** 用户是否真的接话了（空行和命令都不算） */
  let userEngaged = false;
  /** ★ 必须在任何 await 之前创建迭代器。
   *  readline 在创建接口时就开始发 'line' 事件；如果等到主动搭话结束
   *  才开始迭代，这期间到达的输入会被直接丢掉（用户在她思考时打的字就没了）。 */
  const lines = rl[Symbol.asyncIterator]();

  try {
    // ---------------------------------------------------------- 主动性
    const decision = shouldReachOut(affect, new Date(), {
      energy: energyNow(),
      extraversion: config.traits.extraversion,
    });

    if (decision.should) {
      const now = new Date();
      const systemPrompt = buildSystemPrompt({
        persona,
        personaId: PERSONA_ID,
        baseline,
        memory,
        affect,
        query: "",
        now,
        proactive: true,
      });

      try {
        const reply = await chat(llmConfig, [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: "（现在由你先开口。按上面的要求，发一条消息。）",
          },
        ]);
        const messages = splitMessages(reply);
        if (messages.length > 0) {
          proactiveSent = true;
          stdout.write("\n[她先开口了]\n");
          await printAsHuman(messages, energyNow());
          memory.appendTurn({
            role: "agent",
            content: messages.join("\n"),
            at: now.toISOString(),
          });
          memory.saveHistory();
          affect = applyAgentTurn(affect, now);
          saveAffect(join(memoryDir, "affect.json"), affect);
        }
      } catch (error) {
        stdout.write(`\n[主动搭话失败] ${(error as Error).message}\n`);
      }
    } else {
      stdout.write(`[不主动找你的原因] ${decision.reason}\n`);
    }

    rl.setPrompt("\n你 > ");
    prompt();

    // ---------------------------------------------------------- 主循环
    for await (const line of lines) {
      const input = line.trim();

      if (input.length === 0) {
        prompt();
        continue;
      }

      if (input === "/exit" || input === "/quit") break;

      if (input === "/reset") {
        history.length = 0;
        stdout.write("[已清空这轮对话的上下文。记忆不受影响。]\n");
        prompt();
        continue;
      }

      if (input === "/state") {
        const now = new Date();
        const energy = energyAt(now, config.chronotype, config.chronotypeDrift);
        stdout.write(
          [
            `[状态] ${config.typeLabel ?? "?"} · ${config.chronotype}`,
            `  精力 ${energy.toFixed(2)}  ${describeEnergy(energy).split("\n")[0]}`,
            `  情绪 ${affect.mood.toFixed(2)}（基线 ${affect.moodBaseline.toFixed(2)}）`,
            `  亲密度 ${affect.intimacy.toFixed(2)}`,
            `  退缩 ${affect.withdrawal.toFixed(2)}  未回应的主动 ${affect.unansweredOutreach}`,
            `  记得 ${memory.factCount} 件事`,
            `  最近连续追问 ${countConsecutiveQuestions()} 轮`,
          ].join("\n") + "\n",
        );
        prompt();
        continue;
      }

      if (input === "/memory") {
        const facts = memory.topByImportance(30);
        if (facts.length === 0) {
          stdout.write("[她还不记得什么。]\n");
        } else {
          stdout.write(`[她记得的 ${memory.factCount} 件事]\n`);
          for (const fact of facts) {
            stdout.write(
              `  · ${fact.text}  ` +
                `(置信 ${fact.confidence.toFixed(1)} 重要 ${fact.importance.toFixed(1)})\n`,
            );
          }
        }
        prompt();
        continue;
      }

      // 用户真的接话了（不是空行，也不是命令）
      userEngaged = true;

      // 上一轮抽取完成后再发请求，避免旧记忆没落盘
      await flushExtraction();

      const now = new Date();

      // 时间流逝造成的回落，每轮都算一次 —— 否则长会话里情绪不会漂移
      affect = applyDecay(affect, now);

      const energy = energyAt(now, config.chronotype, config.chronotypeDrift);
      const expression = sampleTurnExpression({
        persona: config,
        affect,
        energy,
        userText: input,
        consecutiveQuestions: countConsecutiveQuestions(),
        rng,
      });

      const systemPrompt = buildSystemPrompt({
        persona,
        personaId: PERSONA_ID,
        baseline,
        memory,
        affect,
        query: input,
        now,
        turnDirective: describeTurn(expression),
      });

      history.push({ role: "user", content: input });
      memory.appendTurn({ role: "user", content: input, at: now.toISOString() });

      // 结构性状态立即生效（不依赖抽取结果）
      affect = applyUserTurn(affect, 0, now);
      saveAffect(join(memoryDir, "affect.json"), affect);

      let reply: string;
      try {
        reply = await chat(llmConfig, [
          { role: "system", content: systemPrompt },
          ...history,
        ]);
      } catch (error) {
        history.pop();
        stdout.write(`\n[错误] ${(error as Error).message}\n`);
        prompt();
        continue;
      }

      history.push({ role: "assistant", content: reply });

      const messages = splitMessages(reply);
      if (messages.length === 0) {
        stdout.write("\n[她没有任何输出]\n");
        prompt();
        continue;
      }

      const agentText = messages.join("\n");
      memory.appendTurn({ role: "agent", content: agentText, at: new Date().toISOString() });
      memory.saveHistory();
      affect = applyAgentTurn(affect, new Date());
      saveAffect(join(memoryDir, "affect.json"), affect);

      await printAsHuman(messages, energy);

      // 抽取放到后台，与用户打字的时间重叠
      scheduleExtraction(input, agentText);

      prompt();
    }
  } finally {
    rl.close();

    // 她先开了口，但用户自始至终没接话 —— 这就是"被无视了"。
    // 放在 finally 里，EOF（Ctrl-D）退出也能算数。
    if (proactiveSent && !userEngaged) {
      affect = applyIgnoredOutreach(affect, new Date());
      saveAffect(join(memoryDir, "affect.json"), affect);
      stdout.write("\n[她主动搭话了，但你没接。]\n");
    }

    await flushExtraction();

    // 会话结束：重算她的自我描述
    try {
      const narrative = await generateSelfNarrative(llmConfig, {
        personaText: persona.personaText,
        facts: memory.topByImportance(10).map((f) => f.text),
        affectText: [
          `情绪 ${affect.mood.toFixed(2)}（基线 ${affect.moodBaseline.toFixed(2)}）`,
          `亲密度 ${affect.intimacy.toFixed(2)}`,
          `退缩 ${affect.withdrawal.toFixed(2)}`,
        ].join("，"),
      });
      if (narrative) {
        writeFileSync(join(memoryDir, "self_narrative.md"), narrative + "\n", "utf8");
        stdout.write("\n[已更新她的自我描述]\n");
      }
    } catch {
      /* 失败不阻塞退出 */
    }

    saveAffect(join(memoryDir, "affect.json"), affect);
    memory.saveHistory();
    memory.saveFacts();
    stdout.write(`\n[已保存。她记得 ${memory.factCount} 件事。]\n`);
  }
}

main().catch((error: unknown) => {
  console.error(`\n[致命错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
