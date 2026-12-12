/**
 * Finds take-off and landing in a jump video without anyone stepping through it frame by frame.
 *
 * The idea is the one a person uses: watch the strip of floor under the feet. With the phone on the floor and the lens
 * at ankle height (as the capture guide asks), a foot on the ground is one shape running from the shin down to the
 * floor; once the toes leave, a sliver of floor opens between the sole and the ground. So for every frame the detector
 * asks, column by column, how far down the shape that hangs from the shins reaches, and the athlete is on the ground
 * when that reaches the floor. A shadow or a glossy floor's mirror image is joined to the shoe while it stands and cut
 * off as soon as it lifts, so neither moves the answer.
 *
 * What counts as "not floor" needs a picture of the bare floor, and an athlete who stands in one place covers the same
 * patch in nearly every frame. So the bare floor is built pixel by pixel (`bareFloor`): each pixel takes the values it
 * shows when it looks like the still pixels beside it, which for the patch under the feet is mid-flight.
 *
 * 1. Coarse pass: about 24 frames a second of the whole clip, small. The pixels that ever change locate the athlete
 *    and the floor under them; gaps between ground contacts with a plausible flight time (0.15–1.2 s) are the
 *    candidate jumps.
 * 2. Fine pass: every frame around each candidate take-off and landing (and a drop jump's touch-down), the strip
 *    only, about 3 mm a pixel. Take-off is the first frame after the last one on the ground, landing the first frame
 *    back on it, the same convention as marking by hand (`flightTimeFromFrames`).
 *
 * Everything here is pure: the screen grabs the frames each pass asks for and hands them in.
 */
import { arrayMax } from './array';
import { MAX_CONTACT_S, MIN_CONTACT_S } from './dropJump';
import { MAX_FLIGHT_S, MIN_FLIGHT_S } from './jump';
import type { DetectorFlag } from './jumpAnalysis';
import type { PoseFlight, Spot } from './poseJump';

// Math's functions as locals: these loops run millions of times, and a global lookup per call is slow under Jest.
const { abs, ceil, max, min, round } = Math;

/** An 8-bit grey picture, row by row. */
export type Grey = { w: number; h: number; data: Uint8Array };
/** A rectangle in video pixels. */
export type Rect = { x: number; y: number; w: number; h: number };

export type VideoInfo = {
  width: number;
  height: number;
  /** Frames in the file. */
  frames: number;
  /** Real-time frames per second: 240 for a slow-motion clip even when the file plays it at 30. */
  captureFps: number;
};

/** File frames to grab, each drawn from `rect` into a `w` × `h` picture. */
export type FrameRequest = {
  frames: number[];
  rect: Rect;
  w: number;
  h: number;
};

/** A jump test has a take-off and a landing; a drop jump also the touch-down before the rebound. */
export type DetectKind = 'jump' | 'drop';

export type DetectProblem = 'shaky' | 'no-jump' | 'unsure';

/** One jump found: its marks in the marking profile's order, in file frames, and what makes it doubtful. */
export type DetectedJump = { marks: number[]; flightS: number; flags?: DetectorFlag[] };

/** What the athlete chose on the analysis screen. */
export type CoarseOptions = {
  /** Only this part of the clip, in file frames. */
  range?: { from: number; to: number };
  /** A point on the athlete, in video pixels: follow whoever is there rather than whoever moves most. */
  target?: { x: number; y: number };
  /** Rebounds off short contacts (repeated jumps): sample twice as densely, so a 0.15 s contact still spans 7 samples. */
  rebound?: boolean;
};

/** Samples per real second in the coarse pass, and the most it takes from one clip. */
const COARSE_PER_S = 24;
const COARSE_MAX = 360;
/** Long side of the coarse pictures. */
const COARSE_SIDE = 160;
/** The fine pass draws the athlete about this many pixels tall (≈ 3 mm a pixel), at most this wide. */
const FINE_PERSON_PX = 600;
const FINE_MAX_W = 400;
/** The strip under the feet: from this share of the athlete's height above the lowest moving point to this below. */
const BAND_UP = 0.17;
const BAND_DOWN = 0.03;
/** A foot stands where it holds still this long (s) in the fine pass; the coarse pass asks for three samples. */
const FINE_HOLD_S = 0.025;
/** A pixel differs from the bare floor by more than this many grey levels (or 4 noise sigmas, if larger). */
const MIN_THRESHOLD = 12;

export function coarseRequest(v: VideoInfo, opts: CoarseOptions = {}): FrameRequest {
  const from = max(0, opts.range?.from ?? 0);
  const to = min(v.frames - 1, opts.range?.to ?? v.frames - 1);
  let step = max(1, round(v.captureFps / (COARSE_PER_S * (opts.rebound ? 2 : 1))));
  if ((to - from + 1) / step > COARSE_MAX) step = ceil((to - from + 1) / COARSE_MAX);
  const frames: number[] = [];
  for (let f = from; f <= to; f += step) frames.push(f);
  const scale = min(1, COARSE_SIDE / max(v.width, v.height));
  return {
    frames,
    rect: { x: 0, y: 0, w: v.width, h: v.height },
    w: max(1, round(v.width * scale)),
    h: max(1, round(v.height * scale)),
  };
}

export type Window = { from: number; to: number };

type JumpPlan = {
  touchdown?: Window;
  takeoff: Window;
  landing: Window;
  /** Frames from the middle of the flight: the bare floor. */
  empty: number[];
};

export type FinePlan = {
  kind: DetectKind;
  captureFps: number;
  request: FrameRequest;
  eps: number;
  jumps: JumpPlan[];
  /** The athlete, in video pixels: everything of them that moved during the clip. */
  box: Rect;
  /** The strip under the feet runs to the left or right edge of the picture, so a foot there may be cut off. */
  edge: { left: boolean; right: boolean };
};

export function analyseCoarse(
  v: VideoInfo,
  req: FrameRequest,
  frames: Grey[],
  kind: DetectKind,
  opts: CoarseOptions = {},
): { ok: true; plan: FinePlan } | { ok: false; problem: DetectProblem } {
  const n0 = frames.length;
  if (!Number.isFinite(v.captureFps) || v.captureFps <= 0 || v.width <= 0 || v.height <= 0) return { ok: false, problem: 'no-jump' };
  if (n0 < 8 || req.frames.length !== n0) return { ok: false, problem: 'no-jump' };
  const { w, h } = req;
  if (w <= 0 || h <= 0) return { ok: false, problem: 'no-jump' };
  const pixels = w * h;
  const step = n0 > 1 ? req.frames[1] - req.frames[0] : 1;
  if (!Number.isFinite(step) || step <= 0) return { ok: false, problem: 'no-jump' };

  // Where the athlete is: pixels that differ from the clip's median picture in more than one sample, each row's
  // brightness matched first so mains flicker doesn't drown the legs.
  // Cap the noise sigma estimate at 8 grey levels so a continuously panning handheld camera can't push `thr` above 255.
  const bg = medianOf(frames);
  const norm = frames.map((f) => rowMatched(f, bg));
  const sigma = noiseSigma(norm, bg);
  const thr = max(15, 4 * min(sigma, 8));
  const movedPerFrame = new Uint32Array(n0);
  for (let k = 0; k < n0; k++) {
    const f = norm[k];
    let m = 0;
    for (let p = 0; p < pixels; p++) if (abs(f[p] - bg.data[p]) > thr) m++;
    movedPerFrame[k] = m;
  }

  // Self-filmed tripod clips often have a hand/body blocking the lens for a second at the very start or end.
  // Trim outer-third occlusion bookends before checking whether the camera itself shook during the jump.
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
  if (trimTo - trimFrom + 1 < 8) return { ok: false, problem: 'shaky' };

  // A stationary tripod with scattered background glare or someone walking past the lens for a split second
  // should not abort as shaky; true camera shake moves >50% of pixels in at least 2 frames AND >= 6% of the clip.
  const trimmedLen = trimTo - trimFrom + 1;
  let shakyFrames = 0;
  for (let k = trimFrom; k <= trimTo; k++) if (movedPerFrame[k] > 0.5 * pixels) shakyFrames++;
  if (shakyFrames >= max(2, round(0.06 * trimmedLen))) return { ok: false, problem: 'shaky' };

  const usedFrames = trimFrom === 0 && trimTo === n0 - 1 ? frames : frames.slice(trimFrom, trimTo + 1);
  const usedReqFrames = trimFrom === 0 && trimTo === n0 - 1 ? req.frames : req.frames.slice(trimFrom, trimTo + 1);
  const usedNorm = trimFrom === 0 && trimTo === n0 - 1 ? norm : norm.slice(trimFrom, trimTo + 1);
  const n = usedFrames.length;

  const count = new Uint16Array(pixels);
  for (const f of usedNorm) for (let p = 0; p < pixels; p++) if (abs(f[p] - bg.data[p]) > thr) count[p]++;
  const active = new Uint8Array(pixels);
  for (let p = 0; p < pixels; p++) if (count[p] >= 2) active[p] = 1;
  const target = opts.target ? { x: (opts.target.x * w) / v.width, y: (opts.target.y * h) / v.height } : undefined;
  const person = keepPerson(active, w, h, target);
  if (!person) return { ok: false, problem: 'no-jump' };
  const { top, low } = person;
  const tall = low - top + 1;
  if (tall < 12) return { ok: false, problem: 'no-jump' };
  // Walking all the way across the picture smears the active mask across the entire width (>85%): hand off to the skeleton
  // instead of hallucinating a jump from a full-frame floor strip.
  if (!opts.target && person.right - person.left + 1 > 0.85 * w) return { ok: false, problem: 'no-jump' };

  // The strip under the feet, in coarse pixels, wide enough that every row is mostly floor.
  const y0 = max(0, low - round(BAND_UP * tall));
  const y1 = min(h - 1, low + max(2, round(BAND_DOWN * tall)));
  let xa = w;
  let xb = -1;
  for (let y = y0; y <= y1; y++)
    for (let x = 0; x < w; x++)
      if (person.mask[y * w + x]) {
        xa = min(xa, x);
        xb = max(xb, x);
      }
  if (xb < 0) return { ok: false, problem: 'no-jump' };
  const margin = round(0.2 * tall);
  xa -= margin;
  xb += margin;
  const minW = round(0.6 * tall);
  if (xb - xa + 1 < minW) {
    const mid = (xa + xb) / 2;
    xa = round(mid - minW / 2);
    xb = xa + minW - 1;
  }
  xa = max(0, xa);
  xb = min(w - 1, xb);
  const band: Rect = { x: xa, y: y0, w: xb - xa + 1, h: y1 - y0 + 1 };
  const strips = usedFrames.map((f) => crop(f, band));

  const samplesPerS = v.captureFps / step;
  const contact = contactSeries(strips, bareFloor(strips), 1, 3, 0);
  const flights = findFlights(contact, samplesPerS);
  const first = usedReqFrames[0];
  const lastFrame = min(v.frames - 1, usedReqFrames[n - 1] + step - 1);
  const f = (k: number) => usedReqFrames[max(0, min(n - 1, k))];
  // Two samples either side, at the usual rate: the coarse pass can misjudge a sample next to the event. Sampling rebounds
  // twice as densely doesn't make it misjudge less. Rebounds push off the forefoot, whose mirror image on a glossy floor
  // a codec smears into the floor in the small coarse pictures, and the coarse pass then sees a take-off a sample or two
  // early; the fine pass has to look just as far past it.
  const reach = 2 * max(step, round(v.captureFps / COARSE_PER_S));
  const around = (a: number, b: number): Window => ({
    from: max(first, f(a) - reach),
    to: min(lastFrame, f(b) + reach),
  });

  const jumps: JumpPlan[] = [];
  for (const fl of flights) {
    let touchdown: Window | undefined;
    if (kind === 'drop') {
      // The rebound follows a short ground contact, which itself follows the drop off the box.
      let p = fl.from - 1;
      while (p > 0 && contact[p - 1]) p--;
      if (p === 0 || (fl.from - p - 1) / samplesPerS > MAX_CONTACT_S) continue;
      touchdown = around(p - 1, p);
    }
    const a = usedReqFrames[fl.from];
    const b = usedReqFrames[fl.to];
    jumps.push({
      ...(touchdown ? { touchdown } : {}),
      takeoff: around(fl.from - 1, fl.from),
      landing: around(fl.to, fl.to + 1),
      empty: emptyFrames(a, b),
    });
  }
  if (!jumps.length) return { ok: false, problem: 'no-jump' };

  // The fine pass: the same strip in video pixels, drawn about 3 mm a pixel.
  const sx = v.width / w;
  const sy = v.height / h;
  const rect: Rect = {
    x: band.x * sx,
    y: band.y * sy,
    w: band.w * sx,
    h: band.h * sy,
  };
  const box: Rect = { x: person.left * sx, y: top * sy, w: (person.right - person.left + 1) * sx, h: tall * sy };
  const edge = { left: band.x === 0, right: band.x + band.w === w };
  return { ok: true, plan: finePlanFor(kind, v.captureFps, rect, tall * sy, jumps, box, edge) };
}

/** The fine pass over `rect` (video px), drawn so an athlete `tallPx` tall is about 3 mm a pixel. */
function finePlanFor(kind: DetectKind, captureFps: number, rect: Rect, tallPx: number, jumps: JumpPlan[], box: Rect, edge: FinePlan['edge']): FinePlan {
  let scale = min(1, FINE_PERSON_PX / tallPx);
  if (rect.w * scale > FINE_MAX_W) scale = FINE_MAX_W / rect.w;
  const all = new Set<number>();
  for (const j of jumps) {
    for (const win of [j.touchdown, j.takeoff, j.landing]) if (win) for (let i = win.from; i <= win.to; i++) all.add(i);
    for (const e of j.empty) all.add(e);
  }
  const request: FrameRequest = {
    frames: [...all].sort((p, q) => p - q),
    rect,
    w: max(1, round(rect.w * scale)),
    h: max(1, round(rect.h * scale)),
  };
  // A foot is down when it reaches within a pixel or so (≈ 3 mm) of where it stood.
  const eps = max(1, round(tallPx * scale * 0.0015));
  return { kind, captureFps, request, eps, jumps, box, edge };
}

/** Seven frames from the middle half of a flight: the floor with nobody on it. */
function emptyFrames(a: number, b: number): number[] {
  const empties = new Set<number>();
  for (let i = 0; i < 7; i++) empties.add(round(a + (b - a) * (0.25 + (0.5 * i) / 6)));
  return [...empties];
}

/** One event the skeleton found (domain/poseJump.ts), to time in a strip of its own. */
export type PoseEventPlan = {
  /** Which flight of the pose pass's it belongs to, and which of its events it is. */
  jump: number;
  role: 'touchdown' | 'takeoff' | 'landing';
  window: Window;
  /** The window's frames, then the bare floor's (from the middle of the flight), all in the strip at this event's spot. */
  request: FrameRequest;
  eps: number;
  edge: FinePlan['edge'];
  /** Bracket midpoint from the skeleton pass, used when feet are occluded in the pixel strip and `poseFallback` is enabled. */
  fallback: number;
};

export type PosePlan = { kind: DetectKind; captureFps: number; events: PoseEventPlan[] };

/**
 * The fine pass from what the skeleton found, for when the coarse strip pass found nothing or couldn't time what it
 * found: every take-off, landing and touch-down in a strip of its own, placed at the floor and the feet the pose
 * model saw there, so an athlete who lands nearer a phone set above the ankles (lower in the picture) is still in it.
 * `step` is the pose pass's step in file frames; each window reaches as far past the event's bracket as the coarse
 * pass's windows do past theirs.
 */
export function planFromPose(v: VideoInfo, flights: PoseFlight[], kind: DetectKind, step: number, span?: { from: number; to: number }): PosePlan {
  const first = max(0, span?.from ?? 0);
  const last = min(v.frames - 1, span?.to ?? v.frames - 1);
  const reach = 2 * max(step, round(v.captureFps / COARSE_PER_S));
  const events: PoseEventPlan[] = [];
  flights.forEach((fl, jump) => {
    if (kind === 'drop' && !fl.touchdown) return;
    const empty = emptyFrames(fl.takeoff.at[1], fl.landing.at[0]);
    const roles = [...(kind === 'drop' ? (['touchdown'] as const) : []), 'takeoff', 'landing'] as const;
    for (const role of roles) {
      const e = fl[role]!;
      const window = { from: max(first, e.at[0] - reach), to: min(last, e.at[1] + reach) };
      const { rect, tall } = stripAt(v, e.spot);
      if (!Number.isFinite(tall) || tall <= 0 || !Number.isFinite(rect.w) || rect.w <= 0 || !Number.isFinite(rect.h) || rect.h <= 0) continue;
      let scale = min(1, FINE_PERSON_PX / tall);
      if (rect.w * scale > FINE_MAX_W) scale = FINE_MAX_W / rect.w;
      const frames = range(window.from, window.to);
      for (const f of empty) if (f < window.from || f > window.to) frames.push(f);
      events.push({
        jump,
        role,
        window,
        request: { frames, rect, w: max(1, round(rect.w * scale)), h: max(1, round(rect.h * scale)) },
        // A foot is down when it reaches within a pixel or so (≈ 3 mm) of where it stood, as in the coarse pass's plan.
        eps: max(1, round(tall * scale * 0.0015)),
        edge: { left: rect.x <= 0, right: rect.x + rect.w >= v.width },
        fallback: round((e.at[0] + e.at[1]) / 2),
      });
    }
  });
  return { kind, captureFps: v.captureFps, events };
}

/** The strip under the feet at a spot, as the coarse pass would place it for an athlete standing there. */
function stripAt(v: VideoInfo, spot: Spot): { rect: Rect; tall: number } {
  const tall = spot.stature;
  const mid = (spot.left + spot.right) / 2;
  let xa = spot.left - 0.2 * tall;
  let xb = spot.right + 0.2 * tall;
  if (xb - xa < 0.6 * tall) {
    xa = mid - 0.3 * tall;
    xb = mid + 0.3 * tall;
  }
  xa = max(0, xa);
  xb = min(v.width, xb);
  const ya = max(0, spot.y - BAND_UP * tall);
  const yb = min(v.height, spot.y + BAND_DOWN * tall);
  return { rect: { x: xa, y: ya, w: xb - xa, h: yb - ya }, tall };
}

/**
 * Times each event of a pose plan in its strip, the way `analyseFine` times the coarse pass's: take-off is the first
 * frame after the last one on the ground, landing and touch-down the first frame back on it. `frames[i]` are the
 * frames `plan.events[i].request` asked for.
 */
export function analysePoseFine(
  plan: PosePlan,
  frames: Grey[][],
  opts: { poseFallback?: boolean; fallbacks?: Map<string, number> } = {},
): { ok: true; jumps: DetectedJump[] } | { ok: false; problem: DetectProblem } {
  if (!Number.isFinite(plan.captureFps) || plan.captureFps <= 0) return { ok: false, problem: 'no-jump' };
  const hold = max(3, round(FINE_HOLD_S * plan.captureFps));
  const timed = new Map<number, { touchdown?: number; takeoff?: number; landing?: number; edge: boolean; poseOnly: boolean }>();
  let unsure = false;
  plan.events.forEach((e, i) => {
    const got = frames[i];
    const n = e.window.to - e.window.from + 1;
    const j = timed.get(e.jump) ?? { edge: false, poseOnly: false };
    if (!got || !got.length || n <= 0 || got.length < n) {
      if (opts.poseFallback) {
        j[e.role] = opts.fallbacks?.get(`${e.jump}:${e.role}`) ?? e.fallback;
        j.poseOnly = true;
      } else {
        unsure = true;
      }
      timed.set(e.jump, j);
      return;
    }
    const win = got.slice(0, n);
    const empty = bareFloor(got);
    const seq = clean(contactSeries(win, empty, e.eps, hold, 2, win.map(() => 0)));
    let at: number | null = null;
    if (e.role === 'takeoff') {
      const lastDown = seq.lastIndexOf(true);
      if (lastDown >= 0 && lastDown < n - 2) at = e.window.from + lastDown + 1;
    } else {
      const firstUp = seq.indexOf(false);
      const firstDown = firstUp < 0 ? -1 : seq.indexOf(true, firstUp);
      if (firstDown >= 0) at = e.window.from + firstDown;
    }
    if (at == null) {
      if (opts.poseFallback) {
        j[e.role] = opts.fallbacks?.get(`${e.jump}:${e.role}`) ?? e.fallback;
        j.poseOnly = true;
      } else {
        unsure = true;
      }
    } else {
      j[e.role] = at;
      // The frame with the foot on the ground next to the event: before a take-off, at a landing or touch-down.
      const down = e.role === 'takeoff' ? at - 1 : at;
      if (atEdge(win[down - e.window.from], empty, e.edge)) j.edge = true;
    }
    timed.set(e.jump, j);
  });
  const jumps: DetectedJump[] = [];
  for (const j of timed.values()) {
    if (j.takeoff == null || j.landing == null || (plan.kind === 'drop' && j.touchdown == null)) continue;
    const flightS = (j.landing - j.takeoff) / plan.captureFps;
    if (flightS < MIN_FLIGHT_S || flightS > MAX_FLIGHT_S) continue;
    const flags: DetectorFlag[] = [...(j.edge ? (['edge'] as const) : []), ...(j.poseOnly ? (['pose-only'] as const) : [])];
    const tagged = flags.length ? { flags } : {};
    if (plan.kind === 'drop') {
      const contactS = (j.takeoff - j.touchdown!) / plan.captureFps;
      if (contactS < MIN_CONTACT_S || contactS > MAX_CONTACT_S) {
        unsure = true;
        continue;
      }
      jumps.push({ marks: [j.touchdown!, j.takeoff, j.landing], flightS, ...tagged });
    } else jumps.push({ marks: [j.takeoff, j.landing], flightS, ...tagged });
  }
  if (!jumps.length) return { ok: false, problem: unsure ? 'unsure' : 'no-jump' };
  return { ok: true, jumps };
}

export function analyseFine(plan: FinePlan, frames: Grey[]): { ok: true; jumps: DetectedJump[] } | { ok: false; problem: DetectProblem } {
  if (!Number.isFinite(plan.captureFps) || plan.captureFps <= 0) return { ok: false, problem: 'no-jump' };
  if (frames.length === 0 || frames.length !== plan.request.frames.length) return { ok: false, problem: 'no-jump' };
  const byFrame = new Map<number, Grey>();
  plan.request.frames.forEach((f, i) => byFrame.set(f, frames[i]));
  const jumps: DetectedJump[] = [];
  let unsure = false;
  for (const j of plan.jumps) {
    const wins = [j.touchdown, j.takeoff, j.landing].filter((x): x is Window => x != null);
    const idx: number[] = [];
    const segment: number[] = [];
    const winRanges = new Map<Window, [number, number]>();
    for (let wi = 0; wi < wins.length; wi++) {
      const win = wins[wi];
      const start = idx.length;
      for (let f = win.from; f <= win.to; f++) {
        idx.push(f);
        segment.push(wi);
      }
      winRanges.set(win, [start, idx.length]);
    }
    if (!idx.length) {
      unsure = true;
      continue;
    }
    const idxImgs: Grey[] = [];
    let missing = false;
    for (const f of idx) {
      const img = byFrame.get(f);
      if (!img) {
        missing = true;
        break;
      }
      idxImgs.push(img);
    }
    if (missing) {
      unsure = true;
      continue;
    }
    const bareImgs: Grey[] = [...idxImgs];
    for (const f of j.empty) {
      const img = byFrame.get(f);
      if (img) bareImgs.push(img);
    }
    const empty = bareFloor(bareImgs);
    const series = contactSeries(
      idxImgs,
      empty,
      plan.eps,
      max(3, round(FINE_HOLD_S * plan.captureFps)),
      2,
      segment,
    );
    // Slice each window from its own segment in `series` so overlapping windows (e.g. fast drop jumps)
    // never overwrite one segment's contact state with another segment's edge-clipped median.
    const seq = (win: Window) => {
      const [start, end] = winRanges.get(win)!;
      return clean(series.slice(start, end));
    };

    const off = seq(j.takeoff);
    const lastDown = off.lastIndexOf(true);
    const on = seq(j.landing);
    const firstUp = on.indexOf(false);
    const firstDown = firstUp < 0 ? -1 : on.indexOf(true, firstUp);
    if (lastDown < 0 || lastDown >= off.length - 2 || firstDown < 0) {
      unsure = true;
      continue;
    }
    const takeoff = j.takeoff.from + lastDown + 1;
    const landing = j.landing.from + firstDown;
    const flightS = (landing - takeoff) / plan.captureFps;
    if (flightS < MIN_FLIGHT_S || flightS > MAX_FLIGHT_S) continue;
    const flags: DetectorFlag[] = [takeoff - 1, landing].some((f) => {
      const img = byFrame.get(f);
      return img != null && atEdge(img, empty, plan.edge);
    })
      ? ['edge']
      : [];
    const tagged = flags.length ? { flags } : {};
    if (j.touchdown) {
      const td = seq(j.touchdown);
      const up = td.indexOf(false);
      const down = up < 0 ? -1 : td.indexOf(true, up);
      if (down < 0) {
        unsure = true;
        continue;
      }
      const touchdown = j.touchdown.from + down;
      const contactS = (takeoff - touchdown) / plan.captureFps;
      if (contactS < MIN_CONTACT_S || contactS > MAX_CONTACT_S) {
        unsure = true;
        continue;
      }
      jumps.push({ marks: [touchdown, takeoff, landing], flightS, ...tagged });
    } else {
      jumps.push({ marks: [takeoff, landing], flightS, ...tagged });
    }
  }
  if (!jumps.length) return { ok: false, problem: unsure ? 'unsure' : 'no-jump' };
  return { ok: true, jumps };
}

/**
 * Whether a foot on the ground reaches the side of the picture: the footprint runs into the strip's lowest third in one
 * of the two columns at an edge the strip shares with the picture.
 */
function atEdge(img: Grey, empty: Grey, edge: { left: boolean; right: boolean }): boolean {
  const b = footprint(img, empty);
  const low = round(img.h * 0.65);
  const cols = [...(edge.left ? [0, 1] : []), ...(edge.right ? [img.w - 1, img.w - 2] : [])];
  return cols.some((x) => b[x] >= low);
}

/**
 * Gaps between ground contacts that could be a jump, as runs of samples in the air. A gap before the first contact
 * (the athlete still on a box, or not yet in the picture) or after the last is not one.
 */
export function findFlights(contact: boolean[], samplesPerS: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let i = 0;
  while (i < contact.length) {
    if (contact[i] || i === 0) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < contact.length && !contact[j + 1]) j++;
    const bracketed = contact[i - 1] && j + 1 < contact.length;
    // The real flight lies between (j − i) and (j − i + 2) sample gaps.
    if (bracketed && (j - i + 2) / samplesPerS >= MIN_FLIGHT_S && (j - i) / samplesPerS <= MAX_FLIGHT_S) out.push({ from: i, to: j });
    i = j + 1;
  }
  return out;
}

type FootprintScratch = {
  pixels: number;
  halfPixels: number;
  rowSumPixels: number;
  absRes: Uint16Array;
  rowSum: Uint32Array;
  hist: Uint32Array;
  sizes: Uint32Array;
  smooth: Float32Array;
  seen: Uint8Array;
  stack: Int32Array;
};

let fpScratch: FootprintScratch | null = null;

function getFootprintScratch(pixels: number, halfPixels: number, rowSumPixels: number): FootprintScratch {
  if (!fpScratch) {
    fpScratch = {
      pixels,
      halfPixels,
      rowSumPixels,
      absRes: new Uint16Array(pixels),
      rowSum: new Uint32Array(rowSumPixels),
      hist: new Uint32Array(511),
      sizes: new Uint32Array(511),
      smooth: new Float32Array(halfPixels),
      seen: new Uint8Array(pixels),
      stack: new Int32Array(pixels),
    };
    return fpScratch;
  }
  if (pixels > fpScratch.pixels) {
    fpScratch.pixels = pixels;
    fpScratch.absRes = new Uint16Array(pixels);
    fpScratch.seen = new Uint8Array(pixels);
    fpScratch.stack = new Int32Array(pixels);
  }
  if (halfPixels > fpScratch.halfPixels) {
    fpScratch.halfPixels = halfPixels;
    fpScratch.smooth = new Float32Array(halfPixels);
  }
  if (rowSumPixels > fpScratch.rowSumPixels) {
    fpScratch.rowSumPixels = rowSumPixels;
    fpScratch.rowSum = new Uint32Array(rowSumPixels);
  }
  return fpScratch;
}

/**
 * For each column, the lowest row of what differs from the bare floor and hangs down unbroken from the top edge of the
 * strip (the shins), or -1. Each row's overall brightness is matched to the floor first, so mains flicker, which slow
 * motion catches as bands across the rows, doesn't read as a change.
 */
export function footprint(img: Grey, empty: Grey, minThreshold = MIN_THRESHOLD): Int16Array {
  const { w, h } = img;
  const pixels = w * h;
  const bottom = new Int16Array(w).fill(-1);
  if (pixels === 0) return bottom;
  const half = round(h * 0.65);
  const limit = w * half;
  const rowSumRows = min(h, half + 1);
  const sc = getFootprintScratch(pixels, limit, w * rowSumRows);
  const { absRes, rowSum, hist, sizes, smooth, seen, stack } = sc;
  const imgData = img.data;
  const empData = empty.data;

  sizes.fill(0);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    hist.fill(0);
    for (let x = 0; x < w; x++) hist[imgData[row + x] - empData[row + x] + 255]++;
    const off = histMedian(hist, w) - 255;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const d = imgData[p] - empData[p] - off;
      const a = d < 0 ? -d : d;
      absRes[p] = a;
      sizes[a]++;
    }
  }
  const sigma = 1.4826 * histMedian(sizes, pixels);
  const thr = max(minThreshold, 4 * sigma);

  // Separable 3x3 box average over rows [0, half): exact integer sums give bit-identical Float32Array results.
  if (half > 0) {
    if (w === 1) {
      for (let y = 0; y < rowSumRows; y++) rowSum[y] = absRes[y];
    } else {
      const lastX = w - 1;
      for (let y = 0; y < rowSumRows; y++) {
        const row = y * w;
        rowSum[row] = absRes[row] + absRes[row + 1];
        for (let x = 1; x < lastX; x++) rowSum[row + x] = absRes[row + x - 1] + absRes[row + x] + absRes[row + x + 1];
        rowSum[row + lastX] = absRes[row + lastX - 1] + absRes[row + lastX];
      }
    }
    const lastX = w - 1;
    for (let y = 0; y < half; y++) {
      const row = y * w;
      const hasUp = y > 0;
      const hasDn = y + 1 < h;
      const yCnt = (hasUp ? 1 : 0) + 1 + (hasDn ? 1 : 0);
      const upRow = row - w;
      const dnRow = row + w;
      if (hasUp && hasDn && w > 2) {
        smooth[row] = (rowSum[upRow] + rowSum[row] + rowSum[dnRow]) / 6;
        for (let x = 1; x < lastX; x++) {
          smooth[row + x] = (rowSum[upRow + x] + rowSum[row + x] + rowSum[dnRow + x]) / 9;
        }
        smooth[row + lastX] = (rowSum[upRow + lastX] + rowSum[row + lastX] + rowSum[dnRow + lastX]) / 6;
      } else {
        for (let x = 0; x < w; x++) {
          let sum = rowSum[row + x];
          if (hasUp) sum += rowSum[upRow + x];
          if (hasDn) sum += rowSum[dnRow + x];
          const xCnt = (x > 0 ? 1 : 0) + 1 + (x < lastX ? 1 : 0);
          smooth[row + x] = sum / (yCnt * xCnt);
        }
      }
    }
  }

  // Averaged sizes of differences (signs would cancel where a dark shin meets a white sock): noise alone averages 0.8 σ.
  const faint = max(minThreshold / 2, 1.6 * sigma);
  seen.fill(0, 0, pixels);
  let top = 0;
  for (let x = 0; x < w; x++) {
    if (x < limit ? smooth[x] > faint : absRes[x] > thr) {
      seen[x] = 1;
      stack[top++] = x;
    }
  }
  const lastX = w - 1;
  const lastY = h - 1;
  while (top > 0) {
    const p = stack[--top];
    const y = (p / w) | 0;
    const x = p - y * w;
    if (y > bottom[x]) bottom[x] = y;
    if (x > 0) {
      const q = p - 1;
      if (!seen[q] && (q < limit ? smooth[q] > faint : absRes[q] > thr)) {
        seen[q] = 1;
        stack[top++] = q;
      }
    }
    if (x < lastX) {
      const q = p + 1;
      if (!seen[q] && (q < limit ? smooth[q] > faint : absRes[q] > thr)) {
        seen[q] = 1;
        stack[top++] = q;
      }
    }
    if (y > 0) {
      const q = p - w;
      if (!seen[q] && (q < limit ? smooth[q] > faint : absRes[q] > thr)) {
        seen[q] = 1;
        stack[top++] = q;
      }
    }
    if (y < lastY) {
      const q = p + w;
      if (!seen[q] && (q < limit ? smooth[q] > faint : absRes[q] > thr)) {
        seen[q] = 1;
        stack[top++] = q;
      }
    }
  }
  return bottom;
}

/**
 * On the ground, frame by frame: some column reaches within `eps` rows of where that column's foot stood (or, in that
 * frame alone, all the way). Where a foot stood is the lowest row a column held for a few frames in a row; columns no
 * foot stood in use a line through the others, so a foot swinging low over new ground still has a floor to be measured
 * against.
 */
export function contactSeries(strips: Grey[], empty: Grey, eps: number, hold: number, span: number, segment?: number[]): boolean[] {
  const n = strips.length;
  const bottoms = new Array<Int16Array>(n);
  for (let k = 0; k < n; k++) bottoms[k] = footprint(strips[k], empty);
  const { w, h } = empty;
  const ground = new Int16Array(w).fill(-1);
  const ptsX: number[] = [];
  const ptsY: number[] = [];

  // Each column's bottom, smoothed over `span` frames either side: 1–5 element inline sorting networks avoid per-pixel `.sort()`.
  let steady: Int16Array[];
  if (span <= 0) {
    steady = bottoms;
  } else {
    steady = new Array<Int16Array>(n);
    const tmp = span > 2 ? new Int16Array(2 * span + 1) : null;
    for (let k = 0; k < n; k++) {
      const b = bottoms[k];
      const out = new Int16Array(w);
      const sk = segment ? segment[k] : 0;
      let loK = k;
      const minK = max(0, k - span);
      while (loK > minK && (segment ? segment[loK - 1] : 0) === sk) loK--;
      let hiK = k;
      const maxK = min(n - 1, k + span);
      while (hiK < maxK && (segment ? segment[hiK + 1] : 0) === sk) hiK++;
      const len = hiK - loK + 1;
      if (len === 1) {
        out.set(b);
      } else if (len === 2) {
        const b0 = bottoms[loK];
        const b1 = bottoms[hiK];
        for (let x = 0; x < w; x++) {
          if (b[x] < 0) out[x] = -1;
          else out[x] = b0[x] > b1[x] ? b0[x] : b1[x];
        }
      } else if (len === 3) {
        const b0 = bottoms[loK];
        const b1 = bottoms[loK + 1];
        const b2 = bottoms[loK + 2];
        for (let x = 0; x < w; x++) {
          if (b[x] < 0) {
            out[x] = -1;
            continue;
          }
          const a = b0[x];
          const c = b1[x];
          const d = b2[x];
          out[x] = a <= c ? (c <= d ? c : a <= d ? d : a) : a <= d ? a : c <= d ? d : c;
        }
      } else if (len === 4) {
        const b0 = bottoms[loK];
        const b1 = bottoms[loK + 1];
        const b2 = bottoms[loK + 2];
        const b3 = bottoms[loK + 3];
        for (let x = 0; x < w; x++) {
          if (b[x] < 0) {
            out[x] = -1;
            continue;
          }
          let a = b0[x], c = b1[x], d = b2[x], e = b3[x], t: number;
          if (a > c) { t = a; a = c; c = t; }
          if (d > e) { t = d; d = e; e = t; }
          if (a > d) { t = a; a = d; d = t; }
          if (c > e) { t = c; c = e; e = t; }
          out[x] = c > d ? c : d;
        }
      } else if (len === 5) {
        const b0 = bottoms[loK];
        const b1 = bottoms[loK + 1];
        const b2 = bottoms[loK + 2];
        const b3 = bottoms[loK + 3];
        const b4 = bottoms[loK + 4];
        for (let x = 0; x < w; x++) {
          if (b[x] < 0) {
            out[x] = -1;
            continue;
          }
          let a = b0[x], c = b1[x], d = b2[x], e = b3[x], f = b4[x], t: number;
          if (a > c) { t = a; a = c; c = t; }
          if (d > e) { t = d; d = e; e = t; }
          if (a > d) {
            t = a; a = d; d = t;
            t = c; c = e; e = t;
          }
          if (c > f) { t = c; c = f; f = t; }
          out[x] = c < d ? (f < d ? f : d) : (e < c ? e : c);
        }
      } else {
        const buf = tmp!;
        for (let x = 0; x < w; x++) {
          if (b[x] < 0) {
            out[x] = -1;
            continue;
          }
          for (let i = 0; i < len; i++) {
            const v = bottoms[loK + i][x];
            let j = i;
            while (j > 0 && buf[j - 1] > v) {
              buf[j] = buf[j - 1];
              j--;
            }
            buf[j] = v;
          }
          out[x] = buf[len >> 1];
        }
      }
      steady[k] = out;
    }
  }

  // Only a column that is the lowest point around it (within ≈ 7 cm) can be touching: O(W) monotonic deque sliding max.
  const reach = max(1, round(0.2 * h));
  const dq = new Int32Array(w);
  const lowest = new Array<Int16Array>(n);
  for (let k = 0; k < n; k++) {
    const b = steady[k];
    const out = new Int16Array(w).fill(-1);
    let head = 0;
    let tail = 0;
    const initEnd = min(w, reach);
    for (let i = 0; i < initEnd; i++) {
      const bi = b[i];
      while (head < tail && b[dq[tail - 1]] <= bi) tail--;
      dq[tail++] = i;
    }
    for (let x = 0; x < w; x++) {
      const r = x + reach;
      if (r < w) {
        const br = b[r];
        while (head < tail && b[dq[tail - 1]] <= br) tail--;
        dq[tail++] = r;
      }
      const l = x - reach;
      while (head < tail && dq[head] < l) head++;
      const bx = b[x];
      if (bx >= 0) {
        const m = head < tail ? b[dq[head]] : -1;
        if (bx >= m - 1) out[x] = bx;
      }
    }
    lowest[k] = out;
  }

  // How far above the floor a still foot counts as hovering (≈ 15 mm: the strip is about a fifth of the athlete's
  // height).
  const tol = max(1, round(h / 24));
  const stood = new Uint8Array(w);
  const prefMax = segment != null ? new Int16Array(n) : null;
  const suffMax = segment != null ? new Int16Array(n) : null;
  for (let x = 0; x < w; x++) {
    if (segment != null && n > 0) {
      const pm = prefMax!;
      const sm = suffMax!;
      pm[0] = steady[0][x];
      for (let i = 1; i < n; i++) {
        const v = steady[i][x];
        pm[i] = segment[i] === segment[i - 1] && pm[i - 1] > v ? pm[i - 1] : v;
      }
      sm[n - 1] = steady[n - 1][x];
      for (let i = n - 2; i >= 0; i--) {
        const v = steady[i][x];
        sm[i] = segment[i] === segment[i + 1] && sm[i + 1] > v ? sm[i + 1] : v;
      }
    }
    for (let k = 0; k + hold - 1 < n; k++) {
      const kEnd = k + hold - 1;
      if (segment && segment[k] !== segment[kEnd]) continue;
      let lo = Infinity;
      let hi = -1;
      for (let i = k; i <= kEnd && hi - lo <= 2; i++) {
        const v = lowest[i][x];
        if (v < 0) {
          hi = Infinity;
          break;
        }
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo <= 2) {
        let inside = false;
        if (segment != null) {
          const threshold = hi + tol;
          const lowerBefore = k > 0 && segment[k - 1] === segment[k] && prefMax![k - 1] > threshold;
          const lowerAfter = kEnd + 1 < n && segment[kEnd + 1] === segment[kEnd] && suffMax![kEnd + 1] > threshold;
          inside = lowerBefore && lowerAfter;
        }
        if (hi > ground[x]) stood[x] = inside ? 1 : 0;
        else if (hi === ground[x] && inside) stood[x] = 1;
        if (hi > ground[x]) ground[x] = hi;
      }
    }
    // The floor is in the lower half of the strip; a foot hanging at the top edge near the peak is not standing.
    if (ground[x] >= 0 && ground[x] < h / 2) ground[x] = -1;
    if (ground[x] >= 0) {
      ptsX.push(x);
      ptsY.push(ground[x]);
    }
  }

  // Sliding window over x-sorted `pts` with a height histogram computes `middle(near)` exactly without O(W² log W) sorting.
  const onFloorX: number[] = [];
  const onFloorY: number[] = [];
  const yHist = new Uint16Array(max(1, h));
  const pLen = ptsX.length;
  let wLo = 0;
  let wHi = 0;
  let wCnt = 0;
  for (let i = 0; i < pLen; i++) {
    const x = ptsX[i];
    const y = ptsY[i];
    const xMax = x + h;
    const xMin = x - h;
    while (wHi < pLen && ptsX[wHi] <= xMax) {
      yHist[ptsY[wHi++]]++;
      wCnt++;
    }
    while (wLo < wHi && ptsX[wLo] < xMin) {
      yHist[ptsY[wLo++]]--;
      wCnt--;
    }
    const target = (wCnt >> 1) + 1;
    let acc = 0;
    let med = 0;
    for (let yv = 0; yv < h; yv++) {
      acc += yHist[yv];
      if (acc >= target) {
        med = yv;
        break;
      }
    }
    if (y >= med - tol) {
      onFloorX.push(x);
      onFloorY.push(y);
    }
  }

  // Drop hovering outliers one at a time, updating the line in O(1) via exact integer sufficient statistics.
  let cnt = onFloorX.length;
  let sx = 0;
  let sy = 0;
  let sxx0 = 0;
  let sxy0 = 0;
  for (let i = 0; i < cnt; i++) {
    const x = onFloorX[i];
    const y = onFloorY[i];
    sx += x;
    sy += y;
    sxx0 += x * x;
    sxy0 += x * y;
  }
  const alive = new Uint8Array(cnt).fill(1);
  let mx = 0;
  let my = 0;
  let slope = 0;
  const updateLine = () => {
    if (cnt === 0) return false;
    mx = sx / cnt;
    my = sy / cnt;
    const sxx = sxx0 - (sx * sx) / cnt;
    const sxy = sxy0 - (sx * sy) / cnt;
    slope = sxx > 0 ? max(-0.05, min(0.05, sxy / sxx)) : 0;
    return true;
  };
  let hasLine = updateLine();
  while (hasLine) {
    let worst = -1;
    let worstVal = Infinity;
    for (let i = 0; i < onFloorX.length; i++) {
      if (!alive[i]) continue;
      const x = onFloorX[i];
      const val = stood[x] ? Infinity : onFloorY[i] - (my + slope * (x - mx));
      if (worst < 0 || val < worstVal) {
        worst = i;
        worstVal = val;
      }
    }
    if (worst < 0 || worstVal >= -tol) break;
    alive[worst] = 0;
    const wx = onFloorX[worst];
    const wy = onFloorY[worst];
    cnt--;
    sx -= wx;
    sy -= wy;
    sxx0 -= wx * wx;
    sxy0 -= wx * wy;
    hasLine = updateLine();
  }

  ground.fill(-1);
  for (let i = 0; i < onFloorX.length; i++) if (alive[i]) ground[onFloorX[i]] = onFloorY[i];
  const reaches = (b: Int16Array, slack: number) => {
    for (let x = 0; x < w; x++) {
      const bx = b[x];
      if (bx < 0) continue;
      const ref = ground[x] >= 0 ? ground[x] : hasLine ? my + slope * (x - mx) : Infinity;
      if (bx >= ref - slack) return true;
    }
    return false;
  };
  const out = new Array<boolean>(n);
  const rawDown = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const raw = reaches(bottoms[k], 0);
    rawDown[k] = raw ? 1 : 0;
    out[k] = raw || reaches(steady[k], eps);
  }
  // At the exact frame of take-off or landing, `eps` slack (≈3 mm) on the smoothed footprint classifies the first/last
  // airborne frame (already ≥1 px off the floor) as still down, biasing take-off late and landing/touch-down early.
  // Trim a single boundary frame when the raw frame itself did not reach the floor while the adjacent stance frame did.
  if (span > 0 && eps > 0 && n >= 3) {
    const trim = new Uint8Array(n);
    const sameSeg = (a: number, b: number) => !segment || segment[a] === segment[b];
    for (let k = 0; k < n; k++) {
      if (!out[k] || rawDown[k]) continue;
      const takeoffEdge = k + 1 < n && sameSeg(k, k + 1) && !out[k + 1] && k > 0 && sameSeg(k - 1, k) && rawDown[k - 1] === 1;
      const landingEdge = k > 0 && sameSeg(k - 1, k) && !out[k - 1] && k + 1 < n && sameSeg(k, k + 1) && rawDown[k + 1] === 1;
      if (takeoffEdge || landingEdge) trim[k] = 1;
    }
    for (let k = 0; k < n; k++) if (trim[k]) out[k] = false;
  }
  return out;
}

/** Single-frame flips are noise: a foot isn't down for one frame in the middle of a flight, or up for one mid-stance. */
function clean(seq: boolean[]): boolean[] {
  return seq.map((c, i) => (i > 0 && i < seq.length - 1 && seq[i - 1] === seq[i + 1] && c !== seq[i - 1] ? seq[i - 1] : c));
}

function range(a: number, b: number): number[] {
  const out: number[] = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}

function histMedian(hist: Uint32Array, total: number): number {
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc * 2 >= total) return i;
  }
  return hist.length - 1;
}

/**
 * The floor without the athlete, pixel by pixel, from a set of strips. Each pixel takes the values it shows when it
 * looks like the still pixels next to it in the same row: the floor where nobody stands, or the wall behind the shins.
 * Picking whole frames doesn't work: an athlete who stands in one place stands in nearly all of them, and the frames
 * where they don't (mid-flight) are the ones still to be found.
 */
export function bareFloor(strips: Grey[]): Grey {
  if (!strips.length) return { w: 0, h: 0, data: new Uint8Array(0) };
  const { w, h } = strips[0];
  const n = strips.length;
  const pixels = w * h;
  const usual = medianOf(strips);
  const usualData = usual.data;
  // Each strip with its rows' overall brightness matched to the usual strip (flicker).
  const norm = strips.map((s) => rowMatched(s, usual));
  const dev = new Uint32Array(256);
  let total = 0;
  for (let k = 0; k < n; k++) {
    const f = norm[k];
    for (let p = 0; p < pixels; p += 5) {
      const d = abs(f[p] - usualData[p]);
      dev[d < 255 ? d : 255]++;
      total++;
    }
  }
  const sigma = max(1, 1.4826 * histMedian(dev, total));
  const thr = max(MIN_THRESHOLD, 4 * sigma);
  // Still pixels: never more than noise away from usual, bar three frames.
  const still = new Uint8Array(pixels);
  const stillThr = max(MIN_THRESHOLD / 2, 3 * sigma);
  const allowed = 3;
  for (let p = 0; p < pixels; p++) {
    const u = usualData[p];
    let moved = 0;
    for (let k = 0; k < n && moved <= allowed; k++) if (abs(norm[k][p] - u) > stillThr) moved++;
    still[p] = moved <= allowed ? 1 : 0;
  }
  const out = new Uint8Array(pixels);
  const rad = 2.5 * sigma;
  const leftRef = new Int16Array(w);
  const rightRef = new Int16Array(w);
  const freq = new Uint32Array(766);
  const touched = new Int16Array(766);
  const settleHist = (from: number, uCount: number) => {
    let at = from;
    let support = 0;
    for (let it = 0; it < 6; it++) {
      let sum = 0;
      support = 0;
      for (let u = 0; u < uCount; u++) {
        const v = touched[u];
        if (abs(v - at) <= rad) {
          const c = freq[v + 255];
          sum += v * c;
          support += c;
        }
      }
      if (!support) break;
      const next = sum / support;
      if (next === at) break;
      at = next;
    }
    return { at, support };
  };
  for (let y = 0; y < h; y++) {
    const row = y * w;
    // O(W) pre-scan of nearest left/right still reference pixels (stepping one further when still to clear edges).
    let lastStill = -1;
    for (let x = 0; x < w; x++) {
      if (lastStill < 0) leftRef[x] = -1;
      else {
        const i = lastStill > 0 && still[row + lastStill - 1] ? lastStill - 1 : lastStill;
        leftRef[x] = usualData[row + i];
      }
      if (still[row + x]) lastStill = x;
    }
    let nextStill = -1;
    for (let x = w - 1; x >= 0; x--) {
      if (nextStill < 0) rightRef[x] = -1;
      else {
        const i = nextStill + 1 < w && still[row + nextStill + 1] ? nextStill + 1 : nextStill;
        rightRef[x] = usualData[row + i];
      }
      if (still[row + x]) nextStill = x;
    }
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (still[p]) {
        out[p] = usualData[p];
        continue;
      }
      const lRef = leftRef[x];
      const rRef = rightRef[x];
      if (lRef < 0 && rRef < 0) {
        out[p] = usualData[p];
        continue;
      }
      let uCount = 0;
      for (let k = 0; k < n; k++) {
        const v = norm[k][p];
        const idx = v + 255;
        if (freq[idx] === 0) touched[uCount++] = v;
        freq[idx]++;
      }
      let bestAt = usualData[p];
      let bestSupport = 0;
      let fallback = -1;
      if (lRef >= 0) {
        fallback = lRef;
        const m = settleHist(lRef, uCount);
        if (m.support >= 3 && abs(m.at - lRef) <= thr && m.support > bestSupport) {
          bestAt = m.at;
          bestSupport = m.support;
        }
      }
      if (rRef >= 0) {
        fallback = fallback < 0 ? rRef : (fallback + rRef) / 2;
        if (rRef !== lRef) {
          const m = settleHist(rRef, uCount);
          if (m.support >= 3 && abs(m.at - rRef) <= thr && m.support > bestSupport) {
            bestAt = m.at;
            bestSupport = m.support;
          }
        }
      }
      for (let u = 0; u < uCount; u++) freq[touched[u] + 255] = 0;
      out[p] = max(0, min(255, round(bestSupport ? bestAt : fallback >= 0 ? fallback : usualData[p])));
    }
  }
  return { w, h, data: out };
}

/** Pixel-wise median of same-sized pictures. */
function medianOf(frames: Grey[]): Grey {
  const { w, h } = frames[0];
  const out = new Uint8Array(w * h);
  const counts = new Uint32Array(256);
  const n = frames.length;
  for (let p = 0; p < w * h; p++) {
    for (const f of frames) counts[f.data[p]]++;
    let acc = 0;
    let v = 0;
    while (v < 255 && (acc += counts[v]) * 2 < n) v++;
    out[p] = v;
    for (const f of frames) counts[f.data[p]] = 0;
  }
  return { w, h, data: out };
}

function noiseSigma(frames: Int16Array[], bg: Grey): number {
  const hist = new Uint32Array(256);
  let total = 0;
  for (const f of frames)
    for (let p = 0; p < f.length; p += 7) {
      hist[min(255, abs(f[p] - bg.data[p]))]++;
      total++;
    }
  return 1.4826 * histMedian(hist, total);
}

/** A picture with each row's overall brightness moved to match `ref`'s: slow motion catches mains flicker as bands. */
function rowMatched(s: Grey, ref: Grey): Int16Array {
  const { w, h } = s;
  const out = new Int16Array(w * h);
  const hist = new Uint32Array(511);
  for (let y = 0; y < h; y++) {
    hist.fill(0);
    for (let x = 0; x < w; x++) hist[s.data[y * w + x] - ref.data[y * w + x] + 255]++;
    const off = histMedian(hist, w) - 255;
    for (let x = 0; x < w; x++) out[y * w + x] = s.data[y * w + x] - off;
  }
  return out;
}

function crop(f: Grey, r: Rect): Grey {
  const data = new Uint8Array(r.w * r.h);
  for (let y = 0; y < r.h; y++) data.set(f.data.subarray((r.y + y) * f.w + r.x, (r.y + y) * f.w + r.x + r.w), y * r.w);
  return { w: r.w, h: r.h, data };
}

/**
 * The athlete among the groups of changing pixels: the biggest group, or with a `target` the group nearest it. Any
 * group at least a sixth its size goes with it (arms, the other leg); with a target only those beside it, so someone
 * else moving in the picture stays out.
 */
function keepPerson(mask: Uint8Array, w: number, h: number, target?: { x: number; y: number }): { mask: Uint8Array; top: number; low: number; left: number; right: number } | null {
  const label = new Int32Array(w * h).fill(-1);
  const sizes: number[] = [];
  const boxes: { x0: number; x1: number; near: number }[] = [];
  for (let p = 0; p < w * h; p++) {
    if (!mask[p] || label[p] >= 0) continue;
    const id = sizes.length;
    let size = 0;
    const b = { x0: w, x1: -1, near: Infinity };
    const stack = [p];
    label[p] = id;
    while (stack.length) {
      const q = stack.pop()!;
      size++;
      const x = q % w;
      const y = (q - x) / w;
      b.x0 = min(b.x0, x);
      b.x1 = max(b.x1, x);
      if (target) b.near = min(b.near, (x - target.x) ** 2 + (y - target.y) ** 2);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const r = ny * w + nx;
          if (mask[r] && label[r] < 0) {
            label[r] = id;
            stack.push(r);
          }
        }
      }
    }
    sizes.push(size);
    boxes.push(b);
  }
  if (!sizes.length) return null;
  const big = arrayMax(sizes);
  if (big < 0.002 * w * h) return null;
  let chosen = sizes.indexOf(big);
  if (target) {
    // Among groups that could be a person, the one closest to where the athlete tapped.
    for (let i = 0; i < sizes.length; i++) if (sizes[i] >= 0.002 * w * h && boxes[i].near < boxes[chosen].near) chosen = i;
  }
  const c = boxes[chosen];
  const reach = (c.x1 - c.x0 + 1) / 2;
  const keep = sizes.map((s, i) => i === chosen || (s >= max(4, sizes[chosen] / 6) && (!target || (boxes[i].x1 >= c.x0 - reach && boxes[i].x0 <= c.x1 + reach))));
  const out = new Uint8Array(w * h);
  let top = h;
  let low = -1;
  let left = w;
  let right = -1;
  const rowCount = new Uint16Array(h);
  for (let p = 0; p < w * h; p++)
    if (label[p] >= 0 && keep[label[p]]) {
      out[p] = 1;
      rowCount[(p - (p % w)) / w]++;
      left = min(left, p % w);
      right = max(right, p % w);
    }
  for (let y = 0; y < h; y++)
    if (rowCount[y] >= 2) {
      top = min(top, y);
      low = y;
    }
  return low < 0 ? null : { mask: out, top, low, left, right };
}
