#!/usr/bin/env node
/**
 * Panel Web-Hosting Launcher
 * -------------------------------------------------------------
 * Zero-dependency (Node built-ins only) launcher for hosting
 * modern JS web apps (Vite / React / Next-export / SPA) on
 * Pterodactyl / Wings.
 *
 * It replaces the "nginx + pm2" production setup with a single
 * foreground Node process that the panel can supervise:
 *
 *   - Serves a built static directory (e.g. dist/) with SPA
 *     history-fallback to index.html.
 *   - Optionally spawns a backend app (e.g. backend/server.js)
 *     on an internal loopback port and reverse-proxies matching
 *     request paths (default /api) to it.
 *   - Auto-restarts the backend if it crashes.
 *
 * All configuration comes from environment variables so it maps
 * cleanly onto Pterodactyl egg variables. Nothing here needs to
 * be installed via npm.
 */

import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

// ----------------------------------------------------------------------------
// Config
// ----------------------------------------------------------------------------
const CWD = process.env.HOME_DIR || process.cwd();

const env = (k, d) => {
  const v = process.env[k];
  return v === undefined || v === '' ? d : v;
};
const bool = (k, d) => {
  const v = (process.env[k] ?? '').toString().toLowerCase();
  if (v === '') return d;
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
};

// Public port the panel exposes. Pterodactyl provides SERVER_PORT.
const PORT = parseInt(env('SERVER_PORT', env('PORT', '3000')), 10);
const HOST = '0.0.0.0';

// Static build output (relative to CWD or absolute).
const OUTPUT_DIR = path.resolve(CWD, env('OUTPUT_DIR', 'dist'));
const SPA_FALLBACK = bool('SPA_FALLBACK', true);

// Backend (optional). If BACKEND_DIR has a runnable entry file, we run it.
const BACKEND_DIR = env('BACKEND_DIR', 'backend');
const BACKEND_FILE = env('BACKEND_FILE', 'server.js');
const BACKEND_PORT = parseInt(env('BACKEND_PORT', '3500'), 10);
// Comma-separated path prefixes proxied to the backend.
const PROXY_PATHS = env('PROXY_PATHS', '/api')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// APP_MODE: auto | static | fullstack | node
const APP_MODE = env('APP_MODE', 'auto').toLowerCase();

// ----------------------------------------------------------------------------
// Logging
// ----------------------------------------------------------------------------
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (...a) => console.log(`[${ts()}] [launcher]`, ...a);
const warn = (...a) => console.warn(`[${ts()}] [launcher]`, ...a);

// ----------------------------------------------------------------------------
// Mode resolution
// ----------------------------------------------------------------------------
const backendAbsDir = path.resolve(CWD, BACKEND_DIR);
const backendEntry = path.join(backendAbsDir, BACKEND_FILE);
const hasBackend = BACKEND_DIR !== '' && existsSync(backendEntry);
const hasStatic = existsSync(path.join(OUTPUT_DIR, 'index.html'));

function resolveMode() {
  if (APP_MODE !== 'auto') return APP_MODE;
  if (hasStatic && hasBackend) return 'fullstack';
  if (hasStatic) return 'static';
  if (hasBackend) return 'node';
  return 'static'; // will emit a helpful error below
}
const MODE = resolveMode();

// ----------------------------------------------------------------------------
// "node" mode: hand the whole thing to the backend, bound to the public port.
// Used when the app serves everything itself (API + its own static/SSR).
// ----------------------------------------------------------------------------
function runNodeMode() {
  if (!hasBackend) {
    warn(
      `APP_MODE=node but no runnable backend was found at ${backendEntry}. ` +
        `Set BACKEND_DIR/BACKEND_FILE, or provide a built ${path.basename(OUTPUT_DIR)}/ directory.`
    );
    process.exit(1);
  }
  log(`Mode: node — running ${path.relative(CWD, backendEntry)} on port ${PORT}`);
  const child = spawn(process.execPath, [BACKEND_FILE], {
    cwd: backendAbsDir,
    stdio: 'inherit',
    env: { ...process.env, PORT: String(PORT), NODE_ENV: env('NODE_ENV', 'production') },
  });
  const forward = (sig) => child.kill(sig);
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code, sig) => {
    log(`Backend exited (code=${code} signal=${sig}); shutting down.`);
    process.exit(code ?? 0);
  });
}

// ----------------------------------------------------------------------------
// Backend supervisor (fullstack mode): run backend on loopback + auto-restart.
// ----------------------------------------------------------------------------
let backendReady = false;
function startBackend() {
  if (!hasBackend) {
    warn(
      `No backend found at ${path.relative(CWD, backendEntry)} — serving the frontend only. ` +
        `Set Backend Directory / Backend Entry File to where your server code lives to enable it.`
    );
    return;
  }
  log(`Starting backend: ${path.relative(CWD, backendEntry)} on 127.0.0.1:${BACKEND_PORT}`);
  const child = spawn(process.execPath, [BACKEND_FILE], {
    cwd: backendAbsDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      PORT: String(BACKEND_PORT),
      HOST: '127.0.0.1',
      NODE_ENV: env('NODE_ENV', 'production'),
    },
  });
  backendReady = true;

  child.on('exit', (code, sig) => {
    backendReady = false;
    warn(`Backend exited (code=${code} signal=${sig}). Restarting in 3s...`);
    setTimeout(startBackend, 3000);
  });

  const forward = (sig) => {
    try { child.kill(sig); } catch {}
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
}

// ----------------------------------------------------------------------------
// Reverse proxy to backend
// ----------------------------------------------------------------------------
function isProxied(url) {
  return PROXY_PATHS.some(
    (p) => url === p || url.startsWith(p.endsWith('/') ? p : p + '/') || url.startsWith(p + '?')
  );
}

function proxyToBackend(req, res) {
  const options = {
    host: '127.0.0.1',
    port: BACKEND_PORT,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${BACKEND_PORT}` },
  };
  const upstream = http.request(options, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', (err) => {
    warn(`Proxy error for ${req.method} ${req.url}: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'Bad gateway', detail: 'Backend unavailable' }));
  });
  req.pipe(upstream);
}

// ----------------------------------------------------------------------------
// Static file serving
// ----------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webmanifest': 'application/manifest+json',
};

function safeJoin(root, urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
  const resolved = path.normalize(path.join(root, decoded));
  // Prevent path traversal outside the static root.
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function sendFile(res, filePath, { immutable = false, status = 200 } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const headers = { 'content-type': type };
  // Hashed asset files (Vite emits assets/*.[hash].*) can be cached hard.
  if (immutable) headers['cache-control'] = 'public, max-age=31536000, immutable';
  else headers['cache-control'] = 'no-cache';
  res.writeHead(status, headers);
  createReadStream(filePath).pipe(res);
}

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain' });
    return res.end('Method Not Allowed');
  }

  const target = safeJoin(OUTPUT_DIR, req.url);
  if (target === null) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  let filePath = target;
  try {
    const st = statSync(filePath);
    if (st.isDirectory()) filePath = path.join(filePath, 'index.html');
  } catch {
    // not found — handled below
  }

  if (existsSync(filePath) && statSync(filePath).isFile()) {
    const isAsset = /[\\/]assets[\\/]/.test(filePath) || /\.[a-f0-9]{8,}\./i.test(path.basename(filePath));
    return sendFile(res, filePath, { immutable: isAsset });
  }

  // SPA fallback: serve index.html for unknown non-file routes.
  if (SPA_FALLBACK) {
    const index = path.join(OUTPUT_DIR, 'index.html');
    if (existsSync(index)) return sendFile(res, index, { status: 200 });
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('404 Not Found');
}

// ----------------------------------------------------------------------------
// HTTP server (static + fullstack modes)
// ----------------------------------------------------------------------------
function runServer() {
  if (!hasStatic) {
    warn(
      `No built site found at ${OUTPUT_DIR}/index.html. ` +
        `Did the build run? Check BUILD_COMMAND / OUTPUT_DIR. ` +
        `(Set APP_MODE=node if your app has no static build.)`
    );
  }

  if (MODE === 'fullstack') startBackend();

  const server = http.createServer((req, res) => {
    try {
      if (MODE === 'fullstack' && isProxied(req.url)) {
        if (!backendReady) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Backend starting, retry shortly' }));
        }
        return proxyToBackend(req, res);
      }
      return serveStatic(req, res);
    } catch (err) {
      warn(`Request error: ${err.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end('Internal Server Error');
    }
  });

  server.listen(PORT, HOST, () => {
    log(`Mode: ${MODE}`);
    log(`Serving ${path.relative(CWD, OUTPUT_DIR) || '.'} on http://${HOST}:${PORT}`);
    if (MODE === 'fullstack') {
      log(`Proxying [${PROXY_PATHS.join(', ')}] -> 127.0.0.1:${BACKEND_PORT}`);
    }
  });

  server.on('error', (err) => {
    warn(`Server error: ${err.message}`);
    process.exit(1);
  });

  const shutdown = () => {
    log('Shutting down...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// ----------------------------------------------------------------------------
// Boot
// ----------------------------------------------------------------------------
log(`Web-hosting launcher starting (mode=${MODE}, port=${PORT})`);
log(`  static dir : ${OUTPUT_DIR} (${hasStatic ? 'found' : 'missing'})`);
log(`  backend    : ${hasBackend ? backendEntry : 'none'}`);

if (MODE === 'node') runNodeMode();
else runServer();
