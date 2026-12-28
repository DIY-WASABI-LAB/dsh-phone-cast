/**
 * DSH tool exposing the sync client's desktop extension RPC to the model.
 *
 * The tool is deliberately session-bound: it only works while the calling
 * Session's original execHostPolicy selection is the registered sync host.
 * Sensitive operations block on the sync client's native confirmation (30-60s).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOOL_NAME = 'sync_desktop';

const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      message: { type: 'string' },
      data: { type: 'object', additionalProperties: true },
    },
    required: ['ok', 'message'],
    additionalProperties: false,
  },
  render: (_args, value) => [{
    type: 'text',
    text: typeof value?.message === 'string' ? value.message : '同步端桌面操作已结束。',
  }],
};

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['status', 'screenshot', 'windows_list', 'windows_focus', 'clipboard_get', 'clipboard_set', 'open', 'input', 'audit_tail'],
      description: 'Desktop action to perform on the sync computer.',
    },
    target: { type: 'string', description: 'Target path/URL/app for action "open".' },
    hwnd: { type: 'string', description: 'Window handle for action "windows_focus".' },
    text: { type: 'string', description: 'Text for action "clipboard_set".' },
    region: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        w: { type: 'number' },
        h: { type: 'number' },
      },
      additionalProperties: false,
      description: 'Optional screen region for action "screenshot".',
    },
    events: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'Input events for action "input" (mouse.move/click/scroll, key.press/type).',
    },
    limit: { type: 'integer', description: 'Entry count for action "audit_tail" (1-100).' },
  },
  required: ['action'],
  additionalProperties: false,
};

const ACTIONS = new Map([
  ['status', { method: 'system.status', params: () => ({}), timeoutMs: 12000 }],
  ['audit_tail', { method: 'audit.tail', params: (args) => ({ limit: Math.min(100, Math.max(1, Number(args.limit) || 20)) }), timeoutMs: 12000 }],
  ['clipboard_get', { method: 'clipboard.get', params: () => ({}), timeoutMs: 65000 }],
  ['clipboard_set', { method: 'clipboard.set', params: (args) => ({ text: String(args.text ?? '') }), timeoutMs: 65000 }],
  ['windows_list', { method: 'desktop.windows.list', params: () => ({}), timeoutMs: 65000 }],
  ['windows_focus', { method: 'desktop.windows.focus', params: (args) => ({ hwnd: String(args.hwnd ?? '') }), timeoutMs: 65000 }],
  ['open', { method: 'desktop.open', params: (args) => ({ target: String(args.target ?? '') }), timeoutMs: 65000 }],
  ['input', { method: 'desktop.input', params: (args) => ({ events: Array.isArray(args.events) ? args.events : [] }), timeoutMs: 65000 }],
  ['screenshot', { method: 'desktop.screenshot', params: (args) => (args.region ? { region: args.region } : {}), timeoutMs: 65000 }],
]);

function cleanMessage(text) {
  return String(text || '').slice(0, 2000);
}

function summarizeScreenshot(value, args) {
  const base64 = typeof value?.dataBase64 === 'string' ? value.dataBase64 : '';
  if (!base64) return summarize(value);
  const dir = path.join(os.tmpdir(), 'dsh-sync-desktop');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const file = path.join(dir, `sync-screenshot-${Date.now()}.png`);
  try { fs.writeFileSync(file, Buffer.from(base64, 'base64')); } catch (error) {
    return `截图已返回（${value.width || '?'}x${value.height || '?'}），但保存到本机失败：${error?.message || error}`;
  }
  const bounds = args?.region
    ? ` 区域 x=${value.x ?? args.region.x ?? '?'} y=${value.y ?? args.region.y ?? '?'} w=${value.width ?? args.region.w ?? '?'} h=${value.height ?? args.region.h ?? '?'}`
    : ` ${value.width || '?'}x${value.height || '?'}`;
  return `同步端桌面截图已保存：${file}（${value.bytes || base64.length} bytes，${value.mime || 'image/png'}${bounds}）。`;
}

function summarize(value) {
  if (value === undefined || value === null) return '完成（无返回数据）';
  const text = JSON.stringify(value);
  return cleanMessage(text.length > 4000 ? `${text.slice(0, 4000)}…（已截断）` : text);
}

/**
 * Register the sync desktop tool on the DSH host.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./sync-exec-host.js').SyncExecHostProvider} provider
 */
export function registerSyncDesktopTool(ctx, provider) {
  ctx.inject(['tools'], (scope) => {
    if (!scope.tools?.register) return;
    scope.effect(() => scope.tools.register({
      name: TOOL_NAME,
      // The tool calls the sync host's /rpc itself and gates execution on the
      // session's execHostPolicy; declare it host-independent so DSH does not
      // reject the call with HOST_UNSUPPORTED when the sync host is selected.
      host: 'independent',
      description: 'Operate the desktop of the DIY-GO Windows sync computer: take a screenshot, list/focus windows, open a target, read/write clipboard, and send mouse/keyboard input. '
        + 'Only use this tool when the current Session execution host is the sync computer; first switch the composer execution-host selector to it. '
        + 'Sensitive actions trigger a native confirmation on the sync computer and can block 30-60 seconds. '
        + 'After a timeout, do not retry automatically: check action "status" and "audit_tail" first. '
        + 'For shell commands and file edits on the sync computer, use the normal exec-host tools instead.',
      parameters: TOOL_PARAMETERS,
      output: TOOL_OUTPUT,
      execute: async (args = {}, exec = {}) => {
        try {
          const action = String(args?.action || '').trim();
          const spec = ACTIONS.get(action);
          if (!spec) return { ok: false, message: `未知动作：${action || '(空)'}。可用动作：${[...ACTIONS.keys()].join(', ')}` };
          const agent = exec?.agent;
          if (!agent?.session) return { ok: false, message: 'sync_desktop 需要在一个活动会话中调用。' };
          const policy = provider.getPolicy();
          if (!policy || typeof policy.currentHost !== 'function') {
            return { ok: false, message: 'execHostPolicy 不可用，无法确认当前会话的执行主机。' };
          }
          const current = policy.currentHost(agent.session);
          const registered = provider.registered;
          if (!registered) {
            return { ok: false, message: '同步端执行主机尚未注册，请确认同步端已启动。' };
          }
          if (current?.kind !== 'exec-host' || String(current.id || '') !== String(registered.handle || '')) {
            const active = current?.kind === 'exec-host' ? String(current.id || '') : '本地电脑';
            return { ok: false, message: `当前会话执行主机是「${active}」，不是同步端电脑「${registered.displayName}」。请先在输入框底部执行主机胶囊切换到同步端电脑，再调用 sync_desktop。` };
          }
          if (action === 'windows_focus' && !String(args.hwnd || '').trim()) return { ok: false, message: 'windows_focus 需要 hwnd。' };
          if (action === 'open' && !String(args.target || '').trim()) return { ok: false, message: 'open 需要 target。' };
          if (action === 'input' && (!Array.isArray(args.events) || args.events.length === 0)) return { ok: false, message: 'input 需要非空 events 数组。' };
          if (action === 'clipboard_set' && typeof args.text !== 'string') return { ok: false, message: 'clipboard_set 需要 text 字符串。' };
          const value = await provider.desktopRpc(spec.method, spec.params(args), {
            timeoutMs: spec.timeoutMs,
            signal: exec?.signal,
          });
          const message = action === 'screenshot'
            ? summarizeScreenshot(value, args)
            : `${action} 成功：${summarize(value)}`;
          return { ok: true, message, data: { action, method: spec.method, result: value } };
        } catch (error) {
          const message = error?.message || String(error);
          const hint = /超时|中止/.test(message) ? '' : '（若涉及确认，可能是同步端用户拒绝或桌面扩展被关闭）';
          return { ok: false, message: `${message}${hint}` };
        }
      },
    }), `dsh-phone-cast: ${TOOL_NAME} tool`);
  });
}