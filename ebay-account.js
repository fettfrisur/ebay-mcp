// The owner's own eBay account: one-time consent (authorization code grant) and user access tokens.
//
// Flow: the connect_ebay_account tool (already behind this Worker's OAuth, so only the owner can
// call it) stores a single-use state in KV and returns eBay's consent URL. eBay redirects to the
// RuName's accept URL, ${BASE_URL}/ebay/callback, which checks the state, exchanges the code and
// stores the eBay refresh token, AES-GCM encrypted with EBAY_TOKEN_KEY, in OAUTH_KV.
// Access tokens (2 h) stay in isolate memory, like the app tokens in worker.js.
// This stores the owner's own credential only; no eBay data (orders, items) is ever persisted.

const AUTHORIZE_URL = "https://auth.ebay.com/oauth2/authorize";
const TOKEN_URL = "https://api.ebay.com/identity/v1/oauth2/token";
export const EBAY_USER_SCOPES = ["https://api.ebay.com/oauth/api_scope"];
export const TOKEN_KEY = "ebay:user-token";
const STATE_PREFIX = "ebay:consent:";
const STATE_TTL = 600; // seconds
const AAD = new TextEncoder().encode("ebay-mcp user token v1");

let accessToken = null; // { value, expires }

export class NotConnectedError extends Error {}

export function ebayAccountConfigured(env) {
  return Boolean(env.EBAY_RUNAME && env.EBAY_TOKEN_KEY && env.EBAY_CLIENT_ID && env.EBAY_CLIENT_SECRET);
}

// ---------- encryption ----------

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function aesKey(env) {
  let raw;
  try { raw = unb64(env.EBAY_TOKEN_KEY || ""); } catch { raw = new Uint8Array(); }
  if (raw.byteLength !== 32) throw new Error("EBAY_TOKEN_KEY must be 32 random bytes, base64-encoded (openssl rand -base64 32)");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealRecord(env, record) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, await aesKey(env), new TextEncoder().encode(JSON.stringify(record)));
  return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) });
}

export async function openRecord(env, sealed) {
  const { v, iv, ct } = JSON.parse(sealed);
  if (v !== 1) throw new Error("unknown token record version");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: AAD }, await aesKey(env), unb64(ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

// ---------- eBay token endpoint ----------

async function tokenRequest(env, params) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`) },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

// ---------- consent ----------

/** Starts the one-time consent: stores a single-use state and returns eBay's consent URL. */
export async function beginConsent(env) {
  const state = crypto.randomUUID();
  await env.OAUTH_KV.put(STATE_PREFIX + state, "1", { expirationTtl: STATE_TTL });
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({ client_id: env.EBAY_CLIENT_ID, redirect_uri: env.EBAY_RUNAME, response_type: "code",
    scope: EBAY_USER_SCOPES.join(" "), state, prompt: "login" }).toString();
  return { url: url.href, expiresInMinutes: STATE_TTL / 60 };
}

const page = (status, title, message) => new Response(
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1><p>${message}</p></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" } });

/** Handles /ebay/* browser routes. Only /ebay/callback exists. */
export async function handleEbayAccount(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/ebay/callback" || request.method !== "GET") return new Response("Not found", { status: 404 });
  if (!ebayAccountConfigured(env)) return page(503, "eBay sign-in is not set up", "EBAY_RUNAME and EBAY_TOKEN_KEY must be set on the Worker.");
  const state = url.searchParams.get("state") || "";
  const known = state && (await env.OAUTH_KV.get(STATE_PREFIX + state));
  if (known) await env.OAUTH_KV.delete(STATE_PREFIX + state);
  if (!known) return page(400, "Link expired", "This sign-in link is invalid, already used or older than 10 minutes. Ask Claude to run connect_ebay_account again.");
  const code = url.searchParams.get("code");
  if (!code) return page(400, "eBay account not connected", "eBay did not grant access. Nothing was stored.");
  const { ok, body } = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: env.EBAY_RUNAME });
  if (!ok || !body.refresh_token) {
    console.error(JSON.stringify({ event: "ebay_consent_failed", error: typeof body.error === "string" ? body.error : "unknown" }));
    return page(502, "eBay account not connected", "eBay refused the sign-in code. Start again with connect_ebay_account.");
  }
  const now = Date.now();
  await env.OAUTH_KV.put(TOKEN_KEY, await sealRecord(env, {
    refresh_token: body.refresh_token,
    refresh_expires_at: now + Number(body.refresh_token_expires_in || 0) * 1000,
    scope: EBAY_USER_SCOPES.join(" "),
    connected_at: now,
  }));
  accessToken = body.access_token ? { value: body.access_token, expires: now + Number(body.expires_in || 0) * 1000 } : null;
  return page(200, "eBay account connected", "Claude can now read your eBay purchases. You can close this tab.");
}

// ---------- access tokens ----------

/** Connection status without calling eBay. */
export async function connectionStatus(env) {
  const sealed = await env.OAUTH_KV.get(TOKEN_KEY);
  if (!sealed) return { connected: false };
  const r = await openRecord(env, sealed);
  return { connected: true, connectedAt: r.connected_at, refreshExpiresAt: r.refresh_expires_at };
}

/** A user access token for the owner's eBay account, refreshed when needed. */
export async function userAccessToken(env) {
  if (accessToken && Date.now() < accessToken.expires - 60_000) return accessToken.value;
  if (!ebayAccountConfigured(env)) throw new NotConnectedError("eBay sign-in is not set up on the Worker (EBAY_RUNAME, EBAY_TOKEN_KEY)");
  const sealed = await env.OAUTH_KV.get(TOKEN_KEY);
  if (!sealed) throw new NotConnectedError("eBay account not connected; run connect_ebay_account once");
  const record = await openRecord(env, sealed).catch(() => null);
  if (!record) throw new NotConnectedError("the stored eBay sign-in can't be decrypted (was EBAY_TOKEN_KEY changed?); run connect_ebay_account again");
  const { ok, status, body } = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: record.refresh_token, scope: record.scope });
  if (!ok) {
    if (body.error === "invalid_grant") throw new NotConnectedError("eBay sign-in expired or was revoked; run connect_ebay_account again");
    throw new Error(`eBay token refresh failed, HTTP ${status}`);
  }
  accessToken = { value: body.access_token, expires: Date.now() + Number(body.expires_in || 0) * 1000 };
  return accessToken.value;
}

/** For tests: forget the in-memory access token. */
export function forgetAccessToken() { accessToken = null; }
