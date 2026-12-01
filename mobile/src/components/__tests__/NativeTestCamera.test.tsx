import React, { createRef } from 'react';
import { View } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { NativeTestCamera } from '../NativeTestCamera';
import type { PoseCameraHandle } from '../PoseCamera';

const mockRecorder = {
  isRecording: false,
  recordedDuration: 4.2,
  recordedFileSize: 5_200_000,
  filePath: '/data/user/0/app/cache/vid-1.mp4',
  onFinished: null as ((filePath: string, reason: string) => void) | null,
  startRecording: jest.fn(async (onFinished: (p: string, r: string) => void) => {
    mockRecorder.isRecording = true;
    mockRecorder.onFinished = onFinished;
  }),
  stopRecording: jest.fn(async () => {
    mockRecorder.isRecording = false;
    mockRecorder.onFinished?.('/data/user/0/app/cache/vid-1.mp4', 'stopped');
  }),
  cancelRecording: jest.fn(async () => {
    mockRecorder.isRecording = false;
  }),
};

const mockVideoOutput = {
  createRecorder: jest.fn(async () => mockRecorder),
};

const mockDevice = {
  id: '0',
  localizedName: 'Back Wide',
  type: 'wide-angle',
  isVirtualDevice: false,
  supportedFPSRanges: [
    { min: 15, max: 30 },
    { min: 60, max: 60 },
    { min: 120, max: 120 },
  ],
  supportsFPS: (fps: number) => fps <= 120,
};

let lastCameraProps: Record<string, any> | null = null;
const mockPermission = { hasPermission: true, canRequestPermission: false, requestPermission: jest.fn(async () => true) };

const fakeVision = {
  Camera: (props: Record<string, any>) => {
    lastCameraProps = props;
    return <View testID="vision-camera" />;
  },
  useCameraDevice: jest.fn(() => mockDevice),
  useCameraPermission: jest.fn(() => mockPermission),
  useVideoOutput: jest.fn(() => mockVideoOutput),
};

beforeEach(() => {
  jest.clearAllMocks();
  lastCameraProps = null;
  mockPermission.hasPermission = true;
  mockPermission.canRequestPermission = false;
  mockRecorder.isRecording = false;
  mockRecorder.onFinished = null;
});

it('configures 60 fps on the physical wide-angle back camera and records to a file:// URI', async () => {
  const ref = createRef<PoseCameraHandle>();
  const onCamera = jest.fn();
  const onRecording = jest.fn();
  const onRecorded = jest.fn();
  const onError = jest.fn();

  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <NativeTestCamera
        ref={ref}
        vision={fakeVision as any}
        targetFps={60}
        maxSeconds={60}
        onCamera={onCamera}
        onRecording={onRecording}
        onRecorded={onRecorded}
        onError={onError}
      />,
    );
  });

  expect(fakeVision.useCameraDevice).toHaveBeenCalledWith('back', { physicalDevices: ['wide-angle'] });
  expect(lastCameraProps?.constraints).toEqual(expect.arrayContaining([{ fps: 60 }]));

  await act(async () => {
    lastCameraProps?.onSessionConfigSelected({ selectedFPS: 60 });
  });
  expect(onCamera).toHaveBeenCalledWith(expect.objectContaining({ fps: 60, maxFps: 120, physical: true }));

  await act(async () => {
    ref.current?.startRecording();
  });
  expect(mockVideoOutput.createRecorder).toHaveBeenCalledWith({ maxDuration: 60 });
  expect(onRecording).toHaveBeenCalled();

  await act(async () => {
    ref.current?.stopRecording();
  });
  expect(onRecorded).toHaveBeenCalledWith(expect.objectContaining({ uri: 'file:///data/user/0/app/cache/vid-1.mp4', mime: 'video/mp4' }));
  expect(onError).not.toHaveBeenCalled();

  await act(async () => r.unmount());
});

it('reports a camera permission error when camera access is denied', async () => {
  mockPermission.hasPermission = false;
  mockPermission.canRequestPermission = true;
  mockPermission.requestPermission.mockResolvedValueOnce(false);
  const onError = jest.fn();

  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <NativeTestCamera
        vision={fakeVision as any}
        targetFps={60}
        maxSeconds={30}
        onCamera={jest.fn()}
        onRecording={jest.fn()}
        onRecorded={jest.fn()}
        onError={onError}
      />,
    );
  });

  expect(onError).toHaveBeenCalledWith('camera', expect.any(String), 'NotAllowedError');
  await act(async () => r.unmount());
});
