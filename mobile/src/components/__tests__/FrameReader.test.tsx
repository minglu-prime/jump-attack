// Verifies FrameReader crash circuit breaker (max 2 reloads, then degraded error state).
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { FrameReader, type FrameReaderHandle } from '../FrameReader';

const mockWeb: { props: Record<string, any> | null; inject: jest.Mock; reload: jest.Mock } = {
  props: null,
  inject: jest.fn(),
  reload: jest.fn(),
};

jest.mock('@/media/frameGrabber', () => ({
  ...jest.requireActual('@/media/frameGrabber'),
  stageForGrabbing: async () => ({ page: 'file:///cache/jump-detect/grab.html', dir: 'file:///cache/jump-detect/' }),
  unstage: jest.fn(),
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

let r: ReactTestRenderer | null = null;

beforeEach(() => {
  mockWeb.props = null;
  mockWeb.inject.mockClear();
  mockWeb.reload.mockClear();
});

afterEach(async () => {
  if (r) {
    await act(async () => r!.unmount());
    r = null;
  }
});

it('limits WebView reloads to 2 crashes and reports error on the 3rd crash', async () => {
  const onReady = jest.fn();
  const onError = jest.fn();
  const ref = React.createRef<FrameReaderHandle>();
  await act(async () => {
    r = create(<FrameReader ref={ref} uri="file:///clip.mov" fileFps={240} onReady={onReady} onError={onError} />);
  });

  // Crashes 1 and 2 reload silently when idle
  await act(async () => mockWeb.props!.onContentProcessDidTerminate());
  await act(async () => mockWeb.props!.onRenderProcessGone());
  expect(mockWeb.reload).toHaveBeenCalledTimes(2);
  expect(onError).not.toHaveBeenCalled();

  // Crash 3 trips the circuit breaker: no 3rd reload, notifies parent via onError
  await act(async () => mockWeb.props!.onContentProcessDidTerminate());
  expect(mockWeb.reload).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledTimes(1);

  // Subsequent read rejects immediately instead of hanging for 30s
  await expect(ref.current!.read({ frames: [0], rect: { x: 0, y: 0, w: 10, h: 10 }, w: 10, h: 10 })).rejects.toThrow();
});
