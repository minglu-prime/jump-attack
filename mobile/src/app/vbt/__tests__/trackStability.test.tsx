// Verifies vbt/track.tsx: vbt-videos/ isolation, onRenderProcessGone + 2-reload circuit breaker, duplicate DB insert prevention on export retry, and save re-entrancy lock.
import { Alert, Text } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { migrate } from '@/db/migrations';
import { listTrials } from '@/db/repo';
import { openMemoryDb } from '@/db/testing/memoryDb';

import TrackSet from '../track';

const mockDb = openMemoryDb();
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };
const mockWeb: { props: Record<string, any> | null; inject: jest.Mock; reload: jest.Mock } = {
  props: null,
  inject: jest.fn(),
  reload: jest.fn(),
};
const mockPersistVideo = jest.fn(async (_uri: string, _session: string, subdir?: string) => `file:///docs/${subdir ?? 'videos'}/set-1.mov`);
const mockStageForTracking = jest.fn(async (_uri?: string, _page?: (videoName: string) => string) => ({ page: 'file:///cache/bar-track/track.html', dir: 'file:///cache/bar-track/' }));
const mockExportVideo = jest.fn(async (): Promise<{ ok: true } | { ok: false; problem: string }> => ({ ok: true }));
const mockProbeFrameRate = jest.fn(async (_uri: string): Promise<number | null> => null);

let mockParams: Record<string, string> = { lift: 'vbt_squat', session: 'vbt-stab-1', load: '120', uri: 'file:///picked/clip.mov', fps: '60' };
let mockTrackFrameRate: number | null = 60;

jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
jest.mock('@/state/athlete', () => ({ useAthlete: () => ({ current: { id: 1, name: '我自己' } }) }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(), notificationAsync: jest.fn(), NotificationFeedbackType: { Success: 'success' } }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter;
  },
  useLocalSearchParams: () => mockParams,
  Stack: { Screen: () => null },
}));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: async () => ({ canceled: true }),
  UIImagePickerPreferredAssetRepresentationMode: { Current: 'current' },
}));
jest.mock('expo-video', () => ({ useVideoPlayer: (uri: string | null) => jest.requireActual('react').useMemo(() => ({ uri }), [uri]) }));
jest.mock('expo', () => {
  const R = jest.requireActual('react');
  return {
    ...jest.requireActual('expo'),
    useEventListener: (p: unknown, _e: string, cb: (x: unknown) => void) => R.useEffect(() => cb({ availableVideoTracks: [{ frameRate: mockTrackFrameRate }] }), [p]),
  };
});
jest.mock('@/media/frameRate', () => ({
  probeFrameRate: (uri: string) => mockProbeFrameRate(uri),
}));
jest.mock('@/media/videos', () => ({
  stageForTracking: (...args: unknown[]) => mockStageForTracking(...(args as [])),
  persistVideo: (uri: string, session: string, subdir?: string) => mockPersistVideo(uri, session, subdir),
}));
jest.mock('react-native-webview', () => {
  const R = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const WebView = R.forwardRef((props: Record<string, any>, ref: unknown) => {
    mockWeb.props = props;
    R.useImperativeHandle(ref, () => ({ injectJavaScript: mockWeb.inject, reload: mockWeb.reload }));
    return <View />;
  });
  WebView.displayName = 'WebView';
  return { WebView };
});
const mockStorage = new Map<string, string>();
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => mockStorage.get(k) ?? null,
    setItem: async (k: string, v: string) => void mockStorage.set(k, v),
    removeItem: async (k: string) => void mockStorage.delete(k),
  },
}));
jest.mock('@/components/VbtReplayPlayer', () => {
  const R = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const VbtReplayPlayer = R.forwardRef((_props: Record<string, any>, ref: unknown) => {
    R.useImperativeHandle(ref, () => ({ exportVideo: mockExportVideo, cancelExport: jest.fn() }));
    return <View testID="vbt-replay-player" />;
  });
  VbtReplayPlayer.displayName = 'VbtReplayPlayer';
  return { VbtReplayPlayer };
});

function squatClip(concentric: number[]): [number, number, number, number][] {
  const px = 200 / 45;
  const phases: [number, number][] = [[0.6, 0], ...concentric.flatMap((c): [number, number][] => [[1, -55], [c, 0], [1, 0]])];
  const total = phases.reduce((s, p) => s + p[0], 0);
  const out: [number, number, number, number][] = [];
  for (let i = 0; i <= total * 60; i++) {
    const t = i / 60;
    let from = 0;
    let at = 0;
    let h = phases[phases.length - 1][1];
    for (const [dur, to] of phases) {
      if (t <= at + dur) {
        h = from + (to - from) * (1 - Math.cos((Math.PI * (t - at)) / dur)) / 2;
        break;
      }
      at += dur;
      from = to;
    }
    out.push([t, 360, 800 - h * px, 0.95]);
  }
  return out;
}

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

function pressable(root: ReactTestInstance, label: string): ReactTestInstance {
  return root.find(
    (n) =>
      typeof n.props.onPress === 'function' &&
      (n.props.accessibilityLabel === label || n.findAllByType(Text).some((t) => [t.props.children].flat().join('') === label)),
  );
}

let r: ReactTestRenderer | null = null;

beforeAll(async () => {
  await migrate(mockDb);
});

beforeEach(() => {
  mockWeb.props = null;
  mockWeb.inject.mockClear();
  mockWeb.reload.mockClear();
  mockRouter.back.mockClear();
  mockPersistVideo.mockClear();
  mockStageForTracking.mockClear();
  mockExportVideo.mockReset().mockResolvedValue({ ok: true });
  mockProbeFrameRate.mockReset().mockResolvedValue(null);
  mockTrackFrameRate = 60;
  mockStorage.clear();
});

afterEach(async () => {
  if (r) {
    await act(async () => r!.unmount());
    r = null;
  }
});

describe('vbt/track stability', () => {
  it('wires onRenderProcessGone and trips the crash circuit breaker after 2 reloads', async () => {
    mockParams = { lift: 'vbt_squat', session: 'vbt-crash-1', load: '100', uri: 'file:///picked/clip.mov', fps: '60' };
    await act(async () => {
      r = create(<TrackSet />);
    });
    expect(typeof mockWeb.props!.onRenderProcessGone).toBe('function');

    await act(async () => mockWeb.props!.onContentProcessDidTerminate());
    await act(async () => mockWeb.props!.onRenderProcessGone());
    expect(mockWeb.reload).toHaveBeenCalledTimes(2);

    // 3rd crash must trip circuit breaker instead of infinite reload loop
    await act(async () => mockWeb.props!.onError());
    expect(mockWeb.reload).toHaveBeenCalledTimes(2);
    expect(texts(r!.root)).toContain('反复');
  });

  it('persists VBT video into vbt-videos/ and retries export only (no duplicate DB insert) when auto-export fails', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams = { lift: 'vbt_squat', session: 'vbt-retry-1', load: '120', uri: 'file:///picked/clip.mov', fps: '60' };
    await act(async () => {
      r = create(<TrackSet />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 5, width: 720, height: 1280 }) } }));
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'done', samples: squatClip([0.8]), diameter: 200, lost: false }) } }));

    // Enable auto-export and make the first export fail
    await act(async () => pressable(r!.root, '保存时自动导出视频到相册').props.onPress());
    mockExportVideo.mockResolvedValueOnce({ ok: false, problem: '相册权限被拒绝' });

    const saveLabel = texts(r!.root).match(/保存这一组 · 0\.\d\d m\/s/)![0];
    await act(async () => pressable(r!.root, saveLabel).props.onPress());

    // Persisted to vbt-videos/ and inserted once; stays on screen to allow retry
    expect(mockPersistVideo).toHaveBeenCalledTimes(1);
    expect(mockPersistVideo).toHaveBeenCalledWith('file:///picked/clip.mov', 'vbt-retry-1', 'vbt-videos');
    expect(await listTrials(mockDb, 'vbt-retry-1')).toHaveLength(1);
    expect(mockExportVideo).toHaveBeenCalledTimes(1);
    expect(mockRouter.back).not.toHaveBeenCalled();

    // Retry save: must NOT insert a 2nd trial or re-copy the video, only retry exportVideo!
    mockExportVideo.mockResolvedValueOnce({ ok: true });
    const retryBtn = pressable(r!.root, '导出视频');
    await act(async () => retryBtn.props.onPress());

    expect(mockPersistVideo).toHaveBeenCalledTimes(1);
    expect(await listTrials(mockDb, 'vbt-retry-1')).toHaveLength(1);
    expect(mockExportVideo).toHaveBeenCalledTimes(2);
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    alertSpy.mockRestore();
  });

  it('blocks concurrent duplicate save() calls via re-entrancy lock', async () => {
    let resolvePersist!: (uri: string) => void;
    mockPersistVideo.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePersist = resolve;
        }),
    );
    mockParams = { lift: 'vbt_squat', session: 'vbt-lock-1', load: '110', uri: 'file:///picked/clip.mov', fps: '60' };
    await act(async () => {
      r = create(<TrackSet />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 5, width: 720, height: 1280 }) } }));
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'done', samples: squatClip([0.8]), diameter: 200, lost: false }) } }));

    const saveLabel = texts(r!.root).match(/保存这一组 · 0\.\d\d m\/s/)![0];
    const btn = pressable(r!.root, saveLabel);
    act(() => {
      btn.props.onPress();
      btn.props.onPress();
    });
    await act(async () => {
      resolvePersist('file:///docs/vbt-videos/set-1.mov');
    });
    expect(mockPersistVideo).toHaveBeenCalledTimes(1);
    expect(await listTrials(mockDb, 'vbt-lock-1')).toHaveLength(1);
  });

  it('switches to manual mode without re-calling stageForTracking (no video recopy)', async () => {
    mockParams = { lift: 'vbt_squat', session: 'vbt-manual-1', load: '100', uri: 'file:///picked/clip.mov', fps: '60' };
    await act(async () => {
      r = create(<TrackSet />);
    });
    expect(mockStageForTracking).toHaveBeenCalledTimes(1);
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 5, width: 720, height: 1280 }) } }));
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'done', samples: squatClip([0.8]), diameter: 200, lost: false }) } }));

    await act(async () => pressable(r!.root, '手动微调圆圈重测').props.onPress());
    // Must reuse existing staged video/page without recopying!
    expect(mockStageForTracking).toHaveBeenCalledTimes(1);
    expect(mockWeb.props?.source?.uri).toBe('file:///cache/bar-track/track.html#manual');
  });

  it('uses MP4 container probed FPS when expo-video reports frameRate: null on Android', async () => {
    mockTrackFrameRate = null;
    mockProbeFrameRate.mockResolvedValueOnce(59.94);
    mockParams = { lift: 'vbt_squat', session: 'vbt-fps-1', load: '100', uri: 'file:///picked/android60.mp4' };
    let stagedHtml = '';
    mockStageForTracking.mockImplementationOnce(async (_uri?: string, page?: (videoName: string) => string) => {
      if (page) stagedHtml = page('clip.mp4');
      return { page: 'file:///cache/bar-track/track.html', dir: 'file:///cache/bar-track/' };
    });

    await act(async () => {
      r = create(<TrackSet />);
    });

    expect(mockProbeFrameRate).toHaveBeenCalledWith('file:///picked/android60.mp4');
    expect(mockStageForTracking).toHaveBeenCalledTimes(1);
    expect(stagedHtml).toContain('"fps":60');
  });
});
