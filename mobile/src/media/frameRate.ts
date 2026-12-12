import { File, FileMode } from 'expo-file-system';

import { readMp4VideoMeta, type Mp4VideoMeta } from './mp4Meta';

/**
 * Reads the MP4/MOV container header (`moov/trak/mdia/(mdhd,hdlr,minf/stbl/stts)`) directly via
 * random-access byte reads, skipping `mdat`. Resolves exact FPS and VFR status in <5 ms even on
 * Android where `expo-video` often reports `frameRate: null`.
 */
export async function probeVideoMeta(uri: string): Promise<Mp4VideoMeta | null> {
  if (!uri || /^https?:|^blob:/i.test(uri)) return null;
  let handle: ReturnType<File['open']> | null = null;
  try {
    const file = new File(uri);
    if (typeof file.open !== 'function') return null;
    handle = file.open(FileMode?.ReadOnly);
    const size = handle.size ?? file.size;
    if (!size || size < 16) return null;
    return await readMp4VideoMeta(size, async (offset, length) => {
      handle!.offset = offset;
      return handle!.readBytes(length);
    });
  } catch (e) {
    console.warn('probeVideoMeta failed:', e);
    return null;
  } finally {
    try {
      handle?.close();
    } catch (e) {
      console.warn('probeVideoMeta close failed:', e);
    }
  }
}

/**
 * Probes a local video's frame rate directly from its MP4/MOV container header in <5 ms.
 * Returns `null` when the container cannot be parsed (e.g. non-MP4 or unreadable URI).
 */
export async function probeFrameRate(uri: string): Promise<number | null> {
  const meta = await probeVideoMeta(uri);
  return meta && meta.fps > 0 ? meta.fps : null;
}
