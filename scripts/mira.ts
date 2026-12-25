/**
 * Mira 统一入口。
 *
 * 十二轮下来脚本散成十几个，过两周自己都记不住哪个干什么。
 * 这里只做分发，不重写任何逻辑 —— 出问题好定位。
 *
 * 用法：
 *   pnpm mira                 # 列出所有命令
 *   pnpm mira <命令> [参数]   # 转给对应脚本
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

interface Command {
  script: string;
  summary: string;
  /** 是否需要传语料路径 */
  needsCorpus?: boolean;
  note?: string;
}

/**
 * ★ 所有经 `pnpm mira` 跑的命令都强制测试模式。
 *
 * 测试模式下 src/paths.ts 会把数据根指到系统临时目录，
 * 所以在物理上碰不到 data/ 里的真实数据 —— 不依赖"我记得用测试目录"。
 *
 * 唯一的例外是下面这几个**本来就要作用于真实数据**的命令，
 * 它们在 TESTS_MAY_TOUCH_REAL 里列出。
 */
const REAL_DATA_COMMANDS = new Set(["memorycheck", "chatlogtest", "import", "build"]);

const COMMANDS: Record<string, Command> = {
  // ── 看自己 ──
  profile: {
    script: "mira-profile.ts",
    summary: "提取你的风格特征（长度/标点/英文比例/高频词）",
    needsCorpus: true,
  },
  facets: {
    script: "mira-facets.ts",
    summary: "按说话状态切分：情绪 / 技术 / 闲聊，看每面长什么样",
    needsCorpus: true,
  },
  chat: {
    script: "mira-chat.ts",
    summary: "和你的残像对话（可加 --half=all --facet=emotional）",
    needsCorpus: true,
  },
  build: {
    script: "mira-build.ts",
    summary: "语料 → 完整 persona（config/behavior/persona/memory，与 virgo 同构）",
    needsCorpus: true,
    note: "默认 dry-run；--yes 真跑（要 LLM）；--id=mira 指定人格 id",
  },

  // ── 量保真 ──
  score: {
    script: "mira-score.ts",
    summary: "分布级偏移打分（确定性；越低越像）",
    needsCorpus: true,
    note: "首次基线 67%，当前 32%",
  },
  floor: {
    script: "mira-floor.ts",
    summary: "噪声地板：你跨时间认出自己的判对率",
    needsCorpus: true,
    note: "实测 60% —— 生成文本低于它才算分不出来",
  },
  l1: {
    script: "mira-l1.ts",
    summary: "L1 归属判别的交叉验证（已知是长度检测器）",
    needsCorpus: true,
    note: "AUC 0.983 是假象，见 docs/mira-spec.md §5.1.1",
  },
  eval: {
    script: "mira-eval.ts",
    summary: "L2 成对判别（已知裁判自洽率仅 50%）",
    needsCorpus: true,
    note: "单条粒度噪声大，结论以 score 为准",
  },

  // ── 量 Virgo ──
  virgo: {
    script: "virgo-humanlike.ts",
    summary: "Virgo 的像人程度（动态范围 + 标点 + 长目标达标率）",
    note: "建议加 PYGMALION_NOW 锚定时间，否则半夜测得只有一半",
  },
  afterthought: {
    script: "virgo-afterthought.ts",
    summary: "余念通道：生成率、溢出率、引文准确性",
  },

  // ── 一起用 ──
  together: {
    script: "together.ts",
    summary: "Virgo 陪着 + Mira 照见（命令行版）",
    needsCorpus: true,
  },

  // ── 自检 ──
  test: {
    script: "../scripts/smoke-test.sh",
    summary: "类型检查 + 隔离记忆/语音回归套件，不用 API key",
    note: "非完整 HTTP E2E；真实数据库用 SurrealDB CLI / Surrealist 手动验证",
  },
  longrun: {
    script: "test-longrun.ts",
    summary: "长跑边界测试（12 项）：2000 轮后状态是否越界、队列是否膨胀",
    note: "抓到过亲密度 17 小时顶满的问题",
  },
  latency: {
    script: "measure-latency.ts",
    summary: "端到端延迟：LLM 调用 vs 模拟延迟，各自占多少",
    note: "实测模拟延迟曾占 70%，且与内容长短无关",
  },
  prompt: {
    script: "test-prompt.ts",
    summary: "上下文组装测试（18 项）：记忆归属 / 条件块 / 空记忆提示",
    note: "含「我失眠」那个真实 bug 的回归守卫",
  },
  social: {
    script: "social-read.ts",
    summary: "让她出去看一圈，留下印象（B 站热门 + 真实评论）",
    note: "加 --dry 只看不存；--source=hackernews 换源",
  },
  import: {
    script: "import-history.ts",
    summary: "一次性迁移旧 memory/history.jsonl 到聊天库",
    note: "默认 dry-run；加 --yes 写入；按同内容+时间窗匹配，稳定 id 幂等",
  },
  memorycheck: {
    script: "check-memory.ts",
    summary: "记忆污染自检：真实人格里有没有混进 mock 测试数据",
    note: "团子/产品经理/上海/失眠 是 mock 的固定假信息",
  },
  tooltest: {
    script: "test-tools.ts",
    summary: "工具层（时间/搜索格式化）16 项",
    note: "联网不测（花钱）；只测纯函数",
  },
  authtest: {
    script: "test-auth.ts",
    summary: "认证（17 项）：定长比较 / 登录签发 / 登出 / 限速 / 静态令牌",
    note: "限速按 IP 隔离，限速期内正确密码也不发令牌",
  },
  pagetest: {
    script: "test-page.mjs",
    summary: "页面脚本运行测试（71 项）：白屏 / 立刻显示 / 按 id 去重 / 会话切换 / 建群拉人 / 新增联系人 / 设置只进当前人格 / seq 游标 / 两间房 / 发图片 / 语音提示",
    note: "用 DOM 桩子真跑一遍页面脚本；不需要浏览器和服务器",
  },
  voicetest: {
    script: "test-voice.ts",
    summary: "语音层（21 项）：参数 / 设计 / 克隆 file_id / 编辑覆盖 / 删除 / 余额提示",
    note: "mock fetch，不联网、不花额度；不读取真实音色样本",
  },
  recalltest: {
    script: "test-recall.ts",
    summary: "翻记录工具（15 项）：查到怎么说 / 查不到不许编",
    note: "最关键的是找不到时说她记不清，而不是编",
  },
  chatlogtest: {
    script: "test-chatlog.ts",
    summary: "聊天记录库单元测试（18 项）：并发不丢 / 搜索 / 软删除 / 导出",
    note: "独立组件，不认识人格与记忆",
  },
  conversationstest: {
    script: "test-conversations.ts",
    summary: "会话列表与群成员（17 项）：成员映射 / 默认群名 / 预览 / 排序",
    note: "只测纯逻辑；谁能看哪个会话由 server 按请求身份决定",
  },
  socialtest: {
    script: "test-social.ts",
    summary: "抓取端单元测试（11 项）：X 解析规则 / 转推排除 / 配置守卫",
    note: "不联网；真去 X 用 pnpm mira social --source=x --dry",
  },
  impression: {
    script: "test-impression.ts",
    summary: "印象层单元测试（11 项）：detail 为空 / 衰减 / 情绪上限",
    note: "外部输入只影响情绪，永不写事实——这条有守卫",
  },
  persona: {
    script: "test-persona.ts",
    summary: "人格模块单元测试（29 项）：确定性 / 分布 / 取值范围 / 底色固定 / 风格分离",
    note: "2026-12 重构为 src/persona/：底色固定文案 + 渲染纯函数",
  },
  memory: {
    script: "test-memory.ts",
    summary: "记忆单元测试（20 项）：去重 / 改口标记 / 遗忘 / 持久化 / 检索",
    note: "318 行的逻辑一直只有间接断言",
  },
  coverage: {
    script: "check-coverage.ts",
    summary: "列出从没在任何测试里出现过的源文件（--changed 只看最近一次提交）",
    note: "不是覆盖率，是「缺单元断言」清单",
  },
  unit: {
    script: "test-mira.ts",
    summary: "Mira 单元测试（43 项，纯函数，秒级，不需要任何 key）",
    note: "风格提取 / 切面 / 照见 / 判别器 / 余念 / 消息整形 / 条数分布",
  },
  check: {
    script: "check-behavior.ts",
    summary: "验证 behavior.json 的概率与实测频率一致",
  },
};

function printHelp(): void {
  console.log("Mira 统一入口\n");
  console.log("用法：pnpm mira <命令> [参数]\n");
  console.log("命令：");
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  for (const [name, cmd] of Object.entries(COMMANDS)) {
    console.log(`  ${name.padEnd(width)}  ${cmd.summary}`);
    if (cmd.note) console.log(`  ${" ".repeat(width)}  ↳ ${cmd.note}`);
  }
  console.log("\n需要语料的命令：第一个参数传 JSONL 路径。");
  console.log("例如：pnpm mira facets mira/corpus.jsonl");
}

function main(): void {
  const [name, ...rest] = process.argv.slice(2);

  // ★ 默认强制测试模式：数据根被指到临时目录，碰不到真实数据。
  //   只有少数**本来就要看真实数据**的命令例外。
  if (!REAL_DATA_COMMANDS.has(name ?? "")) {
    process.env["PYGMALION_TEST"] = "1";
  }

  if (!name || name === "help" || name === "--help" || name === "-h") {
    printHelp();
    return;
  }

  const cmd = COMMANDS[name];
  if (!cmd) {
    console.error(`没有这个命令：${name}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  if (cmd.needsCorpus) {
    const corpusArg = rest.find((a) => !a.startsWith("--"));
    if (!corpusArg) {
      console.error(`${name} 需要语料路径。\n例如：pnpm mira ${name} mira/corpus.jsonl`);
      process.exitCode = 1;
      return;
    }
    // ★ 提前挡住"文件不存在"。
    //   否则会抛一段 Node 堆栈，新用户完全不知道该怎么办。
    const full = resolve(ROOT, corpusArg);
    if (!existsSync(full)) {
      console.error(
        `找不到语料文件：${corpusArg}\n\n` +
          `把一份对话记录放到 mira/corpus.jsonl —— 它是你的私人数据，\n` +
          `已经在 .gitignore 里，不会被提交，也不会被上传到任何地方。\n\n` +
          `支持的格式见 README 的「Mira：你自己的残像」一节。`,
      );
      process.exitCode = 1;
      return;
    }
  }

  const target = join(HERE, cmd.script);

  // ★ --env-file 只在文件存在时才传。
  //   新克隆没有 .env，而 unit / check 这类命令根本不需要 API key ——
  //   硬传会让它们以 "not found" 崩掉（实测 exit code 9）。
  const envArgs = existsSync(join(ROOT, ".env")) ? ["--env-file=.env"] : [];

  // shell 脚本直接交给 bash，不用 node 跑
  const result = target.endsWith(".sh")
    ? spawnSync("bash", [target, ...rest], { stdio: "inherit", cwd: ROOT })
    : spawnSync(
        process.execPath,
        [...envArgs, "--experimental-strip-types", target, ...rest],
        { stdio: "inherit", cwd: ROOT },
      );
  process.exitCode = result.status ?? 1;
}

main();
