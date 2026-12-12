import { fileFpsFromFrameTimes } from '@/domain/jump';

import { readMp4VideoMeta, type Mp4VideoMeta } from './mp4Meta';

type FrameCallback = (now: number, metadata: { mediaTime: number }) => void;
type FrameVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: FrameCallback) => number };

/**
 * Reads MP4/MOV container metadata on web without decoding frames:
 * - For `blob:` / `data:` URLs, slices the Blob directly in <5 ms without reading `mdat`.
 * - For `http(s):` URLs, uses HTTP Range requests when the server advertises byte ranges.
 */
export async function probeVideoMeta(uri: string): Promise<Mp4VideoMeta | null> {
  if (!uri || typeof fetch !== 'function') return null;
  try {
    if (/^(blob|data):/i.test(uri)) {
      const res = await fetch(uri);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await readMp4VideoMeta(blob.size, async (offset, length) => {
        const ab = await blob.slice(offset, offset + length).arrayBuffer();
        return new Uint8Array(ab);
      });
    }
    const head = await fetch(uri, { method: 'HEAD' });
    if (!head.ok) return null;
    const len = Number(head.headers.get('content-length'));
    const acceptRanges = head.headers.get('accept-ranges') ?? '';
    if (!Number.isFinite(len) || len < 16 || acceptRanges.toLowerCase() === 'none') return null;
    return await readMp4VideoMeta(len, async (offset, length) => {
      const end = Math.min(len - 1, offset + length - 1);
      const res = await fetch(uri, { headers: { Range: `bytes=${offset}-${end}` } });
      if (res.status !== 206 && res.status !== 200) return new Uint8Array(0);
      const buf = new Uint8Array(await res.arrayBuffer());
      return res.status === 200 ? buf.subarray(offset, offset + length) : buf;
    });
  } catch (e) {
    console.warn('probeVideoMeta(web) failed:', e);
    return null;
  }
}

/**
 * Reads a clip's frame rate on web: first tries the <5 ms MP4/MOV container header parser, then falls back
 * to playing the clip muted and off screen at 0.2× with `requestVideoFrameCallback` for non-MP4 formats.
 */
export async function probeFrameRate(uri: string, frames = 14, timeoutMs = 5000): Promise<number | null> {
  const meta = await probeVideoMeta(uri);
  if (meta && meta.fps > 0) return meta.fps;

  const video = document.createElement('video') as FrameVideo;
  if (!video.requestVideoFrameCallback) return null;
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = uri;

  return new Promise((resolve) => {
    const times: number[] = [];
    const finish = () => {
      clearTimeout(timer);
      video.pause();
      video.removeAttribute('src');
      video.load();
      resolve(fileFpsFromFrameTimes(times));
    };
    const timer = setTimeout(finish, timeoutMs);
    const onFrame: FrameCallback = (_now, { mediaTime }) => {
      times.push(mediaTime);
      if (times.length >= frames) finish();
      else video.requestVideoFrameCallback!(onFrame);
    };
    video.requestVideoFrameCallback!(onFrame);
    video.playbackRate = 0.2;
    video.play().catch(finish);
  });
}
