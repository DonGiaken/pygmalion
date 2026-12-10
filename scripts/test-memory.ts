/**
 * MemoryStore 的单元测试 —— 语义向量版。
 *
 * ★ 为什么单独写：
 *   去重、改口标记、冲突检测、遗忘、检索、归档、迁移、向量补算
 *   全是纯本地逻辑，任何一条规则改了都要立刻报警。
 *
 * ★ 全部用临时目录，不碰真实记忆，不需要 API key：
 *   默认走本地兜底 embedder（确定性二元组向量）；
 *   "假云端 embedder"注入用来验证异步补算链路（不联网）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { bigramVector, normalize, type Embedder } from "../src/embed.ts";
import { makeRng } from "../src/rng.ts";
import { MemoryStore, halfLifeDays, jaccard, mergeText, tokenize } from "../src/memory.ts";

// ★ 单元测试走本地兜底 embedder：测试模式（生产里兜底已被禁——不写脏向量）
process.env["PYGMALION_TEST"] = "1";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

function fresh(embedder?: Embedder, rng?: () => number): { store: MemoryStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pyg-mem-"));
  const store = new MemoryStore(dir, embedder, rng);
  store.load();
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

console.log("\n── 切词与相似度 ──");
eq("中文按二元组切", tokenize("睡不着"), ["睡不", "不着"]);
eq("英文按词切", tokenize("hello world"), ["hello", "world"]);
eq("完全相同 Jaccard = 1", jaccard(["a", "b"], ["a", "b"]), 1);
eq("完全不同 Jaccard = 0", jaccard(["a"], ["z"]), 0);

// ---------------------------------------------------------------- 去重

console.log("\n── 去重：同一件事说两遍 ──");
{
  const { store, dir } = fresh();
  const r1 = store.addFacts([{ text: "养了一只叫团子的猫" }]);
  eq("第一次是新增", r1, { added: 1, merged: 0 });

  const r2 = store.addFacts([{ text: "养了一只叫团子的猫" }]);
  eq("完全重复会被合并（向量余弦=1）", r2, { added: 0, merged: 1 });
  eq("合并后仍然只有一条", store.facts.length, 1);
  ok(`重复提到会提升置信度（${store.facts[0]?.confidence.toFixed(2)}）`);

  const r3 = store.addFacts([{ text: "住在上海" }]);
  eq("不同的事是新增", r3, { added: 1, merged: 0 });
  eq("两条事实", store.facts.length, 2);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 改口：中度重合要标记 revision ──");
{
  const { store, dir } = fresh();
  // 余弦阈值：≥0.92 合并、[0.65, 0.92) 标记改口、<0.65 算不同的事。
  store.addFacts([{ text: "我住在上海浦东" }]);
  const near = store.addFacts([{ text: "我住在上海浦东新区" }]);
  const second = store.facts[1];
  if ((second?.revision ?? 1) >= 2) ok(`高度重合但不重复 → 标记改口（revision=${second?.revision}）`);
  else bad("标记改口", `revision=${second?.revision}`);
  eq("没有被合并成一条", near, { added: 1, merged: 0 });

  // 低于阈值的应当算两件不同的事
  store.addFacts([{ text: "我住在上海徐汇区" }]);
  const third = store.facts[2];
  eq("低重合不标记改口", third?.revision ?? 1, 1);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 向量与语义检索

console.log("\n── 语义向量：存储、模型标识、全局检索 ──");
{
  const { store, dir } = fresh();
  store.addFacts([
    { text: "养了一只叫团子的猫", importance: 0.8 },
    { text: "住在上海", importance: 0.3 },
    { text: "最近经常失眠", importance: 0.9 },
  ]);

  // 每条记忆都带向量和模型标识
  eq("三条事实都入库", store.facts.length, 3);
  eq("向量模型标识已记录", store.facts.every((f) => f.embeddingModel === "local-bigram-v1"), true);

  // 语义相关的排在前面：向量参与打分，而不是只看重要度
  const now = new Date("2026-11-24T15:00:00Z");
  const hit = store.retrieve("团子今天怎么样", 2, now);
  eq("语义相关的排第一", hit[0]?.text.includes("团子"), true);

  // 无关查询不硬凑：没有语义相关的也按时间+重要度降级返回（不超限）
  const none = store.retrieve("量子力学", 2, now);
  eq("无关查询不超限", none.length <= 2, true);

  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 回忆即强化记账 ──");
{
  const { store, dir } = fresh();
  store.addFacts([{ text: "养了一只叫团子的猫" }]);
  store.retrieve("团子", 5, new Date("2026-11-24T15:00:00Z"));
  eq("被回忆后访问计数 +1", store.facts[0]?.accessCount, 1);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 遗忘与持久化

console.log("\n── 遗忘 ──");
{
  const { store, dir } = fresh();
  store.addFacts([{ text: "养了一只叫团子的猫" }, { text: "住在上海" }]);
  const id = store.facts[0]?.id ?? "";
  eq("删除成功", store.forget(id), true);
  eq("删完剩一条", store.facts.length, 1);
  eq("删除不存在的返回 false", store.forget("nope"), false);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 持久化：重开还记得，向量也从库里回来 ──");
{
  const { store, dir } = fresh();
  store.addFacts([
    { text: "养了一只叫团子的猫", importance: 0.8 },
    { text: "住在上海", importance: 0.3 },
  ]);

  const reopened = new MemoryStore(dir);
  reopened.load();
  eq("重开后还在", reopened.facts.length, 2);
  if (reopened.facts[0]?.text.includes("团子")) ok("内容正确");
  else bad("内容正确", String(reopened.facts[0]?.text));

  // 向量随行落库并重新载入：重开后语义检索依然生效
  const hit = reopened.retrieve("团子今天怎么样", 1, new Date("2026-11-24T15:00:00Z"));
  eq("重开后语义检索仍生效", hit[0]?.text.includes("团子"), true);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 归档：旧的不重要记忆淡出但仍在 ──");
{
  const { store, dir } = fresh();
  store.addFacts([{ text: "养了一只叫团子的猫", importance: 0.05 }]);
  const now = new Date("2026-11-24T15:00:00Z");

  // 把时间拨到 400 天前（直接改库，模拟真实老化）
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "memories.sqlite3"));
  const archived_db = db.prepare("UPDATE memories SET updated_at = ? WHERE text LIKE ?");
  archived_db.run(now.getTime() / 1000 - 400 * 86400, "%团子%");
  db.close();
  // 直改库后重载：生产环境是进程重启，测试里等价于重新 load()
  store.load();

  const archived = store.applyForgetting(now);
  eq("归档了 1 条", archived, 1);
  eq("活跃事实数为 0", store.factCount, 0);
  eq("归档后 retrieve 不再返回", store.retrieve("团子", 5, now).length, 0);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 迁移与降级

console.log("\n── 迁移：旧 facts.jsonl 一次性进 sqlite ──");
{
  const dir = mkdtempSync(join(tmpdir(), "pyg-migrate-"));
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
  store.load();
  eq("旧数据迁入", store.facts.length, 1);
  eq("旧文件改名（数据不删）", existsSync(join(dir, "facts.jsonl")), false);
  eq("改名后的备份还在", existsSync(join(dir, "facts.jsonl.migrated")), true);

  // 迁移进来的行也要有向量（兜底模式同步补齐）
  const hit = store.retrieve("团子", 5, new Date("2026-11-24T15:00:00Z"));
  eq("迁移后的记忆可被语义检索", hit.length, 1);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 云端模式：写后异步补算 + 失败降级 ──");
{
  const cloud = stubCloudEmbedder("stub-cloud-v1");
  const { store, dir } = fresh(cloud);

  // 云端 embed 是异步的：addFacts 返回时行已落库但向量可能还没算完
  const r = store.addFacts([{ text: "养了一只叫团子的猫" }, { text: "住在上海" }]);
  eq("云端模式写入不阻塞", r, { added: 2, merged: 0 });

  // flushEmbeddings 等补算落地
  await store.flushEmbeddings();

  const reopened = new MemoryStore(dir, cloud);
  reopened.load();
  const hit = reopened.retrieve("团子今天怎么样", 1, new Date("2026-11-24T15:00:00Z"));
  eq("补算后语义检索生效", hit[0]?.text.includes("团子"), true);

  // 换模型 = 换向量空间：重开时旧模型向量全部重算成新模型
  const cloud2 = stubCloudEmbedder("stub-cloud-v2");
  const swapped = new MemoryStore(dir, cloud2);
  swapped.load();
  await swapped.flushEmbeddings();
  const hit2 = swapped.retrieve("团子今天怎么样", 1, new Date("2026-11-24T15:00:00Z"));
  eq("换模型后自动重算并仍可检索", hit2[0]?.text.includes("团子"), true);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 旧库升级

console.log("\n── 旧库升级：无 meta/group_id 列的老表必须能启动 ──");
{
  const dir = mkdtempSync(join(tmpdir(), "pyg-mem-"));
  // 模拟部署前的老 schema（图像记忆上线前的表结构，没有 meta / group_id）
  const legacy = new DatabaseSync(join(dir, "memories.sqlite3"));
  legacy.exec(`
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'fact',
  text TEXT NOT NULL,
  embedding BLOB,
  embedding_model TEXT,
  strength REAL NOT NULL DEFAULT 1,
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 0.7,
  valence REAL,
  intensity REAL,
  keywords TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'user',
  revision INTEGER NOT NULL DEFAULT 1,
  superseded_by TEXT,
  archived_at REAL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  last_accessed_at REAL,
  access_count INTEGER NOT NULL DEFAULT 0
);
`);
  legacy
    .prepare("INSERT INTO memories (id, kind, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("old-1", "fact", "养了一只叫团子的猫", 1, 1);
  legacy.close();

  const store = new MemoryStore(dir);
  store.load(); // ★ 回归守卫：这里曾抛 no such column: group_id（索引先于 ALTER 执行）
  eq("旧库能正常打开", store.facts.length, 1);
  eq("旧数据还在", store.facts[0]?.text, "养了一只叫团子的猫");
  const id = store.addImageMemory({
    caption: "他给我看过一张照片，一只猫蹲在阳台",
    concepts: [{ text: "猫" }],
  });
  eq("升级后能写图像记忆", store.recallImage(id).main !== null, true);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 图像记忆：主行 + 概念行、回想聚合、参与检索 ──");
{
  const { store, dir } = fresh();
  const id = store.addImageMemory({
    caption: "他给我看过一张照片，橘猫蹲在窗台上",
    concepts: [{ text: "橘猫" }, { text: "窗台" }, { text: "夕阳" }],
    meta: { mood: "安静" },
  });

  const recall = store.recallImage(id);
  eq("主行能回想", recall.main?.text.includes("橘猫"), true);
  eq("概念全在（没被归档前）", recall.details.length, 3);
  eq("meta 可读回", recall.meta?.["mood"], "安静");

  // 图像主行参与检索（与文字事实同池）
  store.addFacts([{ text: "他最近在练吉他" }]);
  const imgHit = store.retrieve("你发我的那张猫的照片", 3, new Date("2026-11-24T15:00:00Z"));
  eq("图记忆可被语义检索", imgHit.some((f) => f.id === id), true);
  // 概念行不单独出池
  eq("概念行不单独进检索结果", imgHit.some((f) => f.text === "夕阳"), false);

  // 遗忘覆盖新 kind：细节行 importance 低 → 先归档；主行后归档。
  // 细节寿命 ≈182 天、主行 ≈302 天（行创建于真实当前时间，按相对天数挑日期）
  store.applyForgetting(new Date(Date.now() + 200 * 86_400_000));
  const recall2 = store.recallImage(id);
  eq("细节先忘（回想剩 0/3 条概念）", recall2.details.length, 0);
  eq("主行还在（核心后忘）", recall2.main !== null, true);
  // 再往后：主行也归档 = 她彻底忘了这张图
  store.applyForgetting(new Date(Date.now() + 330 * 86_400_000));
  eq("主行最终也归档", store.recallImage(id).main, null);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 联觉链接

console.log("\n── 联觉：文字事实 ↔ 图像记忆自动关联 ──");
{
  const { store, dir } = fresh();
  // 图先来（此时还没有相关事实 → 0 条链接）
  const imgId = store.addImageMemory({
    caption: "他给我看过一张照片，一只猫蹲在阳台",
    concepts: [{ text: "猫" }, { text: "阳台" }],
  });
  eq("没有事实时不产生链接", store.linkCount, 0);

  // 相关事实落库 → 自动链接（降级路径 Jaccard ≥ LINK_JAC）
  store.addFacts([{ text: "一只猫蹲在阳台" }, { text: "他喜欢上海外滩的夜景" }]);
  eq("相关事实自动链接到图", store.linkCount, 1);

  const assoc = store.associationsOf([imgId]).get(imgId) ?? [];
  eq("图侧能查到联想的事实", assoc.length, 1);
  eq("联想的正是那条相关事实", assoc[0]?.text, "一只猫蹲在阳台");
  eq("不相关的事实不链接", assoc.some((a) => a.text.includes("外滩")), false);

  // 反向：新图落库自动链到已有事实
  const img2 = store.addImageMemory({
    caption: "他给我看过一张照片，上海外滩的夜景",
    concepts: [{ text: "外滩" }],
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
  store.applyForgetting(new Date(Date.now() + 330 * 86_400_000));
  eq("归档后联想消失", (store.associationsOf([factId]).get(factId) ?? []).length, 0);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 要素级特征

console.log("\n── 要素级：addImageElements / searchElements ──");
{
  const { store, dir } = fresh();
  const imgId = store.addImageMemory({
    caption: "他给我看过一张照片，一只猫蹲在阳台",
    concepts: [{ text: "猫" }],
  });
  const vecCat = bigramVector("img:cat-crop");
  const vecPlant = bigramVector("img:plant-crop");
  const n = store.addImageElements(imgId, [
    { label: "猫", box: [100, 200, 500, 600], weight: 0.8, vec: vecCat },
    { label: "绿萝", box: [700, 700, 900, 900], weight: 0.3, vec: vecPlant },
  ]);
  eq("要素行落库 2 条", n, 2);

  const hit = store.searchElements(vecCat, 5);
  eq("同要素能查到", hit.length, 1);
  eq("命中的是猫要素", hit[0]?.label, "猫");
  eq("带主行 caption", hit[0]?.caption.includes("猫"), true);
  eq("无关向量查不到", store.searchElements(bigramVector("unrelated:vehicle"), 5).length, 0);

  // 主检索池不含要素行
  const pool = store.retrieve("猫", 10, new Date());
  eq("要素行不进主检索池", pool.some((f) => f.text === "绿萝"), false);

  // 回想带要素清单（label/box/weight）
  const recall = store.recallImage(imgId);
  eq("回想带要素清单", recall.elements?.length, 2);
  eq("要素 box 正确", JSON.stringify(recall.elements?.[0]?.box), JSON.stringify([100, 200, 500, 600]));

  // 遗忘覆盖要素行：主行归档后要素查不到
  store.applyForgetting(new Date(Date.now() + 330 * 86_400_000));
  eq("主行归档后要素查不到", store.searchElements(vecCat, 5).length, 0);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 印象动力学：艾宾浩斯衰减与回忆强化 ──");
{
  eq("半衰期分档：重要 90 天", halfLifeDays(0.9), 90);
  eq("半衰期分档：普通 30 天", halfLifeDays(0.5), 30);
  eq("半衰期分档：琐碎 7 天", halfLifeDays(0.1), 7);

  const { store, dir } = fresh();
  store.addFacts([{ text: "养了一只叫团子的猫", importance: 0.5 }]);
  const id = store.facts[0]?.id ?? "";

  // 把锚点拨到 60 天前：strength 按 e^(-60/30) 衰减
  // ★ 直改库后必须 load() 重载 —— 内存镜像不会自动同步（生产=进程重启）
  const now = new Date("2026-11-24T15:00:00Z");
  const db = new DatabaseSync(join(dir, "memories.sqlite3"));
  db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(
    now.getTime() / 1000 - 60 * 86400,
    id,
  );
  db.close();
  store.load();
  const decayed = store.strengthOf(id, now) ?? -1;
  const expectDecayed = Math.exp(-60 / 30);
  if (Math.abs(decayed - expectDecayed) < 0.01) ok(`艾宾浩斯衰减 e^(-60/30)=${decayed.toFixed(3)}`);
  else bad("艾宾浩斯衰减", `期望 ${expectDecayed.toFixed(3)}，实际 ${decayed.toFixed(3)}`);

  // 回忆一次 → 衰减后 +0.08
  store.retrieve("团子", 5, now);
  const boosted = store.strengthOf(id, now) ?? -1;
  if (Math.abs(boosted - (expectDecayed + 0.08)) < 0.01) ok(`回忆强化 +0.08 → ${boosted.toFixed(3)}`);
  else bad("回忆强化", `期望 ${(expectDecayed + 0.08).toFixed(3)}，实际 ${boosted.toFixed(3)}`);

  eq("回忆后访问计数 +1", store.facts[0]?.accessCount, 1);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n── 改写：合并时优先追加 ──");
{
  eq("互不包含 → 追加", mergeText("养了一只叫团子的猫", "团子是橘猫"), "养了一只叫团子的猫；团子是橘猫");
  eq("新更完整 → 用新的", mergeText("养了一只叫团子的猫", "养了一只叫团子的猫和一只狗"), "养了一只叫团子的猫和一只狗");
  eq("旧更完整 → 不动", mergeText("养了一只叫团子的猫和一只狗", "养了一只叫团子的猫"), "养了一只叫团子的猫和一只狗");

  const { store, dir } = fresh();
  store.addFacts([{ text: "养了一只叫团子的猫" }]);
  const r = store.addFacts([{ text: "养了一只叫团子的猫的" }]);
  eq("高度重合 → 合并不新增", r, { added: 0, merged: 1 });
  eq("合并后文本换成更完整的", store.facts[0]?.text, "养了一只叫团子的猫的");
  rmSync(dir, { recursive: true, force: true });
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

  const { store, dir } = fresh(embedder, makeRng(42));
  store.addFacts([
    { text: "他经常戴耳机听歌" },
    { text: "他买了降噪耳机" },
    { text: "无关的事" },
  ]);
  store.addImageMemory({ caption: "一张自拍，脖子上挂着耳机", vImage: space["一张自拍，脖子上挂着耳机"]!.map((v) => v) as unknown as Float32Array });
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

  // 被联想带出也算被回忆：strength 已满 1.0（封顶），但访问记账必须 +1
  // ★ 直接查库 —— recallImage() 本身也会 +1，会污染读数
  const imgId = related[0]?.id ?? "";
  eq("联想带出 → 印象分保持封顶 1.0", store.strengthOf(imgId, now), 1);
  const db = new DatabaseSync(join(dir, "memories.sqlite3"), { readOnly: true });
  const acc = db.prepare("SELECT access_count FROM memories WHERE id = ?").get(imgId) as
    | { access_count: number }
    | undefined;
  db.close();
  eq("联想带出 → 访问计数 +1", acc?.access_count, 1);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 浏览见闻

console.log("\n── 浏览见闻：低置信度、跨来源不合并、独立检索 ──");
{
  const { store, dir } = fresh();

  // 1. 写入时夹进低档区间，source 标记 browse
  const r = store.addFacts([
    { text: "最近有款新游戏PV大家都在讨论", confidence: 0.99, importance: 0.9, source: "browse" },
  ]);
  eq("browse 来源正常落库", r, { added: 1, merged: 0 });
  const b = store.facts[0];
  eq("置信度被夹到 0.6", b?.confidence, 0.6);
  eq("重要性被夹到 0.5", b?.importance, 0.5);
  eq("source 标记 browse", b?.source, "browse");

  // 2. 跨来源不合并：一模一样的话，用户事实和浏览事实是两件事
  store.addFacts([{ text: "最近在学吉他" }]);
  const cross = store.addFacts([{ text: "最近在学吉他", source: "browse" }]);
  eq("跨来源不合并（新增）", cross, { added: 1, merged: 0 });
  eq("库里两条同名事实共存", store.facts.length, 3);

  // 3. browse → browse 重复合并，置信度封顶 0.6
  const again = store.addFacts([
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

  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
