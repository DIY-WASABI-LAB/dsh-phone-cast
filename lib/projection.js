/**
 * Loopback-only page projection service.
 *
 * Protocol (served as an OpenAI-compatible "model"):
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions
 *
 * The phone client puts a JSON command in the last user message:
 *   { "v": 1, "op": "sync", "inputs": [ ... ] }
 * The assistant content is one JSON string describing the page frame:
 *   { "v": 1, "ok": true, "w": 960, "h": 1706, "seq": 1,
 *     "changed": true, "frame": "<base64 jpeg>" }
 *
 * w/h are frame pixels (CSS viewport x deviceScaleFactor). Input coordinates
 * remain normalized 0..1, so the phone client does not need to know the scale.
 *
 * This is deliberately not a general chat model. It exists so the existing
 * 模型装载器 slot-4 API hub and P2P link can carry the projection without
 * changing either product.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { INFO_ACTIONS, INFO_PROTOCOL, InfoService } from './info.js';
import { LoaderLink } from './loader-link.js';
import { WebTunnelManager } from './web-tunnel.js';
import { DshP2PEndpoint } from './p2p-endpoint.js';
import { ensureLocalAuth, extractBearer, isLoopbackHost, safeTokenEqual } from './local-auth.js';

const DEFAULTS = Object.freeze({
  port: 18780,
  model: 'dsh-screen',
  // A phone-shaped layout makes DSH switch to its compact sidebar and gives
  // the phone readable text without client-side zooming. 853 CSS px tall is
  // ~9:16; the device scale factor supplies a crisp 960x1706 frame.
  width: 480,
  height: 853,
  deviceScaleFactor: 2,
  jpegQuality: 70,
  settleMs: 100,
  authToken: '',
  authTokenFile: '',
  webUrl: '',
  browserPath: '',
  // The phone app wants the sidebar the desktop app shows (usage statistics
  // and other desktop-only client plugins). Those clients only mount when the
  // Desktop preload marker exists, so the headless Web UI provides the same
  // minimal marker by default. Set desktopMark:false for a pure browser UI.
  desktopMark: true,
  // Optional mutual discovery with 模型装载器: probe its API Hub and accept
  // registration/heartbeat callbacks. 0 probe interval disables active probe.
  loaderHubPort: 1237,
  loaderProbeMs: 5000,
});

const KEY_CODES = new Map([
  ['Enter', { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }],
  ['Backspace', { key: 'Backspace', code: 'Backspace', vk: 8 }],
  ['Tab', { key: 'Tab', code: 'Tab', vk: 9 }],
  ['Escape', { key: 'Escape', code: 'Escape', vk: 27 }],
  ['ArrowUp', { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }],
  ['ArrowDown', { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }],
  ['ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }],
  ['ArrowRight', { key: 'ArrowRight', code: 'ArrowRight', vk: 39 }],
  ['PageUp', { key: 'PageUp', code: 'PageUp', vk: 33 }],
  ['PageDown', { key: 'PageDown', code: 'PageDown', vk: 34 }],
  ['Home', { key: 'Home', code: 'Home', vk: 36 }],
  ['End', { key: 'End', code: 'End', vk: 35 }],
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Minimal DSH Desktop preload marker. The usage statistics client plugin only
// mounts when this exists; pure browser tabs intentionally do not have it.
// Supplying only the documented protocolVersion keeps the marker inert for
// clients that do not opt in, while allowing desktop-only sidebar entries to
// appear in the phone projection. On phone-sized windows the usage-stats home
// cover would replace the normal chat home with a desktop dashboard, so hide
// only that cover; the full usage page (and its phone shortcut) remains.
const DESKTOP_MARK_SCRIPT = `(() => {
  if (typeof window === 'undefined') return;
  try {
    if (!window.dshDesktop || typeof window.dshDesktop !== 'object') {
      Object.defineProperty(window, 'dshDesktop', {
        configurable: true,
        enumerable: true,
        value: { protocolVersion: 1 }
      });
    }
  } catch {}
  try {
    const addPhoneStyle = () => {
      if (!document.documentElement || document.getElementById('dsh-phone-cast-phone-style')) return;
      const style = document.createElement('style');
      style.id = 'dsh-phone-cast-phone-style';
      style.textContent = '@media (max-width: 900px) { .dshus-home-overlay { display: none !important; } button[data-sidebar-opener] { position: relative !important; } button[data-sidebar-opener] > svg { display: none !important; } button[data-sidebar-opener]::before { content: ""; position: absolute; left: 50%; top: 50%; width: 18px; height: 2px; margin-left: -9px; margin-top: -4px; border-radius: 2px; background: currentColor; box-shadow: 0 6px 0 currentColor; } button[data-sidebar-opener]::after { content: ""; position: absolute; inset: -8px; } }';
      document.documentElement.appendChild(style);
    };
    if (document.documentElement) addPhoneStyle();
    else document.addEventListener('DOMContentLoaded', addPhoneStyle, { once: true });
  } catch {}
})();`;

// Phone-facing page controls. Labels are matched case-insensitively; the
// panelRow fallback covers DSH locales we do not list and minor label changes.
const CONTROL_SPEC = Object.freeze({
  sidebar: { kind: 'sidebar' },
  plugins: {
    kind: 'section',
    index: 0,
    labels: ['插件', 'Plugins'],
    title: '插件',
  },
  automation: {
    kind: 'section',
    index: 1,
    labels: ['自动化任务', '自动化', 'Automations', 'Automation tasks', 'Scheduled tasks'],
    title: '自动化任务',
  },
  more: {
    kind: 'section',
    index: 2,
    labels: ['更多', 'More'],
    title: '更多',
  },
  usage: {
    kind: 'section',
    index: -1,
    labels: ['使用统计', '用量统计', 'Usage statistics', 'Usage stats', 'Usage', 'Statistics'],
    title: '使用统计',
  },
});

const OPEN_SIDEBAR_LABELS = ['打开侧边栏', '展开侧边栏', '打开侧栏', 'Open sidebar', 'Expand sidebar', 'Show sidebar'];

function pickInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  return Math.max(min, Math.min(max, i));
}

function pickOptionalInt(value, min, max) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const i = Math.trunc(n);
  return Math.max(min, Math.min(max, i));
}

function normalizeConfig(config) {
  const c = config && typeof config === 'object' ? config : {};
  return {
    port: pickInt(c.port, DEFAULTS.port, 1, 65535),
    model: String(c.model || DEFAULTS.model).trim().slice(0, 80) || DEFAULTS.model,
    width: pickInt(c.width, DEFAULTS.width, 320, 2560),
    height: pickInt(c.height, DEFAULTS.height, 320, 2560),
    deviceScaleFactor: pickInt(c.deviceScaleFactor, DEFAULTS.deviceScaleFactor, 1, 3),
    jpegQuality: pickInt(c.jpegQuality, DEFAULTS.jpegQuality, 25, 95),
    settleMs: pickInt(c.settleMs, DEFAULTS.settleMs, 0, 2000),
    authToken: String(c.authToken || '').trim(),
    authTokenFile: String(c.authTokenFile || '').trim(),
    webUrl: String(c.webUrl || '').trim(),
    browserPath: String(c.browserPath || '').trim(),
    desktopMark: c.desktopMark !== false,
    loaderHubPort: pickInt(c.loaderHubPort, DEFAULTS.loaderHubPort, 1, 65535),
    loaderProbeMs: pickInt(c.loaderProbeMs, DEFAULTS.loaderProbeMs, 0, 600000),
    localFirst: c.localFirst !== false,
    maxFetchRequestBytes: pickOptionalInt(c.maxFetchRequestBytes, 0, 512 * 1024 * 1024),
    maxFetchResponseBytes: pickOptionalInt(c.maxFetchResponseBytes, 0, 512 * 1024 * 1024),
    maxRpcResponseBytes: pickOptionalInt(c.maxRpcResponseBytes, 0, 512 * 1024 * 1024),
    maxStreamPollEvents: pickOptionalInt(c.maxStreamPollEvents, 1, 100000),
    maxStreamPollBytes: pickOptionalInt(c.maxStreamPollBytes, 0, 512 * 1024 * 1024),
  };
}

function isBrowserFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function stripQuotes(value) {
  return String(value || '').trim().replace(/^["']|["']$/g, '');
}

/**
 * Resolve a configured browser path or command name. Browser installers and
 * environment variables are inconsistent between machines; accept both an
 * absolute path and a command found through PATH.
 */
function resolveBrowserCommand(raw) {
  const original = String(raw || '').trim();
  if (!original) return '';
  const quoted = /^\s*"([^"]+)"/.exec(original) || /^\s*'([^']+)'/.exec(original);
  const value = quoted ? quoted[1] : stripQuotes(original);
  if (!value) return '';
  if (isBrowserFile(value)) return path.resolve(value);
  if (path.isAbsolute(value) || /[\\/]/.test(value)) return '';

  let names = [value];
  if (process.platform === 'win32' && !/\.exe$/i.test(value)) names = [value + '.exe', value];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    const cleanDir = stripQuotes(dir);
    if (!cleanDir) continue;
    for (const name of names) {
      const full = path.join(cleanDir, name);
      if (isBrowserFile(full)) return full;
    }
  }
  return '';
}

function lookLikeChromium(value) {
  const base = path.basename(String(value || '')).toLowerCase();
  return /(chrome|chromium|msedge|edge|brave|vivaldi|opera|arc|thorium)/.test(base);
}

function browserCandidates(configured) {
  const candidates = [];
  const seen = new Set();
  const add = (value) => {
    const resolved = resolveBrowserCommand(value);
    if (!resolved) return;
    let key = resolved;
    try { key = fs.realpathSync(resolved); } catch {}
    if (process.platform === 'win32') key = key.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(resolved);
  };

  if (configured) {
    const resolved = resolveBrowserCommand(configured);
    if (!resolved) throw new Error(`browserPath 不存在：${configured}`);
    add(resolved);
  }

  for (const name of ['DSH_PHONE_CAST_BROWSER', 'CHROME_PATH', 'EDGE_PATH', 'CHROMIUM_PATH']) {
    add(process.env[name] || '');
  }
  if (process.env.BROWSER) {
    const parts = process.platform === 'win32'
      ? [process.env.BROWSER]
      : String(process.env.BROWSER).split(path.delimiter);
    for (const part of parts) {
      if (lookLikeChromium(part)) add(part);
    }
  }

  const home = os.homedir();
  const addRootApps = (root) => {
    add(path.join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    add(path.join(root, 'Google Chrome Canary.app', 'Contents', 'MacOS', 'Google Chrome Canary'));
    add(path.join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    add(path.join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'));
    add(path.join(root, 'Microsoft Edge Beta.app', 'Contents', 'MacOS', 'Microsoft Edge Beta'));
    add(path.join(root, 'Microsoft Edge Dev.app', 'Contents', 'MacOS', 'Microsoft Edge Dev'));
    add(path.join(root, 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'));
    add(path.join(root, 'Vivaldi.app', 'Contents', 'MacOS', 'Vivaldi'));
    add(path.join(root, 'Opera.app', 'Contents', 'MacOS', 'Opera'));
    add(path.join(root, 'Arc.app', 'Contents', 'MacOS', 'Arc'));
    add(path.join(root, 'Thorium.app', 'Contents', 'MacOS', 'Thorium'));
  };

  if (process.platform === 'win32') {
    const roots = [
      process.env['ProgramFiles(x86)'],
      process.env.ProgramFiles,
      process.env.ProgramW6432,
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    for (const root of roots) {
      add(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      add(path.join(root, 'Microsoft', 'Edge Beta', 'Application', 'msedge.exe'));
      add(path.join(root, 'Microsoft', 'Edge Dev', 'Application', 'msedge.exe'));
      add(path.join(root, 'Microsoft', 'Edge SxS', 'Application', 'msedge.exe'));
      add(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      add(path.join(root, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'));
      add(path.join(root, 'Google', 'Chrome Dev', 'Application', 'chrome.exe'));
      add(path.join(root, 'Google', 'Chrome SxS', 'Application', 'chrome.exe'));
      add(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
      add(path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
      add(path.join(root, 'Vivaldi', 'Application', 'vivaldi.exe'));
      add(path.join(root, 'Opera', 'launcher.exe'));
      add(path.join(root, 'Opera', 'opera.exe'));
    }
    for (const name of ['msedge', 'chrome', 'chromium', 'brave', 'vivaldi', 'thorium']) add(name);
  } else if (process.platform === 'darwin') {
    addRootApps('/Applications');
    addRootApps(path.join(home, 'Applications'));
    for (const name of ['google-chrome', 'chromium', 'microsoft-edge', 'brave-browser', 'vivaldi', 'opera']) add(name);
  } else {
    for (const file of [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome-beta',
      '/usr/bin/google-chrome-unstable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-beta',
      '/usr/bin/microsoft-edge-dev',
      '/usr/lib/chromium/chromium',
      '/usr/lib64/chromium/chromium',
      '/usr/lib/chromium-browser/chromium-browser',
      '/opt/google/chrome/chrome',
      '/opt/microsoft/msedge/msedge',
      '/opt/microsoft/msedge-beta/msedge',
      '/opt/microsoft/msedge-dev/msedge',
      '/opt/brave.com/brave/brave',
      '/usr/bin/brave-browser',
      '/usr/bin/vivaldi',
      '/opt/vivaldi/vivaldi',
      '/usr/bin/opera',
      '/usr/bin/opera-stable',
      '/snap/bin/chromium',
      '/snap/bin/brave',
      '/snap/bin/vivaldi',
      '/var/lib/flatpak/exports/bin/org.chromium.Chromium',
      path.join(home, '.local/share/flatpak/exports/bin/org.chromium.Chromium'),
      '/usr/bin/thorium-browser',
    ]) add(file);
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
      'microsoft-edge', 'brave-browser', 'vivaldi', 'opera', 'thorium-browser']) add(name);
  }

  const playwrightRoots = process.platform === 'win32'
    ? [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright')]
    : process.platform === 'darwin'
      ? [path.join(home, 'Library', 'Caches', 'ms-playwright')]
      : [path.join(home, '.cache', 'ms-playwright')];
  for (const root of playwrightRoots.filter(Boolean)) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    entries
      .filter((entry) => entry.isDirectory() && /^chromium/.test(entry.name))
      .sort((a, b) => b.name.localeCompare(a.name))
      .forEach((entry) => {
        const dir = path.join(root, entry.name);
        if (process.platform === 'win32') {
          add(path.join(dir, 'chrome-win', 'chrome.exe'));
          add(path.join(dir, 'chrome-win64', 'chrome.exe'));
          add(path.join(dir, 'chrome-win', 'headless_shell.exe'));
        } else if (process.platform === 'darwin') {
          for (const part of ['chrome-mac', 'chrome-mac-arm64']) {
            add(path.join(dir, part, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
            add(path.join(dir, part, 'headless_shell'));
          }
        } else {
          for (const part of ['chrome-linux', 'chrome-linux64']) add(path.join(dir, part, 'chrome'));
          add(path.join(dir, 'chrome-linux', 'headless_shell'));
        }
      });
  }
  return candidates;
}

function findBrowser(configured) {
  const candidates = browserCandidates(configured);
  if (candidates.length) return candidates[0];
  throw new Error(
    '找不到 Chromium 内核浏览器（Edge/Chrome/Chromium 等）；请在插件 config 设置 browserPath，' +
    '或设置环境变量 CHROME_PATH / EDGE_PATH / DSH_PHONE_CAST_BROWSER',
  );
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

function removeDirLater(dir) {
  if (!dir) return;
  setTimeout(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }, 800);
}

/**
 * A single headless browser page with a minimal CDP client.
 */
export class HeadlessPage {
  constructor(options) {
    this.options = options;
    this.width = options.width;
    this.height = options.height;
    this.deviceScaleFactor = Math.max(1, Math.min(3, Math.trunc(Number(options.deviceScaleFactor)) || 1));
    this.quality = options.jpegQuality;
    this.settleMs = options.settleMs;
    this.alive = false;
    this.child = null;
    this.ws = null;
    this.userDataDir = '';
    this.desktopMark = options.desktopMark !== false;
    this.nextId = 1;
    this.pending = new Map();
    this.seq = 0;
    this.lastError = '';
  }

  get pixelWidth() {
    return this.width * this.deviceScaleFactor;
  }

  get pixelHeight() {
    return this.height * this.deviceScaleFactor;
  }

  async setViewport(width, height, deviceScaleFactor) {
    const w = Math.trunc(Number(width));
    const h = Math.trunc(Number(height));
    const dsf = Math.trunc(Number(deviceScaleFactor));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 320 || h < 320 || w > 2560 || h > 2560) return false;
    const scale = Number.isFinite(dsf) && dsf >= 1 && dsf <= 3 ? dsf : this.deviceScaleFactor;
    if (w === this.width && h === this.height && scale === this.deviceScaleFactor) return false;
    this.width = w;
    this.height = h;
    this.deviceScaleFactor = scale;
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: this.width,
      height: this.height,
      deviceScaleFactor: this.deviceScaleFactor,
      mobile: false,
      screenWidth: this.width,
      screenHeight: this.height,
    });
    return true;
  }

  async start(authUrl) {
    const executable = findBrowser(this.options.browserPath);
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phone-cast-'));
    this.userDataDir = userDataDir;
    const args = [
      // Generic --headless works on old and new Chromium. --headless=new is
      // rejected or ignored by some older Edge/Chrome builds that still make
      // perfectly good CDP targets.
      '--headless',
      '--disable-gpu',
      '--hide-scrollbars',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-features=Translate,MediaRouter',
      '--remote-debugging-port=0',
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${this.width},${this.height}`,
      'about:blank',
    ];
    // Containers and root sessions often cannot use Chromium's setuid sandbox
    // or a small /dev/shm. These flags do not change what the page renders.
    if (process.platform !== 'win32') args.push('--disable-dev-shm-usage');
    const rootUser = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0;
    if (rootUser || String(process.env.DSH_PHONE_CAST_NO_SANDBOX || '') === '1') args.push('--no-sandbox');
    let stderr = '';
    const child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.once('exit', (code, signal) => {
      this.alive = false;
      this.lastError = `headless browser exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`;
      this.rejectPending(new Error(this.lastError));
    });
    child.once('error', (error) => {
      this.alive = false;
      this.lastError = `headless browser failed: ${error.message}`;
      this.rejectPending(error);
    });

    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 250; i++) {
      if (child.exitCode !== null) {
        throw new Error(`headless browser exited before CDP was ready${stderr ? `: ${stderr.slice(-600)}` : ''}`);
      }
      if (fs.existsSync(portFile)) {
        const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (lines[0] && Number(lines[0])) {
          port = Number(lines[0]);
          break;
        }
      }
      await sleep(100);
    }
    if (!port) {
      throw new Error(`headless browser did not expose CDP${stderr ? `: ${stderr.slice(-600)}` : ''}`);
    }

    let targets = [];
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      targets = await response.json();
    } catch (error) {
      throw new Error(`cannot read CDP target list: ${error.message}`);
    }
    let target = Array.isArray(targets) ? targets.find((item) => item.type === 'page') : undefined;
    if (!target) {
      const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      target = await response.json();
    }
    if (!target?.webSocketDebuggerUrl) throw new Error('CDP page target has no webSocketDebuggerUrl');

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket open timeout')), 15000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(`CDP websocket error: ${event?.message || 'unknown'}`));
      }, { once: true });
    });
    ws.addEventListener('message', (event) => this.onMessage(event));
    ws.addEventListener('close', () => {
      this.alive = false;
      this.lastError = 'CDP websocket closed';
      this.rejectPending(new Error(this.lastError));
    });
    ws.addEventListener('error', () => {
      this.lastError = 'CDP websocket error';
    });

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    if (this.desktopMark) {
      // Must be installed before the page navigation so desktop-only client
      // plugins see it during their boot-time registration.
      await this.send('Page.addScriptToEvaluateOnNewDocument', { source: DESKTOP_MARK_SCRIPT });
    }
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: this.width,
      height: this.height,
      deviceScaleFactor: this.deviceScaleFactor,
      mobile: false,
      screenWidth: this.width,
      screenHeight: this.height,
    });
    this.alive = true;
    await this.goto(authUrl);
  }

  onMessage(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject, timer } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (timer) clearTimeout(timer);
      if (message.error) reject(new Error(message.error.message || 'CDP command failed'));
      else resolve(message.result || {});
      return;
    }
    if (message.method === 'Inspector.targetCrashed') {
      this.alive = false;
      this.lastError = 'page target crashed';
    }
  }

  rejectPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      if (timer) clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP websocket is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evalJs(expression, awaitPromise = false) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: awaitPromise === true,
    });
    return result?.result?.value;
  }

  async waitReady(timeoutMs = 30000) {
    const started = Date.now();
    let last = null;
    while (Date.now() - started < timeoutMs) {
      try {
        const info = await this.evalJs(`(() => {
          const b = document.body;
          return {
            state: document.readyState,
            text: b ? (b.innerText || '').trim().length : 0,
            title: document.title || '',
            url: location.href,
          };
        })()`);
        last = info;
        if (info && info.state === 'complete' && (info.text > 18 || info.url === 'about:blank')) break;
      } catch {
        // The execution context can disappear during a redirect; retry.
      }
      await sleep(100);
    }
    // DSH renders its boot shell after document ready; give the client layer
    // a short, bounded chance to connect to the Host before the first frame.
    await sleep(900);
    return last;
  }

  async goto(url) {
    await this.send('Page.navigate', { url }, 20000);
    await this.waitReady();
  }

  async reload() {
    await this.send('Page.reload', { ignoreCache: false }, 20000);
    await this.waitReady();
  }

  async screenshot() {
    const result = await this.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: this.quality,
      fromSurface: true,
      captureBeyondViewport: false,
    }, 15000);
    return Buffer.from(String(result.data || ''), 'base64');
  }

  async tap(nx, ny) {
    const x = Math.max(0, Math.min(1, Number(nx))) * this.width;
    const y = Math.max(0, Math.min(1, Number(ny))) * this.height;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
    });
  }

  async scroll(nx, ny, dx, dy) {
    const x = Math.max(0, Math.min(1, Number(nx))) * this.width;
    const y = Math.max(0, Math.min(1, Number(ny))) * this.height;
    const deltaX = (Number.isFinite(Number(dx)) ? Number(dx) : 0) * this.width * 1.6;
    const deltaY = (Number.isFinite(Number(dy)) ? Number(dy) : 0) * this.height * 1.6;
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    });
  }

  async insertText(text, submit = false) {
    const value = String(text == null ? '' : text).slice(0, 4000);
    if (!value) return;
    // If the phone's native composer sends text but the remote page has no
    // focused field, use the DSH chat composer. textarea/input fields the
    // user tapped beforehand are preserved; only a chat composer gets the
    // final Enter for a chat-style "send".
    const target = await this.evalJs(`(() => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
      };
      const editable = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        if (el.isContentEditable) return true;
        if (el.tagName === 'TEXTAREA') return true;
        if (el.tagName === 'INPUT') {
          return ['text', 'search', 'url', 'tel', 'email', 'password'].includes(String(el.type || 'text').toLowerCase());
        }
        return false;
      };
      const chatComposer = (el) => {
        if (!el || !el.isContentEditable) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 18) return false;
        const role = String(el.getAttribute('role') || '').toLowerCase();
        const aria = String(el.getAttribute('aria-label') || '');
        return (role === 'textbox' || aria) && r.bottom > innerHeight * 0.45;
      };
      const active = document.activeElement;
      if (editable(active) && visible(active)) return { ok: true, chat: chatComposer(active) };
      const composer = Array.from(document.querySelectorAll('[contenteditable]'))
        .filter((el) => visible(el) && editable(el) && chatComposer(el))
        .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
      if (composer) {
        composer.focus();
        return { ok: true, chat: true };
      }
      return { ok: false, chat: false };
    })()`);
    if (!target || target.ok !== true) {
      throw new Error('当前 DSH 页面没有可输入的文本框；请先点一下投射画面里的输入框');
    }
    await this.send('Input.insertText', { text: value });
    if (submit === true && target.chat === true) await this.pressKey('Enter');
  }

  async pressKey(key) {
    const info = KEY_CODES.get(key);
    if (!info) throw new Error(`unsupported key: ${key}`);
    const base = {
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
    };
    const down = { ...base, type: 'rawKeyDown' };
    if (info.text) down.text = info.text;
    await this.send('Input.dispatchKeyEvent', down);
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  async control(name) {
    const key = String(name || '').trim().toLowerCase();
    const spec = CONTROL_SPEC[key];
    if (!spec) throw new Error(`unsupported page control: ${name}`);
    const expression = `(async () => {
      const spec = ${JSON.stringify(spec)};
      const openLabels = ${JSON.stringify(OPEN_SIDEBAR_LABELS)};
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const all = () => Array.from(document.querySelectorAll('button,[role="button"],a'));
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1 && r.right > 0 && r.left < innerWidth;
      };
      const matching = (el, labels) => {
        const aria = String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const text = String(el.innerText || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        return labels.some((label) => {
          const q = String(label).toLowerCase();
          // Sidebar labels are exact; prefix matching would mistake content
          // buttons such as "插件说明" or "查看 用量统计" for sidebar rows.
          return aria === q || text === q;
        });
      };
      const findLabel = (labels) => all().find((el) => visible(el) && matching(el, labels));
      const panelRows = () => all().filter((el) => visible(el) && /panelRow/.test(String(el.className || '')));
      const navRoot = () => {
        const rows = panelRows();
        if (!rows.length) return null;
        let node = rows[0].parentElement;
        while (node && node !== document.body) {
          if (node.querySelectorAll('button[class*="panelRow"]').length >= 3) return node;
          node = node.parentElement;
        }
        return null;
      };
      // Do not include "更多" in this check: plugin-manager/content pages have
      // their own visible More button and would otherwise look like an open
      // sidebar, making the target row impossible to find.
      const sidebarOpen = () => panelRows().length >= 3 ||
        ['插件', 'Plugins', '自动化任务', 'Automations', 'Automation tasks']
          .some((label) => !!findLabel([label]));
      const openSidebar = async () => {
        if (sidebarOpen()) return true;
        let opener = findLabel(openLabels);
        if (!opener) {
          opener = all().find((el) => visible(el) &&
            /sidebar|侧边栏|侧栏/i.test(String(el.getAttribute('aria-label') || '')));
        }
        if (!opener) return false;
        opener.click();
        for (let i = 0; i < 10; i += 1) {
          await wait(150);
          if (sidebarOpen()) return true;
        }
        return sidebarOpen();
      };
      try {
        if (spec.kind === 'sidebar') return { ok: await openSidebar() };
        if (!(await openSidebar())) return { ok: false, reason: 'no-sidebar' };
        let target = spec.index >= 0 ? panelRows()[spec.index] : null;
        if (!target) {
          const root = navRoot();
          const scope = root ? Array.from(root.querySelectorAll('button,[role="button"],a')) : all();
          target = scope.find((el) => visible(el) && matching(el, spec.labels)) || null;
        }
        if (!target) target = findLabel(spec.labels);
        if (!target) return { ok: false, reason: 'missing' };
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
        target.click();
        await wait(180);
        return { ok: true, control: ${JSON.stringify(key)} };
      } catch (error) {
        return { ok: false, reason: String((error && error.message) || error) };
      }
    })()`;
    const result = await this.evalJs(expression, true);
    if (!result || result.ok !== true) {
      const title = spec.title || key;
      if (result && result.reason === 'no-sidebar') {
        throw new Error('DSH 页面没有找到可展开的侧边栏（可能是 DSH UI 版本不同）');
      }
      if (result && result.reason === 'missing') {
        throw new Error(`DSH 页面没有找到“${title}”入口（可能对应插件未启用或 UI 版本/语言不支持）`);
      }
      throw new Error(`DSH 页面操作失败（${title}）：${result && result.reason ? result.reason : 'unknown'}`);
    }
  }

  async meta() {
    try {
      return await this.evalJs(`(() => {
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0
            && r.left < innerWidth && r.top < innerHeight;
        };
        const toggle = document.querySelector('button[data-sidebar-toggle]');
        return {
          title: document.title || '',
          url: location.href,
          sidebarOpen: !!(toggle && visible(toggle)) && innerWidth <= 900
        };
      })()`) || { title: '', url: '', sidebarOpen: false };
    } catch {
      return { title: '', url: '', sidebarOpen: false };
    }
  }

  async close() {
    this.alive = false;
    this.rejectPending(new Error('headless page closed'));
    try { this.ws?.close(); } catch {}
    killTree(this.child);
    this.ws = null;
    this.child = null;
    removeDirLater(this.userDataDir);
  }
}

/**
 * Owns the loopback HTTP endpoint and the lazily started browser session.
 */
export class ProjectionService {
  constructor(ctx, rawConfig) {
    this.ctx = ctx;
    this.config = normalizeConfig(rawConfig);
    // Fail closed: every local HTTP request must carry a Bearer token. When
    // authToken is not explicitly configured, persist a random per-user token
    // so local clients can authenticate without a user-typed password.
    this.auth = ensureLocalAuth({
      authToken: this.config.authToken,
      authTokenFile: this.config.authTokenFile,
    });
    this.config.authToken = this.auth.token;
    this.p2pPageToken = crypto.randomBytes(24).toString('hex');
    this.webTunnel = new WebTunnelManager({
      getLaunchUrl: () => this.pageUrl(),
      localFirst: this.config.localFirst !== false,
      maxFetchRequestBytes: this.config.maxFetchRequestBytes,
      maxFetchResponseBytes: this.config.maxFetchResponseBytes,
      maxRpcResponseBytes: this.config.maxRpcResponseBytes,
      maxStreamPollEvents: this.config.maxStreamPollEvents,
      maxStreamPollBytes: this.config.maxStreamPollBytes,
    });
    this.localWebTunnel = new WebTunnelManager({
      // 本机直连只读数据源：供同机同步端首次落盘/刷新本地缓存（不经 P2P 转发）。
      getLaunchUrl: () => this.pageUrl(),
      localFirst: false,
      allowWrites: false,
      allowSettingsWrites: false,
      allowCommandExecution: false,
      allowEventAnswers: false,
      allowUploads: false,
      maxFetchRequestBytes: 16 * 1024 * 1024,
      maxFetchResponseBytes: 128 * 1024 * 1024,
      maxRpcResponseBytes: 128 * 1024 * 1024,
      maxStreamPollBytes: 64 * 1024 * 1024,
      maxStreamPollEvents: 10000,
    });
    this.info = new InfoService(ctx, this.config, { webTunnel: this.webTunnel });
    this.loaderLink = new LoaderLink({
      hubPort: this.config.loaderHubPort,
      probeMs: this.config.loaderProbeMs,
      model: this.config.model,
    });
    this.server = null;
    this.page = null;
    this.startPromise = null;
    this.disposed = false;
    this.queue = Promise.resolve();
    this.seq = 0;
    this.lastFrameBase64 = '';
    this.lastFrameHash = '';
    this.lastFrameAt = 0;
    this.lastError = '';
    this.lastSyncAt = 0;
  }

  endpoint() {
    return `http://127.0.0.1:${this.config.port}/v1`;
  }

  async start() {
    if (this.disposed) throw new Error('projection service is disposed');
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.lastError = error?.message || String(error);
        this.writeError(res, 500, this.lastError, 'internal_error');
      });
    });
    this.server = server;
    server.on('clientError', (error, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
    });
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      // The loader lives on this machine. Never expose the projection endpoint
      // on a routable interface; the P2P link is the only network path.
      server.listen(this.config.port, '127.0.0.1');
    });
    this.loaderLink.start();
    this.p2pEndpoint = new DshP2PEndpoint(this, this.config);
    this.p2pEndpoint.start();
    const authDetail = this.auth.source === 'config'
      ? 'config authToken'
      : `${this.auth.source} token file ${this.auth.tokenFile}`;
    console.log(`[dsh-phone-cast] listening on http://127.0.0.1:${this.config.port}/v1 (model: ${this.config.model}, viewport: ${this.config.width}x${this.config.height}@${this.config.deviceScaleFactor}x, auth: Bearer required, ${authDetail})`);
  }

  async dispose() {
    this.disposed = true;
    this.loaderLink.stop();
    this.p2pEndpoint?.dispose();
    this.p2pEndpoint = null;
    try { this.server?.closeAllConnections?.(); } catch {}
    try { this.server?.close(); } catch {}
    this.server = null;
    const page = this.page;
    this.page = null;
    if (page) await page.close().catch(() => {});
    await this.webTunnel.dispose().catch(() => {});
    await this.localWebTunnel.dispose().catch(() => {});
  }

  checkAuth(req) {
    const presented = extractBearer(req);
    return !!presented && safeTokenEqual(presented, this.config.authToken);
  }

  entryUrl(advertised) {
    try {
      let webServer;
      try {
        if (typeof this.ctx?.get === 'function') webServer = this.ctx.get('webServer');
      } catch {}
      if (!webServer) {
        try { webServer = this.ctx?.webServer; } catch {}
      }
      if (!webServer || typeof this.ctx?.emit !== 'function') return '';
      const entries = [];
      this.ctx.emit(webServer, 'webserver/entry-url', advertised, entries);
      const root = new URL(advertised);
      const hit = entries.find((entry) => {
        try {
          const url = new URL(entry?.url);
          return url.origin === root.origin && url.pathname === root.pathname;
        } catch {
          return false;
        }
      });
      return hit && typeof hit.url === 'string' ? hit.url : '';
    } catch {
      return '';
    }
  }

  pageUrl() {
    const getService = (name) => {
      try {
        if (typeof this.ctx?.get === 'function') {
          const found = this.ctx.get(name);
          if (found) return found;
        }
      } catch {}
      try {
        return this.ctx?.[name] || undefined;
      } catch {
        return undefined;
      }
    };
    const webApp = getService('webApp');
    const connection = getService('connection');
    const advertised = this.config.webUrl || (
      webApp && typeof webApp.getAdvertisedUrl === 'function'
        ? webApp.getAdvertisedUrl()
        : ''
    ) || String(process.env.DSH_WEB_URL || '').trim();
    if (!advertised) {
      throw new Error('DSH Web GUI 地址不可用；请先启动 DSH Web GUI，或在插件 config.webUrl 指定地址');
    }
    if (connection && typeof connection.authenticatedUrl === 'function') {
      const url = connection.authenticatedUrl(advertised);
      if (url) return url;
    }
    const entryUrl = this.entryUrl(advertised);
    if (entryUrl) return entryUrl;
    throw new Error('DSH 无法生成登录地址：connection.authenticatedUrl 不可用，且 webServer entry-url 未返回登录地址');
  }

  async ensurePage() {
    if (this.disposed) throw new Error('projection service is disposed');
    if (this.page?.alive) return this.page;
    if (this.startPromise) return await this.startPromise;
    const previous = this.page;
    this.page = null;
    if (previous) await previous.close().catch(() => {});
    this.startPromise = (async () => {
      const page = new HeadlessPage({
        width: this.config.width,
        height: this.config.height,
        deviceScaleFactor: this.config.deviceScaleFactor,
        jpegQuality: this.config.jpegQuality,
        settleMs: this.config.settleMs,
        browserPath: this.config.browserPath,
        desktopMark: this.config.desktopMark,
      });
      const url = this.pageUrl();
      try {
        await page.start(url);
      } catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
      this.lastFrameBase64 = '';
      this.lastFrameHash = '';
      this.lastFrameAt = 0;
      this.page = page;
      return page;
    })();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async handle(req, res) {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    if (!isLoopbackHost(req.headers.host)) {
      this.writeJson(res, 403, { error: { message: 'invalid host', type: 'dsh_phone_cast_error', code: 'forbidden_host' } });
      return;
    }
    if (this.p2pEndpoint && url.pathname.startsWith('/p2p/')) {
      await this.p2pEndpoint.handleHttp(req, res, url);
      return;
    }
    if (!this.checkAuth(req)) {
      res.setHeader('www-authenticate', 'Bearer realm="dsh-phone-cast"');
      this.writeJson(res, 401, { error: { message: 'unauthorized', type: 'dsh_phone_cast_error', code: 'unauthorized' } });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      await this.handleHealth(res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      this.writeJson(res, 200, {
        object: 'list',
        data: [{
          id: this.config.model,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'deepseek-harness',
        }],
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      await this.handleChat(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/local/info') {
      await this.handleLocalInfo(req, res);
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/v1/loader' || url.pathname === '/loader')) {
      this.writeJson(res, 200, { ok: true, loader: this.loaderLink.status() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/loader/register') {
      let body;
      try {
        body = await this.readJsonBody(req, 32 * 1024);
      } catch (error) {
        this.writeError(res, error.status || 400, error.message, 'bad_request');
        return;
      }
      const data = this.loaderLink.register(body, req.socket?.remoteAddress || '');
      this.writeJson(res, 200, {
        ok: true,
        receivedAt: new Date().toISOString(),
        registration: data,
        loader: this.loaderLink.status(),
      });
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/v1')) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('dsh-phone-cast: loopback projection endpoint. Use the DSH phone app through 模型装载器.\n');
      return;
    }
    this.writeJson(res, 404, { error: { message: 'not found', type: 'dsh_phone_cast_error', code: 'not_found' } });
  }

  async handleHealth(res) {
    const page = this.page;
    this.writeJson(res, 200, {
      ok: true,
      service: 'dsh-phone-cast',
      model: this.config.model,
      endpoint: this.endpoint(),
      auth: { required: true, source: this.auth.source },
      info: { protocol: INFO_PROTOCOL, actions: INFO_ACTIONS.slice() },
      projection: true,
      viewport: {
        width: this.config.width,
        height: this.config.height,
        deviceScaleFactor: this.config.deviceScaleFactor,
        pixelWidth: this.config.width * this.config.deviceScaleFactor,
        pixelHeight: this.config.height * this.config.deviceScaleFactor,
      },
      browser: {
        alive: !!page?.alive,
        starting: !!this.startPromise,
        lastError: page?.lastError || this.lastError || '',
      },
      lastSyncAt: this.lastSyncAt || null,
      loader: this.loaderLink.status(),
      execHost: this.syncExecHost ? this.syncExecHost.status() : null,
      p2p: this.p2pEndpoint ? this.p2pEndpoint.status() : null,
    });
  }

  async readJsonBody(req, limit = 64 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('request body too large'), { status: 413 });
      chunks.push(Buffer.from(chunk));
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw Object.assign(new Error('request body is not valid JSON'), { status: 400 });
    }
  }

  extractCommand(body) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!message || message.role !== 'user') continue;
      const content = typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('')
          : '';
      try {
        const value = JSON.parse(content);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      } catch {
        // The 模型装载器 also accepts normal chat; only JSON commands are ours.
      }
    }
    return null;
  }

  async handleLocalInfo(req, res) {
    const remote = String(req.socket?.remoteAddress || '');
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!loopback) {
      this.writeJson(res, 403, { error: { message: 'loopback only', type: 'dsh_phone_cast_error', code: 'loopback_only' } });
      return;
    }
    let command;
    try {
      command = await this.readJsonBody(req, 8 * 1024 * 1024);
    } catch (error) {
      this.writeError(res, error.status || 400, error.message, 'bad_request');
      return;
    }
    if (!command || typeof command !== 'object' || command.op !== 'info') {
      this.writeError(res, 400, 'body must be an info command with op:"info"', 'not_an_info_command');
      return;
    }
    try {
      const result = await this.localWebTunnel.handle(command);
      this.writeJson(res, 200, result);
    } catch (error) {
      this.writeError(res, error.status || 500, error.message || String(error), error.code || 'local_info_error');
    }
  }

  async handleChat(req, res) {
    let body;
    try {
      body = await this.readJsonBody(req);
    } catch (error) {
      this.writeError(res, error.status || 400, error.message, 'bad_request');
      return;
    }
    const command = this.extractCommand(body);
    if (!command) {
      this.writeError(res, 400,
        '这不是聊天模型：请通过 DSH 预设界面或投射客户端的 JSON 命令调用 dsh-screen。', 'not_a_chat_model');
      return;
    }
    const stream = body.stream === true;
    const infoMode = command.op === 'info';
    try {
      const result = infoMode ? await this.info.handle(command) : await this.sync(command);
      const content = JSON.stringify(result);
      const id = `chatcmpl-dsh-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);
      const model = String(body.model || this.config.model);
      if (stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'close',
        });
        const piece = (delta, finish) => `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish ?? null }],
        })}\n\n`;
        res.write(piece({ role: 'assistant', content }));
        res.write(piece({}, 'stop'));
        res.end('data: [DONE]\n\n');
      } else {
        this.writeJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
      }
      this.lastError = '';
    } catch (error) {
      this.lastError = error?.message || String(error);
      this.writeError(res, error?.status || 502, this.lastError, error?.type || 'projection_failed');
    }
  }

  normalizeInputs(command) {
    const inputs = [];
    if (Array.isArray(command?.inputs)) inputs.push(...command.inputs);
    if (typeof command?.t === 'string') inputs.push(command);
    if (typeof command?.op === 'string' && command.op !== 'sync') inputs.push(command);
    return inputs.slice(0, 32);
  }

  sync(command) {
    // Serialize browser work. An overlapping poll should wait for the prior
    // frame rather than drive a second CDP command sequence concurrently.
    const run = () => this.syncInner(command);
    const next = this.queue.then(run, run);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  async syncInner(command) {
    if (command.v != null && Number(command.v) !== 1) {
      throw new Error(`unsupported command version: ${command.v}`);
    }
    const page = await this.ensurePage();
    if (command?.viewport && typeof command.viewport === 'object') {
      const changed = await page.setViewport(command.viewport.width, command.viewport.height, command.viewport.deviceScaleFactor);
      if (changed) await sleep(150);
    }
    const inputs = this.normalizeInputs(command);
    for (const input of inputs) {
      await this.applyInput(page, input);
    }
    if (inputs.length && this.config.settleMs) await sleep(this.config.settleMs);
    const frame = await page.screenshot();
    const hash = crypto.createHash('sha256').update(frame).digest('hex');
    const changed = hash !== this.lastFrameHash;
    const force = command.force === true || !this.lastFrameBase64;
    const shouldSend = force || changed;
    this.seq += 1;
    this.lastSyncAt = Date.now();
    if (shouldSend) {
      this.lastFrameBase64 = frame.toString('base64');
      this.lastFrameHash = hash;
      this.lastFrameAt = Date.now();
    }
    const meta = await page.meta();
    return {
      v: 1,
      ok: true,
      w: page.pixelWidth,
      h: page.pixelHeight,
      seq: this.seq,
      changed,
      frame: shouldSend ? this.lastFrameBase64 : null,
      title: meta?.title || '',
      url: meta?.url || '',
      sidebarOpen: meta?.sidebarOpen === true,
      ts: Date.now(),
    };
  }

  async applyInput(page, input) {
    if (!input || typeof input !== 'object') throw new Error('invalid input event');
    const type = String(input.t || input.type || '');
    if (type === 'tap') {
      const x = Number(input.x);
      const y = Number(input.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
        throw new Error('tap coordinates must be normalized 0..1');
      }
      await page.tap(x, y);
      return;
    }
    if (type === 'scroll') {
      const x = Number.isFinite(Number(input.x)) ? Number(input.x) : 0.5;
      const y = Number.isFinite(Number(input.y)) ? Number(input.y) : 0.5;
      const dx = Math.max(-5, Math.min(5, Number(input.dx) || 0));
      const dy = Math.max(-5, Math.min(5, Number(input.dy) || 0));
      await page.scroll(x, y, dx, dy);
      return;
    }
    if (type === 'text') {
      await page.insertText(input.text, input.submit === true);
      return;
    }
    if (type === 'key') {
      await page.pressKey(String(input.key || ''));
      return;
    }
    if (type === 'reload') {
      await page.reload();
      return;
    }
    if (type === 'control') {
      await page.control(input.name);
      return;
    }
    throw new Error(`unsupported input type: ${type || '(empty)'}`);
  }

  writeJson(res, status, value) {
    if (res.writableEnded) return;
    const body = Buffer.from(JSON.stringify(value), 'utf8');
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    });
    res.end(body);
  }

  writeError(res, status, message, code) {
    this.writeJson(res, status, {
      error: {
        message: String(message || 'error'),
        type: 'dsh_phone_cast_error',
        code: code || 'error',
      },
    });
  }
}
