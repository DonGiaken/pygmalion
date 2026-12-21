/**
 * Small, deterministic query rewrites for common first-person questions.
 * They are retrieval cues, not answers and not a lexical fallback: the
 * normalized text still goes through the same query embedder and HNSW KNN.
 */
export function normalizeMemoryQuery(text: string): string {
  const t = text.trim();
  if (!t) return t;

  // 身份类：把“我叫啥/我是谁”变成能被语义记忆稳定命中的查询。
  if (/我叫(啥|什么)|我的名字|我是谁|还记得我.*名字/.test(t)) return "用户的姓名";
  if (/我.*(住哪|住在哪|哪里人)|我在哪住/.test(t)) return "用户的住址";
  if (/我.*(喜欢|爱好|偏爱)/.test(t)) return "用户的喜好";
  if (/我.*(多大|年龄|几岁)/.test(t)) return "用户的年龄";
  if (/我.*(工作|职业|做什么的)/.test(t)) return "用户的职业";

  // 动作类：保留时间词，把口语“去哪了”改成更容易匹配事件记忆的“去了哪里”。
  if (/去哪/.test(t)) return t.replace(/去哪(了|里)?/g, "去了哪里");
  if (/干嘛|做什么了/.test(t)) return t.replace(/干嘛/g, "做了什么");
  return t;
}
