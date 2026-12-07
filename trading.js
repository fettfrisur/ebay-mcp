// eBay Trading API (legacy XML) for the owner's own purchases. Used by the get_my_purchases
// tool in worker.js and by scripts/try-trading-api.mjs. Runs in Workers and in Node (no DOM).
// Auth: an OAuth *user* access token in X-EBAY-API-IAF-TOKEN. Nothing here stores anything.

export const TRADING_URL = "https://api.ebay.com/ws/api.dll";
export const SITE_DE = "77";
export const COMPATIBILITY_LEVEL = "1451";
export const MAX_DAYS = 90;   // GetOrders: CreateTimeFrom at most 90 days back
export const PAGE_SIZE = 100; // GetOrders: EntriesPerPage max
export const MAX_PAGES = 5;   // keeps one tool call well under the 50-subrequest budget

export class TradingError extends Error {
  constructor(message, { status = 0, code = null, kind = "api" } = {}) { super(message); this.status = status; this.code = code; this.kind = kind; }
}

// ---------- minimal XML reader ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e] ?? m);

/** Parses XML into { name, attrs, text, children }. Enough for eBay responses; not a general parser. */
export function parseXml(xml) {
  const root = { name: "#document", attrs: {}, text: "", children: [] };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) top.text += m[1];
    else if (m[2]) {
      if (stack.length > 1 && top.name === local(m[2])) stack.pop();
      else throw new TradingError("malformed XML from eBay", { kind: "parse" });
    } else if (m[3]) {
      const attrs = {};
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[local(a[1])] = decode(a[2] ?? a[3]);
      const node = { name: local(m[3]), attrs, text: "", children: [] };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] != null) top.text += decode(m[6]);
  }
  if (stack.length !== 1) throw new TradingError("truncated XML from eBay", { kind: "parse" });
  return root;
}
const local = (name) => name.slice(name.indexOf(":") + 1);

/** All descendants reached by a path of element names, e.g. all(order, "TransactionArray/Transaction"). */
export function all(node, path) {
  let nodes = node ? [node] : [];
  for (const step of path.split("/")) nodes = nodes.flatMap((n) => n.children.filter((c) => c.name === step));
  return nodes;
}
export const one = (node, path) => all(node, path)[0];
export const text = (node, path) => { const n = path ? one(node, path) : node; const t = n?.text.trim(); return t ? t : null; };

// ---------- calls ----------

const xmlEscape = (s) => String(s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]);

export function getOrdersRequest({ from, to, page = 1 }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<GetOrdersRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <CreateTimeFrom>${xmlEscape(from.toISOString())}</CreateTimeFrom>
  <CreateTimeTo>${xmlEscape(to.toISOString())}</CreateTimeTo>
  <OrderRole>Buyer</OrderRole>
  <OrderStatus>All</OrderStatus>
  <DetailLevel>ReturnAll</DetailLevel>
  <Pagination><EntriesPerPage>${PAGE_SIZE}</EntriesPerPage><PageNumber>${Number(page)}</PageNumber></Pagination>
</GetOrdersRequest>`;
}

export function getMyeBayBuyingRequest({ days = 60 } = {}) {
  return `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBayBuyingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <WonList><Include>true</Include><DurationInDays>${Math.min(60, Math.max(1, Number(days) || 60))}</DurationInDays><Pagination><EntriesPerPage>100</EntriesPerPage></Pagination></WonList>
  <DetailLevel>ReturnAll</DetailLevel>
</GetMyeBayBuyingRequest>`;
}

/** POSTs one Trading API call and returns the parsed response element. Throws TradingError on Ack=Failure. */
export async function tradingCall(callName, body, token, { fetch: fetchImpl = fetch, timeout = 15_000 } = {}) {
  let res;
  try {
    res = await fetchImpl(TRADING_URL, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        "X-EBAY-API-CALL-NAME": callName,
        "X-EBAY-API-SITEID": SITE_DE,
        "X-EBAY-API-COMPATIBILITY-LEVEL": COMPATIBILITY_LEVEL,
        "X-EBAY-API-IAF-TOKEN": token,
      },
      body,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new TradingError(String(e.message || e), { kind: e.name === "TimeoutError" ? "timeout" : "network" });
  }
  const raw = await res.text();
  if (!res.ok) throw new TradingError(`HTTP ${res.status}: ${raw.slice(0, 200)}`, { status: res.status, kind: res.status === 401 ? "auth" : "http" });
  const response = parseXml(raw).children.find((c) => c.name === `${callName}Response`);
  if (!response) throw new TradingError(`unexpected response to ${callName}`, { status: res.status, kind: "parse" });
  if (text(response, "Ack") === "Failure" || text(response, "Ack") === "PartialFailure") {
    const err = all(response, "Errors").find((e) => text(e, "SeverityCode") === "Error") || one(response, "Errors");
    const code = text(err, "ErrorCode");
    const msg = text(err, "LongMessage") || text(err, "ShortMessage") || "unknown error";
    throw new TradingError(`${msg}${code ? ` (error ${code})` : ""}`, { status: res.status, code, kind: AUTH_ERRORS.has(code) ? "auth" : "api" });
  }
  return response;
}
// Trading API codes for an invalid, expired or revoked token (931 invalid, 932 hard-expired,
// 17470 "log in again", 21916984 invalid IAF token). Phase 0 should confirm what eBay really sends.
const AUTH_ERRORS = new Set(["931", "932", "17470", "21916984"]);

// ---------- GetOrders as buyer ----------

const money = (node) => {
  const v = text(node);
  if (v == null) return null;
  const cur = node.attrs.currencyID || "EUR";
  return cur === "EUR" ? `${Number(v).toFixed(2)} €` : `${Number(v).toFixed(2)} ${cur}`;
};

function trackingOf(node) {
  return all(node, "ShippingDetails/ShipmentTrackingDetails")
    .map((t) => ({ carrier: text(t, "ShippingCarrierUsed"), number: text(t, "ShipmentTrackingNumber") }))
    .filter((t) => t.number);
}

const human = (code) => code.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
// Transaction/Status/ReturnStatus and InquiryStatus: anything but NotApplicable is worth showing
const openCase = (t, path) => { const v = text(t, path); return v && v !== "NotApplicable" ? human(v) : null; };

/**
 * Reduces one GetOrders <Order> to the fields the tool reports. Whitelist only: the response also
 * carries the owner's ShippingAddress, Buyer name and email, SellerEmail, EIASToken and payment
 * details, none of which may leave this function.
 */
export function orderSummary(order) {
  const transactions = all(order, "TransactionArray/Transaction");
  const tracking = [...trackingOf(order), ...transactions.flatMap(trackingOf)];
  const seen = new Set();
  const packageInfo = [order, ...transactions].flatMap((n) => all(n, "ShippingServiceSelected/ShippingPackageInfo"));
  const firstOf = (path) => packageInfo.map((p) => text(p, path)).find(Boolean) ?? null;
  return {
    orderId: text(order, "OrderID"),
    status: text(order, "OrderStatus"),
    cancelStatus: text(order, "CancelStatus"),
    created: text(order, "CreatedTime"),
    paid: text(order, "PaidTime"),
    shipped: text(order, "ShippedTime"),
    delivered: firstOf("ActualDeliveryTime"),
    deliveryWindow: [firstOf("ScheduledDeliveryTimeMin") || firstOf("EstimatedDeliveryTimeMin"), firstOf("ScheduledDeliveryTimeMax") || firstOf("EstimatedDeliveryTimeMax")],
    shipBy: firstOf("HandleByTime"),
    seller: text(order, "SellerUserID") || transactions.map((t) => text(t, "Item/Seller/UserID")).find(Boolean) || null,
    total: money(one(order, "Total")),
    items: transactions.map((t) => ({
      itemId: text(t, "Item/ItemID"),
      title: text(t, "Item/Title"),
      quantity: Number(text(t, "QuantityPurchased") || 1),
      price: money(one(t, "TransactionPrice")),
      returnStatus: openCase(t, "Status/ReturnStatus"),
      inquiryStatus: openCase(t, "Status/InquiryStatus"),
    })),
    tracking: tracking.filter((t) => !seen.has(t.number) && seen.add(t.number)),
  };
}

export const ORDER_FIELDS = ["orderId", "status", "cancelStatus", "created", "paid", "shipped", "delivered", "deliveryWindow", "shipBy", "seller", "total", "items", "tracking"];

export function stage(o) {
  if (o.status === "Cancelled" || o.status === "CancelPending" || (o.cancelStatus && !["NotApplicable", "CancelRejected", "CancelClosedForCommitment"].includes(o.cancelStatus)))
    return o.status === "Cancelled" || o.cancelStatus === "CancelComplete" ? "cancelled" : "cancellation in progress";
  if (o.delivered) return "delivered";
  if (o.shipped || o.tracking.length) return "shipped";
  if (o.paid) return "paid, not shipped yet";
  return "awaiting payment";
}

/** Fetches every buyer order created in the last `days` days, newest first. */
export async function fetchPurchases(token, { days = 30, now = new Date(), fetch: fetchImpl } = {}) {
  const to = new Date(now.getTime() - 2 * 60_000); // eBay recommends "now minus 2 minutes"
  const from = new Date(now.getTime() - days * 86_400_000);
  const orders = [];
  let truncated = false;
  for (let page = 1; ; page++) {
    const r = await tradingCall("GetOrders", getOrdersRequest({ from, to, page }), token, { fetch: fetchImpl });
    orders.push(...all(r, "OrderArray/Order").map(orderSummary));
    const more = text(r, "HasMoreOrders") === "true";
    if (!more) break;
    if (page >= MAX_PAGES) { truncated = true; break; }
  }
  orders.sort((a, b) => String(b.created).localeCompare(String(a.created)));
  return { orders, truncated };
}
