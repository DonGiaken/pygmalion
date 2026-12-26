/**
 * 网页账号运维脚本（不开放公开注册）。
 *
 *   pnpm account list
 *   pnpm account create-host --username=chen --password=...   # host 已存在时等于重置密码
 *   pnpm account create-guest --username=alice --password=... --display-name=Alice
 *   printf '%s' '密码' | pnpm account set-password --username=alice --password-stdin
 *   pnpm account create-guest --username=alice --password=... --contact-id=guest-...
 *   pnpm account contacts
 *   pnpm account bind-qq --contact-id=guest-... --openid=...
 *   pnpm account set-password --username=alice --password=...
 *   pnpm account check-password --username=alice --password=...  # 只查账号库，不经过网页
 *   pnpm account disable --username=alice
 *   pnpm account enable --username=alice
 *
 * 日常的 guest 开通也可以在 host 登录后的账号接口里做；这里用于首次引导/救急。
 */

import { readFileSync } from "node:fs";

import { ChatLog } from "../modules/shared/chatlog/index.ts";
import { chatlogPath, contactsPath } from "../modules/shared/paths.ts";
import {
  accountForContact,
  bindAccount,
  bindChannelAccount,
  channelAccountContact,
  ensureHostContact,
  getContact,
  getHostContact,
  getWebAccountByContact,
  getWebAccountByUsername,
  listChannelAccounts,
  listContacts,
  listWebAccounts,
  setWebAccountDisabled,
  setWebAccountPassword,
} from "../modules/shared/contacts.ts";
import { hashPassword, revokeSessionsForAccount, verifyPassword } from "../modules/shared/auth.ts";
import { provisionGuestWebAccount, provisionHostWebAccount } from "../modules/shared/web-accounts.ts";

const args = process.argv.slice(2);
const command = args[0] ?? "list";
const arg = (name: string): string | undefined =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/**
 * 密码可以从 --password= 给，也可以用 --password-stdin 从标准输入读。
 * 后者避免 shell 把 `$`、`!` 等字符先展开，导致“我以为设的是这个密码”。
 */
function passwordArg(): string {
  if (args.includes("--password-stdin")) return readFileSync(0, "utf8").replace(/\r?\n$/, "");
  return arg("password") ?? "";
}

const chatlog = ChatLog.open(chatlogPath());

function ensureHost(): void {
  if (getContact("host")) return;
  const participant = chatlog.upsertParticipant({ handle: "chen", displayName: "你", kind: "human" });
  ensureHostContact({ participantId: participant.id, displayName: "你", channel: "web" });
}

if (command === "list") {
  for (const account of listWebAccounts()) {
    const contact = getContact(account.contactId);
    console.log(`${account.role}\t${account.username}\t${account.disabled ? "disabled" : "active"}\t${contact?.displayName ?? ""}`);
  }
} else if (command === "create-host") {
  ensureHost();
  const username = arg("username") ?? "";
  const password = passwordArg();
  const existingHost = getHostContact();
  const existingWeb = existingHost ? getWebAccountByContact(existingHost.id) : null;
  if (existingWeb) {
    // 这个命令以前是幂等的：已有 host 时静默返回旧账号，用户会以为新密码生效了。
    // 现在明确把它当“重置 host 密码”处理；用户名不能通过这个命令改。
    if (username && username !== existingWeb.username) {
      console.error(`host 网页账号已存在：${existingWeb.username}；不能用 --username 改用户名`);
      process.exitCode = 1;
    } else if (!password) {
      console.error(`host 网页账号已存在：${existingWeb.username}；请用 --password=... 更新密码`);
      process.exitCode = 1;
    } else if (password.length < 6) {
      console.error("密码至少 6 位");
      process.exitCode = 1;
    } else {
      setWebAccountPassword(existingWeb.id, hashPassword(password));
      revokeSessionsForAccount(existingWeb.id);
      console.log(`host 已存在，已更新密码：${existingWeb.username}（旧会话已失效）`);
    }
  } else {
    try {
      const account = provisionHostWebAccount({ username, password });
      console.log(`host 账号已创建：${account.username}`);
    } catch (error) {
      console.error((error as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "create-guest") {
  const username = arg("username") ?? "";
  const password = passwordArg();
  const displayName = arg("display-name");
  const contactId = arg("contact-id");
  try {
    const account = provisionGuestWebAccount(chatlog, { username, password, displayName, contactId });
    console.log(`guest 账号已创建：${account.username}，联系人 ${account.contactId}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
} else if (command === "contacts") {
  for (const contact of listContacts()) {
    const web = getWebAccountByContact(contact.id);
    const channels = listChannelAccounts(contact.id).map((a) => `${a.channel}:${a.externalId}`).join(",");
    console.log(`${contact.role}\t${contact.id}\t${contact.displayName}\tweb=${web?.username ?? "-"}\t${channels}`);
  }
} else if (command === "bind-qq") {
  const contactId = arg("contact-id") ?? "";
  const openid = arg("openid") ?? arg("external-id") ?? "";
  const contact = getContact(contactId);
  const existing = openid ? channelAccountContact("qq", openid) : null;
  if (!contact) {
    console.error(`没有这个联系人：${contactId}`);
    process.exitCode = 1;
  } else if (!openid) {
    console.error("缺 --openid");
    process.exitCode = 1;
  } else if (existing && existing.id !== contact.id) {
    console.error(`这个 QQ 已经绑定给另一个联系人：${existing.id}`);
    process.exitCode = 1;
  } else {
    if (!accountForContact(contact.id)) {
      const participant = chatlog.upsertParticipant({ handle: `qq:${openid}`, displayName: contact.displayName, kind: "human" });
      bindAccount(participant.id, contact.id, "qq");
    }
    bindChannelAccount({ channel: "qq", externalId: openid, contactId: contact.id, displayName: contact.displayName });
    console.log(`QQ ${openid} → ${contact.id}`);
  }
} else if (command === "check-password") {
  const username = arg("username") ?? "";
  const password = passwordArg();
  const account = getWebAccountByUsername(username);
  if (!account) {
    console.error(`没有这个账号：${username}（数据库：${contactsPath()}）`);
    process.exitCode = 1;
  } else if (account.disabled) {
    console.error(`账号存在但已禁用：${account.username}（数据库：${contactsPath()}）`);
    process.exitCode = 1;
  } else if (!verifyPassword(password, account.passwordHash)) {
    console.error(`账号存在，但密码不匹配：${account.username}（数据库：${contactsPath()}）`);
    process.exitCode = 1;
  } else {
    console.log(`账号存在，密码正确：${account.username}（数据库：${contactsPath()}）`);
  }
} else if (command === "set-password") {
  const username = arg("username") ?? "";
  const password = passwordArg();
  const account = getWebAccountByUsername(username);
  if (!account) {
    console.error(`没有这个账号：${username}`);
    process.exitCode = 1;
  } else if (password.length < 6) {
    console.error("密码至少 6 位");
    process.exitCode = 1;
  } else {
    setWebAccountPassword(account.id, hashPassword(password));
    revokeSessionsForAccount(account.id);
    console.log(`已改密并让 ${account.username} 的旧会话失效`);
  }
} else if (command === "disable" || command === "enable") {
  const username = arg("username") ?? "";
  const account = getWebAccountByUsername(username);
  if (!account) {
    console.error(`没有这个账号：${username}`);
    process.exitCode = 1;
  } else if (account.role === "host") {
    console.error("host 账号不能在脚本里禁用");
    process.exitCode = 1;
  } else {
    setWebAccountDisabled(account.id, command === "disable");
    if (command === "disable") revokeSessionsForAccount(account.id);
    console.log(`${account.username} → ${command === "disable" ? "disabled" : "active"}`);
  }
} else {
  console.error(`未知命令：${command}`);
  process.exitCode = 1;
}
