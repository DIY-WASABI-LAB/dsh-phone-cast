/**
 * LoaderLink: optional mutual discovery between 模型装载器 and this plugin.
 *
 * Two independent paths are supported:
 *  - probe: the plugin periodically checks the loader API Hub (/v1/models).
 *  - register: the loader POSTs its runtime state to /v1/loader/register and
 *    keeps it fresh with heartbeats. A stale registration expires on its own.
 *
 * Discovery is diagnostic only: forwarding keeps working exactly as before.
 */

const DEFAULT_HUB_PORT = 1237
const DEFAULT_PROBE_MS = 5000
const DEFAULT_REGISTER_TTL_MS = 30000
const PROBE_TIMEOUT_MS = 1500
const MAX_MODELS = 64

function positiveInt(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null
  return n
}

function sanitizeModels(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const id = typeof item === 'string'
      ? item
      : item && typeof item === 'object' && typeof item.id === 'string'
        ? item.id
        : ''
    if (id && !out.includes(id)) out.push(id.slice(0, 120))
    if (out.length >= MAX_MODELS) break
  }
  return out
}

/** Keep only documented status fields; never retain API keys or headers. */
function sanitizeRegistration(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  if (typeof input.name === 'string') out.name = input.name.slice(0, 80)
  if (typeof input.version === 'string') out.version = input.version.slice(0, 80)
  const pid = Number(input.pid)
  if (Number.isInteger(pid) && pid > 0) out.pid = pid
  for (const key of ['hubPort', 'controlPort']) {
    const port = positiveInt(input[key])
    if (port) out[key] = port
  }
  for (const key of ['hubUrl', 'baseUrl', 'apiBaseUrl', 'endpoint']) {
    if (typeof input[key] === 'string' && /^https?:\/\//i.test(input[key])) {
      out[key] = input[key].slice(0, 300)
    }
  }
  if (typeof input.model === 'string') out.model = input.model.slice(0, 120)
  const models = sanitizeModels(input.models)
  if (models.length) out.models = models
  if (input.slot4 && typeof input.slot4 === 'object' && !Array.isArray(input.slot4)) {
    const slot = {}
    if (typeof input.slot4.phase === 'string') slot.phase = input.slot4.phase.slice(0, 40)
    if (typeof input.slot4.enabled === 'boolean') slot.enabled = input.slot4.enabled
    const port = positiveInt(input.slot4.port)
    if (port) slot.port = port
    if (typeof input.slot4.label === 'string') slot.label = input.slot4.label.slice(0, 120)
    out.slot4 = slot
  }
  const ts = Number(input.ts)
  if (Number.isFinite(ts) && ts > 0) out.ts = ts
  return out
}

export class LoaderLink {
  constructor(options = {}) {
    this.hubPort = positiveInt(options.hubPort) ?? DEFAULT_HUB_PORT
    this.probeMs = Number.isFinite(Number(options.probeMs))
      ? Math.max(0, Math.min(600000, Math.trunc(Number(options.probeMs))))
      : DEFAULT_PROBE_MS
    this.registerTtlMs = Number.isFinite(Number(options.registerTtlMs))
      ? Math.max(1000, Math.min(600000, Math.trunc(Number(options.registerTtlMs))))
      : DEFAULT_REGISTER_TTL_MS
    this.model = typeof options.model === 'string' && options.model ? options.model : 'dsh-screen'
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timer = null
    this.probeInFlight = null
    this.probe = {
      reachable: false,
      modelExposed: false,
      models: [],
      lastCheckedAt: null,
      lastError: '',
    }
    this.registration = null
  }

  start() {
    if (this.timer || this.probeMs <= 0) return
    this.probeOnce()
    this.timer = setInterval(() => { this.probeOnce() }, this.probeMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  register(raw, remote = '') {
    const data = sanitizeRegistration(raw)
    if (data.hubPort) this.hubPort = data.hubPort
    this.registration = {
      data,
      remote: String(remote || '').slice(0, 80),
      receivedAt: Date.now(),
    }
    // A fresh registration is a loader signal; probe independently if enabled.
    if (this.probeMs > 0) this.probeOnce()
    return data
  }

  probeOnce() {
    if (this.probeInFlight) return this.probeInFlight
    const fetchImpl = typeof this.fetchImpl === 'function' ? this.fetchImpl : null
    if (!fetchImpl) return Promise.resolve(this.probe)
    this.probeInFlight = (async () => {
      const url = `http://127.0.0.1:${this.hubPort}/v1/models`
      try {
        const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(PROBE_TIMEOUT_MS) : undefined
        const response = await fetchImpl(url, { method: 'GET', signal })
        let body = null
        try { body = await response.json() } catch {}
        const models = sanitizeModels(body?.data)
        const ok = response.ok
        this.probe = {
          reachable: ok,
          modelExposed: ok && models.includes(this.model),
          models,
          lastCheckedAt: Date.now(),
          lastError: ok ? '' : `HTTP ${response.status}`,
        }
      } catch (error) {
        this.probe = {
          reachable: false,
          modelExposed: false,
          models: [],
          lastCheckedAt: Date.now(),
          lastError: error?.message || String(error),
        }
      } finally {
        this.probeInFlight = null
      }
      return this.probe
    })()
    return this.probeInFlight
  }

  status(now = Date.now()) {
    const reg = this.registration
    const registeredActive = !!reg && now - reg.receivedAt <= this.registerTtlMs
    const byRegister = registeredActive
    const byProbe = this.probe.reachable && this.probe.modelExposed
    const discovered = byRegister || byProbe
    const source = byRegister && byProbe ? 'both' : byRegister ? 'register' : byProbe ? 'probe' : null
    return {
      discovered,
      source,
      hubPort: this.hubPort,
      hubUrl: `http://127.0.0.1:${this.hubPort}/v1`,
      registered: {
        active: registeredActive,
        receivedAt: reg ? new Date(reg.receivedAt).toISOString() : null,
        ageMs: reg ? now - reg.receivedAt : null,
        ttlMs: this.registerTtlMs,
        remote: reg?.remote || '',
        ...(reg?.data || {}),
      },
      probe: {
        reachable: this.probe.reachable,
        modelExposed: this.probe.modelExposed,
        models: this.probe.models.slice(),
        lastCheckedAt: this.probe.lastCheckedAt ? new Date(this.probe.lastCheckedAt).toISOString() : null,
        lastError: this.probe.lastError,
        intervalMs: this.probeMs,
      },
    }
  }
}