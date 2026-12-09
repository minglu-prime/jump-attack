// https://docs.expo.dev/versions/v58.0.0/sdk/sqlite/#web-setup
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// expo-sqlite runs SQLite as WebAssembly on web.
if (!config.resolver.assetExts.includes('wasm')) {
  config.resolver.assetExts.push('wasm');
}

// Its web worker needs SharedArrayBuffer, which browsers only allow on cross-origin-isolated pages.
const enhanceMiddleware = config.server.enhanceMiddleware;
config.server.enhanceMiddleware = (middleware, metroServer) => {
  const enhanced = enhanceMiddleware ? enhanceMiddleware(middleware, metroServer) : middleware;
  return (req, res, next) => {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    return enhanced(req, res, next);
  };
};

// Defer module evaluation until first require() to trim cold-start parse/execution cost.
const prevGetTransformOptions = config.transformer.getTransformOptions;
config.transformer.getTransformOptions = async (...args) => {
  const opts = prevGetTransformOptions ? await prevGetTransformOptions(...args) : {};
  return {
    ...opts,
    transform: {
      ...opts.transform,
      inlineRequires: true,
    },
  };
};

module.exports = config;
