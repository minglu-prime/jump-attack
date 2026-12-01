import { Text } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { migrate } from '@/db/migrations';
import { openMemoryDb } from '@/db/testing/memoryDb';
import { addVbtSet } from '@/db/vbt';
import { packTrack } from '@/domain/barPath';

import VbtReplayScreen from '../vbt/replay';

const mockDb = openMemoryDb();
let mockParams: { trialId?: string } = {};

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  Stack: { Screen: () => null },
}));
jest.mock('@/components/VbtReplayPlayer', () => {
  const React = jest.requireActual('react');
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    VbtReplayPlayer: ({ loadKg, overlay }: { loadKg: number; overlay: { reps: unknown[] } }) => (
      <RNText>{`player:${loadKg}:${overlay.reps.length}`}</RNText>
    ),
  };
});

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

beforeAll(async () => {
  await migrate(mockDb);
});

it('loads a saved VBT trial with its packed trajectory and renders the replay player', async () => {
  const px = 200 / 35;
  const samples = Array.from({ length: 180 }, (_, i) => {
    const t = i / 60;
    const h = t < 0.6 ? 0 : t < 1.5 ? -55 * (1 - Math.cos((Math.PI * (t - 0.6)) / 0.9)) / 2 : t < 2.3 ? -55 * (1 + Math.cos((Math.PI * (t - 1.5)) / 0.8)) / 2 : 0;
    return { t, x: 360, y: 800 - h * px, c: 0.95 };
  });
  const trialId = await addVbtSet(mockDb, 1, 'vbt-replay-1', 'vbt_squat', {
    load: 95,
    v: 0.69,
    reps: 1,
    source: 'video',
    plateCm: 35,
    videoUri: 'file:///docs/videos/vbt-replay-1.mp4',
    track: packTrack({ samples, diameter: 200, plateCm: 35, timeScale: 1, fps: 60, included: [true] }),
  });

  mockParams = { trialId: String(trialId) };
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<VbtReplayScreen />);
  });
  await act(async () => {});
  const t = texts(r.root);
  expect(t).toContain('player:95:1');
  expect(t).toContain('杠铃片 35 cm');
  await act(async () => r.unmount());
});

it('shows an empty message when the trial has no saved video trajectory', async () => {
  const trialId = await addVbtSet(mockDb, 1, 'vbt-replay-manual', 'vbt_squat', {
    load: 100,
    v: 0.65,
    reps: 3,
    source: 'manual',
  });
  mockParams = { trialId: String(trialId) };
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<VbtReplayScreen />);
  });
  await act(async () => {});
  expect(texts(r.root)).toContain('这条记录没有可回放的轨迹视频');
  await act(async () => r.unmount());
});
