/* Local static preview server for mobile/dist with COOP/COEP headers so expo-sqlite's
 * WebAssembly worker gets SharedArrayBuffer on http://127.0.0.1:<port>/.
 *   node scripts/webPreview.js [--port 8765] */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const COOP_COEP_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function parsePort(argv, defaultPort = 8765) {
  let raw;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') {
      raw = argv[i + 1];
      break;
    }
    if (arg.startsWith('--port=')) {
      raw = arg.slice('--port='.length);
      break;
    }
  }
  if (raw === undefined) return defaultPort;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid port "${raw}": expected an integer between 0 and 65535.`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${raw}": expected an integer between 0 and 65535.`);
  }
  return port;
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/** Resolves a request path inside distDir, returning null on invalid encoding or traversal outside distDir. */
function resolveFile(distDir, urlPath) {
  const root = path.resolve(distDir);
  const rawPathname = (urlPath || '/').split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const normalized = decoded.replace(/\\/g, '/');
  const relInput = normalized.replace(/^\/+/, '');
  const candidate = path.resolve(root, relInput);
  const rel = path.relative(root, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return candidate;
}

function isInsideRoot(realRoot, targetPath) {
  const realTarget = fs.realpathSync(targetPath);
  const rel = path.relative(realRoot, realTarget);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function createServer(distDir) {
  const root = path.resolve(distDir);
  const fallbackIndex = path.join(root, 'index.html');

  function sendText(res, status, message, method) {
    const body = Buffer.from(message, 'utf8');
    res.writeHead(status, {
      ...COOP_COEP_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': body.length,
    });
    res.end(method === 'HEAD' ? undefined : body);
  }

  function sendFile(res, filePath, method) {
    const realRoot = fs.realpathSync(root);
    if (!isInsideRoot(realRoot, filePath)) {
      return sendText(res, 403, 'Forbidden', method);
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        console.error(`Failed to read ${filePath}:`, err);
        return sendText(res, 500, 'Internal Server Error', method);
      }
      res.writeHead(200, {
        ...COOP_COEP_HEADERS,
        'Content-Type': contentType(filePath),
        'Content-Length': data.length,
      });
      res.end(method === 'HEAD' ? undefined : data);
    });
  }

  return http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return sendText(res, 405, 'Method Not Allowed', method);
    }

    const reqUrl = req.url || '/';
    const queryIdx = reqUrl.indexOf('?');
    const rawPathname = queryIdx >= 0 ? reqUrl.slice(0, queryIdx) : reqUrl;
    const rawQuery = queryIdx >= 0 ? reqUrl.slice(queryIdx) : '';

    const candidate = resolveFile(root, reqUrl);
    if (!candidate) {
      return sendText(res, 403, 'Forbidden', method);
    }

    let stat = null;
    try {
      stat = fs.statSync(candidate);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        stat = null;
      } else {
        console.error(`Failed to stat ${candidate}:`, err);
        return sendText(res, 500, 'Internal Server Error', method);
      }
    }

    if (stat && stat.isFile()) {
      return sendFile(res, candidate, method);
    }

    if (stat && stat.isDirectory()) {
      const dirIndex = path.join(candidate, 'index.html');
      if (fs.existsSync(dirIndex) && fs.statSync(dirIndex).isFile()) {
        if (!rawPathname.endsWith('/')) {
          res.writeHead(302, {
            ...COOP_COEP_HEADERS,
            Location: `${rawPathname}/${rawQuery}`,
            'Content-Length': 0,
          });
          return res.end();
        }
        return sendFile(res, dirIndex, method);
      }
    }

    // SPA fallback for client-side routes.
    if (fs.existsSync(fallbackIndex) && fs.statSync(fallbackIndex).isFile()) {
      return sendFile(res, fallbackIndex, method);
    }
    return sendText(res, 404, 'Not Found', method);
  });
}

function main(argv) {
  const port = parsePort(argv);
  const distDir = path.resolve(__dirname, '..', 'dist');
  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    console.error(`Missing ${distDir}. Run "npm run build:web" first.`);
    process.exit(1);
  }
  const server = createServer(distDir);
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`Previewing dist/ at http://127.0.0.1:${actualPort}/ (COOP/COEP enabled).`);
  });
  return server;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { COOP_COEP_HEADERS, contentType, createServer, main, parsePort, resolveFile };
