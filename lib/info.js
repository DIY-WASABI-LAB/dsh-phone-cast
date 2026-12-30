/**
 * Preset-UI information service for dsh-phone-cast.
 *
 * The phone/sync clients no longer need the desktop screen as JPEG frames.
 * Instead they exchange small JSON commands with this service:
 *   { "v": 1, "op": "info", "action": "list" }
 * The reply is a normal OpenAI chat content string containing one JSON object:
 *   { "v": 1, "ok": true, "op": "info", "action": "list", ... }
 *
 * Only session metadata and conversation content cross the P2P link. No
 * browser page, screenshot, or input event is involved in this path.
 */
import { randomUUID } from 'node:crypto';
import { WEB_TUNNEL_ACTIONS, WEB_TUNNEL_ACTION_NAMES } from './web-tunnel.js';

export const INFO_PROTOCOL = 1;
export const INFO_ACTIONS = Object.freeze([
  'hello', 'list', 'open', 'poll', 'send', 'create', 'cancel', 'archive',
  'models', 'selectmodel', 'web', 'manage', ...WEB_TUNNEL_ACTION_NAMES,
]);

const DEFAULT_MESSAGE_LIMIT = 40;
const MAX_MESSAGE_LIMIT = 120;
const MAX_USER_TEXT = 12000;
const MAX_ASSISTANT_TEXT = 16000;
const MAX_REASONING_TEXT = 8000;
const MAX_TOOL_RESULT_TEXT = 3000;
const MAX_TOOL_ARGS_TEXT = 4000;
const MAX_PROMPT_TEXT = 200000;
const CALL_TIMEOUT_MS = 15000;

export class InfoError extends Error {
  constructor(message, code = 'info_error', status = 400) {
    super(message);
    this.name = 'InfoError';
    this.type = code;
    this.status = status;
  }
}

function timeoutSignal(ms = CALL_TIMEOUT_MS) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms);
    }
  } catch {
    // fall through to a manual controller
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return controller.signal;
}

function stringOf(value) {
  return typeof value === 'string' ? value : '';
}

function oneLine(value) {
  return stringOf(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(value, max) {
  const text = stringOf(value);
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n…（已截断）`, truncated: true };
}

// DSH injects runtime context into the model-visible message list as extra
// user messages. They are not part of the owner's conversation and must not
// show up as user bubbles in the preset UI.
function hiddenUserText(raw) {
  const text = stringOf(raw).replace(/^\s+/, '');
  if (text.startsWith('<system-reminder>')) return true;
  if (/^Time sampled while preparing turn\b/.test(text)) return true;
  return false;
}

function isInternalUserMessage(message) {
  if (message?.role !== 'user') return false;
  const content = Array.isArray(message?.content) ? message.content : [];
  if (!content.length) return false;
  const textBlocks = content.filter((block) => block && block.type === 'text');
  if (!textBlocks.length || textBlocks.length !== content.length) return false;
  return textBlocks.every((block) => hiddenUserText(block.text));
}

function normalizedLimit(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_MESSAGE_LIMIT;
  return Math.max(1, Math.min(MAX_MESSAGE_LIMIT, Math.floor(value)));
}

function workspaceTitle(workspace) {
  return oneLine(workspace?.title || workspace?.path || workspace?.id) || String(workspace?.id || '未命名工作区');
}

/**
 * Convert one DSH model-visible message into display blocks. The client is a
 * preset interface, so system/developer prompts are never exposed; only the
 * conversation itself and compact tool hints are returned.
 */
function convertMessage(message, index) {
  const role = stringOf(message?.role) || 'assistant';
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') return null;
  const blocks = [];
  const content = Array.isArray(message?.content)
    ? message.content
    : (typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : []);
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const type = stringOf(block.type);
    if (type === 'text') {
      if (role === 'user' && hiddenUserText(block.text)) continue;
      const max = role === 'tool' ? MAX_TOOL_RESULT_TEXT : (role === 'user' ? MAX_USER_TEXT : MAX_ASSISTANT_TEXT);
      const value = clip(block.text, max);
      blocks.push({ type: 'text', text: value.text, truncated: value.truncated });
      continue;
    }
    if (type === 'reasoning') {
      const value = clip(block.text, MAX_REASONING_TEXT);
      blocks.push({ type: 'reasoning', text: value.text, truncated: value.truncated });
      continue;
    }
    if (type === 'tool-call') {
      const value = clip(typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}), MAX_TOOL_ARGS_TEXT);
      blocks.push({
        type: 'tool-call',
        id: stringOf(block.id),
        name: stringOf(block.name) || '工具',
        arguments: value.text,
        truncated: value.truncated,
      });
      continue;
    }
    if (type === 'image') {
      const attachment = block.attachment || {};
      blocks.push({
        type: 'image',
        name: stringOf(attachment.name),
        mediaType: stringOf(attachment.mediaType),
        width: Number(attachment.width) || 0,
        height: Number(attachment.height) || 0,
      });
      continue;
    }
    if (type === 'file') {
      const attachment = block.attachment || {};
      blocks.push({
        type: 'file',
        name: stringOf(attachment.name),
        bytes: Number(attachment.bytes) || 0,
      });
    }
  }
  const result = {
    id: stringOf(message?.id) || `message-${index}`,
    role,
    blocks,
  };
  if (!blocks.length) return null;
  if (role === 'tool' && message?.toolCallId) result.toolCallId = stringOf(message.toolCallId);
  return result;
}

function convertPromptParts(content) {
  const parts = Array.isArray(content) ? content : (typeof content === 'string' ? [{ type: 'text', text: content }] : []);
  const blocks = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') {
      const value = clip(part.text, MAX_USER_TEXT);
      blocks.push({ type: 'text', text: value.text, truncated: value.truncated });
    } else if (part.type === 'image') {
      blocks.push({ type: 'image', name: stringOf(part.name), mediaType: stringOf(part.mediaType) });
    }
  }
  return blocks;
}

function convertState(state) {
  const queue = Array.isArray(state?.queue) ? state.queue.map((item) => ({
    id: stringOf(item?.id),
    placement: stringOf(item?.placement),
    blocks: convertPromptParts(item?.content),
  })) : [];
  return {
    active: state?.active === true,
    running: state?.running === true,
    pendingInput: Array.isArray(state?.pendingInput) ? state.pendingInput.map(String) : [],
    queue,
    activity: state?.activity && typeof state.activity === 'object' ? {
      phase: stringOf(state.activity.phase) || 'running',
      label: stringOf(state.activity.label) || '正在处理',
      tool: stringOf(state.activity.tool),
      startedAt: Number(state.activity.startedAt) || 0,
      turn: Number(state.activity.turn) || 0,
      step: Number(state.activity.step) || 0,
    } : null,
  };
}

export class InfoService {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx;
    this.config = config;
    this.webTunnel = options.webTunnel || null;
  }

  service(name) {
    try {
      if (typeof this.ctx?.get === 'function') {
        const found = this.ctx.get(name);
        if (found) return found;
      }
    } catch {
      // optional service lookup must never break the HTTP handler
    }
    try {
      return this.ctx?.[name];
    } catch {
      return undefined;
    }
  }

  requireService(name) {
    const found = this.service(name);
    if (!found) {
      throw new InfoError(`当前 DSH 没有 ${name} 服务，无法使用预设界面`, 'service_unavailable', 503);
    }
    return found;
  }

  async handle(command) {
    if (!command || typeof command !== 'object' || command.op !== 'info') {
      throw new InfoError('不是信息命令', 'not_an_info_command', 400);
    }
    if (command.v != null && Number(command.v) !== 1) {
      throw new InfoError(`unsupported info protocol version: ${command.v}`, 'unsupported_version', 400);
    }
    const action = stringOf(command.action).toLowerCase();
    if (!INFO_ACTIONS.includes(action)) {
      throw new InfoError(`未知的预设界面操作：${action || '(空)'}`, 'unknown_action', 400);
    }
    const webTunnelAction = WEB_TUNNEL_ACTIONS[action];
    if (webTunnelAction) {
      if (!this.webTunnel) {
        throw new InfoError('当前 DSH 没有可用的 Web Tunnel', 'web_tunnel_unavailable', 503);
      }
      // Existing info actions above retain their original behavior. These
      // actions only enter the allowlisted HostTunnel adapter.
      return this.webTunnel.handle({ ...command, action: webTunnelAction });
    }
    const policy = this.webTunnel && typeof this.webTunnel.getDeliveryPolicy === 'function'
      ? this.webTunnel.getDeliveryPolicy()
      : null;
    const localFirst = policy?.localFirst === true;
    // 会话列表、模型目录属于可预置的静态/全量数据，localFirst 下禁止经 P2P 整包搬运。
    if (localFirst && (action === 'list' || action === 'models')) {
      throw new InfoError(`${action} 属于本地预置数据，必须从本地缓存读取，不得经 P2P 搬运`, 'local_data_required', 400);
    }
    let result;
    if (action === 'hello') result = this.hello();
    else if (action === 'list') result = await this.list();
    else if (action === 'open') result = await this.open(command);
    else if (action === 'poll') result = await this.poll(command);
    else if (action === 'send') result = await this.send(command);
    else if (action === 'create') result = await this.create(command);
    else if (action === 'cancel') result = await this.cancel(command);
    else if (action === 'archive') result = await this.archive(command);
    else if (action === 'models') result = await this.models(command);
    else if (action === 'selectmodel') result = await this.selectModel(command);
    else if (action === 'web') result = await this.web(command);
    else if (action === 'manage') result = await this.manage(command);
    else throw new InfoError('未知的预设界面操作', 'unknown_action', 400);
    if (localFirst) {
      const bytes = Buffer.byteLength(JSON.stringify(result ?? null) ?? 'null', 'utf8');
      const limit = policy.maxRpcResponseBytes ?? policy.maxFetchResponseBytes ?? 131072;
      if (bytes > limit) {
        throw new InfoError(`legacy info ${action} 响应 ${bytes} 字节，超过 P2P 本地优先上限 ${limit}；请改用本地缓存或增量接口`, 'response_too_large', 413);
      }
    }
    return result;
  }

  hello() {
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'hello',
      service: 'dsh-phone-cast',
      model: this.config.model,
      actions: INFO_ACTIONS.slice(),
      projection: true,
      ...(this.webTunnel && typeof this.webTunnel.getDeliveryPolicy === 'function'
        ? { capabilities: { deliveryPolicy: this.webTunnel.getDeliveryPolicy() } }
        : {}),
      generatedAt: Date.now(),
    };
  }

  async readState(sessionId) {
    const controller = this.requireService('sessionController');
    if (typeof controller.state !== 'function') {
      throw new InfoError('当前 DSH 不支持会话状态查询', 'session_state_unavailable', 503);
    }
    let state;
    try {
      state = await controller.state({ sessionId }, timeoutSignal());
    } catch (error) {
      throw this.mapError(error, '读取会话状态失败');
    }
    if (!state || state.running !== true) return { ...state, activity: null };
    try {
      state = { ...state, activity: await this.readActivity(sessionId) };
    } catch {
      // Activity is progressive enhancement; core state must still render.
      state = { ...state, activity: null };
    }
    return state;
  }

  async readActivity(sessionId) {
    const query = this.service('sessionQuery');
    if (!query || typeof query.inspectSession !== 'function') return null;
    const events = await query.inspectSession(sessionId, (session) => {
      const seq = Number(session?.seq) || 0;
      const start = Math.max(0, seq - 40);
      return session.snapshotEvents(start, seq).map((event) => ({
        type: stringOf(event?.type),
        time: Number(event?.time) || 0,
        turn: Number(event?.data?.turn) || 0,
        step: Number(event?.data?.step) || 0,
        callId: stringOf(event?.data?.callId || event?.data?.message?.toolCallId || event?.data?.message?.source?.callId),
        name: stringOf(event?.data?.name),
      }));
    }, timeoutSignal(4000));
    const pendingTools = new Map();
    let lastStep = null;
    for (const event of Array.isArray(events) ? events : []) {
      if (event.type === 'tool/call' && event.callId) {
        pendingTools.set(event.callId, event);
      } else if (event.type === 'tool/result') {
        // Tool result data carries the call id in message.source/toolCallId;
        // lightweight projection above intentionally only keeps callId when
        // the event itself exposes it. Clearing the newest pending call is
        // sufficient for the single-active-tool common case.
        if (event.callId && pendingTools.has(event.callId)) pendingTools.delete(event.callId);
        else if (pendingTools.size) pendingTools.delete(pendingTools.keys().next().value);
      } else if (event.type === 'step/start') {
        lastStep = event;
      } else if (event.type === 'turn/end') {
        pendingTools.clear();
        lastStep = null;
      }
    }
    if (pendingTools.size) {
      const tool = Array.from(pendingTools.values()).pop();
      return {
        phase: 'tool',
        label: '正在调用工具',
        tool: tool.name || '工具',
        startedAt: tool.time || Date.now(),
        turn: tool.turn,
        step: tool.step,
      };
    }
    return {
      phase: 'analyzing',
      label: '正在分析请求',
      tool: '',
      startedAt: lastStep?.time || Date.now(),
      turn: lastStep?.turn || 0,
      step: lastStep?.step || 0,
    };
  }

  async readSummaries() {
    const controller = this.requireService('sessionController');
    if (typeof controller.list !== 'function') {
      throw new InfoError('当前 DSH 不支持会话列表', 'session_list_unavailable', 503);
    }
    try {
      const listing = await controller.list({}, timeoutSignal());
      const items = Array.isArray(listing) ? listing : listing?.items;
      if (!Array.isArray(items)) throw new Error('会话列表返回格式不正确');
      return items;
    } catch (error) {
      throw this.mapError(error, '读取会话列表失败');
    }
  }

  async readTitles(ids) {
    const unique = [...new Set((ids || []).map(String).filter(Boolean))];
    const titles = new Map();
    if (!unique.length) return titles;
    const query = this.service('sessionQuery');
    if (!query || typeof query.readTitleSnapshots !== 'function') return titles;
    try {
      const results = await query.readTitleSnapshots(unique, timeoutSignal(10000));
      if (!Array.isArray(results)) return titles;
      for (const result of results) {
        if (!result || result.status !== 'fulfilled') continue;
        const snapshot = result.value?.title;
        const title = typeof snapshot === 'string' ? snapshot : stringOf(snapshot?.title);
        if (title && result.sessionId) titles.set(String(result.sessionId), oneLine(title));
      }
    } catch {
      // Titles are decorative; session content still works without them.
    }
    return titles;
  }

  archivedIds() {
    const registry = this.service('workspaceRegistry');
    const value = registry?.archivedSessionIds;
    return new Set(Array.isArray(value) ? value.map(String) : []);
  }

  visibleWorkspaces() {
    const registry = this.service('workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') return [];
    try {
      return Array.isArray(registry.list()) ? registry.list() : [];
    } catch {
      return [];
    }
  }

  async list() {
    const summaries = await this.readSummaries();
    const archived = this.archivedIds();
    const byId = new Map(summaries.map((item) => [String(item.sessionId), item]));
    const workspaces = this.visibleWorkspaces();
    const hidden = (summary) => !summary
      || summary.blank === true
      || summary.origin === 'subagent'
      || archived.has(String(summary.sessionId));
    const groups = [];
    const drafts = [];
    const seen = new Set();

    for (const workspace of workspaces) {
      const ids = [];
      for (const rawId of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
        const sessionId = String(rawId);
        if (seen.has(sessionId)) continue;
        const summary = byId.get(sessionId);
        if (hidden(summary)) continue;
        seen.add(sessionId);
        ids.push(sessionId);
        drafts.push({
          id: sessionId,
          workspaceId: String(workspace.id || ''),
          workspaceTitle: workspaceTitle(workspace),
          updatedAt: Number(summary.updatedAt) || 0,
          running: summary.running === true,
          agentAvailable: summary.agentAvailable === true,
          blank: false,
        });
      }
      if (ids.length) {
        groups.push({
          id: String(workspace.id || ''),
          title: workspaceTitle(workspace),
          path: stringOf(workspace.path),
          sessionIds: ids,
        });
      }
    }

    // Sessions that are not in any workspace still belong to the owner and
    // remain reachable in the preset UI (especially newly created blank ones).
    const loose = [];
    for (const summary of summaries) {
      const sessionId = String(summary.sessionId);
      if (seen.has(sessionId) || hidden(summary)) continue;
      seen.add(sessionId);
      loose.push(sessionId);
      drafts.push({
        id: sessionId,
        workspaceId: '',
        workspaceTitle: '',
        updatedAt: Number(summary.updatedAt) || 0,
        running: summary.running === true,
        agentAvailable: summary.agentAvailable === true,
        blank: false,
      });
    }
    if (loose.length) {
      groups.push({ id: '', title: '未归类会话', path: '', sessionIds: loose });
    }

    const titles = await this.readTitles(drafts.map((draft) => draft.id));
    const sessions = drafts.map((draft) => ({
      ...draft,
      title: titles.get(draft.id) || '',
    }));
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'list',
      generatedAt: Date.now(),
      workspaces: groups,
      sessions,
    };
  }

  async sessionMeta(sessionId) {
    const summaries = await this.readSummaries();
    const summary = summaries.find((item) => String(item.sessionId) === sessionId);
    const archived = this.archivedIds();
    if (summary && archived.has(sessionId)) {
      throw new InfoError('该会话已归档', 'session_archived', 404);
    }
    if (summary && summary.origin === 'subagent') {
      throw new InfoError('子代理会话不在这里打开', 'session_not_visible', 404);
    }
    let workspaceId = '';
    let workspaceName = '';
    for (const workspace of this.visibleWorkspaces()) {
      if ((Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []).some((id) => String(id) === sessionId)) {
        workspaceId = String(workspace.id || '');
        workspaceName = workspaceTitle(workspace);
        break;
      }
    }
    const titles = await this.readTitles([sessionId]);
    return {
      session: {
        id: sessionId,
        title: titles.get(sessionId) || '',
        workspaceId,
        workspaceTitle: workspaceName,
        updatedAt: Number(summary?.updatedAt) || 0,
        running: summary?.running === true,
        agentAvailable: summary?.agentAvailable === true,
        blank: summary?.blank === true,
      },
    };
  }

  async readHistory(sessionId, limit) {
    const query = this.requireService('sessionQuery');
    if (typeof query.inspectSession !== 'function') {
      throw new InfoError('当前 DSH 不支持会话内容读取', 'session_content_unavailable', 503);
    }
    let snapshot;
    try {
      snapshot = await query.inspectSession(sessionId, (session) => ({
        seq: Number(session?.seq) || 0,
        rawMessages: session?.deriveMessages ? session.deriveMessages() : [],
      }), timeoutSignal(20000));
    } catch (error) {
      throw this.mapError(error, '读取会话内容失败');
    }
    const rawMessages = Array.isArray(snapshot?.rawMessages) ? snapshot.rawMessages : [];
    const visible = rawMessages.filter((message) => message
      && (message.role === 'user' || message.role === 'assistant' || message.role === 'tool')
      && !isInternalUserMessage(message));
    const max = normalizedLimit(limit);
    const start = Math.max(0, visible.length - max);
    const messages = [];
    for (let index = start; index < visible.length; index += 1) {
      const converted = convertMessage(visible[index], index);
      if (converted) messages.push(converted);
    }
    return {
      seq: Number(snapshot?.seq) || 0,
      messages,
      total: visible.length,
      hasMore: start > 0,
      limit: max,
    };
  }

  async manage(command) {
    const resource = stringOf(command.resource);
    if (resource === 'plugins.list') {
      const manager = this.requireService('pluginManager');
      const [plugins, bundles] = await Promise.all([
        manager.listPlugins(),
        typeof manager.listBundles === 'function' ? manager.listBundles().catch(() => []) : Promise.resolve([]),
      ]);
      return { v: INFO_PROTOCOL, ok: true, op: 'info', action: 'manage', resource, plugins, bundles };
    }
    if (resource === 'plugins.set') {
      const manager = this.requireService('pluginManager');
      const id = stringOf(command.id);
      if (!id) throw new InfoError('缺少插件 id', 'bad_plugin_id', 400);
      const value = await manager.setPluginEnabled(id, command.enabled === true);
      return { v: INFO_PROTOCOL, ok: true, op: 'info', action: 'manage', resource, value };
    }
    if (resource === 'tasks.list') {
      const schedule = this.requireService('schedule');
      const tasks = typeof schedule.catalog === 'function'
        ? await schedule.catalog()
        : (await schedule.remoteList({})).items;
      return { v: INFO_PROTOCOL, ok: true, op: 'info', action: 'manage', resource, tasks };
    }
    if (resource === 'tasks.set') {
      const schedule = this.requireService('schedule');
      const id = stringOf(command.id);
      if (!id) throw new InfoError('缺少任务 id', 'bad_task_id', 400);
      const value = await schedule.edit({ id, action: 'update', patch: { active: command.active === true } });
      return { v: INFO_PROTOCOL, ok: true, op: 'info', action: 'manage', resource, value };
    }
    if (resource === 'tasks.run') {
      const schedule = this.requireService('schedule');
      const id = stringOf(command.id);
      if (!id) throw new InfoError('缺少任务 id', 'bad_task_id', 400);
      const value = await schedule.run({ id });
      return { v: INFO_PROTOCOL, ok: true, op: 'info', action: 'manage', resource, value };
    }
    throw new InfoError('未知管理页面操作', 'unknown_manage_resource', 400);
  }

  entryUrl(advertised) {
    try {
      const webServer = this.service('webServer');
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

  async web() {
    const webApp = this.service('webApp');
    const connection = this.service('connection');
    const advertised = stringOf(this.config?.webUrl) ||
      (webApp && typeof webApp.getAdvertisedUrl === 'function' ? stringOf(webApp.getAdvertisedUrl()) : '') ||
      stringOf(process.env.DSH_WEB_URL);
    if (!advertised) throw new InfoError('DSH Web GUI 地址不可用', 'web_unavailable', 503);
    let url = '';
    if (connection && typeof connection.authenticatedUrl === 'function') {
      url = stringOf(connection.authenticatedUrl(advertised));
    }
    if (!url) url = this.entryUrl(advertised);
    if (!url) throw new InfoError('DSH 无法生成登录地址', 'web_auth_unavailable', 503);
    let cookie = '';
    try {
      const response = await fetch(url, { redirect: 'manual', signal: timeoutSignal(10000) });
      const setCookie = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()[0]
        : response.headers.get('set-cookie');
      if (setCookie) cookie = String(setCookie).split(';', 1)[0];
    } catch {
      // Callers can still use the tokenized URL and perform the normal exchange.
    }
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'web',
      url,
      base: advertised,
      cookie,
      generatedAt: Date.now(),
    };
  }

  async readSelectedModel(sessionId) {
    if (!sessionId) return null;
    let summary = null;
    try {
      const summaries = await this.readSummaries();
      summary = summaries.find((item) => String(item?.sessionId) === String(sessionId)) || null;
    } catch {
      summary = null;
    }
    const projection = summary?.projections?.values?.modelSelection;
    const projected = projection?.next || projection?.lastUsed;
    if (projected && stringOf(projected.provider) && stringOf(projected.model)) {
      return {
        provider: stringOf(projected.provider),
        model: stringOf(projected.model),
        reasoningEffort: stringOf(projected.reasoningEffort),
      };
    }
    const query = this.service('sessionQuery');
    if (!query || typeof query.inspectSession !== 'function') return null;
    return query.inspectSession(sessionId, (session) => {
      const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : null;
      const context = typeof session?.requestContext === 'function' ? session.requestContext() : null;
      const headerConfig = header?.config || header;
      const provider = stringOf(headerConfig?.provider || context?.provider);
      const model = stringOf(headerConfig?.model || context?.model);
      if (!provider || !model) return null;
      return {
        provider,
        model,
        reasoningEffort: stringOf(headerConfig?.reasoningEffort),
      };
    }, timeoutSignal(5000));
  }

  async models(command) {
    const controller = this.requireService('sessionController');
    if (typeof controller.modelCatalog !== 'function') {
      throw new InfoError('当前 DSH 不支持模型目录', 'model_catalog_unavailable', 503);
    }
    const catalog = await controller.modelCatalog(timeoutSignal(20000));
    const sessionId = stringOf(command?.sessionId);
    let selected = null;
    if (sessionId) {
      try { selected = await this.readSelectedModel(sessionId); } catch { selected = null; }
    }
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'models',
      catalog,
      selected,
      generatedAt: Date.now(),
    };
  }

  async selectModel(command) {
    const controller = this.requireService('sessionController');
    if (typeof controller.selectModel !== 'function') {
      throw new InfoError('当前 DSH 不支持选择模型', 'model_select_unavailable', 503);
    }
    const sessionId = this.requireSessionId(command);
    const provider = stringOf(command.provider);
    const model = stringOf(command.model);
    if (!provider || !model) throw new InfoError('provider 和 model 不能为空', 'bad_model_selection', 400);
    const request = { sessionId, provider, model };
    const effort = stringOf(command.reasoningEffort);
    if (effort) request.reasoningEffort = effort;
    const value = await controller.selectModel(request, timeoutSignal(30000));
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'selectModel',
      sessionId,
      selected: value?.selected || value || request,
      generatedAt: Date.now(),
    };
  }

  async currentSeq(sessionId) {
    const query = this.requireService('sessionQuery');
    if (typeof query.inspectSession !== 'function') {
      throw new InfoError('当前 DSH 不支持会话内容读取', 'session_content_unavailable', 503);
    }
    try {
      const seq = await query.inspectSession(
        sessionId,
        (session) => Number(session?.seq) || 0,
        timeoutSignal(20000),
      );
      return Number(seq) || 0;
    } catch (error) {
      throw this.mapError(error, '读取会话版本失败');
    }
  }

  async open(command) {
    const sessionId = this.requireSessionId(command);
    const history = await this.readHistory(sessionId, command.limit);
    const state = await this.readState(sessionId);
    const meta = await this.sessionMeta(sessionId);
    let modelSelection = null;
    try { modelSelection = await this.readSelectedModel(sessionId); } catch { modelSelection = null; }
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'open',
      ...meta,
      state: convertState(state),
      modelSelection,
      cursor: history.seq,
      messages: history.messages,
      total: history.total,
      hasMore: history.hasMore,
      limit: history.limit,
      generatedAt: Date.now(),
    };
  }

  async poll(command) {
    const sessionId = this.requireSessionId(command);
    const seqNow = await this.currentSeq(sessionId);
    const after = Number(command.afterSeq);
    const known = Number.isFinite(after);
    if (known && after === seqNow) {
      const state = await this.readState(sessionId);
      return {
        v: INFO_PROTOCOL,
        ok: true,
        op: 'info',
        action: 'poll',
        sessionId,
        changed: false,
        cursor: seqNow,
        state: convertState(state),
        generatedAt: Date.now(),
      };
    }
    const history = await this.readHistory(sessionId, command.limit);
    const latest = await this.readState(sessionId);
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'poll',
      sessionId,
      changed: true,
      cursor: history.seq,
      state: convertState(latest),
      messages: history.messages,
      total: history.total,
      hasMore: history.hasMore,
      limit: history.limit,
      generatedAt: Date.now(),
    };
  }

  requireSessionId(command) {
    const sessionId = stringOf(command?.sessionId).trim();
    if (!sessionId) throw new InfoError('缺少 sessionId', 'missing_session_id', 400);
    return sessionId;
  }

  async resolveAgent(sessionId) {
    const controller = this.requireService('sessionController');
    if (typeof controller.resolveAgent !== 'function') {
      throw new InfoError('当前 DSH 不支持唤醒会话', 'agent_unavailable', 503);
    }
    let resolved;
    try {
      resolved = await controller.resolveAgent(sessionId);
    } catch (error) {
      throw this.mapError(error, '唤醒会话失败');
    }
    if (!resolved || !resolved.agent) {
      const failure = resolved?.error;
      const code = stringOf(failure?.code) || 'session_unavailable';
      const message = stringOf(failure?.message) || '无法唤醒该会话';
      throw new InfoError(message, code, code.includes('not-found') ? 404 : 409);
    }
    return resolved.agent;
  }

  async send(command) {
    const sessionId = this.requireSessionId(command);
    const text = stringOf(command.text).trim();
    const rawAttachments = Array.isArray(command.attachments) ? command.attachments : [];
    if (rawAttachments.length > 8) {
      throw new InfoError('一次最多发送 8 个附件', 'too_many_attachments', 413);
    }
    const attachments = [];
    for (const item of rawAttachments) {
      const receiptId = stringOf(typeof item === 'string' ? item : item?.receiptId);
      if (!receiptId) throw new InfoError('附件缺少 receiptId', 'bad_attachment', 400);
      attachments.push({ receiptId });
    }
    if (!text && !attachments.length) throw new InfoError('消息内容为空', 'empty_message', 400);
    if (text.length > MAX_PROMPT_TEXT) throw new InfoError('消息太长', 'message_too_long', 413);
    const controller = this.requireService('sessionController');
    if (typeof controller.prompt !== 'function') {
      throw new InfoError('当前 DSH 不支持发送消息', 'prompt_unavailable', 503);
    }
    await this.resolveAgent(sessionId);
    const content = [];
    if (text) content.push({ type: 'text', text });
    for (const attachment of attachments) content.push({ type: 'file', receiptId: attachment.receiptId });
    const request = {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content,
    };
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (zone) request.clientTimeZone = zone;
    } catch {
      // timezone is optional
    }
    try {
      await controller.prompt(request, timeoutSignal(30000));
    } catch (error) {
      throw this.mapError(error, '发送消息失败');
    }
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'send',
      sessionId,
      accepted: true,
      generatedAt: Date.now(),
    };
  }

  async create(command) {
    const controller = this.requireService('sessionController');
    if (typeof controller.create !== 'function') {
      throw new InfoError('当前 DSH 不支持新建会话', 'session_create_unavailable', 503);
    }
    const registry = this.service('workspaceRegistry');
    const workspaceId = stringOf(command?.workspaceId).trim();
    let workspace = null;
    if (workspaceId) {
      workspace = registry && typeof registry.get === 'function' ? registry.get(workspaceId) : undefined;
      if (!workspace) throw new InfoError('工作区不存在', 'workspace_not_found', 404);
    } else {
      const workspaces = this.visibleWorkspaces();
      workspace = workspaces.find((item) => item && item.path) || null;
    }
    const request = {};
    if (workspace) {
      if (workspace.id) request.workspaceId = workspace.id;
      else if (workspace.path) request.cwd = workspace.path;
    }
    const preset = stringOf(command?.preset).trim();
    if (preset) request.agentPreset = preset;
    let value;
    try {
      value = await controller.create(request);
    } catch (error) {
      throw this.mapError(error, '新建会话失败');
    }
    const sessionId = stringOf(value?.sessionId);
    if (!sessionId) throw new InfoError('DSH 没有返回新会话编号', 'create_failed', 502);
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'create',
      sessionId,
      workspaceId: workspace ? String(workspace.id || '') : '',
      workspaceTitle: workspace ? workspaceTitle(workspace) : '',
      agentPreset: stringOf(value?.agentPreset) || null,
      generatedAt: Date.now(),
    };
  }

  async cancel(command) {
    const sessionId = this.requireSessionId(command);
    const controller = this.requireService('sessionController');
    if (typeof controller.cancel !== 'function') {
      throw new InfoError('当前 DSH 不支持停止会话', 'cancel_unavailable', 503);
    }
    let value;
    try {
      value = await controller.cancel({ sessionId });
    } catch (error) {
      throw this.mapError(error, '停止会话失败');
    }
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'cancel',
      sessionId,
      accepted: value?.accepted !== false,
      generatedAt: Date.now(),
    };
  }

  async archive(command) {
    const sessionId = this.requireSessionId(command);
    const registry = this.requireService('workspaceRegistry');
    if (typeof registry.archiveSession !== 'function') {
      throw new InfoError('当前 DSH 不支持归档会话', 'archive_unavailable', 503);
    }
    try {
      await registry.archiveSession(sessionId, { stopActivity: true });
    } catch (error) {
      throw this.mapError(error, '归档会话失败');
    }
    return {
      v: INFO_PROTOCOL,
      ok: true,
      op: 'info',
      action: 'archive',
      sessionId,
      archived: true,
      generatedAt: Date.now(),
    };
  }

  mapError(error, fallbackMessage) {
    if (error instanceof InfoError) return error;
    const code = stringOf(error?.code);
    const message = stringOf(error?.message) || fallbackMessage;
    let status = 502;
    if (code.includes('not-found')) status = 404;
    else if (code.includes('busy') || code.includes('writer-held')) status = 409;
    else if (code.includes('cancelled')) status = 499;
    return new InfoError(message, code || 'info_failed', status);
  }
}
