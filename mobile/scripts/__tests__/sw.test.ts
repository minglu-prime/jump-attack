// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('fs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require('path');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isolate, shouldHandle, isImmutableAsset, respond } = require('../../public/sw');

// GitHub Pages can't send COOP/COEP headers, but expo-sqlite's web worker needs SharedArrayBuffer,
// which browsers only allow on cross-origin-isolated pages. The service worker adds them.
it('adds the cross-origin isolation headers and keeps the response', async () => {
  const res = isolate(new Response('<html></html>', { status: 200, statusText: 'OK', headers: { 'Content-Type': 'text/html' } }));
  expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
  expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
  expect(res.headers.get('Content-Type')).toBe('text/html');
  expect(res.status).toBe(200);
  await expect(res.text()).resolves.toBe('<html></html>');
});

it('only handles same-origin GET requests', () => {
  const origin = 'https://sam18069272581.github.io';
  expect(shouldHandle({ method: 'GET', url: `${origin}/jump-attack/` }, origin)).toBe(true);
  expect(shouldHandle({ method: 'POST', url: `${origin}/jump-attack/` }, origin)).toBe(false);
  expect(shouldHandle({ method: 'GET', url: 'https://example.com/a.js' }, origin)).toBe(false);
});

it('excludes Range requests and .mp4 video URLs to prevent 206 cache errors and cache bloat', () => {
  const origin = 'https://sam18069272581.github.io';
  expect(shouldHandle({ method: 'GET', url: `${origin}/jump-attack/intro/assets/promo-zh.mp4` }, origin)).toBe(false);
  expect(shouldHandle({ method: 'GET', url: `${origin}/jump-attack/video.MP4` }, origin)).toBe(false);
  expect(
    shouldHandle({ method: 'GET', url: `${origin}/jump-attack/asset.bin`, headers: new Headers({ Range: 'bytes=0-1023' }) }, origin),
  ).toBe(false);
  expect(shouldHandle({ method: 'GET', url: `${origin}/jump-attack/_expo/static/js/app.js`, headers: new Headers() }, origin)).toBe(true);
});

it('identifies immutable static assets for Cache-First handling', () => {
  expect(isImmutableAsset(new URL('https://example.com/jump-attack/_expo/static/js/web/entry-abc123.js'))).toBe(true);
  expect(isImmutableAsset(new URL('https://example.com/jump-attack/wa-sqlite.wasm'))).toBe(true);
  expect(isImmutableAsset(new URL('https://example.com/jump-attack/fonts/bold.woff2'))).toBe(true);
  expect(isImmutableAsset(new URL('https://example.com/jump-attack/poster.webp'))).toBe(true);
  expect(isImmutableAsset(new URL('https://example.com/jump-attack/index.html'))).toBe(false);
  expect(isImmutableAsset(new URL('https://example.com/jump-attack/'))).toBe(false);
});

describe('respond caching and timeout behaviour', () => {
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;
  const origSelf = (globalThis as Record<string, unknown>).self;

  afterEach(() => {
    (globalThis as Record<string, unknown>).caches = origCaches;
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>).self = origSelf;
    jest.useRealTimers();
  });

  function setupSwEnv(store: Map<string, Response>, fetchImpl: jest.Mock) {
    const put = jest.fn(async (req: { url: string }, res: Response) => {
      store.set(req.url, res);
    });
    const match = jest.fn(async (req: string | { url: string }) => {
      const key = typeof req === 'string' ? req : req.url;
      return store.get(key);
    });
    (globalThis as Record<string, unknown>).caches = { open: jest.fn(async () => ({ match, put })) };
    globalThis.fetch = fetchImpl;
    (globalThis as Record<string, unknown>).self = { registration: { scope: 'https://example.com/jump-attack/' } };
    return { put, match };
  }

  it('uses Cache-First for immutable assets without hitting the network on cache hit', async () => {
    const url = 'https://example.com/jump-attack/_expo/static/js/entry-123.js';
    const store = new Map([[url, new Response('cached-js', { status: 200 })]]);
    const fetchMock = jest.fn();
    setupSwEnv(store, fetchMock);

    const res = await respond({ method: 'GET', url, mode: 'cors' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    await expect(res.text()).resolves.toBe('cached-js');
  });

  it('only caches status 200 responses and ignores 206 partial responses without unhandled rejection', async () => {
    const url = 'https://example.com/jump-attack/data.json';
    const store = new Map<string, Response>();
    const fetchMock = jest.fn(async () => new Response('partial', { status: 206 }));
    const { put } = setupSwEnv(store, fetchMock);

    const res = await respond({ method: 'GET', url, mode: 'cors' });
    expect(res.status).toBe(206);
    expect(put).not.toHaveBeenCalled();
  });

  it('catches cache.put rejections cleanly without breaking the response', async () => {
    const url = 'https://example.com/jump-attack/index.html';
    const store = new Map<string, Response>();
    const fetchMock = jest.fn(async () => new Response('<html>ok</html>', { status: 200 }));
    const { put } = setupSwEnv(store, fetchMock);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    put.mockRejectedValueOnce(new Error('QuotaExceededError'));

    const res = await respond({ method: 'GET', url, mode: 'navigate' });
    await new Promise((r) => setTimeout(r, 0));
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('<html>ok</html>');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('aborts hung navigation fetches after 3 seconds and falls back to cache', async () => {
    jest.useFakeTimers();
    const url = 'https://example.com/jump-attack/';
    const store = new Map([[url, new Response('<html>offline-shell</html>', { status: 200 })]]);
    const fetchMock = jest.fn((_req: unknown, init?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('AbortError')));
      });
    });
    setupSwEnv(store, fetchMock);

    const pending = respond({ method: 'GET', url, mode: 'navigate' });
    await jest.advanceTimersByTimeAsync(3100);
    const res = await pending;
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('<html>offline-shell</html>');
  });
});

it('uses the light paper theme colour #F1ECE2 in manifest.json', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/manifest.json'), 'utf8'));
  expect(manifest.background_color).toBe('#F1ECE2');
  expect(manifest.theme_color).toBe('#F1ECE2');
});
