# Purchase tracking (branch `purchase-tracking`)

Goal: let Claude see the owner's own eBay **purchases** (status, shipping, tracking, return windows)
through this Worker, so a scheduled task can check them daily and notify the owner when something changes.

Status: design only. Nothing here is deployed.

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
