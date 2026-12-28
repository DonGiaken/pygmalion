/**
 * 语言模块 —— 双语/多语人格的语言镜像。
 *
 * 识别用 franc-min（Compact Language Detector 官方 JS 移植，见 package.json），
 * 不是自己写"有没有汉字/字母"的土办法：
 * - 汉字/假名做脚本层预判（短文本可靠，法语/西班牙语等拉丁文交给 franc）；
 * - 拉丁短文本（<8 字符）宁可不认——franc 会把 "hi" 认成斯瓦希里语；
 * - 人格包用 ISO 639-1 声明会哪些语言（persona.json `languages`，第一个是主要语言）；
 *   用户语言在她会的列表里 → 镜像；不在 → 用主要语言回复。
 */
import { franc } from "franc-min";

/** ISO 639-3 → ISO 639-1（franc-min 输出 639-3；集中映射，不散落魔法值）。 */
const ISO6393_TO_6391: Record<string, string> = {
  cmn: "zh", eng: "en", jpn: "ja", spa: "es", fra: "fr", deu: "de", rus: "ru", kor: "ko",
  por: "pt", ita: "it", ara: "ar", hin: "hi", nld: "nl", pol: "pl", tur: "tr", vie: "vi",
  tha: "th", ind: "id", ukr: "uk", ces: "cs", swe: "sv", dan: "da", nor: "no", fin: "fi",
  ell: "el", heb: "he", ron: "ro", hun: "hu", bul: "bg", srp: "sr", hrv: "hr", slk: "sk",
  slv: "sl", fas: "fa", urd: "ur", tam: "ta", tel: "te", mar: "mr", ben: "bn", kan: "kn",
  mal: "ml", cat: "ca", eus: "eu", glg: "gl", lit: "lt", lav: "lv", est: "et",
};

/** 语言代码 → 中文名（指令文案用）；表外代码直接显示代码本身。 */
const LANGUAGE_NAMES: Record<string, string> = {
  zh: "中文", en: "英文", ja: "日语", es: "西班牙语", fr: "法语", de: "德语", ru: "俄语",
  ko: "韩语", pt: "葡萄牙语", it: "意大利语", ar: "阿拉伯语", hi: "印地语", nl: "荷兰语",
  pl: "波兰语", tr: "土耳其语", vi: "越南语", th: "泰语", id: "印尼语", uk: "乌克兰语",
  cs: "捷克语", sv: "瑞典语", da: "丹麦语", no: "挪威语", fi: "芬兰语", el: "希腊语",
  he: "希伯来语", ro: "罗马尼亚语", hu: "匈牙利语", bg: "保加利亚语", sr: "塞尔维亚语",
};

export function languageName(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

/** 人格配置声明的可对话语言（ISO 639-1；兼容旧 `language: "zh+en"` 字段）。 */
export function personaLanguages(config: { language?: string; languages?: string[] } | undefined): string[] {
  if (config?.languages && config.languages.length > 0) return config.languages;
  if (config?.language === "zh+en") return ["zh", "en"];
  return ["zh"];
}

/** 用户消息语言（ISO 639-1；识别不出返回 null）。 */
export function detectUserLanguage(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // 脚本层预判（比统计模型可靠，且短文本也成立）：假名 → 日语；纯汉字 → 汉语。
  if (/[\u3040-\u30ff]/.test(trimmed)) return "ja";
  if (/[\u3400-\u9fff]/.test(trimmed)) return "zh";
  // 拉丁等其它文字：统计识别；短文本宁可不认（franc 会把两三个字母认成斯瓦希里语/伊博语）。
  if (trimmed.length < 8) return null;
  const iso3 = franc(trimmed);
  return ISO6393_TO_6391[iso3] ?? null;
}

/** 本轮回复语言：用户语言在她会的列表里 → 镜像；否则 → 主要语言（列表第一个）。 */
export function replyLanguageFor(
  config: { language?: string; languages?: string[] } | undefined,
  userText: string,
): { code: string; name: string } {
  const known = personaLanguages(config);
  const primary = known[0] ?? "zh";
  const detected = detectUserLanguage(userText);
  const code = detected !== null && known.includes(detected) ? detected : primary;
  return { code, name: languageName(code) };
}
