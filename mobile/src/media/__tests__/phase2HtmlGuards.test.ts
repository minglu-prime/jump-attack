// Verifies Phase 2 media HTML guards: invalid metadata rejection across all 5 HTML pages, poseShared 320px/GPU canvas, and poseReaderHtml everyone() GPU recovery.
import { barTrackerHtml } from '../barTrackerHtml';
import { frameGrabberHtml } from '../frameGrabberHtml';
import { poseReaderHtml } from '../poseReaderHtml';
import { POSE_SHARED_JS } from '../poseShared';
import { replayHtml, type ReplayConfig } from '../replayHtml';
import { vbtReplayHtml } from '../vbtReplayHtml';

const REPLAY_CFG: ReplayConfig = {
  video: 'clip.mp4',
  fileFps: 30,
  captureFps: 240,
  from: 0,
  to: 30,
  stride: 2,
  outFps: 30,
  curve: Array.from({ length: 31 }, () => 0),
  jumps: [{ takeoff: 5, landing: 20, counted: true, label: '45.0 cm', detail: '' }],
  title: 'CMJ',
  headline: { label: '最高', value: '45.0', unit: 'cm' },
  stats: [],
  note: '',
  date: '2026-12-01',
  brand: 'JUMP ATTACK',
  speed: '0.25x',
  colors: { ink: '#111', paper: '#F1ECE2', card: '#FFF', accent: '#D9541E', rim: '#2340C8', muted: '#666', touch: '#7C3AED' },
};

function runMetadataCheck(html: string, msgHook: string, meta: { w: number; h: number; duration: number }) {
  const start = html.indexOf('<script') >= 0 ? html.indexOf('>', html.indexOf('<script')) + 1 : 0;
  const script = html.slice(start, html.lastIndexOf('</script>'));
  const messages: Record<string, unknown>[] = [];
  const listeners: Record<string, (() => void)[]> = {};
  const video = {
    videoWidth: meta.w,
    videoHeight: meta.h,
    duration: meta.duration,
    src: '',
    error: null,
    style: {},
    addEventListener(k: string, fn: () => void) {
      (listeners[k] ??= []).push(fn);
    },
    removeEventListener(k: string, fn: () => void) {
      listeners[k] = (listeners[k] ?? []).filter((f) => f !== fn);
    },
    load() {
      for (const fn of [...(listeners.loadedmetadata ?? [])]) fn();
    },
  };
  const noop = () => {};
  const ctx = new Proxy({ getImageData: () => ({ data: new Uint8ClampedArray(4) }) }, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : noop), set: () => true });
  const canvas = () => ({ width: 300, height: 150, clientWidth: 300, clientHeight: 150, style: {}, getContext: () => ctx, toDataURL: () => '', addEventListener: noop, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  const el = () => ({ style: {}, value: '0', textContent: '', clientWidth: 300, clientHeight: 150, addEventListener: noop, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  const els: Record<string, unknown> = { video, view: canvas(), out: canvas(), stage: el(), seek: el(), size: el(), msg: el(), bar: el(), busy: el(), seekRow: el(), sizeRow: el() };
  const doc = { getElementById: (id: string) => els[id] ?? el(), createElement: () => canvas(), body: { appendChild: noop } };
  const win: Record<string, unknown> = {
    devicePixelRatio: 1,
    addEventListener: noop,
    [msgHook]: (m: Record<string, unknown>) => messages.push(m),
  };
  new Function('window', 'self', 'document', 'setTimeout', 'XMLHttpRequest', 'location', script)(
    win,
    win,
    doc,
    () => 0,
    function () {},
    { href: 'file:///app/page.html', hash: '' },
  );
  return messages;
}

describe('loadedmetadata dimension & finite duration guards across all 5 HTML pages', () => {
  const pages: [string, string, string][] = [
    ['frameGrabberHtml', frameGrabberHtml({ video: 'v.mp4', bg: '#000', accent: '#f80' }), 'onGrabberMessage'],
    ['barTrackerHtml', barTrackerHtml({ video: 'v.mp4', fps: 30, accent: '#f80', bg: '#000', text: '#fff', muted: '#888' }), 'onTrackerMessage'],
    ['poseReaderHtml', poseReaderHtml({ video: 'v.mp4', bg: '#000', accent: '#f80' }), 'onPoseMessage'],
    ['replayHtml', replayHtml(REPLAY_CFG), 'onReplayMessage'],
    [
      'vbtReplayHtml',
      vbtReplayHtml({
        video: 'v.mp4',
        fileFps: 30,
        outFps: 30,
        brand: 'JUMP ATTACK',
        title: '深蹲',
        subtitle: '100 kg',
        date: '2026-12-01',
        overlay: { points: [], reps: [], diameter: 100, plateCm: 45, timeScale: 1, trimStart: 0, trimEnd: 1, maxV: 1 },
        colors: { accent: '#D9541E', rim: '#2340C8', good: '#16A34A', warn: '#EA580C', bg: '#F1ECE2' },
      }),
      'onVbtReplayMessage',
    ],
  ];

  it.each(pages)('%s posts error on Infinity duration or zero dimensions instead of hanging', (_name, html, hook) => {
    const infMsgs = runMetadataCheck(html, hook, { w: 720, h: 1280, duration: Infinity });
    expect(infMsgs).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(infMsgs.some((m) => m.type === 'ready')).toBe(false);

    const zeroMsgs = runMetadataCheck(html, hook, { w: 0, h: 1280, duration: 5 });
    expect(zeroMsgs).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(zeroMsgs.some((m) => m.type === 'ready')).toBe(false);
  });
});

describe('poseShared canvas sizing and GPU mode', () => {
  it('caps crop canvas to <= 320 px and avoids willReadFrequently on GPU canvas', () => {
    expect(POSE_SHARED_JS).not.toContain('Math.min(640');
    expect(POSE_SHARED_JS).toContain('Math.min(320');
    // GPU mode must not default wctx to willReadFrequently: true
    expect(POSE_SHARED_JS).not.toMatch(/var wctx = work\.getContext\('2d',\s*\{\s*willReadFrequently:\s*true\s*\}\)/);
  });
});

describe('poseReaderHtml everyone() GPU recovery', () => {
  it('routes everyone() through read() so webglcontextlost triggers POSE.recover()', () => {
    const html = poseReaderHtml({ video: 'clip.mov', bg: '#000', accent: '#f80' });
    const fnStart = html.indexOf('async function everyone(');
    const fnBody = html.slice(fnStart, html.indexOf('var model =', fnStart));
    expect(fnBody).toContain('await read(');
    expect(fnBody).not.toContain('POSE.search(');
  });
});
