/**
 * Host half of dsh-phone-cast.
 *
 * The plugin starts a loopback-only OpenAI-compatible endpoint. Its single
 * "model" is not an LLM: it renders the DSH Web UI in a headless Edge/Chrome
 * process, returns a JPEG of the viewport, and accepts tap/scroll/text input.
 * The 模型装载器 slot 4 API hub can forward this endpoint over its existing
 * P2P link to a phone client.
 */
import { ProjectionService } from './lib/projection.js';
import { SyncExecHostProvider } from './lib/sync-exec-host.js';
import { registerExecHostUiRoutes } from './lib/exec-host-ui-routes.js';
import { registerSyncDesktopTool } from './lib/desktop-tool.js';

/** Stable Cordis plugin name. */
export const name = 'dsh-phone-cast';

// The Web root and the authenticated URL are looked up lazily at request
// time. Keeping activation independent of optional web-runtime services lets
// the bundle install in headless/CLI profiles and survive DSH service startup
// ordering; a missing service produces a clear projection error instead of
// preventing the plugin from loading.
export const inject = [];

/**
 * Activate the projection service.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config
 */
export async function apply(ctx, config) {
  const service = new ProjectionService(ctx, config || {});
  const syncExecHost = new SyncExecHostProvider(ctx, config || {});
  service.syncExecHost = syncExecHost;
  ctx.effect(() => () => {
    syncExecHost.dispose();
    service.dispose();
  }, 'dsh-phone-cast: projection service');
  try {
    await service.start();
    syncExecHost.start();
    registerExecHostUiRoutes(ctx, syncExecHost);
    registerSyncDesktopTool(ctx, syncExecHost);
  } catch (error) {
    await service.dispose();
    throw error;
  }
}
