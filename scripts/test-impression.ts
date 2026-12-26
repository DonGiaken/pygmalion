/**
 * 外部见闻的有损印象层：detail 永远为空，不能冒充聊天档案或用户事实。
 * 该独立模块仍是小时级半衰期、.05 裁剪阈值；不要与 MemoryStore 的
 * 天级 stability / .02 归档阈值混用。读取/描述不模拟有效回忆或强化。
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Impression } from "../modules/agent/impression.ts";

if (process.env["PYGMALION_TEST"] !== "1" || process.env["PYGMALION_ENV_FILE"] !== "/dev/null") {
  throw new Error("Run with PYGMALION_TEST=1 PYGMALION_ENV_FILE=/dev/null");
}
const tempBase = realpathSync(tmpdir());
const root = mkdtempSync(join(tempBase, "pyg-impression-"));
process.env["TMPDIR"] = root;
function cleanup(): void {
  const target = resolve(root);
  if (target !== realpathSync(root) || dirname(target) !== tempBase || !basename(target).startsWith("pyg-impression-")) {
    throw new Error(`Refusing unsafe cleanup: ${target}`);
  }
  rmSync(target, { recursive: true, force: true });
}
let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail = "断言不成立") => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} — ${detail}`); }
};
const eq = (name: string, actual: unknown, expected: unknown) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const near = (name: string, actual: number, expected: number) =>
  check(name, Math.abs(actual - expected) < 1e-12, `期望 ${expected}，实际 ${actual}`);

try {
  const {
    addImpression, aggregateMoodDelta, describeImpressions, freshness,
    impressionsPath, loadImpressions, prune, saveImpressions,
  } = await import("../modules/agent/impression.ts");
  const now = new Date("2026-11-24T15:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const fresh: Impression = {
    id: "fresh", what: "刚看到的", who: "评论区", when: now.toISOString(),
    feel: -0.5, intensity: 0.8, decay: "normal", detail: null, source: "bilibili",
  };

  console.log("\n── 存储：原文不混进印象 ──");
  {
    const dir = join(root, "storage");
    const imp = addImpression(dir, {
      what: "网上有人为了小事吵得很凶", who: "评论区", feel: -0.5, intensity: 0.6, source: "bilibili",
      // 运行时额外字段也不能绕过 detail=null 的构造约束。
      ...{ detail: "不该被保存的原文" },
    }, now);
    eq("detail 为 null", imp.detail, null);
    const disk = readFileSync(impressionsPath(dir), "utf8");
    check("原文没有落盘", !disk.includes("不该被保存的原文"));
    eq("实际落盘 detail 为 null", JSON.parse(disk).detail, null);
    const stored = loadImpressions(dir);
    check("读取后 detail 仍为空", stored.every((i) => i.detail === null));
    saveImpressions(dir, [{ ...stored[0]!, detail: "他原话说的是……" as unknown as null }]);
    const reloaded = loadImpressions(dir);
    check("旧盘脏 detail 在读取时被防御性清空", reloaded.every((i) => i.detail === null));
    check("脏原文不会进入描述", !describeImpressions(reloaded, now).includes("他原话说的是"));
    eq("不存在的临时目录返回空列表", loadImpressions(join(root, "missing")), []);
  }

  console.log("\n── 半衰期确为减半而非 e-fold ──");
  {
    for (const [decay, hours] of [["fast", 8], ["normal", 30], ["slow", 96]] as const) {
      for (const feel of [0.5, -0.5]) {
        const imp: Impression = { ...fresh, decay, feel };
        const halfLife = hours * (feel < 0 ? 1.6 : 1);
        near(`${decay}/${feel} 新印象等于 intensity`, freshness(imp, now), imp.intensity);
        near(`${decay}/${feel} 一个半衰期剩一半`, freshness(imp, hoursAgo(-halfLife)), imp.intensity / 2);
        near(`${decay}/${feel} 两个半衰期剩四分之一`, freshness(imp, hoursAgo(-2 * halfLife)), imp.intensity / 4);
      }
    }
    const old: Impression = { ...fresh, id: "old", when: hoursAgo(24 * 30).toISOString() };
    check("越旧越淡", freshness(fresh, now) > freshness(old, now));
    eq("淡到阈值以下被裁掉", prune([fresh, old], now).map((i) => i.id), ["fresh"]);
    const negative: Impression = { ...fresh, feel: -0.8 };
    const positive: Impression = { ...fresh, feel: 0.8 };
    near("相同起点不因为正负改变强度", freshness(negative, now), freshness(positive, now));
    check("负面半衰期更长而非初始强度更高", freshness(negative, hoursAgo(-48)) > freshness(positive, hoursAgo(-48)));
    near("未来时间不反向放大印象", freshness({ ...fresh, when: hoursAgo(-24).toISOString() }, now), fresh.intensity);
    near("非法时间使用有限原始强度", freshness({ ...fresh, when: "invalid" }, now), fresh.intensity);
  }

  console.log("\n── 印象裁剪使用本层权重，不套用事实遗忘阈值 ──");
  {
    const edge: Impression = { ...fresh, id: "edge", intensity: 0.05 };
    const below: Impression = { ...fresh, id: "below", intensity: 0.049 };
    eq("恰好 .05 保留，低于 .05 的新印象也裁剪", prune([edge, below], now).map((i) => i.id), ["edge"]);
    const oldStrong: Impression = { ...fresh, id: "old-strong", decay: "slow", when: hoursAgo(96).toISOString() };
    check("有剩余权重的旧印象仍保留", prune([oldStrong], now).some((i) => i.id === "old-strong"));
    const faded: Impression = { ...fresh, when: hoursAgo(24 * 365).toISOString() };
    eq("完全淡忘不再渲染", describeImpressions([faded], now), "");
    eq("完全淡忘不影响情绪", aggregateMoodDelta([faded], now), 0);
  }

  console.log("\n── 情绪聚合：正负上限都很低 ──");
  {
    const dir = join(root, "negative");
    for (let i = 0; i < 20; i++) {
      addImpression(dir, { what: `负面事件 ${i}`, who: "评论区", feel: -1, intensity: 1, source: "bilibili" }, now);
    }
    const list = loadImpressions(dir);
    const delta = aggregateMoodDelta(list, now);
    check("20 条极负面也压在 −.12 内", delta >= -0.12 && delta < 0, String(delta));
    const positive = aggregateMoodDelta(list.map((i) => ({ ...i, feel: 1 })), now);
    check("20 条极正面也压在 +.12 内", positive <= 0.12 && positive > 0, String(positive));
    eq("没有印象就没有情绪偏移", aggregateMoodDelta([], now), 0);
    near("等强度正负印象相抵", aggregateMoodDelta([{ ...fresh, feel: -0.5 }, { ...fresh, id: "pos", feel: 0.5 }], now), 0);
  }

  console.log("\n── 见闻描述的来源边界与安全条数 ──");
  {
    const dir = join(root, "description");
    addImpression(dir, { what: "网上有人为了很小的事吵得很凶", who: "评论区", feel: -0.5, intensity: 0.7, source: "bilibili" }, now);
    const list = loadImpressions(dir);
    const text = describeImpressions(list, now);
    check("包含印象摘要", text.includes("网上有人为了很小的事吵得很凶"));
    check("无原文的有损印象诚实说明细节不可复述", text.includes("记不清") && text.includes("别装作能复述"));
    check("见闻不当作用户告诉她的事实", text.includes("不是他告诉你的"));
    check("不暴露来源、链接或内部 id", !text.includes("bilibili") && !text.includes("http") && !text.includes(list[0]!.id));
    const many = Array.from({ length: 5 }, (_, i): Impression => ({
      ...fresh, id: `summary-${i}`, what: `摘要编号${i}`, intensity: 0.9 - i * 0.1,
    }));
    eq("默认最多描述三条", describeImpressions(many, now).split("\n").filter((line) => line.startsWith("· ")).length, 3);
    check("优先保留强印象而非全部填入", describeImpressions(many, now).includes("摘要编号0") && !describeImpressions(many, now).includes("摘要编号4"));
    eq("显式 limit 仍可收紧", describeImpressions(many, now, 1).split("\n").filter((line) => line.startsWith("· ")).length, 1);

    const beforeInput = JSON.stringify(list);
    const beforeDisk = readFileSync(impressionsPath(dir), "utf8");
    for (let i = 0; i < 3; i++) {
      describeImpressions(list, now);
      aggregateMoodDelta(list, now);
      prune(list, now);
      loadImpressions(dir);
    }
    eq("读取和描述不修改输入印象", JSON.stringify(list), beforeInput);
    eq("反复描述不重写时间或强化落盘印象", readFileSync(impressionsPath(dir), "utf8"), beforeDisk);
    eq("旧时刻读取不影响之后衰减", freshness(list[0]!, hoursAgo(-48)), freshness(JSON.parse(beforeInput)[0], hoursAgo(-48)));
  }
} finally { cleanup(); }
console.log(`\n════════════════════════════\n  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
