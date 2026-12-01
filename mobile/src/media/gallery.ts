import { Asset, requestPermissionsAsync } from 'expo-media-library';
import { Platform } from 'react-native';

import { tr } from '@/i18n';

/**
 * Saves a local video file directly into the phone's system photo/video gallery using write-only permission.
 * Returns a human-readable problem instead of throwing silently when permission is denied or unavailable.
 */
export async function saveVideoToGallery(fileUri: string): Promise<{ ok: true } | { ok: false; problem: string }> {
  if (Platform.OS === 'web') {
    return { ok: false, problem: tr('网页版不能直接存入相册，请用分享/下载按钮保存。') };
  }
  try {
    const perm = await requestPermissionsAsync(true, ['video']);
    if (!perm.granted) {
      return { ok: false, problem: tr('没有相册写入权限，请在系统设置里允许本应用保存视频到相册。') };
    }
    await Asset.create(fileUri);
    return { ok: true };
  } catch (e) {
    console.error('saveVideoToGallery failed:', e);
    return { ok: false, problem: tr('存到相册失败：{p}', { p: e instanceof Error ? e.message : String(e) }) };
  }
}
