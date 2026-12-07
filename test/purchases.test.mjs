// Purchase tracking: Trading API parsing, the eBay consent callback, encrypted token storage,
// and the get_my_purchases / connect_ebay_account tools. eBay is mocked; no network.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { TOKEN_KEY, forgetAccessToken, openRecord, sealRecord } from '../ebay-account.js';
import { fetchPurchases, orderSummary, parseXml, one, stage } from '../trading.js';
import { fixture, grant } from './fixture.mjs';

const KEY = Buffer.alloc(32, 7).toString('base64');
const realFetch = globalThis.fetch;
let calls;

const order = ({ id, created, paid, shipped, delivered, tracking, status = 'Completed', title = 'Nokia Lumia 930 &amp; Ladekabel' }) => `
  <Order>
    <OrderID>${id}</OrderID><OrderStatus>${status}</OrderStatus><CancelStatus>NotApplicable</CancelStatus>
    <CreatedTime>${created}</CreatedTime>${paid ? `<PaidTime>${paid}</PaidTime>` : ''}${shipped ? `<ShippedTime>${shipped}</ShippedTime>` : ''}
    <SellerUserID>handy-haus</SellerUserID>
    <Total currencyID="EUR">94.99</Total>
    <ShippingServiceSelected><ShippingPackageInfo>
      <ScheduledDeliveryTimeMin>2026-12-04T09:00:00.000Z</ScheduledDeliveryTimeMin><ScheduledDeliveryTimeMax>2026-12-05T18:00:00.000Z</ScheduledDeliveryTimeMax>
      ${delivered ? `<ActualDeliveryTime>${delivered}</ActualDeliveryTime>` : ''}
    </ShippingPackageInfo></ShippingServiceSelected>
    <TransactionArray><Transaction>
      <Item><ItemID>110012345678</ItemID><Title>${title}</Title></Item>
      <QuantityPurchased>1</QuantityPurchased><TransactionPrice currencyID="EUR">89.00</TransactionPrice>
      ${tracking ? `<ShippingDetails><ShipmentTrackingDetails><ShippingCarrierUsed>DHL</ShippingCarrierUsed><ShipmentTrackingNumber>${tracking}</ShipmentTrackingNumber></ShipmentTrackingDetails></ShippingDetails>` : ''}
    </Transaction></TransactionArray>
  </Order>`;

const getOrders = (orders, more = false) => `<?xml version="1.0" encoding="UTF-8"?>
<GetOrdersResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Timestamp>2026-12-07T10:00:00.000Z</Timestamp><Ack>Success</Ack>
<OrderArray>${orders.join('')}</OrderArray><HasMoreOrders>${more}</HasMoreOrders></GetOrdersResponse>`;

const SHIPPED = order({ id: '12-11111-11111', created: '2026-12-01T13:03:00.000Z', paid: '2026-12-01T13:04:00.000Z', shipped: '2026-12-02T08:00:00.000Z', tracking: '00340434161234567890' });
const DELIVERED = order({ id: '12-22222-22222', created: '2026-11-20T10:00:00.000Z', paid: '2026-11-20T10:01:00.000Z', shipped: '2026-11-21T10:00:00.000Z', delivered: '2026-11-23T12:00:00.000Z', title: 'Hülle' });
const UNPAID = order({ id: '12-33333-33333', created: '2026-12-06T10:00:00.000Z' });

/** Routes mocked eBay endpoints; anything else goes to the real fetch (there is none in tests). */
function mockEbay({ tokenResponse, trading }) {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === 'https://api.ebay.com/identity/v1/oauth2/token') {
      const form = new URLSearchParams(String(init.body));
      calls.push({ url, form, headers: init.headers });
      const [status, body] = tokenResponse(form);
      return Response.json(body, { status });
    }
    if (url === 'https://api.ebay.com/ws/api.dll') {
      calls.push({ url, body: String(init.body), headers: init.headers });
      return new Response(trading(String(init.body), init.headers), { status: 200, headers: { 'Content-Type': 'text/xml' } });
    }
    return realFetch(input, init);
  };
}

beforeEach(() => { calls = []; forgetAccessToken(); });
afterEach(() => { globalThis.fetch = realFetch; forgetAccessToken(); });

function ebayFixture() {
  const f = fixture();
  Object.assign(f.env, { EBAY_CLIENT_ID: 'app-id', EBAY_CLIENT_SECRET: 'cert-id', EBAY_RUNAME: 'Owner-ebaymcp-PRD-runame', EBAY_TOKEN_KEY: KEY });
  return f;
}

async function callTool(f, name, args = {}) {
  const g = await grant(f);
  const t = await (await f.request('/token', { method: 'POST', body: g.form })).json();
  const r = await f.request('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', authorization: 'Bearer ' + t.access_token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  assert.equal(r.status, 200);
  return (await r.json()).result;
}

const connected = async (f) => f.env.OAUTH_KV.put(TOKEN_KEY, await sealRecord(f.env, { refresh_token: 'v^1.1#refresh-secret', refresh_expires_at: Date.now() + 1e10, scope: 'https://api.ebay.com/oauth/api_scope', connected_at: Date.now() }));

test('XML reader handles entities, attributes, CDATA and namespaces', () => {
  const doc = parseXml('<?xml version="1.0"?><a:R xmlns:a="x"><!-- c --><T k="1 &amp; 2">x &lt; y</T><C><![CDATA[<b>]]></C><E/></a:R>');
  const r = one(doc, 'R');
  assert.equal(one(r, 'T').attrs.k, '1 & 2');
  assert.equal(one(r, 'T').text, 'x < y');
  assert.equal(one(r, 'C').text, '<b>');
  assert.ok(one(r, 'E'));
  assert.throws(() => parseXml('<a><b></a>'));
});

test('orders reduce to status, tracking and delivery fields', () => {
  const orders = one(parseXml(getOrders([SHIPPED, DELIVERED, UNPAID])), 'GetOrdersResponse');
  const [s, d, u] = orders.children.find((c) => c.name === 'OrderArray').children.map(orderSummary);
  assert.equal(stage(s), 'shipped');
  assert.deepEqual(s.tracking, [{ carrier: 'DHL', number: '00340434161234567890' }]);
  assert.equal(s.items[0].title, 'Nokia Lumia 930 & Ladekabel');
  assert.equal(s.items[0].price, '89.00 €');
  assert.equal(s.seller, 'handy-haus');
  assert.equal(stage(d), 'delivered');
  assert.equal(stage(u), 'awaiting payment');
  assert.equal(stage({ ...u, status: 'Cancelled' }), 'cancelled');
});

test('GetOrders asks as buyer with the user token and follows pages', async () => {
  let page = 0;
  mockEbay({ tokenResponse: () => [500, {}], trading: () => (++page === 1 ? getOrders([DELIVERED], true) : getOrders([SHIPPED])) });
  const { orders, truncated } = await fetchPurchases('user-token', { days: 30, now: new Date('2026-12-07T12:00:00Z') });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['X-EBAY-API-IAF-TOKEN'], 'user-token');
  assert.equal(calls[0].headers['X-EBAY-API-CALL-NAME'], 'GetOrders');
  assert.equal(calls[0].headers['X-EBAY-API-SITEID'], '77');
  assert.match(calls[0].body, /<OrderRole>Buyer<\/OrderRole>/);
  assert.match(calls[0].body, /<CreateTimeFrom>2026-11-07T12:00:00.000Z<\/CreateTimeFrom>/);
  assert.match(calls[1].body, /<PageNumber>2<\/PageNumber>/);
  assert.equal(truncated, false);
  assert.deepEqual(orders.map((o) => o.orderId), ['12-11111-11111', '12-22222-22222']); // newest first
});

test('consent callback checks single-use state and stores only an encrypted refresh token', async () => {
  const f = ebayFixture();
  mockEbay({ tokenResponse: (form) => {
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('redirect_uri'), 'Owner-ebaymcp-PRD-runame');
    return [200, { access_token: 'v^1.1#access', expires_in: 7200, refresh_token: 'v^1.1#refresh-secret', refresh_token_expires_in: 47304000 }];
  }, trading: () => '' });

  const text = (await callTool(f, 'connect_ebay_account')).content[0].text;
  assert.match(text, /not connected/);
  const link = new URL(text.match(/https:\/\/auth\.ebay\.com\/\S+/)[0]);
  assert.equal(link.searchParams.get('redirect_uri'), 'Owner-ebaymcp-PRD-runame');
  assert.equal(link.searchParams.get('scope'), 'https://api.ebay.com/oauth/api_scope');
  const state = link.searchParams.get('state');

  assert.equal((await f.request('/ebay/callback?state=forged&code=c')).status, 400);
  assert.equal(calls.length, 0);
  const ok = await worker.fetch(new Request(`${f.env.BASE_URL}/ebay/callback?state=${state}&code=c`), f.env, f.ctx);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /connected/);
  assert.equal((await f.request(`/ebay/callback?state=${state}&code=c`)).status, 400); // single use

  const stored = await f.env.OAUTH_KV.get(TOKEN_KEY);
  assert.doesNotMatch(stored, /refresh-secret/);
  assert.equal((await openRecord(f.env, stored)).refresh_token, 'v^1.1#refresh-secret');
  await assert.rejects(openRecord({ EBAY_TOKEN_KEY: Buffer.alloc(32, 8).toString('base64') }, stored));
});

test('a declined consent stores nothing', async () => {
  const f = ebayFixture();
  mockEbay({ tokenResponse: () => [200, {}], trading: () => '' });
  const link = new URL((await callTool(f, 'connect_ebay_account')).content[0].text.match(/https:\/\/auth\.ebay\.com\/\S+/)[0]);
  const r = await f.request(`/ebay/callback?state=${link.searchParams.get('state')}&error=access_denied`);
  assert.equal(r.status, 400);
  assert.equal(await f.env.OAUTH_KV.get(TOKEN_KEY), null);
});

test('get_my_purchases refreshes the user token and lists orders in plain text', async () => {
  const f = ebayFixture(); await connected(f);
  mockEbay({ tokenResponse: (form) => {
    assert.equal(form.get('grant_type'), 'refresh_token');
    assert.equal(form.get('refresh_token'), 'v^1.1#refresh-secret');
    return [200, { access_token: 'fresh-user-token', expires_in: 7200 }];
  }, trading: (_, headers) => { assert.equal(headers['X-EBAY-API-IAF-TOKEN'], 'fresh-user-token'); return getOrders([SHIPPED, DELIVERED, UNPAID]); } });

  const all = (await callTool(f, 'get_my_purchases')).content[0].text;
  assert.match(all, /3 orders/);
  assert.match(all, /\[2\] shipped · ordered .* · seller handy-haus/);
  assert.match(all, /tracking: DHL 00340434161234567890/);
  assert.match(all, /expected delivery: Fri 4 Dec – Sat 5 Dec/);
  assert.match(all, /https:\/\/www\.ebay\.de\/itm\/110012345678/);

  const open = (await callTool(f, 'get_my_purchases', { status: 'open', days: 60 })).content[0].text;
  assert.match(open, /2 orders/);
  assert.doesNotMatch(open, /delivered \w{3} \d/);
  assert.equal(calls.filter((c) => c.form).length, 1); // access token reused from memory
});

test('get_my_purchases explains missing setup, missing consent and refused tokens', async () => {
  const bare = fixture();
  assert.match((await callTool(bare, 'get_my_purchases')).content[0].text, /unavailable \(eBay sign-in is not set up/);
  assert.match((await callTool(bare, 'connect_ebay_account')).content[0].text, /EBAY_RUNAME/);

  const f = ebayFixture();
  assert.match((await callTool(f, 'get_my_purchases')).content[0].text, /unavailable \(eBay account not connected; run connect_ebay_account/);

  await connected(f);
  mockEbay({ tokenResponse: () => [400, { error: 'invalid_grant' }], trading: () => '' });
  assert.match((await callTool(f, 'get_my_purchases')).content[0].text, /expired or was revoked/);

  mockEbay({ tokenResponse: () => [200, { access_token: 'x', expires_in: 7200 }],
    trading: () => '<GetOrdersResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>Invalid IAF token.</ShortMessage><ErrorCode>21916984</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetOrdersResponse>' });
  assert.match((await callTool(f, 'get_my_purchases')).content[0].text, /refused the account token .*connect_ebay_account again/);

  const bad = await callTool(f, 'get_my_purchases', { days: 120 });
  assert.equal(bad.isError, true);
});
