/**
 * Run-up jump technique from the pose landmarks of a side-on clip (domain/pose.ts): how the athlete planted and how
 * they left the ground. Every figure carries its 95 % error, and a figure whose error is wider than the change worth
 * acting on (`PASS_LINE`) is marked imprecise rather than shown as a number to trust.
 *
 * 1. The athlete: the person the pose model followed through the run-up (or the one the athlete tapped), with left
 *    and right put back where the model swapped them.
 * 2. Which way is up and along the floor: across the two floor markers when there are any, otherwise from the body;
 *    either way the floor line is then fitted to where the feet stand still, which also takes out a tilted phone.
 * 3. Foot contacts: a heel or toe is down while it is on that line and doesn't move. Each contact's edges are then
 *    timed to a fraction of a frame, by fitting the point's path as still on one side and moving steadily on the
 *    other. Take-off is the first frame of the long flight with no foot down, landing the first frame back down (the
 *    convention of marking by hand).
 * 4. The centre of mass in flight is a free-fall parabola: fitted, it gives the vertical and horizontal take-off
 *    velocity. Its curvature is gravity, which sets the scale at the athlete's own distance from the lens
 *    (pixel-to-metre from gravity, as in Aderinola et al. 2023, arXiv 2302.10749); with markers it doubles as a check
 *    of the markers and the frame rate, and where the markers alone are off, lengths go by it instead.
 * 5. Run-up speed follows the rule the athlete agreed: two floor markers 3 m apart, and the time the hips take
 *    between them (their gap at gravity's scale when the markers are off).
 *
 * Errors come from the fits themselves, from the timing of each event (its own jitter, plus `EVENT_FLOOR_FRAMES`),
 * and for joint angles from the published agreement of markerless pose with marker-based capture
 * (Aleksic et al. 2024, Sensors 24:6624: knee RMSE about 7°, hip 8°).
 */
import { arrayMax, arrayMin } from './array';
import { lowPass } from './barPath';
import { G } from './jump';
import { centreOfMass, distanceToBody, jointAngle, LM, mid, SIDE, type Pose, type Pt, type Side } from './pose';
import { LEVEL_DEG } from './poseSetup';

const { abs, atan2, ceil, hypot, max, min, PI, round, sqrt } = Math;

/** One frame's people, as the page found them. `t` is real time, s (a slow-motion clip's file frames over its capture rate). */
export type PoseFrame = { frame: number; t: number; poses: Pose[] };

/**
 * Two marks on the floor along the run-up, `distanceM` apart, where the athlete tapped them in the picture, and the
 * picture's size (px): where its middle is, and its long side for the lens's angle of view (`LENS_FOV_DEG`). `tapPx`:
 * how well each could be tapped, px of the clip (1 SD), which grows with the clip's size (`TAP_PT`); `TAP_PX` if not given.
 */
export type Markers = { a: Pt; b: Pt; distanceM: number; picture?: { width: number; height: number }; tapPx?: number };

export type TechniqueInput = {
  /** Every frame of the stretch to analyse, in order, at the capture rate. */
  frames: PoseFrame[];
  captureFps: number;
  markers: Markers | null;
  /** A point on the athlete in the picture, when someone else is in it too. */
  target?: Pt | null;
};

export type TechniqueProblem =
  /** Nobody the pose model kept hold of for long enough. */
  | 'no-athlete'
  /** No flight long enough to be a jump. */
  | 'no-jump'
  /** A flight, but no plant before it in the clip. */
  | 'no-plant'
  /** No lines, and the flight found leaves the floor nearly flat, or flat and falling too slowly for the athlete
   *  (`STRIDE_RISE_DEG`): a stride of the run-up, taken for the jump where the floor was read wrong (a run-up that comes
   *  at the camera, a high or rolled phone). */
  | 'unclear-jump'
  /** No lines, and the fall found fits no athlete: on gravity's scale the hips stand further from or closer to the ankles
   *  than any athlete's could (`GRAVITY_LEG_M`), the frame rate set at half the real one or less, or twice it or more
   *  (or, rarely, a fall read wrong at a low frame rate). */
  | 'frame-rate'
  /** The two floor lines were tapped too close together to be 3 m apart: both on the same tape. */
  | 'markers';

export type MetricKey = 'vz' | 'vx' | 'angle' | 'approach' | 'brake' | 'plant' | 'gap' | 'step' | 'knee' | 'trunk';

/** A measured figure and its 95 % error (±, same unit). */
export type Measured = { value: number; error: number; status: 'ok' | 'imprecise' };

/**
 * The widest 95 % error each figure may have and still be shown as a number: the size of change worth acting on.
 * Speeds m/s, angles °, times ms, lengths m. Agreed in the plan (起跳骨架分析方案, 2026-10-28): take-off velocity
 * 0.05 m/s (≈ 2 cm of rise at 3.3 m/s), run-up speed 0.15 m/s, contact 15 ms, take-off angle 3°, joint angles 5°, last
 * step 8 cm. Braking uses the run-up speed's line, and the gap between two feet landing the contact time's.
 */
export const PASS_LINE: Record<MetricKey, number> = {
  vz: 0.05,
  vx: 0.15,
  angle: 3,
  approach: 0.15,
  brake: 0.15,
  plant: 15,
  gap: 15,
  step: 0.08,
  knee: 5,
  trunk: 5,
};

/**
 * The least a pose-based event (a foot down or up) can be off, frames, 95 %: how far a real foot's path strays from
 * the fit's "still, then steady velocity" around the event. A toe speeds up as it peels off rather than leaving at
 * one speed, so the fit puts take-off about a third of a frame late. On top of this floor comes each event's own
 * share from the clip's jitter (see `edgeTime`). Set so the stated errors cover the truth in at least 95 % of
 * synthetic clips filmed fourteen ways (tools/pose-validation); real footage has to confirm it (the plan's gate G2).
 */
export const EVENT_FLOOR_FRAMES = 0.75;

/** Markerless joint angles against marker-based capture, 95 % (1.96 × RMSE; Aleksic et al. 2024: knee 7°, hip/trunk 8°). */
export const KNEE_ERROR_DEG = 14;
export const TRUNK_ERROR_DEG = 16;

/**
 * How far the segment model's centre of mass may drift against the real one over a flight as the limbs move, m: the
 * model's averages aren't this athlete's, and a pose model's points shift a little as joints bend. An assumption, to be
 * checked against the wall reading (the plan's gate G2); spread over the fitted flight it limits the take-off velocities.
 */
export const COM_DRIFT_M = 0.01;

/** Below this frame rate contact times can't be told to the agreed 15 ms. */
export const MIN_CONTACT_FPS = 200;

/** How well a floor marker is tapped (px of the clip, 1 SD): on a frame zoomed in to tap it. */
export const TAP_PX = 4;

/**
 * The same finger on the screen (pt, 1 SD): `TAP_PX` on a 1920-px clip across the portrait page's 360-pt video box,
 * zoomed 4×, is 4 × 4 × 360/1920 = 3 pt. The finger misses by as many points whatever the clip, so a 3840-px one packs
 * twice the px under it: 8. The page sends the clip's px (`Markers.tapPx`), no fewer than `TAP_PX`, so that a smaller
 * clip or a wider screen is never trusted beyond what this was set to.
 */
export const TAP_PT = 3;

/**
 * How far nearer the lens or further a line is tapped than where the hips crossed it (m, 1 SD): on the tape under the
 * runner's body, between the feet, which land a hand's breadth either side of the hips' path, as the screen asks. A tap
 * drawn the same way every time is a lean, not a scatter, and isn't in this figure: leaning 5 cm towards the planted
 * foot at the take-off line, this alone leaves the run-up speed's error holding the truth in 93.5 % of 1000 clips read
 * as tools/pose-validation reads them (`tap-lean`), and at both lines in 92.5 %; folding the lean into the scatter
 * (hypot(8, 5) = 9.4 cm) would still leave 94.8 % and 94.1 %. What holds the rest is the check of the two scales
 * (`scalesApart`): the taps that throw the run-up speed out also pull the lines' scale off gravity's by more than the
 * two can explain, and the gap goes into the error. With it the same clips hold the truth in 97.2 % and 97.4 %; with
 * the share of such a gap that chance could hide added too (`unseen`), both times the slowing through the take-off
 * line (`k`), in 999 of the 1000 at one line and at both.
 */
export const TAP_DEPTH_M = 0.08;

/**
 * The phone's angle of view across the picture's long side, degrees: the iPhone main camera's 26 mm-equivalent lens
 * spans 2·atan(18/26) = 69° of a 36 mm frame (Apple's specifications), and video keeps its width. Zoomed in, the phone
 * sees less, and the errors this sets are wider than need be; through the 0.5× lens it sees more, and they'd be narrow.
 */
export const LENS_FOV_DEG = 70;

/** Shortest flight that is a jump rather than a running stride, s. */
export const MIN_FLIGHT_S = 0.25;

/**
 * With no lines, a flight whose centre of mass leaves the floor flatter than this, degrees above level in the picture,
 * is a run-up stride taken for the jump: `any` whatever its fall, `slowFall` when it also falls too slowly for the
 * athlete (past `GRAVITY_LEG_M`). It is the take-off angle itself, whatever the scale. In the synthetic clips of
 * tools/pose-validation, strides whose fall fits an athlete rose at under 8° (bar one at 39°, every figure marked
 * imprecise), and those that fall too slowly at up to 21.8°. Jumps read flatter than they left the floor on a curved
 * run-up with a hand on the rim: a 28° take-off down to 24.7° at 240 fps, 23.7° at 60 fps and 21° at 30 fps, a 22° one
 * (2.2 m/s up, too little to dunk) down to 15° at 60 fps. Timed at the wrong frame rate the reading spreads: a 46°
 * take-off at half the rate reads 23.7° or more, so `slowFall` sits between it and the strides; at a quarter, anywhere
 * from 9° to 71°. A clip timed wrong is turned away either way: only the advice differs.
 */
const STRIDE_RISE_DEG = { any: 15, slowFall: 22.5 };

/**
 * With no lines, how far above the ankles the hips may stand on gravity's scale, m. At the right frame rate, athletes of
 * 1.50–2.25 m stand 0.47–0.99 m there at 120–240 fps in the synthetic clips of tools/pose-validation, and mostly
 * 0.39–1.27 m at 60 fps. A frame rate set at half the real one or less puts them about 1.8 m or more up, at twice it or
 * more 0.24 m or less: the bounds sit about halfway, on a ratio scale. A frame rate off by less, as 100 fps read as 120,
 * can't be seen. At 60 fps or less a few right ones fall outside: a 1.50 m athlete's fall read fast (about 1 in 400 at
 * 60 fps), or a hand on the rim on a curved run-up that goes unseen and slows the fall (1–3 in 1,000 at 60 fps, 1 in
 * 100 on a 25° run-up, up to 2 m; 1 in 40–100 of a tall athlete's clips at 30 fps; 15–60 % at 25 fps). None checked had
 * a figure marked ok.
 */
const GRAVITY_LEG_M = { min: 0.35, max: 1.35 };

/**
 * The body's size changes by more than this share along a run-up a couple of degrees off the picture: too little to
 * call it curved, but enough to slope the floor. A straight run-up's changes by about 1 % (up to 2 % with twice the
 * jitter, or at 60 fps, in the synthetic clips of tools/pose-validation).
 */
const SLIGHT_CURVE = 0.02;

/**
 * How high above the floor the lens may be, m: the guide puts it about 1 m up on a tripod; a tripod pulled out, or a
 * phone held at chest height, is up to half again as high. A run-up that comes at the camera slopes the floor in the
 * picture in proportion to it (see the take-off's `tilt`), so this is the most it is taken to be.
 */
const LENS_HEIGHT_M = 1.5;

/**
 * Markers and gravity disagree on the scale by more than this share: the lines aren't where the athlete ran, or aren't
 * 3 m apart. A wrong frame rate is off by twice or more (`SCALE_BROKEN`), so it is the lines, and lengths go by gravity.
 */
export const SCALE_MISMATCH = 0.05;
/** By more than this, the frame rate is wrong (a 120 fps clip read as 240 is off by four times). */
export const SCALE_BROKEN = 0.3;

export type QualityFlag =
  /** Fewer frames a second than the guide's 240: events are timed coarser, so contact times and take-off velocity
   *  may come out imprecise. */
  | 'low-fps'
  /** No floor markers: no run-up speed, and lengths come from gravity's scale. */
  | 'no-markers'
  /** The markers' scale and gravity's differ: the lines weren't tapped where the athlete ran, or weren't 3 m apart.
   *  Lengths and the run-up speed go by gravity's scale, unless its fall was cut short (`short-fall`); on a run-up that
   *  comes at the camera (`curved`) the run-up speed stays on the lines'. */
  | 'off-line'
  /** They differ, but gravity's fall was cut short (`hang`): its scale rests on the rise alone, and isn't the better
   *  of the two. Lengths, the run-up speed and the take-off's horizontal velocity stay on the lines' scale, and their
   *  errors take in the gap, as the vertical velocity's does. */
  | 'short-fall'
  /** They differ hugely: the frame rate is wrong, or the markers were tapped wrong. */
  | 'scale-broken'
  /** The pose model lost the athlete for a while. */
  | 'gaps'
  /** The take-off foot was the one away from the camera. */
  | 'far-foot'
  /** The body grows or shrinks over the run-up: it comes at the camera, and lengths and speeds read in the picture are
   *  off by about as much (their errors take that in). Its slant alone puts the lines' scale apart from gravity's
   *  (`off-line`): the run-up speed then stays on the lines' 3 m. */
  | 'curved'
  /** The free fall stops early (a hand on the rim): only the rise is used. */
  | 'hang'
  /** The clip ends before the landing. */
  | 'cut-off'
  /** A moment some figure needs isn't in the clip (before its first frame) or the model lost the athlete there: that
   *  figure is left out. */
  | 'unseen';

export type Contact = {
  foot: Side;
  /** First frame down, and first frame up again (file frames). */
  down: number;
  up: number;
  /** The same two moments to a fraction of a frame: where the foot stops, and where it starts moving off (file frames). */
  downAt: number;
  upAt: number;
  /** Their 95 % errors, frames. */
  downErr: number;
  upErr: number;
  /** Where the toe stood, along the floor (picture px, world-aligned), and how well that is known (px, 95 %). */
  toeX: number;
  toeErr: number;
};

export type TechniqueResult = {
  style: { kind: 'one' | 'two'; foot: Side | null };
  /** File frames: the plant's first foot down, take-off (first frame airborne), landing (each null when not in the clip). */
  events: { plantDown: number | null; takeoff: number; landing: number | null };
  contacts: Contact[];
  penultimate: Contact | null;
  metrics: Partial<Record<MetricKey, Measured>>;
  /** Metres per pixel from the markers and from gravity, and the gravity the markers' scale gives (m/s²). */
  scale: { markers: number | null; gravity: number; gravityWithMarkers: number | null };
  flags: QualityFlag[];
  /** The side of the body facing the camera. */
  nearSide: Side;
  /** The athlete in each input frame (null where the model lost them), with left and right put back where swapped. */
  athlete: (Pose | null)[];
  /** Centre of mass per input frame in the picture (null where lost). */
  com: (Pt | null)[];
};

// ---------------------------------------------------------------------------------------------------------------
// Small numerical helpers.

const median = (xs: number[]): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const quantile = (xs: number[], q: number): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[min(s.length - 1, lo + 1)] - s[lo]) * (i - lo);
};

const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const unit = (a: Pt): Pt => {
  const n = hypot(a.x, a.y);
  return n ? { x: a.x / n, y: a.y / n } : { x: 0, y: -1 };
};

export type PolyFit = { c: number[]; sd: number; se: number[]; cov: number[][] };

/**
 * Least-squares polynomial (degree 1 or 2) through (t, y): coefficients from the constant up, the residual SD, the
 * coefficients' SEs and covariance. Returns null when underdetermined or singular.
 */
export function polyFit(ts: number[], ys: number[], degree: 1 | 2): PolyFit | null {
  const n = ts.length;
  const k = degree + 1;
  if (n <= k || ys.length !== n) return null;
  // Normal equations, solved by Gauss–Jordan: k is 2 or 3, so this is exact enough.
  const A = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const b = new Array<number>(k).fill(0);
  for (let i = 0; i < n; i++) {
    const ti = ts[i];
    const yi = ys[i];
    if (!Number.isFinite(ti) || !Number.isFinite(yi)) return null;
    const p = [1, ti, ti * ti];
    for (let r = 0; r < k; r++) {
      b[r] += p[r] * yi;
      for (let c = 0; c < k; c++) A[r][c] += p[r] * p[c];
    }
  }
  const inv = invert(A);
  if (!inv) return null;
  const c = inv.map((row) => row.reduce((s, v, j) => s + v * b[j], 0));
  if (!c.every(Number.isFinite)) return null;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const f = c[0] + c[1] * ts[i] + (degree === 2 ? c[2] * ts[i] * ts[i] : 0);
    ss += (ys[i] - f) ** 2;
  }
  const sd = sqrt(ss / (n - k));
  return { c, sd, se: inv.map((row, i) => sd * sqrt(max(0, row[i]))), cov: inv.map((row) => row.map((v) => v * sd * sd)) };
}

function invert(m: number[][]): number[][] | null {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (abs(a[r][c]) > abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    if (!Number.isFinite(d) || abs(d) < 1e-12 * max(1, abs(m[c][c]))) return null;
    for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j];
    }
  }
  return a.map((row) => row.slice(n));
}

/**
 * The jitter (SD) of a path sampled every frame, from its second differences, which take out any parabola: for white
 * noise of SD σ they have SD √6·σ. Their median absolute deviation keeps a few odd frames (or a hang's bend) out of it.
 */
function flightJitter(ts: number[], ys: number[], fps: number): number {
  const d2: number[] = [];
  for (let i = 1; i + 1 < ts.length; i++) {
    // Only three frames in a row: a frame the model missed would make the step uneven (allow VFR jitter up to 25%).
    const dt1 = (ts[i] - ts[i - 1]) * fps;
    const dt2 = (ts[i + 1] - ts[i]) * fps;
    if (abs(dt1 - 1) < 0.25 && abs(dt2 - 1) < 0.25) d2.push(ys[i + 1] - 2 * ys[i] + ys[i - 1]);
  }
  if (d2.length < 5) return 0;
  const m = median(d2);
  return (1.4826 * median(d2.map((d) => abs(d - m)))) / sqrt(6);
}

/** Runs of frames where the model lost the athlete up to this long (s) are bridged (`bridge`); longer ones stay empty. */
const MAX_BRIDGE_S = 0.05;

/** Fills runs of NaN up to `maxGap` long by straight lines between their neighbours. */
function bridge(xs: number[], maxGap: number): number[] {
  const out = [...xs];
  let i = 0;
  while (i < out.length) {
    if (!Number.isNaN(out[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && Number.isNaN(out[j])) j++;
    if (i > 0 && j < out.length && j - i <= maxGap) {
      for (let k = i; k < j; k++) out[k] = out[i - 1] + ((out[j] - out[i - 1]) * (k - i + 1)) / (j - i + 1);
    }
    i = j;
  }
  return out;
}

/**
 * The highest cut-off a low-pass gets, as a share of the frame rate (barPath keeps its own to the same): past 0.4 the
 * filter's pre-warp passes Nyquist and it blows up, as a 10 Hz cut-off would on a 24 fps clip.
 */
const MAX_CUTOFF_SHARE = 0.2;

/** Zero-lag low-pass of a series that may have NaN gaps: each stretch between gaps is filtered on its own. */
function smoothSeries(xs: number[], fps: number, cutoff: number): number[] {
  const out = [...xs];
  let i = 0;
  while (i < xs.length) {
    if (Number.isNaN(xs[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < xs.length && !Number.isNaN(xs[j])) j++;
    if (j - i >= 4) {
      const f = lowPass(xs.slice(i, j), fps, min(cutoff, MAX_CUTOFF_SHARE * fps));
      for (let k = i; k < j; k++) out[k] = f[k - i];
    }
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. The athlete.

const hipCentre = (p: Pose) => mid(p[LM.leftHip], p[LM.rightHip]);
/** Shoulder to ankle, a size that doesn't change much as limbs swing. */
const bodySize = (p: Pose) => {
  const d = sub(mid(p[LM.leftShoulder], p[LM.rightShoulder]), mid(p[LM.leftAnkle], p[LM.rightAnkle]));
  return hypot(d.x, d.y);
};

/**
 * Follows each person from frame to frame by their hips and picks the athlete: the one whose skeleton comes nearest
 * `target` (a tap on them) when given, otherwise the one who travels furthest (the runner, not someone standing by).
 */
export function pickAthlete(frames: PoseFrame[], target?: Pt | null): (Pose | null)[] {
  type Track = { last: Pt; lastFrame: number; size: number; picks: Map<number, number> };
  const tracks: Track[] = [];
  frames.forEach((f, fi) => {
    const used = new Set<number>();
    const hips = f.poses.map(hipCentre);
    for (const tr of tracks) {
      if (fi - tr.lastFrame > max(10, frames.length / 4)) continue;
      let best = -1;
      let bestD = Infinity;
      hips.forEach((h, pi) => {
        if (used.has(pi)) return;
        const d = hypot(h.x - tr.last.x, h.y - tr.last.y);
        if (d < bestD) {
          bestD = d;
          best = pi;
        }
      });
      // A hip can move about half a body length between the frames this sees (coarse passes skip frames).
      if (best >= 0 && bestD < 0.6 * tr.size * max(1, fi - tr.lastFrame)) {
        used.add(best);
        tr.picks.set(fi, best);
        tr.last = hips[best];
        tr.lastFrame = fi;
        tr.size = 0.8 * tr.size + 0.2 * bodySize(f.poses[best]);
      }
    }
    hips.forEach((h, pi) => {
      if (!used.has(pi)) tracks.push({ last: h, lastFrame: fi, size: max(1, bodySize(f.poses[pi])), picks: new Map([[fi, pi]]) });
    });
  });
  if (!tracks.length) return frames.map(() => null);
  const hipOf = (fi: number, pi: number) => hipCentre(frames[fi].poses[pi]);
  const score = (tr: Track) => {
    if (target) {
      // The tap can be anywhere on the body: the person nearest it is the one whose skeleton is, not whose hips are.
      let d = Infinity;
      for (const [fi, pi] of tr.picks) d = min(d, distanceToBody(frames[fi].poses[pi], target));
      return -d;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [fi, pi] of tr.picks) {
      const p = hipOf(fi, pi);
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const travel = hypot(maxX - minX, maxY - minY);
    return travel + 0.01 * tr.picks.size;
  };
  const chosen = tracks.reduce((a, b) => (score(b) > score(a) ? b : a));
  return frames.map((f, fi) => (chosen.picks.has(fi) ? f.poses[chosen.picks.get(fi)!] : null));
}

const LEFT_POINTS = Object.values(SIDE.left);
const RIGHT_POINTS = Object.values(SIDE.right);

const swapSides = (p: Pose): Pose => {
  const q = [...p];
  LEFT_POINTS.forEach((li, k) => {
    q[li] = p[RIGHT_POINTS[k]];
    q[RIGHT_POINTS[k]] = p[li];
  });
  return q;
};

/**
 * Puts left and right back where the pose model swapped them for a few frames: each frame's legs are matched to where
 * the previous frames' were heading, and swapped when the other way round fits clearly better.
 */
export function unswap(track: (Pose | null)[]): { poses: (Pose | null)[]; swaps: number } {
  const out: (Pose | null)[] = [];
  let swaps = 0;
  const legs = (p: Pose, s: Side) => [SIDE[s].knee, SIDE[s].ankle, SIDE[s].heel, SIDE[s].toe].map((i) => p[i]);
  for (let i = 0; i < track.length; i++) {
    const p = track[i];
    const prev = out[i - 1];
    if (!p || !prev) {
      out.push(p);
      continue;
    }
    const prev2 = out[i - 2];
    const predict = (s: Side) => legs(prev, s).map((q, k) => (prev2 ? { x: 2 * q.x - legs(prev2, s)[k].x, y: 2 * q.y - legs(prev2, s)[k].y } : q));
    const pl = predict('left');
    const pr = predict('right');
    const cost = (a: Pt[], b: Pt[]) => a.reduce((s, q, k) => s + hypot(q.x - b[k].x, q.y - b[k].y), 0);
    const keep = cost(legs(p, 'left'), pl) + cost(legs(p, 'right'), pr);
    const swap = cost(legs(p, 'right'), pl) + cost(legs(p, 'left'), pr);
    // Only when clearly better: with the legs crossing, both ways fit alike and the labels don't matter.
    if (swap < keep && keep - swap > 0.04 * bodySize(p)) {
      out.push(swapSides(p));
      swaps++;
    } else out.push(p);
  }
  return { poses: out, swaps };
}

/**
 * Which side the pose model takes to be nearer the camera: the side whose hip, knee and ankle it puts nearer (smaller
 * `z`) and sees more surely, over most frames.
 */
function labelledNearSide(track: (Pose | null)[]): Side {
  let votes = 0;
  for (const p of track) {
    if (!p) continue;
    const z = (s: Side) => p[SIDE[s].hip].z + p[SIDE[s].knee].z + p[SIDE[s].ankle].z;
    const v = (s: Side) => p[SIDE[s].hip].v + p[SIDE[s].knee].v + p[SIDE[s].ankle].v;
    const d = z('left') - z('right') + (v('right') - v('left'));
    votes += d > 0 ? 1 : d < 0 ? -1 : 0;
  }
  return votes >= 0 ? 'right' : 'left';
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Up and along the floor.

/** Up in the picture (a unit vector): across the markers' line, else the body's long axis snapped to the picture's edges. */
function upFrom(track: (Pose | null)[], markers: Markers | null): Pt {
  const axes = track.flatMap((p) => (p ? [sub(mid(p[LM.leftShoulder], p[LM.rightShoulder]), mid(p[LM.leftAnkle], p[LM.rightAnkle]))] : []));
  const body = unit({ x: median(axes.map((a) => a.x)), y: median(axes.map((a) => a.y)) });
  if (markers) {
    const along = unit(sub(markers.b, markers.a));
    const perp = { x: along.y, y: -along.x };
    return dot(perp, body) >= 0 ? perp : { x: -perp.x, y: -perp.y };
  }
  // A phone is upright or on its side; the floor fit takes out what tilt is left.
  const cands = [{ x: 0, y: -1 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }];
  return cands.reduce((a, b) => (dot(b, body) > dot(a, body) ? b : a));
}

/** A frame of reference in the picture: X along the floor in the running direction, Y up, both in pixels. */
type Frame = { origin: Pt; xAxis: Pt; up: Pt };
const toWorld = (f: Frame, p: Pt): Pt => ({ x: dot(sub(p, f.origin), f.xAxis), y: dot(sub(p, f.origin), f.up) });
const toPicture = (f: Frame, w: Pt): Pt => ({ x: f.origin.x + w.x * f.xAxis.x + w.y * f.up.x, y: f.origin.y + w.x * f.xAxis.y + w.y * f.up.y });

// ---------------------------------------------------------------------------------------------------------------
// 3. Series.

type Track2 = { x: number[]; y: number[] };
/** Per frame of the stretch: its file frame, real timestamp (s), whether the model lost the athlete there, and the paths (gaps bridged). */
type Series = { frame: number[]; t: number[]; lost: boolean[]; com: Track2; hip: Track2; feet: Record<Side, { heel: Track2; toe: Track2 }> };

function seriesOf(poses: (Pose | null)[], frames: PoseFrame[], f: Frame, maxGap: number, comPic: (Pt | null)[], fps: number): Series {
  const pick = (fn: (p: Pose) => Pt): Track2 => {
    const pts = poses.map((p) => (p ? toWorld(f, fn(p)) : null));
    return { x: bridge(pts.map((q) => (q ? q.x : NaN)), maxGap), y: bridge(pts.map((q) => (q ? q.y : NaN)), maxGap) };
  };
  const comWorld = comPic.map((c) => (c ? toWorld(f, c) : null));
  const com: Track2 = { x: bridge(comWorld.map((q) => (q ? q.x : NaN)), maxGap), y: bridge(comWorld.map((q) => (q ? q.y : NaN)), maxGap) };
  const foot = (s: Side) => ({ heel: pick((p) => p[SIDE[s].heel]), toe: pick((p) => p[SIDE[s].toe]) });
  let validT = frames.length > 0;
  for (let i = 0; i < frames.length; i++) {
    const ti = frames[i].t;
    if (!Number.isFinite(ti) || ti < 0 || (i > 0 && frames[i].frame > frames[i - 1].frame && ti < frames[i - 1].t)) {
      validT = false;
      break;
    }
  }
  const t = validT ? frames.map((fr) => fr.t) : frames.map((fr) => fr.frame / fps);
  return { frame: frames.map((fr) => fr.frame), t, lost: poses.map((p) => !p), com, hip: pick(hipCentre), feet: { left: foot('left'), right: foot('right') } };
}

/** Speed of a point along a smoothed path, px/s, by central differences. */
function speeds(x: number[], y: number[], fps: number): number[] {
  return x.map((_, i) => {
    const a = max(0, i - 1);
    const b = min(x.length - 1, i + 1);
    if (b === a || [x[a], x[b], y[a], y[b]].some(Number.isNaN)) return NaN;
    return (hypot(x[b] - x[a], y[b] - y[a]) * fps) / (b - a);
  });
}

/** The file frame at a fractional index into the series (frames are consecutive in a dense pass, but needn't be). */
function frameAt(s: Series, idx: number): number {
  const i = max(0, min(s.frame.length - 1, Math.floor(idx)));
  const j = min(s.frame.length - 1, i + 1);
  return s.frame[i] + (j > i ? (s.frame[j] - s.frame[i]) * (idx - i) : idx - i);
}

/** Real time (s) at a fractional file frame `f`, linearly interpolated from `s.t` (exact `f / fps` on CFR clips). */
function timeOfFrame(s: Series, f: number, fps: number): number {
  const n = s.frame.length;
  if (!n) return f / fps;
  if (f <= s.frame[0]) return s.t[0] + (f - s.frame[0]) / fps;
  if (f >= s.frame[n - 1]) return s.t[n - 1] + (f - s.frame[n - 1]) / fps;
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const m = (lo + hi) >> 1;
    if (s.frame[m] <= f) lo = m;
    else hi = m;
  }
  const df = s.frame[hi] - s.frame[lo];
  return df > 0 ? s.t[lo] + ((f - s.frame[lo]) / df) * (s.t[hi] - s.t[lo]) : s.t[lo];
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Contacts.

/** A foot point stands still if it moves slower than this (m/s): planted feet don't move, swinging ones do metres a second. */
const STILL_MS = 0.8;
/** Smoothing for that speed, Hz: low enough that a pose model's jitter doesn't read as motion (the edges are timed on the raw path). */
const STILL_CUTOFF_HZ = 10;
/** How far above the fitted floor (m) a heel or toe may sit and still be down: a pose model's foot jitter. */
const FLOOR_TOL_M = 0.025;
/** Shortest contact (s): shorter "contacts" are a swinging foot passing low. */
const MIN_CONTACT_S = 0.04;

/** A heel or toe: its raw path, its smoothed position, and whether it stands still. */
type PointTrace = Track2 & { sx: number[]; sy: number[]; still: boolean[] };
type FootTrace = { heel: PointTrace; toe: PointTrace };

function footTraces(s: Series, fps: number, scale: number): Record<Side, FootTrace> {
  const trace = (pt: Track2): PointTrace => {
    const sx = smoothSeries(pt.x, fps, STILL_CUTOFF_HZ);
    const sy = smoothSeries(pt.y, fps, STILL_CUTOFF_HZ);
    return { ...pt, sx, sy, still: speeds(sx, sy, fps).map((v) => !Number.isNaN(v) && v * scale < STILL_MS) };
  };
  return {
    left: { heel: trace(s.feet.left.heel), toe: trace(s.feet.left.toe) },
    right: { heel: trace(s.feet.right.heel), toe: trace(s.feet.right.toe) },
  };
}

/**
 * The floor along the picture's floor axis, where each foot stands. The far foot stands further from the lens, so with
 * the phone above the floor it stands a few pixels higher in the picture. `level` is read near each spot from that
 * foot's still points around it (a run-up that comes in at an angle has its floor at another height in the picture
 * than the take-off spot's); `c1` is the slope of the line through all of them.
 */
/** `hidden`: the slope (rad) the fit can't see, across the band of still heels and toes over the run-up (`fitFloor`). */
type Floor = { c1: number; level: (x: number, side: Side) => number; on: number; hidden: number };

type StillSet = { X: number[]; Y: number[] };
type StillRaw = { rx: number[]; ry: number[]; sx: number[]; sy: number[] };

/** Where the heels and toes stood still (raw x/y and smoothed sx/sy so releveling can rotate still points directly).
 *  When `maxComY` is given, frames whose COM is far above the running baseline (e.g. hanging still from the rim) are excluded. */
function stillRawPoints(traces: Record<Side, FootTrace>, side: Side, comY?: number[], maxComY = Infinity): StillRaw {
  const rx: number[] = [];
  const ry: number[] = [];
  const sx: number[] = [];
  const sy: number[] = [];
  for (const pt of [traces[side].heel, traces[side].toe]) {
    const { still, x, y, sx: psx, sy: psy } = pt;
    for (let i = 0; i < still.length; i++) {
      if (still[i] && !Number.isNaN(psy[i]) && !Number.isNaN(x[i])) {
        if (comY && !Number.isNaN(comY[i]) && comY[i] > maxComY) continue;
        rx.push(x[i]);
        ry.push(y[i]);
        sx.push(psx[i]);
        sy.push(psy[i]);
      }
    }
  }
  return { rx, ry, sx, sy };
}

/** First index in sorted `xs` with `xs[i] >= target`. */
function lowerBoundF64(xs: Float64Array, target: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index in sorted `xs` with `xs[i] > target`. */
function upperBoundF64(xs: Float64Array, target: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** In-place Hoare quickselect on `arr[0..len-1]`, leaving the `k`-th smallest at `arr[k]` and all larger elements to its right. */
function quickselect(arr: Float64Array, len: number, k: number): number {
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    // Median-of-three pivot avoids worst-case quadratic behavior on sorted or nearly sorted slices.
    let a = arr[lo];
    let b = arr[mid];
    let c = arr[hi];
    if (a > b) {
      arr[lo] = b;
      arr[mid] = a;
      const t = a;
      a = b;
      b = t;
    }
    if (b > c) {
      arr[mid] = c;
      arr[hi] = b;
      b = c;
      if (a > b) {
        arr[lo] = b;
        arr[mid] = a;
      }
    }
    const pivot = arr[mid];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (arr[i] < pivot) i++;
      while (arr[j] > pivot) j--;
      if (i <= j) {
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
        i++;
        j--;
      }
    }
    if (j < k) lo = i;
    if (k < i) hi = j;
  }
  return arr[k];
}

/** Exact linear-interpolated `q`-quantile of `src[lo..hi-1]` using a reused scratch buffer. */
function quantileSlice(src: Float64Array, lo: number, hi: number, q: number, scratch: Float64Array): number {
  const len = hi - lo;
  for (let i = 0; i < len; i++) scratch[i] = src[lo + i];
  const pos = (len - 1) * q;
  const k0 = Math.floor(pos);
  const v0 = quickselect(scratch, len, k0);
  const frac = pos - k0;
  if (frac === 0 || k0 + 1 >= len) return v0;
  let v1 = scratch[k0 + 1];
  for (let i = k0 + 2; i < len; i++) if (scratch[i] < v1) v1 = scratch[i];
  return v0 + (v1 - v0) * frac;
}

/** Fenwick tree over ranks `1..m` for O(log m) sliding-window order statistics. */
function makeBit(m: number, valByRank: Float64Array) {
  const tree = new Int32Array(m + 1);
  let topBit = 1;
  while ((topBit << 1) <= m) topBit <<= 1;
  const add = (rank: number, delta: number) => {
    for (let i = rank; i <= m; i += i & -i) tree[i] += delta;
  };
  const kth = (target: number): number => {
    let idx = 0;
    let acc = 0;
    for (let step = topBit; step > 0; step >>= 1) {
      const next = idx + step;
      if (next <= m && acc + tree[next] < target) {
        idx = next;
        acc += tree[next];
      }
    }
    return valByRank[idx + 1];
  };
  const q30 = (len: number): number => {
    const pos = (len - 1) * 0.3;
    const k0 = Math.floor(pos);
    const v0 = kth(k0 + 1);
    const frac = pos - k0;
    if (frac === 0 || k0 + 1 >= len) return v0;
    const v1 = kth(k0 + 2);
    return v0 + (v1 - v0) * frac;
  };
  return { add, q30 };
}

type PreparedSide = {
  m: number;
  sx: Float64Array;
  sv: Float64Array;
  allQ30: number | null;
  scratch: Float64Array;
  cacheLo: number;
  cacheHi: number;
  cacheVal: number;
};

/**
 * A robust floor from already-extracted still points per side. Mathematically identical to `fitFloor`, using
 * pre-filtered sorted arrays + Fenwick-tree sliding windows for `on` (O(M log M)) and binary search + Quickselect
 * with window caching for `level(x, side)`.
 */
function fitFloorFromStill(own: Record<Side, StillSet>, nearPx: number, offPx: number): Floor | null {
  const totalBoth = own.left.X.length + own.right.X.length;
  if (totalBoth < 6) return null;
  const bothX = new Array<number>(totalBoth);
  const bothY = new Array<number>(totalBoth);
  let bi = 0;
  for (const side of ['left', 'right'] as const) {
    const xs = own[side].X;
    const ys = own[side].Y;
    for (let i = 0; i < xs.length; i++) {
      bothX[bi] = xs[i];
      bothY[bi] = ys[i];
      bi++;
    }
  }
  const cut = quantile(bothY, 0.6);
  let X: number[] = [];
  let Y: number[] = [];
  for (let i = 0; i < totalBoth; i++) {
    if (bothY[i] <= cut) {
      X.push(bothX[i]);
      Y.push(bothY[i]);
    }
  }
  let c0 = median(Y);
  let c1 = 0;
  for (let it = 0; it < 3 && X.length > 4; it++) {
    if (arrayMax(X) - arrayMin(X) > 1) {
      const pf = polyFit(X, Y, 1);
      if (pf) [c0, c1] = pf.c;
    }
    const res = new Array<number>(X.length);
    const absRes = new Array<number>(X.length);
    for (let i = 0; i < X.length; i++) {
      const r = Y[i] - (c0 + c1 * X[i]);
      res[i] = r;
      absRes[i] = abs(r);
    }
    const mad = median(absRes) * 1.4826 + 1e-9;
    const lim = 3 * mad;
    const nextX: number[] = [];
    const nextY: number[] = [];
    for (let i = 0; i < X.length; i++) {
      if (absRes[i] <= lim) {
        nextX.push(X[i]);
        nextY.push(Y[i]);
      }
    }
    X = nextX;
    Y = nextY;
  }

  const prepare = (side: Side): PreparedSide => {
    const { X: xs, Y: ys } = own[side];
    const kept: number[] = [];
    for (let i = 0; i < xs.length; i++) {
      if (abs(ys[i] - (c0 + c1 * xs[i])) <= offPx) kept.push(i);
    }
    kept.sort((a, b) => xs[a] - xs[b]);
    const m = kept.length;
    const sx = new Float64Array(m);
    const sv = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      const idx = kept[i];
      sx[i] = xs[idx];
      sv[i] = ys[idx] - c1 * xs[idx];
    }
    const scratch = new Float64Array(m);
    const allQ30 = m >= 8 ? quantileSlice(sv, 0, m, 0.3, scratch) : null;
    return { m, sx, sv, allQ30, scratch, cacheLo: -1, cacheHi: -1, cacheVal: 0 };
  };
  const prep: Record<Side, PreparedSide> = { left: prepare('left'), right: prepare('right') };

  const heightNear = (side: Side, x: number): number | null => {
    const s = prep[side];
    if (s.m < 8) return null;
    for (let pass = 0; pass < 2; pass++) {
      const reach = pass === 0 ? nearPx : 2 * nearPx;
      const lo = lowerBoundF64(s.sx, x - reach);
      const hi = upperBoundF64(s.sx, x + reach);
      if (hi - lo >= 8) {
        if (lo === 0 && hi === s.m) return s.allQ30;
        if (lo === s.cacheLo && hi === s.cacheHi) return s.cacheVal;
        const val = quantileSlice(s.sv, lo, hi, 0.3, s.scratch);
        s.cacheLo = lo;
        s.cacheHi = hi;
        s.cacheVal = val;
        return val;
      }
    }
    return s.allQ30;
  };
  const level = (x: number, side: Side): number => (heightNear(side, x) ?? heightNear(side === 'left' ? 'right' : 'left', x) ?? c0) + c1 * x;

  // How many still points it puts on the floor, computed in O(M log M) via sliding Fenwick trees.
  let on = 0;
  for (const side of ['left', 'right'] as const) {
    const { X: qxs, Y: qys } = own[side];
    const qn = qxs.length;
    if (!qn) continue;
    const other: Side = side === 'left' ? 'right' : 'left';
    const active = prep[side].m >= 8 ? prep[side] : prep[other].m >= 8 ? prep[other] : null;
    if (!active) {
      for (let i = 0; i < qn; i++) if (abs(qys[i] - (c0 + c1 * qxs[i])) <= offPx) on++;
      continue;
    }
    const qOrder = new Int32Array(qn);
    for (let i = 0; i < qn; i++) qOrder[i] = i;
    qOrder.sort((a, b) => qxs[a] - qxs[b]);

    const m = active.m;
    const vOrder = new Int32Array(m);
    for (let i = 0; i < m; i++) vOrder[i] = i;
    vOrder.sort((a, b) => active.sv[a] - active.sv[b]);
    const rankOf = new Int32Array(m);
    const valByRank = new Float64Array(m + 1);
    for (let r = 0; r < m; r++) {
      rankOf[vOrder[r]] = r + 1;
      valByRank[r + 1] = active.sv[vOrder[r]];
    }
    const bit1 = makeBit(m, valByRank);
    const bit2 = makeBit(m, valByRank);
    const sx = active.sx;
    let lo1 = 0, hi1 = 0, lo2 = 0, hi2 = 0;
    const near2 = 2 * nearPx;
    for (let qi = 0; qi < qn; qi++) {
      const idx = qOrder[qi];
      const qx = qxs[idx];
      const qy = qys[idx];
      const r1Hi = qx + nearPx;
      const r1Lo = qx - nearPx;
      while (hi1 < m && sx[hi1] <= r1Hi) bit1.add(rankOf[hi1++], 1);
      while (lo1 < hi1 && sx[lo1] < r1Lo) bit1.add(rankOf[lo1++], -1);
      const r2Hi = qx + near2;
      const r2Lo = qx - near2;
      while (hi2 < m && sx[hi2] <= r2Hi) bit2.add(rankOf[hi2++], 1);
      while (lo2 < hi2 && sx[lo2] < r2Lo) bit2.add(rankOf[lo2++], -1);
      const c1Len = hi1 - lo1;
      const c2Len = hi2 - lo2;
      const hVal = c1Len >= 8 ? bit1.q30(c1Len) : c2Len >= 8 ? bit2.q30(c2Len) : active.allQ30!;
      if (abs(qy - (hVal + c1 * qx)) <= offPx) on++;
    }
  }

  const band: number[] = [];
  for (let i = 0; i < totalBoth; i++) {
    const r = bothY[i] - (c0 + c1 * bothX[i]);
    if (abs(r) <= offPx) band.push(r);
  }
  const span = arrayMax(bothX) - arrayMin(bothX);
  const hidden = band.length > 4 && span > 0 ? Math.atan((quantile(band, 0.95) - quantile(band, 0.05)) / span) : 0;
  return { c1, level, on, hidden };
}

/**
 * A robust floor. The slope from both feet's still points (their lower part: still points include a heel lifting in
 * push-off), trimmed three times; the height under a spot from that foot's still points within `nearPx` of it, or all
 * of them when there are too few near, leaving out any more than `offPx` off the line (feet held still in the air, as
 * when hanging on the rim). Keeping the lower part hides a slope across the band the still points make about the line
 * (heel and toe, the near foot and the far one; 5–95 %): over the run-up's span, that is `hidden`.
 */
function fitFloor(traces: Record<Side, FootTrace>, nearPx: number, offPx: number): Floor | null {
  const left = stillRawPoints(traces, 'left');
  const right = stillRawPoints(traces, 'right');
  return fitFloorFromStill({ left: { X: left.rx, Y: left.sy }, right: { X: right.rx, Y: right.sy } }, nearPx, offPx);
}

/**
 * When a point stops ('down') or starts moving ('up'), as a fractional index, and its 95 % error in frames. Where it
 * stands still is known from the contact (`still`: the median over the part of the stance it is planted for, and its
 * jitter). Around the rough edge `at`, the raw path in a fixed window of 40 ms either side is fitted as standing there on
 * one side of a moment and moving away at a steady velocity on the other, for each moment in turn; the moment whose fit
 * leaves the least residual is the edge, and the window is moved there and fitted again until it settles. Every moment
 * is judged on the same points, so jitter can't favour one by leaving its worst points out.
 *
 * A foot coming down is timed on its height alone: a swinging foot brakes hard along the floor just before it strikes
 * (a steady-velocity fit would put the strike early), but keeps falling at an even speed until it lands. A foot
 * leaving is timed on both: it goes off with the body.
 *
 * The error is the range of moments whose fit is not clearly worse than the best (a likelihood-ratio interval: the
 * residual within 3.84 jitter variances of the least, with the jitter raised to the fit's own scatter when the path
 * doesn't follow the model), so a clip that leaves the moment open says so; on top of it comes the floor for how real
 * paths stray from the fit. Null when there is too little path either side.
 */
function edgeTime(
  pt: Track2,
  at: number,
  kind: 'down' | 'up',
  fps: number,
  contact: [number, number],
  still: Pt & { sd: number },
  scale: number,
): { t: number; err: number } | null {
  const isUp = kind === 'up';
  const half = max(4, round(0.04 * fps));
  // The slowest a foot that is moving goes (px a frame): slower is standing still.
  const minSpeed = STILL_MS / scale / fps;
  const maxWin = 2 * half + 2;
  const idx = new Int32Array(maxWin);
  const u = new Float64Array(maxWin);
  const dx = new Float64Array(maxWin);
  const dy = new Float64Array(maxWin);
  const pU = new Float64Array(maxWin + 1);
  const pU2 = new Float64Array(maxWin + 1);
  const pDx = new Float64Array(maxWin + 1);
  const pUDx = new Float64Array(maxWin + 1);
  const pDy = new Float64Array(maxWin + 1);
  const pUDy = new Float64Array(maxWin + 1);
  const maxCurve = Math.ceil((2 * half) / 0.05) + 4;
  let curveT = new Float64Array(maxCurve);
  let curveRss = new Float64Array(maxCurve);
  const signY = isUp ? 1 : -1;

  let t = at;
  let fitT = 0;
  let fitRss = Infinity;
  let fitN = 0;
  let fitLen = 0;
  for (let iter = 0; iter < 4; iter++) {
    const c = round(t);
    const lo = isUp ? max(contact[0], c - half) : max(0, c - half);
    const hi = !isUp ? min(contact[1] - 1, c + half) : min(pt.x.length - 1, c + half);
    let m = 0;
    let dd = 0;
    for (let i = lo; i <= hi; i++) {
      const xi = pt.x[i];
      const yi = pt.y[i];
      if (Number.isNaN(xi) || Number.isNaN(yi)) continue;
      const dxi = isUp ? xi - still.x : 0;
      const dyi = yi - still.y;
      const ui = i - c;
      idx[m] = i;
      u[m] = ui;
      dx[m] = dxi;
      dy[m] = dyi;
      dd += dxi * dxi + dyi * dyi;
      pU[m + 1] = pU[m] + ui;
      pU2[m + 1] = pU2[m] + ui * ui;
      pDx[m + 1] = pDx[m] + dxi;
      pUDx[m + 1] = pUDx[m] + ui * dxi;
      pDy[m + 1] = pDy[m] + dyi;
      pUDy[m + 1] = pUDy[m] + ui * dyi;
      m++;
    }
    if (m < 6) return null;
    const totU = pU[m], totU2 = pU2[m], totDx = pDx[m], totUDx = pUDx[m], totDy = pDy[m], totUDy = pUDy[m];
    // Moments with at least two points either side, and no further than two windows from the rough edge.
    const first = max(idx[1] + 0.05, at - 2 * half);
    const last = min(idx[m - 2] - 0.05, at + 2 * half);
    const steps = first <= last + 1e-9 ? Math.floor((last + 1e-9 - first) / 0.05) + 1 : 0;
    if (steps <= 0) return null;
    if (steps > curveT.length) {
      curveT = new Float64Array(steps);
      curveRss = new Float64Array(steps);
    }
    let bestT = first;
    let bestRss = Infinity;
    let ptr = 0;
    for (let k = 0; k < steps; k++) {
      const t0 = first + k * 0.05;
      const u0 = t0 - c;
      let gg: number;
      let gx: number;
      let gy: number;
      if (isUp) {
        while (ptr < m && idx[ptr] <= t0) ptr++;
        const cnt = m - ptr;
        const su = totU - pU[ptr];
        const su2 = totU2 - pU2[ptr];
        const sdx = totDx - pDx[ptr];
        const sudx = totUDx - pUDx[ptr];
        const sdy = totDy - pDy[ptr];
        const sudy = totUDy - pUDy[ptr];
        gg = su2 - 2 * u0 * su + cnt * u0 * u0;
        gx = sudx - u0 * sdx;
        gy = sudy - u0 * sdy;
      } else {
        while (ptr < m && idx[ptr] < t0) ptr++;
        const cnt = ptr;
        const su = pU[ptr];
        const su2 = pU2[ptr];
        const sdy = pDy[ptr];
        const sudy = pUDy[ptr];
        gg = su2 - 2 * u0 * su + cnt * u0 * u0;
        gx = 0;
        gy = sudy - u0 * sdy;
      }
      // Least squares velocity through the still point; a foot leaving goes up, one landing comes down (vy·g > 0),
      // and at no less than the slowest a moving foot goes.
      let vx = gx / gg;
      let vy = gy / gg;
      if (vy * signY < 0) vy = 0;
      const speed = hypot(vx, vy);
      if (speed < minSpeed) {
        const f = speed > 0 ? minSpeed / speed : 0;
        vx *= f;
        vy = speed > 0 ? vy * f : isUp ? minSpeed : -minSpeed;
      }
      const rss = dd - 2 * (vx * gx + vy * gy) + (vx * vx + vy * vy) * gg;
      curveT[k] = t0;
      curveRss[k] = rss;
      if (rss < bestRss) {
        bestRss = rss;
        bestT = t0;
      }
    }
    const moved = abs(bestT - t);
    t = bestT;
    fitT = bestT;
    fitRss = bestRss;
    fitN = m * (isUp ? 2 : 1);
    fitLen = steps;
    if (moved < 0.5) break;
  }
  if (!fitLen) return null;
  const variance = max(still.sd * still.sd, fitRss / max(1, fitN - 2));
  const limit = fitRss + 3.84 * variance;
  let minIn = Infinity;
  let maxIn = -Infinity;
  for (let k = 0; k < fitLen; k++) {
    if (curveRss[k] <= limit) {
      const t0 = curveT[k];
      if (t0 < minIn) minIn = t0;
      if (t0 > maxIn) maxIn = t0;
    }
  }
  const spread = max(fitT - minIn, maxIn - fitT);
  return { t: fitT, err: hypot(spread, EVENT_FLOOR_FRAMES) };
}

/**
 * An edge timed next to a run of frames where the model lost the athlete (motion blur at the fastest moments): the
 * path bridged across the run is a guess, and the fit puts the edge at one end of it while the real one may be
 * anywhere inside. So its error reaches across a run of two or more lost frames next to it. One lost frame, bridged by
 * its neighbours' mean, stays within the fit's own error.
 */
function acrossGap(
  e: { t: number; err: number },
  lost: boolean[],
  fps: number,
  downBefore?: (k: number) => boolean,
  downAfter?: (k: number) => boolean,
): { t: number; err: number } {
  if (!Number.isFinite(e.err)) return e;
  const reach = max(4, round(0.04 * fps));
  const c = round(e.t);
  let err = e.err;
  let k = max(0, c - reach);
  while (k > 0 && lost[k] && lost[k - 1]) k--;
  for (; k <= min(lost.length - 1, c + reach); k++) {
    if (!lost[k]) continue;
    let b = k;
    while (b + 1 < lost.length && lost[b + 1]) b++;
    // The edge lies between the last frame seen before the run and the first after it. The path bridged across the
    // run can pull the fit off its end by about the run's length, but no further: a run further from the edge than
    // that and the edge's own error, with frames seen in between, can't hold it.
    const len = b - k + 1;
    // A touch-down: frames before the run that show the foot at the floor's height may be the contact already, too
    // few to count as one; then the edge is before them.
    let from = k - 1;
    while (downBefore && from > 0 && (lost[from] || downBefore(from))) from--;
    // A take-off: frames after the run that show the toe still where it stood may be the contact going on, too few to
    // count as one (their stillness can't be read next to the run); then the edge is after them.
    let to = b + 1;
    while (downAfter && to < lost.length && (lost[to] || downAfter(to))) to++;
    if (b > k && k - 1 - len <= e.t + e.err && b + 1 + len >= e.t - e.err) {
      // Across a run too long to bridge, an edge timed before its end was fitted on the frames before it alone: it is
      // where the foot was last seen still, and with the foot still there after the run, the moment it left wasn't seen
      // at all. One timed after the run was seen there.
      if (to > b + 1 && len > round(MAX_BRIDGE_S * fps) && e.t < b + 1) return { t: e.t, err: Infinity };
      err = max(err, hypot(max(e.t - from, to - e.t), EVENT_FLOOR_FRAMES));
    }
    k = b;
  }
  return { t: e.t, err };
}

/** Where a heel or toe stood between two indices: the median of its smoothed height. */
function standingHeight(pt: PointTrace, from: number, to: number): number {
  return median(pt.sy.slice(from, to).filter((y) => !Number.isNaN(y)));
}

/** Two timings of one moment, weighted by their errors; the error is the better one's (their floor is shared). */
function together(a: { t: number; err: number }, b: { t: number; err: number }): { t: number; err: number } {
  const wa = 1 / (a.err * a.err);
  const wb = 1 / (b.err * b.err);
  return { t: (a.t * wa + b.t * wb) / (wa + wb), err: min(a.err, b.err) };
}

function contactsOf(traces: Record<Side, FootTrace>, s: Series, floor: Floor, fps: number, scale: number): Contact[] {
  const tol = FLOOR_TOL_M / scale;
  const minLen = max(2, round(MIN_CONTACT_S * fps));
  const out: Contact[] = [];
  for (const side of ['left', 'right'] as const) {
    const on = (pt: PointTrace, i: number) => pt.still[i] && !Number.isNaN(pt.sy[i]) && pt.sy[i] - floor.level(pt.x[i], side) <= tol;
    const { heel, toe } = traces[side];
    const down = s.frame.map((_, i) => on(heel, i) || on(toe, i));
    // Runs of frames down. Jitter breaks a contact into pieces: a foot can't take a step in 60 ms, so pieces that
    // close and with the toe where it was are one contact. Then keep runs long enough to be contacts.
    const runs: [number, number][] = [];
    for (let i = 0; i < down.length; ) {
      if (!down[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j < down.length && down[j]) j++;
      runs.push([i, j]);
      i = j;
    }
    const toeNear = (a: number, b: number) => median(toe.x.slice(a, b).filter((v) => !Number.isNaN(v)));
    const merged: [number, number][] = [];
    for (const r of runs) {
      const prev = merged.at(-1);
      // Frames the model lost in between don't count: the foot can't be seen there, not seen in the air.
      if (prev && s.lost.slice(prev[1], r[0]).filter((l) => !l).length <= 0.06 * fps && abs(toeNear(max(prev[0], prev[1] - 5), prev[1]) - toeNear(r[0], min(r[1], r[0] + 5))) * scale < 0.1) prev[1] = r[1];
      else merged.push([...r]);
    }
    for (const [i, j] of merged) {
      if (j - i >= minLen) {
        const half = i + ((j - i) >> 1);
        const at = (pt: PointTrace, a: number, b: number) => {
          const xs = pt.x.slice(a, b).filter((v) => !Number.isNaN(v));
          const ys = pt.y.slice(a, b).filter((v) => !Number.isNaN(v));
          const x = median(xs);
          const y = median(ys);
          // Jitter of a still point, from how far it strays from where it stands (MAD, both directions pooled).
          const sd = median([...xs.map((v) => abs(v - x)), ...ys.map((v) => abs(v - y))]) * 1.4826;
          return { x, y, sd };
        };
        const unknown = { t: NaN, err: Infinity };
        // A touch-down is in the clip only if the foot is seen in the air before it, heel and toe above where they then
        // stand: a clip that starts inside the contact shows the foot down from its first frame, even where the model
        // missed that frame or the filter's start reads its jitter as motion.
        const stand = { heel: at(heel, i, half), toe: at(toe, i, half) };
        // For as long as the shortest contact: one frame above it can be jitter that a stretch's first frame keeps
        // unsmoothed, with the toe still coming down after a heel strike.
        let airRun = 0;
        let seenInAir = false;
        for (let k = 0; k < i && !seenInAir; k++) {
          airRun = !s.lost[k] && heel.sy[k] - stand.heel.y > tol && toe.sy[k] - stand.toe.y > tol ? airRun + 1 : 0;
          seenInAir = airRun >= minLen;
        }
        const downs = seenInAir ? [heel, toe].flatMap((pt) => edgeTime(pt, i, 'down', fps, [i, j], pt === heel ? stand.heel : stand.toe, scale) ?? []) : [];
        // The heel or the toe, whichever comes down first.
        const atFloor = (k: number) => [heel, toe].some((pt) => pt.sy[k] - floor.level(pt.x[k], side) <= tol);
        const dn = acrossGap(downs.length ? downs.reduce((a, b) => (b.t < a.t ? b : a)) : { ...unknown, t: i - 0.5 }, s.lost, fps, atFloor);
        // The toe at the height it stood at in the contact's second half: its own floor, which holds where a floor fitted
        // through feet hanging from the rim doesn't.
        const toeY = standingHeight(toe, half, j);
        const toeDown = (k: number) => abs(toe.sy[k] - toeY) <= tol;
        const up = acrossGap(j === down.length ? { ...unknown, t: j } : (edgeTime(toe, j, 'up', fps, [i, j], at(toe, half, j), scale) ?? { ...unknown, t: j - 0.5 }), s.lost, fps, undefined, toeDown);
        const downAt = frameAt(s, dn.t);
        const upAt = frameAt(s, max(up.t, dn.t + 1));
        // The toe's place: the median over the part of the stance it is planted for, good to 1.25σ/√n (1 SD).
        const stance = toe.x.slice(half, j).filter((x) => !Number.isNaN(x));
        const toeX = median(stance);
        const toeErr = (1.96 * 1.2533 * median(stance.map((x) => abs(x - toeX))) * 1.4826) / sqrt(max(1, stance.length));
        out.push({ foot: side, down: ceil(downAt - 1e-6), up: ceil(upAt - 1e-6), downAt, upAt, downErr: dn.err, upErr: up.err, toeX, toeErr });
      }
    }
  }
  return out.sort((x, y) => x.downAt - y.downAt);
}

// ---------------------------------------------------------------------------------------------------------------
// 5. The jump.

/**
 * The long flight: the longest stretch with neither foot down that lasts at least `MIN_FLIGHT_S` and follows a
 * contact. Returns its start and end in file frames (fractional): the last foot up and the first foot back down, or
 * the clip's end.
 */
function flightOf(contacts: Contact[], s: Series, fps: number): { from: number; to: number; landed: boolean } | null {
  const end = s.frame[s.frame.length - 1] + 1;
  let best: { from: number; to: number; landed: boolean } | null = null;
  let busyUntil = -Infinity;
  const consider = (from: number, to: number, landed: boolean) => {
    if (from > -Infinity && (to - from) / fps >= MIN_FLIGHT_S && (!best || to - from > best.to - best.from)) best = { from, to, landed };
  };
  for (const c of contacts) {
    if (c.downAt > busyUntil) consider(busyUntil, c.downAt, true);
    busyUntil = max(busyUntil, c.upAt);
  }
  consider(busyUntil, end, false);
  return best;
}

/** Which side faces the camera: the right side when the athlete runs towards the picture's clockwise side of up. */
function nearSideOf(run: Pt, up: Pt): Side {
  return dot(run, { x: -up.y, y: up.x }) > 0 ? 'right' : 'left';
}

const measured = (key: MetricKey, value: number, error: number): Measured => ({ value, error, status: error <= PASS_LINE[key] ? 'ok' : 'imprecise' });

/**
 * Analyses a run-up jump. Problems with the clip come back as `{ ok: false, problem }`; only a programming error throws.
 */
export function analyseTechnique(input: TechniqueInput): { ok: true; result: TechniqueResult } | { ok: false; problem: TechniqueProblem } {
  const { frames, captureFps: fps, markers } = input;
  if (!Number.isFinite(fps) || fps <= 0) return { ok: false, problem: 'frame-rate' };
  if (
    markers &&
    (!Number.isFinite(markers.distanceM) ||
      markers.distanceM <= 0 ||
      !Number.isFinite(markers.a.x) ||
      !Number.isFinite(markers.a.y) ||
      !Number.isFinite(markers.b.x) ||
      !Number.isFinite(markers.b.y))
  ) {
    return { ok: false, problem: 'markers' };
  }
  if (!frames.length) return { ok: false, problem: 'no-athlete' };
  const flags: QualityFlag[] = [];
  const picked = pickAthlete(frames, input.target);
  const found = picked.filter(Boolean).length;
  if (found < max(10, 0.5 * frames.length)) return { ok: false, problem: 'no-athlete' };
  if (found < 0.95 * frames.length) flags.push('gaps');

  // Rough scale for thresholds (m/px): the markers, or a leg (hip to ankle) of about 0.9 m.
  const legPx = median(picked.flatMap((p) => (p ? [hypot(p[LM.leftHip].x - p[LM.leftAnkle].x, p[LM.leftHip].y - p[LM.leftAnkle].y)] : [])));
  const markerPx = markers ? hypot(markers.b.x - markers.a.x, markers.b.y - markers.a.y) : null;
  // Lines 3 m apart are over three legs apart in the picture: less than one, and both were tapped on the same tape.
  if (markerPx != null && markerPx < legPx) return { ok: false, problem: 'markers' };
  const markerScale = markers && markerPx ? markers.distanceM / markerPx : null;
  const roughScale = markerScale ?? 0.9 / max(1, legPx);
  // How well each line was tapped, px of this clip (1 SD).
  const tapPx = markers?.tapPx ?? TAP_PX;
  // How far a line's tap is off across `dir` (px, 1 SD): the finger, and where along its tape it was tapped
  // (`TAP_DEPTH_M`). Tapped δ nearer the lens than the hips' path, a point sits further from the picture's middle by δ/d
  // of its offset there, d = f/k the distance: f the focal length (px), k the lines' px per m.
  const tapOff = (p: Pt, dir: Pt): number => {
    if (!markers?.picture || markerPx == null) return tapPx;
    const { width, height } = markers.picture;
    const f = max(width, height) / 2 / Math.tan((LENS_FOV_DEG * PI) / 360);
    const off = abs(dot(sub(p, { x: width / 2, y: height / 2 }), dir));
    return hypot(tapPx, (off * TAP_DEPTH_M * markerPx) / markers.distanceM / f);
  };

  // Up, then the running direction along the floor, and the side that faces the camera.
  let up = upFrom(picked, markers);
  const runDir = (() => {
    const known = picked.flatMap((p) => (p ? [hipCentre(p)] : []));
    const half = known.slice(0, max(2, known.length >> 1));
    const d = sub(half[half.length - 1], half[0]);
    const across = { x: -up.y, y: up.x };
    return dot(d, across) >= 0 ? across : { x: up.y, y: -up.x };
  })();
  const near = nearSideOf(runDir, up);
  // The model may have the sides the wrong way round throughout, not just for a few frames: the side it takes to be
  // nearer the camera has to be the one the running direction puts there.
  let { poses: athlete } = unswap(picked);
  if (labelledNearSide(athlete) !== near) athlete = athlete.map((p) => (p ? swapSides(p) : null));

  let frame: Frame = { origin: markers ? markers.a : { x: 0, y: 0 }, xAxis: runDir, up };
  const frame0 = frame;
  const maxGap = round(MAX_BRIDGE_S * fps);
  const comPic = athlete.map((p) => (p ? centreOfMass(p) : null));
  let s = seriesOf(athlete, frames, frame, maxGap, comPic, fps);
  let traces = footTraces(s, fps, roughScale);
  // The floor under a spot comes from the feet within a metre of it, and is within 10 cm of the line through them all.
  // When there are no markers at >= 60 fps, exclude still feet held high in the air (e.g. hanging from the rim, COM > 0.42 m above the running baseline) so they cannot tilt the floor fit.
  const nearPx = 1 / roughScale;
  const offPx = 0.1 / roughScale;
  const validComY = !markers && fps >= 60 ? s.com.y.filter((v) => !Number.isNaN(v)) : [];
  const maxFloorComY = validComY.length >= 6 ? quantile(validComY, 0.4) + 0.42 / roughScale : Infinity;
  const stillRaw0: Record<Side, StillRaw> = {
    left: stillRawPoints(traces, 'left', s.com.y, maxFloorComY),
    right: stillRawPoints(traces, 'right', s.com.y, maxFloorComY),
  };
  const floor0 = fitFloorFromStill(
    { left: { X: stillRaw0.left.rx, Y: stillRaw0.left.sy }, right: { X: stillRaw0.right.rx, Y: stillRaw0.right.sy } },
    nearPx,
    offPx,
  );
  if (!floor0) return { ok: false, problem: 'no-plant' };
  // A tilted phone: turn the frame so the floor is level, and read everything again; none with markers, whose line is
  // the floor. Because bridge, lowPass and speed magnitude are invariant under 2D orthogonal rotation, the still mask
  // stays identical across iterations: rotate only the still points during convergence, then rotate series/traces once.
  let floor = floor0;
  let turned = 0;
  for (let it = 0; it < 4 && !markers && abs(floor.c1) > 1e-3; it++) {
    const along = unit({ x: frame.xAxis.x + floor.c1 * frame.up.x, y: frame.xAxis.y + floor.c1 * frame.up.y });
    let turnedUp = { x: along.y, y: -along.x };
    if (dot(turnedUp, frame.up) < 0) turnedUp = { x: -turnedUp.x, y: -turnedUp.y };
    const turnedFrame = { origin: frame.origin, xAxis: along, up: turnedUp };
    const ux = dot(along, frame0.xAxis);
    const uy = dot(along, frame0.up);
    const vx = dot(turnedUp, frame0.xAxis);
    const vy = dot(turnedUp, frame0.up);
    const rotStill = (sr: StillRaw): StillSet => {
      const m = sr.rx.length;
      const X = new Array<number>(m);
      const Y = new Array<number>(m);
      for (let i = 0; i < m; i++) {
        X[i] = ux * sr.rx[i] + uy * sr.ry[i];
        Y[i] = vx * sr.sx[i] + vy * sr.sy[i];
      }
      return { X, Y };
    };
    const turnedFloor = fitFloorFromStill({ left: rotStill(stillRaw0.left), right: rotStill(stillRaw0.right) }, nearPx, offPx) ?? floor;
    // A turn is kept only if it leaves as many still feet on the floor: a tilted phone turned level puts them on it, but
    // a run-up that comes at the camera (its floor bends in the picture) isn't a tilt, and turning for it takes the
    // feet of the plant off the floor. A further turn only while it levels the floor: feet hanging still from the rim
    // keep the fit sloping however far it turns.
    if (turnedFloor.on < floor.on || (it > 0 && abs(turnedFloor.c1) >= abs(floor.c1))) break;
    turned += Math.atan(floor.c1);
    [up, frame, floor] = [turnedUp, turnedFrame, turnedFloor];
  }
  if (frame !== frame0) {
    const ux = dot(frame.xAxis, frame0.xAxis);
    const uy = dot(frame.xAxis, frame0.up);
    const vx = dot(frame.up, frame0.xAxis);
    const vy = dot(frame.up, frame0.up);
    const rotPair = (xs: number[], ys: number[]): Track2 => {
      const len = xs.length;
      const rx = new Array<number>(len);
      const ry = new Array<number>(len);
      for (let i = 0; i < len; i++) {
        const a = xs[i];
        const b = ys[i];
        rx[i] = ux * a + uy * b;
        ry[i] = vx * a + vy * b;
      }
      return { x: rx, y: ry };
    };
    const rotTrace = (pt: PointTrace): PointTrace => {
      const raw = rotPair(pt.x, pt.y);
      const sm = rotPair(pt.sx, pt.sy);
      return { x: raw.x, y: raw.y, sx: sm.x, sy: sm.y, still: pt.still };
    };
    s = {
      frame: s.frame,
      t: s.t,
      lost: s.lost,
      com: rotPair(s.com.x, s.com.y),
      hip: rotPair(s.hip.x, s.hip.y),
      feet: {
        left: { heel: rotPair(s.feet.left.heel.x, s.feet.left.heel.y), toe: rotPair(s.feet.left.toe.x, s.feet.left.toe.y) },
        right: { heel: rotPair(s.feet.right.heel.x, s.feet.right.heel.y), toe: rotPair(s.feet.right.toe.x, s.feet.right.toe.y) },
      },
    };
    traces = {
      left: { heel: rotTrace(traces.left.heel), toe: rotTrace(traces.left.toe) },
      right: { heel: rotTrace(traces.right.heel), toe: rotTrace(traces.right.toe) },
    };
  }
  // The floor's whole slope in the picture is in doubt, turned or not.
  const releveled = max(abs(turned), abs(Math.atan(floor0.c1)));
  // A turn refused, or stopped short, with the floor still sloping (a phone held high and close puts the near and the
  // far foot apart in the picture, and turning level can take feet off the fitted floor).
  const slopeLeft = !markers && abs(floor.c1) > 1e-3;
  const contacts = contactsOf(traces, s, floor, fps, roughScale);
  const flight = flightOf(contacts, s, fps);
  if (!flight) return { ok: false, problem: 'no-jump' };
  const landing = flight.landed ? ceil(flight.to - 1e-6) : null;
  if (!flight.landed) flags.push('cut-off');

  // The plant: the contacts that end at take-off (within a couple of frames: feet rarely leave on the same frame).
  const slack = max(2, 0.025 * fps);
  const plant = contacts.filter((c) => c.upAt <= flight.from + 1e-6 && c.upAt >= flight.from - slack);
  if (!plant.length) return { ok: false, problem: 'no-plant' };
  // Take-off is the last foot up; two feet that leave together (within their errors) time it together.
  const lastOff = plant.reduce((a, b) => (b.upAt > a.upAt ? b : a));
  const otherOff = plant.find((c) => c.foot !== lastOff.foot && Number.isFinite(c.upErr) && Number.isFinite(lastOff.upErr));
  const off =
    otherOff && lastOff.upAt - otherOff.upAt <= hypot(lastOff.upErr, otherOff.upErr)
      ? together({ t: lastOff.upAt, err: lastOff.upErr }, { t: otherOff.upAt, err: otherOff.upErr })
      : { t: lastOff.upAt, err: lastOff.upErr };
  // The plant toes, each with the height it stood at in its contact's second half.
  const tol = FLOOR_TOL_M / roughScale;
  const frameIdxAt = (v: number) => {
    const k = s.frame.findIndex((f) => f >= v);
    return k < 0 ? s.frame.length : k;
  };
  const toes = plant.map((c) => ({
    toe: traces[c.foot].toe,
    y: standingHeight(traces[c.foot].toe, frameIdxAt((c.downAt + c.upAt) / 2), frameIdxAt(c.upAt)),
  }));
  // A take-off whose moment wasn't seen has its contact end before the frames the model lost there, which keeps a
  // two-foot take-off's feet together in the plant (moved past them, a foot would fall out of it). The take-off itself
  // is later when a toe is seen still where it stood after them: the foot left after the last frame it is seen so.
  let takeoffAt = off.t;
  if (!Number.isFinite(off.err)) {
    for (let k = s.frame.findIndex((f) => f > off.t); k >= 0 && k < s.frame.length && (s.lost[k] || toes.some(({ toe, y }) => abs(toe.sy[k] - y) <= tol)); k++) {
      if (!s.lost[k]) takeoffAt = frameAt(s, k + 0.5);
    }
  }
  const takeoff = ceil(takeoffAt - 1e-6);
  const sides = new Set(plant.map((c) => c.foot));
  const style = { kind: sides.size === 2 ? ('two' as const) : ('one' as const), foot: sides.size === 2 ? null : plant[0].foot };
  // Two feet put down at the same moment (both timed after the same lost frames): the less sure one may have been first.
  const firstPlant = plant.reduce((a, b) => (b.downAt < a.downAt || (b.downAt === a.downAt && b.downErr > a.downErr) ? b : a));
  const plantDownAt = firstPlant.downAt;
  const plantDown = firstPlant.down;
  // The step before the plant is the other foot's; the same foot again means the model lost a contact in between.
  const before = contacts.filter((c) => c.upAt <= plantDownAt + 1e-6 && !plant.includes(c)).at(-1);
  const penultimate = before && before.foot !== firstPlant.foot && (plantDownAt - before.upAt) / fps < 0.3 ? before : null;
  if (style.kind === 'one' && style.foot !== near) flags.push('far-foot');
  if (fps < MIN_CONTACT_FPS) flags.push('low-fps');

  // A run-up that comes at the camera: the body's size in the picture changes along it, and so does the scale. It changes
  // over the stretch between the middles of the run-up's first and last thirds (`sizeSpanPx`, along the floor).
  const run = athlete.flatMap((p, i) => (p && s.frame[i] < plantDownAt ? [{ size: bodySize(p), x: s.hip.x[i] }] : []));
  let sizeChange = 0;
  let sizeSpanPx = 0;
  if (run.length > 10) {
    const third = max(2, Math.floor(run.length / 3));
    const [first, last] = [run.slice(0, third), run.slice(-third)];
    sizeChange = abs(median(last.map((r) => r.size)) / median(first.map((r) => r.size)) - 1);
    sizeSpanPx = abs(median(last.map((r) => r.x)) - median(first.map((r) => r.x)));
    if (sizeChange > 0.06) flags.push('curved');
  }

  // --- Flight parabola, on the raw centre of mass (the fit does the smoothing; a filter would bend the take-off).
  // A take-off that can't be timed is next to frames the model lost: the foot may still be down until they end. One
  // timed next to such frames, its error reaching across them (`acrossGap`), may be later than timed too. Either way
  // the free fall is fitted from where every plant toe is seen leaving, after those frames: above the height it stood at
  // and rising (the path guessed across a gap can hold a toe that is still down above that height, sinking back). Not
  // from the frame beside them, which isn't known to be in the air: its stillness can't be read next to the gap, and its
  // smoothed height, bent by the gap, can read above where the toe stood while the foot is still down. Looked for up to
  // the take-off plus the error width of the foot that left last: two feet timed together have the surer foot's error,
  // which can end before the toe that leaves last has risen clear of where it stood. No frame up to the first one past
  // that end shows every toe leaving, and the frames either side of the end are seen: the moment it left wasn't seen
  // (lost there, they say nothing).
  let freeFrom = takeoffAt;
  if (!Number.isFinite(off.err) || s.frame.some((f, k) => abs(f - takeoffAt) <= off.err && s.lost[k] && s.lost[k + 1])) {
    const leaving = (q: number) => !s.lost[q] && !s.lost[q + 1] && toes.every(({ toe, y }) => toe.sy[q] - y > tol && toe.sy[q + 1] > toe.sy[q]);
    const lookTo = takeoffAt + max(off.err, lastOff.upErr);
    let k = s.frame.findIndex((f) => f > takeoffAt);
    while (k >= 0 && k < s.frame.length && s.frame[k] < lookTo && !leaving(k)) k++;
    if (k >= 0) freeFrom = max(takeoffAt, frameAt(s, k - 0.5));
    const last = k - 1;
    if (k >= 0 && !(k < s.frame.length && leaving(k)) && s.frame[last] > takeoffAt && !s.lost[last] && !s.lost[last + 1]) off.err = Infinity;
  }
  // Time runs from take-off, s (using calibrated real timestamps `s.t` when available, exact `(f - takeoffAt) / fps` on CFR).
  const takeoffTime = timeOfFrame(s, takeoffAt, fps);
  const fitRange = (toFrame: number) => {
    const ts: number[] = [];
    const ys: number[] = [];
    const xs: number[] = [];
    comPic.forEach((cm, i) => {
      const f = s.frame[i];
      if (!cm || f <= freeFrom || f >= toFrame) return;
      const c = toWorld(frame, cm);
      ts.push(s.t[i] - takeoffTime);
      ys.push(c.y);
      xs.push(c.x);
    });
    return { ts, ys, xs };
  };
  // Stop 30 ms short of the landing: the legs reach for the floor before the feet touch it, and the touch-down's own
  // timing is a frame or two out.
  const all = fitRange(flight.landed ? flight.to - max(2, 0.03 * fps) : flight.to);
  if (all.ts.length < 8) return { ok: false, problem: 'no-jump' };
  // Free fall lasts until the path leaves the parabola: a hand on the rim stops it, around the top. Each 50 ms stretch
  // from 0.15 s after take-off (no rim is reached sooner) to 0.2 s past the top is checked against the parabola fitted
  // to everything before it; the first whose mean is off the fit by more than four SDs (its jitter's and the fit's own
  // at that time) and by more than a centimetre shows where it stopped. It stopped a little before: the path only
  // drifts off the parabola by degrees, so the fit ends half a stretch earlier.
  const block = max(6, round(0.05 * fps));
  const start = max(8, all.ts.filter((t) => t <= 0.15).length);
  // The jitter, from the whole flight rather than the few points before a stretch: at 60 fps the first fits rest on
  // a dozen points, whose own scatter can come out small enough by chance to make plain jitter look like a hang.
  const jitter = flightJitter(all.ts, all.ys, fps);
  let n = all.ts.length;
  if (start + block <= all.ts.length) {
    // Incremental 8-moment quadratic fit + closed-form 3x3 symmetric inverse + prefix sums for O(N) hang detection.
    const y0 = all.ys[0];
    const lenAll = all.ts.length;
    const prefY = new Float64Array(lenAll + 1);
    const prefT = new Float64Array(lenAll + 1);
    const prefT2 = new Float64Array(lenAll + 1);
    for (let i = 0; i < lenAll; i++) {
      const ti = all.ts[i];
      prefY[i + 1] = prefY[i] + (all.ys[i] - y0);
      prefT[i + 1] = prefT[i] + ti;
      prefT2[i + 1] = prefT2[i] + ti * ti;
    }
    let s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    let sy0 = 0, sy1 = 0, sy2 = 0, syy = 0;
    const addMoment = (i: number) => {
      const ti = all.ts[i];
      const ti2 = ti * ti;
      const yi = all.ys[i] - y0;
      s1 += ti;
      s2 += ti2;
      s3 += ti2 * ti;
      s4 += ti2 * ti2;
      sy0 += yi;
      sy1 += ti * yi;
      sy2 += ti2 * yi;
      syy += yi * yi;
    };
    for (let i = 0; i < start; i++) addMoment(i);
    for (let m = start; m + block <= lenAll; m++) {
      if (m > start) addMoment(m - 1);
      const s0 = m;
      const c00 = s2 * s4 - s3 * s3;
      const c01 = s2 * s3 - s1 * s4;
      const c02 = s1 * s3 - s2 * s2;
      const c11 = s0 * s4 - s2 * s2;
      const c12 = s1 * s2 - s0 * s3;
      const c22 = s0 * s2 - s1 * s1;
      const det = s0 * c00 + s1 * c01 + s2 * c02;
      if (!(c22 > 1e-12 * s0 * max(1, s2)) || !(abs(det) > 1e-12 * c22 * max(1, s4))) continue;
      const invDet = 1 / det;
      const i00 = c00 * invDet;
      const i01 = c01 * invDet;
      const i02 = c02 * invDet;
      const i11 = c11 * invDet;
      const i12 = c12 * invDet;
      const i22 = c22 * invDet;
      const b0 = i00 * sy0 + i01 * sy1 + i02 * sy2;
      const b1 = i01 * sy0 + i11 * sy1 + i12 * sy2;
      const b2 = i02 * sy0 + i12 * sy1 + i22 * sy2;
      if (b2 < 0 && all.ts[m] > -b1 / (2 * b2) + 0.2) break;
      const sum = prefY[m + block] - prefY[m] - b0 * block - b1 * (prefT[m + block] - prefT[m]) - b2 * (prefT2[m + block] - prefT2[m]);
      const ss = max(0, syy - (b0 * sy0 + b1 * sy1 + b2 * sy2));
      const fSd = sqrt(ss / (m - 3));
      const sd = max(fSd, jitter);
      const tm = (all.ts[m] + all.ts[m + block - 1]) / 2;
      const tm2 = tm * tm;
      // The fit's covariance scales with the jitter it assumed.
      const quad = i00 + 2 * i01 * tm + (2 * i02 + i11) * tm2 + 2 * i12 * tm * tm2 + i22 * tm2 * tm2;
      const predVar = fSd > 0 ? max(0, quad) * sd * sd : 0;
      if (abs(sum / block) > max(4 * sqrt((sd * sd) / block + predVar), 0.01 / roughScale)) {
        n = max(start, m - (block >> 1));
        flags.push('hang');
        break;
      }
    }
  }
  const pts = { ts: all.ts.slice(0, n), ys: all.ys.slice(0, n), xs: all.xs.slice(0, n) };
  const fy = polyFit(pts.ts, pts.ys, 2);
  const fx = polyFit(pts.ts, pts.xs, 1);
  if (!fy || !fx) return { ok: false, problem: 'no-jump' };
  const curvature = -2 * fy.c[2];
  if (!(curvature > 0)) return { ok: false, problem: 'no-jump' };
  const gravityScale = G / curvature;
  // Without lines nothing else checks the floor or gravity's scale. A run-up stride taken for the jump (a floor read
  // wrong) leaves the floor nearly flat; a third or so of them also fall too slowly for the athlete, and those can rise a
  // little more (`STRIDE_RISE_DEG`). The rest read at an athlete's scale, some because the hand-on-the-rim check above
  // cuts their fall short. A fall that fits no athlete otherwise is timed at the wrong frame rate (`GRAVITY_LEG_M`).
  // Every figure would rest on either.
  const riseDeg = (atan2(fy.c[1], abs(fx.c[1])) * 180) / PI;
  const gravityLegM = gravityScale * max(1, legPx);
  const slowFall = gravityLegM > GRAVITY_LEG_M.max;
  if (!markers && riseDeg < (slowFall ? STRIDE_RISE_DEG.slowFall : STRIDE_RISE_DEG.any)) return { ok: false, problem: 'unclear-jump' };
  if (!markers && (slowFall || gravityLegM < GRAVITY_LEG_M.min)) return { ok: false, problem: 'frame-rate' };
  const gravityScaleRel = (2 * fy.se[2]) / curvature;
  const gWithMarkers = markerScale != null ? curvature * markerScale : null;
  if (markerScale != null) {
    const r = gravityScale / markerScale;
    if (abs(r - 1) > SCALE_BROKEN) flags.push('scale-broken');
    else if (abs(r - 1) > SCALE_MISMATCH) {
      flags.push('off-line');
      // Gravity's parabola stopped early (a hand on the rim, or jitter taken for one): fitted on the rise alone, its
      // scale is no check of the lines'. In the synthetic clips where it came out this far off lines laid where the
      // athlete ran (16 of 100 at 60 fps with a hand on the rim, 24 of 2650 filmed as the guide asks), lengths and speeds
      // moved onto it read four to six times as far off as on the lines'.
      if (flags.includes('hang')) flags.push('short-fall');
    }
  } else flags.push('no-markers');
  // A figure read on gravity's scale is 1/r of it on the lines' (r: gravity's over the lines'): the two answers are 1/r − 1
  // of it apart, more than r − 1 where gravity's is the smaller (r = 0.83 puts them 20 % apart, not 17 %).
  const scaleRatio = markerScale != null ? gravityScale / markerScale : 1;
  const gap = max(abs(scaleRatio - 1), abs(1 / scaleRatio - 1));
  // How far a line's tap is off along the run (px, 1 SD).
  const tapAlong = (p: Pt): number => tapOff(p, frame.xAxis);
  // Lengths along the floor: on the lines' scale, or on gravity's where the lines are off (`SCALE_MISMATCH`). Gravity's is
  // right then only if its parabola is: bent by twice the usual jitter, it can be off by as much as the two disagree, and
  // which of them is right can't be told. A figure on gravity's scale is then either as read or off by that gap, so its
  // error is its own plus the whole gap, added outright: the gap is one of two answers, not a scatter that the others may
  // cancel. A parabola cut short at a hang (`short-fall`) is no better a reading than the lines: lengths stay on theirs,
  // with the same gap in their errors.
  const linesScale = flags.includes('off-line') && !flags.includes('short-fall') ? null : markerScale;
  const floorScale = linesScale ?? gravityScale;
  // The lines' scale (95 %, share): they are laid to 1 %, and each is tapped to `tapAlong`, a share of the gap between
  // them that grows with the distance.
  const linesRel = linesScale != null ? hypot(0.01, (1.96 * hypot(tapAlong(markers!.a), tapAlong(markers!.b))) / markerPx!) : 0;
  // Lines a little off (the 3 m tape laid at 2.9 m, or a few tenths of a metre nearer or further than the athlete ran) put
  // the scales 2–5 % apart, short of `SCALE_MISMATCH`. Each scale has its own error (1 SD: gravity's fit, the lines'
  // laying and taps), and two right scales are within 1.96 of their combined SD in 95 % of clips: further apart, one of
  // them is off and which can't be told, so the figures on the lines' scale take in the whole gap too, as off the line.
  const chanceSd = hypot(gravityScaleRel, linesRel / 1.96);
  const scalesDisagree = linesScale != null && (flags.includes('short-fall') || abs(scaleRatio - 1) > 1.96 * chanceSd);
  const scalesApart = markerScale != null && (linesScale == null || scalesDisagree) ? gap : 0;
  // Within chance isn't proof the lines are right: laid 0.1–0.2 m nearer or further than the athlete ran (2–3 %), they
  // pass the check about as often as right ones. Read on their scale alone, the run-up speed then takes in the most a
  // gap can be and still pass (`unseen`), added outright like a gap that is seen: it bounds a fixed offset, not a
  // scatter. Without it, lines 0.15–0.2 m further than the athlete ran had it cover the truth in 88–90 of 100 clips.
  const unseen = linesScale != null && !scalesDisagree ? 1.96 * chanceSd : 0;

  // Velocities at take-off. vz = g·(time from take-off to the top), so it rests on the take-off's timing, plus the
  // fit's own uncertainty about the top.
  const tApex = fy.c[1] / curvature;
  const vz = G * tApex;
  const seApex = sqrt((fy.se[1] / curvature) ** 2 + ((fy.c[1] * 2 * fy.se[2]) / (curvature * curvature)) ** 2);
  const span = pts.ts[pts.ts.length - 1] - pts.ts[0];
  const drift = COM_DRIFT_M / span;
  // The horizontal velocity on gravity's scale, or on the lines' where a short fall leaves gravity's the worse reading,
  // as for the lengths: then braking's two speeds are both on theirs.
  const vxScale = flags.includes('short-fall') ? markerScale! : gravityScale;
  const vx = fx.c[1] * vxScale;
  // On gravity's scale, as the vertical velocity always is: the pair the take-off's direction is read from (below).
  const vxG = fx.c[1] * gravityScale;
  // Which way is up, to 1 SD (rad). Two lines each tapped a little high or low tilt it: the finger, and where along its
  // tape each was tapped, which moves it up or down as well as along (`tapOff`, across the floor). Without lines, the
  // floor fit is turned level, and a floor that isn't straight in the picture leaves up off by its false slope.
  // Still feet hanging from the rim sit above the floor by any amount: the turn is then the phone's roll plus a false
  // slope nothing bounds, and a phone rolled the other way hides the slope, so the whole turn is in doubt, and the roll
  // too, at most `LEVEL_DEG` (what the camera's level check lets through). Hanging feet can also outnumber those on the
  // floor and pull the fit their way: on a rolled phone it can come out nearly level and stop turning short. The floor
  // under the feet up to take-off alone says how far off level that left. A run-up that comes at the camera at an angle
  // c drops towards the lens instead: from a lens h up and d away, by h·tan(c)/d in the picture, while the body's size
  // changes by L·tan(c)/d over L along it, so the false slope is h/L of that change, whatever the roll. Up is off by at
  // most that, with h at its highest (`LENS_HEIGHT_M`), plus what slope the fit has left: a bound, which is taken as the
  // 95 % error, as the feet's 3 cm and the foreshortening are below. Lines laid where such a run-up went drop the same
  // way, the 3 m line nearer the lens than the take-off line: up between them is off by that false slope too, on top of
  // the taps. Without it, lines laid on a run-up 10–20° to the picture had the vertical take-off velocity cover the
  // truth in 2 of 40 clips.
  const runUpTilt = () => {
    const k0 = s.frame.findIndex((f) => f >= takeoffAt);
    const upTo = (pt: PointTrace): PointTrace => ({ x: pt.x.slice(0, k0), y: pt.y.slice(0, k0), sx: pt.sx.slice(0, k0), sy: pt.sy.slice(0, k0), still: pt.still.slice(0, k0) });
    const runUp = k0 > 0 ? fitFloor({ left: { heel: upTo(traces.left.heel), toe: upTo(traces.left.toe) }, right: { heel: upTo(traces.right.heel), toe: upTo(traces.right.toe) } }, nearPx, offPx) : null;
    return runUp ? abs(Math.atan(runUp.c1)) : 0;
  };
  const runupSlope = (LENS_HEIGHT_M * sizeChange) / max(1e-3, sizeSpanPx * gravityScale);
  const tilt =
    markerPx != null
      ? hypot(tapOff(markers!.a, frame.up), tapOff(markers!.b, frame.up)) / markerPx + (sizeChange > SLIGHT_CURVE ? runupSlope / 1.96 : 0)
      : flags.includes('hang')
        ? max(releveled + (LEVEL_DEG * PI) / 180, runUpTilt())
        : sizeChange > SLIGHT_CURVE
          ? (abs(Math.atan(floor.c1)) + runupSlope) / 1.96
          : 0;
  // A straight run-up whose floor couldn't be turned level: up is off by the slope left, which the fit sees short by
  // about what it hides (`Floor.hidden`: within it in 397 of 403 such synthetic clips, a phone 1–1.5 m up, 5–10 m away
  // and rolled up to 3°, and never by more than 1.06 times it). That bounds a fixed offset, not a scatter, so it is added
  // outright: in quadrature with the fit's own errors it falls short wherever it is tight, as when a refused turn leaves
  // 2.5° seen of a 3° roll. The bounds above (a curved run-up's, at the highest lens) have room to spare.
  const unlevelled = markerPx == null && !flags.includes('hang') && sizeChange <= SLIGHT_CURVE && slopeLeft ? abs(Math.atan(floor.c1)) + floor.hidden : 0;
  // A tilt θ adds θ·vx to the vertical take-off velocity, and θ·(vz − g·t̄) to the horizontal one, t̄ the middle of the
  // fitted stretch: nothing over a whole flight, whose rise and fall cancel, but not so when the fit stops at a hang.
  const tMid = (pts.ts[0] + pts.ts[pts.ts.length - 1]) / 2;
  const vzOwnErr = sqrt((G * off.err) ** 2 / fps ** 2 + (G * 1.96 * seApex) ** 2 + drift ** 2 + (1.96 * tilt * vx) ** 2) + unlevelled * abs(vx);
  // Off the line the vertical velocity, g times the time to the top, rests on the parabola's curvature as gravity's scale
  // does: the gap says that may be off, and which scale is right can't be told, so it takes in the whole gap, added
  // outright as for the horizontal one. After a short fall the top is one the fit never saw: lines where the athlete
  // ran, at 60 fps with a hand on the rim at 0.25 s, had it 0.27–0.44 m/s low with 0.27–0.30 stated, covering the truth
  // in 63 of 77 such clips.
  const vzErr = vzOwnErr + (flags.includes('off-line') ? abs(vz) * gap : 0);
  // The horizontal velocity's own error on a scale whose share error is `rel` (95 %).
  const vxOwnErrOn = (scale: number, rel: number) =>
    sqrt((1.96 * fx.se[1] * scale) ** 2 + (fx.c[1] * scale * rel) ** 2 + drift ** 2 + (1.96 * tilt * (vz - G * tMid)) ** 2) + unlevelled * abs(vz - G * tMid);
  const vxGErr = vxOwnErrOn(gravityScale, 1.96 * gravityScaleRel);
  const vxOwnErr = vxScale === gravityScale ? vxGErr : vxOwnErrOn(vxScale, linesRel);
  // Where the two scales are apart by more than `SCALE_MISMATCH`, which of them is right can't be told: on either, the
  // horizontal velocity may be off by the whole gap, added outright as for the lengths. With gravity's 13 % off lines laid
  // where the athlete ran (its parabola bent by twice the usual jitter), it read 0.39 m/s off with 0.09 stated.
  const vxErr = vxOwnErr + (flags.includes('off-line') ? abs(vx) * gap : 0);
  // The take-off's direction is the rise over the run, both in the picture's own units: read from the fit's own pair on
  // one scale, which cancels, it doesn't move with whichever scale is right. With the run on the lines' scale and the
  // rise on gravity's after a short fall, it moved by the gap between them: lines where the athlete ran, at 60 fps with
  // a hand on the rim at 0.25 s, had it 2.3° off the truth (median), 0.8° on one scale. The gap can still say the
  // parabola is bent, which moves the rise in the picture and not the run. Over a whole flight jitter bends it beyond
  // what its fit says (13 % in a clip of the probes', with 1.2 % stated), and the angle on it was 3° off: which of the
  // two is right can't be told, and its error takes in the gap as the horizontal velocity's does (once: the vertical
  // velocity's share of it is the same bend). After a short fall the rise alone sets the parabola, and the fit's own
  // errors, wide over so short a stretch, already take in how loosely: read on one scale with no gap added, the angle
  // held the truth in 616 of 619 such clips of the probes'. The two velocities' errors are added outright, not in
  // quadrature: both lean on the same fit, and a take-off timed early pulls them the same way.
  const vxGAngleErr = vxGErr + (flags.includes('off-line') && !flags.includes('short-fall') ? abs(vxG) * gap : 0);
  const angle = (atan2(vz, vxG) * 180) / PI;
  const angleErr = (((vxG * vzOwnErr + vz * vxGAngleErr) / (vxG * vxG + vz * vz)) * 180) / PI;
  const metrics: Partial<Record<MetricKey, Measured>> = {
    vz: measured('vz', vz, vzErr),
    vx: measured('vx', vx, vxErr),
    angle: measured('angle', angle, angleErr),
  };

  // --- Ground contacts, to a fraction of a frame.
  const ms = (frames: number) => (frames / fps) * 1000;
  const plantDownTime = timeOfFrame(s, plantDownAt, fps);
  metrics.plant = measured('plant', (takeoffTime - plantDownTime) * 1000, ms(hypot(firstPlant.downErr, off.err)));
  if (style.kind === 'two') {
    const [a, b] = [...plant].sort((x, y) => x.downAt - y.downAt);
    metrics.gap = measured('gap', (timeOfFrame(s, b.downAt, fps) - timeOfFrame(s, a.downAt, fps)) * 1000, ms(hypot(a.downErr, b.downErr)));
  }
  if (penultimate) {
    const step = abs(firstPlant.toeX - penultimate.toeX) * floorScale;
    // Each toe's place (a median over its stance); the feet stand a hand's breadth either side of the line the scale
    // holds for, which moves a toe a few metres off the picture's middle by up to 3 cm; and the scale itself.
    const scaleRel = linesScale != null ? linesRel : 1.96 * gravityScaleRel;
    const toes = hypot(firstPlant.toeErr, penultimate.toeErr) * floorScale;
    metrics.step = measured('step', step, sqrt(toes ** 2 + 0.03 ** 2 + (step * (scaleRel + sizeChange)) ** 2) + step * scalesApart);
  }

  // --- Run-up speed: the time the hips take between the markers.
  if (markers) {
    const hx = smoothSeries(s.hip.x, fps, 10);
    // When the hips cross a line (s), and how fast they go there (px/s).
    const crossing = (x: number) => {
      for (let i = 1; i < hx.length; i++) {
        if (Number.isNaN(hx[i - 1]) || Number.isNaN(hx[i])) continue;
        if ((hx[i - 1] - x) * (hx[i] - x) <= 0 && hx[i] !== hx[i - 1]) {
          const dt = s.t[i] - s.t[i - 1];
          if (!(dt > 0)) continue;
          const frac = (x - hx[i - 1]) / (hx[i] - hx[i - 1]);
          return { t: s.t[i - 1] + frac * dt, speed: abs(hx[i] - hx[i - 1]) / dt };
        }
      }
      return null;
    };
    const xa = toWorld(frame, markers.a).x;
    const xb = toWorld(frame, markers.b).x;
    const ca = crossing(xa);
    const cb = crossing(xb);
    if (ca && cb && cb.t !== ca.t) {
      const dt = abs(cb.t - ca.t);
      // The hips cross the lines where they are in the picture: 3 m apart, or where the lines are off, as far apart as
      // gravity's scale makes them along the athlete's path. Not so on a run-up that comes at the camera (`curved`): its
      // slant alone puts the two scales apart, the 3 m line nearer the lens than the take-off line, and lines laid on its
      // path are 3 m apart along it. Moved onto gravity's scale, the run-up speed read 0.56 m/s high at 15° and 0.81 at
      // 20° (medians of 100 clips of the probes'), 0.05 and 0.09 on the 3 m. It stays on the lines', with their errors
      // and the gap between the scales, as for lines a little off.
      const onLines = linesScale != null || flags.includes('curved');
      const v = (onLines ? markers.distanceM : abs(xb - xa) * gravityScale) / dt;
      // Each crossing's place: the jitter a 10 Hz filter leaves (white noise keeps 2·10/fps of its variance), and the
      // tap (`tapAlong`). Its time: that over the hips' speed there, which at the take-off line is the plant's, about
      // half the run-up's.
      const jitter = median(s.hip.x.flatMap((x, i) => (Number.isNaN(x) || Number.isNaN(hx[i]) ? [] : [abs(x - hx[i])]))) * 1.4826;
      const sdPx = (p: Pt) => hypot(jitter * sqrt((2 * 10) / fps), tapAlong(p));
      const rel = hypot(sdPx(markers.a) / max(1, ca.speed), sdPx(markers.b) / max(1, cb.speed)) / dt;
      // A run-up at an angle to the picture is foreshortened, by about as much as the body's size changes along it.
      // Where the lines are off, gravity's scale has its own error, and the stretch between the crossings isn't the
      // lines': it is as much longer or shorter as the scales disagree, about the picture's middle, so each end moves
      // along the run-up, the take-off line's through the plant's braking. With the take-off line within 3 m of the
      // middle, that moves the mean speed by up to the same share (`scalesApart`, added outright as for the lengths).
      // On the lines' scale, the gap seen, or with none seen the most that could pass unseen (`unseen`), moves the time
      // between the crossings, not the 3 m: lines a share off where the athlete ran put each crossing that share of its
      // distance from the picture's middle (`xm`) along the run-up, and the hips take that over their speed there. The
      // take-off line is crossed in the plant at about half the run-up's speed, so the run-up speed is off by `k` times
      // the gap: each crossing's distance from the middle over its speed, summed, over the time between them. That is 1
      // at an even speed with the middle halfway, and 1.5–1.7 in the synthetic clips: without it, lines 0.3 m nearer than
      // the athlete ran, with a hand on the rim, had the run-up speed cover the truth in 83 of 100.
      const gravityRel = onLines ? 0 : 1.96 * gravityScaleRel;
      const xm = markers.picture ? toWorld(frame, { x: markers.picture.width / 2, y: markers.picture.height / 2 }).x : (xa + xb) / 2;
      const k = onLines ? max(1, (abs(xa - xm) / max(1, ca.speed) + abs(xb - xm) / max(1, cb.speed)) / dt) : 1;
      metrics.approach = measured('approach', v, v * (hypot(1.96 * rel, sizeChange, gravityRel) + k * (scalesApart + unseen)));
    }
  }

  // --- Braking in the plant: horizontal speed coming in (over the last airborne stretch before it, kept clear of both
  // contacts by their errors) minus at take-off.
  if (penultimate && Number.isFinite(penultimate.upErr) && Number.isFinite(firstPlant.downErr)) {
    const ts: number[] = [];
    const xs: number[] = [];
    s.frame.forEach((f, i) => {
      if (f > penultimate.upAt + penultimate.upErr + 1 && f < plantDownAt - firstPlant.downErr - 1 && !Number.isNaN(s.com.x[i])) {
        ts.push(s.t[i]);
        xs.push(s.com.x[i]);
      }
    });
    if (ts.length >= 4) {
      const fin = polyFit(ts, xs, 1);
      if (fin) {
        const vin = fin.c[1] * floorScale;
        // The fit, the segment model's drift over this short stretch, a run-up that comes at the camera, and the lines'
        // scale where it is on theirs (the take-off speed is on gravity's, but for after a short fall). Both speeds on one
        // scale, where it may be as far off as the scales are apart, move the braking by that share of it; the run-in speed
        // alone on the lines'. The take-off speed's own share of the gap is in that, not in its error here.
        const vinErr = sqrt((1.96 * fin.se[1] * floorScale) ** 2 + (COM_DRIFT_M / (ts[ts.length - 1] - ts[0])) ** 2 + (vin * sizeChange) ** 2 + (vin * linesRel) ** 2);
        metrics.brake = measured('brake', vin - vx, hypot(vinErr, vxOwnErr) + abs(vxScale === floorScale ? vin - vx : vin) * scalesApart);
      }
    }
  }

  // --- Joint angles in the plant, on lightly smoothed landmarks (18 Hz for knee flexion trough to avoid rounding the minimum; 12 Hz for trunk).
  const leg: Side = style.kind === 'one' && style.foot ? style.foot : near;
  const angleSeries = (fn: (p: Pose) => number, cutoff = 12) => smoothSeries(athlete.map((p) => (p ? fn(p) : NaN)), fps, cutoff);
  const knee = angleSeries((p) => jointAngle(p[SIDE[leg].hip], p[SIDE[leg].knee], p[SIDE[leg].ankle]), 18);
  const inPlant = s.frame.flatMap((f, i) => (f >= plantDownAt && f < takeoffAt && !Number.isNaN(knee[i]) ? [knee[i]] : []));
  if (inPlant.length) metrics.knee = measured('knee', arrayMin(inPlant), KNEE_ERROR_DEG);
  // Trunk at the plant's first touch: positive leans back, away from the run.
  const lean = angleSeries((p) => {
    const sh = toWorld(frame, mid(p[LM.leftShoulder], p[LM.rightShoulder]));
    const hp = toWorld(frame, hipCentre(p));
    return (atan2(-(sh.x - hp.x), sh.y - hp.y) * 180) / PI;
  });
  const at = s.frame.indexOf(plantDown);
  // Only at a touch it saw: one before the clip's first frame has no lean to state.
  if (at >= 0 && !Number.isNaN(lean[at])) metrics.trunk = measured('trunk', lean[at], Number.isFinite(firstPlant.downErr) ? TRUNK_ERROR_DEG : Infinity);

  // Scales off by more than a wrong frame rate or a wrong tap could explain, and which of the two is off can't be told:
  // a figure that rests on the frame rate or on the lines has no error to state, so it is left out. The angles rest on
  // neither, but none is one to trust.
  if (flags.includes('scale-broken')) {
    for (const k of Object.keys(metrics) as MetricKey[]) {
      if (k === 'angle' || k === 'knee' || k === 'trunk') metrics[k]!.status = 'imprecise';
      else delete metrics[k];
    }
  }

  // A figure resting on a moment that couldn't be timed has no error to state (and JSON would save an endless one as
  // null): it is left out, and the flag says why.
  for (const k of Object.keys(metrics) as MetricKey[]) {
    if ([metrics[k]!.value, metrics[k]!.error].every(Number.isFinite)) continue;
    delete metrics[k];
    if (!flags.includes('unseen')) flags.push('unseen');
  }

  return {
    ok: true,
    result: {
      style,
      // A touch-down before the clip's first frame: the first frame down isn't it.
      events: { plantDown: Number.isFinite(firstPlant.downErr) ? plantDown : null, takeoff, landing },
      contacts,
      penultimate,
      metrics,
      scale: { markers: markerScale, gravity: gravityScale, gravityWithMarkers: gWithMarkers },
      flags,
      nearSide: near,
      athlete,
      com: comPic,
    },
  };
}

/** Frames to read closely around the highest jump of a coarse pass, or null when nothing looks like a jump. */
export function findJumpWindow(
  frames: PoseFrame[],
  fps: number,
  opts: { before: number; after: number; target?: Pt | null; track?: (Pose | null)[] },
): { from: number; to: number; target: Pt } | null {
  const track = opts.track ?? pickAthlete(frames, opts.target);
  const known = track.flatMap((p, i) => (p ? [{ i, p }] : []));
  if (known.length < 5) return null;
  const up = upFrom(track, null);
  const h = known.map(({ p }) => dot(centreOfMass(p), up));
  const size = median(known.map(({ p }) => bodySize(p)));
  const base = median(h);
  let top = 0;
  h.forEach((v, k) => {
    if (v > h[top]) top = k;
  });
  // A jump lifts the centre of mass by a good part of a leg; running bobs it by a few cm.
  if (h[top] - base < 0.15 * size) return null;
  const apex = frames[known[top].i].frame;
  return { from: max(0, Math.floor(apex - opts.before * fps)), to: Math.ceil(apex + opts.after * fps), target: hipCentre(known[top].p) };
}

export { toPicture as worldToPicture };
