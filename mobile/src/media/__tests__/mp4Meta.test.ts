import { parseMp4VideoMeta, readMp4VideoMeta } from '../mp4Meta';

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = (v >>> 24) & 0xff;
  b[1] = (v >>> 16) & 0xff;
  b[2] = (v >>> 8) & 0xff;
  b[3] = v & 0xff;
  return b;
}

function u64(v: number): Uint8Array {
  const hi = Math.floor(v / 4294967296);
  const lo = v >>> 0;
  return concat(u32(hi), u32(lo));
}

function fourcc(s: string): Uint8Array {
  return new Uint8Array([s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)]);
}

function box(type: string, ...children: Uint8Array[]): Uint8Array {
  const body = concat(...children);
  return concat(u32(8 + body.length), fourcc(type), body);
}

function makeMdhd(timescale: number, duration: number, version: 0 | 1 = 0): Uint8Array {
  if (version === 0) {
    return box('mdhd', new Uint8Array([0, 0, 0, 0]), u32(0), u32(0), u32(timescale), u32(duration), new Uint8Array(4));
  }
  return box('mdhd', new Uint8Array([1, 0, 0, 0]), u64(0), u64(0), u32(timescale), u64(duration), new Uint8Array(4));
}

function makeHdlr(handler: string): Uint8Array {
  return box('hdlr', new Uint8Array([0, 0, 0, 0]), u32(0), fourcc(handler), new Uint8Array(12));
}

function makeStts(entries: [count: number, delta: number][]): Uint8Array {
  const rows = entries.flatMap(([c, d]) => [u32(c), u32(d)]);
  return box('stts', new Uint8Array([0, 0, 0, 0]), u32(entries.length), ...rows);
}

function makeTrak(opts: { handler: string; timescale: number; duration: number; stts: [number, number][]; mdhdVersion?: 0 | 1 }): Uint8Array {
  const stbl = box('stbl', makeStts(opts.stts));
  const minf = box('minf', stbl);
  const mdia = box('mdia', makeMdhd(opts.timescale, opts.duration, opts.mdhdVersion ?? 0), makeHdlr(opts.handler), minf);
  return box('trak', mdia);
}

describe('mp4Meta', () => {
  it('parses a standard CFR 60 fps MP4 container', () => {
    const ftyp = box('ftyp', fourcc('isom'), u32(512));
    const mdat = box('mdat', new Uint8Array(64));
    const moov = box(
      'moov',
      makeTrak({ handler: 'vide', timescale: 60000, duration: 300000, stts: [[300, 1000]] }),
    );
    const file = concat(ftyp, mdat, moov);

    const meta = parseMp4VideoMeta(file);
    expect(meta).not.toBeNull();
    expect(meta!.fps).toBeCloseTo(60, 5);
    expect(meta!.vfr).toBe(false);
    expect(meta!.sampleCount).toBe(300);
    expect(meta!.timescale).toBe(60000);
    expect(meta!.durationS).toBeCloseTo(5, 5);
  });

  it('parses a 240 fps slow-motion MOV with 64-bit mdhd version 1', () => {
    const ftyp = box('ftyp', fourcc('qt  '), u32(0));
    const moov = box(
      'moov',
      makeTrak({ handler: 'vide', timescale: 24000, duration: 120000, stts: [[1200, 100]], mdhdVersion: 1 }),
    );
    const file = concat(ftyp, moov);

    const meta = parseMp4VideoMeta(file);
    expect(meta).not.toBeNull();
    expect(meta!.fps).toBeCloseTo(240, 5);
    expect(meta!.vfr).toBe(false);
    expect(meta!.sampleCount).toBe(1200);
  });

  it('treats a CFR clip with a single trailing shorter/longer frame as CFR, not VFR', () => {
    const moov = box(
      'moov',
      makeTrak({
        handler: 'vide',
        timescale: 60000,
        duration: 300200,
        stts: [
          [299, 1000],
          [1, 1200],
        ],
      }),
    );
    const meta = parseMp4VideoMeta(moov);
    expect(meta).not.toBeNull();
    expect(meta!.vfr).toBe(false);
    expect(meta!.fps).toBeCloseTo((300 * 60000) / 300200, 3);
  });

  it('detects variable frame rate (VFR) when stts has multiple distinct frame deltas', () => {
    // 120 frames at 60 fps (delta 1000) + 60 frames at 30 fps (delta 2000) + 120 frames at 60 fps (delta 1000)
    // Total: 300 frames over 360000 / 60000 = 6.0 s -> 50 fps average, VFR = true
    const moov = box(
      'moov',
      makeTrak({
        handler: 'vide',
        timescale: 60000,
        duration: 360000,
        stts: [
          [120, 1000],
          [60, 2000],
          [120, 1000],
        ],
      }),
    );
    const meta = parseMp4VideoMeta(moov);
    expect(meta).not.toBeNull();
    expect(meta!.vfr).toBe(true);
    expect(meta!.fps).toBeCloseTo(50, 5);
    expect(meta!.sampleCount).toBe(300);
  });

  it('skips audio tracks and 1-frame cover-art tracks to pick the main video track', () => {
    const moov = box(
      'moov',
      makeTrak({ handler: 'soun', timescale: 48000, duration: 240000, stts: [[234, 1024]] }),
      makeTrak({ handler: 'vide', timescale: 600, duration: 600, stts: [[1, 600]] }),
      makeTrak({ handler: 'vide', timescale: 90000, duration: 450000, stts: [[300, 1500]] }),
    );
    const meta = parseMp4VideoMeta(moov);
    expect(meta).not.toBeNull();
    expect(meta!.fps).toBeCloseTo(60, 5);
    expect(meta!.sampleCount).toBe(300);
  });

  it('walks past a multi-hundred-MB 64-bit mdat via random-access reader without reading mdat bytes', async () => {
    const ftyp = box('ftyp', fourcc('mp42'), u32(0));
    const hugeMdatSize = 250 * 1024 * 1024; // 250 MB virtual mdat
    const mdatHeader = concat(u32(1), fourcc('mdat'), u64(hugeMdatSize));
    const moov = box(
      'moov',
      makeTrak({ handler: 'vide', timescale: 60000, duration: 600000, stts: [[600, 1000]] }),
    );
    const moovOffset = ftyp.length + hugeMdatSize;
    const totalSize = moovOffset + moov.length;

    let readCalls = 0;
    let totalBytesRead = 0;
    const t0 = Date.now();
    const meta = await readMp4VideoMeta(totalSize, async (offset, length) => {
      readCalls++;
      totalBytesRead += length;
      const out = new Uint8Array(length);
      if (offset < ftyp.length) {
        out.set(ftyp.subarray(offset, Math.min(ftyp.length, offset + length)), 0);
      } else if (offset >= ftyp.length && offset < ftyp.length + mdatHeader.length) {
        const rel = offset - ftyp.length;
        out.set(mdatHeader.subarray(rel, Math.min(mdatHeader.length, rel + length)), 0);
      } else if (offset >= moovOffset) {
        const rel = offset - moovOffset;
        out.set(moov.subarray(rel, Math.min(moov.length, rel + length)), 0);
      }
      return out;
    });
    const elapsedMs = Date.now() - t0;

    expect(meta).not.toBeNull();
    expect(meta!.fps).toBeCloseTo(60, 5);
    expect(meta!.vfr).toBe(false);
    // Only 3 box headers + 1 moov body read, never touching the 250 MB mdat!
    expect(readCalls).toBeLessThanOrEqual(4);
    expect(totalBytesRead).toBeLessThan(1024);
    expect(elapsedMs).toBeLessThan(50);
  });

  it('returns null cleanly on corrupt, truncated, or non-MP4 buffers', async () => {
    expect(parseMp4VideoMeta(new Uint8Array(0))).toBeNull();
    expect(parseMp4VideoMeta(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(parseMp4VideoMeta(new TextEncoder().encode('not an mp4 file at all!!'))).toBeNull();
    // Box claiming size < 8 (would infinite-loop if unguarded)
    const badSize = concat(u32(4), fourcc('moov'), new Uint8Array(32));
    expect(parseMp4VideoMeta(badSize)).toBeNull();
    // Truncated stts claiming 1_000_000 entries
    const hugeCount = box('moov', box('trak', box('mdia', makeMdhd(60000, 60000), makeHdlr('vide'), box('minf', box('stbl', box('stts', new Uint8Array(4), u32(1_000_000)))))));
    expect(parseMp4VideoMeta(hugeCount)).toBeNull();

    expect(await readMp4VideoMeta(0, async () => new Uint8Array(0))).toBeNull();
    expect(await readMp4VideoMeta(100, async () => new Uint8Array(2))).toBeNull();
  });
});
