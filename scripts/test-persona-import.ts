/**
 * persona import 的隔离测试（PYGMALION_TEST=1，不连真实数据库/模型）。
 *
 * 覆盖：
 *  - dry-run 只出计划不落盘；--yes 落盘（文件 + 注册表 kind=character + 记忆入库）
 *  - canonical scope 出厂记忆对任意会话可见（scope 隔离豁免）
 *  - 拒绝覆盖（不换人）；snapshot 明确拒绝；哈希/pronoun/引用闭合校验拒绝
 *  - embeddings sidecar 注入与非法 id 拒绝
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importBundle, packPersonaBundle } from "../modules/agent/persona-import.ts";
import { personaDir, personaMemoryDir, personasRoot } from "../modules/shared/paths.ts";
import { getPersonaRecord, syncAllFromDisk } from "../modules/shared/registry.ts";
import { memoryIdentity, CANONICAL_SCOPE_ID } from "../modules/agent/memory/repository.ts";
import { bindingVisibleTo } from "../modules/agent/memory/graph.ts";
import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";
import { MemoryStore } from "../modules/agent/memory.ts";

// ★ 测试数据根（tmpdir()/pygmalion-test-data）跨运行共享；
//   用进程唯一 id 避免与历史运行残留冲突。
const UID = `p${process.pid}`;

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };

const tmpRoots: string[] = [];
function temporaryDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

interface FixtureOptions {
  id: string;
  pronoun?: string;
  kind?: string;
  artifactKind?: "seed" | "snapshot";
  withEmbeddings?: boolean;
  mutate?: (files: Map<string, string>) => void;
}

/** 在 dir 里生成一个最小合规 seed bundle（含 manifest 哈希）。 */
function makeBundle(dir: string, options: FixtureOptions): string {
  const { id, pronoun = "他", kind = "character" } = options;
  mkdirSync(join(dir, "memory"), { recursive: true });

  const persona = {
    id, displayName: id, kind, pronoun,
    generatedBy: "yanshi-build(work=test-work)",
    provenance: { source: "work", work: { workId: "test-work", title: "测试作品", author: "测试", medium: "novel", language: "zh" } },
    createdAt: "2026-12-01T00:00:00.000Z",
    bigFive: { openness: 60, conscientiousness: 50, extraversion: 40, agreeableness: 70, neuroticism: 45 },
    traits: { extraversion: 40, openness: 60, agreeableness: 70, conscientiousness: 50 },
    bands: { extraversion: "moderate", openness: "moderate", agreeableness: "moderate", conscientiousness: "moderate" },
    typeLabel: "INFP", chronotype: "night", chronotypeDrift: 0, moodBaseline: 0.025,
    languages: ["zh", "en"],
    // 人格协议 v0.3 必需接口
    motivation: { mission: "把镇上的人从矿难里救出来。", letter: null, never: ["说谎", "见死不救"] },
    disposition: { bigFive: { openness: 60, conscientiousness: 50, extraversion: 40, agreeableness: 70, neuroticism: 45 }, typeLabel: "INFP", values: ["诚实", "守约"], knowledgeBoundary: "青石镇与周边；石匠手艺。" },
    expression: { style: "短句，平实，偶尔一句玩笑。", habits: ["嗯", "行吧"], bands: { extraversion: "moderate", openness: "moderate", agreeableness: "moderate", conscientiousness: "moderate" } },
    appearance: { age: "二十岁上下", build: "精瘦", face: "常年日晒", clothing: "粗布短衣", marks: ["左手虎口茧"] },
    voice: { quality: "沙哑", pace: "慢", habit: "说话前先嗯一声" },
    senses: { smell: null, taste: null, body: "坐不住，总在摆弄石料" },
    strategies: [],
  };
  const behavior = {
    schema: 3, id,
    turn: {
      messageCount: { _model: "powerlaw_cutoff", alpha: 1.8, cutoff: 12, max: 10 },
      sentenceChars: { median: 24, sigma: 0.5, min: 2, tailP: 0.08, tailScale: 2.5, userElasticity: 0.3, userRefChars: 20, userFactorMin: 0.6, userFactorMax: 1.8 },
    },
    acts: {}, modifiers: {}, bounds: {}, lengthModifiers: {},
  };

  const traceId = "canon-fact-1";
  const evId = "ev-1";
  const epId = "ep-1";
  const relSupports = memoryIdentity(["canonical", "memory_evidence", evId, "memory_trace", traceId, "supports"]);
  const relContains = memoryIdentity(["canonical", "memory_episode", epId, "memory_trace", traceId, "contains"]);
  const records: string[] = [
    JSON.stringify({ table: "memory_trace", id: traceId, data: { id: traceId, kind: "fact", text: "他出生在青石镇，是个石匠学徒。", source: "canonical", strength: 1, importance: 0.9, confidence: 1, revision: 1, valence: null, intensity: null, archivedAt: null, lastAccessedAt: null, strengthAt: null, accessCount: 0, stability: 1, keywords: ["青石镇"], embedding: null, embeddingModel: null, validFrom: null, validTo: null, supersededBy: null, createdAt: 1700000000, updatedAt: 1700000000, meta: null, groupId: null } }),
    JSON.stringify({ table: "memory_evidence", id: evId, data: { id: evId, scopeId: "canonical", observerId: id, participantIds: [id], modality: "text", source: "external", sourceRef: "test-work/ch001", occurredAt: 1700000000 } }),
    JSON.stringify({ table: "memory_episode", id: epId, data: { scopeId: "canonical", observerId: id, occurredAt: 1700000000 } }),
    JSON.stringify({ table: "memory_binding", id: traceId, data: { scopeId: "canonical", observerId: id, episodeId: epId, subjectIds: [id], evidenceIds: [evId], representation: "semantic", epistemic: "observed" } }),
    JSON.stringify({ table: "memory_relation", id: relSupports, data: { scopeId: "canonical", from: evId, to: traceId, fromTable: "memory_evidence", toTable: "memory_trace", kind: "supports", weight: 1 } }),
    JSON.stringify({ table: "memory_relation", id: relContains, data: { scopeId: "canonical", from: epId, to: traceId, fromTable: "memory_episode", toTable: "memory_trace", kind: "contains", weight: 1 } }),
  ];

  const files = new Map<string, string>([
    ["persona.json", JSON.stringify(persona, null, 2) + "\n"],
    ["behavior.json", JSON.stringify(behavior, null, 2) + "\n"],
    ["persona.md", `# ${id}\n\n测试角色。\n`],
    ["self_narrative.md", "我是青石镇的石匠学徒。\n"],
    ["memory/records.jsonl", records.join("\n") + "\n"],
  ]);
  if (options.withEmbeddings) {
    files.set("memory/embeddings.jsonl", `{"id":"${traceId}","model":"fixture-embed/8d","dimension":8,"vector":[0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8]}\n`);
  }

  // ★ manifest 哈希按**变异前**的原文件算；变异只作用于落盘内容（用于测试篡改检测）。
  const original = new Map(files);
  const entries: Record<string, { sha256: string; bytes: number }> = {};
  for (const [rel, content] of original) {
    const buf = Buffer.from(content, "utf8");
    entries[rel] = { sha256: sha(buf), bytes: buf.length };
  }
  const manifest: Record<string, unknown> = {
    protocolVersion: "0.3.0",
    artifactKind: options.artifactKind ?? "seed",
    personaId: id,
    authority: "yanshi",
    layers: ["L0", "L1", "L2", "L3", "L4"],
    createdAt: "2026-12-01T00:00:00.000Z",
    files: entries,
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  if (options.mutate) options.mutate(files);
  for (const [rel, content] of files) {
    writeFileSync(join(dir, rel), content, "utf8");
  }
  return id;
}

// ---------------------------------------------------------------- 用例

console.log("\n── dry-run 与导入 ──");
{
  const dir = temporaryDir("imp-dry-${UID}-");
  makeBundle(dir, { id: `imp-dry-${UID}` });
  const result = await importBundle(dir, { yes: false });
  if (result.ok && result.plan.length > 0 && !existsSync(personaDir(`imp-dry-${UID}`))) {
    ok("dry-run 只出计划不落盘");
  } else {
    bad("dry-run 只出计划不落盘", JSON.stringify({ ok: result.ok, plan: result.plan.length, exists: existsSync(personaDir(`imp-dry-${UID}`)), errors: result.errors }));
  }
}

{
  const dir = temporaryDir("imp-yes-${UID}-");
  makeBundle(dir, { id: `imp-yes-${UID}` });
  const result = await importBundle(dir, { yes: true });
  const reg = getPersonaRecord(`imp-yes-${UID}`);
  const configExists = existsSync(join(personaDir(`imp-yes-${UID}`), "config.json"));
  const narrativeExists = existsSync(join(personaMemoryDir(`imp-yes-${UID}`), "self_narrative.md"));
  if (result.ok && reg?.kind === "character" && configExists && narrativeExists) {
    ok("yes 导入：文件落盘 + 注册表 kind=character");
  } else {
    bad("yes 导入", JSON.stringify({ ok: result.ok, kind: reg?.kind, configExists, narrativeExists, errors: result.errors }));
  }

  const repo = createMemoryRepository(personaMemoryDir(`imp-yes-${UID}`));
  const snapshot = await repo.load();
  const trace = snapshot.records.find((r) => r.table === "memory_trace");
  if (trace && trace.data["source"] === "canonical" && snapshot.records.length === 6) {
    ok(`记忆入库（${snapshot.records.length} 条，含 canon trace）`);
  } else {
    bad("记忆入库", `records=${snapshot.records.length}`);
  }
}

{
  const dir = temporaryDir("imp-vis-${UID}-");
  makeBundle(dir, { id: `imp-vis-${UID}` });
  await importBundle(dir, { yes: true });
  const repo = createMemoryRepository(personaMemoryDir(`imp-vis-${UID}`));
  const snapshot = await repo.load();
  const store = new MemoryStore(personaMemoryDir(`imp-vis-${UID}`));
  await store.load();
  const binding = snapshot.records.find((r) => r.table === "memory_binding")?.data as { scopeId: string } | undefined;
  const otherScopeVisible = bindingVisibleTo(
    { scopeId: binding?.scopeId ?? "", observerId: `imp-vis-${UID}`, subjectIds: [], evidenceIds: [], episodeId: "ep-1", representation: "semantic", epistemic: "observed" },
    { scopeId: `imp-vis-${UID}:别的会话` },
  );
  const ownScopeVisible = bindingVisibleTo(
    { scopeId: binding?.scopeId ?? "", observerId: `imp-vis-${UID}`, subjectIds: [], evidenceIds: [], episodeId: "ep-1", representation: "semantic", epistemic: "observed" },
    { scopeId: CANONICAL_SCOPE_ID },
  );
  if (binding?.scopeId === "canonical" && otherScopeVisible && ownScopeVisible) {
    ok("canonical scope 对其他会话可见（scope 隔离豁免）");
  } else {
    bad("canonical scope 可见性", JSON.stringify({ binding: binding?.scopeId, otherScopeVisible, ownScopeVisible }));
  }
  void store;
}

{
  const dir = temporaryDir("imp-arch-${UID}-");
  makeBundle(dir, { id: `imp-arch-${UID}` });
  await importBundle(dir, { yes: true });
  const store = new MemoryStore(personaMemoryDir(`imp-arch-${UID}`));
  await store.load();
  // canon trace 的 createdAt 是 2023 年，按寿命公式早已过期；豁免后不应被归档。
  const archived = await store.applyForgetting(new Date());
  const repo = createMemoryRepository(personaMemoryDir(`imp-arch-${UID}`));
  const snapshot = await repo.load();
  const trace = snapshot.records.find((r) => r.table === "memory_trace");
  if (trace && trace.data["archivedAt"] === null) {
    ok(`canon 记忆豁免寿命归档（本轮归档 ${archived} 条，trace 仍在）`);
  } else {
    bad("canon 记忆豁免寿命归档", JSON.stringify({ archived, archivedAt: trace?.data["archivedAt"] }));
  }
}

console.log("\n── 拒绝路径 ──");
{
  const dir = temporaryDir("imp-dup-${UID}-");
  makeBundle(dir, { id: `imp-dup-${UID}` });
  await importBundle(dir, { yes: true });
  const second = await importBundle(dir, { yes: true });
  if (!second.ok && second.errors.some((e) => e.includes("注册表"))) {
    ok("重复导入被拒绝（人格不换）");
  } else {
    bad("重复导入被拒绝", JSON.stringify(second.errors));
  }
}

{
  const dir = temporaryDir("imp-snap-${UID}-");
  makeBundle(dir, { id: `imp-snap-${UID}`, artifactKind: "snapshot" });
  const result = await importBundle(dir, { yes: false });
  if (!result.ok && result.errors.some((e) => e.includes("snapshot"))) {
    ok("snapshot 明确拒绝（v1 只支持 seed）");
  } else {
    bad("snapshot 拒绝", JSON.stringify(result.errors));
  }
}

{
  const dir = temporaryDir("imp-hash-${UID}-");
  makeBundle(dir, {
    id: `imp-hash-${UID}`,
    mutate: (files) => files.set("persona.md", files.get("persona.md") + "\n（篡改）\n"),
  });
  const result = await importBundle(dir, { yes: false });
  if (!result.ok && result.errors.some((e) => e.includes("哈希不匹配"))) {
    ok("哈希不匹配拒绝");
  } else {
    bad("哈希不匹配拒绝", JSON.stringify(result.errors));
  }
}

{
  const dir = temporaryDir("imp-pro-${UID}-");
  makeBundle(dir, { id: `imp-pro-${UID}`, pronoun: "它" });
  const okResult = await importBundle(dir, { yes: false });
  if (okResult.ok) ok("pronoun「它」（非人生物）合法");
  else bad("pronoun「它」合法", JSON.stringify(okResult.errors));
  makeBundle(dir, { id: `imp-pro-${UID}`, pronoun: "一个特别长的代词串超过八个字" });
  const result = await importBundle(dir, { yes: false });
  if (!result.ok && result.errors.some((e) => e.includes("pronoun"))) {
    ok("pronoun 超长拒绝");
  } else {
    bad("pronoun 超长拒绝", JSON.stringify(result.errors));
  }
}

{
  const dir = temporaryDir("imp-ref-${UID}-");
  makeBundle(dir, {
    id: `imp-ref-${UID}`,
    mutate: (files) => {
      files.set("memory/records.jsonl",
        files.get("memory/records.jsonl")!
          .replace('"table":"memory_binding","id":"canon-fact-1"', '"table":"memory_binding","id":"ghost"'));
    },
  });
  const result = await importBundle(dir, { yes: false });
  if (!result.ok && result.errors.some((e) => e.includes("记忆记录校验失败"))) {
    ok("binding id 不闭合拒绝（引用闭合）");
  } else {
    bad("binding id 不闭合拒绝", JSON.stringify(result.errors));
  }
}

console.log("\n── embeddings sidecar ──");
{
  const dir = temporaryDir("imp-vec-${UID}-");
  makeBundle(dir, { id: `imp-vec-${UID}`, withEmbeddings: true });
  const result = await importBundle(dir, { yes: true });
  const repo = createMemoryRepository(personaMemoryDir(`imp-vec-${UID}`));
  const snapshot = await repo.load();
  const trace = snapshot.records.find((r) => r.table === "memory_trace");
  const vec = trace?.data["embedding"] as number[] | undefined;
  if (result.ok && Array.isArray(vec) && vec.length === 8 && trace?.data["embeddingModel"] === "fixture-embed/8d") {
    ok("sidecar 向量注入到 trace（embedding+model）");
  } else {
    bad("sidecar 向量注入", JSON.stringify({ ok: result.ok, vecLen: vec?.length, model: trace?.data["embeddingModel"], errors: result.errors }));
  }
}

{
  const dir = temporaryDir("imp-vec-${UID}bad-");
  makeBundle(dir, {
    id: "imp-vec-${UID}bad",
    withEmbeddings: true,
    mutate: (files) => {
      files.set("memory/embeddings.jsonl", `{"id":"ghost","model":"fixture-embed/8d","dimension":8,"vector":[0,0,0,0,0,0,0,0]}\n`);
    },
  });
  const result = await importBundle(dir, { yes: false });
  if (!result.ok && result.errors.some((e) => e.includes("trace id"))) {
    ok("sidecar 指向不存在 trace 拒绝");
  } else {
    bad("sidecar 非法 id 拒绝", JSON.stringify(result.errors));
  }
}

console.log("\n── 加密包（.persona.tgz）──");
{
  const dir = temporaryDir("imp-tgz-${UID}-");
  makeBundle(dir, { id: `imp-tgz-${UID}` });
  const tgz = join(dir, `imp-tgz-${UID}.persona.tgz`);
  packPersonaBundle(dir, tgz, "测试口令");

  const imported = await importBundle(tgz, { yes: true, password: "测试口令" });
  const reg = getPersonaRecord(`imp-tgz-${UID}`);
  if (imported.ok && reg?.kind === "character") {
    ok("加密包导入成功（解包 → 校验 → 落库）");
  } else {
    bad("加密包导入成功", JSON.stringify({ ok: imported.ok, kind: reg?.kind, errors: imported.errors }));
  }

  const wrong = await importBundle(tgz, { yes: true, password: "错误口令" });
  if (!wrong.ok && wrong.errors.some((e) => e.includes("解包失败"))) {
    ok("错误口令明确拒绝");
  } else {
    bad("错误口令明确拒绝", JSON.stringify(wrong.errors));
  }

  const missing = await importBundle(tgz, { yes: true });
  if (!missing.ok && missing.errors.some((e) => e.includes("口令"))) {
    ok("加密包缺口令明确报错");
  } else {
    bad("加密包缺口令明确报错", JSON.stringify(missing.errors));
  }

  // 明文包（默认）：不设口令，导入也不需口令
  const plainDir = temporaryDir("imp-plain-${UID}-");
  makeBundle(plainDir, { id: `imp-plain-${UID}` });
  const plainTgz = join(plainDir, `imp-plain-${UID}.persona.tgz`);
  packPersonaBundle(plainDir, plainTgz);
  const plainImported = await importBundle(plainTgz, { yes: true });
  if (plainImported.ok && getPersonaRecord(`imp-plain-${UID}`)?.kind === "character") {
    ok("明文包免口令导入成功");
  } else {
    bad("明文包免口令导入成功", JSON.stringify(plainImported.errors));
  }
}

// ----------------------------------------------------------------

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
for (const dir of tmpRoots) {
  rmSync(dir, { recursive: true, force: true });
}
// ★ 共享测试数据根（tmpdir()/pygmalion-test-data）跨套件共用：
//   清掉本次导入的人格目录并修剪注册表，不留脏数据给别的套件。
try {
  const root = personasRoot();
  for (const name of readdirSync(root)) {
    if (name.startsWith("imp-")) rmSync(join(root, name), { recursive: true, force: true });
  }
  syncAllFromDisk();
} catch (error) {
  console.log(`  ⚠ 清理共享测试根失败：${(error as Error).message}`);
}
if (fail > 0) process.exitCode = 1;
