/**
 * 切面分类 —— 把同一个人的消息按"说话状态"分开。
 *
 * 见 docs/mira-spec.md §7：
 *   一个人在不同关系/状态下是不同的形状。把这些平均起来，
 *   会得到一个谁都不是的模糊物。
 *
 * ★ 为什么不用 LLM 分类：
 *   1. 不可解释 —— 用户看不出"为什么这条算情绪切面"
 *   2. 不稳定 —— 同一句话两次可能分到不同类
 *   3. 贵 —— 每条消息一次调用
 *   关键词信号虽然粗糙，但**可读、可复现、可修正**，这对镜子类工具更重要。
 *
 * ★ 已知局限：
 *   关键词分类会把反讽、引用别人的话分错。
 *   所以分类结果必须**可覆盖**（用户能手动改标签），不能是黑箱。
 */

export type Facet = "emotional" | "technical" | "casual";

export const FACET_LABELS: Record<Facet, string> = {
  emotional: "情绪/自述",
  technical: "技术/方案",
  casual: "闲聊/日常",
};

/** 情绪、自我暴露、关系话题 */
const EMOTIONAL = [
  "难受", "撑不住", "撑住", "孤独", "没意思", "活着", "绝望", "喜欢",
  "害怕", "怕", "哭", "崩溃", "委屈", "后悔", "失败", "loser", "lonely",
  "累", "烦", "痛苦", "焦虑", "抑郁", "自我", "存在", "意义", "被拒",
  "不适合", "没用", "讨厌自己", "想死", "难受", "心事", "陪伴", "爱",
  // ★ 英文关键词必须单列：实测语料里一半以上是英文，
  //   只写中文会把整段英文自述全归到"闲聊"（80% 落在那一桶）。
  "lonely", "alone", "sad", "hurt", "afraid", "scared", "cry", "crying",
  "depress", "anxious", "hopeless", "empty", "worthless", "failure", "fail",
  "ashamed", "miss", "tired", "exhausted", "pain", "reject", "love",
  "therapy", "nobody", "no one", "don't want", "give up", "give up",
];

/** 工程、代码、方案、工具 */
const TECHNICAL = [
  "代码", "函数", "部署", "编译", "报错", "bug", "api", "接口", "数据库",
  "模型", "参数", "配置", "测试", "架构", "重构", "提交", "分支", "仓库",
  "端口", "容器", "docker", "依赖", "脚本", "命令行", "终端", "日志",
  "性能", "内存", "磁盘", "网络", "请求", "服务", "前端", "后端", "协议",
  "code", "function", "deploy", "compile", "error", "docker", "server",
  "database", "script", "build", "log", "repo", "branch", "commit",
  "endpoint", "schema", "query", "cache", "queue", "runtime", "sdk",
];

const countHits = (text: string, words: readonly string[]): number => {
  const lower = text.toLowerCase();
  let n = 0;
  for (const w of words) if (lower.includes(w.toLowerCase())) n++;
  return n;
};

/**
 * 分类一条消息。
 *
 * 规则：
 *   - 命中情绪词 ≥ 技术词 且命中 ≥1  → emotional
 *   - 命中技术词 > 情绪词 且命中 ≥1  → technical
 *   - 否则                            → casual
 */
export function classifyFacet(text: string): Facet {
  const emo = countHits(text, EMOTIONAL);
  const tech = countHits(text, TECHNICAL);

  // ★ 结构信号：长消息 + 第一人称 → 偏自述。
  //   很多自述里一个关键词都没有（"I kept thinking about it last night"），
  //   只靠关键词会大量漏判。
  const firstPerson = /我|自己|\bi\b|\bmy\b|\bme\b/i.test(text);
  const longEnough = text.length > 90;

  if (emo === 0 && tech === 0) {
    if (longEnough && firstPerson) return "emotional";
    return "casual";
  }
  if (emo >= tech && emo > 0) return "emotional";
  return "technical";
}

export interface FacetGroup {
  facet: Facet;
  messages: string[];
  /** 每一类命中的关键词，便于解释 */
  evidence: Record<string, number>;
}

/** 按切面分组 */
export function groupByFacet(messages: readonly string[]): FacetGroup[] {
  const groups: Record<Facet, string[]> = { emotional: [], technical: [], casual: [] };

  for (const m of messages) {
    groups[classifyFacet(m)].push(m);
  }

  return (["emotional", "technical", "casual"] as Facet[]).map((facet) => ({
    facet,
    messages: groups[facet],
    evidence: {
      情绪词: groups[facet].filter((m) => countHits(m, EMOTIONAL) > 0).length,
      技术词: groups[facet].filter((m) => countHits(m, TECHNICAL) > 0).length,
    },
  }));
}

/** 判断某个切面的样本量够不够建档案 */
export function facetConfidence(count: number): "insufficient" | "weak" | "ok" | "strong" {
  if (count < 15) return "insufficient";
  if (count < 40) return "weak";
  if (count < 150) return "ok";
  return "strong";
}
