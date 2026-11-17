// An in-memory Worker environment, ported from fettfrisur/atproto-mcp (scripts/auth-fixture.mjs).
import { getOAuthApi } from '@cloudflare/workers-oauth-provider';
import { makeProvider, providerOptions } from '../index.js';

export function fixture(email = 'owner@example.test') {
  const records = new Map();
  const env = {
    BASE_URL: 'https://ebay-mcp.quiet-orbits-9e6d.workers.dev', ACCESS_ISSUER: 'https://identity.example/oidc',
    ACCESS_CLIENT_ID: 'test', ACCESS_CLIENT_SECRET: 'test', ALLOWED_EMAIL: email,
    WORKER_VERSION: { id: 'test-version' },
    EDGE_LIMITER: { limit: async () => ({ success: true }) }, MCP_LIMITER: { limit: async () => ({ success: true }) },
    OAUTH_KV: {
      async get(key, options) { const value = records.get(key)?.value ?? null; return value && (typeof options === 'string' ? options : options?.type) === 'json' ? JSON.parse(value) : value; },
      async put(key, value, options) { records.set(key, { key, value, ...options }); },
      async delete(key) { records.delete(key); },
      async list(options) { return { keys: [...records.keys()].filter(k => k.startsWith(options?.prefix ?? '')).map(name => ({ name })), list_complete: true }; },
    },
  };
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {}, exports: {} };
  const provider = makeProvider(env);
  env.OAUTH_PROVIDER = getOAuthApi(providerOptions(env), env);
  const request = (path, options) => provider.fetch(new Request(env.BASE_URL + path, options), env, ctx);
  return { env, ctx, provider, request, records };
}

/** Registers a client and completes authorization as `email`, skipping the upstream login. */
export async function grant(f, email = f.env.ALLOWED_EMAIL) {
  const registration = await f.request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: ['http://127.0.0.1:8976/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  const client = await registration.json();
  if (!client.client_id) throw new Error('Registration failed');
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  const qs = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: client.redirect_uris[0], scope: 'mcp:read offline_access', resource: f.env.BASE_URL + '/mcp', state: crypto.randomUUID(), code_challenge: challenge, code_challenge_method: 'S256' });
  const auth = await f.env.OAUTH_PROVIDER.parseAuthRequest(new Request(f.env.BASE_URL + '/authorize?' + qs));
  const completed = await f.env.OAUTH_PROVIDER.completeAuthorization({ request: auth, userId: 'test-user', scope: auth.scope, metadata: { label: 'Test' }, props: { email } });
  const code = new URL(completed.redirectTo).searchParams.get('code');
  const form = new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: client.redirect_uris[0], code, code_verifier: verifier, resource: f.env.BASE_URL + '/mcp' });
  return { client, code, form };
}
