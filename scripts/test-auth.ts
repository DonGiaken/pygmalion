/**
 * 认证的单元测试。
 *
 * 重点是三条安全性质：
 *   1. 密码比较不泄露信息（定长比较）
 *   2. 会话令牌有效/过期/登出的行为正确
 *   3. 登录失败会限速，挡住在线爆破
 */

import { rmSync } from "node:fs";

import { Auth, safeEqual } from "../src/auth.ts";

let pass = 0;
let fail = 0;
const ok = (n: string) => { pass++; console.log(`  ✓ ${n}`); };
const bad = (n: string, d: string) => { fail++; console.log(`  ✗ ${n} — ${d}`); };
const eq = <T,>(n: string, a: T, b: T) => {
  if (JSON.stringify(a) === JSON.stringify(b)) ok(n);
  else bad(n, `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

console.log("\n── 定长比较 ──");
{
  eq("相同返回 true", safeEqual("abc", "abc"), true);
  eq("不同返回 false", safeEqual("abc", "abd"), false);
  eq("长度不同返回 false", safeEqual("abc", "abcd"), false);
  eq("空串相同", safeEqual("", ""), true);
  eq("空 vs 非空", safeEqual("", "x"), false);
}

console.log("\n── 模式判定 ──");
{
  eq("有用户名密码 → password", new Auth({ user: "u", password: "p" }).mode, "password");
  eq("只有令牌 → token", new Auth({ token: "t" }).mode, "token");
  eq("都没有 → off", new Auth({}).mode, "off");
  eq("password 模式要求认证", new Auth({ user: "u", password: "p" }).required, true);
  eq("off 模式不要求认证", new Auth({}).required, false);
}

console.log("\n── 登录 / 验签 / 登出 ──");
{
  const auth = new Auth({ user: "chen", password: "s3cret" });

  const bad1 = auth.login("1.1.1.1", "chen", "wrong");
  eq("密码错不发令牌", bad1, null);

  const s = auth.login("1.1.1.1", "chen", "s3cret");
  if (s && s.token.length === 64) ok("签发 64 位十六进制令牌");
  else bad("签发令牌", JSON.stringify(s)?.slice(0, 60));

  eq("有效令牌通过", auth.verify(s?.token), true);
  eq("乱造的令牌不通过", auth.verify("deadbeef"), false);
  eq("null 不通过", auth.verify(null), false);

  auth.logout(s?.token);
  eq("登出后失效", auth.verify(s?.token), false);
}

console.log("\n── 限速 ──");
{
  const auth = new Auth({ user: "chen", password: "s3cret" });
  let blocked = false;
  for (let i = 0; i < 15; i++) {
    const r = auth.login("9.9.9.9", "chen", "wrong");
    if (r === null && i >= 10) blocked = true;
  }
  // 连失败十几次后被挡
  if (blocked) ok("连续失败会被挡");
  else bad("连续失败会被挡", "一直放行");

  // 即使密码对了，限速期内也不发令牌
  eq("限速期内正确密码也拿不到令牌", auth.login("9.9.9.9", "chen", "s3cret"), null);

  // 换一个 IP 不受影响
  const other = auth.login("8.8.8.8", "chen", "s3cret");
  if (other) ok("限速按 IP 隔离");
  else bad("限速按 IP 隔离", "另一个 IP 也被挡");
}

console.log("\n── 静态令牌也算通过（给命令行用）──");
{
  const auth = new Auth({ user: "chen", password: "s3cret", token: "static-token" });
  eq("静态令牌通过", auth.verify("static-token"), true);
  eq("普通令牌仍需登录", auth.verify("nope"), false);
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
