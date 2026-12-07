# ebay-mcp
ebay mcp server. Requires official ebay developer account api credentials.

A Cloudflare Worker exposing these MCP tools:

- `search_ebay`: German eBay listing search, with price, condition, location, images, and seller reputation.
- `get_ebay_item`: listing details, specifications, condition notes, shipping, and seller reputation.
- `get_seller_feedback`: seller feedback summaries and comments.
- `get_my_purchases`: the owner's own eBay.de purchases (status, seller, price, tracking, expected delivery), through the Trading API with the owner's eBay sign-in. See [purchase tracking](docs/purchase-tracking/README.md).
- `connect_ebay_account`: connection status and a one-time eBay sign-in link for `get_my_purchases`. It changes nothing on eBay.

The entry module is [`index.js`](index.js): OAuth 2.1 in front of the tools in [`worker.js`](worker.js). Its server version is **2.1.0**.

## Authentication

Every MCP request needs an OAuth access token issued to the owner. The design is ported from [fettfrisur/atproto-mcp](https://github.com/fettfrisur/atproto-mcp):

- [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) makes the Worker its own authorization server: PKCE S256, protected-resource discovery, dynamic client registration, client metadata documents, refresh tokens and revocation. Token records live in the `OAUTH_KV` namespace.
- The owner signs in through the Cloudflare Access OIDC application "Private eBay MCP" (one-time email code), and both its "Owner only" policy and the Worker check `ALLOWED_EMAIL`.
- Access tokens expire after one hour, refresh grants after 30 days. Requests are limited to 120/minute per IP and authenticated MCP requests to 60/minute.
- Browser `Origin` headers other than the Worker's own, claude.ai and chatgpt.com are refused. Server-side clients such as Aperture send none.

The shared `ACCESS_KEY`, the key-in-URL path for ChatGPT, and the Anthropic/OpenAI IP allowlists are gone.

Connect clients to `https://ebay-mcp.quiet-orbits-9e6d.workers.dev/mcp` with OAuth (dynamic client registration). No key or client secret is entered by hand.

## Configuration

Worker secrets:

| Name | Purpose |
| --- | --- |
| `EBAY_CLIENT_ID` | eBay production App ID |
| `EBAY_CLIENT_SECRET` | eBay production client secret |
| `ACCESS_CLIENT_ID`, `ACCESS_CLIENT_SECRET` | the Access OIDC application's credentials |
| `ALLOWED_EMAIL` | the only identity allowed to sign in |
| `EBAY_RUNAME` | optional: the RuName whose accept URL is `${BASE_URL}/ebay/callback`; enables `get_my_purchases` |
| `EBAY_TOKEN_KEY` | optional: 32 random bytes, base64 (`openssl rand -base64 32`); encrypts the stored eBay refresh token |

`wrangler.jsonc` holds `BASE_URL`, `ACCESS_ISSUER`, the `OAUTH_KV` namespace and the rate limiters. The Worker uses app-only eBay OAuth for the public tools and keeps those tokens in memory. For `get_my_purchases` it also keeps the owner's own eBay refresh token in `OAUTH_KV`, AES-GCM encrypted (key `ebay:user-token`); user access tokens stay in memory. It does not persist eBay listing, feedback or order data.

## Development

```sh
npm install
npm test        # OAuth contract tests, in Node, no network
npm run build   # bundle into dist/ without deploying
npx wrangler deploy
```

## Recovered development history

The [history timeline](docs/history/README.md) links seven recovered source commits, covering all 14 retained Cloudflare versions. Each has the evidenced historical author date and the actual reconstruction committer date, with version IDs and SHA-256 checksums in its message. The original repository initialization and license remain intact.

The [original handoff](docs/history/2026-10-24-handoff.md) records design decisions and eBay API discoveries. The [version manifest](docs/history/cloudflare-versions.json) also records configuration-only events and points each version at its corresponding source commit.

No original Git commits existed for these recovered snapshots. They are explicitly reconstructed history, imported on 30 October 2026. The import did not redeploy the live Worker.

## Verification

With Python 3, Git, and a complete clone:

```sh
python3 scripts/verify-history.py
```

This checks all 14 source hashes, the seven source commits and their dates, the original license, and the recorded live-source match. It verifies against saved evidence without calling Cloudflare or eBay.

Check the entry module's syntax with Node.js:

```sh
node --input-type=module --check < worker.js
```
