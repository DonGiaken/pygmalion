/**
 * 要素编码编排（docs/feature-image-memory.md §11）：
 *   检测（VISION 通道，包围框）→ sharp 本地裁剪 → 裁片批量 embedding → 即用即弃。
 *
 * ★ 裁片只存在于内存：任何一步失败都只跳过/降级，绝不阻塞发图回合。
 */

import { traceEvent } from "../shared/llm.ts";
import { detectElements, type ElementBox, type VisionConfig } from "./vision.ts";

export interface EncodedElement extends ElementBox {
  /** 裁片的图向量（与全局向量同一语义空间） */
  vec: Float32Array;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** 按归一化框（0–1000）裁一块，最长边缩到 maxSide，输出 PNG base64 */
async function cropRegion(
  b64: string,
  box: [number, number, number, number],
  maxSide = 512,
): Promise<string> {
  // 动态 import：sharp 加载失败（平台不对/镜像没装）时不拖垮整个服务
  const sharp = (await import("sharp")).default;
  const input = Buffer.from(b64, "base64");
  const meta = await sharp(input).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < 1 || height < 1) throw new Error("读不到图像尺寸");

  const left = clamp(Math.round((box[0] / 1000) * width), 0, width - 1);
  const top = clamp(Math.round((box[1] / 1000) * height), 0, height - 1);
  const right = clamp(Math.round((box[2] / 1000) * width), left + 1, width);
  const bottom = clamp(Math.round((box[3] / 1000) * height), top + 1, height);

  const buf = await sharp(input)
    .rotate() // ★ EXIF 方向归一（手机自拍常有旋转标记），否则框会裁歪
    .extract({ left, top, width: right - left, height: bottom - top })
    .resize(maxSide, maxSide, { fit: "inside" })
    .png()
    .toBuffer();
  return buf.toString("base64");
}

/**
 * 一张图 → 编码好的要素（label + box + weight + 裁片向量）。
 * 任何一步失败返回空/部分结果，绝不抛给调用方。
 */
export async function encodeImageElements(
  cfg: VisionConfig,
  b64: string,
  mime: string,
  embedImages: (images: string[]) => Promise<(Float32Array | null)[]>,
): Promise<EncodedElement[]> {
  let detected: ElementBox[] = [];
  try {
    detected = await detectElements(cfg, b64, mime);
  } catch (error) {
    traceEvent("elements-detect-failed", { error: (error as Error).message });
    return [];
  }
  if (detected.length === 0) return [];

  const crops: Array<{ b64: string; el: ElementBox }> = [];
  for (const el of detected) {
    try {
      crops.push({ b64: await cropRegion(b64, el.box), el });
    } catch (error) {
      traceEvent("elements-crop-failed", {
        label: el.label,
        error: (error as Error).message,
      });
    }
  }
  if (crops.length === 0) return [];

  let vecs: (Float32Array | null)[];
  try {
    vecs = await embedImages(crops.map((c) => c.b64));
  } catch (error) {
    traceEvent("elements-embed-failed", { error: (error as Error).message });
    return [];
  }

  const out: EncodedElement[] = [];
  for (let i = 0; i < crops.length; i++) {
    const vec = vecs[i];
    if (vec) out.push({ ...crops[i]!.el, vec });
  }
  traceEvent("elements-encoded", { detected: detected.length, kept: out.length });
  return out;
}
