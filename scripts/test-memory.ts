/**
 * MemoryStore 的单元测试 —— 语义向量版。
 *
 * ★ 为什么单独写：
 *   精确去重、只读检索、显式激活、遗忘、归档、迁移、向量补算
 *   全是纯本地逻辑，任何一条规则改了都要立刻报警。
 *
 * ★ 全部用临时目录，不碰真实记忆，不需要 API key：
 *   默认走测试 embedder（确定性向量，只用于离线测试）；
 *   "假云端 embedder"注入用来验证异步补算链路（不联网）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { bigramVector, normalize, type Embedder } from "../modules/agent/embed.ts";
import { makeRng } from "../modules/shared/rng.ts";
import { MemoryStore, halfLifeDays, tokenize, type MemoryWriteContext } from "../modules/agent/memory.ts";

// ★ 单元测试走测试 embedder：测试模式（生产里不会写测试向量）
process.env["PYGMALION_TEST"] = "1";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

const temporaryDirs = new Set<string>();
function temporaryDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.add(resolve(dir));
  return dir;
}
function cleanup(dir: string): void {
  const target = resolve(dir);
  assert.equal(dirname(target), resolve(tmpdir()));
  assert.ok(temporaryDirs.has(target), "only remove a directory created by this test");
  rmSync(target, { recursive: true, force: true });
  temporaryDirs.delete(target);
}

async function fresh(embedder?: Embedder, rng?: () => number): Promise<{ store: MemoryStore; dir: string }> {
  const dir = temporaryDir("pyg-mem-");
  const store = new MemoryStore(dir, embedder, rng);
  await store.load();
  return { store, dir };
}

/** 模拟云端：模型名可换、embed 是异步的，但向量本体用本地函数算（确定性） */
function stubCloudEmbedder(model: string): Embedder {
  return {
    model,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((text) => bigramVector(text));
    },
    async embedImages(images: string[]): Promise<(Float32Array | null)[]> {
      // 测试用 stub 不真正看图：返回 null = 云端图向量缺失的降级路径
      return images.map(() => null);
    },
  };
}

// ---------------------------------------------------------------- 文本工具

console.log("\n── 关键词切词 ──");
eq("中文按二元组切", tokenize("睡不着"), ["睡不", "不着"]);
eq("英文按词切", tokenize("hello world"), ["hello", "world"]);

// ---------------------------------------------------------------- 去重

console.log("\n── 去重：同一件事说两遍 ──");
{
  const { store, dir } = await fresh();
  const r1 = await store.addFacts([{ text: "养了一只叫团子的猫" }]);
  eq("第一次是新增", r1, { added: 1, merged: 0 });

  const r2 = await store.addFacts([{ text: "养了一只叫团子的猫" }]);
  eq("完全重复才按身份去重", r2, { added: 0, merged: 1 });
  eq("合并后仍然只有一条", store.facts.length, 1);
  eq("重复提到不提升置信度", store.facts[0]?.confidence, 0.7);

  const r3 = await store.addFacts([{ text: "住在上海" }]);
  eq("不同的事是新增", r3, { added: 1, merged: 0 });
  eq("两条事实", store.facts.length, 2);
  cleanup(dir);
}

console.log("\n── 相似度不是事实身份或改口证据 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([{ text: "我住在上海浦东" }]);
  const near = await store.addFacts([{ text: "我住在上海浦东新区" }]);
  eq("相似文本仍是新增", near, { added: 1, merged: 0 });
  eq("高重合不自动标记 revision", store.facts[1]?.revision, 1);
  await store.addFacts([{ text: "我住在上海徐汇区" }]);
  eq("三条原始表述均保留", store.facts.length, 3);
  eq("低重合也不自动标记 revision", store.facts[2]?.revision, 1);
  eq("相似度不能制造冲突", store.detectConflicts(store.facts), []);
  cleanup(dir);
}

// ---------------------------------------------------------------- 向量与语义检索

console.log("\n── 语义向量：存储、模型标识、全局检索 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([
    { text: "养了一只叫团子的猫", importance: 0.8 },
    { text: "住在上海", importance: 0.3 },
    { text: "最近经常失眠", importance: 0.9 },
  ]);

  // 每条记忆都带向量和模型标识
  eq("三条事实都入库", store.facts.length, 3);
  eq("向量模型标识已记录", store.facts.every((f) => f.embeddingModel === "local-bigram-v1"), true);

  // 语义相关的排在前面：向量参与打分，而不是只看重要度
  const now = new Date("2026-11-24T15:00:00Z");
  const hit = store.retrieve("团子", 2, now);
  eq("语义相关的排第一", hit[0]?.text.includes("团子"), true);

  const none = store.retrieve("量子力学", 2, now);
  eq("无关查询不硬凑", none.length, 0);
  eq("无外部线索不自动召回", store.retrieve("", 2, now).length, 0);
  eq("显式自省允许无线索召回", store.retrieve("", 2, now, { allowUncued: true }).length, 2);

  cleanup(dir);
}

console.log("\n── 读取只读，显式激活才记账 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([{ text: "养了一只叫团子的猫" }]);
  const now = new Date(Date.now() + 1000);
  const hits = store.retrieve("团子", 5, now);
  eq("候选检索不增加访问计数", store.facts[0]?.accessCount, 0);
  eq("显式激活一次", await store.recordActivation({ turnId: "turn-1", ids: hits.map((f) => f.id), now, mode: "recalled" }), 1);
  eq("激活后访问计数 +1", store.facts[0]?.accessCount, 1);
  eq("同轮重复激活不再记账", await store.recordActivation({ turnId: "turn-1", ids: hits.map((f) => f.id), now, mode: "recalled" }), 0);
  cleanup(dir);
}

// ---------------------------------------------------------------- 遗忘与持久化

console.log("\n── 遗忘 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([{ text: "养了一只叫团子的猫" }, { text: "住在上海" }]);
  const id = store.facts[0]?.id ?? "";
  eq("删除成功", await store.forget(id), true);
  eq("删完剩一条", store.facts.length, 1);
  eq("删除不存在的返回 false", await store.forget("nope"), false);
  cleanup(dir);
}

console.log("\n── 持久化：重开还记得，向量也从库里回来 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([
    { text: "养了一只叫团子的猫", importance: 0.8 },
    { text: "住在上海", importance: 0.3 },
  ]);

  const reopened = new MemoryStore(dir);
  await reopened.load();
  eq("重开后还在", reopened.facts.length, 2);
  if (reopened.facts[0]?.text.includes("团子")) ok("内容正确");
  else bad("内容正确", String(reopened.facts[0]?.text));

  // 向量随行落库并重新载入：重开后语义检索依然生效
  const hit = reopened.retrieve("团子", 1, new Date("2026-11-24T15:00:00Z"));
  eq("重开后语义检索仍生效", hit[0]?.text.includes("团子"), true);
  cleanup(dir);
}

console.log("\n── 归档：旧的不重要记忆淡出但仍在 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([{ text: "养了一只叫团子的猫", importance: 0.05 }]);
  const now = new Date("2026-11-24T15:00:00Z");

  // Use the supported historical timestamp input; persistence is not a SQLite side channel.
  const old = store.facts[0]!.id;
  await store.forget(old);
  const stamp = now.getTime() / 1000 - 400 * 86400;
  await store.addFacts([{ text: "养了一只叫团子的猫", importance: 0.05, createdAt: stamp, updatedAt: stamp }]);

  const archived = await store.applyForgetting(now);
  eq("归档了 1 条", archived, 1);
  eq("活跃事实数为 0", store.factCount, 0);
  eq("归档后 retrieve 不再返回", store.retrieve("团子", 5, now).length, 0);
  cleanup(dir);
}

console.log("\n── 归档分批提交：大批旧记忆全部归档且不撑爆单次请求 ──");
{
  const { store, dir } = await fresh();
  const now = new Date("2026-11-24T15:00:00Z");
  const stamp = now.getTime() / 1000 - 400 * 86400;
  await store.addFacts(Array.from({ length: 130 }, (_, i) => ({
    text: `旧消息 ${i}`, importance: 0.05, createdAt: stamp, updatedAt: stamp,
  })));
  const archived = await store.applyForgetting(now);
  eq("130 条旧记忆全部归档", archived, 130);
  eq("归档后活跃事实数为 0", store.factCount, 0);
  cleanup(dir);
}

// ---------------------------------------------------------------- 迁移与降级

console.log("\n── 旧记忆文件不妨碍聊天重建，不自动导入或改名 ──");
{
  const dir = temporaryDir("pyg-migrate-");
  const { writeFileSync, existsSync } = await import("node:fs");
  writeFileSync(
    join(dir, "facts.jsonl"),
    [
      JSON.stringify({
        id: "legacy-1",
        text: "养了一只叫团子的猫",
        confidence: 0.7,
        importance: 0.8,
        keywords: ["团子"],
        source: "user",
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-11-01T00:00:00Z",
      }),
      "",
    ].join("\n"),
    "utf8",
  );

  const store = new MemoryStore(dir);
  writeFileSync(join(dir, "memories.sqlite3"), "Not a SQLite database; must never be opened");
  await store.load();
  eq("新主库为空，不偷读旧记忆", store.topByImportance(100).length, 0);
  eq("旧文件保持原样", existsSync(join(dir, "facts.jsonl")), true);
  eq("不会暗中改名", existsSync(join(dir, "facts.jsonl.migrated")), false);
  cleanup(dir);
}

console.log("\n── 云端模式：写后异步补算 + 失败降级 ──");
{
  const cloud = stubCloudEmbedder("stub-cloud-v1");
  const { store, dir } = await fresh(cloud);

  // 云端 embed 是异步的：addFacts 返回时行已落库但向量可能还没算完
  const r = await store.addFacts([{ text: "养了一只叫团子的猫" }, { text: "住在上海" }]);
  eq("云端模式写入不阻塞", r, { added: 2, merged: 0 });

  // flushEmbeddings 等补算落地
  await store.flushEmbeddings();

  const reopened = new MemoryStore(dir, cloud);
  await reopened.load();
  await reopened.prepareQuery("团子");
  const hit = reopened.retrieve("团子", 1, new Date("2026-11-24T15:00:00Z"));
  eq("补算后语义检索生效", hit[0]?.text.includes("团子"), true);

  // 换模型 = 换向量空间：重开时旧模型向量全部重算成新模型
  const cloud2 = stubCloudEmbedder("stub-cloud-v2");
  const swapped = new MemoryStore(dir, cloud2);
  await swapped.load();
  await swapped.flushEmbeddings();
  await swapped.prepareQuery("团子");
  const hit2 = swapped.retrieve("团子", 1, new Date("2026-11-24T15:00:00Z"));
  eq("换模型后自动重算并仍可检索", hit2[0]?.text.includes("团子"), true);
  cleanup(dir);
}

// SQLite import/schema-upgrade coverage now belongs to the explicit migration tests.

console.log("\n── 图像记忆：主行 + 概念行、回想聚合、参与检索 ──");
{
  const { store, dir } = await fresh();
  const id = await store.addImageMemory({
    caption: "他给我看过一张照片，橘猫蹲在窗台上",
    concepts: [{ text: "橘猫" }, { text: "窗台" }, { text: "夕阳" }],
    meta: { mood: "安静" },
    vImage: bigramVector("橘猫蹲在窗台"),
  });

  const recall = store.recallImage(id);
  eq("主行能回想", recall.main?.text.includes("橘猫"), true);
  eq("概念全在（没被归档前）", recall.details.length, 3);
  eq("meta 可读回", recall.meta?.["mood"], "安静");

  // 图像主行参与检索（与文字事实同池）
  await store.addFacts([{ text: "他最近在练吉他" }]);
  const imgHit = store.retrieve("橘猫蹲在窗台", 3, new Date("2026-11-24T15:00:00Z"));
  eq("图记忆可被语义检索", imgHit.some((f) => f.id === id), true);
  // 概念行不单独出池
  eq("概念行不单独进检索结果", imgHit.some((f) => f.text === "夕阳"), false);

  // 遗忘覆盖新 kind：细节行 importance 低 → 先归档；主行后归档。
  // 归档阈值 strength <0.02：7 天半衰期细节约 40 天，30 天主行约 170 天。
  await store.applyForgetting(new Date(Date.now() + 60 * 86_400_000));
  const recall2 = store.recallImage(id);
  eq("细节先忘（回想剩 0/3 条概念）", recall2.details.length, 0);
  eq("主行还在（核心后忘）", recall2.main !== null, true);
  // 再往后：主行也归档 = 她彻底忘了这张图
  await store.applyForgetting(new Date(Date.now() + 330 * 86_400_000));
  eq("主行最终也归档", store.recallImage(id).main, null);
  cleanup(dir);
}

// ---------------------------------------------------------------- 联觉链接

console.log("\n── 联觉：文字事实 ↔ 图像记忆自动关联 ──");
{
  const { store, dir } = await fresh();
  // 图先来（此时还没有相关事实 → 0 条链接）
  const imgId = await store.addImageMemory({
    caption: "他给我看过一张照片，一只猫蹲在阳台",
    concepts: [{ text: "猫" }, { text: "阳台" }],
    vImage: bigramVector("一只猫蹲在阳台"),
  });
  eq("没有事实时不产生链接", store.linkCount, 0);

  // 相关事实落库 → 自动链接（同空间余弦 ≥ SIM_ASSOC）
  await store.addFacts([{ text: "一只猫蹲在阳台" }, { text: "他喜欢上海外滩的夜景" }]);
  eq("相关事实自动链接到图", store.linkCount, 1);

  const assoc = store.associationsOf([imgId]).get(imgId) ?? [];
  eq("图侧能查到联想的事实", assoc.length, 1);
  eq("联想的正是那条相关事实", assoc[0]?.text, "一只猫蹲在阳台");
  eq("不相关的事实不链接", assoc.some((a) => a.text.includes("外滩")), false);

  // 反向：新图落库自动链到已有事实
  const img2 = await store.addImageMemory({
    caption: "他给我看过一张照片，上海外滩的夜景",
    concepts: [{ text: "外滩" }],
    vImage: bigramVector("他喜欢上海外滩的夜景"),
  });
  const assoc2 = store.associationsOf([img2]).get(img2) ?? [];
  eq("新图自动链到已有事实", assoc2.length, 1);
  eq("链到的是外滩那条", assoc2[0]?.text, "他喜欢上海外滩的夜景");

  // 事实侧反向查询：拿到图的那一边
  const factId = store.facts.find((f) => f.text === "一只猫蹲在阳台")?.id ?? "";
  const factAssoc = store.associationsOf([factId]).get(factId) ?? [];
  eq("事实侧能查到联想的图", factAssoc.length, 1);
  eq("联想的图是阳台那张", factAssoc[0]?.kind, "image");

  // 归档后的图不再"闪过"（她忘了的，不联想）
  await store.applyForgetting(new Date(Date.now() + 330 * 86_400_000));
  eq("归档后联想消失", (store.associationsOf([factId]).get(factId) ?? []).length, 0);
  cleanup(dir);
}

// ---------------------------------------------------------------- 要素级特征

console.log("\n── 要素级：addImageElements / searchElements ──");
{
  const { store, dir } = await fresh();
  const imgId = await store.addImageMemory({
    caption: "他给我看过一张照片，一只猫蹲在阳台",
    concepts: [{ text: "猫" }],
  });
  const vecCat = bigramVector("img:cat-crop");
  const vecPlant = bigramVector("img:plant-crop");
  const n = await store.addImageElements(imgId, [
    { label: "猫", box: [100, 200, 500, 600], weight: 0.8, vec: vecCat },
    { label: "绿萝", box: [700, 700, 900, 900], weight: 0.3, vec: vecPlant },
  ]);
  eq("要素行落库 2 条", n, 2);

  const hit = await store.searchElements(vecCat, 5);
  eq("同要素能查到", hit.length, 1);
  eq("命中的是猫要素", hit[0]?.label, "猫");
  eq("带主行 caption", hit[0]?.caption.includes("猫"), true);
  eq("无关向量查不到", (await store.searchElements(bigramVector("unrelated:vehicle"), 5)).length, 0);

  // 主检索池不含要素行
  const pool = store.retrieve("猫", 10, new Date());
  eq("要素行不进主检索池", pool.some((f) => f.text === "绿萝"), false);

  // 回想带要素清单（label/box/weight）
  const recall = store.recallImage(imgId);
  eq("回想带要素清单", recall.elements?.length, 2);
  eq("要素 box 正确", JSON.stringify(recall.elements?.[0]?.box), JSON.stringify([100, 200, 500, 600]));

  // 遗忘覆盖要素行：主行归档后要素查不到
  await store.applyForgetting(new Date(Date.now() + 330 * 86_400_000));
  eq("主行归档后要素查不到", (await store.searchElements(vecCat, 5)).length, 0);
  cleanup(dir);
}

console.log("\n── 印象动力学：艾宾浩斯衰减与回忆强化 ──");
{
  eq("半衰期分档：重要 90 天", halfLifeDays(0.9), 90);
  eq("半衰期分档：普通 30 天", halfLifeDays(0.5), 30);
  eq("半衰期分档：琐碎 7 天", halfLifeDays(0.1), 7);

  const { store, dir } = await fresh();
  const now = new Date("2026-11-24T15:00:00Z");
  const createdAt = now.getTime() / 1000 - 60 * 86400;
  await store.addFacts([{ text: "养了一只叫团子的猫", importance: 0.5, createdAt, updatedAt: createdAt }]);
  const id = store.facts[0]?.id ?? "";
  eq("两个真实半衰期后剩四分之一", store.strengthOf(id, now), 0.25);
  store.retrieve("团子", 5, now);
  eq("候选读取不改变印象分", store.strengthOf(id, now), 0.25);
  await store.recordActivation({ turnId: "spaced-recall", ids: [id], now, mode: "recalled" });
  const boosted = store.strengthOf(id, now) ?? -1;
  eq("显式回忆强化 +0.08", boosted, 0.33);
  eq("有效间隔回忆增长稳定性", (store.facts[0]?.stability ?? 0) > 30, true);
  eq("激活后访问计数 +1", store.facts[0]?.accessCount, 1);
  cleanup(dir);
}

console.log("\n── 不把相似表述拼接成新的事实 ──");
{
  const { store, dir } = await fresh();
  await store.addFacts([{ text: "养了一只叫团子的猫" }]);
  const r = await store.addFacts([{ text: "养了一只叫团子的猫的" }]);
  eq("高度重合但不相同 → 新增", r, { added: 1, merged: 0 });
  eq("原表述不被覆盖", store.facts[0]?.text, "养了一只叫团子的猫");
  eq("新表述单独保留", store.facts[1]?.text, "养了一只叫团子的猫的");
  cleanup(dir);
}

console.log("\n── 联想扩散：1~2 跳、概率采样、印象分加权 ──");
{
  // 受控向量空间：余弦完全可算。q/f1=e0，f2=0.8e0+0.6e1，img=0.5e0+0.86e1，其它=e2
  const space = {
    耳机: [1, 0, 0, 0],
    "他经常戴耳机听歌": [1, 0, 0, 0],
    "他买了降噪耳机": [0.8, 0.6, 0, 0],
    "一张自拍，脖子上挂着耳机": [0.5, 0.86, 0, 0],
    无关的事: [0, 0, 1, 0],
  };
  const embedder: Embedder = {
    model: "test-space",
    async embed(texts: string[]) {
      return texts.map((t) => {
        const raw = space[t as keyof typeof space];
        const vec = new Float32Array(4);
        if (raw) raw.forEach((v, i) => (vec[i] = v));
        return normalize(vec);
      });
    },
    async embedImages() {
      return [];
    },
  };

  const { store, dir } = await fresh(embedder, makeRng(42));
  await store.addFacts([
    { text: "他经常戴耳机听歌" },
    { text: "他买了降噪耳机" },
    { text: "无关的事" },
  ]);
  await store.addImageMemory({ caption: "一张自拍，脖子上挂着耳机", vImage: normalize(new Float32Array(space["一张自拍，脖子上挂着耳机"])) });
  await store.flushEmbeddings();

  const now = new Date("2026-11-24T15:00:00Z");
  await store.prepareQuery("耳机");
  const mains = store.retrieve("耳机", 2, now);
  eq("主记忆是两条文字事实", mains.map((m) => m.text.slice(0, 6)), ["他经常戴耳机听歌".slice(0, 6), "他买了降噪耳机".slice(0, 6)]);

  const related = store.spread(mains.map((m) => m.id), now);
  eq("扩散带出图像记忆", related.length, 1);
  eq("带出的是照片（kind=image）", related[0]?.kind, "image");
  if (related[0]?.text.includes("挂着耳机")) ok("照片 caption 正确");
  else bad("照片 caption 正确", String(related[0]?.text));

  // 扩散和图像预览都是只读；只有显式 associated 激活才能强化。
  const imgId = related[0]?.id ?? "";
  eq("扩散读取不改变印象分", store.strengthOf(imgId, now), 1);
  store.recallImage(imgId);
  eq("扩散和图像预览不增加访问计数", store.recallImage(imgId).main?.accessCount, 0);
  await store.recordActivation({ turnId: "associated-image", ids: [imgId], now: new Date(Date.now() + 1000), mode: "associated" });
  eq("显式联想激活后访问计数 +1", store.recallImage(imgId).main?.accessCount, 1);
  cleanup(dir);
}

// ---------------------------------------------------------------- 浏览见闻

console.log("\n── 浏览见闻：低置信度、跨来源不合并、独立检索 ──");
{
  const { store, dir } = await fresh();

  // 1. 写入时夹进低档区间，source 标记 browse
  const r = await store.addFacts([
    { text: "最近有款新游戏PV大家都在讨论", confidence: 0.99, importance: 0.9, source: "browse" },
  ]);
  eq("browse 来源正常落库", r, { added: 1, merged: 0 });
  const b = store.facts[0];
  eq("置信度被夹到 0.6", b?.confidence, 0.6);
  eq("重要性被夹到 0.5", b?.importance, 0.5);
  eq("source 标记 browse", b?.source, "browse");

  // 2. 跨来源不合并：一模一样的话，用户事实和浏览事实是两件事
  await store.addFacts([{ text: "最近在学吉他" }]);
  const cross = await store.addFacts([{ text: "最近在学吉他", source: "browse" }]);
  eq("跨来源不合并（新增）", cross, { added: 1, merged: 0 });
  eq("库里两条同名事实共存", store.facts.length, 3);

  // 3. browse → browse 重复合并，置信度封顶 0.6
  const again = await store.addFacts([
    { text: "最近有款新游戏PV大家都在讨论", confidence: 0.6, source: "browse" },
  ]);
  eq("browse 内重复合并", again, { added: 0, merged: 1 });
  const merged = store.facts.find((f) => f.source === "browse" && f.text.includes("新游戏PV"));
  eq("合并后置信度仍封顶 0.6", merged?.confidence, 0.6);

  // 4. 检索按来源分组
  const now = new Date("2026-11-24T15:00:00Z");
  await store.prepareQuery("吉他");
  const userOnly = store.retrieve("吉他", 10, now, { sources: ["user", "inference"] });
  eq("只召回用户来源", userOnly.every((f) => f.source !== "browse"), true);
  eq("用户来源里有学吉他", userOnly.some((f) => f.text === "最近在学吉他"), true);
  const browseOnly = store.retrieve("吉他", 10, now, { sources: ["browse"] });
  eq("只召回浏览来源", browseOnly.every((f) => f.source === "browse"), true);

  // 5. 浏览见闻不进"在意话题"（行为调制只看用户来源）
  eq("topByImportance 默认排除 browse", store.topByImportance(10).every((f) => f.source !== "browse"), true);
  eq("显式包含时才出现 browse", store.topByImportance(10, ["browse"]).every((f) => f.source === "browse"), true);

  cleanup(dir);
}

console.log("\n── 事实的现实有效期（不是记忆衰减）──");
{
  const { store, dir } = await fresh();
  const spokenAt = new Date("2026-12-16T08:00:00Z");
  const spokenSec = Math.floor(spokenAt.getTime() / 1000);
  const context: MemoryWriteContext = {
    evidence: {
      id: "ev-1", scopeId: "p:c", observerId: "p", participantIds: ["u"],
      modality: "text", source: "user", sourceRef: "m1", occurredAt: spokenSec,
    },
    episodeId: "ep-1", subjectIds: ["u"], representation: "semantic", epistemic: "reported",
  };
  await store.addFacts([
    { text: "他过去是程序员", validTo: spokenSec },
    { text: "他现在住在杭州", validFrom: spokenSec },
  ], context);
  const past = store.facts.find((fact) => fact.text.includes("过去"));
  const current = store.facts.find((fact) => fact.text.includes("现在"));
  eq("过去的事实在发言时已结束", past?.validTo, spokenAt.toISOString());
  eq("过去的事实开始时间未知", past?.validFrom, null);
  eq("现在的事实从发言时开始成立", current?.validFrom, spokenAt.toISOString());
  eq("仍成立的事实没有结束时间", current?.validTo, null);

  const later = new Date("2027-01-01T00:00:00Z");
  const laterContext: MemoryWriteContext = {
    ...context,
    evidence: { ...context.evidence, id: "ev-2", occurredAt: Math.floor(later.getTime() / 1000) },
  };
  const closed = await store.closeFacts(
    [{ id: current!.id, validTo: Math.floor(later.getTime() / 1000) }],
    laterContext,
  );
  eq("可以结束一条不再成立的事实", closed, 1);
  eq("结束只写 validTo", store.facts.find((fact) => fact.id === current!.id)?.validTo, later.toISOString());
  eq("结束不删除事实", store.facts.length, 2);

  const wrongScope: MemoryWriteContext = {
    ...laterContext,
    evidence: { ...laterContext.evidence, id: "ev-3", scopeId: "other:c" },
  };
  eq("不能跨 scope 结束事实", await store.closeFacts(
    [{ id: current!.id, validTo: Math.floor(later.getTime() / 1000) + 10 }],
    wrongScope,
  ), 0);
  cleanup(dir);
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
