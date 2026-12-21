/** Relative-time and retrieval-query normalization contracts (no services). */
import assert from "node:assert/strict";
import { relativeTimeRange } from "../src/relative-time.ts";
import { normalizeMemoryQuery } from "../src/memory-query.ts";

const now = new Date("2026-12-21T12:00:00+08:00");
const lastLastWeek = relativeTimeRange("上上周我去哪了", now);
assert.ok(lastLastWeek);
assert.equal(new Date(lastLastWeek.from * 1000).toISOString(), "2026-12-06T16:00:00.000Z");
assert.equal(new Date(lastLastWeek.to * 1000).toISOString(), "2026-12-13T16:00:00.000Z");

assert.equal(normalizeMemoryQuery("还记得我叫啥吗"), "用户的姓名");
assert.equal(normalizeMemoryQuery("上上周我去哪了"), "上上周我去了哪里");
assert.equal(normalizeMemoryQuery("我住哪"), "用户的住址");
assert.equal(normalizeMemoryQuery("我今天去了图书馆"), "我今天去了图书馆");

console.log("PASS: relative time and memory query normalization");
