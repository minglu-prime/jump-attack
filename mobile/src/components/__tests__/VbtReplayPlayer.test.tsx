// Verifies VbtReplayPlayer incremental overlay updates (no re-staging), serialized async File.write + ack, disk pre-check, and crash circuit breaker.
import React from 'react';
import { Text } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import type { BarOverlay } from '@/domain/barPath';
import { getMetric } from '@/domain/metrics';

import { VbtReplayPlayer, type VbtReplayHandle } from '../VbtReplayPlayer';

const mockWeb: { props: Record<string, any> | null; inject: jest.Mock; reload: jest.Mock } = {
  props: null,
  inject: jest.fn(),
  reload: jest.fn(),
};
const mockStage = jest.fn(async (_uri: string, _page: (v: string) => string) => ({
  page: 'file:///cache/jump-detect/grab.html',
  dir: 'file:///cache/jump-detect/',
}));
const mockUnstage = jest.fn();
const mockSaveGallery = jest.fn(async (_uri: string) => ({ ok: true as const }));
const mockShare = jest.fn(async (_uri: string, _opts?: object) => {});

const mockFs = {
  availableDiskSpace: 500e6 as number | undefined,
  events: [] as string[],
  pendingWrites: [] as { content: string; resolve: () => void }[],
  deferWrites: false,
};

jest.mock('@/media/frameGrabber', () => ({
  stageForGrabbing: (uri: string, page: (v: string) => string) => mockStage(uri, page),
  unstage: (dir: string) => mockUnstage(dir),
}));
jest.mock('@/media/gallery', () => ({
  saveVideoToGallery: (uri: string) => mockSaveGallery(uri),
}));
jest.mock('expo-sharing', () => ({
  shareAsync: (uri: string, opts?: object) => mockShare(uri, opts),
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
jest.mock('react-native-webview', () => {
  const R = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const WebView = R.forwardRef((props: Record<string, any>, ref: unknown) => {
    mockWeb.props = props;
    R.useImperativeHandle(ref, () => ({ injectJavaScript: mockWeb.inject, reload: mockWeb.reload }));
    return <View testID="vbt-webview" />;
  });
  WebView.displayName = 'WebView';
  return { WebView };
});

const DEF = getMetric('vbt_squat')!;

function makeOverlay(repCount: number): BarOverlay {
  return {
    points: [
      { t: 0, x: 360, y: 800, v: 0, phase: 'idle', rep: -1 },
      { t: 1, x: 360, y: 600, v: 0.7, phase: 'con', rep: 0 },
    ],
    reps: Array.from({ length: repCount }, (_, i) => ({
      index: i + 1,
      eccStart: i * 2,
      start: i * 2 + 0.8,
      end: i * 2 + 1.6,
      mv: 0.7 - i * 0.05,
      mpv: 0.7 - i * 0.05,
      pv: 1.1,
      romCm: 55,
      loss: i * 0.07,
    })),
    diameter: 200,
    plateCm: 45,
    timeScale: 1,
    trimStart: 0,
    trimEnd: repCount * 2,
    maxV: 1.2,
  };
}

function texts(root: ReactTestInstance): string {
  return root
    .findAllByType(Text)
    .map((t) => [t.props.children].flat(Infinity).filter((c) => typeof c === 'string' || typeof c === 'number').join(''))
    .join('\n');
}

async function post(m: unknown) {
  await act(async () => {
    await mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify(m) } });
  });
}

let r: ReactTestRenderer | null = null;

beforeEach(() => {
  mockWeb.props = null;
  mockWeb.inject.mockClear();
  mockWeb.reload.mockClear();
  mockStage.mockClear();
  mockUnstage.mockClear();
  mockSaveGallery.mockClear();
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

describe('VbtReplayPlayer', () => {
  it('updates overlay via injectJavaScript without re-staging or reloading WebView when reps change', async () => {
    const overlay1 = makeOverlay(3);
    const overlay2 = makeOverlay(2);
    await act(async () => {
      r = create(<VbtReplayPlayer uri="file:///clip.mp4" def={DEF} loadKg={120} fileFps={60} date="2026-12-01" overlay={overlay1} />);
    });
    expect(mockStage).toHaveBeenCalledTimes(1);
    await post({ type: 'ready' });
    mockWeb.inject.mockClear();

    await act(async () => {
      r!.update(<VbtReplayPlayer uri="file:///clip.mp4" def={DEF} loadKg={120} fileFps={60} date="2026-12-01" overlay={overlay2} />);
    });

    expect(mockStage).toHaveBeenCalledTimes(1);
    expect(mockUnstage).not.toHaveBeenCalled();
    expect(mockWeb.inject).toHaveBeenCalledWith(expect.stringContaining('window.vbtReplay?.updateConfig('));
  });

  it('awaits async File.write() in strict serial order and sends ack before saving and deleting temp file', async () => {
    mockFs.deferWrites = true;
    const ref = React.createRef<VbtReplayHandle>();
    await act(async () => {
      r = create(<VbtReplayPlayer ref={ref} uri="file:///clip.mp4" def={DEF} loadKg={120} fileFps={60} date="2026-12-01" overlay={makeOverlay(1)} />);
    });
    await post({ type: 'ready' });
    mockWeb.inject.mockClear();

    let exportPromise!: Promise<{ ok: boolean; problem?: string }>;
    act(() => {
      exportPromise = ref.current!.exportVideo('gallery');
    });

    // Fire two parts concurrently without waiting for the first write to settle
    const p0 = mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'file', mime: 'video/mp4', part: 0, parts: 2, data: 'AAAA', totalBytes: 8 }) } });
    const p1 = mockWeb.props!.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'file', mime: 'video/mp4', part: 1, parts: 2, data: 'BBBB', totalBytes: 8 }) } });
    await Promise.resolve();

    // Only part 0 should have started writing so far; saveVideoToGallery must NOT have been called yet
    expect(mockFs.pendingWrites).toHaveLength(1);
    expect(mockFs.pendingWrites[0].content).toBe('AAAA');
    expect(mockSaveGallery).not.toHaveBeenCalled();

    // Resolve part 0 write -> part 0 ack sent, then part 1 write begins
    await act(async () => {
      mockFs.pendingWrites.shift()!.resolve();
      await p0;
    });
    expect(mockWeb.inject).toHaveBeenCalledWith('window.vbtReplay?.ack(0, true); true;');
    expect(mockFs.pendingWrites).toHaveLength(1);
    expect(mockFs.pendingWrites[0].content).toBe('BBBB');
    expect(mockSaveGallery).not.toHaveBeenCalled();

    // Resolve part 1 write -> part 1 ack sent, then saveVideoToGallery, then delete
    await act(async () => {
      mockFs.pendingWrites.shift()!.resolve();
      await p1;
    });
    const outcome = await exportPromise;
    expect(outcome).toEqual({ ok: true });
    expect(mockWeb.inject).toHaveBeenCalledWith('window.vbtReplay?.ack(1, true); true;');
    expect(mockSaveGallery).toHaveBeenCalledTimes(1);
    expect(mockFs.events).toEqual([
      expect.stringMatching(/^create:/),
      'write-start:AAAA:fresh',
      'write-end:AAAA',
      'write-start:BBBB:append',
      'write-end:BBBB',
      expect.stringMatching(/^delete:/),
    ]);
  });

  it('fails fast with a clear message when available disk space is insufficient', async () => {
    mockFs.availableDiskSpace = 1024;
    const ref = React.createRef<VbtReplayHandle>();
    await act(async () => {
      r = create(<VbtReplayPlayer ref={ref} uri="file:///clip.mp4" def={DEF} loadKg={120} fileFps={60} date="2026-12-01" overlay={makeOverlay(1)} />);
    });
    await post({ type: 'ready' });

    let outcome!: { ok: boolean; problem?: string };
    await act(async () => {
      outcome = await ref.current!.exportVideo('gallery');
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.problem).toContain('存储空间');
    expect(mockSaveGallery).not.toHaveBeenCalled();
  });

  it('trips the crash circuit breaker after 2 reloads and renders a degraded error state', async () => {
    await act(async () => {
      r = create(<VbtReplayPlayer uri="file:///clip.mp4" def={DEF} loadKg={120} fileFps={60} date="2026-12-01" overlay={makeOverlay(1)} />);
    });
    await act(async () => mockWeb.props!.onContentProcessDidTerminate());
    await act(async () => mockWeb.props!.onRenderProcessGone());
    expect(mockWeb.reload).toHaveBeenCalledTimes(2);

    // 3rd crash must NOT reload again
    await act(async () => mockWeb.props!.onContentProcessDidTerminate());
    expect(mockWeb.reload).toHaveBeenCalledTimes(2);
    expect(texts(r!.root)).toContain('反复中断');
  });
});
