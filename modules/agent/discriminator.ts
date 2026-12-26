/**
 * L1 归属判别 —— 「这句话来自这个人的概率」。
 *
 * 见 docs/mira-spec.md §5.1：
 *   L1 是粗筛：回答"像不像他"，输出 P(属于本人)。
 *
 * ★ 实现选择：纯 TypeScript 的逻辑回归，不引依赖。
 *   理由：特征只有十几个，样本几百条，用不着模型；
 *   而且权重**可读** —— 能直接告诉用户"你被判定的主要依据是这些"，
 *   这本身就是照镜子的一部分。
 *
 * ★ 已知局限（必须写在报告里）：
 *   负样本用的是"助手写的消息"，不是其他真人。
 *   所以分类器学到的可能是"人 vs 模型"，而不是"他 vs 其他人"。
 *   这个偏差会让它把所有 LLM 生成文本都判低 —— 对 Mira 的评估是致命的，
 *   需要用真人语料替换负样本后重训。
 */

// ---------------------------------------------------------------- 特征

export const FEATURE_NAMES = [
  "长度(log)",
  "句号",
  "问号",
  "逗号",
  "省略号",
  "无标点",
  "感叹号",
  "emoji",
  "拉丁字母",
  "数字",
  "以问号结尾",
  "以语气词结尾",
  "多行",
  "标点密度",
] as const;

export const FEATURE_COUNT = FEATURE_NAMES.length;

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;
const PUNCT_RE = /[。，,！!？?、；;：:.…]/g;

/** 把一条消息转成定长特征向量 */
export function messageFeatures(text: string): number[] {
  const t = text.trim();
  const len = Math.max(1, t.length);
  const punctCount = (t.match(PUNCT_RE) ?? []).length;

  return [
    Math.log1p(len) / 5,
    /[。.]/.test(t) ? 1 : 0,
    /[?？]/.test(t) ? 1 : 0,
    /[，,]/.test(t) ? 1 : 0,
    /[…]{1,}|\.{3,}/.test(t) ? 1 : 0,
    PUNCT_RE.test(t) ? 0 : 1,
    /[!！]/.test(t) ? 1 : 0,
    EMOJI_RE.test(t) ? 1 : 0,
    /[A-Za-z]/.test(t) ? 1 : 0,
    /[0-9]/.test(t) ? 1 : 0,
    /[?？]$/.test(t) ? 1 : 0,
    /[啊吧呢吗了的有哦呀嘛哈诶欸喔]$/.test(t) ? 1 : 0,
    t.includes("\n") ? 1 : 0,
    punctCount / len,
  ];
}

// ---------------------------------------------------------------- 逻辑回归

export interface Standardizer {
  mean: number[];
  std: number[];
}

export function fitStandardizer(rows: readonly number[][]): Standardizer {
  const n = rows.length || 1;
  const dim = rows[0]?.length ?? 0;
  const mean = new Array<number>(dim).fill(0);
  const std = new Array<number>(dim).fill(1);
  if (rows.length === 0) return { mean, std };

  for (const row of rows) {
    for (let j = 0; j < dim; j++) mean[j] = (mean[j] ?? 0) + (row[j] ?? 0) / n;
  }
  for (const row of rows) {
    for (let j = 0; j < dim; j++) {
      const d = (row[j] ?? 0) - (mean[j] ?? 0);
      std[j] = (std[j] ?? 1) + (d * d) / n;
    }
  }
  for (let j = 0; j < dim; j++) {
    const v = (std[j] ?? 1) - 1 / n;
    std[j] = Math.sqrt(v <= 0 ? 1 : v) || 1;
  }
  return { mean, std };
}

export function applyStandardizer(row: readonly number[], s: Standardizer): number[] {
  return row.map((v, j) => ((v - (s.mean[j] ?? 0)) / (s.std[j] ?? 1)));
}

export interface LogisticModel {
  weights: number[];
  bias: number;
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

export function trainLogistic(
  X: readonly number[][],
  y: readonly number[],
  options: { epochs?: number; lr?: number; l2?: number } = {},
): LogisticModel {
  const epochs = options.epochs ?? 800;
  const lr = options.lr ?? 0.25;
  const l2 = options.l2 ?? 0.01;

  const dim = X[0]?.length ?? 0;
  const w = new Array<number>(dim).fill(0);
  let b = 0;
  const n = X.length || 1;

  for (let epoch = 0; epoch < epochs; epoch++) {
    const gradW = new Array<number>(dim).fill(0);
    let gradB = 0;

    for (let i = 0; i < X.length; i++) {
      const row = X[i] ?? [];
      let z = b;
      for (let j = 0; j < dim; j++) z += (w[j] ?? 0) * (row[j] ?? 0);
      const err = sigmoid(z) - (y[i] ?? 0);
      for (let j = 0; j < dim; j++) gradW[j] = (gradW[j] ?? 0) + err * (row[j] ?? 0);
      gradB += err;
    }

    for (let j = 0; j < dim; j++) {
      w[j] = (w[j] ?? 0) - lr * ((gradW[j] ?? 0) / n + l2 * (w[j] ?? 0));
    }
    b -= lr * (gradB / n);
  }

  return { weights: w, bias: b };
}

export function predict(model: LogisticModel, standardizedRow: readonly number[]): number {
  let z = model.bias;
  for (let j = 0; j < standardizedRow.length; j++) {
    z += (model.weights[j] ?? 0) * (standardizedRow[j] ?? 0);
  }
  return sigmoid(z);
}

// ---------------------------------------------------------------- 评估

/** 排序型 AUC（不依赖阈值） */
export function auc(scores: readonly number[], labels: readonly number[]): number {
  const pairs = scores.map((s, i) => ({ s, y: labels[i] ?? 0 }));
  pairs.sort((a, b) => a.s - b.s);

  let rank = 0;
  let posRankSum = 0;
  let pos = 0;
  for (let i = 0; i < pairs.length; i++) {
    rank = i + 1;
    const p = pairs[i];
    if (p && p.y === 1) {
      posRankSum += rank;
      pos++;
    }
  }
  const neg = pairs.length - pos;
  if (pos === 0 || neg === 0) return 0.5;
  return (posRankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

export interface FoldResult {
  auc: number;
  accuracy: number;
}

/** k 折交叉验证（分层） */
export function crossValidate(
  X: readonly number[][],
  y: readonly number[],
  folds = 5,
): FoldResult[] {
  const posIdx = y.map((v, i) => (v === 1 ? i : -1)).filter((i) => i >= 0);
  const negIdx = y.map((v, i) => (v === 0 ? i : -1)).filter((i) => i >= 0);

  const shuffle = <T>(arr: T[]): T[] => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j] as T, arr[i] as T];
    }
    return arr;
  };

  shuffle(posIdx);
  shuffle(negIdx);

  const results: FoldResult[] = [];
  for (let f = 0; f < folds; f++) {
    const testIdx = new Set<number>();
    for (let i = f; i < posIdx.length; i += folds) {
      const idx = posIdx[i];
      if (idx !== undefined) testIdx.add(idx);
    }
    for (let i = f; i < negIdx.length; i += folds) {
      const idx = negIdx[i];
      if (idx !== undefined) testIdx.add(idx);
    }
    if (testIdx.size === 0) continue;

    const trainX: number[][] = [];
    const trainY: number[] = [];
    const testX: number[][] = [];
    const testY: number[] = [];

    for (let i = 0; i < X.length; i++) {
      if (testIdx.has(i)) {
        testX.push(X[i] ?? []);
        testY.push(y[i] ?? 0);
      } else {
        trainX.push(X[i] ?? []);
        trainY.push(y[i] ?? 0);
      }
    }
    if (trainX.length === 0 || testX.length === 0) continue;
    if (new Set(trainY).size < 2) continue;

    const std = fitStandardizer(trainX);
    const model = trainLogistic(trainX.map((r) => applyStandardizer(r, std)), trainY);
    const scores = testX.map((r) => predict(model, applyStandardizer(r, std)));

    let correct = 0;
    for (let i = 0; i < scores.length; i++) {
      const pred = (scores[i] ?? 0) >= 0.5 ? 1 : 0;
      if (pred === (testY[i] ?? 0)) correct++;
    }
    results.push({ auc: auc(scores, testY), accuracy: correct / scores.length });
  }
  return results;
}
