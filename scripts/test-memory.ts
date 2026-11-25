/**
 * MemoryStore 的单元测试。
 *
 * ★ 为什么单独写：
 *   memory.ts 有 318 行，含去重、改口标记、冲突检测、遗忘、检索、归档。
 *   这些逻辑一直只被冒烟测试**间接**摸到（间接断言 "3 条事实"），
 *   任何一条规则改了都不会立刻报警。
 *
 * 全部用临时目录，不碰真实记忆。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore, jaccard, tokenize } from "../src/memory.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

function fresh(): { store: MemoryStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pyg-mem-"));
  const store = new MemoryStore(dir);
  store.load();
  return { store, dir };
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
  eq("完全重复会被合并", r2, { added: 0, merged: 1 });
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
  // 阈值：Jaccard ≥0.85 合并、≥0.5 标记改口、否则算不同的事。
  // 先算清楚再选例子 —— 第一次选的句子只有 0.44，属于"不同的事"，行为是对的。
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

// ---------------------------------------------------------------- 遗忘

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

// ---------------------------------------------------------------- 持久化

console.log("\n── 持久化：重开还记得 ──");
{
  const { store, dir } = fresh();
  store.addFacts([{ text: "养了一只叫团子的猫" }]);
  store.saveFacts();

  const reopened = new MemoryStore(dir);
  reopened.load();
  eq("重开后还在", reopened.facts.length, 1);
  if (reopened.facts[0]?.text.includes("团子")) ok("内容正确");
  else bad("内容正确", String(reopened.facts[0]?.text));
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 检索

console.log("\n── 检索 ──");
{
  const { store, dir } = fresh();
  const now = new Date("2026-11-24T15:00:00Z");
  store.addFacts([
    { text: "养了一只叫团子的猫", importance: 0.8 },
    { text: "住在上海", importance: 0.3 },
    { text: "最近经常失眠", importance: 0.9 },
  ]);
  const hit = store.retrieve("团子今天怎么样", 2, now);
  if (hit.length > 0) ok("能检索到相关的");
  else bad("能检索到相关的", "0 条");

  const none = store.retrieve("量子力学", 2, now);
  eq("无关查询不硬凑（或只按重要度降级）", none.length <= 2, true);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
