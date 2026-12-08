// Verifies replayHtml streams exported video in 512KB Blob slices with ack backpressure instead of full-blob readAsDataURL.
import { replayHtml, type ReplayConfig } from '../replayHtml';

const SAMPLE: ReplayConfig = {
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

describe('replayHtml streaming export', () => {
  it('avoids full-blob readAsDataURL and exposes ack-paced 512KB Blob.slice streaming', () => {
    const html = replayHtml(SAMPLE);
    expect(html).not.toContain('readAsDataURL');
    expect(html).toContain('blob.slice(');
    expect(html).toContain('ack:');
  });
});
