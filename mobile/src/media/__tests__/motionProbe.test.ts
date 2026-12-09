// Tests fast low-resolution shaky detection & motion foreground crop extraction for pose-first jump analysis.
import type { Grey, VideoInfo } from '@/domain/autoMark';

import { analyseMotionProbe, motionProbeRequest } from '../motionProbe';

const VIDEO: VideoInfo = { width: 1080, height: 1920, frames: 720, captureFps: 240 };

function makeFrame(w: number, h: number, fill: number, rect?: { x: number; y: number; rw: number; rh: number; v: number }): Grey {
  const data = new Uint8Array(w * h);
  data.fill(fill);
  if (rect) {
    for (let y = Math.max(0, rect.y); y < Math.min(h, rect.y + rect.rh); y++) {
      for (let x = Math.max(0, rect.x); x < Math.min(w, rect.x + rect.rw); x++) {
        data[y * w + x] = rect.v;
      }
    }
  }
  return { w, h, data };
}

describe('motionProbe', () => {
  it('samples at most 16 frames at <= 64 px long side', () => {
    const req = motionProbeRequest(VIDEO, { from: 0, to: 719 });
    expect(req.frames.length).toBeLessThanOrEqual(16);
    expect(req.frames.length).toBeGreaterThanOrEqual(8);
    expect(Math.max(req.w, req.h)).toBeLessThanOrEqual(64);
    expect(req.frames[0]).toBe(0);
    expect(req.frames[req.frames.length - 1]).toBe(719);
  });

  it('detects a shaky handheld camera when >50% of pixels shift across frames', () => {
    const req = motionProbeRequest(VIDEO, { from: 0, to: 719 });
    // Half the frames shift the whole picture brightness/texture dramatically
    const frames = req.frames.map((_, i) => makeFrame(req.w, req.h, i % 3 === 0 ? 220 : 40));
    expect(analyseMotionProbe(VIDEO, req, frames)).toEqual({ status: 'shaky' });
  });

  it('extracts a padded square crop and peak motion frames around a moving athlete', () => {
    const req = motionProbeRequest(VIDEO, { from: 0, to: 719 });
    const frames = req.frames.map((_, i) => {
      // Athlete moves vertically in the middle of the frame on frames 5..10
      if (i >= 5 && i <= 10) {
        return makeFrame(req.w, req.h, 120, { x: 14, y: 20 - (i - 5), rw: 8, rh: 20, v: 30 });
      }
      return makeFrame(req.w, req.h, 120);
    });
    const res = analyseMotionProbe(VIDEO, req, frames);
    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.crop).not.toBeNull();
      expect(res.crop!.s).toBeGreaterThan(200);
      expect(res.peakFrames.length).toBeGreaterThanOrEqual(1);
      expect(res.peakFrames.length).toBeLessThanOrEqual(3);
      // Center of crop should lie near the athlete's x (~18/36 * 1080 = 540)
      const cx = res.crop!.x + res.crop!.s / 2;
      expect(Math.abs(cx - 540)).toBeLessThan(200);
    }
  });
});
