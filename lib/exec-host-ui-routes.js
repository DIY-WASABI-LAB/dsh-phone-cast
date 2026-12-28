/**
 * Authenticated same-origin browser routes for the composer execution-host
 * pill. The browser talks to its own DSH origin, and the host plugin applies
 * the selection through the original execHostPolicy service.
 */
const ROUTE_STATE = '/api/dsh-phone-cast/exec-host/state';
const ROUTE_SELECT = '/api/dsh-phone-cast/exec-host/select';
const NO_STORE = { 'cache-control': 'no-store' };

function failureResponse(request, error, status = 500) {
  if (request?.signal?.aborted) return new Response(null, { status: 499 });
  return Response.json({ ok: false, error: error?.message || String(error) }, { status, headers: NO_STORE });
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 32 * 1024) throw Object.assign(new Error('request body is too large'), { status: 413 });
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw Object.assign(new Error('request body must be valid JSON'), { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('request body must be a JSON object'), { status: 400 });
  }
  return body;
}

/**
 * Register the UI routes whenever the DSH web connection service is present.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./sync-exec-host.js').SyncExecHostProvider} provider
 */
export function registerExecHostUiRoutes(ctx, provider) {
  ctx.inject(['connection'], (scope) => {
    const register = (route) => {
      if (!scope.connection?.fetch?.register) return;
      scope.effect(() => scope.connection.fetch.register(route), `dsh-phone-cast: ${route.path}`);
    };

    register({
      path: ROUTE_STATE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url, 'http://127.0.0.1');
          const state = provider.uiState(url.searchParams.get('sessionId') || '');
          return Response.json(state, { status: state.ok === false ? 400 : 200, headers: NO_STORE });
        } catch (error) {
          return failureResponse(request, error);
        }
      },
    });

    register({
      path: ROUTE_SELECT,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJson(request);
          const state = await provider.uiSelect(body.sessionId, body.target || body);
          return Response.json(state, { status: state.ok === false ? 400 : 200, headers: NO_STORE });
        } catch (error) {
          return failureResponse(request, error, error?.status || 500);
        }
      },
    });
  });
}