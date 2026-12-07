# Purchase tracking (branch `purchase-tracking`)

Goal: let Claude see the owner's own eBay **purchases** (status, shipping, tracking, return windows)
through this Worker, so a scheduled task can check them daily and notify the owner when something changes.

Status (7 Dec 2026): Phases 0–2 are implemented. The live Phase 0 check passed: a production user token with
`api_scope` only reads the owner's purchases. Test fixtures mirror the real response shape. Nothing is deployed.

| Phase | State | Where |
|---|---|---|
| 0a. Surface script: scope-less operations | done: Post-Order and Negotiation are now tier **U** (unknown), not X; Post-Order paths no longer doubled | `scripts/build-api-surface.py`, `../api-surface/` |
| 0b. Live Trading API check | done 7 Dec 2026, both calls HTTP 200 with `api_scope` only | `scripts/try-trading-api.mjs` |
| 1. eBay sign-in | done; RuName registered with accept URL `/ebay/callback`; not deployed | `ebay-account.js`, tool `connect_ebay_account`, route `/ebay/callback` |
| 2. `get_my_purchases` | done, untested live | `trading.js`, `worker.js` |
| 3. Scheduled check | prompt below; no Worker code needed | claude.ai scheduled task |

## Why the mapped REST surface isn't enough

From [`../api-surface/operations.csv`](../api-surface/operations.csv):

| Candidate | Tier | Verdict |
|---|---|---|
| Fulfillment `/sell/fulfillment/v1/order` | B | Seller orders (things the owner sold), not purchases |
| Buy Order `/buy/order/v1/purchase_order/{id}` | X | Only for orders placed through the Buy Order checkout API (partner program); normal eBay.de purchases never appear |
| Post-Order `return/search`, `inquiry/search`, `casemanagement/search` | X* | Buyer-side capable. *Many rows have an empty scope column, so `build-api-surface.py` likely misclassifies them; re-check against `sell.return.read` / `sell.inquiry.read`, which the app already has |
| Feedback `GET /commerce/feedback/v1/awaiting_feedback` | B | Useful signal: recent transactions still awaiting the owner's feedback |
| Message `GET /commerce/message/v1/conversation` | B | Seller messages ("shipped", tracking numbers) |

The purchase history itself lives in the **Trading API** (legacy XML), which the surface map does not cover:

- `GetMyeBayBuying`: My eBay "Purchased" list (won/bought items, with transaction status)
- `GetOrders` with `OrderRole=Buyer`: orders with `ShippedTime`, `ShipmentTrackingDetails`, payment status
- Auth: OAuth **user** access token in header `X-EBAY-API-IAF-TOKEN`; base `api_scope` reportedly suffices for own-account reads. Verify with a real call before relying on it.

## Plan

## As built

### Phase 0b: run the live check

```sh
EBAY_USER_TOKEN='v^1.1#…' node scripts/try-trading-api.mjs --days 30
```

Mint the token on the developer portal: production keyset, "User Tokens", the OAuth option, scope
`api_scope` only. It prints only response shapes and counts (no names, titles or numbers), so the output can be
pasted below. `--save build/trading` additionally keeps the raw XML locally (personal data; `build/` is gitignored).
What to look for: `GetOrders` returns orders at all; tracking sits at order or transaction level; whether
`ActualDeliveryTime` and the delivery window appear; which error codes an expired token produces
(`trading.js` guesses 931, 932, 17470, 21916984).

Results (7 Dec 2026, last 30 days, production, `api_scope` only):

- **`GetOrders` as buyer works.** HTTP 200, 1 order, stage "paid, not shipped yet". Present: `OrderID`, `OrderStatus`,
  `CreatedTime`, `PaidTime`, `SellerUserID`, `Total`, `CancelStatus`, and per transaction `Item/ItemID`, `Item/Title`,
  `QuantityPurchased`, `TransactionPrice`, `Status/ReturnStatus`, `Status/InquiryStatus`.
- **Delivery estimate sits on the transaction**, at `Transaction/ShippingServiceSelected/ShippingPackageInfo/EstimatedDeliveryTimeMin|Max`,
  next to `HandleByTime` (the seller's ship-by date, now shown for paid, unshipped orders). The order-level
  `ShippingServiceSelected` has only service and cost.
- **Not yet seen:** `ShippedTime`, `ShipmentTrackingDetails` and `ActualDeliveryTime`, because the order wasn't shipped.
  The parser looks for tracking under both order and transaction `ShippingDetails`; re-run the check once something ships.
- **Personal data comes back too:** `ShippingAddress` (name, street, phone), `SellerEmail`, `Transaction/Buyer`
  (email, first and last name), `BuyerUserID`, `EIASToken` and `MonetaryDetails` payer/payee. `orderSummary()` copies a
  fixed whitelist of fields, and a test asserts none of these reach the output or KV.
- **`GetMyeBayBuying`** works too (1 won entry), but returns every My eBay list (watch list, best offers, favourite
  searches and sellers) even when only `WonList` is requested. `GetOrders` has everything the tool needs, so it isn't used.
- Error codes for an expired token are still unconfirmed.

### Phase 1 as built: sign-in without new routes to protect

The plan had `/ebay/connect` behind the owner login. The Worker has no browser session to put it behind,
so the start moved into an MCP tool instead, which is already owner-only:

1. `connect_ebay_account` stores a random single-use `state` in KV for 10 minutes and returns eBay's consent URL
   (`auth.ebay.com/oauth2/authorize`, scope `api_scope`, `prompt=login`).
2. eBay redirects to `/ebay/callback`, which accepts only a known `state` (deleted on first use), exchanges the code and
   stores `{refresh_token, refresh_expires_at, scope, connected_at}` AES-GCM encrypted under `ebay:user-token`.
3. `get_my_purchases` refreshes a 2-hour access token from it when needed and keeps that in memory only.

Setup before deploying:

1. Developer portal → User Tokens → "Get a Token from eBay via Your Application" → add an RuName (production).
   Set its auth accepted URL and declined URL to `https://ebay-mcp.quiet-orbits-9e6d.workers.dev/ebay/callback`, and choose OAuth.
2. `npx wrangler secret put EBAY_RUNAME` (the RuName string, not the URL).
3. `openssl rand -base64 32 | npx wrangler secret put EBAY_TOKEN_KEY`.
4. Deploy, ask Claude to run `connect_ebay_account`, open the link, sign in.

To disconnect: `npx wrangler kv key delete --binding OAUTH_KV ebay:user-token`, and revoke the app in eBay's account settings.
Rotating `EBAY_TOKEN_KEY` makes the stored token unreadable, which also disconnects.

### Phase 2 as built

`get_my_purchases(days = 30, status = all | open)`: `GetOrders`, `OrderRole=Buyer`, `CreateTimeFrom` up to 90 days back
(eBay's limit), 100 orders per page, at most 5 pages. One block per order: stage (awaiting payment, paid, shipped,
delivered, cancelled), order date, seller, items with price, total, paid/shipped/delivered dates, carrier and tracking
number, expected delivery window, order id and item link. `status=open` drops delivered and cancelled orders.
Return windows are not in `GetOrders` data, so they are left out. Post-Order returns and cases are not built.

### Phase 3: scheduled task prompt

Set up as a claude.ai scheduled task (daily, morning), with the eBay connector on:

> Call get_my_purchases with status=open and days=60. Compare it with what you reported last time (in this task's
> earlier runs). Tell me only about changes: newly shipped, a tracking number added, delivered, cancelled, or paid
> but not shipped for more than 4 days. If nothing changed, say so in one line. If the tool says the eBay account
> is not connected or the sign-in expired, tell me to run connect_ebay_account.

What was last seen lives in the task's own run history, not in the Worker. If a run can't see earlier runs, it should list every open order instead, which is still useful.

## Original plan

### Phase 1: eBay user consent (one-time)

- Register an RuName (redirect URL name) in the eBay developer portal pointing at `${BASE_URL}/ebay/callback`.
- New owner-only routes behind the existing Access login: `/ebay/connect` (redirect to eBay consent with `state`), `/ebay/callback` (exchange code, store refresh token).
- Store the eBay **refresh token** (valid ~18 months) encrypted in `OAUTH_KV` under a single key; key material in a new secret `EBAY_TOKEN_KEY` (AES-GCM via WebCrypto). Access tokens stay in isolate memory only, like today.
- New secret: `EBAY_RUNAME`.

### Phase 2: read-only tools

- `get_my_purchases`: last N days (default 30, max 60 per `GetOrders` limits) as buyer. One block per order: item title, item id, seller, price paid, order date, paid / shipped / delivered status, carrier + tracking number, return window end if derivable. Plain text, "unavailable (reason)" convention.
- `get_my_returns_and_cases` (optional): Post-Order searches with role BUYER, if Phase 0 check confirms access.
- Both annotated read-only. No write tools (no feedback, messages, or returns) in this branch.

### Phase 3: scheduled check-in

- A scheduled task (claude.ai), daily, calls `get_my_purchases` and notifies the owner of changes: newly shipped, tracking added, delivered, return window closing within 3 days.
- **State lives outside the Worker.** The Worker keeps its "does not persist eBay data" basis for the Marketplace Account Deletion exemption. Re-read the exemption terms before Phase 3; storing the owner's own token is likely fine, storing order snapshots in the Worker is not.

### Phase 0: verify first (cheap)

1. Re-run `build-api-surface.py` with a fix that treats empty-scope Post-Order rows as "unknown" rather than X.
2. Mint a user token by hand once (developer portal "User Tokens" page) and call `GetOrders` (OrderRole=Buyer) and `GetMyeBayBuying` with only `api_scope`. Record request/response shapes here (no personal data committed).

## Open questions

- Does `GetOrders` as buyer return `ShipmentTrackingDetails` for German private sellers who add tracking only in messages?
- Subrequest budget: the free plan allows 50 per invocation; `GetOrders` is paginated, so cap pages.
- Should Kleinanzeigen purchases ever be covered? (No API; out of scope.)
