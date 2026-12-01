import Constants, { ExecutionEnvironment } from 'expo-constants';
import { Platform } from 'react-native';

export type VisionCameraModule = typeof import('react-native-vision-camera');

let cached: VisionCameraModule | null | undefined;

/**
 * Lazily loads `react-native-vision-camera` only in standalone / dev native builds.
 * Expo Go and Web do not include the native Nitro module, so they fall back to the WebView camera.
 */
export function loadVisionCamera(): VisionCameraModule | null {
  if (Platform.OS === 'web') return null;
  const env = Constants.executionEnvironment;
  if (env !== ExecutionEnvironment.Standalone && env !== ExecutionEnvironment.Bare) return null;
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-vision-camera') as VisionCameraModule;
    cached = mod && typeof mod.Camera !== 'undefined' && typeof mod.useCameraDevice === 'function' ? mod : null;
  } catch (e) {
    console.warn('Native VisionCamera unavailable, falling back to WebView camera:', e);
    cached = null;
  }
  return cached;
}
