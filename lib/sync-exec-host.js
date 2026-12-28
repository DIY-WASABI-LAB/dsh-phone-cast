/**
 * Registers the local DIY-GO Windows sync client as an execution host.
 *
 * The sync client exposes a loopback TCP gateway that authenticates one line
 * (`DIYGO-EXTHOST/1 <token>\n`) and then forwards raw bytes to the original
 * DSH `dsh-exec-host` daemon stdio protocol. This provider only discovers the
 * descriptor, opens authenticated byte channels and lets the original
 * `execHosts` registry / exec-host policy handle routing, UI and execution.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PROTOCOL = 'tcp-line-auth+raw-dsh-exec-host-v1';

function defaultAgentPath() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'DiyGoSync', 'exec-host-agent.json');
}

function positivePort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true; // descriptor has no pid: cannot judge
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function parseDescriptor(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const hostId = String(data.hostId || '').trim();
  const port = positivePort(data.port);
  const token = String(data.token || '').trim();
  if (
    Number(data.schema) !== 1 ||
    data.service !== 'diygo-sync-exec-host' ||
    data.protocol !== PROTOCOL ||
    data.daemonAvailable !== true ||
    !hostId ||
    !port ||
    !token
  ) {
    return null;
  }
  return {
    hostId,
    displayName: String(data.displayName || hostId).trim() || hostId,
    port,
    token,
    pid: Number.isInteger(Number(data.pid)) && Number(data.pid) > 0 ? Number(data.pid) : 0,
    version: String(data.version || ''),
    startedAt: String(data.startedAt || ''),
    cwd: String(data.cwd || '').trim(),
    platform: String(data.platform || '').trim(),
  };
}

class SyncExecHostTransport {
  constructor(descriptor) {
    this.descriptor = descriptor;
  }

  open(context = {}) {
    const { signal, progress } = context;
    const descriptor = this.descriptor;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    progress?.stage?.('connect');
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: descriptor.port });
      socket.setNoDelay(true);
      let settled = false;

      const cleanupOpen = () => {
        signal?.removeEventListener?.('abort', onAbort);
        socket.removeListener('connect', onConnect);
        socket.removeListener('error', onOpenError);
        socket.removeListener('timeout', onTimeout);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanupOpen();
        socket.destroy();
        reject(error);
      };
      const onAbort = () => fail(abortError(signal));
      const onTimeout = () => fail(new Error('Timed out connecting to the sync execution host'));
      const onOpenError = (error) => fail(error instanceof Error ? error : new Error(String(error)));
      const onConnect = () => {
        if (settled) return;
        if (signal?.aborted) return fail(abortError(signal));
        settled = true;
        cleanupOpen();
        socket.setTimeout(0);

        let endedResolve;
        const ended = new Promise((resolveEnded) => { endedResolve = resolveEnded; });
        let closed = false;
        let closeError = null;
        const settleEnded = (error) => {
          if (endedResolve) {
            endedResolve(error instanceof Error ? error : new Error(String(error || 'Execution host channel closed')));
            endedResolve = null;
          }
        };
        const onClose = () => {
          closed = true;
          settleEnded(closeError || new Error('Execution host channel closed'));
        };
        const onSocketError = (error) => {
          closeError = error instanceof Error ? error : new Error(String(error));
        };
        socket.once('close', onClose);
        socket.on('error', onSocketError);

        progress?.stage?.('start');
        try {
          socket.write(`DIYGO-EXTHOST/1 ${descriptor.token}\n`);
        } catch (error) {
          socket.destroy();
          settleEnded(error);
          reject(error);
          return;
        }

        resolve({
          input: socket,
          output: socket,
          security: { kind: 'authenticated-transport' },
          ended,
          close() {
            if (!closed) socket.destroy();
            settleEnded(closeError || new Error('Execution host channel closed'));
          },
        });
      };

      socket.setTimeout(10000);
      socket.once('connect', onConnect);
      socket.once('error', onOpenError);
      socket.once('timeout', onTimeout);
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }
}

export class SyncExecHostProvider {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.agentPath = String(config.execHostAgentPath || '').trim() || defaultAgentPath();
    this.pollMs = Math.max(200, Number(config.execHostPollMs) || 2000);
    const ttlSec = Number(config.execHostOfflineTtlSec ?? config.execHostOfflineTtlSeconds ?? 60);
    this.offlineTtlMs = Math.max(1000, (Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : 60) * 1000);
    this.timer = null;
    this.disposed = false;
    this.registered = null; // { handle, disposer, fingerprint }
    this.lastError = '';
    this.lastAgent = null;
    this.descriptor = null;
    this.probe = null;
    this.probeTimer = null;
    this.monitorTimer = null;
    this.probeInFlight = false;
    this.execRunner = null;
    this.probeIntervalMs = Math.max(3000, Number(config.execHostProbeMs) || 15000);
    // Offline state is kept separate from P1: a powered-off sync host is a
    // normal availability change that eventually expires, not a safety fault.
    this.offlineSince = 0;
    this.offlineReason = '';
    this.lastSeenAt = '';
    this.lastKnown = null; // last known host metadata, retained for offline pill text
    this.suppressedFingerprint = null; // stale descriptor after TTL expiry
  }

  start() {
    if (this.disposed) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    try { this.timer.unref?.(); } catch {}
    this.monitorTimer = setInterval(() => this.probeRegisteredHost().catch(() => {}), this.probeIntervalMs);
    try { this.monitorTimer.unref?.(); } catch {}
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.timer = null;
    this.probeTimer = null;
    this.monitorTimer = null;
    this.unregister('dispose');
  }

  isRegisteredOnline() {
    if (!this.registered) return false;
    return this.probe ? this.probe.ok === true : true;
  }

  markOffline(reason) {
    if (!this.registered) return;
    if (!this.offlineSince) this.offlineSince = Date.now();
    this.offlineReason = String(reason || '探测失败');
  }

  markOnline(checkedAt) {
    this.offlineSince = 0;
    this.offlineReason = '';
    this.lastSeenAt = checkedAt || new Date().toISOString();
  }

  rememberLastKnown(extra = {}) {
    const current = this.registered;
    const previous = this.lastKnown || {};
    const handle = current?.handle || extra.handle || previous.handle || '';
    if (!handle) return;
    this.lastKnown = {
      handle,
      displayName: current?.displayName || extra.displayName || previous.displayName || handle,
      cwd: this.descriptor?.cwd || extra.cwd || this.probe?.cwd || previous.cwd || '',
      lastSeenAt: this.lastSeenAt || previous.lastSeenAt || null,
      offlineAt: this.offlineSince ? new Date(this.offlineSince).toISOString() : (extra.offlineAt || previous.offlineAt || null),
      offlineReason: this.offlineReason || extra.offlineReason || previous.offlineReason || '',
    };
  }

  status() {
    const probe = this.probe;
    const online = this.isRegisteredOnline();
    // P1 covers a live host failing its exec probe, never offline/TTL expiry.
    const p1 = !!(this.registered && online && probe?.run && probe.run.ok !== true);
    let hosts = [];
    try {
      const listed = this.getExecHosts()?.list?.();
      if (Array.isArray(listed)) {
        hosts = listed.map((item) => ({
          handle: String(item?.handle || ''),
          displayName: String(item?.displayName || item?.handle || ''),
        }));
      }
    } catch {}
    let localAlias = 'local';
    try {
      const policy = typeof this.ctx?.get === 'function' ? this.ctx.get('execHostPolicy') : this.ctx?.execHostPolicy;
      if (policy && typeof policy.localAlias === 'string' && policy.localAlias) localAlias = policy.localAlias;
    } catch {}
    const registered = !!this.registered;
    return {
      agentPath: this.agentPath,
      registered: this.registered ? { handle: this.registered.handle, displayName: this.registered.displayName } : null,
      online: registered ? online : false,
      offline: registered ? !online : true,
      offlineSince: this.offlineSince ? new Date(this.offlineSince).toISOString() : null,
      offlineTtlSec: Math.round(this.offlineTtlMs / 1000),
      offlineReason: this.offlineReason || '',
      lastSeenAt: this.lastSeenAt || this.lastKnown?.lastSeenAt || null,
      lastKnown: this.lastKnown,
      suppressed: !!this.suppressedFingerprint,
      lastAgent: this.lastAgent,
      lastError: this.lastError,
      probe,
      p1,
      localAlias,
      hosts,
    };
  }

  scheduleProbe() {
    if (this.disposed || this.probeTimer) return;
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      this.probeRegisteredHost().catch(() => {});
    }, 0);
    try { this.probeTimer.unref?.(); } catch {}
  }

  ensureExecRunner(execHosts) {
    if (this.execRunner || typeof execHosts.define !== 'function') return;
    this.execRunner = execHosts.define(async (args, host) => {
      const result = await host.exec(['cmd.exe', '/c', 'echo', args.text]);
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    }, {
      result: {
        safeParse(value) {
          return { success: true, data: value };
        },
      },
    });
  }

  async probeRegisteredHost() {
    const current = this.registered;
    const execHosts = this.getExecHosts();
    if (!current || !execHosts || typeof execHosts.capabilities !== 'function' || this.probeInFlight) return;
    this.probeInFlight = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('exec-host capability probe timed out')), 15000);
    try { timeout.unref?.(); } catch {}
    try {
      this.ensureExecRunner(execHosts);
      const caps = await execHosts.capabilities(current.handle, { signal: controller.signal });
      if (this.registered !== current) return;
      const nextProbe = {
        ok: true,
        checkedAt: new Date().toISOString(),
        platform: caps?.platform || '',
        cwd: caps?.cwd || '',
        home: caps?.home || '',
        error: '',
      };
      this.markOnline(nextProbe.checkedAt);
      this.rememberLastKnown({ cwd: nextProbe.cwd });
      if (this.execRunner) {
        try {
          const run = await this.execRunner(current.handle, { text: 'exec-host-ok' }, { signal: controller.signal });
          if (this.registered !== current) return;
          nextProbe.run = {
            ok: run?.exitCode === 0 && String(run?.stdout || '').trim() === 'exec-host-ok',
            exitCode: run?.exitCode,
            stdout: String(run?.stdout || '').trim(),
            stderr: String(run?.stderr || '').trim(),
            error: '',
          };
        } catch (error) {
          if (this.registered !== current) return;
          nextProbe.run = { ok: false, error: error?.message || String(error) };
        }
      }
      if (this.registered !== current) return;
      this.probe = nextProbe;
    } catch (error) {
      if (this.registered !== current) return;
      const checkedAt = new Date().toISOString();
      this.probe = {
        ok: false,
        checkedAt,
        error: error?.message || String(error),
      };
      this.markOffline(this.probe.error);
      this.rememberLastKnown();
    } finally {
      clearTimeout(timeout);
      this.probeInFlight = false;
    }
  }

  /**
   * Call one extension RPC on the local sync client. Sensitive desktop calls
   * block on the sync client's native confirmation for up to 30-60 seconds;
   * a timeout is reported as unknown outcome and is never retried here.
   */
  async desktopRpc(method, params = {}, options = {}) {
    const descriptor = this.descriptor;
    if (!descriptor?.port || !descriptor?.token) {
      throw new Error('同步端执行主机尚未连接（缺少执行主机描述文件）');
    }
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 15000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('sync desktop RPC timed out')), timeoutMs);
    try { timer.unref?.(); } catch {}
    const onAbort = () => controller.abort(options.signal?.reason || new Error('sync desktop RPC aborted'));
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${descriptor.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: descriptor.token, method, params: params || {} }),
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`同步端桌面 RPC 超时/中止（${method}）。结果未知，请先查 system.status 或 audit.tail，不要自动重试。`);
      }
      throw new Error(`无法连接同步端桌面 RPC：${error?.message || error}`);
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener?.('abort', onAbort);
    }
    let data = null;
    try {
      data = await response.json();
    } catch {}
    if (!response.ok || data?.ok === false) {
      const code = data?.error?.code || `HTTP_${response.status}`;
      const message = data?.error?.message || `同步端 RPC 返回 ${response.status}`;
      throw new Error(`${code}: ${message}`);
    }
    return data?.value;
  }

  getExecHosts() {
    try {
      return typeof this.ctx?.get === 'function' ? this.ctx.get('execHosts') : this.ctx?.execHosts;
    } catch {
      return undefined;
    }
  }

  getPolicy() {
    try {
      return typeof this.ctx?.get === 'function' ? this.ctx.get('execHostPolicy') : this.ctx?.execHostPolicy;
    } catch {
      return undefined;
    }
  }

  getAgents() {
    try {
      return typeof this.ctx?.get === 'function' ? this.ctx.get('agents') : this.ctx?.agents;
    } catch {
      return undefined;
    }
  }

  /**
   * Read one session's original exec-host policy plus the switchable host
   * options this provider offers. The policy service stays authoritative:
   * this never stores a second target.
   */
  uiState(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return { ok: false, error: 'sessionId is required' };
    const policy = this.getPolicy();
    const agents = this.getAgents();
    const agent = agents && typeof agents.get === 'function' ? agents.get(id) : undefined;
    const localAlias = (() => {
      try {
        return typeof policy?.localAlias === 'string' && policy.localAlias ? policy.localAlias : 'local';
      } catch {
        return 'local';
      }
    })();
    const registered = this.registered;
    const descriptor = this.descriptor || this.lastAgent;
    const online = this.isRegisteredOnline();
    const offline = !!registered && !online;
    const lastSeenAt = this.lastSeenAt || this.lastKnown?.lastSeenAt || null;
    const options = [{
      kind: 'local',
      handle: localAlias,
      displayName: '本地电脑',
      description: 'Harness 所在电脑',
      online: true,
      offline: false,
      selectable: true,
    }];
    if (registered) {
      options.push({
        kind: 'exec-host',
        handle: registered.handle,
        displayName: registered.displayName,
        cwd: descriptor?.cwd || this.probe?.cwd || this.lastKnown?.cwd || '',
        online,
        offline,
        status: online ? 'online' : 'offline',
        selectable: online,
        lastSeenAt,
        ...(offline ? { description: '已离线，请重新连接或切换本地电脑' } : {}),
      });
    }
    const providerP1 = !!(registered && online && this.probe?.run && this.probe.run.ok !== true);
    const base = {
      ok: true,
      sessionId: id,
      localAlias,
      providerP1,
      providerOnline: !!registered && online,
      providerOffline: offline,
      offlineTtlSec: Math.round(this.offlineTtlMs / 1000),
      options,
    };
    if (!policy || typeof policy.allowedHosts !== 'function' || typeof policy.currentHost !== 'function' || !agent?.session) {
      return {
        ...base,
        agentAvailable: false,
        policyAvailable: !!policy,
        current: { kind: 'local' },
        allowedHosts: [{ kind: 'local' }],
        canSwitchHosts: false,
      };
    }
    try {
      const allowedHosts = policy.allowedHosts(agent.session).map((entry) => (
        entry.kind === 'local'
          ? { kind: 'local' }
          : { kind: 'exec-host', id: String(entry.id || ''), cwd: String(entry.cwd || '') }
      ));
      const current = policy.currentHost(agent.session);
      const normalizedCurrent = current?.kind === 'exec-host'
        ? { kind: 'exec-host', id: String(current.id || ''), cwd: String(current.cwd || '') }
        : { kind: 'local' };
      if (normalizedCurrent.kind === 'exec-host') {
        const option = options.find((item) => item.kind === 'exec-host' && item.handle === normalizedCurrent.id);
        if (option) {
          normalizedCurrent.displayName = option.displayName;
          normalizedCurrent.online = option.online;
          normalizedCurrent.offline = option.offline;
          normalizedCurrent.lastSeenAt = option.lastSeenAt;
          if (option.offline) normalizedCurrent.message = `${option.displayName}已离线，请重新连接或切换本地电脑`;
        } else {
          // Host expired (or descriptor disappeared): keep the current
          // session's selection visibly offline, but do not re-add it to the
          // selectable options and do not resurrect the execHosts registration.
          const known = this.lastKnown && this.lastKnown.handle === normalizedCurrent.id ? this.lastKnown : null;
          const displayName = known?.displayName || normalizedCurrent.id || '同步端电脑';
          normalizedCurrent.displayName = displayName;
          normalizedCurrent.online = false;
          normalizedCurrent.offline = true;
          normalizedCurrent.lastSeenAt = known?.lastSeenAt || null;
          normalizedCurrent.cwd = normalizedCurrent.cwd || known?.cwd || '';
          normalizedCurrent.message = `${displayName}已离线，请重新连接或切换本地电脑`;
        }
      }
      return {
        ...base,
        agentAvailable: true,
        policyAvailable: true,
        current: normalizedCurrent,
        allowedHosts,
        canSwitchHosts: typeof policy.canSwitchHosts === 'function' ? !!policy.canSwitchHosts(agent.session) : allowedHosts.length > 1,
      };
    } catch (error) {
      return { ...base, agentAvailable: true, policyAvailable: true, error: error?.message || String(error), current: { kind: 'local' }, allowedHosts: [], canSwitchHosts: false };
    }
  }

  /**
   * Select a host for one session through the original execHostPolicy service.
   * The allowed list is extended only as far as needed so the person can
   * switch between Harness local and this registered sync execution host.
   */
  async uiSelect(sessionId, target) {
    const id = String(sessionId || '').trim();
    if (!id) return { ok: false, error: 'sessionId is required' };
    const policy = this.getPolicy();
    const agents = this.getAgents();
    const agent = agents && typeof agents.get === 'function' ? agents.get(id) : undefined;
    if (!policy || typeof policy.setAllowedHosts !== 'function' || typeof policy.setCurrentHost !== 'function') {
      return { ok: false, error: 'execHostPolicy is not available' };
    }
    if (!agent?.session) return { ok: false, error: 'session is not active' };
    const kind = String(target?.kind || '').trim();
    let desired;
    if (kind === 'local' || kind === '') {
      desired = { kind: 'local' };
    } else if (kind === 'exec-host') {
      const execId = String(target?.id || target?.handle || '').trim();
      const registered = this.registered;
      if (!registered || execId !== registered.handle) {
        return { ok: false, error: `execution host is not registered: ${execId || '(empty)'}` };
      }
      if (!this.isRegisteredOnline()) {
        return { ok: false, error: `${registered.displayName}已离线，请重新连接或切换本地电脑` };
      }
      const cwd = String(target?.cwd || this.lastAgent?.cwd || this.probe?.cwd || '').trim();
      if (!cwd) return { ok: false, error: 'execution host cwd is unknown' };
      desired = { kind: 'exec-host', id: execId, cwd };
    } else {
      return { ok: false, error: `unknown host kind: ${kind}` };
    }
    try {
      const existing = policy.allowedHosts(agent.session);
      const sameMachine = (entry, wanted) => (
        entry?.kind === wanted.kind
        && (wanted.kind === 'local' || String(entry.id || '') === wanted.id)
      );
      const next = [];
      let placed = false;
      for (const entry of existing) {
        if (sameMachine(entry, desired)) {
          if (!placed) {
            next.push(desired);
            placed = true;
          }
          continue;
        }
        next.push(entry.kind === 'local' ? { kind: 'local' } : { kind: 'exec-host', id: String(entry.id || ''), cwd: String(entry.cwd || '') });
      }
      if (!placed) next.push(desired);
      if (desired.kind === 'exec-host' && !next.some((entry) => entry.kind === 'local')) next.unshift({ kind: 'local' });
      policy.setAllowedHosts(agent.session, next);
      await policy.setCurrentHost(agent, desired, target?.signal);
      return this.uiState(id);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  unregister(reason = '') {
    const current = this.registered;
    if (!current) return;
    if (!this.offlineSince) this.offlineSince = Date.now();
    if (reason && !this.offlineReason) this.offlineReason = reason;
    this.rememberLastKnown();
    this.registered = null;
    this.probe = null;
    this.probeInFlight = false;
    try { current.disposer(); } catch {}
    this.offlineSince = 0;
    this.offlineReason = '';
  }

  maybeExpireOffline() {
    if (this.disposed || !this.registered || !this.offlineSince) return;
    if (Date.now() - this.offlineSince < this.offlineTtlMs) return;
    const fingerprint = this.registered.fingerprint;
    const reason = this.offlineReason || 'probe-failed';
    // Suppress the stale descriptor so the next poll cannot immediately
    // re-register the same dead host; a restarted sync writes a new
    // descriptor fingerprint and is picked up on the next poll.
    this.suppressedFingerprint = fingerprint;
    this.unregister(`offline-ttl:${reason}`);
    this.lastAgent = null;
    this.descriptor = null;
    this.lastError = '';
  }

  poll() {
    if (this.disposed) return;
    const execHosts = this.getExecHosts();
    if (!execHosts || typeof execHosts.register !== 'function') return;

    const descriptor = parseDescriptor(this.agentPath);
    if (!descriptor) {
      this.lastAgent = null;
      this.descriptor = null;
      this.suppressedFingerprint = null;
      if (this.registered) this.unregister('descriptor-missing');
      return;
    }
    const fingerprint = JSON.stringify(descriptor);
    const processAlive = !descriptor.pid || isProcessAlive(descriptor.pid);
    if (!processAlive) {
      // Crashed/killed sync leaves a stale descriptor behind. Clean up on
      // the next poll instead of waiting for the offline TTL.
      if (this.registered) {
        if (!this.offlineSince) this.offlineSince = Date.now();
        this.offlineReason = '同步端电脑进程不存在';
        this.rememberLastKnown();
        this.unregister('process-not-running');
      }
      const previous = this.lastKnown || {};
      this.lastKnown = {
        handle: descriptor.hostId,
        displayName: descriptor.displayName || previous.displayName || descriptor.hostId,
        cwd: descriptor.cwd || previous.cwd || '',
        lastSeenAt: this.lastSeenAt || previous.lastSeenAt || null,
        offlineAt: previous.offlineAt || new Date().toISOString(),
        offlineReason: '同步端电脑进程不存在',
      };
      this.suppressedFingerprint = fingerprint;
      this.lastAgent = null;
      this.descriptor = null;
      this.lastError = '';
      return;
    }

    if (this.registered && this.registered.fingerprint === fingerprint) {
      this.maybeExpireOffline();
      return;
    }
    if (this.suppressedFingerprint === fingerprint) {
      this.maybeExpireOffline();
      return;
    }

    this.unregister('descriptor-changed');
    try {
      const transport = new SyncExecHostTransport(descriptor);
      const disposer = execHosts.register(
        { handle: descriptor.hostId, displayName: descriptor.displayName },
        transport,
      );
      const nowIso = new Date().toISOString();
      this.registered = {
        handle: descriptor.hostId,
        displayName: descriptor.displayName,
        fingerprint,
        disposer: typeof disposer === 'function' ? disposer : () => {},
      };
      this.lastAgent = { ...descriptor, token: undefined };
      this.descriptor = descriptor;
      this.lastError = '';
      this.suppressedFingerprint = null;
      this.offlineSince = 0;
      this.offlineReason = '';
      this.lastSeenAt = nowIso;
      this.probe = null;
      this.lastKnown = {
        handle: descriptor.hostId,
        displayName: descriptor.displayName,
        cwd: descriptor.cwd,
        lastSeenAt: nowIso,
        offlineAt: null,
        offlineReason: '',
      };
      this.scheduleProbe();
    } catch (error) {
      this.lastError = error?.message || String(error);
      this.lastAgent = { ...descriptor, token: undefined };
    }
  }
}