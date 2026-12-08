/* Service worker for the web build on GitHub Pages.
 * 1. Adds the COOP/COEP headers GitHub Pages can't send, so the page is cross-origin isolated and
 *    expo-sqlite's WebAssembly worker gets SharedArrayBuffer (same idea as gzuidhof/coi-serviceworker).
 * 2. Cache-First for immutable hashed static assets; Network-First with a 3s timeout for navigation/dynamic
 *    requests so lie-fi never hangs the app; excludes Range/.mp4 requests and only caches HTTP 200. */
const CACHE = 'jump-attack-v1';
const FETCH_TIMEOUT_MS = 3000;

function isolate(response) {
  if (response.status === 0) return response; // opaque responses can't be rewrapped
  const headers = new Headers(response.headers);
  // require-corp, not credentialless: Safari doesn't support credentialless, and every file is same-origin anyway.
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function hasRangeHeader(request) {
  const h = request && request.headers;
  if (!h) return false;
  if (typeof h.has === 'function') return h.has('range');
  if (typeof h.get === 'function') return h.get('range') != null;
  return Boolean(h.range || h.Range);
}

function shouldHandle(request, origin) {
  if (!request || request.method !== 'GET') return false;
  const url = new URL(request.url);
  if (url.origin !== origin) return false;
  if (hasRangeHeader(request)) return false;
  if (/\.mp4$/i.test(url.pathname)) return false;
  return true;
}

function isImmutableAsset(url) {
  const pathname = url.pathname || '';
  return pathname.includes('/_expo/static/') || /\.(wasm|woff2|webp)$/i.test(pathname);
}

function safeCachePut(cache, request, response) {
  if (!response || response.status !== 200) return;
  try {
    const putPromise = cache.put(request, response.clone());
    if (putPromise && typeof putPromise.catch === 'function') {
      putPromise.catch((err) => {
        console.warn('Service worker cache.put failed:', err);
      });
    }
  } catch (err) {
    console.warn('Service worker cache.put threw:', err);
  }
}

async function fetchWithTimeout(request, timeoutMs = FETCH_TIMEOUT_MS) {
  if (typeof AbortController === 'undefined') return fetch(request);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function respond(request) {
  const cache = await caches.open(CACHE);
  const url = new URL(request.url);

  if (isImmutableAsset(url)) {
    const cached = await cache.match(request);
    if (cached) return isolate(cached);
    const response = await fetch(request);
    safeCachePut(cache, request, response);
    return isolate(response);
  }

  try {
    const response = await fetchWithTimeout(request, FETCH_TIMEOUT_MS);
    safeCachePut(cache, request, response);
    return isolate(response);
  } catch (error) {
    // Offline or timed-out lie-fi: the cached file, or the app shell for a page that was never opened.
    const cached =
      (await cache.match(request)) ||
      (request.mode === 'navigate' && self.registration ? await cache.match(self.registration.scope) : undefined);
    if (cached) return isolate(cached);
    throw error;
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function' && typeof module === 'undefined') {
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener('fetch', (event) => {
    if (shouldHandle(event.request, self.location.origin)) event.respondWith(respond(event.request));
  });
}

if (typeof module !== 'undefined') module.exports = { isolate, shouldHandle, isImmutableAsset, respond };
