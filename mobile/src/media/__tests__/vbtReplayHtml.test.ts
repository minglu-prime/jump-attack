import { analyseBarPath, buildBarOverlay, type TrackSample } from '@/domain/barPath';
import { getMetric } from '@/domain/metrics';
import { vbtReplayConfig } from '../vbtReplayConfig';
import { vbtReplayHtml } from '../vbtReplayHtml';

function squatSamples(): TrackSample[] {
  const px = 200 / 45;
  const out: TrackSample[] = [];
  for (let i = 0; i <= 240; i++) {
    const t = i / 60;
    let h = 0;
    if (t >= 0.6 && t < 1.6) h = -55 * (1 - Math.cos((Math.PI * (t - 0.6)) / 1)) / 2;
    else if (t >= 1.6 && t < 2.4) h = -55 * (1 + Math.cos((Math.PI * (t - 1.6)) / 0.8)) / 2;
    out.push({ t, x: 360 + Math.sin(t) * 8, y: 800 - h * px, c: 0.95 });
  }
  return out;
}

describe('VBT replay config and HTML', () => {
  it('builds a 1x HUD replay config with 2D trajectory and rep velocity metrics', () => {
    const samples = squatSamples();
    const analysis = analyseBarPath(samples, 200, 1, 45);
    const overlay = buildBarOverlay(samples, 200, analysis, [true], 1, 45);
    const cfg = vbtReplayConfig({
      def: getMetric('vbt_squat')!,
      loadKg: 120,
      video: 'clip.mp4',
      fileFps: 60,
      date: '2026-12-01',
      overlay,
      colors: { accent: '#D9541E', rim: '#2340C8', good: '#16A34A', warn: '#EA580C', bg: '#F1ECE2' },
    });
    expect(cfg.title).toContain('深蹲');
    expect(cfg.subtitle).toContain('120 kg');
    expect(cfg.overlay.reps).toHaveLength(1);
    expect(cfg.overlay.points.length).toBeGreaterThan(40);
    const html = vbtReplayHtml(cfg);
    expect(html).toContain('window.vbtReplay');
    expect(html).toContain('clip.mp4');
    expect(html).toContain('120 kg');
  });

  it('safely escapes closing script tags in titles', () => {
    const samples = squatSamples();
    const analysis = analyseBarPath(samples, 200, 1, 45);
    const overlay = buildBarOverlay(samples, 200, analysis, [true], 1, 45);
    const html = vbtReplayHtml({
      video: 'clip.mp4',
      fileFps: 60,
      outFps: 30,
      brand: 'JUMP ATTACK',
      title: '</script><script>alert(1)</script>',
      subtitle: '100 kg',
      date: '2026-12-01',
      overlay,
      colors: { accent: '#D9541E', rim: '#2340C8', good: '#16A34A', warn: '#EA580C', bg: '#F1ECE2' },
    });
    expect(html).not.toContain('</script><script>alert(1)');
  });

  it('streams exports via 512KB Blob.slice + ack backpressure and supports incremental updateConfig', () => {
    const samples = squatSamples();
    const analysis = analyseBarPath(samples, 200, 1, 45);
    const overlay = buildBarOverlay(samples, 200, analysis, [true], 1, 45);
    const html = vbtReplayHtml({
      video: 'clip.mp4',
      fileFps: 60,
      outFps: 30,
      brand: 'JUMP ATTACK',
      title: '深蹲',
      subtitle: '120 kg',
      date: '2026-12-01',
      overlay,
      colors: { accent: '#D9541E', rim: '#2340C8', good: '#16A34A', warn: '#EA580C', bg: '#F1ECE2' },
    });
    expect(html).not.toContain('readAsDataURL');
    expect(html).toContain('blob.slice(');
    expect(html).toContain('ack:');
    expect(html).toContain('updateConfig:');
  });
});
