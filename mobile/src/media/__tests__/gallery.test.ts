import { Platform } from 'react-native';

describe('saveVideoToGallery without native MediaLibrary binary', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Platform.OS = originalOS;
    jest.resetModules();
  });

  it('imports VBT replay route and gallery helper without loading expo-media-library at startup', () => {
    Platform.OS = 'android';
    jest.doMock('expo-media-library', () => {
      throw new Error("Cannot find native module 'ExpoMediaLibraryNext'");
    });

    // Eagerly evaluated by expo-router at app startup on older APKs receiving OTA updates.
    expect(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('@/media/gallery');
    }).not.toThrow();
  });

  it('returns a readable problem instead of crashing when the native module is missing from the APK', async () => {
    Platform.OS = 'android';
    jest.doMock('expo-media-library', () => {
      throw new Error("Cannot find native module 'ExpoMediaLibraryNext'");
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { saveVideoToGallery } = require('@/media/gallery') as typeof import('@/media/gallery');
      const res = await saveVideoToGallery('file:///cache/vbt.mp4');
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.problem).toContain('当前版本不支持直接存入相册');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('requests video write permission and creates an asset when the native module is available', async () => {
    Platform.OS = 'android';
    const requestPermissionsAsync = jest.fn(async () => ({ granted: true }));
    const create = jest.fn(async () => ({ id: 'asset-1' }));
    jest.doMock('expo-media-library', () => ({
      requestPermissionsAsync,
      Asset: { create },
    }));

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { saveVideoToGallery } = require('@/media/gallery') as typeof import('@/media/gallery');
    await expect(saveVideoToGallery('file:///cache/vbt.mp4')).resolves.toEqual({ ok: true });
    expect(requestPermissionsAsync).toHaveBeenCalledWith(true, ['video']);
    expect(create).toHaveBeenCalledWith('file:///cache/vbt.mp4');
  });
});
