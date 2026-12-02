// Drives the frame-marking screen against a real (in-memory) database: step to take-off, mark it, step to landing, save.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';

import { migrate } from '@/db/migrations';
import { listTrials } from '@/db/repo';
import { touchOffsetFor } from '@/db/touch';
import { openMemoryDb } from '@/db/testing/memoryDb';

import { persistVideo } from '@/media/videos';

import Mark from '../measure/mark';

const mockDb = openMemoryDb();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn(), dismiss: jest.fn() };
let mockParams: Record<string, string> = {};

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
const mockAthlete = { current: { id: 1, name: '我自己', standing_reach_cm: 240 } };
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthlete }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn() }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('@react-native-community/slider', () => () => null);
jest.mock('@/media/videos', () => ({ persistVideo: jest.fn(async (uri: string) => uri) }));
jest.mock('expo-video', () => ({ useVideoPlayer: () => ({ currentTime: 0 }), VideoView: () => null }));
// The clip reports a 4 s, 240 fps track as soon as it loads.
jest.mock('expo', () => {
  const React = jest.requireActual('react');
  return {
    useEventListener: (_player: unknown, event: string, cb: (e: unknown) => void) =>
      React.useEffect(() => {
        if (event === 'sourceLoad') cb({ duration: 4, availableVideoTracks: [{ frameRate: 240 }] });
        // Once, like a real load event.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []),
  };
});
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter;
  },
  useLocalSearchParams: () => mockParams,
}));

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

const byLabel = (root: ReactTestInstance, label: string) => root.find((n) => n.props.accessibilityLabel === label && typeof n.props.onPress === 'function');

function pressable(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.find((n) => typeof n.props.onPress === 'function' && n.findAllByType(Text).some((t) => [t.props.children].flat().join('') === label));
}

async function press(node: ReactTestInstance) {
  await act(async () => {
    await node.props.onPress();
  });
}

/** Steps forward `n` frames with the ±10 and ±1 buttons. */
async function step(root: ReactTestInstance, n: number) {
  for (let i = 0; i < Math.floor(n / 10); i++) await press(byLabel(root, '前进 10 帧'));
  for (let i = 0; i < n % 10; i++) await press(byLabel(root, '前进 1 帧'));
}

async function render(): Promise<ReactTestRenderer> {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<Mark />);
  });
  return r;
}

beforeAll(async () => {
  await migrate(mockDb);
});

beforeEach(() => jest.clearAllMocks());

it('marks a CMJ frame by frame and saves it as a trial', async () => {
  mockParams = { metric: 'cmj', session: 'cmj-1', uri: 'file:///clip.mov', fps: '0' };
  const r = await render();
  expect(texts(r.root)).toContain('标记起跳帧和落地帧后显示结果');

  await step(r.root, 120);
  await press(byLabel(r.root, '把当前帧标为起跳帧'));
  await step(r.root, 132);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  // 132 frames at 240 fps: 550 ms of flight, 37.1 cm.
  expect(texts(r.root)).toContain('550');
  expect(texts(r.root)).toContain('37.1');

  await press(pressable(r.root, '保存这一次'));
  const [t] = await listTrials(mockDb, 'cmj-1');
  expect(t).toMatchObject({ value: 37.1, fps: 240, takeoff_frame: 120, landing_frame: 252, video_uri: null });
  // The clip stays in the photo library; the app keeps no copy of it.
  expect(persistVideo).not.toHaveBeenCalled();
  expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/measure/result', params: { metric: 'cmj', session: 'cmj-1' } });
});

it('marks several jumps in one clip', async () => {
  mockParams = { metric: 'cmj', session: 'cmj-2', uri: 'file:///three.mov', fps: '0' };
  const r = await render();
  await step(r.root, 120);
  await press(byLabel(r.root, '把当前帧标为起跳帧'));
  await step(r.root, 132);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  await press(pressable(r.root, '保存，接着标这段视频的下一跳'));
  expect(mockRouter.replace).not.toHaveBeenCalled();
  // The marks are cleared and the frame stays where the first jump landed.
  expect(texts(r.root)).toContain('已存 1 次');
  expect(texts(r.root)).toContain('#252');
  expect(texts(r.root)).toContain('标记起跳帧和落地帧后显示结果');

  // Second jump: 128 frames = 533 ms = 34.9 cm.
  await step(r.root, 148);
  await press(byLabel(r.root, '把当前帧标为起跳帧'));
  await step(r.root, 128);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  expect(texts(r.root)).toContain('34.9');
  await press(pressable(r.root, '保存这一次'));

  expect((await listTrials(mockDb, 'cmj-2')).map((t) => [t.takeoff_frame, t.landing_frame, t.value])).toEqual([
    [120, 252, 37.1],
    [400, 528, 34.9],
  ]);
  expect(mockRouter.replace).toHaveBeenCalledTimes(1);
});

it('goes to the result after the last saved jump without marking another', async () => {
  mockParams = { metric: 'cmj', session: 'cmj-3', uri: 'file:///one.mov', fps: '0' };
  const r = await render();
  await step(r.root, 120);
  await press(byLabel(r.root, '把当前帧标为起跳帧'));
  await step(r.root, 132);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  await press(pressable(r.root, '保存，接着标这段视频的下一跳'));
  await press(pressable(r.root, '看结果'));
  expect(await listTrials(mockDb, 'cmj-3')).toHaveLength(1);
  expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/measure/result', params: { metric: 'cmj', session: 'cmj-3' } });
});

it('calibrates a filmed run-up touch with the reading on the wall', async () => {
  mockParams = { metric: 'approach_touch', session: 'touch-1', uri: 'file:///touch.mov', fps: '0' };
  const r = await render();
  await step(r.root, 100);
  await press(byLabel(r.root, '把当前帧标为起跳帧'));
  // 120 frames: 0.5 s, 30.7 cm on top of the 240 cm standing reach.
  await step(r.root, 120);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  expect(texts(r.root)).toContain('270.7');
  await act(async () => r.root.find((n) => n.props.accessibilityLabel === '墙上摸到的刻度（cm）' && typeof n.props.onChangeText === 'function').props.onChangeText('277'));
  await press(pressable(r.root, '保存这一次'));

  const [t] = await listTrials(mockDb, 'touch-1');
  expect(t).toMatchObject({ value: 277, detail: { touched_cm: 277, jump_cm: 30.7, standing_reach_cm: 240 } });
  // The next filmed touch without a reading gets the 6.3 cm this one showed.
  expect(await touchOffsetFor(mockDb, 1)).toBe(6.3);
});

it('saves a drop jump with its box height and goes straight back to the box ladder', async () => {
  mockParams = { metric: 'dj_rsi', session: 'dj-1', uri: 'file:///dj.mov', fps: '0', from: 'dj', box: '40' };
  const r = await render();
  await press(byLabel(r.root, '把当前帧标为触地帧'));
  await step(r.root, 48);
  await press(byLabel(r.root, '把当前帧标为起跳帧'));
  await step(r.root, 120);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  await press(pressable(r.root, '保存这一次'));

  const [t] = await listTrials(mockDb, 'dj-1');
  expect(t).toMatchObject({ value: 1.53, takeoff_frame: 48, landing_frame: 168, detail: { source: 'video', contact_ms: 200, box_cm: 40 } });
  expect(mockRouter.dismiss).toHaveBeenCalledWith(2);
  // Each drop jump needs its own box height, so the clip can't be reused for the next one here.
  expect(texts(r.root)).not.toContain('接着标这段视频的下一跳');
});

describe('several clips picked at once', () => {
  const queue = JSON.stringify({ screen: 'analyse', clips: [{ uri: 'file:///next.mov' }] });

  it('goes on to the next clip instead of the result', async () => {
    mockParams = { metric: 'cmj', session: 'cmj-q', uri: 'file:///first.mov', fps: '0', from: 'testday', queue };
    const r = await render();
    expect(texts(r.root)).toContain('还有 1 段视频');
    await step(r.root, 120);
    await press(byLabel(r.root, '把当前帧标为起跳帧'));
    await step(r.root, 132);
    await press(byLabel(r.root, '把当前帧标为落地帧'));
    await press(pressable(r.root, '保存这一次'));
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/measure/analyse', params: { metric: 'cmj', session: 'cmj-q', from: 'testday', uri: 'file:///next.mov', fps: '0' } });
  });

  it('can skip a clip', async () => {
    mockParams = { metric: 'cmj', session: 'cmj-q2', uri: 'file:///first.mov', fps: '0', queue };
    const r = await render();
    await press(pressable(r.root, '跳过这段，看下一段'));
    expect(await listTrials(mockDb, 'cmj-q2')).toHaveLength(0);
    expect(mockRouter.replace).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ uri: 'file:///next.mov' }) }));
  });
});

it('shows the frame number in white on the dark badge over the video', async () => {
  mockParams = { metric: 'cmj', session: 'cmj-badge', uri: 'file:///clip.mov', fps: '0' };
  const r = await render();
  const frame = r.root.findAllByType(Text).find((t) => [t.props.children].flat().join('') === '#0')!;
  const time = r.root.findAllByType(Text).find((t) => [t.props.children].flat().join('') === '0 ms')!;
  const color = (t: ReactTestInstance) => [t.props.style].flat().reduce((a, s) => ({ ...a, ...s }), {}).color;
  expect(color(frame)).toBe('#FFFFFF');
  expect(color(time)).toBe('rgba(255,255,255,0.7)');
  // The phase tag uses the dark phase colours, so it sits on white, where each of them is readable.
  const tag = r.root.findAll((n) => [n.props.style].flat().some((s) => s?.borderWidth === 1 && s?.position === 'absolute'))[0];
  expect([tag.props.style].flat().reduce((a, s) => ({ ...a, ...s }), {}).backgroundColor).toBe('#FFFFFF');
});

it('asks nothing about the frame rate of a clip filmed in the app', async () => {
  mockParams = { metric: 'cmj', session: 'cmj-cam', uri: 'file:///take.mp4', fps: '60', source: 'camera' };
  const r = await render();
  expect(texts(r.root)).not.toContain('拍摄帧率');
  expect(texts(r.root)).not.toContain('慢动作');
});

it('marks two med-ball slams in one clip, with the ball’s mass and size saved with each', async () => {
  mockParams = { metric: 'med_ball_slam', session: 'slam-1', uri: 'file:///slams.mov', fps: '0', stature: '175', ball: '30', load: '6' };
  const r = await render();
  expect(texts(r.root)).toContain('标记球过头顶和落地两帧后显示速度');

  // 1.75 m − 0.15 m = 1.6 m in 40 frames at 240 fps = 9.6 m/s.
  await step(r.root, 100);
  await press(byLabel(r.root, '把当前帧标为过头顶帧'));
  await step(r.root, 40);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  expect(texts(r.root)).toContain('167');
  expect(texts(r.root)).toContain('9.6');
  await press(pressable(r.root, '保存，接着标这段视频的下一次'));
  expect(texts(r.root)).toContain('这段视频已存 1 次，可以接着往后标下一次');

  // Second slam: 48 frames = 8.0 m/s.
  await step(r.root, 600);
  await press(byLabel(r.root, '把当前帧标为过头顶帧'));
  await step(r.root, 48);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  expect(texts(r.root)).toContain('8.0');
  await press(pressable(r.root, '保存这一次'));

  const trials = await listTrials(mockDb, 'slam-1');
  expect(trials.map((t) => [t.takeoff_frame, t.landing_frame, t.value, t.load_kg])).toEqual([
    [100, 140, 9.6, 6],
    [740, 788, 8, 6],
  ]);
  expect(trials[0].detail).toEqual({ source: 'video', stature_cm: 175, ball_cm: 30, drop_m: 1.6 });
  expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/measure/result', params: { metric: 'med_ball_slam', session: 'slam-1' } });
});

it('rejects slam marks too close together for any throw', async () => {
  mockParams = { metric: 'med_ball_slam', session: 'slam-2', uri: 'file:///slams.mov', fps: '0', stature: '175', ball: '30' };
  const r = await render();
  await step(r.root, 100);
  await press(byLabel(r.root, '把当前帧标为过头顶帧'));
  await step(r.root, 5);
  await press(byLabel(r.root, '把当前帧标为落地帧'));
  // At 240 fps 5 frames is 21 ms: no throw is that fast.
  expect(texts(r.root)).toContain('速度超过 25 m/s');
});

it('repeats frame stepping while held and highlights the mark at the current frame', async () => {
  jest.useFakeTimers();
  try {
    mockParams = { metric: 'cmj', session: 'cmj-hold', uri: 'file:///clip.mov', fps: '0' };
    const r = await render();
    const fwd10 = byLabel(r.root, '前进 10 帧');
    await act(async () => fwd10.props.onPressIn?.({}));
    // 280 ms hold threshold + 3 × 65 ms repeats = 3 steps (+30 frames) before release.
    await act(async () => jest.advanceTimersByTime(280 + 65 * 3));
    await act(async () => fwd10.props.onPressOut?.({}));
    // Advancing time after release must not keep stepping.
    await act(async () => jest.advanceTimersByTime(300));
    expect(texts(r.root)).toContain('#30');

    await press(byLabel(r.root, '把当前帧标为起跳帧'));
    expect(texts(r.root)).toContain('#30\n当前帧');
    await act(async () => r.unmount());
  } finally {
    jest.useRealTimers();
  }
});
