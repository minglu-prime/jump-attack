// Verifies PoseCamera wires Android onRenderProcessGone alongside iOS onContentProcessDidTerminate.
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { PoseCamera } from '../PoseCamera';

const mockWeb: { props: Record<string, any> | null } = { props: null };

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
    R.useImperativeHandle(ref, () => ({ injectJavaScript: jest.fn(), reload: jest.fn() }));
    return <View />;
  });
  WebView.displayName = 'WebView';
  return { WebView };
});

it('handles Android WebView render process crashes via onRenderProcessGone', async () => {
  const onError = jest.fn();
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <PoseCamera
        onCamera={jest.fn()}
        onRecording={jest.fn()}
        onRecorded={jest.fn()}
        onError={onError}
      />,
    );
  });
  expect(typeof mockWeb.props?.onRenderProcessGone).toBe('function');
  await act(async () => mockWeb.props!.onRenderProcessGone());
  expect(onError).toHaveBeenCalledWith('page', '手机把相机页面关掉了', '');
  await act(async () => r.unmount());
});
