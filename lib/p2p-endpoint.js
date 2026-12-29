/**
 * Optional P2P mesh endpoint for the DSH plugin.
 *
 * When a local config file enables it, this module starts a dedicated hidden
 * Chromium/Edge page served on the plugin loopback origin. That page loads the
 * existing wasabi-id47 + wasabi-link-pc SDKs and joins a room as peer "DSH-PLUGIN".
 * Peer requests (/api/models, /api/chat) are answered here, in the same process
 * that already serves the plugin's OpenAI-compatible endpoint.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { isLoopbackAddress, safeTokenEqual } from './local-auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = path.resolve(__dirname, '..', 'vendor');
const PAGE_CLIENT = path.join(__dirname, 'p2p-page-client.js');
const ENDPOINT_URL = 'https://jiemoai.work/api/link-endpoints';
const ENDPOINT_TTL_MS = 60 * 1000;
const PAGE_COOKIE = 'dsh_p2p_session';

function defaultDataDir() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'DiyGoSync');
}

function findBrowser(explicit) {
  const candidates = [
    explicit,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const item of candidates) {
    try {
      if (fs.existsSync(item)) return item;
    } catch {}
  }
  return '';
}

function json(res, status, value, extra = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
  res.end(JSON.stringify(value));
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function readCookie(req, name) {
  const raw = String(req?.headers?.cookie || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return part.slice(eq + 1).trim(); }
  }
  return '';
}

export class DshP2PEndpoint {
  constructor(service, config = {}) {
    this.service = service;
    this.configPath = String(config.p2pConfigPath || '').trim()
      || path.join(defaultDataDir(), 'dsh-p2p.json');
    this.profileDir = String(config.p2pProfileDir || '').trim()
      || path.join(defaultDataDir(), 'dsh-p2p-profile');
    this.browserPath = String(config.p2pBrowserPath || '').trim();
    this.child = null;
    this.disposed = false;
    this.timer = null;
    this.restartTimer = null;
    this.config = null;
    this.configMtime = 0;
    this.report = { state: 'disabled', at: 0, peers: [], pairCode: '', lastError: '' };
    this.endpointsCache = { at: 0, urls: [], error: '' };
    this.endpointRequests = [];
    this.proxyServer = null;
    this.proxyPort = 0;
    this.chatCalls = 0;
    this.lastChatAt = 0;
    this.lastChatOp = '';
    this.lastChatPeer = '';
    this.pageStats = { models: 0, chats: 0, peerNames: {} };
  }

  start() {
    this.startSignalingProxy();
    this.reloadConfig(true);
    this.timer = setInterval(() => {
      try { this.reloadConfig(false); } catch {}
    }, 3000);
    try { this.timer.unref?.(); } catch {}
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.timer = null;
    this.restartTimer = null;
    this.proxyServer?.close();
    this.proxyServer = null;
    this.proxyPort = 0;
    this.stopBrowser();
  }

  pageToken() {
    return String(this.service?.p2pPageToken || '');
  }

  isSamePageOrigin(req) {
    const port = this.service?.config?.port || 18780;
    const allowed = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ]);
    const origin = String(req?.headers?.origin || '').trim().toLowerCase();
    if (origin && !allowed.has(origin)) return false;
    const referer = String(req?.headers?.referer || '').trim();
    if (referer) {
      try {
        if (!allowed.has(new URL(referer).origin.toLowerCase())) return false;
      } catch {
        return false;
      }
    }
    const site = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') return false;
    return true;
  }

  isP2PAuthorized(req) {
    if (this.service?.checkAuth?.(req)) return true;
    const token = this.pageToken();
    if (!token || !safeTokenEqual(readCookie(req, PAGE_COOKIE), token)) return false;
    // The P2P page cookie is HttpOnly/SameSite=Strict, but a page served from
    // another loopback port is still "same-site". Require same-origin browser
    // metadata for cookie-authenticated calls to block local CSRF.
    return this.isSamePageOrigin(req);
  }

  startSignalingProxy() {
    if (this.proxyServer) return;
    const server = http.createServer((req, res) => json(res, 404, { ok: false, error: 'not found' }));
    server.on('upgrade', (req, clientSocket, head) => {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        try { clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch {}
        return;
      }
      let parsedUrl = null;
      let target = null;
      try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const supplied = parsedUrl.searchParams.get('token') || '';
        if (!safeTokenEqual(supplied, this.pageToken())) {
          try { clientSocket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); } catch {}
          return;
        }
        const raw = parsedUrl.searchParams.get('target') || '';
        target = new URL(raw);
      } catch {}
      if (!target || target.protocol !== 'wss:' || !/(^|\.)jiemoai\.(work|bond)$/i.test(target.hostname)) {
        try { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
        return;
      }
      const host = target.hostname;
      const port = Number(target.port) || 443;
      const upstream = tls.connect({ host, port, servername: host, rejectUnauthorized: true });
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
        try { upstream.destroy(); } catch {}
      };
      upstream.once('error', fail);
      upstream.setTimeout(15000, () => fail());
      upstream.once('secureConnect', () => {
        if (settled) return;
        upstream.setTimeout(0);
        const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
        for (const [key, value] of Object.entries(req.headers || {})) {
          const lower = key.toLowerCase();
          if (lower === 'host' || lower === 'origin' || lower === 'proxy-connection') continue;
          if (Array.isArray(value)) value.forEach((item) => lines.push(`${key}: ${item}`));
          else if (value !== undefined) lines.push(`${key}: ${value}`);
        }
        // Signaling server has an Origin whitelist (https://jiemoai.work); this isolated local
        // endpoint page acts as that same trusted peer surface, matching the loader's WebView2 trick.
        lines.push('Origin: https://jiemoai.work');
        upstream.write(lines.join('\r\n') + '\r\n\r\n');
      });
      let responseBuffer = Buffer.alloc(0);
      const onData = (chunk) => {
        if (settled) return;
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        const headerEnd = responseBuffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) {
          if (responseBuffer.length > 65536) fail();
          return;
        }
        const statusLine = responseBuffer.subarray(0, headerEnd).toString('latin1').split('\r\n')[0] || '';
        const match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
        if (!match || match[1] !== '101') {
          settled = true;
          try { clientSocket.end(responseBuffer); } catch {}
          try { upstream.destroy(); } catch {}
          return;
        }
        settled = true;
        upstream.removeListener('data', onData);
        upstream.removeAllListeners('error');
        upstream.on('error', () => { try { clientSocket.destroy(); } catch {} });
        clientSocket.on('error', () => { try { upstream.destroy(); } catch {} });
        upstream.on('close', () => { try { clientSocket.destroy(); } catch {} });
        clientSocket.on('close', () => { try { upstream.destroy(); } catch {} });
        try {
          clientSocket.write(responseBuffer);
          if (head && head.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        } catch {
          try { upstream.destroy(); } catch {}
          try { clientSocket.destroy(); } catch {}
        }
      };
      upstream.on('data', onData);
      clientSocket.on('error', () => { try { upstream.destroy(); } catch {} });
    });
    server.on('error', () => { this.proxyPort = 0; });
    server.listen(0, '127.0.0.1', () => {
      try { this.proxyPort = server.address().port; } catch { this.proxyPort = 0; }
    });
    this.proxyServer = server;
  }

  readConfig() {
    let stat;
    try { stat = fs.statSync(this.configPath); } catch { return null; }
    if (stat.mtimeMs === this.configMtime && this.config) return this.config;
    let data;
    try { data = JSON.parse(fs.readFileSync(this.configPath, 'utf8')); } catch { return null; }
    this.configMtime = stat.mtimeMs;
    const enabled = data?.enabled === true;
    const room = String(data?.room || '').trim().toUpperCase();
    const key = String(data?.key || '').trim().toUpperCase();
    const peerId = String(data?.peerId || 'DSH-PLUGIN').trim() || 'DSH-PLUGIN';
    const valid = enabled && /^[A-Z0-9]{6,16}$/.test(room) && /^[A-Z0-9]{4,32}$/.test(key);
    this.config = { enabled, valid, room, key, peerId };
    return this.config;
  }

  reloadConfig(force) {
    const cfg = this.readConfig();
    if (!cfg) {
      if (this.child) this.stopBrowser();
      if (this.report.state !== 'disabled') this.report = { state: 'disabled', at: Date.now(), peers: [], pairCode: '', lastError: '' };
      return;
    }
    if (!cfg.valid) {
      if (this.child) this.stopBrowser();
      this.report = { state: 'config_error', at: Date.now(), peers: [], pairCode: '', lastError: 'dsh-p2p.json 需要 enabled=true 以及 6-16 位房间号、4-32 位 Key' };
      return;
    }
    if (!this.child) this.startBrowser();
    else if (force && this.report.state === 'disabled') this.startBrowser();
  }

  startBrowser() {
    const browser = findBrowser(this.browserPath);
    if (!browser) {
      this.report = { state: 'error', at: Date.now(), peers: [], pairCode: '', lastError: '未找到 Chrome 或 Edge，无法启动 P2P 端点页面' };
      return;
    }
    try { fs.mkdirSync(this.profileDir, { recursive: true }); } catch {}
    const port = this.service?.config?.port || 18780;
    const pageUrl = `http://127.0.0.1:${port}/p2p/page?token=${encodeURIComponent(this.pageToken())}`;
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      `--user-data-dir=${this.profileDir}`,
      '--window-size=800,600',
      pageUrl,
    ];
    try {
      const child = spawn(browser, args, { stdio: 'ignore', windowsHide: true });
      this.child = child;
      this.report = { state: 'starting', at: Date.now(), peers: [], pairCode: '', lastError: '' };
      child.once('exit', () => {
        if (this.child === child) this.child = null;
        if (this.disposed) return;
        const cfg = this.readConfig();
        if (cfg?.valid) this.scheduleRestart();
        else this.report = { state: 'disabled', at: Date.now(), peers: [], pairCode: '', lastError: '' };
      });
      child.once('error', (error) => {
        this.report = { state: 'error', at: Date.now(), peers: [], pairCode: '', lastError: `启动 P2P 端点浏览器失败：${error?.message || error}` };
      });
    } catch (error) {
      this.report = { state: 'error', at: Date.now(), peers: [], pairCode: '', lastError: error?.message || String(error) };
    }
  }

  scheduleRestart() {
    if (this.disposed || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed) return;
      const cfg = this.readConfig();
      if (cfg?.valid && !this.child) this.startBrowser();
    }, 4000);
    try { this.restartTimer.unref?.(); } catch {}
  }

  stopBrowser() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.kill(); } catch {}
  }

  status() {
    const cfg = this.readConfig();
    return {
      enabled: !!(cfg?.enabled && cfg?.valid),
      configPath: this.configPath,
      room: cfg?.valid ? cfg.room : '',
      peerId: cfg?.peerId || 'DSH-PLUGIN',
      browserPid: this.child?.pid || 0,
      proxyPort: this.proxyPort || 0,
      state: this.report.state,
      at: this.report.at || 0,
      peers: Array.isArray(this.report.peers) ? this.report.peers : [],
      pairCode: this.report.pairCode || '',
      lastError: this.report.lastError || '',
      configError: cfg && cfg.enabled && !cfg.valid ? 'invalid config' : '',
      chatCalls: this.chatCalls,
      lastChatAt: this.lastChatAt,
      lastChatOp: this.lastChatOp,
      lastChatPeer: this.lastChatPeer,
      stats: this.pageStats,
    };
  }

  async getEndpoints() {
    const now = Date.now();
    if (now - this.endpointsCache.at < ENDPOINT_TTL_MS && (this.endpointsCache.urls.length || this.endpointsCache.error)) {
      return this.endpointsCache;
    }
    try {
      const response = await fetch(ENDPOINT_URL, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const urls = Array.isArray(data?.endpoints)
        ? data.endpoints.map((item) => typeof item === 'string' ? item : item?.url).filter((item) => typeof item === 'string' && item)
        : [];
      this.endpointsCache = { at: now, urls, error: urls.length ? '' : '线路清单为空' };
    } catch (error) {
      this.endpointsCache = { at: now, urls: this.endpointsCache.urls, error: error?.message || String(error) };
    }
    return this.endpointsCache;
  }

  async handleHttp(req, res, url) {
    const pathname = url.pathname;
    const local = req.socket?.remoteAddress || '';
    if (!isLoopbackAddress(local)) {
      json(res, 403, { ok: false, error: 'loopback only' });
      return;
    }
    if (req.method === 'GET' && pathname === '/p2p/page') {
      const supplied = url.searchParams.get('token') || '';
      if (supplied) {
        if (!safeTokenEqual(supplied, this.pageToken())) {
          res.setHeader('www-authenticate', 'Bearer realm="dsh-phone-cast"');
          json(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }
        res.writeHead(302, {
          location: '/p2p/page',
          'set-cookie': `${PAGE_COOKIE}=${encodeURIComponent(this.pageToken())}; HttpOnly; SameSite=Strict; Path=/p2p; Max-Age=31536000`,
          'cache-control': 'no-store',
        });
        res.end();
        return;
      }
      if (!this.isP2PAuthorized(req)) {
        res.setHeader('www-authenticate', 'Bearer realm="dsh-phone-cast"');
        json(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      const html = '<!doctype html><meta charset="utf-8"><title>DSH P2P Endpoint</title>'
        + '<body style="margin:0;background:#111;color:#ddd;font:13px sans-serif"><pre id="log" style="padding:12px">starting…</pre>'
        + '<script src="/p2p/wasabi-id47.js"></script><script src="/p2p/wasabi-link-pc.js"></script><script src="/p2p/client.js"></script></body>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (!this.isP2PAuthorized(req)) {
      res.setHeader('www-authenticate', 'Bearer realm="dsh-phone-cast"');
      json(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    if (req.method === 'GET' && pathname === '/p2p/wasabi-id47.js') {
      this.serveFile(res, path.join(VENDOR_DIR, 'wasabi-id47.js'), 'application/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/p2p/wasabi-link-pc.js') {
      this.serveFile(res, path.join(VENDOR_DIR, 'wasabi-link-pc.js'), 'application/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/p2p/client.js') {
      this.serveFile(res, PAGE_CLIENT, 'application/javascript; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && pathname === '/p2p/config') {
      const cfg = this.readConfig();
      const endpoints = cfg?.valid ? await this.getEndpoints() : { urls: [], error: '' };
      json(res, 200, {
        enabled: !!(cfg?.enabled && cfg?.valid),
        room: cfg?.valid ? cfg.room : '',
        key: cfg?.valid ? cfg.key : '',
        peerId: cfg?.peerId || 'DSH-PLUGIN',
        proxyPort: this.proxyPort || 0,
        proxyToken: this.pageToken(),
        endpoints: endpoints.urls,
        endpointsError: endpoints.error || '',
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/p2p/status') {
      json(res, 200, { ok: true, p2p: this.status() });
      return;
    }
    if (req.method === 'POST' && pathname === '/p2p/report') {
      try {
        const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
        const prev = this.report;
        this.report = {
          state: String(body.state || prev.state || 'unknown').slice(0, 40),
          at: Date.now(),
          peers: Array.isArray(body.peers) ? body.peers.slice(0, 40).map((p) => String(p).slice(0, 80)) : [],
          pairCode: String(body.pairCode || '').slice(0, 32),
          lastError: String(body.lastError || '').slice(0, 500),
        };
        if (body.stats && typeof body.stats === 'object') {
          const names = {};
          for (const [key, value] of Object.entries(body.stats.peerNames || {})) {
            names[String(key).slice(0, 80)] = String(value).slice(0, 80);
          }
          this.pageStats = {
            models: Number(body.stats.models) || 0,
            chats: Number(body.stats.chats) || 0,
            peerNames: names,
          };
        }
        json(res, 200, { ok: true });
      } catch (error) {
        json(res, 400, { ok: false, error: error?.message || String(error) });
      }
      return;
    }
    if (req.method === 'POST' && pathname === '/p2p/chat') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (error) {
        json(res, 400, { ok: false, error: { code: 'bad_request', message: error?.message || String(error) } });
        return;
      }
      try {
        const command = this.service.extractCommand(body);
        if (!command) {
          json(res, 400, { ok: false, error: { code: 'bad_request', message: 'missing JSON command' } });
          return;
        }
        this.chatCalls += 1;
        this.lastChatAt = Date.now();
        this.lastChatOp = String(command.op || '');
        this.lastChatPeer = String(req.headers['x-p2p-peer'] || '').slice(0, 80);
        const result = command.op === 'info'
          ? await this.service.info.handle(command)
          : await this.service.sync(command);
        json(res, 200, { ok: true, text: JSON.stringify(result) });
      } catch (error) {
        json(res, 500, { ok: false, error: { code: error?.code || 'internal_error', message: error?.message || String(error) } });
      }
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  }

  serveFile(res, file, contentType) {
    try {
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' });
      res.end(data);
    } catch (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`missing ${path.basename(file)}: ${error?.message || error}`);
    }
  }
}