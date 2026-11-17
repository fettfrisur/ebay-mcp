// OAuth authorization for the eBay MCP Worker, ported from fettfrisur/atproto-mcp (src/auth.ts).
// @cloudflare/workers-oauth-provider issues and checks this Worker's own tokens (PKCE, dynamic
// client registration, consent CSRF, browser-bound state). The owner signs in upstream through
// a Cloudflare Access OIDC application, and only ALLOWED_EMAIL is let through.
import { AuthorizationError, CimdFetchError, authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const escape = (value) => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export function ownerAllowed(email, expected) {
  return typeof email === 'string' && !!expected && email.toLowerCase() === expected.toLowerCase();
}

export function consentPage(d, handle) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Private eBay MCP</title>
  <h1>Connect to Private eBay MCP</h1><p>Allow <strong>${escape(d.clientName)}</strong> to use the read-only eBay tools?</p>
  <p>${d.clientDomain ? `Client domain: ${escape(d.clientDomain)}` : 'The client name is self-reported.'}</p>
  <p>Access will be returned to <strong>${escape(d.redirectHost)}</strong>.</p>
  ${d.redirectIsLoopback ? '<p>This grants access to a local application. Continue only if you started this connection.</p>' : ''}
  <p>Scopes: ${escape(d.scope.join(', '))}</p>
  <form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(handle)}">
  <button name="decision" value="approve">Allow and sign in</button> <button name="decision" value="deny">Deny</button></form></html>`;
}

export async function handleAuth(request, env) {
  const url = new URL(request.url);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (url.pathname === '/authorize' && request.method === 'GET') {
      const auth = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      // Chrome/Safari apply form-action to redirects after the local POST.
      // Include only the configured IdP and the already-validated client URI.
      const formTargets = `${new URL(env.ACCESS_ISSUER).origin} ${new URL(auth.redirectUri).origin}`;
      consent.headers.set('Content-Security-Policy', `default-src 'none'; form-action 'self' ${formTargets}; frame-ancestors 'none'; base-uri 'none'`);
      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    }
    if (url.pathname === '/authorize' && request.method === 'POST') {
      if (request.headers.get('Origin') !== env.BASE_URL) return new Response('Invalid origin', { status: 403 });
      const form = await request.formData();
      const handle = String(form.get('handle') ?? '');
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle);
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const nonce = crypto.randomUUID();
      const transaction = await oauth.beginUpstream(approved.request, { data: { verifier, nonce }, headers: approved.headers });
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const target = new URL(`${env.ACCESS_ISSUER}/authorization`);
      target.search = new URLSearchParams({ client_id: env.ACCESS_CLIENT_ID, redirect_uri: `${env.BASE_URL}/callback`,
        response_type: 'code', scope: 'openid email profile', state: transaction.state,
        nonce, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
      transaction.headers.set('Location', target.href);
      return new Response(null, { status: 302, headers: transaction.headers });
    }
    if (url.pathname === '/callback' && request.method === 'GET') {
      const transaction = await oauth.finishUpstream(request);
      if (url.searchParams.has('error')) {
        transaction.headers.set('Location', authorizationErrorRedirect(transaction.request, 'access_denied'));
        return new Response(null, { status: 302, headers: transaction.headers });
      }
      const code = url.searchParams.get('code');
      if (!code) return new Response('Missing code', { status: 400 });
      const response = await fetch(`${env.ACCESS_ISSUER}/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: env.ACCESS_CLIENT_ID,
          client_secret: env.ACCESS_CLIENT_SECRET, redirect_uri: `${env.BASE_URL}/callback`, code,
          code_verifier: transaction.data.verifier }), signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return new Response('Identity verification failed. Start the connection again.', { status: 502 });
      const tokens = await response.json();
      if (!tokens.id_token) return new Response('Missing identity token', { status: 502 });
      const { payload } = await jwtVerify(tokens.id_token, createRemoteJWKSet(new URL(`${env.ACCESS_ISSUER}/jwks`)), {
        issuer: env.ACCESS_ISSUER, audience: env.ACCESS_CLIENT_ID, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce', 'email'],
      });
      if (payload.nonce !== transaction.data.nonce || !ownerAllowed(payload.email, env.ALLOWED_EMAIL)) return new Response('Access denied', { status: 403 });
      const { redirectTo } = await oauth.completeAuthorization({ request: transaction.request, userId: payload.sub,
        metadata: { label: 'Private eBay MCP' }, scope: transaction.request.scope, props: { email: payload.email } });
      transaction.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: transaction.headers });
    }
    return new Response('Not found', { status: 404 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) return new Response('Invalid or expired authorization request. Start again.', { status: 400 });
    console.error(JSON.stringify({ event: 'authorization_failed', type: error instanceof Error ? error.name : 'unknown' }));
    return new Response('Authorization failed', { status: 500 });
  }
}
