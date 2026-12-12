/**
 * Pure-JS ISO BMFF / QuickTime (MP4 / MOV) container metadata parser.
 *
 * Walks top-level boxes without reading `mdat` payloads so even multi-hundred-MB clips resolve their exact
 * video-track frame rate and VFR status in a few milliseconds, with zero native dependencies (Expo Go safe).
 */

export type Mp4VideoMeta = {
  /** Precise video-track frame rate (frames per second) derived from `stts` + `mdhd`. */
  fps: number;
  /** True when `stts` contains non-trivial varying frame durations (variable frame rate). */
  vfr: boolean;
  /** Total video sample count from `stts`. */
  sampleCount: number;
  /** Video track timescale (ticks per second) from `mdhd`. */
  timescale: number;
  /** Video track duration in seconds. */
  durationS: number;
};

/** Random-access byte reader used to walk large MP4/MOV files without loading `mdat` into memory. */
export type ByteRangeReader = (offset: number, length: number) => Promise<Uint8Array>;

/** Cap `moov` reads so a corrupt/adversarial file cannot trigger an OOM allocation. */
const MAX_MOOV_BYTES = 16 * 1024 * 1024;
/** Guard against malformed cyclic/tiny box chains at the top level. */
const MAX_TOP_BOXES = 256;

function readU32(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function readU64(buf: Uint8Array, off: number): number {
  const hi = readU32(buf, off);
  const lo = readU32(buf, off + 4);
  return hi * 4294967296 + lo;
}

function readFourCC(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

type BoxSlice = {
  type: string;
  /** Byte offset of box payload inside `buf`. */
  bodyStart: number;
  /** Exclusive byte offset of box end inside `buf`. */
  end: number;
};

function* iterBoxes(buf: Uint8Array, start: number, end: number): Generator<BoxSlice> {
  let pos = start;
  const limit = Math.min(end, buf.length);
  while (pos + 8 <= limit) {
    const size32 = readU32(buf, pos);
    const type = readFourCC(buf, pos + 4);
    let boxSize = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (pos + 16 > limit) break;
      boxSize = readU64(buf, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = limit - pos;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) break;
    const boxEnd = Math.min(limit, pos + boxSize);
    if (boxEnd <= pos) break;
    yield { type, bodyStart: pos + headerSize, end: boxEnd };
    pos = boxEnd;
  }
}

type SttsSummary = {
  sampleCount: number;
  totalTicks: number;
  vfr: boolean;
};

function parseStts(buf: Uint8Array, start: number, end: number): SttsSummary | null {
  if (end - start < 8) return null;
  const entryCount = readU32(buf, start + 4);
  const maxEntries = Math.floor((end - start - 8) / 8);
  const count = Math.min(entryCount, maxEntries);
  if (count <= 0) return null;

  let sampleCount = 0;
  let totalTicks = 0;
  let nonTailMin = Infinity;
  let nonTailMax = 0;
  let nonTailEntries = 0;
  let allMin = Infinity;
  let allMax = 0;
  let validEntries = 0;

  for (let i = 0; i < count; i++) {
    const off = start + 8 + i * 8;
    const sc = readU32(buf, off);
    const sd = readU32(buf, off + 4);
    if (sc === 0 || sd === 0) continue;
    sampleCount += sc;
    totalTicks += sc * sd;
    validEntries++;
    if (sd < allMin) allMin = sd;
    if (sd > allMax) allMax = sd;
    // Many CFR encoders emit a 1-frame final entry with a slightly shorter/longer delta; ignore a single trailing frame.
    const isTrailingSingle = i === count - 1 && sc === 1 && count > 1;
    if (!isTrailingSingle) {
      nonTailEntries++;
      if (sd < nonTailMin) nonTailMin = sd;
      if (sd > nonTailMax) nonTailMax = sd;
    }
  }

  if (sampleCount <= 0 || totalTicks <= 0) return null;

  let vfr = false;
  if (nonTailEntries >= 2 && nonTailMax > nonTailMin) {
    const avgDelta = totalTicks / sampleCount;
    if ((nonTailMax - nonTailMin) / avgDelta > 0.05) vfr = true;
  } else if (nonTailEntries === 0 && validEntries >= 2 && allMax > allMin) {
    const avgDelta = totalTicks / sampleCount;
    if ((allMax - allMin) / avgDelta > 0.05) vfr = true;
  }

  return { sampleCount, totalTicks, vfr };
}

function parseMdhd(buf: Uint8Array, start: number, end: number): { timescale: number; duration: number } | null {
  if (end - start < 20) return null;
  const version = buf[start];
  if (version === 0) {
    if (end - start < 20) return null;
    const timescale = readU32(buf, start + 12);
    const duration = readU32(buf, start + 16);
    return timescale > 0 ? { timescale, duration } : null;
  }
  if (version === 1) {
    if (end - start < 32) return null;
    const timescale = readU32(buf, start + 20);
    const duration = readU64(buf, start + 24);
    return timescale > 0 ? { timescale, duration } : null;
  }
  return null;
}

function parseHdlr(buf: Uint8Array, start: number, end: number): string | null {
  if (end - start < 12) return null;
  return readFourCC(buf, start + 8);
}

function parseTrak(buf: Uint8Array, start: number, end: number): Mp4VideoMeta | null {
  for (const box of iterBoxes(buf, start, end)) {
    if (box.type !== 'mdia') continue;
    let handler: string | null = null;
    let mdhd: { timescale: number; duration: number } | null = null;
    let stts: SttsSummary | null = null;

    for (const mb of iterBoxes(buf, box.bodyStart, box.end)) {
      if (mb.type === 'hdlr') {
        handler = parseHdlr(buf, mb.bodyStart, mb.end);
      } else if (mb.type === 'mdhd') {
        mdhd = parseMdhd(buf, mb.bodyStart, mb.end);
      } else if (mb.type === 'minf') {
        for (const minfBox of iterBoxes(buf, mb.bodyStart, mb.end)) {
          if (minfBox.type !== 'stbl') continue;
          for (const stblBox of iterBoxes(buf, minfBox.bodyStart, minfBox.end)) {
            if (stblBox.type === 'stts') {
              stts = parseStts(buf, stblBox.bodyStart, stblBox.end);
              break;
            }
          }
        }
      }
    }

    if (handler !== 'vide' || !mdhd || !stts) return null;
    const durationS = stts.totalTicks > 0 ? stts.totalTicks / mdhd.timescale : mdhd.duration / mdhd.timescale;
    if (!(durationS > 0)) return null;
    const fps = stts.sampleCount / durationS;
    if (!Number.isFinite(fps) || fps <= 0 || fps > 1000) return null;
    return {
      fps,
      vfr: stts.vfr,
      sampleCount: stts.sampleCount,
      timescale: mdhd.timescale,
      durationS,
    };
  }
  return null;
}

/** Parses video track metadata from a `moov` box payload (bytes strictly inside `moov`). */
export function parseMoovBody(buf: Uint8Array, start = 0, end = buf.length): Mp4VideoMeta | null {
  let best: Mp4VideoMeta | null = null;
  for (const box of iterBoxes(buf, start, end)) {
    if (box.type !== 'trak') continue;
    const meta = parseTrak(buf, box.bodyStart, box.end);
    if (meta && (!best || meta.sampleCount > best.sampleCount)) {
      best = meta;
    }
  }
  return best;
}

/**
 * Parses video track metadata from an in-memory MP4/MOV byte buffer (or a standalone `moov` box).
 * Returns `null` when the buffer is not a valid MP4/MOV or has no video track with timing data.
 */
export function parseMp4VideoMeta(bytes: Uint8Array): Mp4VideoMeta | null {
  if (bytes.length < 8) return null;
  for (const box of iterBoxes(bytes, 0, bytes.length)) {
    if (box.type === 'moov') {
      return parseMoovBody(bytes, box.bodyStart, box.end);
    }
  }
  return null;
}

/**
 * Walks top-level MP4/MOV boxes via random-access reads, skipping `mdat` entirely and reading only
 * the `moov` box once located. Returns `null` on non-MP4, truncated, or unreadable files.
 */
export async function readMp4VideoMeta(fileSize: number, readAt: ByteRangeReader): Promise<Mp4VideoMeta | null> {
  if (!Number.isFinite(fileSize) || fileSize < 16) return null;
  let offset = 0;
  for (let i = 0; i < MAX_TOP_BOXES && offset + 8 <= fileSize; i++) {
    const hdrLen = Math.min(16, fileSize - offset);
    const hdr = await readAt(offset, hdrLen);
    if (hdr.length < 8) return null;
    const size32 = readU32(hdr, 0);
    const type = readFourCC(hdr, 4);
    let boxSize = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (hdr.length < 16) return null;
      boxSize = readU64(hdr, 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = fileSize - offset;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;
    const nextOffset = offset + boxSize;
    if (nextOffset <= offset || nextOffset > fileSize + 1) return null;

    if (type === 'moov') {
      const bodyLen = Math.min(boxSize - headerSize, fileSize - (offset + headerSize));
      if (bodyLen <= 0 || bodyLen > MAX_MOOV_BYTES) return null;
      const body = await readAt(offset + headerSize, bodyLen);
      if (body.length < 8) return null;
      return parseMoovBody(body, 0, body.length);
    }

    offset = nextOffset;
  }
  return null;
}
