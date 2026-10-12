/** 可复现的伪随机。测试需要确定性，所以单独抽出来。 */

export function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 从环境变量取种子；没设就用时间 */
export function rngFromEnv(envVar = "PYGMALION_SEED"): () => number {
  const raw = process.env[envVar];
  const seed = raw ? Number(raw) : Date.now() % 2 ** 31;
  return makeRng(Number.isFinite(seed) ? seed : 1);
}
