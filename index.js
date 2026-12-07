// Entry point: OAuth 2.1 in front of the eBay MCP tools, ported from fettfrisur/atproto-mcp
// (src/index.ts). Every MCP request needs an access token issued to ALLOWED_EMAIL; there is
// no shared key and no IP allowlist.
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { handleAuth, ownerAllowed } from './auth.js';
import { handleMcp } from './worker.js';
import { handleEbayAccount } from './ebay-account.js';

// Browser origins that may call the Worker. Server-side clients (Aperture, Claude Code) send none.
const ALLOWED_ORIGINS = ['https://claude.ai', 'https://chatgpt.com', 'https://chat.openai.com'];

const limited = () => new Response('Rate limit exceeded', { status: 429, headers: { 'Retry-After': '60' } });

export function providerOptions(env) {
  return {
    apiRoute: '/mcp', authorizeEndpoint: '/authorize', tokenEndpoint: '/token', clientRegistrationEndpoint: '/register',
    scopesSupported: ['mcp:read', 'offline_access'], requiredScopes: ['mcp:read'], clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600, refreshTokenTTL: 2_592_000, clientRegistrationTTL: 7_776_000,
    resourceMetadata: { resource: `${env.BASE_URL}/mcp`, authorization_servers: [env.BASE_URL], resource_name: 'Private eBay MCP' },
    apiHandler: {
      async fetch(request, bindings, ctx) {
        if (!ownerAllowed(ctx.props?.email, bindings.ALLOWED_EMAIL) || !ctx.auth?.scope?.includes('mcp:read')) return new Response('Forbidden', { status: 403 });
        if (!(await bindings.MCP_LIMITER.limit({ key: 'owner' })).success) return limited();
        if (new URL(request.url).pathname !== '/mcp') return new Response('Not found', { status: 404 });
        return handleMcp.fetch(request, bindings);
      },
    },
    defaultHandler: { fetch: (request, bindings) => new URL(request.url).pathname.startsWith('/ebay/') ? handleEbayAccount(request, bindings) : handleAuth(request, bindings) },
  };
}

export function makeProvider(env) { return new OAuthProvider(providerOptions(env)); }

/** Bound bodies even when Content-Length is absent or false. */
export async function boundBody(request, maximum = 65_536) {
  if (!request.body) return request;
  if (Number(request.headers.get('Content-Length')) > maximum) return new Response('Payload too large', { status: 413 });
  const reader = request.body.getReader();
  const chunks = [];
  let bytes = 0;
  let timer;
  try {
    const read = async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return true;
        bytes += chunk.value.byteLength;
        if (bytes > maximum) return false;
        chunks.push(chunk.value);
      }
    };
    const finished = await Promise.race([read(), new Promise(resolve => { timer = setTimeout(() => resolve(false), 10_000); })]);
    if (!finished) {
      void reader.cancel().catch(() => {});
      return new Response(bytes > maximum ? 'Payload too large' : 'Request timeout', { status: bytes > maximum ? 413 : 408 });
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return new Request(request, { body });
  } finally { clearTimeout(timer); }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.BASE_URL) return new Response('Invalid host', { status: 400 });
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    if (!(await env.EDGE_LIMITER.limit({ key: ip })).success) return limited();
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== env.BASE_URL && !ALLOWED_ORIGINS.includes(origin)) return new Response('Origin not allowed', { status: 403 });
    const bounded = await boundBody(request);
    if (bounded instanceof Response) return bounded;
    try {
      const response = await makeProvider(env).fetch(bounded, env, ctx);
      const headers = new Headers(response.headers);
      if (env.WORKER_VERSION?.id) headers.set('X-Worker-Version', env.WORKER_VERSION.id);
      headers.set('X-Content-Type-Options', 'nosniff'); headers.set('Cache-Control', 'no-store');
      // no-referrer makes browser form POSTs send Origin: null, which the consent CSRF check
      // rejects. Keep the origin for the local consent form; withhold referrers elsewhere.
      headers.set('Referrer-Policy', url.pathname === '/authorize' && request.method === 'GET' ? 'same-origin' : 'no-referrer');
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      console.error(JSON.stringify({ event: 'request_failed', type: error instanceof Error ? error.name : 'unknown' }));
      return new Response('Internal server error', { status: 500 });
    }
  },
};
