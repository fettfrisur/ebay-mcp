#!/usr/bin/env node
// Phase 0 check for purchase tracking: can a hand-minted eBay user token read the owner's own
// purchases through the Trading API? Calls GetOrders (OrderRole=Buyer) and GetMyeBayBuying.
//
// Usage:
//   EBAY_USER_TOKEN='v^1.1#…' node scripts/try-trading-api.mjs [--days 30] [--save build/trading]
//
// Mint the token on the developer portal ("User Tokens", production keyset, "OAuth" option,
// scope api_scope only). Pass it through the environment, never as an argument, and never commit it.
//
// Output is shape only: the element paths eBay returned and how often, and which of the fields
// get_my_purchases relies on were present. No titles, names, IDs or tracking numbers are printed,
// so the output is safe to paste into docs/purchase-tracking/README.md.
// --save also writes the raw XML responses (personal data!) to the given folder; build/ is gitignored.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { all, fetchPurchases, getMyeBayBuyingRequest, getOrdersRequest, one, parseXml, stage, TradingError, TRADING_URL, SITE_DE, COMPATIBILITY_LEVEL } from "../trading.js";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const days = Math.min(90, Math.max(1, Number(opt("--days", 30))));
const saveDir = opt("--save", null);
const token = process.env.EBAY_USER_TOKEN?.trim();
if (!token) { console.error("Set EBAY_USER_TOKEN to a production OAuth user access token."); process.exit(2); }

// Records raw responses for --save, then hands them on untouched.
const raw = [];
const recordingFetch = async (url, init) => {
  const res = await fetch(url, init);
  const body = await res.text();
  raw.push({ call: init.headers["X-EBAY-API-CALL-NAME"], status: res.status, body });
  return new Response(body, { status: res.status, headers: res.headers });
};

function shape(node, prefix = "", out = new Map()) {
  for (const c of node.children) {
    const path = prefix ? `${prefix}/${c.name}` : c.name;
    out.set(path, (out.get(path) || 0) + 1);
    shape(c, path, out);
  }
  return out;
}
const printShape = (xml) => {
  for (const [path, n] of shape(parseXml(xml))) console.log(`  ${path}${n > 1 ? `  ×${n}` : ""}`);
};

console.log(`Trading API ${TRADING_URL} · site ${SITE_DE} · compatibility level ${COMPATIBILITY_LEVEL}\n`);

// 1. GetOrders as buyer, through the same code the tool uses
console.log(`== GetOrders, OrderRole=Buyer, last ${days} days`);
try {
  const { orders, truncated } = await fetchPurchases(token, { days, fetch: recordingFetch });
  console.log(`ok: ${orders.length} orders${truncated ? " (stopped at the page cap)" : ""}`);
  const has = (f) => orders.filter(f).length;
  console.log(`  paid ${has((o) => o.paid)} · shipped ${has((o) => o.shipped)} · tracking ${has((o) => o.tracking.length)} · delivered ${has((o) => o.delivered)} · delivery window ${has((o) => o.deliveryWindow.some(Boolean))} · seller ${has((o) => o.seller)}`);
  const stages = {};
  for (const o of orders) stages[stage(o)] = (stages[stage(o)] || 0) + 1;
  console.log("  stages:", JSON.stringify(stages));
} catch (e) {
  console.log(`failed: ${e instanceof TradingError ? `${e.kind}: ${e.message}` : e}`);
}
for (const r of raw.filter((r) => r.call === "GetOrders")) { console.log(`\n  response shape (HTTP ${r.status}):`); try { printShape(r.body); } catch { console.log("  (not XML)"); } }

// 2. GetMyeBayBuying, WonList (bought and won items)
console.log("\n== GetMyeBayBuying, WonList, last 60 days");
const before = raw.length;
try {
  const r = await recordingFetch(TRADING_URL, {
    method: "POST", body: getMyeBayBuyingRequest({ days: 60 }),
    headers: { "Content-Type": "text/xml; charset=utf-8", "X-EBAY-API-CALL-NAME": "GetMyeBayBuying", "X-EBAY-API-SITEID": SITE_DE, "X-EBAY-API-COMPATIBILITY-LEVEL": COMPATIBILITY_LEVEL, "X-EBAY-API-IAF-TOKEN": token },
  });
  const doc = parseXml(await r.text());
  const resp = one(doc, "GetMyeBayBuyingResponse");
  console.log(`HTTP ${r.status} · Ack ${resp ? all(resp, "Ack")[0]?.text : "?"} · won entries ${resp ? all(resp, "WonList/OrderTransactionArray/OrderTransaction").length : 0}`);
} catch (e) {
  console.log(`failed: ${e.message || e}`);
}
for (const r of raw.slice(before)) { console.log(`\n  response shape (HTTP ${r.status}):`); try { printShape(r.body); } catch { console.log("  (not XML)"); } }

if (saveDir) {
  mkdirSync(saveDir, { recursive: true });
  raw.forEach((r, i) => writeFileSync(join(saveDir, `${i + 1}-${r.call}.xml`), r.body));
  writeFileSync(join(saveDir, "requests.xml"), getOrdersRequest({ from: new Date(Date.now() - days * 864e5), to: new Date() }) + "\n\n" + getMyeBayBuyingRequest());
  console.log(`\nraw responses saved to ${saveDir} (contains personal data; do not commit)`);
}
