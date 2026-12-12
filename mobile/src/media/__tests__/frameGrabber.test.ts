// Verifies stageForGrabbing awaits async File.write() before resolving and frameGrabberHtml base64 matches decodeBase64 byte-for-byte.
import { decodeBase64, stageForGrabbing } from '../frameGrabber';
import { frameGrabberHtml } from '../frameGrabberHtml';

const mockState = {
  writeDeferred: null as { resolve: () => void } | null,
  writeResolved: false,
};

jest.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(base: string | Directory, ...parts: string[]) {
      const root = typeof base === 'string' ? base.replace(/\/+$/, '') : base.uri.replace(/\/+$/, '');
      this.uri = [root, ...parts].join('/');
    }
    create() {}
  }

  class File {
    uri: string;
    name: string;
    extension: string;
    constructor(base: string | Directory, name?: string) {
      if (name != null) {
        const root = typeof base === 'string' ? base.replace(/\/+$/, '') : base.uri.replace(/\/+$/, '');
        this.uri = `${root}/${name}`;
        this.name = name;
      } else {
        this.uri = String(base);
        this.name = this.uri.split('/').pop() ?? '';
      }
      const dot = this.name.lastIndexOf('.');
      this.extension = dot >= 0 ? this.name.slice(dot) : '';
    }
    async copy() {}
    write(_content: string) {
      mockState.writeResolved = false;
      return new Promise<void>((resolve) => {
        mockState.writeDeferred = {
          resolve: () => {
            mockState.writeResolved = true;
            resolve();
          },
        };
      });
    }
  }

  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
  };
});

beforeEach(() => {
  mockState.writeDeferred = null;
  mockState.writeResolved = false;
});

it('awaits File.write() before resolving stageForGrabbing', async () => {
  let settled = false;
  const p = stageForGrabbing('file:///picked/jump.mov', (name) => `<html>${name}</html>`).then((res) => {
    settled = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 0));
  expect(mockState.writeDeferred).not.toBeNull();
  expect(settled).toBe(false);

  mockState.writeDeferred!.resolve();
  const res = await p;
  expect(settled).toBe(true);
  expect(mockState.writeResolved).toBe(true);
  expect(res.page).toMatch(/^file:\/\/\/cache\/jump-detect\/\d+\/grab\.html$/);
});

/** Extracts the inline `base64` encoder from frameGrabberHtml so tests run the exact WebView script code. */
function extractGrabberBase64(): (bytes: Uint8Array) => string {
  const html = frameGrabberHtml({ video: 'clip.mov', bg: '#000', accent: '#fff' });
  const match = html.match(/function base64\(bytes\)\s*\{[\s\S]*?\n {2}\}/);
  if (!match) throw new Error('Could not locate base64(bytes) in frameGrabberHtml');
  return new Function(`${match[0]}; return base64;`)() as (bytes: Uint8Array) => string;
}

function legacyBase64(bytes: Uint8Array): string {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: string[] = [];
  let i = 0;
  const n = bytes.length;
  for (i = 0; i + 2 < n; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out.push(B64[v >> 18] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63]);
  }
  if (i < n) {
    const a = bytes[i];
    const b = i + 1 < n ? bytes[i + 1] : 0;
    const v2 = (a << 16) | (b << 8);
    out.push(B64[v2 >> 18] + B64[(v2 >> 12) & 63] + (i + 1 < n ? B64[(v2 >> 6) & 63] : '=') + '=');
  }
  return out.join('');
}

describe('frameGrabberHtml base64 encoder', () => {
  it('matches legacyBase64 and round-trips through decodeBase64 across chunked fallback', () => {
    const encode = extractGrabberBase64();
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([0, 255]),
      new Uint8Array([1, 2, 3]),
      new Uint8Array([255, 254, 253, 252]),
      Uint8Array.from({ length: 256 }, (_, i) => i),
      // Larger than 0x8000 (32768) to exercise multi-chunk String.fromCharCode fallback
      Uint8Array.from({ length: 70001 }, (_, i) => (i * 37 + 13) & 255),
    ];
    // Also test a subarray with a non-zero byteOffset
    const parent = Uint8Array.from({ length: 40000 }, (_, i) => (i * 19 + 7) & 255);
    cases.push(parent.subarray(123, 35000));

    for (const input of cases) {
      // Force the chunked String.fromCharCode + btoa fallback path even on runtimes with Uint8Array.prototype.toBase64
      Object.defineProperty(input, 'toBase64', { value: undefined, configurable: true });
      const encoded = encode(input);
      expect(encoded).toBe(legacyBase64(input));
      expect(decodeBase64(encoded)).toEqual(input);
    }
  });

  it('uses native Uint8Array.prototype.toBase64 when available', () => {
    const encode = extractGrabberBase64();
    const input = new Uint8Array([10, 20, 30, 40]);
    const expected = legacyBase64(input);
    const nativeSpy = jest.fn(() => expected);
    Object.defineProperty(input, 'toBase64', { value: nativeSpy, configurable: true });

    const encoded = encode(input);
    expect(nativeSpy).toHaveBeenCalledTimes(1);
    expect(encoded).toBe(expected);
    expect(decodeBase64(encoded)).toEqual(input);
  });
});
