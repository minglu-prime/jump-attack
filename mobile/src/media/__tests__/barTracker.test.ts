// Runs the tracking page's own script (barTrackerHtml) outside a browser, on a drawn video whose plate path is known
// exactly: the video element, the canvases and the frame callbacks are stand-ins, the tracking code is the page's.
import vm from 'vm';

import { barTrackerHtml } from '../barTrackerHtml';

type Path = (t: number) => { x: number; y: number; turn: number };
type Msg = { type: string; [k: string]: any };

const W = 480;
const H = 640;
const R = 60; // plate radius, px: 120 px is the 45 cm plate

function smooth(d: number): number {
  // 0 → 1 across a 1.5 px edge, like an edge in a real frame.
  return Math.min(1, Math.max(0, d / 1.5 + 0.5));
}

/** Grey level of a single plate (optional 3 grip holes like commercial gym plates) blended onto `bg`. */
function drawPlate(
  X: number,
  Y: number,
  p: { x: number; y: number; turn: number; r?: number; aspect?: number; gripHoles?: boolean; dark?: boolean },
  bg: number,
): number {
  const rad = p.r ?? R;
  const rx = rad * (p.aspect ?? 1);
  const dx = X - p.x;
  const dy = Y - p.y;
  const q = Math.hypot(dx / rx, dy / rad);
  if (q > 1 + 1.5 / rx) return bg;
  const c = Math.cos(-p.turn);
  const s = Math.sin(-p.turn);
  const u = (dx / rx) * c - (dy / rad) * s;
  const v = (dx / rx) * s + (dy / rad) * c;
  // Commercial gym plates often have 3 elongated grip cutouts through which the background shows.
  if (p.gripHoles && q > 0.44 && q < 0.74) {
    const ang = ((Math.atan2(v, u) % ((2 * Math.PI) / 3)) + (2 * Math.PI) / 3) % ((2 * Math.PI) / 3);
    if (ang > 0.35 && ang < 1.15) return bg;
  }
  const base = p.dark ? 28 : 40;
  let g = base + 12 * Math.sin(u * 23) * Math.sin(v * 19); // rubber with some grain
  g += (p.dark ? 35 : 60) * smooth(1.5 - Math.abs(q - 0.93) * rad); // the raised lip
  const a = Math.atan2(v, u);
  if (a > -2.6 && a < -0.4) g += (p.dark ? 90 : 170) * smooth(0.07 * rad - Math.abs(q - 0.62) * rad);
  if (u > 0.15 && u < 0.6 && v > 0.35 && v < 0.55) g += (p.dark ? 80 : 150) * smooth(Math.min(u - 0.15, 0.6 - u, v - 0.35, 0.55 - v) * rad);
  g += 120 * smooth((0.24 - q) * rad); // steel hub
  g -= 150 * smooth((0.115 - q) * rad); // the sleeve's hole
  const inPlate = smooth((1 - q) * Math.min(rx, rad));
  return bg * (1 - inPlate) + g * inPlate;
}

/** Grey level of the picture at (X, Y), canvas coordinates, with the plate's centre at p and turned by p.turn. */
function picture(X: number, Y: number, p: { x: number; y: number; turn: number }): number {
  const bg = 120 + 25 * Math.sin(X / 37) * Math.cos(Y / 53) + 15 * Math.sin((X + 2 * Y) / 11);
  return drawPlate(X, Y, p, bg);
}

type RunOpts = {
  duration: number;
  frameDt: number;
  fps: number;
  auto?: boolean;
  autoDetectOnly?: boolean;
  pixelAt?: (X: number, Y: number, t: number) => number;
};

/** Runs the page on a video of `duration` s whose frames are `frameDt` apart, the file saying `fps`. */
async function runTracker(path: Path, opts: RunOpts): Promise<{ done: Msg | null; msgs: Msg[] }> {
  const html = barTrackerHtml({
    video: 'clip.mp4',
    fps: opts.fps,
    accent: '#fff',
    bg: '#000',
    text: '#fff',
    muted: '#999',
    autoDetect: opts.autoDetectOnly,
  });
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
  const msgs: Msg[] = [];

  const listeners = (): any => {
    const on: Record<string, ((e?: unknown) => void)[]> = {};
    return {
      on,
      addEventListener: (k: string, f: (e?: unknown) => void) => (on[k] = on[k] || []).push(f),
      removeEventListener: (k: string, f: (e?: unknown) => void) => (on[k] = (on[k] || []).filter((g) => g !== f)),
      fire: (k: string) => (on[k] || []).slice().forEach((f) => f({})),
    };
  };
  const frameAt = (t: number) => Math.min(Math.floor(t / opts.frameDt + 1e-9), Math.floor(opts.duration / opts.frameDt + 1e-9) - 1) * opts.frameDt;
  let videoT = 0;
  const frameCallbacks: ((now: number, meta: { mediaTime: number }) => void)[] = [];
  const video = {
    ...listeners(),
    videoWidth: W,
    videoHeight: H,
    duration: opts.duration,
    style: {},
    error: null,
    load() {
      setTimeout(() => video.fire('loadedmetadata'), 0);
    },
    requestVideoFrameCallback(f: (now: number, meta: { mediaTime: number }) => void) {
      frameCallbacks.push(f);
    },
  };
  // (Not in the literal: the spread above would be compiled to copy an accessor's value, not the accessor.)
  Object.defineProperty(video, 'currentTime', {
    get: () => videoT,
    set: (t: number) => {
      videoT = t;
      setTimeout(() => {
        // The browser reports the frame it shows, then that the seek is done.
        frameCallbacks.splice(0).forEach((f) => f(0, { mediaTime: frameAt(videoT) }));
        video.fire('seeked');
      }, 0);
    },
  });
  const noop = () => undefined;
  const viewCtx = new Proxy({}, { get: () => noop, set: () => true });
  let workW = 300;
  let workH = 300;
  const workCtx = {
    fillStyle: '',
    fillRect(x: number, y: number, w: number, h: number) {
      for (let j = Math.max(0, y); j < Math.min(workH, y + h); j++)
        for (let i = Math.max(0, x); i < Math.min(workW, x + w); i++) this.image[j * workW + i] = 0;
    },
    image: new Float32Array(300 * 300),
    drawImage(_v: unknown, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number) {
      // Point-sample the frame showing at each destination pixel's centre.
      const t = frameAt(videoT);
      const p = path(t);
      const sample = opts.pixelAt ? (X: number, Y: number) => opts.pixelAt!(X, Y, t) : (X: number, Y: number) => picture(X, Y, p);
      for (let j = Math.max(0, Math.ceil(dy - 0.5)); j < Math.min(workH, dy + dh - 0.5); j++)
        for (let i = Math.max(0, Math.ceil(dx - 0.5)); i < Math.min(workW, dx + dw - 0.5); i++)
          this.image[j * workW + i] = sample(sx + ((i + 0.5 - dx) * sw) / dw, sy + ((j + 0.5 - dy) * sh) / dh);
    },
    getImageData(_x: number, _y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          const v = Math.max(0, Math.min(255, Math.round(this.image[y * workW + x])));
          data[4 * i] = data[4 * i + 1] = data[4 * i + 2] = v;
          data[4 * i + 3] = 255;
        }
      return { data };
    },
  };
  const work = {
    get width() {
      return workW;
    },
    set width(v: number) {
      workW = v;
      workCtx.image = new Float32Array(workW * workH);
    },
    get height() {
      return workH;
    },
    set height(v: number) {
      workH = v;
      workCtx.image = new Float32Array(workW * workH);
    },
    getContext: () => workCtx,
  };
  const elements: Record<string, any> = {
    video,
    view: { ...listeners(), getContext: () => viewCtx, getBoundingClientRect: () => ({ left: 0, top: 0 }), width: 0, height: 0 },
    stage: { ...listeners(), clientWidth: 390, clientHeight: 500, setPointerCapture: noop },
  };
  const document = {
    getElementById: (id: string) => elements[id] ?? (elements[id] = { ...listeners(), style: {}, value: '0', textContent: '' }),
    createElement: () => work,
  };
  const window: any = { devicePixelRatio: 1, addEventListener: noop, onTrackerMessage: (m: Msg) => msgs.push(m) };
  const sandbox = {
    window,
    document,
    setTimeout: (f: () => void, ms: number) => (ms >= 1000 ? 0 : setTimeout(f, ms)),
    Date,
    Promise,
    URL,
    XMLHttpRequest: function () {},
  };
  vm.runInNewContext(script, sandbox);

  const until = async (type: string) => {
    for (let i = 0; i < 40000 && !msgs.some((m) => m.type === type || m.type === 'error'); i++) await new Promise((r) => setTimeout(r, 0));
    const m = msgs.find((x) => x.type === type || x.type === 'error');
    if (!m || m.type === 'error') throw new Error(`tracker: ${m ? m.message : 'no ' + type}`);
    return m;
  };
  await until('ready');
  if (opts.autoDetectOnly) {
    await until('detected');
    await new Promise((r) => setTimeout(r, 20));
    return { done: msgs.find((m) => m.type === 'done') ?? null, msgs };
  }
  if (opts.auto) {
    window.autoDetectAndTrack(opts.fps);
  } else {
    const p0 = path(0);
    window.setCircle(p0.x, p0.y, R, false);
    window.startTrack(opts.fps);
  }
  return { done: await until('done'), msgs };
}

/** Each sample's position error against the path, px. */
function errors(done: Msg, path: Path) {
  return (done.samples as [number, number, number, number][]).map(([t, x, y, c]) => {
    const p = path(t);
    return { t, ex: x - p.x, ey: y - p.y, c };
  });
}

describe('bar tracker page', () => {
  it('follows a plate that turns on the sleeve without its height drifting', async () => {
    // The plate goes 200 px down and back up over 2 s while it turns 20° with depth, as a plate does when the bar rolls
    // in the hands. 20° is the largest turn the synthetic validation set (tools/vbt-validation/synth.py) gives a
    // rep. A template that doesn't turn with the plate slides its match towards the logo: on that set the shipped
    // tracker's height error grew in step with depth by up to 1.9 % of the travel, which is 1.9 % on every speed.
    const path: Path = (t) => {
      const depth = t < 0.4 ? 0 : t < 1.4 ? (1 - Math.cos((Math.PI * (t - 0.4)) / 1)) / 2 : t < 2.4 ? (1 + Math.cos((Math.PI * (t - 1.4)) / 1)) / 2 : 0;
      return { x: 200 + 4 * depth, y: 260 + 200 * depth, turn: (20 * Math.PI * depth) / 180 };
    };
    const { done } = await runTracker(path, { duration: 2.8, frameDt: 1 / 30, fps: 30 });
    expect(done!.lost).toBe(false);
    const e = errors(done!, path);
    expect(e.every((s) => s.c >= 0.5)).toBe(true);
    // The error at the start is where the circle sits on the plate; what moves the speeds is how it changes. 0.6 px
    // of 200 is 0.3 % of the travel.
    const e0 = e[0].ey;
    const worst = Math.max(...e.map((s) => Math.abs(s.ey - e0)));
    expect(worst).toBeLessThan(0.6);
  });

  it('finds the plate again when the bar stops dead after a fast rep on a low frame rate clip', async () => {
    // 2 m/s (533 px/s with 120 px for the 45 cm plate) at 15 frames a second in a file that says 30, as a variable
    // frame rate phone clip does where it halves its rate: 36 px between frames. Then the bar locks out and stops
    // within a frame. Predicting on at full speed puts the search window past the plate.
    const v = 533;
    const path: Path = (t) => {
      // At rest until 0.4 s, speeding up evenly to v by 0.65 s, on at v until 0.85 s, then stopped.
      const y0 = 480;
      let d: number;
      if (t < 0.4) d = 0;
      else if (t < 0.65) d = (v * (t - 0.4) ** 2) / 2 / 0.25;
      else if (t < 0.85) d = (v * 0.25) / 2 + v * (t - 0.65);
      else d = (v * 0.25) / 2 + v * 0.2;
      return { x: 240, y: y0 - d, turn: 0 };
    };
    const { done } = await runTracker(path, { duration: 1.6, frameDt: 1 / 15, fps: 30 });
    expect(done!.lost).toBe(false);
    const e = errors(done!, path);
    const after = e.filter((s) => s.t > 0.9);
    expect(after.length).toBeGreaterThan(5);
    expect(after.every((s) => s.c >= 0.5 && Math.abs(s.ey - e[0].ey) < 1)).toBe(true);
  });

  it('auto-detects a moving commercial grip-hole plate while ignoring a static background rack plate', async () => {
    // Static rack plate sits on the left at (115, 450); moving dark 3-hole barbell plate starts at (300, 220) and squats 190 px.
    const path: Path = (t) => {
      const depth = t < 0.4 ? 0 : t < 1.3 ? (1 - Math.cos((Math.PI * (t - 0.4)) / 0.9)) / 2 : t < 2.2 ? (1 + Math.cos((Math.PI * (t - 1.3)) / 0.9)) / 2 : 0;
      return { x: 300, y: 220 + 190 * depth, turn: 0 };
    };
    const pixelAt = (X: number, Y: number, t: number) => {
      const bg = 135 + 20 * Math.sin(X / 37) * Math.cos(Y / 53);
      const withRack = drawPlate(X, Y, { x: 115, y: 450, turn: 0, r: 58 }, bg);
      const p = path(t);
      return drawPlate(X, Y, { ...p, r: 55, gripHoles: true, dark: true }, withRack);
    };
    const { done, msgs } = await runTracker(path, { duration: 2.6, frameDt: 1 / 30, fps: 30, auto: true, pixelAt });
    const detected = msgs.find((m) => m.type === 'detected');
    expect(detected?.found).toBe(true);
    // Locked onto the moving plate at (300, 220), not the static rack plate at (115, 450).
    expect(Math.hypot(detected!.circle.x - 300, detected!.circle.y - 220)).toBeLessThan(8);
    expect(done!.lost).toBe(false);
    expect(Math.abs(done!.diameter / 110 - 1)).toBeLessThan(0.08);
    const e = errors(done!, path);
    const confident = e.filter((s) => s.c >= 0.5);
    expect(confident.length).toBeGreaterThan(e.length * 0.9);
    const e0 = confident[0].ey;
    expect(Math.max(...confident.map((s) => Math.abs(s.ey - e0)))).toBeLessThan(3);
  });

  it('recovers tracking after a brief occlusion exceeding 8 frames at 30 fps instead of aborting the set', async () => {
    const path: Path = (t) => {
      const depth = t < 0.4 ? 0 : t < 1.2 ? (1 - Math.cos((Math.PI * (t - 0.4)) / 0.8)) / 2 : t < 2.0 ? (1 + Math.cos((Math.PI * (t - 1.2)) / 0.8)) / 2 : 0;
      return { x: 240, y: 240 + 180 * depth, turn: 0 };
    };
    // Someone walks in front of the plate from 0.70 s to 1.05 s (~10 frames at 30 fps).
    const pixelAt = (X: number, Y: number, t: number) => {
      if (t >= 0.7 && t <= 1.05) return 90 + 15 * Math.sin(X / 13);
      return picture(X, Y, path(t));
    };
    const { done } = await runTracker(path, { duration: 2.4, frameDt: 1 / 30, fps: 30, pixelAt });
    expect(done!.lost).toBe(false);
    const after = errors(done!, path).filter((s) => s.t > 1.25);
    expect(after.length).toBeGreaterThan(20);
    expect(after.every((s) => s.c >= 0.5 && Math.abs(s.ey) < 2)).toBe(true);
  });

  it('auto-detects an angled elliptical plate in an uncut clip (>10s) amid round storage plates and pauses on the setup frame', async () => {
    // Uncut 14 s clip: bar sits racked at (390, 210) for 0..9 s, walks out to (245, 225) by 10.2 s, then squats at 10.8..13.2 s.
    // Meanwhile three crisp face-on storage plates sit motionless on the rack and small circular bolts litter the uprights.
    const path: Path = (t) => {
      if (t < 9.0) return { x: 390, y: 210, turn: 0 };
      if (t < 10.2) {
        const u = (t - 9.0) / 1.2;
        return { x: 390 + (245 - 390) * u, y: 210 + 15 * u, turn: 0 };
      }
      const depth =
        t < 10.8 ? 0 : t < 11.9 ? (1 - Math.cos((Math.PI * (t - 10.8)) / 1.1)) / 2 : t < 13.0 ? (1 + Math.cos((Math.PI * (t - 11.9)) / 1.1)) / 2 : 0;
      return { x: 245, y: 225 + 195 * depth, turn: (12 * Math.PI * depth) / 180 };
    };
    const bolts = Array.from({ length: 12 }, (_, i) => ({ x: 365, y: 120 + i * 38, r: 9 }));
    const pixelAt = (X: number, Y: number, t: number) => {
      let g = 130 + 18 * Math.sin(X / 41) * Math.cos(Y / 47);
      for (const b of bolts) {
        const d = Math.hypot(X - b.x, Y - b.y);
        if (d < b.r + 1) g = g * (1 - smooth(b.r - d)) + 25 * smooth(b.r - d);
      }
      // Three round stationary storage plates on the weight horns.
      g = drawPlate(X, Y, { x: 340, y: 390, turn: 0, r: 52 }, g);
      g = drawPlate(X, Y, { x: 340, y: 510, turn: 0.4, r: 56 }, g);
      g = drawPlate(X, Y, { x: 110, y: 540, turn: -0.3, r: 54 }, g);
      // Moving barbell plate filmed at ~42° angle (rx = 0.72 * ry).
      const p = path(t);
      return drawPlate(X, Y, { ...p, r: 58, aspect: 0.72 }, g);
    };
    const { done, msgs } = await runTracker(path, { duration: 14.0, frameDt: 1 / 30, fps: 30, autoDetectOnly: true, pixelAt });
    expect(done).toBeNull(); // Pauses on setup frame instead of auto-running tracking!
    const detected = msgs.find((m) => m.type === 'detected');
    expect(detected?.found).toBe(true);
    expect(detected!.startTime).toBeGreaterThanOrEqual(9.8);
    expect(detected!.startTime).toBeLessThanOrEqual(11.0);
    expect(Math.hypot(detected!.circle.x - 245, detected!.circle.y - 225)).toBeLessThan(12);
    expect(Math.abs(detected!.circle.r * 2 - 116) / 116).toBeLessThan(0.1);
  });

  it('keeps tracking an explosive power-clean pull without jumping sideways onto an identical rack plate', async () => {
    // Explosive pull at >2.1 m/s (560 px/s, ~22 px/frame with S-pull curve) passing right next to an identical static plate on the rack.
    const path: Path = (t) => {
      if (t < 0.35) return { x: 220, y: 500, turn: 0 };
      if (t < 0.80) {
        const u = (t - 0.35) / 0.45;
        const s = u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u);
        return { x: 220 + 18 * Math.sin(Math.PI * u), y: 500 - 250 * s, turn: 0.35 * s };
      }
      return { x: 220, y: 250, turn: 0.35 };
    };
    const pixelAt = (X: number, Y: number, t: number) => {
      let g = 132 + 16 * Math.sin(X / 33) * Math.cos(Y / 49);
      // Identical plate parked just 115 px to the right at mid-pull height.
      g = drawPlate(X, Y, { x: 335, y: 365, turn: 0.15, r: R }, g);
      const p = path(t);
      // Motion blur during peak pull (0.50..0.66 s) lowers sharpness, tempting wide coarseLook to jump to the sharp static plate at x=335.
      if (t >= 0.50 && t <= 0.66) {
        return (
          (drawPlate(X, Y - 7, p, g) + drawPlate(X, Y, p, g) + drawPlate(X, Y + 7, p, g)) / 3
        );
      }
      return drawPlate(X, Y, p, g);
    };
    const { done } = await runTracker(path, { duration: 1.2, frameDt: 1 / 30, fps: 30, pixelAt });
    expect(done!.lost).toBe(false);
    const e = errors(done!, path);
    const lockOut = e.filter((s) => s.t > 0.85);
    expect(lockOut.length).toBeGreaterThan(5);
    expect(lockOut.every((s) => Math.abs(s.ex) < 6 && Math.abs(s.ey) < 6)).toBe(true);
  });
});
