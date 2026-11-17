// OAuth contract tests, ported from fettfrisur/atproto-mcp (scripts/auth.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { boundBody } from '../index.js';
import { consentPage } from '../auth.js';
import { fixture, grant } from './fixture.mjs';

const json = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const tools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const exchange = (f, body) => f.request('/token', { method: 'POST', body });
const mcp = (f, token, body = tools) => f.request('/mcp', { method: 'POST', headers: { ...json, authorization: 'Bearer ' + token }, body });

test('missing, forged and old shared-key credentials receive OAuth challenges', async () => {
  for (const headers of [{}, { authorization: 'Bearer forged' }, { 'x-api-key': 'old-shared-key' }]) {
    const f = fixture();
    const r = await f.request('/mcp', { method: 'POST', headers: { ...json, ...headers }, body: tools });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('WWW-Authenticate'), /resource_metadata=/);
  }
});

test('the old key-in-path URL no longer serves tools', async () => {
  const f = fixture();
  const r = await worker.fetch(new Request(f.env.BASE_URL + '/mcp/some-old-key', { method: 'POST', headers: json, body: tools }), f.env, f.ctx);
  assert.notEqual(r.status, 200);
});

test('discovery advertises S256 and this MCP resource', async () => {
  const f = fixture();
  const a = await (await f.request('/.well-known/oauth-authorization-server')).json();
  assert.ok(a.code_challenge_methods_supported.includes('S256'));
  const p = await (await f.request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(p.resource, f.env.BASE_URL + '/mcp');
  assert.deepEqual(p.scopes_supported, ['mcp:read']);
});

test('PKCE, code exchange, tools, refresh, revocation and replay rejection', async () => {
  const f = fixture(); const g = await grant(f);
  const wrong = new URLSearchParams(g.form); wrong.set('code_verifier', 'wrong'.repeat(16));
  assert.equal((await exchange(f, wrong)).status, 400);
  const response = await exchange(f, g.form); assert.equal(response.status, 200);
  const token = await response.json();
  const r = await mcp(f, token.access_token);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /search_ebay/);
  const refreshed = await exchange(f, new URLSearchParams({ grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: token.refresh_token }));
  assert.equal(refreshed.status, 200); const next = await refreshed.json();
  assert.equal((await exchange(f, new URLSearchParams({ client_id: g.client.client_id, token: next.access_token }))).status, 200);
  assert.equal((await mcp(f, next.access_token)).status, 401);
  assert.equal((await exchange(f, g.form)).status, 400);
});

test('another identity cannot use a valid token', async () => {
  const f = fixture(); const g = await grant(f, 'intruder@example.test');
  const t = await (await exchange(f, g.form)).json();
  assert.equal((await mcp(f, t.access_token)).status, 403);
});

test('callbacks require browser-bound state and consent escapes metadata', async () => {
  const f = fixture();
  assert.equal((await f.request('/callback?state=forged&code=forged')).status, 400);
  assert.doesNotMatch(consentPage({ clientName: '<script>alert(1)</script>', scope: [], redirectHost: 'example.test', redirectIsLoopback: false }, 'x'), /<script>/);
});

test('body size, edge rate limits and foreign origins are enforced', async () => {
  assert.equal((await boundBody(new Request('https://example.test', { method: 'POST', body: 'x'.repeat(100) }), 10)).status, 413);
  const f = fixture();
  const foreign = new Request(f.env.BASE_URL + '/mcp', { method: 'POST', headers: { ...json, Origin: 'https://attacker.example' }, body: tools });
  assert.equal((await worker.fetch(foreign, f.env, f.ctx)).status, 403);
  f.env.EDGE_LIMITER.limit = async () => ({ success: false });
  assert.equal((await worker.fetch(new Request(f.env.BASE_URL + '/mcp'), f.env, f.ctx)).status, 429);
});

test('browser consent form preserves its origin and reaches upstream login with its bound cookie', async () => {
  const f = fixture();
  const registration = await f.request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Consent browser regression', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  const client = await registration.json();
  const qs = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: client.redirect_uris[0],
    scope: 'mcp:read', resource: f.env.BASE_URL + '/mcp', state: 'test-state', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' });
  const page = await worker.fetch(new Request(f.env.BASE_URL + '/authorize?' + qs), f.env, f.ctx);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Referrer-Policy'), 'same-origin');
  assert.equal(page.headers.get('Content-Security-Policy'), "default-src 'none'; form-action 'self' https://identity.example https://claude.ai; frame-ancestors 'none'; base-uri 'none'");
  const cookie = page.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)[1];
  const submit = (origin, cookies = cookie) => worker.fetch(new Request(f.env.BASE_URL + '/authorize', {
    method: 'POST', headers: { Origin: origin, Cookie: cookies }, body: new URLSearchParams({ handle, decision: 'approve' }),
  }), f.env, f.ctx);
  assert.equal((await submit('null')).status, 403);
  assert.equal((await submit('https://attacker.example')).status, 403);
  assert.equal((await submit(f.env.BASE_URL, '')).status, 400);
  const approved = await submit(f.env.BASE_URL);
  assert.equal(approved.status, 302);
  const target = new URL(approved.headers.get('Location'));
  assert.equal(target.origin, new URL(f.env.ACCESS_ISSUER).origin);
  assert.equal(target.searchParams.get('redirect_uri'), f.env.BASE_URL + '/callback');
  assert.equal(target.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(target.searchParams.get('nonce'));
  assert.equal((await submit(f.env.BASE_URL)).status, 400);
});
