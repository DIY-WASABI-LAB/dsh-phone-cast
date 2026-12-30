/**
 * InfoHostAdapter: narrow, allowlisted info-op facade over HostTunnel.
 *
 * It is intentionally separate from dsh-phone-cast/lib/info.js. The existing
 * P2P request/response layer can call handleInfoCommand() without exposing the
 * owner Cookie or arbitrary HostTunnel methods to the phone.
 */
export class InfoAdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'InfoAdapterError'
    this.code = code
    this.details = details
  }
}

const READ_RPC = {
  session: new Set([
    'list', 'search', 'events', 'state', 'wait', 'projections', 'modelCatalog',
    'attachment', 'canOpenWorkspacePath', 'workspacePathApplications', 'page',
  ]),
  models: new Set(['catalog']),
  workspace: new Set([]),
  pluginManager: new Set([
    'readBundleDetail', 'listVersionExemptions', 'listPlugins', 'listBundles',
    'registries', 'inspect', 'listVersions', 'waitForInstall',
  ]),
  pluginInventory: new Set(['list']),
  pluginMarket: new Set(['listIndexes', 'search']),
  pluginRecommendations: new Set(['describe']),
  pluginRegistryProbe: new Set(['fastest']),
  schedule: new Set(['deliveryLimits', 'list', 'catalog', 'view', 'history']),
  userQuestions: new Set([]),
  approval: new Set([]),
  settings: new Set(['describe', 'openSettingsDocument']),
  commands: new Set(['list']),
  workspaceFiles: new Set(['read', 'readBytes', 'stat', 'list', 'search']),
  officeKit: new Set(['generation', 'render']),
  terminal: new Set(['environment', 'shells', 'list']),
  dynamicCordisRunner: new Set(['inventory', 'syncInspectManifest']),
  web: new Set(['listProviders']),
  credentials: new Set(['describe']),
  agentPresets: new Set(['list', 'read']),
  account: new Set([
    'getProfile', 'getBalance', 'getNotifications', 'getNotificationContent',
    'hasRunningAccountTasks',
  ]),
  llm: new Set(['listProviders', 'listConfigurableProviders', 'discoverModels']),
  permissionPresets: new Set(['catalog']),
  fileReferences: new Set(['list']),
  urls: new Set(['find']),
  sessionReferenceResolver: new Set(['candidates']),
  goals: new Set(['get']),
  job: new Set(['list']),
  skills: new Set(['list']),
  // DSH 0.4 official execution-host option picker (Typert Remote service).
  execHostOption: new Set(['connect', 'listDirectories']),
}

const WRITE_RPC = {
  session: new Set([
    'create', 'prompt', 'cancel', 'updateQueue', 'selectModel', 'rename', 'fork',
    'initializeDefaultModel', 'openWorkspacePath',
  ]),
  workspace: new Set([
    'create', 'initializeDefault', 'rename', 'delete', 'insertBefore',
    'insertSessionBefore', 'archiveSession', 'unarchiveSession', 'pinSession',
    'unpinSession',
  ]),
  // Plugin enablement and package lifecycle are owner-level operations that
  // mirror the full Harness plugin manager UI. They are reachable only through
  // the authenticated owner/P2P channel, not an arbitrary network client.
  models: new Set(['initializeDefaultModel']),
  pluginManager: new Set([
    'setPluginEnabled', 'setBundleEnabled', 'installBundle', 'removeBundle',
    'updateBundle', 'cancelInstall',
  ]),
  pluginMarket: new Set(['setIndexes']),
  schedule: new Set(['create', 'edit', 'run', 'deleteInactive']),
  userQuestions: new Set(['answer']),
  approval: new Set([]),
  settings: new Set(['update', 'replace', 'mutate']),
  commands: new Set(['execute']),
  terminal: new Set(['create', 'rename', 'close']),
  fileUploads: new Set(['upload']),
  agentPresets: new Set(['select']),
  agentTeams: new Set(['setEnabled']),
  goals: new Set(['edit', 'clear', 'pause', 'resume']),
  job: new Set(['kill']),
  sessionFeedback: new Set(['record']),
  subagents: new Set(['prompt', 'interruptByUser']),
  credentials: new Set(['set', 'unset']),
  account: new Set(['reportNotificationEvent', 'startSignIn', 'cancelSignIn', 'signOut']),
  execHostOption: new Set(['createWorkspace']),
}

const STREAM_RPC = {
  session: new Set(['follow', 'control', 'observeEvent', 'observeProjections', 'observeState']),
  workspace: new Set(['follow']),
  workspaceFiles: new Set(['changes']),
  terminal: new Set(['watch', 'retain', 'attach']),
  userQuestions: new Set(['attachWait']),
  account: new Set(['watch']),
  remoteAccess: new Set(['follow']),
  job: new Set(['follow', 'list']),
  execHostOption: new Set(['watchHosts']),
}

const UPLINK_STREAMS = new Set(['terminal/attach'])

const NAMESPACE_ALIASES = {
  'plugin-manager': 'pluginManager',
  'user-questions': 'userQuestions',
  'workspace-files': 'workspaceFiles',
  workspaceFiles: 'workspaceFiles',
}

// DSH 0.4 moved model catalog/default selection from the session controller
// to dedicated models/* endpoints. Keep older bundled clients (Android/Windows
// snapshots) working by translating the legacy wire names.
const LEGACY_RPC_METHODS = {
  'session/modelCatalog': 'models/catalog',
  'session/initializeDefaultModel': 'models/initializeDefaultModel',
}

const WEB_FETCH_ROUTES = new Map([
  ['/api/file', { methods: new Set(['GET', 'HEAD']), kind: 'file' }],
  ['/api/session/uploadFileBinary', { methods: new Set(['POST']), kind: 'upload', requiresUploads: true }],
  ['/api/session.export', { methods: new Set(['GET', 'HEAD']), kind: 'export' }],
  ['/api/session.markdown', { methods: new Set(['GET', 'HEAD']), kind: 'export' }],
  ['/api/changes.summary', { methods: new Set(['GET']), kind: 'changes' }],
  ['/api/changes.diff', { methods: new Set(['GET']), kind: 'changes' }],
  ['/api/present.host', { methods: new Set(['GET']), kind: 'present' }],
  ['/api/session-hub/state', { methods: new Set(['GET']), kind: 'session-hub' }],
  ['/api/session-hub/select', { methods: new Set(['POST']), kind: 'session-hub', requiresWrites: true }],
  ['/api/session-hub/pause', { methods: new Set(['POST']), kind: 'session-hub', requiresWrites: true }],
  ['/api/session-hub/say', { methods: new Set(['POST']), kind: 'session-hub', requiresWrites: true }],
  ['/api/session-hub/room-create', { methods: new Set(['POST']), kind: 'session-hub', requiresWrites: true }],
  ['/api/session-hub/room-rename', { methods: new Set(['POST']), kind: 'session-hub', requiresWrites: true }],
  ['/api/session-hub/room-delete', { methods: new Set(['POST']), kind: 'session-hub', requiresWrites: true }],
  // dsh-phone-cast composer execution-host pill routes. These are same-origin
  // plugin routes on the DSH host; remote Harness shells reach them through
  // the info webFetch bridge.
  ['/api/dsh-phone-cast/exec-host/state', { methods: new Set(['GET']), kind: 'exec-host' }],
  ['/api/dsh-phone-cast/exec-host/select', { methods: new Set(['POST']), kind: 'exec-host', requiresWrites: true }],
  // Native desktop application discovery is unsupported in the Android shell.
  // Return the Host's documented empty catalog instead of producing boot 404s.
  ['/open-in-app/apps', { methods: new Set(['GET']), kind: 'open-in-app', syntheticEmptyApps: true }],
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function jsonByteLength(value) {
  try {
    const text = JSON.stringify(value)
    return Buffer.byteLength(text ?? 'null', 'utf8')
  } catch {
    return 0
  }
}

// 本地优先：可随包预置/预热缓存的内容不再经 P2P 逐次搬运，只传无法预知的实时增量。
// 清单只列稳定的全量/目录/静态资源类方法；会话事件/状态/发送/取消等动态小调用继续放行。
const LOCAL_ONLY_RPC = new Set([
  'session/list', 'session/search', 'session/page', 'session/modelCatalog',
  'models/catalog', 'schedule/deliveryLimits', 'schedule/list', 'schedule/catalog', 'schedule/view', 'schedule/history',
  'pluginManager/readBundleDetail', 'pluginManager/listVersionExemptions', 'pluginManager/listPlugins',
  'pluginManager/listBundles', 'pluginManager/registries', 'pluginManager/inspect', 'pluginManager/listVersions',
  'pluginInventory/list', 'pluginMarket/listIndexes', 'pluginMarket/search', 'pluginRecommendations/describe',
  'pluginRegistryProbe/fastest', 'settings/describe', 'settings/openSettingsDocument', 'commands/list',
  'terminal/environment', 'terminal/shells', 'terminal/list', 'dynamicCordisRunner/inventory',
  'dynamicCordisRunner/syncInspectManifest', 'web/listProviders', 'credentials/describe', 'agentPresets/list',
  'agentPresets/read', 'llm/listProviders', 'llm/listConfigurableProviders', 'llm/discoverModels',
  'permissionPresets/catalog', 'fileReferences/list', 'skills/list', 'execHostOption/connect',
  'execHostOption/listDirectories',
])

const LOCAL_ONLY_FETCH_KINDS = new Set(['export', 'changes', 'present', 'upload'])

export function createDeliveryPolicy(options = {}) {
  const compact = options.localFirst !== false
  return {
    localFirst: compact,
    maxFetchRequestBytes: options.maxFetchRequestBytes ?? (compact ? 128 * 1024 : 16 * 1024 * 1024),
    maxFetchResponseBytes: options.maxFetchResponseBytes ?? (compact ? 128 * 1024 : 32 * 1024 * 1024),
    maxBundleBytes: options.maxBundleBytes ?? (compact ? 0 : 16 * 1024 * 1024),
    maxRpcResponseBytes: options.maxRpcResponseBytes ?? (compact ? 128 * 1024 : 32 * 1024 * 1024),
    maxStreamPollEvents: options.maxStreamPollEvents ?? (compact ? 200 : Number.MAX_SAFE_INTEGER),
    maxStreamPollBytes: options.maxStreamPollBytes ?? (compact ? 128 * 1024 : Number.POSITIVE_INFINITY),
    localOnlyRpcMethods: [...LOCAL_ONLY_RPC],
    localOnlyFetchKinds: [...LOCAL_ONLY_FETCH_KINDS],
    localOnlyActions: ['webBundle', 'list', 'models'],
  }
}

function normalizeRpcMethod(rawMethod) {
  const raw = String(rawMethod ?? '')
  const method = LEGACY_RPC_METHODS[raw] ?? raw
  const parts = method.split('/')
  if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_$.-]+$/u.test(part))) {
    throw new InfoAdapterError('invalid_method', 'webRpc requires exactly namespace/method')
  }
  const namespace = NAMESPACE_ALIASES[parts[0]] ?? parts[0]
  return { namespace, method: parts[1], wireMethod: `${namespace}/${parts[1]}` }
}

function assertWirePayload(payload) {
  if (!isPlainObject(payload)) {
    throw new InfoAdapterError('invalid_payload', 'payload must be exactly { args: object }')
  }
  const keys = Object.keys(payload)
  if (keys.length !== 1 || keys[0] !== 'args' || !isPlainObject(payload.args)) {
    throw new InfoAdapterError('invalid_payload', 'payload must be exactly { args: object }')
  }
}

function parseLocalPath(rawPath) {
  const text = String(rawPath ?? '')
  if (!text.startsWith('/') || text.startsWith('//')) {
    throw new InfoAdapterError('invalid_path', 'path must be an absolute same-origin path')
  }
  let url
  try { url = new URL(text, 'http://dsh-info.invalid') } catch {
    throw new InfoAdapterError('invalid_path', 'path is not a valid URL path')
  }
  if (url.origin !== 'http://dsh-info.invalid') {
    throw new InfoAdapterError('invalid_path', 'external origins are not allowed')
  }
  return url
}

function asNonNegativeInt(value, fallback, maximum) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(maximum, Math.floor(n))
}

export class InfoHostAdapter {
  constructor(options) {
    if (!options?.tunnel) throw new InfoAdapterError('missing_tunnel', 'InfoHostAdapter requires a HostTunnel')
    this.tunnel = options.tunnel
    this.allowWrites = options.allowWrites ?? false
    this.allowSettingsWrites = options.allowSettingsWrites ?? false
    this.allowCommandExecution = options.allowCommandExecution ?? false
    this.allowUploads = options.allowUploads ?? false
    this.allowEventAnswers = options.allowEventAnswers ?? true
    const policy = createDeliveryPolicy(options)
    this.localFirst = policy.localFirst
    this.maxFetchRequestBytes = policy.maxFetchRequestBytes
    this.maxFetchResponseBytes = policy.maxFetchResponseBytes
    this.maxBundleBytes = policy.maxBundleBytes
    this.maxRpcResponseBytes = policy.maxRpcResponseBytes
    this.maxStreamPollEvents = policy.maxStreamPollEvents
    this.maxStreamPollBytes = policy.maxStreamPollBytes
    this.deliveryPolicy = policy
    // stream 缓冲本身不设硬顶；上面两项只限制单次回给客户端的批大小，避免长帧堵心跳。
    this.pumpWaitMs = options.pumpWaitMs ?? 250
    this.pumpBatchEvents = options.pumpBatchEvents ?? options.pumpMaxEvents ?? 2000
    this.streams = new Map()
  }

  capabilities() {
    return {
      protocol: 'info-host-adapter/1',
      actions: [
        'hello', 'webRpc', 'webFetch', 'webBundle',
        'streamOpen', 'streamPoll', 'streamAck', 'streamSend', 'streamEnd',
        'streamCancel', 'streamClose',
      ],
      allowWrites: this.allowWrites,
      allowSettingsWrites: this.allowSettingsWrites,
      allowCommandExecution: this.allowCommandExecution,
      allowUploads: this.allowUploads,
      rpcNamespaces: Object.keys(READ_RPC),
      fetchPaths: [...WEB_FETCH_ROUTES.keys()],
      deliveryPolicy: this.deliveryPolicy,
    }
  }

  async handleInfoCommand(command = {}) {
    const action = String(command.action ?? '')
    try {
      if (command.v != null && Number(command.v) !== 1) {
        throw new InfoAdapterError('unsupported_version', 'only info protocol v1 is supported')
      }
      let data
      switch (action) {
        case 'hello': data = { capabilities: this.capabilities() }; break
        case 'webRpc': data = await this.webRpc(command); break
        case 'webFetch': data = await this.webFetch(command); break
        case 'webBundle': data = await this.webBundle(command); break
        case 'streamOpen': data = await this.streamOpen(command); break
        case 'streamPoll': data = await this.streamPoll(command); break
        case 'streamAck': data = await this.streamAck(command); break
        case 'streamSend': data = await this.streamSend(command); break
        case 'streamEnd': data = await this.streamEnd(command); break
        case 'streamCancel': data = await this.streamCancel(command); break
        case 'streamClose': data = await this.streamClose(command); break
        default: throw new InfoAdapterError('unknown_action', `unsupported info action: ${action}`)
      }
      return {
        v: 1,
        ok: true,
        op: 'info',
        action,
        ...(command.requestId ? { requestId: String(command.requestId) } : {}),
        ...data,
      }
    } catch (error) {
      return {
        v: 1,
        ok: false,
        op: 'info',
        action,
        ...(command.requestId ? { requestId: String(command.requestId) } : {}),
        error: {
          code: error.code ?? 'info_adapter_error',
          message: error.message ?? String(error),
          ...(error.details && Object.keys(error.details).length ? { details: error.details } : {}),
        },
      }
    }
  }

  authorizeRpc(rawMethod) {
    if (rawMethod === '$events/result' && this.allowEventAnswers) {
      return { tier: 'event-answer', wireMethod: rawMethod }
    }
    const { namespace, method, wireMethod } = normalizeRpcMethod(rawMethod)
    const read = READ_RPC[namespace]
    const write = WRITE_RPC[namespace]
    if (read?.has(method)) return { tier: 'read', wireMethod }
    if (write?.has(method)) {
      if (!this.allowWrites) {
        throw new InfoAdapterError('write_disabled', `${wireMethod} is a write; enable allowWrites`)
      }
      if (namespace === 'settings' && !this.allowSettingsWrites) {
        throw new InfoAdapterError('settings_write_disabled', 'enable allowSettingsWrites separately')
      }
      if (namespace === 'commands' && method === 'execute' && !this.allowCommandExecution) {
        throw new InfoAdapterError('command_execution_disabled', 'enable allowCommandExecution separately')
      }
      return { tier: 'write', wireMethod }
    }
    throw new InfoAdapterError('method_denied', `${wireMethod} is not in the RPC allowlist`)
  }

  async webRpc(command) {
    const authorization = this.authorizeRpc(command.method)
    if (this.localFirst && LOCAL_ONLY_RPC.has(authorization.wireMethod)) {
      throw new InfoAdapterError('local_data_required', `${authorization.wireMethod} is local/prefetched data and must not cross P2P`, {
        method: authorization.wireMethod,
        policy: 'local-first',
      })
    }
    const payload = command.payload ?? { args: command.args ?? {} }
    assertWirePayload(payload)
    const response = await this.tunnel.rpc(authorization.wireMethod, payload, {
      timeoutMs: asNonNegativeInt(command.timeoutMs, 30_000, 120_000) || 30_000,
    })
    if (this.localFirst) {
      const bytes = jsonByteLength(response.result)
      if (bytes > this.maxRpcResponseBytes) {
        throw new InfoAdapterError('response_too_large', `${authorization.wireMethod} response exceeds ${this.maxRpcResponseBytes} bytes; use local cache or incremental API`, {
          method: authorization.wireMethod,
          bytes,
          limit: this.maxRpcResponseBytes,
          policy: 'local-first',
        })
      }
    }
    return {
      method: authorization.wireMethod,
      tier: typeof authorization === 'string' ? authorization : authorization.tier,
      rpcId: response.rpcId,
      httpStatus: response.status,
      result: response.result,
    }
  }

  async webFetch(command) {
    const url = parseLocalPath(command.path)
    const route = WEB_FETCH_ROUTES.get(url.pathname)
    if (!route) throw new InfoAdapterError('fetch_path_denied', `${url.pathname} is not an allowed fetch path`)
    if (this.localFirst && LOCAL_ONLY_FETCH_KINDS.has(route.kind)) {
      throw new InfoAdapterError('local_data_required', `${url.pathname} (${route.kind}) is local/prefetched data and must not cross P2P`, {
        path: url.pathname,
        kind: route.kind,
        policy: 'local-first',
      })
    }
    const method = String(command.method ?? 'GET').toUpperCase()
    if (!route.methods.has(method)) {
      throw new InfoAdapterError('fetch_method_denied', `${method} is not allowed for ${url.pathname}`)
    }
    if (route.requiresUploads && !this.allowUploads) {
      throw new InfoAdapterError('uploads_disabled', 'enable allowUploads before forwarding file bytes')
    }
    if (route.requiresWrites && !this.allowWrites) {
      throw new InfoAdapterError('write_disabled', `${url.pathname} requires allowWrites`)
    }
    if (route.syntheticEmptyApps) {
      const body = Buffer.from(JSON.stringify({ apps: [] }), 'utf8')
      return {
        path: url.pathname,
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        bodyBase64: body.toString('base64'),
        byteLength: body.length,
      }
    }
    const bodyBase64 = command.bodyBase64
    if (bodyBase64 !== undefined) {
      const bytes = Buffer.from(bodyBase64, 'base64')
      if (bytes.length > this.maxFetchRequestBytes) {
        throw new InfoAdapterError('request_too_large', `request exceeds ${this.maxFetchRequestBytes} bytes`)
      }
    }
    const headers = {}
    for (const name of ['content-type', 'accept', 'if-none-match']) {
      const value = command.headers?.[name] ?? command.headers?.[name.toLowerCase()]
      if (typeof value === 'string' && value) headers[name] = value
    }
    const response = await this.tunnel.genericFetch(`${url.pathname}${url.search}`, {
      method,
      headers,
      bodyBase64,
      timeoutMs: asNonNegativeInt(command.timeoutMs, 30_000, 120_000) || 30_000,
    })
    if (response.byteLength > this.maxFetchResponseBytes) {
      throw new InfoAdapterError('response_too_large', `response exceeds ${this.maxFetchResponseBytes} bytes`, {
        bytes: response.byteLength,
      })
    }
    return {
      path: url.pathname,
      status: response.status,
      headers: response.headers,
      bodyBase64: response.bodyBase64,
      byteLength: response.byteLength,
    }
  }

  async webBundle(command) {
    const url = parseLocalPath(command.path)
    if (url.pathname !== '/plugins' && !url.pathname.startsWith('/plugins/')) {
      throw new InfoAdapterError('bundle_path_denied', 'only /plugins Client bundles are served by webBundle')
    }
    if (this.localFirst) {
      throw new InfoAdapterError('local_asset_required', 'plugin UI bundles are static assets and must be preloaded/cached on the client, not transferred over P2P', {
        path: url.pathname,
        policy: 'local-first',
      })
    }
    const response = await this.tunnel.genericFetch(`${url.pathname}${url.search}`, {
      method: 'GET',
      timeoutMs: asNonNegativeInt(command.timeoutMs, 60_000, 120_000) || 60_000,
    })
    if (response.status !== 200) {
      throw new InfoAdapterError('bundle_http_error', `bundle returned HTTP ${response.status}`)
    }
    if (response.byteLength > this.maxBundleBytes) {
      throw new InfoAdapterError('bundle_too_large', `bundle exceeds ${this.maxBundleBytes} bytes`)
    }
    return {
      path: url.pathname,
      status: response.status,
      headers: response.headers,
      bodyBase64: response.bodyBase64,
      byteLength: response.byteLength,
    }
  }

  authorizeStream(rawMethod) {
    if (rawMethod === '$events') return { wireMethod: '$events', uplink: false }
    const { namespace, method, wireMethod } = normalizeRpcMethod(rawMethod)
    if (!STREAM_RPC[namespace]?.has(method)) {
      throw new InfoAdapterError('stream_method_denied', `${wireMethod} is not an allowed stream`)
    }
    const uplink = UPLINK_STREAMS.has(wireMethod)
    if (uplink && !this.allowWrites) {
      throw new InfoAdapterError('write_disabled', `${wireMethod} uplink requires allowWrites`)
    }
    return { wireMethod, uplink }
  }

  async streamOpen(command) {
    const authorization = this.authorizeStream(command.method)
    const payload = command.payload ?? { args: command.args ?? {} }
    assertWirePayload(payload)
    const tunnelId = await this.tunnel.openStream(authorization.wireMethod, payload)
    const streamId = `info-stream-${cryptoRandomId()}`
    const state = {
      streamId,
      tunnelId,
      method: authorization.wireMethod,
      uplink: authorization.uplink,
      nextSeq: 0,
      latestSeq: 0,
      ackSeq: 0,
      // Contiguous retained events: events[i] has seq = baseSeq + i.
      // head is the number of acked entries still awaiting compaction.
      events: [],
      baseSeq: 1,
      head: 0,
      done: false,
      closed: false,
      cancelRequested: false,
      waiters: [],
      pumpPromise: null,
    }
    this.streams.set(streamId, state)
    state.pumpPromise = this.pumpStream(state)
    return { streamId, method: authorization.wireMethod, uplink: authorization.uplink === true }
  }

  requireStream(streamId) {
    const state = this.streams.get(String(streamId))
    if (!state) throw new InfoAdapterError('unknown_stream', `unknown streamId: ${String(streamId)}`)
    return state
  }

  acknowledge(state, ackSeq) {
    if (ackSeq == null) return
    const target = Number(ackSeq)
    if (!Number.isSafeInteger(target) || target < 0 || target > state.latestSeq) {
      throw new InfoAdapterError('invalid_ack', `ackSeq must be between 0 and ${state.latestSeq}`)
    }
    if (target > state.ackSeq) state.ackSeq = target
    state.head = Math.min(state.events.length, Math.max(state.head, state.ackSeq - state.baseSeq + 1))
    // Physically release acknowledged events once the dead prefix is large
    // enough to matter; O(1) per poll in the common case.
    if (state.head >= 4096 && state.head * 2 >= state.events.length) {
      state.events.splice(0, state.head)
      state.baseSeq += state.head
      state.head = 0
    }
  }

  notifyWaiters(state) {
    for (const waiter of state.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  appendTunnelEvents(state, events) {
    let terminal = false
    for (const event of events) {
      const seq = ++state.nextSeq
      // The event object is freshly built per tunnel frame and owned by this
      // stream once drained; attach seq in place instead of cloning a large
      // payload object for every frame.
      event.seq = seq
      state.events.push(event)
      state.latestSeq = seq
      if (event.done === true || event.kind === 'end' || event.kind === 'error') {
        state.done = true
        terminal = true
      }
    }
    if (events.length) this.notifyWaiters(state)
    return terminal
  }

  /**
   * Continuously drain HostTunnel into the adapter buffer, independent of
   * client polling. Without this, a burst of host events (long history load)
   * can exceed the tunnel's raw queue before the next streamPoll arrives.
   */
  async pumpStream(state) {
    let terminal = false
    try {
      while (!state.closed && !terminal) {
        let poll
        try {
          poll = await this.tunnel.streamPoll(state.tunnelId, {
            waitMs: this.pumpWaitMs,
            maxEvents: this.pumpBatchEvents,
          })
        } catch (error) {
          if (state.closed) break
          if (!state.done) {
            this.appendTunnelEvents(state, [{
              kind: 'error',
              streamId: state.streamId,
              done: true,
              error: {
                code: error?.code || 'tunnel/pump-failed',
                message: error?.message || String(error),
                details: error?.details || {},
              },
            }])
          }
          break
        }
        if (poll.events.length) terminal = this.appendTunnelEvents(state, poll.events)
        if (!terminal && poll.serverDone && poll.events.length === 0) {
          // Tunnel reports done with no remaining frames and no terminal frame
          // was seen: synthesize one end so the pump cannot spin on an empty
          // done queue. If this batch simply stopped before a terminal frame
          // that is still queued, keep draining instead.
          terminal = this.appendTunnelEvents(state, [{ kind: 'end', streamId: state.streamId, done: true }])
          break
        }
      }
    } finally {
      if (!state.closed) this.notifyWaiters(state)
      state.pumpPromise = null
    }
  }

  async streamPoll(command) {
    const state = this.requireStream(command.streamId)
    this.acknowledge(state, command.ackSeq)
    const afterSeq = asNonNegativeInt(command.afterSeq ?? command.cursor ?? state.ackSeq, state.ackSeq, state.latestSeq)
    const requestedEvents = asNonNegativeInt(command.maxEvents, 100, Number.MAX_SAFE_INTEGER) || 100
    const maxEvents = Math.min(requestedEvents, this.maxStreamPollEvents)
    const waitMs = asNonNegativeInt(command.waitMs, 0, 5_000)

    if (afterSeq < state.ackSeq) {
      return {
        streamId: state.streamId,
        events: [],
        gap: true,
        resetRequired: true,
        latestSeq: state.latestSeq,
        ackSeq: state.ackSeq,
        serverDone: state.done,
      }
    }

    const startAfter = () => Math.max(state.head, afterSeq - state.baseSeq + 1)
    if (state.events.length <= startAfter() && !state.done && waitMs > 0) {
      await new Promise(resolve => {
        const waiter = { resolve, timer: null }
        waiter.timer = setTimeout(() => {
          const index = state.waiters.indexOf(waiter)
          if (index >= 0) state.waiters.splice(index, 1)
          resolve()
        }, waitMs)
        state.waiters.push(waiter)
      })
    }

    const start = startAfter()
    let events = []
    if (this.localFirst) {
      let bytes = 0
      for (let i = start; i < state.events.length && events.length < maxEvents; i++) {
        const event = state.events[i]
        const eventBytes = jsonByteLength(event) + 1
        if (events.length > 0 && bytes + eventBytes > this.maxStreamPollBytes) break
        if (events.length === 0 && eventBytes > this.maxStreamPollBytes) {
          throw new InfoAdapterError('stream_event_too_large', `single stream event exceeds ${this.maxStreamPollBytes} bytes; history/snapshots must be local, not sent over P2P`, {
            bytes: eventBytes,
            limit: this.maxStreamPollBytes,
            seq: event?.seq ?? null,
            policy: 'local-first',
          })
        }
        events.push(event)
        bytes += eventBytes
      }
    } else {
      events = state.events.slice(start, start + maxEvents)
    }
    const terminalReturned = events.some(event => event.done === true || event.kind === 'end' || event.kind === 'error')
    const retained = Math.max(0, state.events.length - state.head)
    return {
      streamId: state.streamId,
      events,
      gap: false,
      latestSeq: state.latestSeq,
      ackSeq: state.ackSeq,
      earliestSeq: retained ? state.baseSeq + state.head : state.latestSeq + 1,
      done: terminalReturned,
      serverDone: state.done,
      queueDepth: Math.max(0, state.events.length - (start + events.length)),
      cancelRequested: state.cancelRequested,
    }
  }

  async streamAck(command) {
    const state = this.requireStream(command.streamId)
    this.acknowledge(state, command.ackSeq ?? command.seq)
    return { streamId: state.streamId, ackSeq: state.ackSeq, retained: Math.max(0, state.events.length - state.head) }
  }

  async streamSend(command) {
    const state = this.requireStream(command.streamId)
    if (!state.uplink) throw new InfoAdapterError('uplink_denied', `${state.method} does not allow Client uplink`)
    if (!this.allowWrites) throw new InfoAdapterError('write_disabled', `${state.method} uplink requires allowWrites`)
    this.tunnel.streamSend(state.tunnelId, command.value)
    return { streamId: state.streamId, sent: true }
  }

  async streamEnd(command) {
    const state = this.requireStream(command.streamId)
    if (!state.uplink) throw new InfoAdapterError('uplink_denied', `${state.method} does not allow Client uplink`)
    if (!this.allowWrites) throw new InfoAdapterError('write_disabled', `${state.method} uplink requires allowWrites`)
    this.tunnel.streamEnd(state.tunnelId)
    return { streamId: state.streamId, ended: true }
  }

  async streamCancel(command) {
    const state = this.requireStream(command.streamId)
    this.tunnel.streamCancel(state.tunnelId)
    state.cancelRequested = true
    return { streamId: state.streamId, cancelled: true }
  }

  async streamClose(command) {
    const state = this.requireStream(command.streamId)
    state.closed = true
    this.notifyWaiters(state)
    await this.tunnel.streamClose(state.tunnelId)
    this.streams.delete(state.streamId)
    return { streamId: state.streamId, closed: true }
  }

  async close() {
    for (const state of this.streams.values()) {
      state.closed = true
      this.notifyWaiters(state)
      await this.tunnel.streamClose(state.tunnelId).catch(() => {})
    }
    this.streams.clear()
  }
}

let fallbackCounter = 0
function cryptoRandomId() {
  // Node has globalThis.crypto.randomUUID; keep a deterministic fallback for
  // older Electron Node runtimes without adding an import solely for this.
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  fallbackCounter += 1
  return `${Date.now().toString(36)}-${fallbackCounter}`
}

export { READ_RPC, WRITE_RPC, STREAM_RPC, WEB_FETCH_ROUTES, NAMESPACE_ALIASES }
export default InfoHostAdapter
