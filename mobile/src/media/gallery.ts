import { Platform } from 'react-native';

import { tr } from '@/i18n';

type MediaLibraryModule = typeof import('expo-media-library');

function loadMediaLibrary(): MediaLibraryModule | null {
  try {
    // Lazily required so older APKs receiving OTA updates do not crash at startup if ExpoMediaLibraryNext is absent.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-media-library') as MediaLibraryModule;
    return mod && typeof mod.requestPermissionsAsync === 'function' && mod.Asset ? mod : null;
  } catch (e) {
    console.warn('expo-media-library unavailable:', e);
    return null;
  }
}

/**
 * Saves a local video file directly into the phone's system photo/video gallery using write-only permission.
 * Returns a human-readable problem instead of throwing silently when permission or native support is unavailable.
 */
export async function saveVideoToGallery(fileUri: string): Promise<{ ok: true } | { ok: false; problem: string }> {
  if (Platform.OS === 'web') {
    return { ok: false, problem: tr('网页版不能直接存入相册，请用分享/下载按钮保存。') };
  }
  const mediaLibrary = loadMediaLibrary();
  if (!mediaLibrary) {
    return { ok: false, problem: tr('当前版本不支持直接存入相册，请用分享/下载按钮保存，或更新安装包。') };
  }
  try {
    const perm = await mediaLibrary.requestPermissionsAsync(true, ['video']);
    if (!perm.granted) {
      return { ok: false, problem: tr('没有相册写入权限，请在系统设置里允许本应用保存视频到相册。') };
    }
    await mediaLibrary.Asset.create(fileUri);
    return { ok: true };
  } catch (e) {
    console.error('saveVideoToGallery failed:', e);
    return { ok: false, problem: tr('存到相册失败：{p}', { p: e instanceof Error ? e.message : String(e) }) };
  }
}
