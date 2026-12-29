/**
 * Default-deny local authentication for the loopback control endpoint.
 *
 * The plugin never serves the DSH control interface without a token:
 *  - an explicit config.authToken is used as-is (never written to disk);
 *  - otherwise a random token is persisted in a per-user file so local clients
 *    (sync client / loader) can attach Bearer auth without asking the owner to
 *    type a password.
 *
 * The token file is written with user-only permissions where the platform
 * supports POSIX mode bits. It is never exposed by an HTTP endpoint.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TOKEN_FILENAME = 'dsh-phone-cast.token';

const FILE_TOKEN_RE = /^[A-Za-z0-9._~-]{16,256}$/;
const MAX_TOKEN_FILE_BYTES = 4096;

function appDataDir() {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'DiyGoSync');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'DiyGoSync');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'diygo-sync');
}

export function resolveTokenFile(explicit) {
  const configured = String(explicit || '').trim()
    || String(process.env.DSH_PHONE_CAST_TOKEN_FILE || '').trim();
  return configured ? path.resolve(configured) : path.join(appDataDir(), TOKEN_FILENAME);
}

function validFileToken(value) {
  return typeof value === 'string' && FILE_TOKEN_RE.test(value);
}

function readTokenFile(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`token file is not a regular file: ${file}`);
  }
  if (stat.size > MAX_TOKEN_FILE_BYTES) return '';
  const value = fs.readFileSync(file, 'utf8').trim();
  return validFileToken(value) ? value : '';
}

function writeTokenFile(file, token) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      // Windows can refuse rename over an existing file; only replace a
      // non-symlink regular file that we already decided to regenerate.
      if (process.platform !== 'win32') throw error;
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw error;
        fs.unlinkSync(file);
      } catch (inner) {
        if (inner?.code !== 'ENOENT') throw inner;
      }
      fs.renameSync(tmp, file);
    }
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

/**
 * Resolve the effective bearer token. Always returns a non-empty token or
 * throws; there is deliberately no "empty token = open access" path.
 *
 * @param {{authToken?: string, authTokenFile?: string}} config
 * @returns {{token: string, source: 'config'|'file'|'generated', tokenFile: string}}
 */
export function ensureLocalAuth(config = {}) {
  const explicit = String(config?.authToken ?? '').trim();
  if (explicit) {
    return { token: explicit, source: 'config', tokenFile: '' };
  }
  const tokenFile = resolveTokenFile(config?.authTokenFile);
  const existing = readTokenFile(tokenFile);
  if (existing) {
    return { token: existing, source: 'file', tokenFile };
  }
  const token = crypto.randomBytes(32).toString('hex');
  writeTokenFile(tokenFile, token);
  const persisted = readTokenFile(tokenFile);
  if (!persisted || !safeTokenEqual(persisted, token)) {
    throw new Error(`failed to persist local auth token at ${tokenFile}`);
  }
  return { token, source: 'generated', tokenFile };
}

export function safeTokenEqual(left, right) {
  const expected = String(right ?? '');
  if (!expected) return false;
  const a = crypto.createHash('sha256').update(String(left ?? ''), 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function extractBearer(req) {
  const raw = String(req?.headers?.authorization ?? '').trim();
  if (!raw) return '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw);
  return match ? match[1] : '';
}

function normalizeHost(raw) {
  let host = String(raw || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) return host.slice(1, end);
  }
  const colon = host.lastIndexOf(':');
  if (colon > 0 && host.indexOf(':') === colon) host = host.slice(0, colon);
  return host;
}

export function isLoopbackHost(hostHeader) {
  const host = normalizeHost(hostHeader);
  return host === '127.0.0.1'
    || host === 'localhost'
    || host === '::1'
    || host === '::ffff:127.0.0.1';
}

export function isLoopbackAddress(address) {
  const value = String(address || '').trim().toLowerCase();
  return value === '127.0.0.1'
    || value === '::1'
    || value === '::ffff:127.0.0.1';
}
