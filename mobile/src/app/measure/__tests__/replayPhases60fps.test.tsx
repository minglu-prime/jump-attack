// Verifies measure/replay.tsx downsamples 240fps CMJ phase skeleton reading to 60fps (~4x fewer BlazePose calls) with zero phase loss.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { Pose } from '@/domain/pose';
import { cmjScene } from '@/domain/testing/cmjScene';

import Replay from '../replay';

const mockScene = cmjScene({ noisePx: 0.5, quietS: 0.8 });
const mockTakeoff = Math.round(mockScene.truth.takeoffS * 240);
const mockLanding = Math.round(mockScene.truth.landingS * 240);
const mockAsked: number[][] = [];
const mockPages: string[] = [];

jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({
    uri: 'file:///picked/IMG_0007.MOV',
    metric: 'cmj',
    fileFps: '240',
    captureFps: '240',
    from: '0',
    to: String(mockLanding + 60),
    events: JSON.stringify([{ takeoff: mockTakeoff, landing: mockLanding, counted: true }]),
  }),
}));
jest.mock('@/media/frameGrabber', () => ({
  ...jest.requireActual('@/media/frameGrabber'),
  stageForGrabbing: async (_uri: string, page: (video: string) => string) => {
    mockPages.push(page('clip-1.mov'));
    return { page: 'file:///cache/jump-detect/grab.html', dir: 'file:///cache/jump-detect/' };
  },
  unstage: jest.fn(),
}));
jest.mock('expo-file-system', () => ({ Paths: { cache: 'file:///cache/' }, File: class {} }));
jest.mock('expo-sharing', () => ({ shareAsync: jest.fn() }));
jest.mock('react-native-webview', () => {
  const R = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const WebView = R.forwardRef((_props: Record<string, any>, ref: unknown) => {
    R.useImperativeHandle(ref, () => ({ injectJavaScript: jest.fn(), reload: jest.fn() }));
    return <View />;
  });
  WebView.displayName = 'WebView';
  return { WebView };
});
jest.mock('@/components/PoseReader', () => {
  const R = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const athlete: Pose = jest.requireActual('@/domain/testing/standing').standing({ x: 540, floor: 1700, stature: 1000 });
  const wire = (frames: number[]) =>
    frames.map((f) => {
      const dy = mockScene.samples[f].y - 900;
      const pose = athlete.map((l) => ({ ...l, y: l.y + dy }));
      return [f, f / 240, pose.flatMap((l) => [l.x / 1080, l.y / 1920, 0, l.v])];
    });
  const PoseReader = R.forwardRef(({ onReady }: { onReady: (c: object) => void }, ref: unknown) => {
    R.useEffect(() => {
      onReady({ duration: 5, width: 1080, height: 1920 });
    }, []);
    R.useImperativeHandle(ref, () => ({
      everyone: async (frames: number[]) => wire(frames),
      follow: async (frames: number[], _at: unknown, onProgress?: (n: number) => void) => {
        mockAsked.push(frames);
        onProgress?.(frames.length);
        return wire(frames);
      },
      crops: async () => [],
    }));
    return <View />;
  });
  PoseReader.displayName = 'PoseReader';
  return { PoseReader };
});

it('downsamples 240fps phase skeleton reading to 60fps (~4x fewer frames) while preserving phase metrics', async () => {
  mockAsked.length = 0;
  mockPages.length = 0;
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<Replay />);
  });
  await act(async () => {});

  const fullCount = mockLanding - (mockTakeoff - 312) + 1;
  expect(mockAsked).toHaveLength(1);
  expect(mockAsked[0][0]).toBe(mockTakeoff - 312);
  expect(mockAsked[0].at(-1)).toBe(mockLanding);
  // 240fps -> 60fps: ~1/4 as many frames!
  expect(mockAsked[0].length).toBeLessThan(Math.ceil(fullCount / 3));

  const cfg = JSON.parse(/var C = (\{.*\});\n/.exec(mockPages.at(-1)!)![1]);
  expect(cfg.phases.phases.map((p: { label: string }) => p.label)).toEqual(['离心', '向心', '腾空']);
  expect(cfg.phases.stats.map((x: { label: string; value: string }) => [x.label, x.value])).toEqual([
    ['下蹲', '22 cm'],
    ['起跳速度', '2.86 m/s'],
  ]);
  await act(async () => r.unmount());
});
