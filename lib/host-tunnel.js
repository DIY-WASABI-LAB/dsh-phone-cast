/**
 * HostTunnel: reusable Node-side JSON/binary transport for an isolated DSH Web Host.
 *
 * - Launch-token -> signed browser Cookie exchange (never exposes the token in results).
 * - genericFetch(): same-origin /api, /plugins, /assets and file GET; base64 bodies.
 * - rpc(): POST /api/<namespace>/<method> with the DSH client-request envelope.
 * - Remote streams over /api/remote.mux: open/item/end/error/cancel + pollable queues.
 *
 * This module owns the Host credential. Do not expose it to an untrusted phone page.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 30_000
const WS_PATH = '/api/remote.mux'
const STREAM_ID_PREFIX = 'tunnel-stream-'

export class HostTunnelError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'HostTunnelError'
    this.code = code
    this.details = details
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function loadWebSocketImpl(explicit) {
  if (explicit) return explicit
  const errors = []
  const dshInstall = process.env.DSH_INSTALL_DIR
  if (dshInstall) {
    try {
      const dshRequire = createRequire(import.meta.url)
      const resolved = dshRequire.resolve('ws', { paths: [dshInstall] })
      return dshRequire(resolved)
    } catch (error) {
      errors.push(error)
    }
  }
  try {
    const localRequire = createRequire(import.meta.url)
    return localRequire('ws')
  } catch (error) {
    errors.push(error)
  }
  if (globalThis.WebSocket) return globalThis.WebSocket
  throw new HostTunnelError('WS_UNAVAILABLE', 'No ws implementation; set DSH_INSTALL_DIR or pass WebSocket', {
    causes: errors.map(error => error.message),
  })
}

function cookiePairFromSetCookie(setCookie) {
  if (!setCookie) throw new HostTunnelError('AUTH_NO_COOKIE', 'Token exchange returned no Set-Cookie')
  const pair = setCookie.split(';', 1)[0]
  if (!pair.startsWith('dsh-auth-') || !pair.includes('=')) {
    throw new HostTunnelError('AUTH_BAD_COOKIE', 'Set-Cookie is not a DSH browser cookie')
  }
  return pair
}

function normalizeMethod(method, options = {}) {
  const segments = String(method ?? '').split('/')
  const minimum = options.allowSingle === true ? 1 : 2
  if (segments.length < minimum || segments.some(segment => !/^[A-Za-z0-9_$.-]+$/u.test(segment))) {
    throw new HostTunnelError('RPC_BAD_METHOD', `Invalid Remote method: ${String(method)}`)
  }
  return segments.join('/')
}

function resolveAttachmentTarget(root, attachmentPath) {
  if (!root || typeof root !== 'object' || !Array.isArray(attachmentPath) || attachmentPath.length === 0) return null
  let parent = root
  for (let i = 0; i < attachmentPath.length - 1; i++) {
    const segment = attachmentPath[i]
    if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, segment)) return null
    parent = parent[segment]
  }
  const leaf = attachmentPath.at(-1)
  if (parent === null || typeof parent !== 'object'
    || (typeof leaf !== 'string' && typeof leaf !== 'number')
    || !Object.hasOwn(parent, leaf) || parent[leaf] !== null) return null
  return { parent, leaf }
}

async function restoreMultipartAttachments(envelope, attachments, form) {
  const value = envelope?.result?.value
  const pending = []
  for (const attachment of attachments) {
    if (!attachment || attachment.codec !== 'bytes' || typeof attachment.part !== 'string'
      || !Array.isArray(attachment.path)) {
      throw new HostTunnelError('RPC_BAD_MULTIPART', 'Invalid attachment metadata')
    }
    // DSH 0.4 gateway emits paths relative to result.value (e.g. ["data"]);
    // older gateways emitted paths rooted at the envelope (["value", "data"]).
    // Prefer the new root; fall back to the legacy envelope root.
    let target = resolveAttachmentTarget(value, attachment.path)
    if (!target) target = resolveAttachmentTarget({ value }, attachment.path)
    if (!target) {
      throw new HostTunnelError('RPC_BAD_MULTIPART', 'Invalid attachment path')
    }
    const part = form.get(attachment.part)
    if (!part || typeof part.arrayBuffer !== 'function') {
      throw new HostTunnelError('RPC_BAD_MULTIPART', 'Missing multipart attachment part')
    }
    pending.push({ attachment, target, part })
  }
  // Read and restore only after validating every path and part.
  for (const { target, part } of pending) {
    const bytes = new Uint8Array(await part.arrayBuffer())
    Object.defineProperty(target.parent, target.leaf, {
      value: bytes,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
}

export class HostTunnel {
  constructor(options) {
    if (!options?.origin || !options?.cookie) {
      throw new HostTunnelError('BAD_CONSTRUCTOR', 'HostTunnel requires origin and cookie')
    }
    this.origin = new URL(options.origin).origin
    this.cookie = options.cookie
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.WebSocket = loadWebSocketImpl(options.WebSocket)
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.ws = null
    this.wsState = 'closed'
    this.connectPromise = null
    this.streams = new Map()
    this.closing = false
  }

  /** Exchange a process launch URL for the shared owner browser Cookie. */
  static async fromLaunchUrl(launchUrl, options = {}) {
    const url = new URL(launchUrl)
    if (!url.searchParams.has('token')) {
      throw new HostTunnelError('AUTH_NO_TOKEN', 'Launch URL has no token query parameter')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    let response
    try {
      response = await (options.fetchImpl ?? globalThis.fetch)(url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      })
      const setCookie = response.headers.get('set-cookie')
      await response.body?.cancel().catch(() => {})
      if (response.status !== 303 || response.headers.get('location') !== './') {
        throw new HostTunnelError('AUTH_EXCHANGE_FAILED', `Expected 303 ./, got ${response.status}`, {
          status: response.status,
          location: response.headers.get('location'),
        })
      }
      const cookie = cookiePairFromSetCookie(setCookie)
      return new HostTunnel({ origin: url.origin, cookie, ...options })
    } finally {
      clearTimeout(timer)
    }
  }

  /** Resolve only same-origin paths/URLs; accepts /api/..., api/..., /assets/..., etc. */
  resolveUrl(pathOrUrl) {
    const url = new URL(pathOrUrl, `${this.origin}/`)
    if (url.origin !== this.origin) {
      throw new HostTunnelError('ORIGIN_REJECTED', `Refusing to tunnel another origin: ${url.origin}`)
    }
    return url
  }

  /**
   * Generic authenticated HTTP transport.
   * @returns {Promise<{status:number,statusText:string,headers:Record<string,string>,bodyBase64:string,byteLength:number,url:string}>}
   */
  async genericFetch(pathOrUrl, options = {}) {
    const url = this.resolveUrl(pathOrUrl)
    const headers = new Headers(options.headers ?? {})
    headers.set('cookie', this.cookie)
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity')

    let body = options.body
    if (options.json !== undefined) {
      body = JSON.stringify(options.json)
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    }
    if (options.bodyBase64 !== undefined) body = Buffer.from(options.bodyBase64, 'base64')

    const signals = [AbortSignal.timeout(options.timeoutMs ?? this.defaultTimeoutMs)]
    if (options.signal) signals.push(options.signal)
    const response = await this.fetchImpl(url, {
      method: options.method ?? 'GET',
      headers,
      body,
      redirect: options.redirect ?? 'manual',
      signal: AbortSignal.any(signals),
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    return {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      bodyBase64: bytes.toString('base64'),
      byteLength: bytes.byteLength,
      url: response.url || url.href,
    }
  }

  bodyBuffer(result) {
    return Buffer.from(result.bodyBase64, 'base64')
  }

  bodyText(result) {
    return this.bodyBuffer(result).toString('utf8')
  }

  bodyJson(result) {
    return JSON.parse(this.bodyText(result))
  }

  /**
   * Invoke one unary Typert Remote endpoint.
   * @returns {{rpcId:string,result:{ok:true,value:unknown}|{ok:false,error:object},status:number}}
   */
  async rpc(method, payload = { args: {} }, options = {}) {
    const endpoint = normalizeMethod(method)
    const rpcId = options.rpcId ?? `tunnel-rpc-${randomUUID()}`
    const envelope = { type: 'client-request', rpcId, method: endpoint, payload }
    const response = await this.genericFetch(`/api/${endpoint}`, {
      ...options,
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
      json: envelope,
    })
    if (response.status !== 200) {
      throw new HostTunnelError('RPC_HTTP_ERROR', `${endpoint} returned HTTP ${response.status}`, {
        status: response.status,
        body: this.bodyText(response).slice(0, 2000),
      })
    }

    const mediaType = response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    let serverResponse
    if (mediaType === 'multipart/form-data') {
      const webResponse = new Response(this.bodyBuffer(response), { headers: response.headers })
      const form = await webResponse.formData()
      const metadata = form.get('metadata')
      if (typeof metadata !== 'string') throw new HostTunnelError('RPC_BAD_MULTIPART', 'Missing metadata part')
      serverResponse = JSON.parse(metadata)
      const attachments = Array.isArray(serverResponse.attachments)
        ? serverResponse.attachments
        : (Array.isArray(serverResponse.result?.attachments) ? serverResponse.result.attachments : [])
      await restoreMultipartAttachments(serverResponse, attachments, form)
      delete serverResponse.attachments
      if (serverResponse.result) delete serverResponse.result.attachments
    } else {
      serverResponse = this.bodyJson(response)
    }
    if (serverResponse?.type !== 'server-response' || serverResponse.rpcId !== rpcId) {
      throw new HostTunnelError('RPC_BAD_ENVELOPE', `${endpoint} returned an invalid or mismatched envelope`, {
        expectedRpcId: rpcId,
        actualRpcId: serverResponse?.rpcId,
      })
    }
    return { rpcId, result: serverResponse.result, status: response.status }
  }

  get webSocketState() {
    return this.wsState
  }

  /** Connect the single mux socket; ws automatically answers protocol Ping. */
  async connectWebSocket(options = {}) {
    if (this.wsState === 'open' && this.ws) return this.ws
    if (this.connectPromise) return this.connectPromise
    this.closing = false
    const wsUrl = `${this.origin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:')}${WS_PATH}`
    this.connectPromise = new Promise((resolve, reject) => {
      let socket
      try {
        socket = new this.WebSocket(wsUrl, {
          headers: { Cookie: this.cookie, Origin: this.origin },
          handshakeTimeout: options.handshakeTimeoutMs ?? 15_000,
        })
      } catch (error) {
        this.connectPromise = null
        reject(error)
        return
      }
      this.ws = socket
      this.wsState = 'connecting'
      const on = (event, handler) => {
        if (typeof socket.on === 'function') { socket.on(event, handler); return; }
        if (typeof socket.addEventListener !== 'function') throw new Error('unsupported WebSocket implementation');
        socket.addEventListener(event, (ev) => {
          if (event === 'message') handler(ev.data)
          else if (event === 'close') handler(ev.code, ev.reason || '')
          else if (event === 'error') handler(ev.error || new Error('WebSocket error'))
          else handler(ev)
        })
      }
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          try { socket.terminate() } catch {}
          reject(new HostTunnelError('WS_TIMEOUT', 'Timed out connecting to /api/remote.mux'))
        }
      }, options.connectTimeoutMs ?? 20_000)

      on('open', () => {
        this.wsState = 'open'
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.connectPromise = null
          resolve(socket)
        }
      })
      on('message', data => this.handleSocketMessage(data))
      on('error', error => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.connectPromise = null
          reject(error)
        }
      })
      on('close', (code, reason) => {
        this.wsState = 'closed'
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.connectPromise = null
          reject(new HostTunnelError('WS_CLOSED_BEFORE_OPEN', `WebSocket closed before open: ${code}`))
        }
        this.handleSocketClose(code, reason.toString())
      })
    })
    return this.connectPromise
  }

  handleSocketMessage(data) {
    let frame
    try {
      const text = typeof data === 'string'
        ? data
        : (data instanceof ArrayBuffer ? Buffer.from(data).toString('utf8') : data.toString())
      frame = JSON.parse(text)
    } catch (error) {
      this.failAllStreams(new HostTunnelError('WS_BAD_JSON', 'Non-JSON mux frame', { error: error.message }))
      return
    }
    const stream = this.streams.get(frame.streamId)
    if (!stream) return
    if (frame.type === 'item') {
      this.pushEvent(stream, {
        kind: 'item',
        streamId: frame.streamId,
        ...(Object.hasOwn(frame, 'value') ? { value: frame.value } : {}),
      }, false)
      return
    }
    if (frame.type === 'end') {
      this.pushEvent(stream, { kind: 'end', streamId: frame.streamId, done: true }, true)
      return
    }
    if (frame.type === 'error') {
      this.pushEvent(stream, { kind: 'error', streamId: frame.streamId, error: frame.error, done: true }, true)
      return
    }
    // Unknown forward-compatible frame types are retained for diagnostics.
    this.pushEvent(stream, { ...frame, kind: frame.type ?? 'unknown' }, false)
  }

  handleSocketClose(code, reason) {
    const error = new HostTunnelError('WS_CLOSED', `Remote mux closed: ${code} ${reason}`.trim(), { code, reason })
    this.failAllStreams(error, code, reason)
  }

  failAllStreams(error, code, reason) {
    for (const stream of this.streams.values()) {
      if (!stream.done) {
        this.pushEvent(stream, { kind: 'error', streamId: stream.id, error: {
          code: error.code,
          message: error.message,
          details: { code, reason },
        }, done: true }, true)
      }
    }
  }

  pushEvent(stream, event, terminal) {
    if (terminal) stream.done = true
    // No fixed queue cap: stream data must never be truncated or rejected
    // merely because a burst (e.g. a long history) arrived faster than polls.
    stream.queue.push(event)
    for (const waiter of stream.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  sendRaw(frame) {
    if (!this.ws || this.wsState !== 'open') {
      throw new HostTunnelError('WS_NOT_OPEN', 'Remote mux is not connected')
    }
    this.ws.send(JSON.stringify(frame))
  }

  /** Send open and return a caller-owned streamId; poll it with streamPoll(). */
  async openStream(method, payload = { args: {} }) {
    const endpoint = normalizeMethod(method, { allowSingle: true })
    await this.connectWebSocket()
    const streamId = `${STREAM_ID_PREFIX}${randomUUID()}`
    const stream = { id: streamId, queue: [], head: 0, waiters: [], done: false, cancelRequested: false }
    this.streams.set(streamId, stream)
    this.sendRaw({ type: 'open', streamId, endpoint, payload })
    return streamId
  }

  /** Send one Client uplink item on a stream that declares an uplink type. */
  streamSend(streamId, value) {
    const stream = this.requireStream(streamId)
    this.sendRaw({ type: 'item', streamId, ...(value === undefined ? {} : { value }) })
  }

  /** Half-close the Client uplink. */
  streamEnd(streamId) {
    this.requireStream(streamId)
    this.sendRaw({ type: 'end', streamId })
  }

  /** Request cancellation; the server may subsequently send end/error. */
  streamCancel(streamId) {
    const stream = this.requireStream(streamId)
    stream.cancelRequested = true
    this.sendRaw({ type: 'cancel', streamId })
    return { sent: true, streamId }
  }

  requireStream(streamId) {
    const stream = this.streams.get(streamId)
    if (!stream) throw new HostTunnelError('UNKNOWN_STREAM', `Unknown or closed stream: ${streamId}`)
    return stream
  }

  /**
   * Drain up to maxEvents queued events. A polling wait is optional.
   * @returns {Promise<{streamId:string,events:object[],done:boolean,serverDone:boolean,queueDepth:number,timedOut:boolean}>}
   */
  async streamPoll(streamId, options = {}) {
    const stream = this.requireStream(streamId)
    const waitMs = options.waitMs ?? 0
    const pendingCount = () => stream.queue.length - stream.head
    if (pendingCount() === 0 && !stream.done && waitMs > 0) {
      await new Promise(resolve => {
        const waiter = { resolve, timer: null }
        waiter.timer = setTimeout(() => {
          const index = stream.waiters.indexOf(waiter)
          if (index >= 0) stream.waiters.splice(index, 1)
          resolve()
        }, waitMs)
        stream.waiters.push(waiter)
      })
    }
    const maxEvents = options.maxEvents ?? 100
    const start = stream.head
    const end = Math.min(stream.queue.length, start + maxEvents)
    // slice instead of splice(0, n): draining a large burst stays O(events
    // returned) rather than shifting the whole remaining array every poll.
    const events = stream.queue.slice(start, end)
    stream.head = end
    if (stream.head >= 1024 && stream.head * 2 >= stream.queue.length) {
      stream.queue.splice(0, stream.head)
      stream.head = 0
    }
    const terminalReturned = events.some(event => event.done === true)
    return {
      streamId,
      events,
      done: terminalReturned,
      serverDone: stream.done,
      queueDepth: stream.queue.length - stream.head,
      timedOut: events.length === 0 && pendingCount() === 0 && !stream.done,
    }
  }

  /** Cancel and forget a stream; late frames for this id are ignored. */
  async streamClose(streamId) {
    const stream = this.streams.get(streamId)
    if (!stream) return false
    if (!stream.done && this.wsState === 'open') {
      try { this.streamCancel(streamId) } catch {}
    }
    for (const waiter of stream.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    this.streams.delete(streamId)
    return true
  }

  async close(options = {}) {
    if (this.ws) {
      for (const stream of this.streams.values()) {
        if (!stream.done) {
          try { this.streamCancel(stream.id) } catch {}
        }
      }
      const socket = this.ws
      if (this.wsState === 'open') {
        try { socket.close(1000, options.reason ?? 'HostTunnel close') } catch {}
      }
      await Promise.race([
        new Promise(resolve => {
          if (typeof socket.once === 'function') socket.once('close', resolve)
          else socket.addEventListener('close', resolve, { once: true })
        }),
        delay(options.closeTimeoutMs ?? 1_000),
      ])
      if (this.wsState !== 'closed') {
        try { socket.terminate() } catch {}
      }
    }
    this.wsState = 'closed'
    this.failAllStreams(new HostTunnelError('TUNNEL_CLOSED', 'HostTunnel closed'))
  }
}

export { WS_PATH, STREAM_ID_PREFIX }
export default HostTunnel
