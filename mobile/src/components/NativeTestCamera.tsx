import { Paths } from 'expo-file-system';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { AppState, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { tr } from '@/i18n';
import type { VisionCameraModule } from '@/media/nativeCamera';
import { CAMERA_BITRATE } from '@/media/poseCameraHtml';
import { colors } from '@/theme';

import type { CameraErrorStage, CameraInfo, PoseCameraHandle, Recorded } from './PoseCamera';

/** Room kept free on disk before starting a native recording so the phone never fills to the brim. */
const RESERVE_BYTES = 50e6;

type Props = {
  vision: VisionCameraModule;
  targetFps?: number;
  maxSeconds: number;
  onCamera: (info: CameraInfo) => void;
  onRecording: () => void;
  onRecorded: (r: Recorded) => void;
  onError: (stage: CameraErrorStage, message: string, name: string) => void;
  style?: StyleProp<ViewStyle>;
};

const TARGET_RES = { width: 1920, height: 1080 };

function toFileUri(path: string): string {
  return path.startsWith('file://') ? path : `file://${path}`;
}

/**
 * Native Camera2/AVFoundation camera built on react-native-vision-camera (v5) for standalone/APK builds.
 * Targets the physical wide-angle back lens at 1080p and 60 fps (or 120 fps where exposed) so Android devices
 * like Samsung Galaxy Z Flip 5 are not capped to the Chromium WebView 30 fps stream.
 */
export const NativeTestCamera = forwardRef<PoseCameraHandle, Props>(function NativeTestCamera(
  { vision, targetFps = 60, maxSeconds, style, ...props },
  ref,
) {
  const { Camera, useCameraDevice, useCameraPermission, useVideoOutput } = vision;
  const { hasPermission, canRequestPermission, requestPermission } = useCameraPermission();
  const wide = useCameraDevice('back', { physicalDevices: ['wide-angle'] });
  const anyBack = useCameraDevice('back');
  const device = wide ?? anyBack;
  const [active, setActive] = useState(true);
  const [appActive, setAppActive] = useState(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const recorderRef = useRef<Awaited<ReturnType<ReturnType<typeof useVideoOutput>['createRecorder']>> | null>(null);
  const startingRef = useRef(false);
  const startedAt = useRef(0);
  const handlers = useRef(props);
  useEffect(() => {
    handlers.current = props;
  });

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      setAppActive(nextState === 'active');
    });
    return () => sub?.remove?.();
  }, []);

  const maxFps = useMemo(() => {
    const ranges = device?.supportedFPSRanges ?? [];
    return ranges.reduce((m, r) => Math.max(m, r.max), 30);
  }, [device]);

  const videoOutput = useVideoOutput({
    targetResolution: TARGET_RES,
    targetBitRate: CAMERA_BITRATE,
    enableAudio: false,
    fileType: 'mp4',
  });

  const desiredFps = Math.min(targetFps, Math.max(30, maxFps));
  const constraints = useMemo(
    () => [{ fps: desiredFps }, { resolutionBias: videoOutput }, { videoStabilizationMode: 'off' as const }],
    [desiredFps, videoOutput],
  );
  const outputs = useMemo(() => [videoOutput], [videoOutput]);

  useEffect(() => {
    if (hasPermission) return;
    let alive = true;
    if (canRequestPermission) {
      requestPermission().then(
        (granted) => {
          if (alive && !granted) handlers.current.onError('camera', tr('没有相机权限，请在系统设置里允许本应用使用相机。'), 'NotAllowedError');
        },
        (e) => {
          if (alive) handlers.current.onError('camera', String(e), 'NotAllowedError');
        },
      );
    } else {
      handlers.current.onError('camera', tr('没有相机权限，请在系统设置里允许本应用使用相机。'), 'NotAllowedError');
    }
    return () => {
      alive = false;
    };
  }, [hasPermission, canRequestPermission, requestPermission]);

  useEffect(() => {
    if (hasPermission && !device) {
      handlers.current.onError('camera', tr('找不到能用的后置相机。'), 'NotFoundError');
    }
  }, [hasPermission, device]);

  useEffect(
    () => () => {
      startingRef.current = false;
      const rec = recorderRef.current;
      recorderRef.current = null;
      if (rec?.isRecording) rec.cancelRecording().catch((e) => console.warn('cancelRecording failed:', e));
    },
    [],
  );

  useImperativeHandle(ref, () => ({
    startRecording: () => {
      if (!device || startingRef.current || recorderRef.current?.isRecording) return;
      const free = Paths.availableDiskSpace;
      if (free != null && free < RESERVE_BYTES) {
        handlers.current.onError('record', tr('手机存储空间不够了'), 'DiskFullError');
        return;
      }
      startingRef.current = true;
      videoOutput
        .createRecorder({ maxDuration: maxSeconds })
        .then(async (rec) => {
          recorderRef.current = rec;
          startedAt.current = Date.now();
          await rec.startRecording(
            (filePath) => {
              const seconds = rec.recordedDuration > 0 ? rec.recordedDuration : Math.max(0.1, (Date.now() - startedAt.current) / 1000);
              const size = rec.recordedFileSize;
              recorderRef.current = null;
              handlers.current.onRecorded({ uri: toFileUri(filePath), size, seconds, mime: 'video/mp4' });
            },
            (err) => {
              recorderRef.current = null;
              handlers.current.onError('record', tr('录像出错：{message}', { message: err.message || String(err) }), err.name || 'RecordError');
            },
          );
          startingRef.current = false;
          handlers.current.onRecording();
        })
        .catch((e) => {
          startingRef.current = false;
          recorderRef.current = null;
          handlers.current.onError('record', tr('录像出错：{message}', { message: e instanceof Error ? e.message : String(e) }), 'RecordError');
        });
    },
    stopRecording: () => {
      const rec = recorderRef.current;
      if (!rec || !rec.isRecording) return;
      rec.stopRecording().catch((e) => {
        recorderRef.current = null;
        handlers.current.onError('record', tr('录像出错：{message}', { message: e instanceof Error ? e.message : String(e) }), 'RecordError');
      });
    },
    stopCamera: () => setActive(false),
  }));

  if (!hasPermission || !device) return <View style={[{ backgroundColor: colors.text }, style]} />;

  return (
    <Camera
      style={[StyleSheet.absoluteFill, style]}
      device={device}
      isActive={active && appActive}
      outputs={outputs}
      constraints={constraints}
      resizeMode="contain"
      onSessionConfigSelected={(cfg) => {
        const fps = cfg.selectedFPS ?? desiredFps;
        handlers.current.onCamera({
          label: device.localizedName || device.id,
          physical: !device.isVirtualDevice,
          fps,
          maxFps,
          width: TARGET_RES.width,
          height: TARGET_RES.height,
        });
      }}
      onError={(err) => handlers.current.onError('camera', err.message || String(err), err.name || 'CameraError')}
    />
  );
});
