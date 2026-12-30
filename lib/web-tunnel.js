/**
 * Lazily created, owner-authenticated HostTunnel for info web actions.
 *
 * The launch URL always comes from ProjectionService.pageUrl(), which reuses
 * webApp.getAdvertisedUrl()/config.webUrl and connection.authenticatedUrl().
 * Commands can select RPC methods and fetch paths, never a target URL.
 */
import { HostTunnel } from './host-tunnel.js';
import { InfoHostAdapter, createDeliveryPolicy } from './info-host-adapter.js';

export const WEB_TUNNEL_ACTIONS = Object.freeze({
  webrpc: 'webRpc',
  webfetch: 'webFetch',
  webbundle: 'webBundle',
  streamopen: 'streamOpen',
  streampoll: 'streamPoll',
  streamack: 'streamAck',
  streamsend: 'streamSend',
  streamend: 'streamEnd',
  streamcancel: 'streamCancel',
  streamclose: 'streamClose',
});

export const WEB_TUNNEL_ACTION_NAMES = Object.freeze(Object.keys(WEB_TUNNEL_ACTIONS));

function loopbackHostname(rawHostname) {
  const hostname = String(rawHostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname === '::1') return true;
  const parts = hostname.split('.');
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part))
    && Number(parts[0]) === 127
    && parts.every(part => Number(part) <= 255);
}

export function assertLoopbackLaunchUrl(launchUrl) {
  const url = new URL(launchUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('web tunnel only supports HTTP(S) loopback targets');
  }
  if (!loopbackHostname(url.hostname)) {
    throw new Error(`web tunnel refuses non-loopback target: ${url.hostname}`);
  }
  if (!url.searchParams.has('token')) {
    throw new Error('web tunnel launch URL has no process token');
  }
  return url;
}

export class WebTunnelManager {
  constructor(options) {
    if (!options || typeof options.getLaunchUrl !== 'function') {
      throw new Error('WebTunnelManager requires getLaunchUrl()');
    }
    this.getLaunchUrl = options.getLaunchUrl;
    this.allowWrites = options.allowWrites ?? true;
    this.allowSettingsWrites = options.allowSettingsWrites ?? true;
    this.allowCommandExecution = options.allowCommandExecution ?? true;
    this.allowUploads = options.allowUploads ?? true;
    this.allowEventAnswers = options.allowEventAnswers ?? true;
    this.deliveryPolicy = createDeliveryPolicy(options);
    this.tunnel = null;
    this.adapter = null;
    this.connectPromise = null;
    this.disposed = false;
  }

  async getAdapter() {
    if (this.disposed) throw new Error('web tunnel manager is disposed');
    if (this.adapter) return this.adapter;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      const launchUrl = await this.getLaunchUrl();
      assertLoopbackLaunchUrl(launchUrl);
      const tunnel = await HostTunnel.fromLaunchUrl(launchUrl);
      const adapter = new InfoHostAdapter({
        tunnel,
        allowWrites: this.allowWrites,
        allowSettingsWrites: this.allowSettingsWrites,
        allowCommandExecution: this.allowCommandExecution,
        allowUploads: this.allowUploads,
        allowEventAnswers: this.allowEventAnswers,
        ...this.deliveryPolicy,
      });
      this.tunnel = tunnel;
      this.adapter = adapter;
      return adapter;
    })().catch(error => {
      this.tunnel = null;
      this.adapter = null;
      throw error;
    }).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  getDeliveryPolicy() {
    return {
      ...this.deliveryPolicy,
      localOnlyRpcMethods: [...this.deliveryPolicy.localOnlyRpcMethods],
      localOnlyFetchKinds: [...this.deliveryPolicy.localOnlyFetchKinds],
      localOnlyActions: [...this.deliveryPolicy.localOnlyActions],
    };
  }

  /** Close cached streams and the WebSocket; the next request re-authenticates. */
  async reset() {
    const pending = this.connectPromise;
    if (pending) await pending.catch(() => {});
    const tunnel = this.tunnel;
    const adapter = this.adapter;
    this.tunnel = null;
    this.adapter = null;
    if (adapter) await adapter.close().catch(() => {});
    if (tunnel) await tunnel.close().catch(() => {});
  }

  isAuthenticationFailure(command, response) {
    if (!response || response.ok !== false) {
      if (command.action === 'webFetch' && response?.ok === true && response.status === 401) {
        const method = String(command.method || 'GET').toUpperCase();
        return method === 'GET' || method === 'HEAD';
      }
      return false;
    }
    if (command.action !== 'webRpc') return false;
    return response.error?.code === 'RPC_HTTP_ERROR'
      && Number(response.error?.details?.status) === 401;
  }

  async handle(command) {
    if (this.disposed) throw new Error('web tunnel manager is disposed');
    let adapter = await this.getAdapter();
    let response = await adapter.handleInfoCommand(command);

    // A stale Cookie after a Host restart is safe to retry only for unary RPC
    // (401 means dispatch never ran) or idempotent GET/HEAD fetch. Never replay
    // writes/uploads or stream opens automatically.
    if (this.isAuthenticationFailure(command, response)) {
      await this.reset();
      adapter = await this.getAdapter();
      response = await adapter.handleInfoCommand(command);
    }
    return response;
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.connectPromise;
    if (pending) await pending.catch(() => {});
    const tunnel = this.tunnel;
    const adapter = this.adapter;
    this.tunnel = null;
    this.adapter = null;
    if (adapter) await adapter.close().catch(() => {});
    if (tunnel) await tunnel.close().catch(() => {});
  }
}

export default WebTunnelManager;
