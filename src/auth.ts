/**
 * 认证 —— 用户名 / 密码换取会话令牌。
 *
 * ★ 为什么不是"直接贴一个令牌"：
 *   令牌是 32 位随机串，人记不住，只能复制粘贴。
 *   而这是给一个人长期用的东西 —— 每次换设备都要去翻 .env 很蠢。
 *   用户名密码是人能记住的，会话令牌由服务端签发，浏览器存 cookie。
 *
 * ★ 三条安全底线：
 *   1. 密码比较用 timingSafeEqual（别用 === 泄露长度/前缀信息）
 *   2. 会话令牌只在签发时出现一次，之后进 HttpOnly cookie，JS 读不到
 *   3. 登录失败会限速（默认 10 次 / 10 分钟 / IP），挡住在线爆破
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataRoot } from "./paths.ts";

export interface Session {
  token: string;
  user: string;
  createdAt: number;
  expiresAt: number;
}

const SESSION_TTL_MS = 30 * 24 * 3_600_000; // 30 天
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX_ATTEMPTS = 10;

function sessionsPath(): string {
  return join(dataRoot(), "auth", "sessions.json");
}

function loadSessions(): Session[] {
  const path = sessionsPath();
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Session[];
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveSessions(list: readonly Session[]): void {
  const path = sessionsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(list, null, 2), "utf8");
}

/** 定长比较，不因为前缀相同而提前返回 */
export function safeEqual(a: string, b: string): boolean {
  // 先各自哈希成等长摘要，避免长度差异本身泄露信息
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export class Auth {
  readonly mode: "password" | "token" | "off";
  private user: string;
  private password: string;
  private staticToken: string;
  /** ip → 失败次数与重置时间 */
  private attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(options: { user?: string; password?: string; token?: string }) {
    this.user = options.user ?? "";
    this.password = options.password ?? "";
    this.staticToken = options.token ?? "";

    if (this.user && this.password) this.mode = "password";
    else if (this.staticToken) this.mode = "token";
    else this.mode = "off";
  }

  /** 需不需要登录 */
  get required(): boolean {
    return this.mode !== "off";
  }

  /**
   * 校验密码并签发会话。
   *
   * 返回 null 表示失败（凭据错或限速），调用方不要区分这两种情况，
   * 否则等于告诉攻击者"密码对了只是被限速"。
   */
  login(ip: string, user: string, password: string): Session | null {
    if (!this.allowAttempt(ip)) return null;
    if (!safeEqual(user, this.user) || !safeEqual(password, this.password)) {
      this.recordFailure(ip);
      return null;
    }
    this.clearAttempts(ip);

    const session: Session = {
      token: randomBytes(32).toString("hex"),
      user: this.user,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    const list = loadSessions().filter((s) => s.expiresAt > Date.now());
    list.push(session);
    saveSessions(list);
    return session;
  }

  /** 会话令牌是否有效 */
  verify(token: string | null | undefined): boolean {
    if (!token) return false;

    // 静态令牌（给命令行 / API 用）也算通过
    if (this.staticToken && safeEqual(token, this.staticToken)) return true;

    const now = Date.now();
    const list = loadSessions();
    const hit = list.find((s) => s.token === token && s.expiresAt > now);
    return Boolean(hit);
  }

  logout(token: string | null | undefined): void {
    if (!token) return;
    saveSessions(loadSessions().filter((s) => s.token !== token));
  }

  /** 清理过期会话（启动和登录时顺手做） */
  prune(): void {
    const now = Date.now();
    const list = loadSessions();
    const alive = list.filter((s) => s.expiresAt > now);
    if (alive.length !== list.length) saveSessions(alive);
  }

  private allowAttempt(ip: string): boolean {
    const rec = this.attempts.get(ip);
    if (!rec) return true;
    if (Date.now() > rec.resetAt) {
      this.attempts.delete(ip);
      return true;
    }
    return rec.count < LOGIN_MAX_ATTEMPTS;
  }

  private recordFailure(ip: string): void {
    const now = Date.now();
    const rec = this.attempts.get(ip);
    if (!rec || now > rec.resetAt) {
      this.attempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  private clearAttempts(ip: string): void {
    this.attempts.delete(ip);
  }
}
