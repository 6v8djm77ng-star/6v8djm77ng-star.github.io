'use strict';
/**
 * OIG Portal server — zero runtime dependencies (Node >= 18).
 *
 *  GET /api/apps    registry + live status of every app (checked server-side on 127.0.0.1)
 *  GET /api/health  liveness of the portal itself
 *  everything else  static SPA from ./public (index.html fallback)
 *
 * Designed to sit behind oig-gate: binds 127.0.0.1 only, so the gate is the single
 * entry point and owns authentication. apps.json is re-read when it changes, so adding
 * an app needs no restart.
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const CONFIG_FILE = process.env.PORTAL_CONFIG || path.join(DIR, 'apps.json');
const PUBLIC_DIR = path.join(DIR, 'public');
const LOG_FILE = path.join(DIR, 'portal.log');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8'
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
};

function log(event, fields = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), event, ...fields });
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch { /* logging must never break serving */ }
  if (process.env.PORTAL_VERBOSE) console.log(line);
}

// ---------- config (hot reload on mtime change, last good config kept on error) ----------

let cfgCache = null;
let cfgMtime = 0;

function validateConfig(cfg) {
  if (!cfg || !Array.isArray(cfg.apps) || !Array.isArray(cfg.categories)) throw new Error('apps.json: "apps" and "categories" arrays are required');
  const cats = new Set(cfg.categories.map((c) => c.id));
  const ids = new Set();
  for (const a of cfg.apps) {
    if (!a.id || !a.name || !Number.isInteger(a.port)) throw new Error(`apps.json: app needs id, name, integer port: ${JSON.stringify(a)}`);
    if (ids.has(a.id)) throw new Error(`apps.json: duplicate id "${a.id}"`);
    if (!cats.has(a.category)) throw new Error(`apps.json: app "${a.id}" has unknown category "${a.category}"`);
    ids.add(a.id);
  }
  return cfg;
}

function getConfig() {
  let mtime = 0;
  try { mtime = fs.statSync(CONFIG_FILE).mtimeMs; } catch {}
  if (!cfgCache || mtime !== cfgMtime) {
    try {
      const text = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '');
      cfgCache = validateConfig(JSON.parse(text));
      cfgMtime = mtime;
      healthCache.clear();
      log('config_loaded', { apps: cfgCache.apps.length });
    } catch (e) {
      log('config_error', { error: e.message });
      if (!cfgCache) throw e; // no good config yet: fail loudly at startup
    }
  }
  return cfgCache;
}

// ---------- per-app manifests: C:\apps\<app>\portal.json ----------
// A new app joins the portal by shipping a portal.json next to its code, e.g.
//   { "id": "my-app", "name": "...", "category": "sales", "description": "...", "port": 4123 }
// apps.json always wins: a manifest whose id or port is already there is ignored.
// Unknown category -> shown under "new". Re-read at most once a minute; bad files are logged and skipped.

const MANIFEST_FILE = 'portal.json';
const MANIFEST_FIELDS = ['id', 'name', 'category', 'description', 'port', 'access', 'url', 'external', 'env', 'healthPath', 'healthUrl'];
let manifestCache = { at: 0, apps: [] };

function readManifests(cfg) {
  const m = cfg.manifests || {};
  if (m.enabled === false) return [];
  const root = m.root || path.dirname(DIR);
  const cats = new Set(cfg.categories.map((c) => c.id));
  const takenIds = new Set(cfg.apps.map((a) => a.id));
  const takenPorts = new Set(cfg.apps.map((a) => a.port));
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  for (const name of dirs) {
    const file = path.join(root, name, MANIFEST_FILE);
    if (path.join(root, name) === DIR || !fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const a = {};
      for (const k of MANIFEST_FIELDS) if (raw[k] !== undefined) a[k] = raw[k];
      if (!a.id || !a.name || !Number.isInteger(a.port)) throw new Error('needs id, name, integer port');
      if (takenIds.has(a.id) || takenPorts.has(a.port)) continue; // already in apps.json or another manifest
      if (!cats.has(a.category)) a.category = NEW_CATEGORY.id;
      a.source = 'manifest:' + name;
      takenIds.add(a.id); takenPorts.add(a.port);
      out.push(a);
    } catch (e) { log('manifest_error', { file, error: e.message }); }
  }
  return out;
}

function appsOf(cfg) {
  if (Date.now() - manifestCache.at > 60000 || manifestCache.cfg !== cfg) {
    const before = new Set(manifestCache.apps.map((a) => a.id));
    manifestCache = { at: Date.now(), cfg, apps: readManifests(cfg) };
    for (const a of manifestCache.apps) if (!before.has(a.id)) log('manifest_app_added', { id: a.id, port: a.port, source: a.source });
  }
  return [...cfg.apps, ...manifestCache.apps];
}

// ---------- health checks ----------

const healthCache = new Map(); // id -> { at, result }

function probe(app, timeoutMs) {
  const started = Date.now();
  // "external": true -> a cloud app (not on this server): probe its https url instead of 127.0.0.1:port.
  const ext = app.external && app.url ? new URL(app.healthUrl || app.url) : null;
  const lib = ext && ext.protocol === 'https:' ? https : http;
  const opts = ext
    ? { host: ext.hostname, port: ext.port || undefined, path: ext.pathname + ext.search, method: 'GET', timeout: Math.max(timeoutMs, 5000), headers: { 'User-Agent': 'oig-portal-health' } }
    : { host: '127.0.0.1', port: app.port, path: app.healthPath || '/', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'oig-portal-health' } };
  return new Promise((resolve) => {
    const req = lib.request(
      opts,
      (res) => {
        res.resume(); // drain, we only need the status line
        // Local app: any HTTP answer below 500 means the process is up (401/404 included).
        // External app: 402/404/410 mean the deployment itself is gone or blocked (e.g. Vercel
        // 402 Payment Required) -> down. 401/403 stay "up": an auth wall in front of a live app.
        const code = res.statusCode || 0;
        const gone = ext && (code === 402 || code === 404 || code === 410);
        resolve({ status: gone ? 'down' : code < 500 ? 'up' : 'degraded', httpStatus: code, latencyMs: Date.now() - started });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 'down', error: e.code || e.message, latencyMs: Date.now() - started }));
    req.end();
  });
}

async function statusOf(app, cfg) {
  const ttl = ((cfg.health && cfg.health.cacheSeconds) || 15) * 1000;
  const hit = healthCache.get(app.id);
  if (hit && Date.now() - hit.at < ttl) return hit.result;
  const result = await probe(app, (cfg.health && cfg.health.timeoutMs) || 2500);
  result.checkedAt = new Date().toISOString();
  const prev = hit && hit.result.status;
  if (prev && prev !== result.status) log('status_change', { app: app.id, from: prev, to: result.status });
  healthCache.set(app.id, { at: Date.now(), result });
  return result;
}

function linkFor(app, cfg) {
  if (app.url) return app.url;
  if (app.access === 'local') return null; // bound to 127.0.0.1 on the VM, not reachable from devices
  const base = (cfg.links && cfg.links.directBase) || '';
  return base ? `${base}:${app.port}/` : null;
}

// ---------- auto-discovery of new apps (opt-in: "discovery": { "enabled": true }) ----------
// Every N minutes: list listening TCP ports (netstat), skip known/ignored ones, and GET "/".
// A port that answers with an HTML page that has a <title> is a user-facing app -> shown under
// the "new" category until someone moves it into apps.json. APIs and system ports never qualify.

const { execFile } = require('child_process');
const NEW_CATEGORY = { id: 'new', name: 'חדשות · זוהו אוטומטית' };
const DEFAULT_IGNORE = [135, 139, 445, 3389, 5357, 5432, 5985, 6379, 6783, 8763, 9527, 12400, 12401, 47001];
let discovered = []; // [{ port, title, bind }]
let discoveryTimer = null;

/** Parse `netstat -ano` output -> [{ port, bind }] of TCP LISTENING sockets (IPv4 + IPv6). */
function parseNetstat(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== 'TCP' || cols[3] !== 'LISTENING') continue;
    const local = cols[1];
    const i = local.lastIndexOf(':');
    const port = Number(local.slice(i + 1));
    const host = local.slice(0, i).replace(/^\[|\]$/g, '');
    if (!Number.isInteger(port)) continue;
    const all = host === '0.0.0.0' || host === '::';
    const prev = out.get(port);
    out.set(port, { port, bind: prev && prev.bind === 'all' ? 'all' : (all ? 'all' : host) });
  }
  return [...out.values()];
}

function fetchTitle(port, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'oig-portal-discovery', Accept: 'text/html' } }, (res) => {
      const type = String(res.headers['content-type'] || '');
      if ((res.statusCode || 0) >= 400 || !type.includes('text/html')) { res.resume(); return resolve(null); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 65536) res.destroy(); });
      res.on('close', () => { const m = body.match(/<title[^>]*>([^<]{1,120})<\/title>/i); resolve(m ? m[1].trim() : null); });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

function runDiscovery() {
  const cfg = getConfig();
  const d = cfg.discovery || {};
  if (!d.enabled) { discovered = []; return; }
  execFile('netstat', ['-ano'], { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, async (err, stdout) => {
    if (err) return log('discovery_error', { error: err.message });
    try {
      const known = new Set([...appsOf(cfg).map((a) => a.port), ...(d.ignorePorts || []), ...DEFAULT_IGNORE, port]);
      const candidates = parseNetstat(stdout).filter((s) => s.port > 1024 && s.port < 49152 && !known.has(s.port));
      const found = [];
      for (const s of candidates) {
        const title = await fetchTitle(s.port, 2500);
        if (title) found.push({ port: s.port, title, bind: s.bind });
      }
      const before = new Set(discovered.map((x) => x.port));
      for (const f of found) if (!before.has(f.port)) log('app_discovered', f);
      discovered = found;
    } catch (e) { log('discovery_error', { error: e.message }); }
  });
}

function startDiscovery() {
  const d = getConfig().discovery || {};
  if (!d.enabled) return;
  runDiscovery();
  discoveryTimer = setInterval(runDiscovery, Math.max(60, d.intervalSeconds || 300) * 1000);
  discoveryTimer.unref();
}

async function appsPayload() {
  const cfg = getConfig();
  const configured = appsOf(cfg);
  // Test environments (env: "test") stay out of the portal unless apps.json sets "showTestApps": true.
  // Their ports still count as known, so discovery does not re-add them as "new" apps.
  const listed = cfg.showTestApps ? configured : configured.filter((a) => (a.env || 'prod') !== 'test');
  const knownPorts = new Set(configured.map((a) => a.port));
  const auto = (cfg.discovery && cfg.discovery.enabled ? discovered : [])
    .filter((x) => !knownPorts.has(x.port))
    .map((x) => ({
      id: `auto-${x.port}`, name: x.title, category: NEW_CATEGORY.id, port: x.port, env: 'prod',
      access: x.bind === 'all' ? 'direct' : 'local',
      description: 'מערכת חדשה שזוהתה אוטומטית בשרת. כדי לסדר אותה בתחום הנכון, מוסיפים אותה ל-apps.json'
    }));
  const all = [...listed, ...auto];
  const apps = await Promise.all(all.map(async (a) => ({
    id: a.id, name: a.name, category: a.category, description: a.description || '',
    port: a.port, access: a.access || 'direct', env: a.env || 'prod',
    url: linkFor(a, cfg), health: await statusOf(a, cfg)
  })));
  const categories = all.some((a) => a.category === NEW_CATEGORY.id) ? [NEW_CATEGORY, ...cfg.categories] : cfg.categories;
  return { generatedAt: new Date().toISOString(), categories, apps };
}

// ---------- http ----------

function send(res, code, body, headers = {}) {
  res.writeHead(code, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj), { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad request'); }
  let file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden'); // path traversal guard
  let stat;
  try { stat = fs.statSync(file); } catch {}
  if (!stat || stat.isDirectory()) {
    if (path.extname(rel)) return send(res, 404, 'Not found'); // missing asset: real 404
    file = path.join(PUBLIC_DIR, 'index.html'); // SPA fallback
  }
  const ext = path.extname(file);
  const immutable = file.includes(`${path.sep}assets${path.sep}`); // vite hashed files
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, req.method === 'HEAD' ? '' : data, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache'
    });
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
  try {
    if (pathname === '/api/health') return sendJson(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
    if (pathname === '/api/apps') return sendJson(res, 200, await appsPayload());
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found' });
    return serveStatic(req, res, pathname);
  } catch (e) {
    log('request_error', { path: pathname, error: e.message });
    return sendJson(res, 500, { error: 'internal' });
  }
});

const cfg = getConfig();
const host = process.env.PORTAL_HOST || (cfg.listen && cfg.listen.host) || '127.0.0.1';
const port = Number(process.env.PORTAL_PORT || (cfg.listen && cfg.listen.port) || 4990);
if (require.main === module) {
  server.listen(port, host, () => {
    log('started', { host, port, apps: cfg.apps.length, discovery: !!(cfg.discovery && cfg.discovery.enabled) });
    console.log(`oig-portal listening on http://${host}:${port}`);
    startDiscovery();
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log('stopped', { sig }); server.close(() => process.exit(0)); });
}

module.exports = { parseNetstat };
