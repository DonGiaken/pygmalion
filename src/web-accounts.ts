/**
 * 网页登录账号的开通（host 引导 / host 创建 guest）。
 *
 * 不提供公开注册：只有 host 登录后在管理接口里开 guest 账号，或运维在服务器上跑脚本。
 * 网页账号绑定到一个联系人（host 唯一 / guest 多名）；密码只存 scrypt 摘要。
 */

import { hashPassword } from "./auth.ts";
import type { ChatLog } from "./chatlog/index.ts";
import {
  accountForContact,
  bindAccount,
  createWebAccount,
  ensureGuestContact,
  getContact,
  getHostContact,
  getWebAccountByContact,
  getWebAccountByUsername,
  type WebAccount,
} from "./contacts.ts";

const USERNAME = /^[A-Za-z0-9_.-]{2,32}$/;

function validatePassword(password: string): void {
  if (typeof password !== "string" || password.length < 6) {
    throw new Error("密码至少 6 位");
  }
}

/** 首次启动：把 .env 里的一次性 host 凭据写进数据库（只做一次）。 */
export function provisionHostWebAccount(input: { username: string; password: string }): WebAccount {
  const host = getHostContact();
  if (!host) throw new Error("还没有 host 联系人，先启动一次服务或迁移联系人");
  const existing = getWebAccountByContact(host.id);
  if (existing) return existing;
  const username = input.username.trim();
  if (!USERNAME.test(username)) throw new Error("host 用户名需为 2–32 位字母数字/._-");
  if (!input.password) throw new Error("host 密码不能为空");
  if (getWebAccountByUsername(username)) throw new Error(`用户名已被占用：${username}`);
  return createWebAccount({
    username,
    passwordHash: hashPassword(input.password),
    contactId: host.id,
    role: "host",
  });
}

/** host 在后台创建一个 guest 网页账号（同时建立该联系人的第一个聊天账号）。 */
export function provisionGuestWebAccount(chatlog: ChatLog, input: {
  username: string;
  password: string;
  displayName?: string;
  /** 给已存在的 guest 联系人开网页登录（例如先通过 QQ 识别到的人）。 */
  contactId?: string;
}): WebAccount {
  const username = input.username.trim();
  if (!USERNAME.test(username)) throw new Error("用户名需为 2–32 位字母数字/._-");
  validatePassword(input.password);
  if (getWebAccountByUsername(username)) throw new Error(`用户名已存在：${username}`);

  let contact;
  if (input.contactId) {
    contact = getContact(input.contactId);
    if (!contact) throw new Error(`没有这个联系人：${input.contactId}`);
    if (contact.role !== "guest") throw new Error("只能给 guest 联系人创建网页登录");
    if (getWebAccountByContact(contact.id)) throw new Error("这个联系人已经有网页账号了");
    if (!accountForContact(contact.id)) {
      const participant = chatlog.upsertParticipant({
        handle: `web:${username.toLowerCase()}`,
        displayName: input.displayName?.trim().slice(0, 40) || contact.displayName || username,
        kind: "human",
      });
      bindAccount(participant.id, contact.id, "web");
    }
  } else {
    const displayName = input.displayName?.trim().slice(0, 40) || username;
    const participant = chatlog.upsertParticipant({
      handle: `web:${username.toLowerCase()}`,
      displayName,
      kind: "human",
    });
    contact = ensureGuestContact({
      participantId: participant.id,
      displayName,
      channel: "web",
    });
  }
  return createWebAccount({
    username,
    passwordHash: hashPassword(input.password),
    contactId: contact.id,
    role: "guest",
  });
}
