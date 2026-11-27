import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { copySite, finishHtml, normalizeBase } = require('../webBuild');

it('normalizes the GitHub Pages sub-path', () => {
  expect(normalizeBase(undefined)).toBe('');
  expect(normalizeBase('')).toBe('');
  expect(normalizeBase('/')).toBe('');
  expect(normalizeBase('jump-attack')).toBe('/jump-attack');
  expect(normalizeBase('/jump-attack/')).toBe('/jump-attack');
});

it('points the manifest, icon and service worker at the sub-path', () => {
  const html = '<link rel="manifest" href="%BASE_URL%manifest.json"><script>register("%BASE_URL%sw.js")</script>';
  expect(finishHtml(html, '/jump-attack')).toBe('<link rel="manifest" href="/jump-attack/manifest.json"><script>register("/jump-attack/sw.js")</script>');
  expect(finishHtml(html, '')).toBe('<link rel="manifest" href="/manifest.json"><script>register("/sw.js")</script>');
});

it('copies the product page into dist/intro/', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
  const site = path.join(tmp, 'site');
  fs.mkdirSync(path.join(site, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(site, 'index.html'), '<h1>Jump Attack</h1>');
  fs.writeFileSync(path.join(site, 'assets', 'home.webp'), 'img');
  const dist = path.join(tmp, 'dist');
  fs.mkdirSync(dist);

  copySite(site, dist);

  expect(fs.readFileSync(path.join(dist, 'intro', 'index.html'), 'utf8')).toBe('<h1>Jump Attack</h1>');
  expect(fs.readFileSync(path.join(dist, 'intro', 'assets', 'home.webp'), 'utf8')).toBe('img');
});

it('registers /sw.js in expo start --web when not cross-origin isolated, and uses BASE_URL in built HTML', () => {
  const indexHtml = fs.readFileSync(path.resolve(__dirname, '../../public/index.html'), 'utf8');

  function runInlineScript(html: string, crossOriginIsolated: boolean) {
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    if (!match) throw new Error('missing inline script in public/index.html');
    const register = jest.fn(() => Promise.resolve());
    const navigatorMock = {
      storage: { persist: jest.fn() },
      serviceWorker: { register, controller: {}, addEventListener: jest.fn() },
    };
    const sessionStorageMock = { getItem: jest.fn(() => '1'), setItem: jest.fn(), removeItem: jest.fn() };
    const locationMock = { reload: jest.fn() };
    const fn = new Function('navigator', 'self', 'sessionStorage', 'location', 'console', match[1]);
    fn(navigatorMock, { crossOriginIsolated }, sessionStorageMock, locationMock, console);
    return register;
  }

  // Dev server (`expo start --web`, unreplaced %BASE_URL%) missing COOP/COEP headers: must register /sw.js.
  const devNoHeaders = runInlineScript(indexHtml, false);
  expect(devNoHeaders).toHaveBeenCalledWith('/sw.js', { scope: '/' });

  // Dev server already sending COOP/COEP headers: no need to register the service worker.
  const devIsolated = runInlineScript(indexHtml, true);
  expect(devIsolated).not.toHaveBeenCalled();

  // Production build with sub-path: registers under the sub-path scope.
  const prodSubpath = runInlineScript(finishHtml(indexHtml, '/jump-attack'), false);
  expect(prodSubpath).toHaveBeenCalledWith('/jump-attack/sw.js', { scope: '/jump-attack/' });
});
