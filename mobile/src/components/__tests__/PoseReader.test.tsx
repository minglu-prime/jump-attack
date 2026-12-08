// Verifies PoseReader crash circuit breaker (max 2 reloads, then degraded error state).
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { PoseReader, type PoseReaderHandle } from '../PoseReader';

const mockWeb: { props: Record<string, any> | null; inject: jest.Mock; reload: jest.Mock } = {
  props: null,
  inject: jest.fn(),
  reload: jest.fn(),
};

jest.mock('@/media/poseLib', () => ({
  stagePosePage: async () => ({
    page: 'file:///docs/pose/run-1/page.html',
    dir: 'file:///docs/pose/run-1',
    root: 'file:///docs/pose',
  }),
  unstagePosePage: jest.fn(),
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
  const ref = React.createRef<PoseReaderHandle>();
  await act(async () => {
    r = create(<PoseReader ref={ref} uri="file:///clip.mov" fileFps={240} onReady={onReady} onError={onError} />);
  });

  await act(async () => mockWeb.props!.onContentProcessDidTerminate());
  await act(async () => mockWeb.props!.onRenderProcessGone());
  expect(mockWeb.reload).toHaveBeenCalledTimes(2);
  expect(onError).not.toHaveBeenCalled();

  await act(async () => mockWeb.props!.onContentProcessDidTerminate());
  expect(mockWeb.reload).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledTimes(1);

  await expect(ref.current!.everyone([0])).rejects.toThrow();
});
