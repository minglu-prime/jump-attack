import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { COOP_COEP_HEADERS, createServer, parsePort, resolveFile } = require('../webPreview');

function rawRequest(port: number, reqPath: string, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('parsePort', () => {
  it('defaults to 8765 and parses --port flags', () => {
    expect(parsePort([])).toBe(8765);
    expect(parsePort(['--port', '9000'])).toBe(9000);
    expect(parsePort(['--port=9001'])).toBe(9001);
    expect(() => parsePort(['--port', 'abc'])).toThrow();
    expect(() => parsePort(['--port', '70000'])).toThrow();
  });
});

describe('resolveFile', () => {
  it('keeps paths inside distDir and rejects traversal attempts', () => {
    const dist = path.resolve(os.tmpdir(), 'jump-attack-dist-test');
    expect(resolveFile(dist, '/')).toBe(dist);
    expect(resolveFile(dist, '/assets/app.js?v=1')).toBe(path.join(dist, 'assets', 'app.js'));
    expect(resolveFile(dist, '/../package.json')).toBeNull();
    expect(resolveFile(dist, '/%2e%2e/package.json')).toBeNull();
    expect(resolveFile(dist, '/a/../../package.json')).toBeNull();
    expect(resolveFile(dist, '/..\\package.json')).toBeNull();
    expect(resolveFile(dist, '/index%00.html')).toBeNull();
    expect(resolveFile(dist, '/%E0%A4%A')).toBeNull();
  });
});

describe('createServer', () => {
  let tmp: string;
  let dist: string;
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'web-preview-'));
    dist = path.join(tmp, 'dist');
    fs.mkdirSync(path.join(dist, 'intro'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP-SECRET');
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><html><body>APP</body></html>');
    fs.writeFileSync(path.join(dist, 'app.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    fs.writeFileSync(path.join(dist, 'intro', 'index.html'), '<h1>INTRO</h1>');

    server = createServer(dist);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function expectIsolated(headers: http.IncomingHttpHeaders) {
    expect(headers['cross-origin-opener-policy']).toBe(COOP_COEP_HEADERS['Cross-Origin-Opener-Policy']);
    expect(headers['cross-origin-embedder-policy']).toBe(COOP_COEP_HEADERS['Cross-Origin-Embedder-Policy']);
  }

  it('serves static files and wasm with COOP/COEP headers', async () => {
    const home = await rawRequest(port, '/');
    expect(home.status).toBe(200);
    expect(home.headers['content-type']).toContain('text/html');
    expect(home.body.toString('utf8')).toContain('APP');
    expectIsolated(home.headers);

    const wasm = await rawRequest(port, '/app.wasm');
    expect(wasm.status).toBe(200);
    expect(wasm.headers['content-type']).toBe('application/wasm');
    expect(wasm.body).toEqual(Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    expectIsolated(wasm.headers);

    const intro = await rawRequest(port, '/intro/');
    expect(intro.status).toBe(200);
    expect(intro.body.toString('utf8')).toContain('INTRO');
    expectIsolated(intro.headers);

    const introNoSlash = await rawRequest(port, '/intro');
    expect(introNoSlash.status).toBe(302);
    expect(introNoSlash.headers.location).toBe('/intro/');
    expectIsolated(introNoSlash.headers);
  });

  it('falls back to index.html for SPA routes with COOP/COEP headers', async () => {
    const res = await rawRequest(port, '/workout/2026-11-27');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body.toString('utf8')).toContain('APP');
    expectIsolated(res.headers);
  });

  it('blocks path traversal outside dist/ with 403 and COOP/COEP headers', async () => {
    for (const bad of ['/../secret.txt', '/%2e%2e/secret.txt', '/intro/../../secret.txt']) {
      const res = await rawRequest(port, bad);
      expect(res.status).toBe(403);
      expect(res.body.toString('utf8')).not.toContain('TOP-SECRET');
      expect(res.body.toString('utf8')).not.toContain('APP');
      expectIsolated(res.headers);
    }
  });

  it('rejects non-GET/HEAD methods with 405 and COOP/COEP headers', async () => {
    const res = await rawRequest(port, '/', 'POST');
    expect(res.status).toBe(405);
    expectIsolated(res.headers);
  });
});
