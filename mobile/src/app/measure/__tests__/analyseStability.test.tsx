// Verifies measure/analyse.tsx keep-awake during analysis, analyse() re-entrancy guard, and non-silent PoseReader onError.
import { Text } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { migrate } from '@/db/migrations';
import { openMemoryDb } from '@/db/testing/memoryDb';

import Analyse from '../analyse';

const mockDb = openMemoryDb();
const mockKeepAwake = jest.fn();
const mockWeb: { props: Record<string, any> | null; inject: jest.Mock } = { props: null, inject: jest.fn() };
const mockPose: { props: Record<string, any> | null; inject: jest.Mock } = { props: null, inject: jest.fn() };

jest.mock('expo-keep-awake', () => ({ useKeepAwake: (tag?: string) => mockKeepAwake(tag) }));
jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
jest.mock('@/state/athlete', () => ({ useAthlete: () => ({ current: { id: 1, name: '我自己', standing_reach_cm: null } }) }));
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn() }));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), back: jest.fn(), replace: jest.fn(), dismiss: jest.fn() },
  useLocalSearchParams: () => ({ uri: 'file:///picked/clip.mov', metric: 'cmj', session: 'cmj-s', fps: '240' }),
}));
jest.mock('expo-video', () => ({
  useVideoPlayer: (uri: string) => jest.requireActual('react').useMemo(() => ({ uri, currentTime: 0, generateThumbnailsAsync: async () => [] }), [uri]),
  VideoView: () => null,
}));
jest.mock('expo', () => {
  const R = jest.requireActual('react');
  return {
    ...jest.requireActual('expo'),
    useEventListener: (p: unknown, _e: string, cb: (x: unknown) => void) => R.useEffect(() => cb({ duration: 2.0, availableVideoTracks: [{ frameRate: 240 }] }), [p]),
  };
});
jest.mock('@/media/frameGrabber', () => ({
  ...jest.requireActual('@/media/frameGrabber'),
  stageForGrabbing: async () => ({ page: 'file:///cache/jump-detect/grab.html', dir: 'file:///cache/jump-detect/' }),
  unstage: jest.fn(),
}));
jest.mock('@/media/poseLib', () => ({
  ...jest.requireActual('@/media/poseLib'),
  poseLibReady: () => true,
  stagePosePage: async () => ({ page: 'file:///docs/pose/run-1/page.html', dir: 'file:///docs/pose/run-1', root: 'file:///docs/pose' }),
  unstagePosePage: jest.fn(),
}));
jest.mock('react-native-webview', () => {
  const R = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const WebView = R.forwardRef((props: Record<string, any>, ref: unknown) => {
    const target = String(props.source?.uri).includes('/pose/') ? mockPose : mockWeb;
    target.props = props;
    R.useImperativeHandle(ref, () => ({ injectJavaScript: target.inject, reload: jest.fn() }));
    return <View />;
  });
  WebView.displayName = 'WebView';
  return { WebView };
});

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

function button(r: ReactTestRenderer, label: string) {
  return r.root.find((n) => typeof n.props.onPress === 'function' && n.findAllByType(Text).some((t) => t.props.children === label));
}

let r: ReactTestRenderer | null = null;

beforeAll(async () => {
  await migrate(mockDb);
});

beforeEach(() => {
  mockKeepAwake.mockClear();
  mockWeb.props = null;
  mockWeb.inject.mockClear();
  mockPose.props = null;
  mockPose.inject.mockClear();
});

afterEach(async () => {
  if (r) {
    await act(async () => r!.unmount());
    r = null;
  }
});

describe('measure/analyse stability', () => {
  it('activates useKeepAwake while analysing and prevents re-entrant double starts', async () => {
    await act(async () => {
      r = create(<Analyse />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 2.0, width: 720, height: 1280 }) } }));

    const startBtn = button(r!, '开始分析');
    // Double-tap before React re-renders: re-entrancy ref lock must block the 2nd start
    act(() => {
      startBtn.props.onPress();
      startBtn.props.onPress();
    });
    expect(mockWeb.inject).toHaveBeenCalledTimes(1);
    expect(mockKeepAwake).toHaveBeenCalled();
  });

  it('logs and surfaces PoseReader errors instead of swallowing them in an empty callback', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await act(async () => {
      r = create(<Analyse />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 2.0, width: 720, height: 1280 }) } }));

    // Trigger analysis so PoseReader mounts after coarse grab finishes
    act(() => {
      button(r!, '开始分析').props.onPress();
    });
    const grabCall = JSON.parse(/window\.grab\((.*)\); true;/.exec(mockWeb.inject.mock.calls[0][0])![1]);
    // Send flat blank frames so analyseCoarse fails -> falls through to PoseReader
    const blank = Buffer.alloc(grabCall.w * grabCall.h, 128);
    for (let i = 0; i < grabCall.frames.length; i += 20) {
      const batch = Buffer.concat(grabCall.frames.slice(i, i + 20).map(() => blank));
      await act(async () =>
        mockWeb.props!.onMessage({
          nativeEvent: { data: JSON.stringify({ type: 'frames', id: grabCall.id, from: i, w: grabCall.w, h: grabCall.h, data: batch.toString('base64') }) },
        }),
      );
    }
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'done', id: grabCall.id }) } }));
    await act(async () => {});

    expect(mockPose.props).not.toBeNull();
    await act(async () =>
      mockPose.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'error', stage: 'model', message: 'WASM init failed' }) } }),
    );
    // Pose failed -> falls back to full coarse strip pass; answer that fallback grab too so analysis settles.
    if (mockWeb.inject.mock.calls.length > 1) {
      const fbCall = JSON.parse(/window\.grab\((.*)\); true;/.exec(mockWeb.inject.mock.calls[1][0])![1]);
      const fbBlank = Buffer.alloc(fbCall.w * fbCall.h, 128);
      for (let i = 0; i < fbCall.frames.length; i += 20) {
        const batch = Buffer.concat(fbCall.frames.slice(i, i + 20).map(() => fbBlank));
        await act(async () =>
          mockWeb.props!.onMessage({
            nativeEvent: { data: JSON.stringify({ type: 'frames', id: fbCall.id, from: i, w: fbCall.w, h: fbCall.h, data: batch.toString('base64') }) },
          }),
        );
      }
      await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'done', id: fbCall.id }) } }));
    }
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('PoseReader'), expect.stringContaining('WASM init failed'));
    expect(texts(r!.root)).toContain('WASM init failed');
    warnSpy.mockRestore();
  });

  it('uses a fast low-res motion probe (<=16 frames @ <=64px) and sends motion crop to PoseReader when poseLibReady()', async () => {
    await act(async () => {
      r = create(<Analyse />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 2.0, width: 720, height: 1280 }) } }));

    act(() => {
      button(r!, '开始分析').props.onPress();
    });
    expect(mockWeb.inject).toHaveBeenCalledTimes(1);
    const probeCall = JSON.parse(/window\.grab\((.*)\); true;/.exec(mockWeb.inject.mock.calls[0][0])![1]);
    // Must NOT do a 360-frame 160px full coarse scan when poseLibReady() is true!
    expect(probeCall.frames.length).toBeLessThanOrEqual(16);
    expect(Math.max(probeCall.w, probeCall.h)).toBeLessThanOrEqual(64);

    // Send frames with a moving foreground athlete in the center
    const w = probeCall.w as number;
    const h = probeCall.h as number;
    const frameBufs = (probeCall.frames as number[]).map((_, idx) => {
      const buf = Buffer.alloc(w * h, 120);
      if (idx >= 4 && idx <= 9) {
        for (let y = Math.floor(h * 0.3); y < Math.floor(h * 0.8); y++) {
          for (let x = Math.floor(w * 0.35); x < Math.floor(w * 0.65); x++) {
            buf[y * w + x] = 30;
          }
        }
      }
      return buf;
    });
    await act(async () =>
      mockWeb.props!.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'frames', id: probeCall.id, from: 0, w, h, data: Buffer.concat(frameBufs).toString('base64') }) },
      }),
    );
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'done', id: probeCall.id }) } }));
    await act(async () => {});
    expect(mockPose.props).not.toBeNull();
    await act(async () =>
      mockPose.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready', duration: 2.0, width: 720, height: 1280 }) } }),
    );

    // Must use targeted window.crops(...) instead of blind 63-tile window.everyone(...)!
    expect(mockPose.inject).toHaveBeenCalledWith(expect.stringMatching(/^window\.crops\(/));
    expect(mockPose.inject).not.toHaveBeenCalledWith(expect.stringMatching(/^window\.everyone\(/));
  });
});
