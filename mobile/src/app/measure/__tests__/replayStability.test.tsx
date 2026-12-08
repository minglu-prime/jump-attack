// Verifies measure/replay.tsx serialized async File.write + ack, disk space pre-check, and crash circuit breaker.
import { Text } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import Replay from '../replay';

const mockWeb: { props: Record<string, any> | null; inject: jest.Mock; reload: jest.Mock } = {
  props: null,
  inject: jest.fn(),
  reload: jest.fn(),
};
const mockShare = jest.fn(async (_uri: string, _opts?: object) => {});
const mockFs = {
  availableDiskSpace: 500e6 as number | undefined,
  events: [] as string[],
  pendingWrites: [] as { content: string; resolve: () => void }[],
  deferWrites: false,
};

jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({
    uri: 'file:///picked/IMG_0004.MOV',
    metric: 'rj_rsi',
    fileFps: '240',
    captureFps: '240',
    from: '150',
    to: '700',
    events: JSON.stringify([{ takeoff: 200, landing: 300, counted: true }]),
  }),
}));
jest.mock('@/media/frameGrabber', () => ({
  ...jest.requireActual('@/media/frameGrabber'),
  stageForGrabbing: async () => ({ page: 'file:///cache/jump-detect/grab.html', dir: 'file:///cache/jump-detect/' }),
  unstage: jest.fn(),
}));
jest.mock('expo-file-system', () => ({
  Paths: {
    cache: 'file:///cache/',
    get availableDiskSpace() {
      return mockFs.availableDiskSpace;
    },
  },
  File: class {
    name: string;
    uri: string;
    constructor(_dir: string, name: string) {
      this.name = name;
      this.uri = `file:///cache/${name}`;
    }
    create() {
      mockFs.events.push(`create:${this.name}`);
    }
    write(content: string, opts?: object) {
      mockFs.events.push(`write-start:${content}:${(opts as { append?: boolean })?.append ? 'append' : 'fresh'}`);
      if (!mockFs.deferWrites) {
        mockFs.events.push(`write-end:${content}`);
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        mockFs.pendingWrites.push({
          content,
          resolve: () => {
            mockFs.events.push(`write-end:${content}`);
            resolve();
          },
        });
      });
    }
    delete() {
      mockFs.events.push(`delete:${this.name}`);
    }
  },
}));
jest.mock('expo-sharing', () => ({ shareAsync: (uri: string, opts?: object) => mockShare(uri, opts) }));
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

beforeEach(() => {
  mockWeb.props = null;
  mockWeb.inject.mockClear();
  mockWeb.reload.mockClear();
  mockShare.mockClear();
  mockFs.availableDiskSpace = 500e6;
  mockFs.events.length = 0;
  mockFs.pendingWrites.length = 0;
  mockFs.deferWrites = false;
});

afterEach(async () => {
  if (r) {
    await act(async () => r!.unmount());
    r = null;
  }
});

describe('measure/replay stability', () => {
  it('serializes async File.write() and sends ack before sharing and deleting temp file', async () => {
    mockFs.deferWrites = true;
    await act(async () => {
      r = create(<Replay />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready' }) } }));
    await act(async () => button(r!, '导出视频').props.onPress());
    mockWeb.inject.mockClear();

    const p0 = mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'file', mime: 'video/mp4', part: 0, parts: 2, data: 'AAAA', totalBytes: 8 }) } });
    const p1 = mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'file', mime: 'video/mp4', part: 1, parts: 2, data: 'BBBB', totalBytes: 8 }) } });
    await Promise.resolve();

    expect(mockFs.pendingWrites).toHaveLength(1);
    expect(mockShare).not.toHaveBeenCalled();

    await act(async () => {
      mockFs.pendingWrites.shift()!.resolve();
      await p0;
    });
    expect(mockWeb.inject).toHaveBeenCalledWith('window.replay?.ack(0, true); true;');
    expect(mockFs.pendingWrites).toHaveLength(1);
    expect(mockShare).not.toHaveBeenCalled();

    await act(async () => {
      mockFs.pendingWrites.shift()!.resolve();
      await p1;
    });
    expect(mockWeb.inject).toHaveBeenCalledWith('window.replay?.ack(1, true); true;');
    expect(mockShare).toHaveBeenCalledTimes(1);
    expect(mockFs.events).toEqual([
      expect.stringMatching(/^create:/),
      'write-start:AAAA:fresh',
      'write-end:AAAA',
      'write-start:BBBB:append',
      'write-end:BBBB',
      expect.stringMatching(/^delete:/),
    ]);
  });

  it('aborts export before starting when available disk space is below reserve', async () => {
    mockFs.availableDiskSpace = 1024;
    await act(async () => {
      r = create(<Replay />);
    });
    await act(async () => mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready' }) } }));
    mockWeb.inject.mockClear();

    await act(async () => button(r!, '导出视频').props.onPress());
    expect(mockWeb.inject).not.toHaveBeenCalledWith('window.replay.exportVideo(); true;');
    expect(texts(r!.root)).toContain('存储空间');
  });

  it('stops reloading after 2 WebView crashes and shows degraded error state', async () => {
    await act(async () => {
      r = create(<Replay />);
    });
    await act(async () => mockWeb.props!.onContentProcessDidTerminate());
    await act(async () => mockWeb.props!.onRenderProcessGone());
    expect(mockWeb.reload).toHaveBeenCalledTimes(2);

    await act(async () => mockWeb.props!.onContentProcessDidTerminate());
    expect(mockWeb.reload).toHaveBeenCalledTimes(2);
    expect(texts(r!.root)).toContain('反复中断');
    expect(button(r!, '导出视频').props.disabled).toBe(true);
  });
});
