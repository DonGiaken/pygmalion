/**
 * CLI 对话循环。
 *
 * 用法：
 *   cp .env.example .env   # 填写 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
 *   pnpm chat
 *
 * 命令：
 *   /exit    退出
 *   /state   查看当前状态（精力等）
 *   /reset   清空对话历史
 */

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

import { chat, readLlmConfig, type ChatMessage } from "./llm.ts";
import {
  buildSystemPrompt,
  loadExpressionBaseline,
  loadPersona,
} from "./prompt.ts";
import { energyAt } from "./state.ts";

const PERSONA_ID = process.env["PYGMALION_PERSONA"] ?? "virgo";
const SIMULATE_DELAY = (process.env["PYGMALION_DELAY"] ?? "1") !== "0";

/**
 * 把模型输出切成多条消息。
 * 见 prompts/expression.md —— 每条消息占一行。
 */
function splitMessages(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^[-*•]\s+/, "")) // 兜底：剥掉模型误加的列表符号
    .filter((line) => line.length > 0);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 模拟真人发消息的节奏。
 *
 * ★ 不声称生理状态 —— 这里只是显示节奏，模型自己不会说"我困了"。
 */
async function printAsHuman(
  messages: string[],
  energy: number,
): Promise<void> {
  if (!SIMULATE_DELAY) {
    for (const message of messages) stdout.write(`\n${message}\n`);
    return;
  }

  // 精力越低，第一反应越慢
  const thinkDelay = 400 + (1 - energy) * 2600;
  await sleep(thinkDelay);

  for (const [index, message] of messages.entries()) {
    if (index > 0) {
      // 两条消息之间的间隔：打字时间 ≈ 字数
      await sleep(350 + message.length * 45);
    }
    stdout.write(`\n${message}\n`);
  }
}

async function main(): Promise<void> {
  const llmConfig = readLlmConfig();
  const persona = loadPersona(PERSONA_ID);
  const baseline = loadExpressionBaseline();

  stdout.write(
    `\n[pygmalion] persona=${PERSONA_ID} model=${llmConfig.model}\n` +
      `[pygmalion] /exit 退出 · /state 查看状态 · /reset 清空历史\n`,
  );

  const rl = createInterface({ input: stdin, output: stdout });
  const history: ChatMessage[] = [];

  // EOF（Ctrl-D / 管道输入结束）后 rl.prompt() 会抛 "readline was closed"。
  // 用标志位守住所有 prompt 调用。
  let closed = false;
  rl.on("close", () => {
    closed = true;
  });
  const prompt = () => {
    if (!closed) rl.prompt();
  };

  // Ctrl-C 干净退出，不当成崩溃
  rl.on("SIGINT", () => {
    rl.close();
    stdout.write("\n");
  });

  try {
    rl.setPrompt("\n你 > ");
    prompt();

    // 用异步迭代器而非 question()：EOF 时正常收尾。
    for await (const line of rl) {
      const input = line.trim();
      if (input.length === 0) {
        prompt();
        continue;
      }

      if (input === "/exit" || input === "/quit") break;

      if (input === "/reset") {
        history.length = 0;
        stdout.write("[已清空对话历史]\n");
        prompt();
        continue;
      }

      if (input === "/state") {
        const now = new Date();
        const energy = energyAt(
          now,
          persona.config.chronotype,
          persona.config.chronotypeDrift,
        );
        stdout.write(
          `[状态] 类型=${persona.config.chronotype} ` +
            `精力=${energy.toFixed(2)} 时间=${now.toLocaleTimeString()}\n`,
        );
        prompt();
        continue;
      }

      const now = new Date();
      const systemPrompt = buildSystemPrompt(persona, baseline, now);
      const energy = energyAt(
        now,
        persona.config.chronotype,
        persona.config.chronotypeDrift,
      );

      history.push({ role: "user", content: input });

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

      await printAsHuman(messages, energy);
      prompt();
    }
  } finally {
    rl.close();
  }
}

main().catch((error: unknown) => {
  console.error(`\n[致命错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
