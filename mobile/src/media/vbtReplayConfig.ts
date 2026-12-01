import type { BarOverlay } from '@/domain/barPath';
import type { MetricDef } from '@/domain/metrics';

import type { VbtReplayConfig } from './vbtReplayHtml';

/** Frames per second of the exported VBT video. */
const OUT_FPS = 30;

export function vbtReplayConfig(o: {
  def: MetricDef;
  loadKg: number;
  video: string;
  fileFps: number;
  date: string;
  overlay: BarOverlay;
  colors: VbtReplayConfig['colors'];
}): VbtReplayConfig {
  return {
    video: o.video,
    fileFps: o.fileFps > 0 ? o.fileFps : 30,
    outFps: OUT_FPS,
    brand: 'JUMP ATTACK',
    title: o.def.name,
    subtitle: `${o.loadKg} kg`,
    date: o.date,
    overlay: o.overlay,
    colors: o.colors,
  };
}
