/** Query-planner contract: model output is coerced, never executed as SQL. */
import assert from "node:assert/strict";
import { coerceMemoryQueryPlan, planMemoryQuery } from "../modules/agent/memory-planner.ts";

const raw = coerceMemoryQueryPlan({
  query: "用户的姓名",
  createdFrom: "2026-12-07T00:00:00+08:00",
  createdTo: "2026-12-14T00:00:00+08:00",
  sources: ["user", "inference", "DROP TABLE"],
  reason: "identity question",
}, "原问题");
assert.equal(raw.query, "用户的姓名");
assert.deepEqual(raw.sources, ["user", "inference"]);
assert.equal(raw.createdFrom, Date.parse("2026-12-07T00:00:00+08:00") / 1000);
assert.equal(raw.createdTo, Date.parse("2026-12-14T00:00:00+08:00") / 1000);

const bad = coerceMemoryQueryPlan({
  query: "x", createdFrom: "2026-12-14", createdTo: "2026-12-07",
  sources: ["browse"],
}, "原问题");
assert.equal(bad.createdFrom, undefined);
assert.equal(bad.createdTo, undefined);
assert.deepEqual(bad.sources, ["browse"]);
assert.equal(bad.query, "x");

const oldFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify({
  choices: [{ message: { content: JSON.stringify({
    query: "上上周我去了哪里",
    createdFrom: "2026-12-07T00:00:00+08:00",
    createdTo: "2026-12-14T00:00:00+08:00",
    sources: ["user", "inference"],
  }) } }],
}), { status: 200, headers: { "content-type": "application/json" } });
try {
  const plan = await planMemoryQuery("上上周我去哪了", new Date("2026-12-21T12:00:00+08:00"), {
    baseUrl: "http://planner.invalid", apiKey: "test", model: "test",
  });
  assert.equal(plan.query, "上上周我去了哪里");
  assert.equal(plan.createdFrom, Date.parse("2026-12-07T00:00:00+08:00") / 1000);
  assert.deepEqual(plan.sources, ["user", "inference"]);
} finally {
  globalThis.fetch = oldFetch;
}

const oldFetchWeekend = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify({
  choices: [{ message: { content: JSON.stringify({
    query: "上上周的周末发生了什么",
    createdFrom: "2026-12-05T00:00:00+08:00",
    createdTo: "2026-12-07T00:00:00+08:00",
    sources: ["user", "inference"],
  }) } }],
}), { status: 200, headers: { "content-type": "application/json" } });
try {
  const plan = await planMemoryQuery("就上上周的周末 记得吗", new Date("2026-12-21T12:00:00+08:00"), {
    baseUrl: "http://planner.invalid", apiKey: "test", model: "test",
  });
  assert.equal(plan.query, "上上周的周末发生了什么");
  // The model supplied the weekend before that week; the calendar resolver wins.
  assert.equal(plan.createdFrom, Date.parse("2026-12-12T00:00:00+08:00") / 1000);
  assert.equal(plan.createdTo, Date.parse("2026-12-14T00:00:00+08:00") / 1000);
} finally {
  globalThis.fetch = oldFetchWeekend;
}

const oldFetchFollowup = globalThis.fetch;
let followupRequest: Record<string, unknown> | undefined;
globalThis.fetch = async (_url, init) => {
  followupRequest = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  return new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      query: "上周我去了哪里",
      createdFrom: null,
      createdTo: null,
      sources: ["user", "inference"],
    }) } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
};
try {
  const plan = await planMemoryQuery("再想想呢", new Date("2026-12-21T12:00:00+08:00"), {
    baseUrl: "http://planner.invalid", apiKey: "test", model: "test",
  }, [
    { role: "user", content: "我上周去了哪里" },
    { role: "assistant", content: "不知道" },
    { role: "user", content: "再想想呢" },
  ]);
  assert.equal(plan.query, "上周我去了哪里");
  assert.equal(plan.createdFrom, Date.parse("2026-12-14T00:00:00+08:00") / 1000);
  assert.equal(plan.createdTo, Date.parse("2026-12-21T00:00:00+08:00") / 1000);
  const userMessage = (followupRequest?.["messages"] as Array<{ content: string }> | undefined)?.[1];
  const payload = JSON.parse(userMessage?.content ?? "{}") as { recentMessages?: unknown[] };
  assert.equal(payload.recentMessages?.length, 3);
} finally {
  globalThis.fetch = oldFetchFollowup;
}
console.log("PASS: memory query planner contracts");
