/**
 * Bar velocity from a tracked plate. The tracker reports where the centre of a standard 45 cm plate is in each
 * video frame, stamped with the frame's real media time; the plate's size in the picture is the scale. From that
 * path this finds every concentric phase (bar leaving the bottom until it stands still at the top again) and its
 * mean velocity (MCV), mean propulsive velocity (MPV) and peak velocity.
 *
 * The heights are put on an even time grid and low-passed with a zero-lag Butterworth filter, which gives the
 * velocity and acceleration and finds the reps. Filtering rounds off the moments the bar leaves the bottom and
 * comes to rest at the top, though, and mean velocity is travel ÷ time, so a few frames there are worth several
 * per cent. The two ends are therefore fitted on the unfiltered points instead: around a turnaround the bar's
 * height goes as a power of the time since (or until) it, h = h₀ + k·|t − t₀|ⁿ, whatever the lift.
 */

import { arrayMax, arrayMaxBy } from './array';
import { velocityLoss } from './vbt';

import { localized, tr } from '@/i18n';

/** Diameter of a standard (IWF/IPF) bumper or competition plate, cm. */
export const PLATE_CM = 45;
/** Quick-select plate diameters in cm (standard bumper, smaller 10/15 kg gym plate, light plate). */
export const PLATE_SIZES_CM = [45, 35, 28] as const;
/** Plausible barbell plate diameter range, cm. */
export const PLATE_CM_RANGE: [number, number] = [15, 50];

/** Returns `cm` when finite and within {@link PLATE_CM_RANGE}, otherwise {@link PLATE_CM}. */
export function validPlateCm(cm: number | null | undefined): number {
  return cm != null && Number.isFinite(cm) && cm >= PLATE_CM_RANGE[0] && cm <= PLATE_CM_RANGE[1] ? cm : PLATE_CM;
}

/** One tracked video frame: media time (s), plate centre in video pixels (y grows downwards), match quality 0–1. */
export type TrackSample = { t: number; x: number; y: number; c: number };

/**
 * Why a rep's numbers shouldn't be trusted. `partial`: clearly shorter than the set's other reps. `truncated`: not
 * seen from rest to rest (cut off by the start or end of the clip or by a tracking gap). `unsure`: too many frames
 * inside it missing or matched poorly. `drift`: the plate moved sideways too far for a real bar path, so likely a
 * mis-track or a moving camera.
 */
export type RepFlag = 'partial' | 'truncated' | 'unsure' | 'drift';

export type Rep = {
  /** Real time of the concentric start and end, s. */
  start: number;
  end: number;
  /** Mean concentric velocity, m/s. */
  mv: number;
  /** Mean propulsive velocity: over the concentric phase up to where the bar starts braking harder than gravity, m/s. */
  mpv: number;
  /** Peak velocity, m/s. */
  pv: number;
  /** Vertical bar travel, cm. */
  romCm: number;
  /** Empty for a rep the numbers can be trusted for. */
  flags: RepFlag[];
};

/** A smoothed point of the bar path in real time: height above the first frame (cm, up is positive) and velocity (m/s). */
export type PathPoint = { t: number; h: number; v: number };

export type BarAnalysis = {
  path: PathPoint[];
  reps: Rep[];
  /** Frames per real second the video was sampled at. */
  rate: number;
  /** Share of frames the tracker was unsure of (match below `MIN_CONFIDENCE`). */
  unsure: number;
};

/** Match quality below which a frame is dropped as a likely mis-track. */
export const MIN_CONFIDENCE = 0.5;
/** Low-pass cutoff, Hz: bar movement in lifting stays well under it, pixel jitter mostly lies above. */
const CUTOFF_HZ = 6;
/** The cutoff is lowered to this share of the frame rate for slow video, where 6 Hz would be close to Nyquist. */
const MAX_CUTOFF_SHARE = 0.2;
/**
 * A run of missing or unsure frames longer than this many frame intervals, and than `GAP_S`, splits the path. A
 * phone that drops to half its frame rate in dim light and skips a frame on top leaves 67 ms gaps in a 60 fps video,
 * which interpolate fine: mean velocity is travel ÷ time, and both ends are timed on the frames around them.
 */
const GAP_FRAMES = 3.5;
const GAP_S = 0.1;
/** Standard gravity, m/s². The bar braking harder than this is no longer being pushed. */
const G = 9.81;
/** A reversal of the bar has to move at least this far (cm) to count, so jitter at the top isn't a new rep. */
const REVERSAL_CM = 3;
/** A concentric phase shorter than this (cm) is a walk-out or re-rack, not a rep. */
const MIN_ROM_CM = 10;
/** And shorter than this share of the set's longest rise. */
const MIN_ROM_SHARE = 0.6;
/** A dip in a rise smaller than this share of the climb before it is the bar sinking at a sticking point, not a new rep. */
const SINK_SHARE = 0.25;
/**
 * The ends of a rep are fitted on the points within this share of the rise from the bottom or top… The power law
 * only holds near the turn: for a minimum-jerk lift, h = 10u³ − 15u⁴ + 6u⁵, its leading term 10u³ is already 63 %
 * too high at 15 % of the rise (u = 0.29) and 74 % at 20 % (u = 0.33), and with jitter that pulls both ends inwards.
 */
const ENDS_SHARE = 0.15;
/** …and within this long (s) on either side of the turnaround… */
const ENDS_S = 0.4;
/** …and may move by at most this much (s) from where the filtered velocity put them. */
const MAX_SHIFT_S = 0.15;
/** Speed (m/s) below which the bar is all but still: where it crosses it is a steadier guess at the turn than 0. */
const STILL = 0.03;
/**
 * Fewest frames each end is fitted on, either side of where the filtered velocity put it. The fit has five unknowns:
 * the turn's time and height and the exponent, shared by both sides, and each side's own rate; four frames a side
 * leave it over-determined even when one side sits on a hold. At 15 fps (a 30 fps
 * video at half rate in dim light) the top 15 % of a 0.4 s rep lasts 0.1 s: one or two frames.
 */
const MIN_FIT_FRAMES = 4;
/** Exponents tried for the shape of each end: 2 is constant acceleration, higher is force still building up. */
const END_POWERS = [1.5, 2, 2.5, 3];
/** A rep shorter than this share of the set's typical (median) rep is flagged as partial. */
const PARTIAL_SHARE = 0.8;
/** A rep with fewer than this share of the frames the video has in it tracked confidently is flagged as unsure. */
const MIN_TRACKED_SHARE = 0.8;
/** Sideways travel (cm) during a rep beyond which it's flagged as drift, or this share of its rise if that's larger. */
const DRIFT_CM = 12;
const DRIFT_SHARE = 0.3;

/** Pixels per cm from the plate's diameter in pixels and its physical diameter in cm. */
export function pxPerCm(plateDiameterPx: number, plateCm = PLATE_CM): number {
  return plateDiameterPx / validPlateCm(plateCm);
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Zero-lag 4th-order Butterworth low-pass of evenly spaced values: a 2nd-order section run forwards, then
 * backwards. The ends are padded with the signal reflected about its end point, which keeps its level and slope.
 */
export function lowPass(xs: number[], rate: number, cutoff: number): number[] {
  const n = xs.length;
  if (n < 3 || !Number.isFinite(rate) || rate <= 0 || !Number.isFinite(cutoff) || cutoff <= 0) return [...xs];
  // Two passes cut deeper than one; widen the section so that the pair is still 3 dB down at `cutoff` (Winter).
  const k = Math.tan((Math.PI * cutoff) / 0.802 / rate);
  const norm = 1 / (1 + Math.SQRT2 * k + k * k);
  const b0 = k * k * norm;
  const a1 = 2 * (k * k - 1) * norm;
  const a2 = (1 - Math.SQRT2 * k + k * k) * norm;
  const pad = Math.min(n - 1, Math.ceil((1.5 * rate) / cutoff));
  const ext = new Array<number>(n + 2 * pad);
  let kExt = 0;
  for (let i = pad; i > 0; i--) ext[kExt++] = 2 * xs[0] - xs[i];
  for (let i = 0; i < n; i++) ext[kExt++] = xs[i];
  for (let i = n - 2; i >= n - 1 - pad; i--) ext[kExt++] = 2 * xs[n - 1] - xs[i];
  // Start each pass settled on its first value, so it doesn't ring in from zero.
  const pass = (ys: number[]) => {
    const out = new Array<number>(ys.length);
    let x1 = ys[0], x2 = ys[0], y1 = ys[0], y2 = ys[0];
    for (let i = 0; i < ys.length; i++) {
      const y = b0 * (ys[i] + 2 * x1 + x2) - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = ys[i];
      y2 = y1;
      y1 = y;
      out[i] = y;
    }
    return out;
  };
  return pass(pass(ext).reverse()).reverse().slice(pad, pad + n);
}

/** Alternating lowest and highest points of the path, ignoring wiggles smaller than `REVERSAL_CM`. */
export function turningPoints(path: PathPoint[], reversal = REVERSAL_CM): { i: number; kind: 'low' | 'high' }[] {
  if (path.length === 0) return [];
  const out: { i: number; kind: 'low' | 'high' }[] = [];
  let lo = 0;
  let hi = 0;
  let trend: 'up' | 'down' | null = null;
  for (let i = 1; i < path.length; i++) {
    const h = path[i].h;
    if (trend === null) {
      if (h > path[hi].h) hi = i;
      if (h < path[lo].h) lo = i;
      if (path[hi].h - path[lo].h >= reversal) {
        trend = hi > lo ? 'up' : 'down';
        out.push(trend === 'up' ? { i: lo, kind: 'low' } : { i: hi, kind: 'high' });
      }
    } else if (trend === 'up') {
      if (h > path[hi].h) hi = i;
      else if (path[hi].h - h >= reversal) {
        out.push({ i: hi, kind: 'high' });
        trend = 'down';
        lo = i;
      }
    } else {
      if (h < path[lo].h) lo = i;
      else if (h - path[lo].h >= reversal) {
        out.push({ i: lo, kind: 'low' });
        trend = 'up';
        hi = i;
      }
    }
  }
  if (trend === 'up') out.push({ i: hi, kind: 'high' });
  if (trend === 'down') out.push({ i: lo, kind: 'low' });
  return out;
}

/** A tracked frame in real time: height and sideways position (cm) and which unbroken stretch of tracking it's in. */
type Raw = { t: number; h: number; x: number; seg: number };
/** A point of the filtered path, on the even time grid. */
type Point = PathPoint & { a: number; x: number; seg: number };

/** Linear interpolation of where `key` crosses `level` between points `i` and `i + 1`. */
function crossing(path: Point[], i: number, key: 'v' | 'a', level: number): { t: number; h: number } {
  const p = path[i];
  const q = path[i + 1];
  const f = q[key] === p[key] ? 0 : Math.min(1, Math.max(0, (level - p[key]) / (q[key] - p[key])));
  return { t: p.t + f * (q.t - p.t), h: p.h + f * (q.h - p.h) };
}

/** The filtered path on an even grid at `rate`, each unbroken stretch of frames filtered on its own. */
function filterPath(raw: Raw[], rate: number): Point[] {
  const cutoff = Math.min(CUTOFF_HZ, MAX_CUTOFF_SHARE * rate);
  const dt = 1 / rate;
  const out: Point[] = [];
  for (let from = 0; from < raw.length; ) {
    let to = from;
    while (to + 1 < raw.length && raw[to + 1].seg === raw[from].seg) to++;
    const seg = raw.slice(from, to + 1);
    from = to + 1;
    if (seg.length < 4) continue;
    // Resample linearly onto the grid, so a frame shown late or twice doesn't skew the filter.
    const ts: number[] = [];
    const hs: number[] = [];
    const xs: number[] = [];
    for (let k = 0, j = 0; seg[0].t + k * dt <= seg[seg.length - 1].t + 1e-9; k++) {
      const t = seg[0].t + k * dt;
      while (j + 2 < seg.length && seg[j + 1].t <= t) j++;
      const p = seg[j];
      const q = seg[j + 1];
      const f = Math.min(1, Math.max(0, (t - p.t) / (q.t - p.t)));
      ts.push(t);
      hs.push(p.h + f * (q.h - p.h));
      xs.push(p.x + f * (q.x - p.x));
    }
    if (ts.length < 4) continue;
    const h = lowPass(hs, rate, cutoff);
    const x = lowPass(xs, rate, cutoff);
    const last = h.length - 1;
    for (let i = 0; i <= last; i++) {
      const a = Math.max(1, Math.min(last - 1, i));
      // h is in cm: velocity and acceleration in m/s and m/s².
      const v = (h[Math.min(last, i + 1)] - h[Math.max(0, i - 1)]) / ((Math.min(last, i + 1) - Math.max(0, i - 1)) * dt) / 100;
      const acc = (h[a + 1] - 2 * h[a] + h[a - 1]) / (dt * dt) / 100;
      out.push({ t: ts[i], h: h[i], v, a: acc, x: x[i], seg: seg[0].seg });
    }
  }
  return out;
}

/** First index `i` in sorted `raw` with `raw[i].t >= target`. */
function lowerBoundRaw(raw: Raw[], target: number): number {
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (raw[mid].t < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index `i` in sorted `raw` with `raw[i].t > target`. */
function upperBoundRaw(raw: Raw[], target: number): number {
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (raw[mid].t <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Count of entries in sorted `ts` inside `[lo, hi]`. */
function countInRange(ts: number[], lo: number, hi: number): number {
  let a = 0;
  let b = ts.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (ts[mid] < lo) a = mid + 1;
    else b = mid;
  }
  const start = a;
  b = ts.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (ts[mid] <= hi) a = mid + 1;
    else b = mid;
  }
  return a - start;
}

/**
 * When, between `from` and `to`, the bar turned around, fitted on the tracked frames in [lo, hi] as
 * h = h₀ + kL·(t₀ − t)ⁿ before t₀ and h₀ + kR·(t − t₀)ⁿ after it. `dir` is 1 for the bottom (the bar rises after t₀
 * and was level or falling before it) and −1 for the top. Null without enough frames on both sides.
 */
function fitTurn(raw: Raw[], from: number, to: number, lo: number, hi: number, dir: 1 | -1): { t: number; h: number } | null {
  // Slice [lo, hi] once via binary search before handling dir === -1, avoiding full-video copies.
  const loIdx = lowerBoundRaw(raw, lo);
  const hiIdx = upperBoundRaw(raw, hi);
  const m = hiIdx - loIdx;
  if (m < 4) return null;

  // The top is the bottom run backwards and upside down: reversing the slice keeps `ts` strictly ascending.
  const ts = new Float64Array(m);
  const hs = new Float64Array(m);
  let hSum = 0;
  if (dir === 1) {
    for (let k = 0; k < m; k++) {
      const p = raw[loIdx + k];
      ts[k] = p.t;
      hs[k] = p.h;
      hSum += p.h;
    }
  } else {
    for (let k = 0; k < m; k++) {
      const p = raw[hiIdx - 1 - k];
      ts[k] = -p.t;
      hs[k] = -p.h;
      hSum -= p.h;
    }
  }
  const tFrom = dir === 1 ? from : -to;
  const tTo = dir === 1 ? to : -from;
  if (tFrom > tTo) return null;

  // Center heights around hMean to prevent catastrophic cancellation in SSE when h sits far from 0.
  const hMean = hSum / m;
  const hc = new Float64Array(m);
  let shc = 0;
  for (let k = 0; k < m; k++) {
    const v = hs[k] - hMean;
    hc[k] = v;
    shc += v;
  }
  const hcAvg = shc / m;
  let syy = 0;
  for (let k = 0; k < m; k++) {
    const d = hc[k] - hcAvg;
    syy += d * d;
  }

  // Seconds are scaled to tenths and shifted to tRef so integer-power prefix sums stay well conditioned.
  const tRef = 0.5 * (tFrom + tTo);
  const u = new Float64Array(m);
  const p1 = new Float64Array(m + 1);
  const p2 = new Float64Array(m + 1);
  const p3 = new Float64Array(m + 1);
  const p4 = new Float64Array(m + 1);
  const p5 = new Float64Array(m + 1);
  const p6 = new Float64Array(m + 1);
  const py0 = new Float64Array(m + 1);
  const py1 = new Float64Array(m + 1);
  const py2 = new Float64Array(m + 1);
  const py3 = new Float64Array(m + 1);
  for (let k = 0; k < m; k++) {
    const uk = (ts[k] - tRef) * 10;
    const uk2 = uk * uk;
    const uk3 = uk2 * uk;
    const uk4 = uk2 * uk2;
    const yk = hc[k];
    u[k] = uk;
    p1[k + 1] = p1[k] + uk;
    p2[k + 1] = p2[k] + uk2;
    p3[k + 1] = p3[k] + uk3;
    p4[k + 1] = p4[k] + uk4;
    p5[k + 1] = p5[k] + uk4 * uk;
    p6[k + 1] = p6[k] + uk3 * uk3;
    py0[k + 1] = py0[k] + yk;
    py1[k + 1] = py1[k] + yk * uk;
    py2[k + 1] = py2[k] + yk * uk2;
    py3[k + 1] = py3[k] + yk * uk3;
  }
  const tot1 = p1[m], tot2 = p2[m], tot3 = p3[m], tot4 = p4[m], tot5 = p5[m], tot6 = p6[m];
  const toty0 = py0[m], toty1 = py1[m], toty2 = py2[m], toty3 = py3[m];
  const uFirst = u[0];
  const uLast = u[m - 1];

  const maxSteps = Math.floor((tTo - tFrom) / 0.001) + 3;
  const cap = Math.max(16, maxSteps * END_POWERS.length);
  const fitT = new Float64Array(cap);
  const fitH = new Float64Array(cap);
  const fitErr = new Float64Array(cap);
  let fitCount = 0;
  let least = Infinity;

  const pushFit = (t0: number, sl: number, sr: number, sll: number, srr: number, slh: number, srh: number) => {
    const solve = (useL: boolean) => {
      const dl = useL ? sll - (sl * sl) / m : 1;
      const dr = srr - (sr * sr) / m;
      const cross = useL ? -(sl * sr) / m : 0;
      const yl = useL ? slh - (sl * shc) / m : 0;
      const yr = srh - (sr * shc) / m;
      const det = dl * dr - cross * cross;
      if (Math.abs(det) < 1e-12) return null;
      const kl = (yl * dr - yr * cross) / det;
      const kr = (yr * dl - yl * cross) / det;
      const h0c = (shc - kl * sl - kr * sr) / m;
      const err = Math.max(0, syy - (kl * yl + kr * yr));
      return { h0: hMean + h0c, kl, kr, err };
    };
    let fit = solve(true);
    // The side before the turn may only be level or coming the other way; otherwise fit it as level.
    if (fit && fit.kl < 0) fit = solve(false);
    if (!fit || fit.kr <= 0) return;
    fitT[fitCount] = t0;
    fitH[fitCount] = fit.h0;
    fitErr[fitCount] = fit.err;
    if (fit.err < least) least = fit.err;
    fitCount++;
  };

  // Near a turnaround the bar moves less than the jitter for a while, so several turn times fit about as well.
  // Average them, weighted by how likely each one makes the frames given the jitter, rather than trusting the
  // single best one, which jumps about with the noise.
  let pL = 0;
  for (let t0 = tFrom; t0 <= tTo; t0 += 0.001) {
    while (pL < m && ts[pL] < t0) pL++;
    let pR = pL;
    while (pR < m && ts[pR] <= t0) pR++;
    const after = m - pR;
    if (pL < 2 || after < 2) continue;

    const u0 = (t0 - tRef) * 10;
    const u02 = u0 * u0;
    const u03 = u02 * u0;
    const u04 = u02 * u02;

    // 1) Integer power n = 2: exact O(1) closed-form from prefix/suffix sums (direct on tiny edge tails for full precision).
    let sl2 = 0, sll2 = 0, slh2 = 0, sr2 = 0, srr2 = 0, srh2 = 0;
    if (u0 - uFirst >= 0.5) {
      const l1 = p1[pL], l2 = p2[pL], l3 = p3[pL], l4 = p4[pL];
      const ly0 = py0[pL], ly1 = py1[pL], ly2 = py2[pL];
      sl2 = l2 - 2 * u0 * l1 + u02 * pL;
      sll2 = l4 - 4 * u0 * l3 + 6 * u02 * l2 - 4 * u03 * l1 + u04 * pL;
      slh2 = ly2 - 2 * u0 * ly1 + u02 * ly0;
    } else {
      for (let i = 0; i < pL; i++) {
        const d = u0 - u[i];
        const l = d * d;
        sl2 += l;
        sll2 += l * l;
        slh2 += l * hc[i];
      }
    }
    if (uLast - u0 >= 0.5) {
      const r1 = tot1 - p1[pR], r2 = tot2 - p2[pR], r3 = tot3 - p3[pR], r4 = tot4 - p4[pR];
      const ry0 = toty0 - py0[pR], ry1 = toty1 - py1[pR], ry2 = toty2 - py2[pR];
      sr2 = r2 - 2 * u0 * r1 + u02 * after;
      srr2 = r4 - 4 * u0 * r3 + 6 * u02 * r2 - 4 * u03 * r1 + u04 * after;
      srh2 = ry2 - 2 * u0 * ry1 + u02 * ry0;
    } else {
      for (let i = pR; i < m; i++) {
        const d = u[i] - u0;
        const r = d * d;
        sr2 += r;
        srr2 += r * r;
        srh2 += r * hc[i];
      }
    }
    pushFit(t0, sl2, sr2, sll2, srr2, slh2, srh2);

    // 2) Integer power n = 3: exact O(1) closed-form from prefix/suffix sums (direct on tiny edge tails for full precision).
    let sl3 = 0, sll3 = 0, slh3 = 0, sr3 = 0, srr3 = 0, srh3 = 0;
    const u05 = u04 * u0;
    const u06 = u03 * u03;
    if (u0 - uFirst >= 1) {
      const l1 = p1[pL], l2 = p2[pL], l3 = p3[pL], l4 = p4[pL], l5 = p5[pL], l6 = p6[pL];
      const ly0 = py0[pL], ly1 = py1[pL], ly2 = py2[pL], ly3 = py3[pL];
      sl3 = u03 * pL - 3 * u02 * l1 + 3 * u0 * l2 - l3;
      slh3 = u03 * ly0 - 3 * u02 * ly1 + 3 * u0 * ly2 - ly3;
      sll3 = l6 - 6 * u0 * l5 + 15 * u02 * l4 - 20 * u03 * l3 + 15 * u04 * l2 - 6 * u05 * l1 + u06 * pL;
    } else {
      for (let i = 0; i < pL; i++) {
        const d = u0 - u[i];
        const l = d * d * d;
        sl3 += l;
        sll3 += l * l;
        slh3 += l * hc[i];
      }
    }
    if (uLast - u0 >= 1) {
      const r1 = tot1 - p1[pR], r2 = tot2 - p2[pR], r3 = tot3 - p3[pR], r4 = tot4 - p4[pR], r5 = tot5 - p5[pR], r6 = tot6 - p6[pR];
      const ry0 = toty0 - py0[pR], ry1 = toty1 - py1[pR], ry2 = toty2 - py2[pR], ry3 = toty3 - py3[pR];
      sr3 = r3 - 3 * u0 * r2 + 3 * u02 * r1 - u03 * after;
      srh3 = ry3 - 3 * u0 * ry2 + 3 * u02 * ry1 - u03 * ry0;
      srr3 = r6 - 6 * u0 * r5 + 15 * u02 * r4 - 20 * u03 * r3 + 15 * u04 * r2 - 6 * u05 * r1 + u06 * after;
    } else {
      for (let i = pR; i < m; i++) {
        const d = u[i] - u0;
        const r = d * d * d;
        sr3 += r;
        srr3 += r * r;
        srh3 += r * hc[i];
      }
    }
    pushFit(t0, sl3, sr3, sll3, srr3, slh3, srh3);

    // 3) Half-integer powers n = 1.5 and n = 2.5 evaluated in one shared loop using Math.sqrt (no Math.pow, exact).
    let sl15 = 0, sll15 = 0, slh15 = 0, sl25 = 0, sll25 = 0, slh25 = 0;
    for (let i = 0; i < pL; i++) {
      const d = u0 - u[i];
      const l15 = d * Math.sqrt(d);
      const l25 = l15 * d;
      const yi = hc[i];
      sl15 += l15;
      sll15 += l15 * l15;
      slh15 += l15 * yi;
      sl25 += l25;
      sll25 += l25 * l25;
      slh25 += l25 * yi;
    }
    let sr15 = 0, srr15 = 0, srh15 = 0, sr25 = 0, srr25 = 0, srh25 = 0;
    for (let i = pR; i < m; i++) {
      const d = u[i] - u0;
      const r15 = d * Math.sqrt(d);
      const r25 = r15 * d;
      const yi = hc[i];
      sr15 += r15;
      srr15 += r15 * r15;
      srh15 += r15 * yi;
      sr25 += r25;
      srr25 += r25 * r25;
      srh25 += r25 * yi;
    }
    pushFit(t0, sl15, sr15, sll15, srr15, slh15, srh15);
    pushFit(t0, sl25, sr25, sll25, srr25, slh25, srh25);
  }

  if (fitCount === 0) return null;
  const variance = Math.max(least / Math.max(1, m - 4), 1e-6);
  const inv2Var = 1 / (2 * variance);
  let w = 0;
  let t = 0;
  let h = 0;
  for (let i = 0; i < fitCount; i++) {
    const wi = Math.exp(-(fitErr[i] - least) * inv2Var);
    w += wi;
    t += wi * fitT[i];
    h += wi * fitH[i];
  }
  const outT = t / w;
  const outH = h / w;
  return dir === 1 ? { t: outT, h: outH } : { t: -outT, h: -outH };
}

/**
 * The concentric phase between a low and the next high: from where the bar last had no upward velocity near the
 * bottom to where it first has none again near the top, both refined by `fitTurn`. Null if it can't be timed.
 */
function measureRep(raw: Raw[], frames: number[], path: Point[], low: number, high: number): Rep | null {
  const bottom = path[low].h;
  const rise = path[high].h - bottom;
  let a = low;
  while (a < high && path[a].h < bottom + 0.1 * rise) a++;
  let b = a;
  while (b < high && path[b].h < bottom + 0.9 * rise) b++;
  // Walk out from the bottom and top tenths to where the filtered velocity is zero, staying in one tracked stretch.
  // Running into the edge of the stretch instead means the bar was never seen standing still there.
  const inA = (i: number) => i >= 0 && path[i].seg === path[a].seg;
  const inB = (i: number) => i < path.length && path[i].seg === path[b].seg;
  let s = a;
  while (inA(s - 1) && path[s - 1].v > 0) s--;
  let e = b;
  while (inB(e + 1) && path[e].v > 0) e++;
  // Seen from rest to rest: one unbroken stretch, with frames before the start and after the end.
  const truncated = path[a].seg !== path[b].seg || !inA(s - 2) || path[e].v > 0 || !inB(e + 1);
  let start = inA(s - 1) ? crossing(path, s - 1, 'v', 0) : { t: path[s].t, h: path[s].h };
  let end = path[e].v <= 0 && e > b ? crossing(path, e - 1, 'v', 0) : { t: path[e].t, h: path[e].h };
  const seg = path[a].seg;

  if (!truncated) {
    // Where the filtered velocity crosses zero wanders with the jitter while the bar is nearly still, and can
    // land well off the real turn; where it crosses a slow speed doesn't. The turn is looked for around both.
    let sv = a;
    while (sv > s && path[sv - 1].v > STILL) sv--;
    let ev = b;
    while (ev < e && path[ev].v > STILL) ev++;
    const slowStart = sv > s ? crossing(path, sv - 1, 'v', STILL).t : start.t;
    const slowEnd = ev < e && ev > b ? crossing(path, ev - 1, 'v', STILL).t : end.t;
    // The frames each end is fitted on: those within ENDS_SHARE of the rise from it and ENDS_S of either guess.
    const band = ENDS_SHARE * rise;
    const edge = (from: number, step: 1 | -1, past: (h: number) => boolean) => {
      let i = from;
      while (i + step >= 0 && i + step < path.length && path[i + step].seg === seg && !past(path[i + step].h) && Math.abs(path[i + step].t - path[from].t) <= ENDS_S) i += step;
      return path[i].t;
    };
    const segRaw = raw.filter((p) => p.seg === seg);
    // A fast rep filmed at a low frame rate has only a frame or two in the band, too few to fit; take at least
    // MIN_FIT_FRAMES frames on either side of the guess.
    const nth = (t: number, step: 1 | -1) => {
      if (step > 0) {
        const idx = upperBoundRaw(segRaw, t);
        if (idx >= segRaw.length) return t;
        return segRaw[Math.min(segRaw.length - 1, idx + MIN_FIT_FRAMES - 1)].t;
      }
      const idx = lowerBoundRaw(segRaw, t) - 1;
      if (idx < 0) return t;
      return segRaw[Math.max(0, idx - (MIN_FIT_FRAMES - 1))].t;
    };
    const fs = fitTurn(segRaw, Math.min(start.t, slowStart) - MAX_SHIFT_S, slowStart + MAX_SHIFT_S, Math.min(edge(s, -1, (h) => h > start.h + band), nth(Math.min(start.t, slowStart), -1)), Math.max(edge(sv, 1, (h) => h > start.h + band), nth(slowStart, 1)), 1);
    const fe = fitTurn(segRaw, slowEnd - MAX_SHIFT_S, Math.max(end.t, slowEnd) + MAX_SHIFT_S, Math.min(edge(ev, -1, (h) => h < end.h - band), nth(slowEnd, -1)), Math.max(edge(e, 1, (h) => h < end.h - band), nth(Math.max(end.t, slowEnd), 1)), -1);
    if (fs && fs.t < path[b].t) start = fs;
    if (fe && fe.t > path[a].t) end = fe;
  }

  const time = end.t - start.t;
  const romCm = end.h - start.h;
  if (time <= 0 || romCm <= 0) return null;
  const mv = romCm / 100 / time;
  let peak = s;
  for (let i = s; i <= e; i++) if (path[i].v > path[peak].v) peak = i;
  // Propulsive phase: until the bar first brakes harder than gravity after its fastest point.
  let mpv = mv;
  for (let i = peak; i < e; i++) {
    if (path[i + 1].a < -G) {
      const p = crossing(path, i, 'a', -G);
      if (p.t > start.t && p.t < end.t) mpv = (p.h - start.h) / 100 / (p.t - start.t);
      break;
    }
  }

  const flags: RepFlag[] = [];
  if (truncated) flags.push('truncated');
  // Frames the camera never recorded are not the tracker's doing; a long run of them already split the path.
  const tracked = upperBoundRaw(raw, end.t) - lowerBoundRaw(raw, start.t);
  const shown = countInRange(frames, start.t, end.t);
  // Allow a frame for where the ends fall between frames.
  if (tracked < MIN_TRACKED_SHARE * shown - 1) flags.push('unsure');
  let minX = Infinity;
  let maxX = -Infinity;
  for (let i = s; i <= e; i++) {
    const x = path[i].x;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
  }
  if (maxX - minX > Math.max(DRIFT_CM, DRIFT_SHARE * romCm)) flags.push('drift');
  return { start: start.t, end: end.t, mv, mpv, pv: path[peak].v, romCm, flags };
}

/**
 * Reps in a tracked set. `timeScale` turns media time into real time: 1 for normal video, file fps ÷ capture fps
 * for slow motion played back at a lower rate. `plateCm` is the tracked plate's physical diameter (default 45 cm).
 */
export function analyseBarPath(samples: TrackSample[], plateDiameterPx: number, timeScale = 1, plateCm = PLATE_CM): BarAnalysis {
  const scale = pxPerCm(plateDiameterPx, plateCm);
  // Real time, oldest first, one sample per frame.
  const frames = [...samples].sort((p, q) => p.t - q.t).filter((s, i, all) => i === 0 || s.t > all[i - 1].t);
  const unsure = frames.length ? frames.filter((s) => s.c < MIN_CONFIDENCE).length / frames.length : 0;
  // The frame rate from every frame, not just the confident ones: a dropped frame isn't a slower camera.
  const step = median(frames.slice(1).map((s, i) => (s.t - frames[i].t) * timeScale));
  const rate = step > 0 ? 1 / step : 0;
  const good = frames.filter((s) => s.c >= MIN_CONFIDENCE);
  if (good.length < 5 || scale <= 0 || rate <= 0) return { path: [], reps: [], rate, unsure };

  const { x: x0, y: y0 } = good[0];
  const raw: Raw[] = [];
  for (const s of good) {
    const t = s.t * timeScale;
    const prev = raw[raw.length - 1];
    const seg = !prev ? 0 : t - prev.t > Math.max(GAP_FRAMES * step, GAP_S) ? prev.seg + 1 : prev.seg;
    raw.push({ t, h: (y0 - s.y) / scale, x: (s.x - x0) / scale, seg });
  }
  const grid = filterPath(raw, rate);
  const path = grid.map(({ t, h, v }) => ({ t, h, v }));

  const turns = turningPoints(path);
  let rises: { low: number; high: number }[] = [];
  for (let k = 0; k + 1 < turns.length; k++) {
    if (turns[k].kind === 'low' && turns[k + 1].kind === 'high') rises.push({ low: turns[k].i, high: turns[k + 1].i });
  }
  // A bar that sinks a little at a sticking point and then grinds on to lockout is still one rep.
  const height = (i: number) => grid[i].h;
  const mergedRises: { low: number; high: number }[] = [];
  for (const r of rises) {
    const prev = mergedRises[mergedRises.length - 1];
    const climb = prev ? height(prev.high) - height(prev.low) : 0;
    if (prev && height(prev.high) - height(r.low) < SINK_SHARE * climb && height(r.low) > height(prev.low) && height(r.high) > height(prev.high)) {
      prev.high = r.high;
    } else {
      mergedRises.push({ ...r });
    }
  }
  rises = mergedRises;
  const longest = Math.max(0, arrayMaxBy(rises, (r) => height(r.high) - height(r.low)));
  const minRise = Math.max(MIN_ROM_CM, MIN_ROM_SHARE * longest);
  const shown = frames.map((s) => s.t * timeScale);
  const reps = rises.filter((r) => height(r.high) - height(r.low) >= minRise).flatMap((r) => measureRep(raw, shown, grid, r.low, r.high) ?? []);

  // Partial: clearly shorter than the set's typical rep, judged on the reps that were seen whole.
  const whole = reps.filter((r) => !r.flags.includes('truncated')).map((r) => r.romCm);
  if (whole.length >= 2) {
    const typical = median(whole);
    for (const r of reps) if (r.romCm < PARTIAL_SHARE * typical) r.flags.push('partial');
  }
  return { path, reps, rate, unsure };
}

export type SetSummary = { best: number; first: number; last: number; loss: number; count: number };

/** The set at a glance: its fastest rep (the value logged), first and last, and how much the last one slowed. */
export function summariseReps(mvs: number[]): SetSummary | null {
  if (mvs.length === 0) return null;
  const best = arrayMax(mvs);
  const last = mvs[mvs.length - 1];
  return { best, first: mvs[0], last, loss: best > 0 ? Math.max(0, (best - last) / best) : 0, count: mvs.length };
}

/** Why a flagged rep was left out, as the athlete reads it under the rep. */
export const REP_FLAG_REASONS: Record<RepFlag, string> = localized({
  truncated: '没拍全：视频在这一次中间开始或结束，或者中途跟丢了杠铃片',
  partial: '行程明显比这组其他几次短，可能没蹲到底或没站直',
  unsure: '这一次有不少画面没认准杠铃片',
  drift: '杠铃片左右移动太多，可能跟错了东西或手机动了',
});

/** A rep counts towards the logged set unless something about it was flagged; the athlete can still put it back. */
export function countsByDefault(r: Rep): boolean {
  return r.flags.length === 0;
}

export type TrackedSet = {
  kept: Rep[];
  summary: SetSummary;
  /** The fastest kept rep: its velocity is the one logged. */
  best: Rep;
  /** Highest peak velocity of the kept reps, m/s. */
  peakV: number;
  /** Each rep's velocity loss against the fastest kept rep, in the order given; 0 for a rep left out. */
  loss: number[];
};

/** What gets logged for a tracked set from the reps the athlete kept (`included[i]` for `reps[i]`). Null if none. */
export function trackedSet(reps: Rep[], included: boolean[]): TrackedSet | null {
  const kept = reps.filter((_, i) => included[i]);
  const summary = summariseReps(kept.map((r) => r.mv));
  if (!summary) return null;
  const best = kept.reduce((a, b) => (b.mv > a.mv ? b : a));
  return {
    kept,
    summary,
    best,
    peakV: arrayMaxBy(kept, (r) => r.pv),
    loss: reps.map((r, i) => (included[i] ? velocityLoss(summary.best, r.mv) : 0)),
  };
}

/** Highest file frame rate that can be an iPhone slow-motion export (those are saved at 30 fps). */
const SLOW_MO_FILE_FPS = 30;

/**
 * Real seconds per media second. Only a file of at most 30 fps can be slow motion (`captureFps` as chosen by the
 * athlete); for anything else, or a file whose rate is unknown, media time is real time, whatever was chosen.
 */
export function trackTimeScale(fileFps: number | null, captureFps: number | null): number {
  if (!fileFps || fileFps > SLOW_MO_FILE_FPS || !captureFps || captureFps <= fileFps) return 1;
  return fileFps / captureFps;
}

/** Problems with a tracked set worth telling the athlete before they trust the numbers. */
export function trackWarnings(a: BarAnalysis): string[] {
  const out: string[] = [];
  if (a.reps.every((r) => r.flags.length > 0)) out.push(tr('没有找到完整的一次向心：确认杠铃片整个行程都在画面里，圈套准杠铃片后重新分析。'));
  if (a.unsure > 0.15) out.push(tr('有 {unsure}% 的画面没认准杠铃片，结果可能不准：光线暗、杠铃片被挡住或手机晃动都会这样。', { unsure: Math.round(a.unsure * 100) }));
  if (a.rate > 0 && a.rate < 50) out.push(tr('视频只有约 {rate} fps，速度误差会变大。相机设置里把录制视频改成 60 fps 再拍。', { rate: Math.round(a.rate) }));
  return out;
}

export type OverlayPhase = 'idle' | 'ecc' | 'con';

export type OverlayRep = {
  /** 1-based sequence number among kept reps. */
  index: number;
  /** Media time (s) when descent starts (equals `start` for lifts starting from rest at the bottom). */
  eccStart: number;
  /** Media time (s) of concentric start and end. */
  start: number;
  end: number;
  mv: number;
  mpv: number;
  pv: number;
  romCm: number;
  /** Velocity loss vs the fastest kept rep, 0–1. */
  loss: number;
};

export type OverlayPoint = {
  /** Media time (s). */
  t: number;
  /** Smoothed plate centre in video pixels. */
  x: number;
  y: number;
  /** Instantaneous vertical velocity (m/s, positive upward). */
  v: number;
  /** Which phase this point belongs to. */
  phase: OverlayPhase;
  /** 0-based index into `overlay.reps`, or -1 when between reps. */
  rep: number;
};

export type BarOverlay = {
  trimStart: number;
  trimEnd: number;
  diameter: number;
  plateCm: number;
  timeScale: number;
  maxV: number;
  reps: OverlayRep[];
  points: OverlayPoint[];
};

const TRIM_LEAD_S = 0.6;
const TRIM_TAIL_S = 0.8;
const MAX_ECC_LOOKBACK_S = 3.5;

function sampleVelocity(path: PathPoint[], tReal: number): number {
  if (path.length === 0) return 0;
  if (tReal <= path[0].t) return path[0].v;
  if (tReal >= path[path.length - 1].t) return path[path.length - 1].v;
  let lo = 0;
  let hi = path.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path[mid].t <= tReal) lo = mid;
    else hi = mid;
  }
  const a = path[lo];
  const b = path[hi];
  const f = b.t > a.t ? (tReal - a.t) / (b.t - a.t) : 0;
  return a.v + f * (b.v - a.v);
}

/** Finds where the eccentric descent into `rep` started (real seconds), or `rep.start` when there was no descent. */
function eccentricStart(path: PathPoint[], rep: Rep, floorT: number): number {
  if (path.length < 3) return rep.start;
  const minT = Math.max(floorT, rep.start - MAX_ECC_LOOKBACK_S);
  let endIdx = path.findIndex((p) => p.t >= rep.start);
  if (endIdx < 0) endIdx = path.length - 1;
  const bottomH = path[endIdx].h;
  let hiIdx = endIdx;
  for (let i = endIdx - 1; i >= 0 && path[i].t >= minT; i--) {
    if (path[i].h > path[hiIdx].h) hiIdx = i;
  }
  if (path[hiIdx].h - bottomH < Math.max(8, 0.4 * rep.romCm)) return rep.start;
  // Walk forward from the pre-rep high until the bar starts descending clearly.
  let startIdx = hiIdx;
  while (startIdx < endIdx && path[startIdx].v > -STILL && path[hiIdx].h - path[startIdx].h < 1.5) startIdx++;
  return path[Math.max(hiIdx, startIdx - 1)].t;
}

/**
 * Builds the 2D bar-path overlay timeline for video replay and export: trims dead air before/after the active set,
 * splits each kept rep into eccentric and concentric phases, smooths pixel coordinates and attaches vertical speed.
 */
export function buildBarOverlay(
  samples: TrackSample[],
  diameter: number,
  analysis: BarAnalysis,
  included: boolean[],
  timeScale = 1,
  plateCm = PLATE_CM,
): BarOverlay {
  const ts = timeScale > 0 ? timeScale : 1;
  const cm = validPlateCm(plateCm);
  const sorted = [...samples].sort((p, q) => p.t - q.t).filter((s, i, all) => i === 0 || s.t > all[i - 1].t);
  const good = sorted.filter((s) => s.c >= MIN_CONFIDENCE);
  const firstT = sorted[0]?.t ?? 0;
  const lastT = sorted[sorted.length - 1]?.t ?? 0;

  const keptReps = analysis.reps.filter((_, i) => included[i]);
  const bestMv = keptReps.length ? arrayMaxBy(keptReps, (r) => r.mv) : 0;

  const reps: OverlayRep[] = [];
  let prevEndReal = -Infinity;
  keptReps.forEach((r, idx) => {
    const eccReal = eccentricStart(analysis.path, r, prevEndReal);
    prevEndReal = r.end;
    reps.push({
      index: idx + 1,
      eccStart: eccReal / ts,
      start: r.start / ts,
      end: r.end / ts,
      mv: r.mv,
      mpv: r.mpv,
      pv: r.pv,
      romCm: r.romCm,
      loss: bestMv > 0 ? velocityLoss(bestMv, r.mv) : 0,
    });
  });

  const trimStart = reps.length ? Math.max(firstT, reps[0].eccStart - TRIM_LEAD_S / ts) : firstT;
  const trimEnd = reps.length ? Math.min(lastT, reps[reps.length - 1].end + TRIM_TAIL_S / ts) : lastT;

  const windowGood = good.filter((s) => s.t >= trimStart - 0.1 / ts && s.t <= trimEnd + 0.1 / ts);
  let xs = windowGood.map((s) => s.x);
  let ys = windowGood.map((s) => s.y);
  if (windowGood.length >= 5 && analysis.rate > 0) {
    const cutoff = Math.min(CUTOFF_HZ, MAX_CUTOFF_SHARE * analysis.rate);
    xs = lowPass(xs, analysis.rate, cutoff);
    ys = lowPass(ys, analysis.rate, cutoff);
  }

  const points: OverlayPoint[] = windowGood.map((s, i) => {
    let phase: OverlayPhase = 'idle';
    let rep = -1;
    for (let r = 0; r < reps.length; r++) {
      const k = reps[r];
      if (s.t >= k.start && s.t <= k.end) {
        phase = 'con';
        rep = r;
        break;
      }
      if (s.t >= k.eccStart && s.t < k.start) {
        phase = 'ecc';
        rep = r;
        break;
      }
    }
    return {
      t: Math.round(s.t * 10000) / 10000,
      x: Math.round(xs[i] * 10) / 10,
      y: Math.round(ys[i] * 10) / 10,
      v: Math.round(sampleVelocity(analysis.path, s.t * ts) * 1000) / 1000,
      phase,
      rep,
    };
  });

  let maxV = 0.5;
  for (const r of reps) if (r.pv > maxV) maxV = r.pv;
  for (const p of points) if (p.phase === 'con' && p.v > maxV) maxV = p.v;
  return { trimStart, trimEnd, diameter, plateCm: cm, timeScale: ts, maxV, reps, points };
}

/** Compact JSON form of a tracked set persisted in `trial.detail.track` so saved sets can be replayed and exported later. */
export type PackedTrack = {
  /** Plate vertical diameter in video pixels. */
  d: number;
  /** Physical plate diameter in cm. */
  cm: number;
  /** Media-to-real time scale. */
  ts: number;
  /** File frame rate when tracked. */
  fps: number;
  /** 1/0 flags matching the kept reps of `analyseBarPath`. */
  inc: number[];
  /** Quantised samples: [t * 1e6 (us), x * 100, y * 100, c * 1000]. */
  s: [number, number, number, number][];
};

export type UnpackedTrack = {
  samples: TrackSample[];
  diameter: number;
  plateCm: number;
  timeScale: number;
  fps: number;
  included: boolean[];
};

export function packTrack(o: UnpackedTrack): PackedTrack {
  return {
    d: Math.round(o.diameter * 100) / 100,
    cm: validPlateCm(o.plateCm),
    ts: o.timeScale > 0 ? o.timeScale : 1,
    fps: o.fps > 0 ? Math.round(o.fps) : 30,
    inc: o.included.map((v) => (v ? 1 : 0)),
    s: o.samples.map((p) => [Math.round(p.t * 1e6), Math.round(p.x * 100), Math.round(p.y * 100), Math.round(Math.max(0, Math.min(1, p.c)) * 1000)]),
  };
}

export function unpackTrack(raw: unknown): UnpackedTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<PackedTrack>;
  if (typeof r.d !== 'number' || !(r.d > 0) || !Array.isArray(r.s) || r.s.length < 2) return null;
  const samples: TrackSample[] = [];
  for (const row of r.s) {
    if (!Array.isArray(row) || row.length < 4) return null;
    const [tUs, x100, y100, c1000] = row;
    if (![tUs, x100, y100, c1000].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    samples.push({ t: tUs / 1e6, x: x100 / 100, y: y100 / 100, c: c1000 / 1000 });
  }
  return {
    samples,
    diameter: r.d,
    plateCm: validPlateCm(typeof r.cm === 'number' ? r.cm : PLATE_CM),
    timeScale: typeof r.ts === 'number' && r.ts > 0 ? r.ts : 1,
    fps: typeof r.fps === 'number' && r.fps > 0 ? r.fps : 30,
    included: Array.isArray(r.inc) ? r.inc.map((v) => v === 1) : [],
  };
}
