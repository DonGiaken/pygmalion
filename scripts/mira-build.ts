/**
 * mira build —— 语料 → 完整 persona（与 virgo 同构，可直接运行）。
 *
 * 见 docs/mira-spec.md：Mira 的产物和 Virgo 共用同一个人格格式，
 * 所以一份聊天记录可以直接长出一个新的、结构完全相同的人。
 *
 * 流程：
 *   1. 解析语料（src/corpus.ts）→ 用户消息（带时间戳）
 *   2. L3 实测风格特征 → behavior.json 的可测量参数（src/mira-persona.ts）
 *   3. LLM 反推人格（prompts/mira-persona.md）→ config.json + persona.md
 *   4. LLM 抽取事实（prompts/mira-facts.md）→ SurrealDB memory_trace（原始时间戳）
 *   5. LLM 生成自我叙事（prompts/mira-self-narrative.md）→ self_narrative.md
 *   6. 初始化 mind.json / affect.json（在意话题由事实推导）
 *
 * ★ 默认 DRY-RUN：只出计划，不调 LLM、不写盘、不花钱。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/mira-build.ts <corpus.jsonl>
 *   node --env-file=.env --experimental-strip-types scripts/mira-build.ts <corpus.jsonl> --yes
 *
 * 参数：
 *   --yes            真跑（写 data/personas/<id>/）
 *   --id=mira        目标人格 id（默认 mira）
 *   --limit=N        只处理前 N 条用户消息（调试/省钱用）
 *   --batch=N        事实抽取每批多少条（默认 15）
 *   --force          仅允许覆盖人格文件；目标记忆非空仍拒绝，请使用新的 --id
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { caresFromFacts, loadAffect, saveAffect } from "../src/affect.ts";
import { parseCorpusFile, splitTurns } from "../src/corpus.ts";
import { coerceExtraction, parseJsonLoose } from "../src/extract.ts";
import { chat, readLlmConfig } from "../src/llm.ts";
import { MemoryStore, type NewFactInput } from "../src/memory.ts";
import { createMemoryRepository } from "../src/memory/surreal.ts";
import type { MemoryRepository } from "../src/memory/repository.ts";
import { loadMind, saveMind } from "../src/mind.ts";
import { buildMiraProfile } from "../src/mira.ts";
import {
  behaviorFromCorpus,
  chronotypeFromTimes,
  coerceTraits,
  extractLexicon,
  personaConfigFromTraits,
  type MiraTraits,
} from "../src/mira-persona.ts";
import { generatePersona } from "../src/persona/index.ts";
import { personaDir, personaMemoryDir, personasRoot, PROJECT_ROOT } from "../src/paths.ts";
import { syncPersonaFromDisk } from "../src/registry.ts";
import { extractStyle, formatStyleReport, type StyledMessage } from "../src/style.ts";

// ---------------------------------------------------------------- 参数

const YES = process.argv.includes("--yes");
const FORCE = process.argv.includes("--force");
const idArg = process.argv.find((a) => a.startsWith("--id="));
const ID = idArg ? idArg.slice("--id=".length) : "mira";
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const LIMIT = limitArg ? Number(limitArg.split("=")[1]) : Infinity;
const batchArg = process.argv.find((a) => a.startsWith("--batch="));
const BATCH = batchArg ? Number(batchArg.split("=")[1]) : 15;

const corpusArg = process.argv.slice(2).find((a) => !a.startsWith("--"));

const promptOf = (name: string): string =>
  readFileSync(join(PROJECT_ROOT, "prompts", name), "utf8");

// ---------------------------------------------------------------- 主流程

async function main(): Promise<void> {
  if (!corpusArg) {
    console.error("用法: mira-build.ts <corpus.jsonl> [--yes] [--id=mira] [--limit=N]");
    process.exitCode = 1;
    return;
  }

  if (!/^[A-Za-z0-9_-]+$/.test(ID)) throw new Error("--id 必须是合法的人格 id");
  if (!Number.isSafeInteger(BATCH) || BATCH < 1) throw new Error("--batch 必须是正整数");
  if (LIMIT !== Infinity && (!Number.isSafeInteger(LIMIT) || LIMIT < 1)) throw new Error("--limit 必须是正整数");
  const all = parseCorpusFile(corpusArg);
  const user = all.filter((m) => m.role === "user");
  if (user.length === 0) {
    console.error("没有解析到任何用户消息，检查语料格式。");
    process.exitCode = 1;
    return;
  }
  const limited = Number.isFinite(LIMIT) ? user.slice(0, LIMIT) : user;
  const texts = limited.map((m) => m.content);

  // ── 测量（不花钱的部分先算出来）
  // ★ extractStyle 用**完整交错序列**算每轮条数（连续同一人 = 一轮），
  //   只喂用户消息会把所有消息连成一整轮（实测"每轮 147 条"）。
  const styled: StyledMessage[] = all.map((m) => ({
    role: m.role === "user" ? ("user" as const) : ("agent" as const),
    content: m.content,
  }));
  const style = extractStyle(styled, "user");
  const turnSizes = splitTurns(all, "user").map((t) => t.length);
  const lengths = texts.map((t) => t.length);
  const lexicon = extractLexicon(texts);
  const chronotype = chronotypeFromTimes(limited.map((m) => m.atMs));
  const exemplars = buildMiraProfile(styled, "all", 48).exemplars;

  // facts 只抽有实质内容的消息 —— "嗯"单独一批是浪费
  const factMsgs = limited.filter((m) => m.content.trim().length >= 4);
  const batches: Array<typeof factMsgs> = [];
  for (let i = 0; i < factMsgs.length; i += BATCH) {
    batches.push(factMsgs.slice(i, i + BATCH));
  }
  const llmCalls = 1 + batches.length + 1; // persona + facts + narrative

  const targetDir = personaDir(ID);
  const memoryDir = personaMemoryDir(ID);

  console.log(`\nmira build：${basename(corpusArg)} → ${ID}`);
  console.log(`  解析到 ${all.length} 条消息（用户 ${user.length} 条${Number.isFinite(LIMIT) ? `，本次取前 ${limited.length} 条` : ""}）`);
  console.log(`  轮次 ${turnSizes.length}（每轮 1–${Math.max(...turnSizes, 1)} 条）`);
  console.log(`  事实抽取：${factMsgs.length} 条 → ${batches.length} 批（每批 ${BATCH}）`);
  console.log(`  预计 LLM 调用：${llmCalls} 次（persona 1 + facts ${batches.length} + 叙事 1）`);
  console.log(`  目标目录：${targetDir}\n`);

  console.log(formatStyleReport(style, "实测风格"));
  console.log(`\n  词表（${lexicon.length}）：${lexicon.join(" ")}`);
  console.log(`  作息推断：${chronotype === "night" ? "夜型" : "晨型"}\n`);

  if (limited.length < 30) {
    console.log("⚠ 样本不足 30 条 —— 反推结果不可靠，仅建议试跑。");
  }

  if (!YES) {
    console.log(`\n计划生成的文件（${targetDir}/）：`);
    for (const f of [
      "config.json      五维人格参数（LLM 反推）",
      "behavior.json    行为参数（实测特征映射）",
      "persona.md       人格说明书（LLM 反推，附真实原句）",
      "SurrealDB owner          事实记忆与图记录（语料抽取，原始时间戳）",
      "memory/history.jsonl      对话史（角色翻转后的语料）",
      "memory/self_narrative.md  第一人称自我叙事",
      "memory/mind.json          余念状态（空）",
      "memory/affect.json        关系状态（在意话题由事实推导）",
    ]) {
      console.log(`  ${f}`);
    }
    console.log("\n确认无误后加 --yes 真跑（需要 LLM 与 SurrealDB 配置；历史 SQLite 不自动迁移）。");
    return;
  }

  for (const path of [personasRoot(), targetDir, memoryDir,
    ...["config.json", "persona.md", "behavior.json"].map((name) => join(targetDir, name))]) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`拒绝向符号链接目标写入：${path}`);
  }
  // ── 人格不换：已存在则拒绝覆盖
  if (existsSync(join(targetDir, "config.json")) && !FORCE) {
    console.error(
      `"${ID}" 已经存在了。重新 build 等于换掉这个人 —— 除非你确定，否则用 --force。`,
    );
    process.exitCode = 1;
    return;
  }

  // --force 仅允许替换人格文件，不允许混合/覆盖任何已有权威记忆。
  // 本地文件缺失也不代表远端 owner 为空，必须先检查 SurrealDB。
  const repository = createMemoryRepository(memoryDir);
  const snapshot = await repository.load();
  if (snapshot.records.length > 0 || snapshot.revision !== 0
    || (existsSync(memoryDir) && readdirSync(memoryDir).length > 0)) {
    throw new Error(`目标 ${ID} 已有记忆/状态（含可能的历史 SQLite）。请用新的 --id 做 staging；--force 不会重置 SurrealDB，也不自动迁移旧库。`);
  }
  const llm = readLlmConfig();
  mkdirSync(memoryDir, { recursive: true });
  let revision = snapshot.revision;
  let firstLoad = true;
  const stagingRepository: MemoryRepository = {
    storeId: repository.storeId,
    async load() {
      if (firstLoad) { firstLoad = false; return structuredClone(snapshot); }
      const current = await repository.load();
      if (current.revision !== revision) throw new Error("目标被其他写入者修改；拒绝混合已有记忆，请改用新的 --id");
      return current;
    },
    async commit(operation) {
      revision = await repository.commit(operation);
      return revision;
    },
  };
  const memory = new MemoryStore(memoryDir, undefined, undefined, stagingRepository);
  await memory.load();

  // ── 1. 人格反推
  console.log("\n── 人格反推 ──");
  let config;
  let personaMd: string;
  try {
    const payload = [
      "## 风格实测",
      formatStyleReport(style, "语料"),
      "",
      "## 真实原句",
      ...exemplars.map((e) => `· ${e}`),
    ].join("\n");
    const raw = await chat(
      llm,
      [
        { role: "system", content: promptOf("mira-persona.md") },
        { role: "user", content: payload },
      ],
      { temperature: 0 },
    );
    const parsed = parseJsonLoose(raw) as Record<string, unknown> | null;
    const traits: MiraTraits | null = parsed ? coerceTraits(parsed) : null;
    const personaText = typeof parsed?.["persona"] === "string"
      ? String(parsed["persona"]).trim()
      : "";

    if (traits && personaText) {
      config = personaConfigFromTraits(ID, traits, {
        chronotype,
        corpusLabel: basename(corpusArg),
      });
      personaMd = personaText;
      console.log(`  类型 ${config.typeLabel} · 外向 ${traits.extraversion} · 开放 ${traits.openness} · 宜人 ${traits.agreeableness} · 尽责 ${traits.conscientiousness} · 神经质 ${traits.neuroticism}`);
    } else {
      throw new Error("输出形状不完整");
    }
  } catch (error) {
    const fallback = generatePersona({ id: ID });
    config = fallback.config;
    personaMd = fallback.markdown;
    console.log(`  ✗ 人格反推失败（${(error as Error).message.slice(0, 80)}）—— 回退人格模块的随机人格。`);
  }

  // ── 2. behavior（纯测量，不调 LLM）
  const behavior = behaviorFromCorpus(style, turnSizes, lengths, lexicon);
  behavior.id = ID;

  writeFileSync(join(targetDir, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf8");
  writeFileSync(join(targetDir, "behavior.json"), JSON.stringify(behavior, null, 2) + "\n", "utf8");
  writeFileSync(join(targetDir, "persona.md"), personaMd + "\n", "utf8");
  // ★ 人格是数据：写盘后同步进注册表（数据库）。
  syncPersonaFromDisk(ID);
  console.log(`  已写 config.json / behavior.json / persona.md（并同步注册表）`);

  // ── 3. 事实抽取 → SurrealDB
  console.log("\n── 记忆抽取 ──");
  const factsPrompt = promptOf("mira-facts.md");
  let added = 0;
  let merged = 0;
  let failed = 0;

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i] ?? [];
    const payload = batch
      .map((m, j) => `${j + 1}. ${m.content}`)
      .join("\n");
    let inputs: NewFactInput[] = [];
    try {
      const raw = await chat(
        llm,
        [
          { role: "system", content: factsPrompt },
          { role: "user", content: payload },
        ],
        { temperature: 0 },
      );
      const result = coerceExtraction(parseJsonLoose(raw));
      // ★ 这批事实的发生时间 = 这批最后一条消息的时间：
      //   衰减与 recall 的时间加权按**真实过去**算，不是按 build 当天。
      const last = batch[batch.length - 1];
      const sec = last && last.atMs > 0 ? Math.floor(last.atMs / 1000) : undefined;
      if (result.facts.length > 0) {
        inputs = result.facts.map((f) => ({
          ...f,
          createdAt: sec,
          updatedAt: sec,
        }));
      }
    } catch (error) {
      failed++;
      console.error(`  批 ${i + 1}/${batches.length} 失败：${(error as Error).message.slice(0, 100)}`);
    }
    // 抽取失败可以汇总，但持久化/CAS/不明提交结果必须立即停止，绝不自动重试。
    if (inputs.length > 0) {
      const result = await memory.addFacts(inputs);
      added += result.added;
      merged += result.merged;
    }
    if ((i + 1) % 5 === 0 || i === batches.length - 1) {
      console.log(`  进度 ${i + 1}/${batches.length} · 新增 ${added} · 合并 ${merged} · 失败 ${failed}`);
    }
  }
  await memory.flushEmbeddings();
  await stagingRepository.load();
  if (failed > 0) process.exitCode = 1;
  console.log(`  记忆抽取完成：新增 ${added} 条 · 合并 ${merged} 条 · 失败 ${failed} 批。`);

  // ── 4. 对话史（角色翻转：他说的话是"她"的话）
  const historyLines = all
    .map((m) =>
      JSON.stringify({
        role: m.role === "user" ? "agent" : "user",
        content: m.content,
        at: m.atMs > 0 ? new Date(m.atMs).toISOString() : new Date().toISOString(),
      }),
    )
    .join("\n") + "\n";
  writeFileSync(join(memoryDir, "history.jsonl"), historyLines, "utf8");

  // ── 5. 自我叙事
  let narrative: string | null = null;
  const topFacts = memory.topByImportance(100);
  try {
    const payload = [
      "## 人格说明书",
      personaMd.slice(0, 2000),
      "",
      "## 记忆事实",
      topFacts.length ? topFacts.map((f) => `- ${f.text}`).join("\n") : "（还不多）",
    ].join("\n");
    const raw = await chat(
      llm,
      [
        { role: "system", content: promptOf("mira-self-narrative.md") },
        { role: "user", content: payload },
      ],
      { temperature: 1.0 },
    );
    narrative = raw.trim() || null;
  } catch (error) {
    console.log(`  自我叙事生成失败：${(error as Error).message.slice(0, 80)}`);
  }
  if (narrative) {
    writeFileSync(join(memoryDir, "self_narrative.md"), narrative + "\n", "utf8");
    console.log(`  已写 self_narrative.md（${narrative.length} 字）`);
  }

  // ── 6. 状态文件（与 data-rebuild 同款初始化）
  saveMind(memoryDir, loadMind(memoryDir));
  const affectPath = join(memoryDir, "affect.json");
  const affect = loadAffect(affectPath, config.moodBaseline ?? 0.1);
  affect.cares = caresFromFacts(topFacts);
  saveAffect(affectPath, affect);
  console.log(
    `  在意话题（前 10）：${
      affect.cares.slice(0, 10).map((c) => `${c.topic}(${c.weight.toFixed(2)})`).join(" ") || "（空）"
    }`,
  );

  console.log(`\n完成。${ID} 已生成在 ${targetDir}`);
  console.log(`  下一步：pnpm web 后选择「${ID}」，或 pnpm mira chat ${corpusArg} 先试残像。`);
}

main().catch((error: unknown) => {
  console.error(`\n[错误] ${(error as Error).message}`);
  process.exitCode = 1;
});
