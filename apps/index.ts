/**
 * 命令行对话。
 *
 * 用法：
 *   pnpm chat
 *
 * 命令：
 *   /state    查看状态
 *   /memory   查看她记得的事
 *   /reset    清空对话上下文（**不清记忆**）
 *   /exit     退出
 *
 * 会话逻辑全在 src/session.ts —— 与网页版共用，避免两份实现漂移。
 */

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

import { readLlmConfig } from "../modules/shared/llm.ts";
import { resolveDefaultPersonaId } from "../modules/shared/registry.ts";
import {
  Session,
  interMessageDelayMs,
  thinkDelayMs,
} from "../modules/agent/session.ts";

// ★ 人格是数据：默认人格来自注册表（数据库），env 只是显式覆盖。
const RESOLVED = resolveDefaultPersonaId();
if (!RESOLVED) {
  stdout.write(
    "\n[pygmalion] 还没有任何人格。先创建一个：\n" +
      "  pnpm new-persona <id>          随机生成\n" +
      "  pnpm mira build <语料> --yes   从聊天记录长出来\n",
  );
  process.exit(1);
}
const PERSONA_ID = RESOLVED;
const SIMULATE_DELAY = (process.env["PYGMALION_DELAY"] ?? "1") !== "0";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 按真人节奏把多条消息打出来 */
async function printAsHuman(messages: string[], userText = ""): Promise<void> {
  if (!SIMULATE_DELAY) {
    for (const message of messages) {
      stdout.write(`\n${message}\n`);
      session.logAgentMessage(message);
    }
    return;
  }

  await sleep(thinkDelayMs(session.energyNow(), messages.join("").length, userText));
  for (const [index, message] of messages.entries()) {
    if (index > 0) await sleep(interMessageDelayMs(message));
    stdout.write(`\n${message}\n`);
    session.logAgentMessage(message);
  }
}

const llm = readLlmConfig();
const session = new Session(PERSONA_ID, llm);
await session.ready();

/** CLI 界面里指代人格的代词（她/他/TA）。 */
const pronoun = session.persona.config.pronoun ?? "她";

const state = session.stateSummary();
stdout.write(
  `\n[pygmalion] ${state.personaId} · ${state.typeLabel} · ${state.chronotype} · ${state.model}\n` +
    `[pygmalion] 记得 ${state.factCount} 件事` +
    (state.archived > 0 ? `（已归档 ${state.archived} 件）` : "") +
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

/** ★ 必须在任何 await 之前创建迭代器，否则期间的输入会丢 */
const lines = rl[Symbol.asyncIterator]();

async function main(): Promise<void> {
  try {
    // ---------------------------------------------------------- 主动性
    const decision = session.shouldReachOut();

    if (decision.should) {
      try {
        const messages = await session.reachOut();
        if (messages.length > 0) {
          stdout.write(`\n[${pronoun}先开口了]\n`);
          // 主动搭话时没有"用户刚说的话"，传空串
          await printAsHuman(messages, "");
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
        session.resetContext();
        stdout.write("[已清空这轮对话的上下文。记忆不受影响。]\n");
        prompt();
        continue;
      }

      if (input === "/state") {
        const s = session.stateSummary();
        stdout.write(
          [
            `[状态] ${s.typeLabel} · ${s.chronotype}`,
            `  精力 ${s.energy.toFixed(2)}  ${s.energyText}`,
            `  情绪 ${s.mood.toFixed(2)}（基线 ${s.moodBaseline.toFixed(2)}）`,
            `  亲密度 ${s.intimacy.toFixed(2)}`,
            `  退缩 ${s.withdrawal.toFixed(2)}`,
            `  记得 ${s.factCount} 件事`,
          ].join("\n") + "\n",
        );
        prompt();
        continue;
      }

      if (input === "/memory") {
        const facts = await session.memorySummary();
        if (facts.length === 0) {
          stdout.write(`[${pronoun}还不记得什么。]\n`);
        } else {
          stdout.write(`[${pronoun}记得的 ${session.stateSummary().factCount} 件事]\n`);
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

      let messages: string[];
      try {
        messages = await session.respond(input);
      } catch (error) {
        stdout.write(`\n[错误] ${(error as Error).message}\n`);
        prompt();
        continue;
      }

      if (messages.length === 0) {
        stdout.write(session.lastTurnSilent ? `\n[${pronoun}没回]\n` : `\n[${pronoun}没有任何输出]\n`);
        prompt();
        continue;
      }

      await printAsHuman(messages, input);
      prompt();
    }
  } finally {
    rl.close();
    await session.shutdown();
    stdout.write(`\n[已保存。${pronoun}记得 ${session.memory.factCount} 件事。]\n`);
  }
}

main().catch((error: unknown) => {
  console.error(`\n[致命错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
