import Constants, { ExecutionEnvironment } from 'expo-constants';

import pkg from '../../../../package.json';

import Capture from '@/app/measure/capture';
import VbtReplay from '@/app/vbt/replay';
import { loadVisionCamera } from '@/media/nativeCamera';

/**
 * Expo Go ships a fixed set of native modules; any third-party native library loaded at startup crashes it.
 * Expo SDK packages and Expo Go's bundled community packages are always safe; the optional native camera pair
 * (`react-native-vision-camera` + `react-native-nitro-modules`) is strictly lazy-loaded only in standalone/APK builds
 * via `media/nativeCamera.ts` so Expo Go continues to start and fall back to the WebView camera cleanly.
 */
const IN_EXPO_GO = new Set([
  'react',
  'react-native',
  '@react-native-community/slider',
  'react-native-safe-area-context',
  'react-native-screens',
  'react-native-svg',
  'react-native-webview',
  // JavaScript only: nothing native to load.
  'react-native-web', // the web version
  '@supabase/supabase-js', // cloud backup
]);

const LAZY_STANDALONE_ONLY = new Set(['react-native-vision-camera', 'react-native-nitro-modules']);

const allowed = (name: string) =>
  IN_EXPO_GO.has(name) || LAZY_STANDALONE_ONLY.has(name) || name === 'expo' || name.startsWith('expo-') || name.startsWith('@expo/') || name.startsWith('@expo-google-fonts/');

it('depends only on Expo Go libraries or guarded lazy native camera packages', () => {
  expect(Object.keys(pkg.dependencies).filter((d) => !allowed(d))).toEqual([]);
});

it('does not need a development build for anything', () => {
  // expo-dev-client only matters for custom dev clients; standalone APKs use EAS preview/production builds and Expo Go stays supported.
  expect(Object.keys(pkg.dependencies)).not.toContain('expo-dev-client');
});

it('never loads VisionCamera inside Expo Go', () => {
  const prev = Constants.executionEnvironment;
  Object.defineProperty(Constants, 'executionEnvironment', { value: ExecutionEnvironment.StoreClient, configurable: true });
  try {
    expect(loadVisionCamera()).toBeNull();
  } finally {
    Object.defineProperty(Constants, 'executionEnvironment', { value: prev, configurable: true });
  }
});

it('loads the capture screen', () => {
  expect(Capture).toBeInstanceOf(Function);
  expect(VbtReplay).toBeInstanceOf(Function);
});
