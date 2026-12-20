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

import { logWarn } from "./log.ts";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataRoot } from "./paths.ts";

export interface AuthSession {
  token: string;
  user: string;
  accountId?: string;
  contactId?: string;
  role?: "host" | "guest";
  createdAt: number;
  expiresAt: number;
}

export interface AuthAccount {
  id: string;
  username: string;
  passwordHash: string;
  contactId: string;
  role: "host" | "guest";
  disabled: boolean;
}

export interface AuthAccountSource {
  findByUsername(username: string): AuthAccount | null;
  findById(id: string): AuthAccount | null;
  count(): number;
}

const SESSION_TTL_MS = 30 * 24 * 3_600_000; // 30 天
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX_ATTEMPTS = 10;

function sessionsPath(): string {
  return join(dataRoot(), "auth", "sessions.json");
}

function loadSessions(): AuthSession[] {
  const path = sessionsPath();
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as AuthSession[];
    return Array.isArray(raw) ? raw : [];
  } catch (error) {
    logWarn("auth/loadSessions", error);
    return [];
  }
}

function saveSessions(list: readonly AuthSession[]): void {
  const path = sessionsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(list, null, 2), "utf8");
}

/** 禁用/改密后让该账号的所有会话失效（CLI 与 server 共用）。 */
export function revokeSessionsForAccount(accountId: string): void {
  saveSessions(loadSessions().filter((s) => s.accountId !== accountId));
}

/** 定长比较，不因为前缀相同而提前返回 */
export function safeEqual(a: string, b: string): boolean {
  // 先各自哈希成等长摘要，避免长度差异本身泄露信息
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, "hex");
    if (expected.length === 0) return false;
    const actual = scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch (error) {
    logWarn("auth/verifyPassword", error);
    return false;
  }
}

export class Auth {
  private user: string;
  private password: string;
  private staticToken: string;
  /**
   * 取当前凭据的函数。
   *
   * ★ 为什么不用构造时读到的值：
   *   容器里的环境变量是创建时注入的，改 .env 既要重建容器，
   *   改密码还得停服务。把 .env 挂进容器、每次登录现读，
   *   改密码就是编辑文件 —— 立刻生效，不用重建也不用重启。
   */
  private credentialSource: (() => { user: string; password: string }) | null;
  private accountSource: AuthAccountSource | null;
  /** ip → 失败次数与重置时间 */
  private attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(options: {
    user?: string;
    password?: string;
    token?: string;
    credentials?: () => { user: string; password: string };
    accounts?: AuthAccountSource;
  }) {
    this.user = options.user ?? "";
    this.password = options.password ?? "";
    this.staticToken = options.token ?? "";
    this.credentialSource = options.credentials ?? null;
    this.accountSource = options.accounts ?? null;
  }

  /** 认证模式：有数据库账号时始终是 password（账号可被后台禁用/重置）。 */
  get mode(): "password" | "token" | "off" {
    if (this.accountSource && this.accountSource.count() > 0) return "password";
    if (this.credentialSource || (this.user && this.password)) return "password";
    if (this.staticToken) return "token";
    return "off";
  }

  /** 当前生效的用户名密码（每次都现取） */
  private current(): { user: string; password: string } {
    if (!this.credentialSource) return { user: this.user, password: this.password };
    try {
      const c = this.credentialSource();
      return { user: c.user ?? "", password: c.password ?? "" };
    } catch (error) {
      logWarn("auth/current", error);
      return { user: "", password: "" };
    }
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
  login(ip: string, user: string, password: string): AuthSession | null {
    if (!this.allowAttempt(ip)) return null;
    const dbAccounts = Boolean(this.accountSource && this.accountSource.count() > 0);
    if (dbAccounts) {
      const account = this.accountSource!.findByUsername(user);
      if (!account || account.disabled || !verifyPassword(password, account.passwordHash)) {
        this.recordFailure(ip);
        return null;
      }
      this.clearAttempts(ip);
      const session: AuthSession = {
        token: randomBytes(32).toString("hex"),
        user: account.username,
        accountId: account.id,
        contactId: account.contactId,
        role: account.role,
        createdAt: Date.now(),
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      const list = loadSessions().filter((s) => s.expiresAt > Date.now());
      list.push(session);
      saveSessions(list);
      return session;
    }

    const expected = this.current();
    if (
      !expected.password ||
      !safeEqual(user, expected.user) ||
      !safeEqual(password, expected.password)
    ) {
      this.recordFailure(ip);
      return null;
    }
    this.clearAttempts(ip);

    const session: AuthSession = {
      token: randomBytes(32).toString("hex"),
      user: expected.user,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    const list = loadSessions().filter((s) => s.expiresAt > Date.now());
    list.push(session);
    saveSessions(list);
    return session;
  }

  /** 令牌 → 会话身份；静态令牌返回一个只有 user 的 host 令牌会话。 */
  resolve(token: string | null | undefined): AuthSession | null {
    if (!token) return null;

    // 静态令牌（给命令行 / API 用）也算通过；具体身份由 server 映射为 host。
    if (this.staticToken && safeEqual(token, this.staticToken)) {
      return {
        token,
        user: "token",
        createdAt: Date.now(),
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
    }

    const now = Date.now();
    const hit = loadSessions().find((s) => s.token === token && s.expiresAt > now);
    if (!hit) return null;
    if (this.accountSource && this.accountSource.count() > 0) {
      // 数据库账号时代只认带 accountId 的会话；旧单账号会话需要重新登录。
      if (!hit.accountId) return null;
      const account = this.accountSource.findById(hit.accountId);
      if (!account || account.disabled) return null;
    }
    return hit;
  }

  /** 会话令牌是否有效 */
  verify(token: string | null | undefined): boolean {
    return this.resolve(token) !== null;
  }

  logout(token: string | null | undefined): void {
    if (!token) return;
    saveSessions(loadSessions().filter((s) => s.token !== token));
  }

  /** 禁用/改密后让该账号的所有会话失效。 */
  revokeAccount(accountId: string): void {
    revokeSessionsForAccount(accountId);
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
