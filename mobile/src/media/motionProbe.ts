import type { FrameRequest, Grey, VideoInfo } from '@/domain/autoMark';
import type { Square } from '@/domain/techniqueRead';

const PROBE_FRAMES = 16;
const PROBE_SIDE = 64;

/**
 * Lightweight low-resolution probe (<=16 frames @ <=64px long side) used when the local BlazePose model is already
 * cached: checks whether the camera shook AND finds the moving athlete's bounding box so BlazePose can crop straight
 * onto them instead of running a 360-frame coarse pixel pass + 63-tile blind scan.
 */
export function motionProbeRequest(v: VideoInfo, span: { from: number; to: number }): FrameRequest {
  const from = Math.max(0, span.from);
  const to = Math.min(v.frames - 1, span.to);
  const count = Math.max(1, Math.min(PROBE_FRAMES, to - from + 1));
  const frames: number[] = [];
  if (count === 1) {
    frames.push(from);
  } else {
    for (let i = 0; i < count; i++) {
      const f = Math.round(from + ((to - from) * i) / (count - 1));
      if (frames[frames.length - 1] !== f) frames.push(f);
    }
  }
  const scale = Math.min(1, PROBE_SIDE / Math.max(1, v.width, v.height));
  return {
    frames,
    rect: { x: 0, y: 0, w: v.width, h: v.height },
    w: Math.max(1, Math.round(v.width * scale)),
    h: Math.max(1, Math.round(v.height * scale)),
  };
}

export type MotionProbeResult =
  | { status: 'shaky' }
  | { status: 'ok'; crop: Square | null; peakFrames: number[] };

export function analyseMotionProbe(
  v: VideoInfo,
  req: FrameRequest,
  frames: Grey[],
): MotionProbeResult {
  const n0 = frames.length;
  const { w, h } = req;
  if (n0 < 4 || req.frames.length !== n0 || w <= 0 || h <= 0) {
    return { status: 'ok', crop: null, peakFrames: [] };
  }
  const pixels = w * h;
  const bg = new Uint8Array(pixels);
  const col = new Uint8Array(n0);
  const mid = n0 >> 1;
  for (let p = 0; p < pixels; p++) {
    for (let k = 0; k < n0; k++) col[k] = frames[k].data[p];
    col.sort();
    bg[p] = col[mid];
  }

  // Estimate noise floor from median absolute deviation across sampled pixels (capped at 8, matching autoMark).
  const diffs: number[] = [];
  const stepP = Math.max(1, Math.floor(pixels / 256));
  for (let k = 0; k < n0; k++) {
    const d = frames[k].data;
    for (let p = 0; p < pixels; p += stepP) diffs.push(Math.abs(d[p] - bg[p]));
  }
  diffs.sort((a, b) => a - b);
  const mad = diffs[diffs.length >> 1] ?? 0;
  const sigma = mad * 1.4826;
  const thr = Math.max(15, 4 * Math.min(sigma, 8));

  const movedPerFrame = new Uint32Array(n0);
  for (let k = 0; k < n0; k++) {
    const d = frames[k].data;
    let m = 0;
    for (let p = 0; p < pixels; p++) if (Math.abs(d[p] - bg[p]) > thr) m++;
    movedPerFrame[k] = m;
  }

  // Trim outer-third occlusion bookends (e.g. hand tapping record) before judging camera shake.
  let trimFrom = 0;
  let trimTo = n0 - 1;
  const maxBookend = Math.floor(n0 / 3);
  if (movedPerFrame[0] > 0.5 * pixels) {
    let i = 0;
    while (i < maxBookend && movedPerFrame[i] > 0.25 * pixels) i++;
    trimFrom = i;
  }
  if (movedPerFrame[n0 - 1] > 0.5 * pixels) {
    let j = n0 - 1;
    while (j >= n0 - maxBookend && movedPerFrame[j] > 0.25 * pixels) j--;
    trimTo = j;
  }
  const trimmedLen = trimTo - trimFrom + 1;
  if (trimmedLen < 4) return { status: 'shaky' };

  let shakyFrames = 0;
  for (let k = trimFrom; k <= trimTo; k++) if (movedPerFrame[k] > 0.5 * pixels) shakyFrames++;
  if (shakyFrames >= Math.max(2, Math.round(0.06 * trimmedLen))) return { status: 'shaky' };

  // Accumulate active foreground pixels across non-bookend frames.
  const count = new Uint16Array(pixels);
  for (let k = trimFrom; k <= trimTo; k++) {
    const d = frames[k].data;
    for (let p = 0; p < pixels; p++) if (Math.abs(d[p] - bg[p]) > thr) count[p]++;
  }

  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  let activeCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (count[y * w + x] >= 2) {
        activeCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const boxW = maxX - minX + 1;
  const boxH = maxY - minY + 1;
  if (activeCount < 8 || boxH < 4 || boxW > 0.85 * w) {
    return { status: 'ok', crop: null, peakFrames: [] };
  }

  // Map probe bounding box back to video pixels and build a generous square crop around the athlete.
  const sx = v.width / w;
  const sy = v.height / h;
  const vx0 = minX * sx;
  const vy0 = minY * sy;
  const vw = boxW * sx;
  const vh = boxH * sy;
  const cx = vx0 + vw / 2;
  const cy = vy0 + vh / 2;
  const minS = 0.45 * Math.min(v.width, v.height);
  const maxS = Math.max(v.width, v.height);
  const s = Math.min(maxS, Math.max(minS, Math.max(vw, vh) * 1.6));
  const crop: Square = { x: cx - s / 2, y: cy - s / 2, s };

  // Pick up to 3 distinct frames with the strongest foreground motion (preferring well-separated frames).
  const ranked = Array.from({ length: trimmedLen }, (_, i) => trimFrom + i)
    .filter((k) => movedPerFrame[k] > 0)
    .sort((a, b) => movedPerFrame[b] - movedPerFrame[a]);
  const peakFrames: number[] = [];
  for (const k of ranked) {
    const f = req.frames[k];
    if (peakFrames.every((pf) => Math.abs(pf - f) >= Math.max(1, Math.round((req.frames[trimTo] - req.frames[trimFrom]) / 8)))) {
      peakFrames.push(f);
      if (peakFrames.length >= 3) break;
    }
  }
  if (!peakFrames.length) peakFrames.push(req.frames[Math.floor((trimFrom + trimTo) / 2)]);
  return { status: 'ok', crop, peakFrames };
}
