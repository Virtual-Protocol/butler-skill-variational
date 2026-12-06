import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { envelopeFromError, clientOrderId } from "../scripts/lib/common.mjs";
import { openMain, closeMain, limitMain, tpslMain, cancelMain, leverageMain, reverseMain } from "../scripts/lib/trade.mjs";
import { statusMain, accountMain, saveKeyMain, venueReadMain } from "../scripts/lib/read.mjs";
import { keyCreateMain, keyRevokeMain } from "../scripts/lib/keys.mjs";
import {
  KEY,
  T0,
  WALLET,
  OTHER_WALLET,
  SEED,
  OTHER_SEED,
  PUBLIC,
  keyItem,
  account,
  accountPending,
  accountNotFound,
  position,
  zeroPosition,
  instrument,
  ticker,
  order,
  tpOrder,
  limitOrder,
  canceled,
  errors,
  siteViews,
  fakeClock,
  fakeSigner,
  fakeApi,
  fakeSite,
  depsFor,
  ok,
  NEW_SEED,
  NEW_PUBLIC,
  DIGEST,
  EXPIRES_MS,
  newSeedBytes,
  pendingItem,
  approvalView,
  finishView,
  revokeView,
} from "./fixtures.mjs";

const run = (main, argv, deps) => main(argv, deps).catch(envelopeFromError);
const CID = clientOrderId(KEY, "open");
const ALLOWED_ORDER_KEYS = new Set(["symbol", "side", "size", "max_slippage", "type", "client_order_id", "reduce_only", "take_profit", "stop_loss", "price", "trigger_by", "trigger_price"]);
const filled = (over = {}) => order({ status: "filled", fill_price: "60010", client_order_id: CID, ...over });

function openApi({ positions, lookup = ok({ results: [] }), post, poll, extra = [] } = {}) {
  return fakeApi([
    ...extra,
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: CID }, reply: lookup },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: positions ?? [ok(zeroPosition("1")), ok(position({ size: "0.00033", leverage: "1" }))] },
    { method: "GET", path: "/v1/tickers/BTC-PERP", reply: ok(ticker) },
    { method: "POST", path: "/v1/orders", reply: post ?? { status: 202, body: { placed: [order({ client_order_id: CID })] } } },
    { method: "GET", path: /^\/v1\/orders\/[0-9a-f-]+$/, reply: poll ?? [ok(filled())] },
  ]);
}

const OPEN = ["--market", "BTC", "--usd", "20", "--idempotency-key", KEY];

function setup({ item = keyItem(), signer, api, site, clock } = {}) {
  const s = signer ?? fakeSigner({ item });
  const a = api ?? openApi();
  const st = site ?? fakeSite();
  const c = clock ?? fakeClock();
  return { signer: s, api: a, site: st, clock: c, deps: depsFor({ signer: s, api: a, site: st, clock: c }) };
}

test("1. no key: NO_KEY and zero fetches", async () => {
  const t = setup({ signer: fakeSigner() });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.error.code, "NO_KEY");
  assert.equal(env.status, "needs_key");
  assert.equal(t.api.calls.length, 0);
});

test("2. expired key: KEY_EXPIRED and nothing sent", async () => {
  const t = setup({ item: keyItem({ days: -1 }) });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.error.code, "KEY_EXPIRED");
  assert.equal(t.api.calls.length, 0);
});

test("3. expiring and rotate-needed keys still trade, with warnings", async () => {
  const a = setup({ item: keyItem({ days: 20 }) });
  const e1 = await run(openMain, OPEN, a.deps);
  assert.equal(e1.status, "done");
  assert.deepEqual(e1.data.warnings, [{ code: "KEY_EXPIRING", daysLeft: 20 }]);
  const b = setup({ item: keyItem({ days: 5 }) });
  const e2 = await run(openMain, OPEN, b.deps);
  assert.equal(e2.status, "done");
  assert.deepEqual(e2.data.warnings, [{ code: "KEY_ROTATE_NEEDED", daysLeft: 5 }]);
});

test("4. leverage already equal: no acp, order body has no leverage", async () => {
  const t = setup();
  const env = await run(openMain, [...OPEN, "--tp", "70000", "--sl", "50000"], t.deps);
  assert.equal(env.status, "done");
  assert.equal(t.site.calls.length, 0);
  const [post] = t.api.posts();
  for (const k of Object.keys(post.body)) assert.ok(ALLOWED_ORDER_KEYS.has(k), k);
  assert.equal("leverage" in post.body, false);
  assert.equal("margin_mode" in post.body, false);
  assert.deepEqual(post.body, {
    symbol: "BTC-PERP",
    side: "buy",
    size: "0.00033",
    max_slippage: "0.01",
    type: "market",
    client_order_id: CID,
    reduce_only: false,
    take_profit: { trigger_price: "70000", trigger_by: "mark", max_slippage: "0.03" },
    stop_loss: { trigger_price: "50000", trigger_by: "mark", max_slippage: "0.03" },
  });
  assert.equal(env.data.fillPrice, "60010");
  assert.equal(env.data.leverage, "1");
  assert.equal(env.idempotencyKey, KEY);
});

test("5. leverage 50 asked 1: leverage card, ledger done, then the order", async () => {
  const api = openApi({ positions: [ok(zeroPosition("50")), ok(zeroPosition("1")), ok(position({ size: "0.00033", leverage: "1" }))] });
  const site = fakeSite({ views: [siteViews.done] });
  const t = setup({ api, site });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.status, "done");
  const acp = site.acpCalls();
  assert.equal(acp.length, 1);
  assert.deepEqual(acp[0].argv, ["acp", "site", "variational", "leverage", "--market", "BTC", "--leverage", "1", "--network", "testnet", "--idempotency-key", `${KEY}:lev`, "--json"]);
  assert.equal(acp[0].opts.env.BUTLER_SITE_WAIT_MS, "3000");
  assert.ok(acp[0].opts.timeoutMs <= 25_000);
  assert.deepEqual(site.calls[0].argv, ["bevo-read", "get", `/exec-requests/${KEY}:lev`, "--param", "route=site"]);
  assert.equal(api.posts().length, 1);
  assert.equal(env.data.position.leverage, "1");
});

test("6. ledger pending_approval until the budget ends: pending_owner_approval, no order", async () => {
  const api = openApi({ positions: [ok(zeroPosition("50"))] });
  const site = fakeSite({ views: [siteViews.pending] });
  const t = setup({ api, site });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.ok, true);
  assert.equal(env.status, "pending_owner_approval");
  assert.equal(env.data.step, "leverage");
  assert.equal(env.data.siteKey, `${KEY}:lev`);
  assert.equal(api.posts().length, 0);
  assert.ok(t.clock.now() - t.clock.startedAt <= 110_000 - 8_000 - 35_000);
  const again = fakeSite({ views: [siteViews.done], filedBefore: true });
  const t2 = setup({ api: openApi({ positions: [ok(zeroPosition("50")), ok(zeroPosition("1")), ok(position({ size: "0.00033", leverage: "1" }))] }), site: again });
  const env2 = await run(openMain, OPEN, t2.deps);
  assert.equal(env2.status, "done");
  assert.equal(again.acpCalls().length, 0);
});

test("7. leverage done on another network or wallet: nothing sent", async () => {
  for (const [view, code] of [
    [siteViews.envMismatch, "ENV_MISMATCH"],
    [siteViews.walletMismatch, "WALLET_MISMATCH"],
    [siteViews.rejected, "OWNER_DECLINED"],
    [siteViews.failed, "LEVERAGE_NOT_SET"],
    [siteViews.unknown, "LEVERAGE_UNKNOWN"],
  ]) {
    const api = openApi({ positions: [ok(zeroPosition("50"))] });
    const t = setup({ api, site: fakeSite({ views: [view] }) });
    const env = await run(openMain, OPEN, t.deps);
    assert.equal(env.error?.code, code);
    assert.equal(api.posts().length, 0);
  }
  const refused = fakeSite({ acp: { status: "refused", code: "SITE_ACTION_NOT_ENABLED", httpStatus: 400, error: "Variational leverage is switched off" } });
  const api = openApi({ positions: [ok(zeroPosition("50"))] });
  const env = await run(openMain, OPEN, setup({ api, site: refused }).deps);
  assert.equal(env.error.code, "LEVERAGE_UNAVAILABLE");
  assert.equal(api.posts().length, 0);
});

test("7b. server refuses the network: ENV_MISMATCH and no order", async () => {
  const refused = fakeSite({ acp: { status: "refused", code: "SITE_BAD_ARGS", httpStatus: 400, error: "network must match the server's Variational network" } });
  const api = openApi({ positions: [ok(zeroPosition("50"))] });
  const env = await run(openMain, OPEN, setup({ api, site: refused }).deps);
  assert.equal(env.error.code, "ENV_MISMATCH");
  assert.equal(api.posts().length, 0);
});

test("8. filled at another leverage: LEVERAGE_MISMATCH with the order", async () => {
  const api = openApi({ positions: [ok(zeroPosition("50")), ok(zeroPosition("1")), ok(position({ size: "0.00033", leverage: "50" }))] });
  const t = setup({ api, site: fakeSite({ views: [siteViews.done] }) });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, "LEVERAGE_MISMATCH");
  assert.equal(env.data.order.orderId, filled().order_id);
  assert.equal(env.data.position.leverage, "50");
  assert.match(env.error.hint, /close\.mjs/);
});

test("9. short while long: POSITION_CONFLICT", async () => {
  const api = openApi({ positions: [ok(position({ leverage: "1" }))] });
  const t = setup({ api });
  const env = await run(openMain, [...OPEN, "--side", "short"], t.deps);
  assert.equal(env.error.code, "POSITION_CONFLICT");
  assert.equal(api.posts().length, 0);
  assert.equal(t.site.calls.length, 0);
});

test("9c. margin: a market Omni left isolated refuses a plain open; --margin isolated trades it", async () => {
  const isoZero = position({ size: "0", leverage: "1", margin: "isolated" });
  const isoHeld = position({ size: "0.00033", leverage: "1", margin: "isolated" });
  const api = openApi({ positions: [ok(isoZero)] });
  const t = setup({ api });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.error.code, "MARGIN_MODE_SITE");
  assert.deepEqual(env.data, { marketMode: "isolated", wanted: "cross" });
  assert.match(env.error.hint, /acp site variational open … --margin cross/);
  assert.equal(api.posts().length, 0);
  assert.equal(t.site.calls.length, 0);

  const iso = setup({ api: openApi({ positions: [ok(isoZero), ok(isoHeld)] }) });
  const done = await run(openMain, [...OPEN, "--margin", "isolated"], iso.deps);
  assert.equal(done.status, "done");
  assert.equal(done.data.position.marginMode, "isolated");
  assert.equal("margin_mode" in iso.api.posts()[0].body, false);

  const cross = setup();
  const wantIso = await run(openMain, [...OPEN, "--margin", "isolated"], cross.deps);
  assert.equal(wantIso.error.code, "MARGIN_MODE_SITE");
  assert.deepEqual(wantIso.data, { marketMode: "cross", wanted: "isolated" });
  assert.equal(cross.api.posts().length, 0);
});

test("9d. margin: a held position keeps its mode; bad or unsupported modes send nothing", async () => {
  const isoHeld = position({ size: "0.00033", leverage: "1", margin: "isolated" });
  const add = setup({ api: openApi({ positions: [ok(isoHeld), ok(position({ size: "0.00066", leverage: "1", margin: "isolated" }))] }) });
  assert.equal((await run(openMain, OPEN, add.deps)).status, "done");

  const held = setup({ api: openApi({ positions: [ok(isoHeld)] }) });
  const env = await run(openMain, [...OPEN, "--margin", "cross"], held.deps);
  assert.equal(env.error.code, "MARGIN_MODE_HELD");
  assert.equal(held.api.posts().length, 0);

  const bad = setup();
  assert.equal((await run(openMain, [...OPEN, "--margin", "portfolio"], bad.deps)).error.code, "BAD_ARGS");
  assert.equal(bad.api.calls.length, 0);

  const crossOnly = { ...instrument, margin_modes: ["cross"] };
  const api = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(crossOnly) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: CID }, reply: ok({ results: [] }) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(zeroPosition("1")) },
  ]);
  const un = await run(openMain, [...OPEN, "--margin", "isolated"], setup({ api }).deps);
  assert.equal(un.error.code, "MARGIN_MODE_UNSUPPORTED");
  assert.equal(api.posts().length, 0);
});

test("10. account pending", async () => {
  const api = openApi({ lookup: accountPending });
  const env = await run(openMain, OPEN, setup({ api }).deps);
  assert.equal(env.error.code, "ACCOUNT_PENDING");
  assert.equal(api.posts().length, 0);
  const a2 = fakeApi([{ method: "GET", path: "/v1/account", reply: accountPending }]);
  assert.equal((await run(accountMain, [], setup({ api: a2 }).deps)).status, "account_pending");
  const a3 = fakeApi([{ method: "GET", path: "/v1/account", reply: accountNotFound }]);
  assert.equal((await run(accountMain, [], setup({ api: a3 }).deps)).status, "no_account");
  const a4 = fakeApi([
    { method: "GET", path: "/v1/account", reply: ok(account) },
    { method: "GET", path: "/v1/positions", reply: ok({ results: [position(), zeroPosition("5")] }) },
  ]);
  const e4 = await run(accountMain, [], setup({ api: a4 }).deps);
  assert.equal(e4.status, "done");
  assert.equal(e4.data.positions.length, 1);
  assert.equal(e4.data.account.equity, "4999.893466");
});

test("11. replay by client_order_id: no second POST", async () => {
  const api = openApi({ lookup: ok({ results: [filled()] }) });
  const t = setup({ api });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.status, "done");
  assert.equal(api.posts().length, 0);
  assert.equal(t.site.calls.length, 0);
});

test("11b. lookup answers 404 order_not_found (live testnet): a new order, one POST", async () => {
  const lookup = { status: 404, body: { error_code: "order_not_found", error_message: "the account has no order with this id" } };
  const api = openApi({ lookup });
  const t = setup({ api });
  const env = await run(openMain, OPEN, t.deps);
  assert.equal(env.status, "done");
  assert.equal(api.posts().length, 1);
});

test("12. outcome_unknown: lookup hit continues, miss is ORDER_UNKNOWN", async () => {
  const hit = openApi({ post: errors.outcomeUnknown, lookup: [ok({ results: [] }), ok({ results: [filled()] })] });
  const e1 = await run(openMain, OPEN, setup({ api: hit }).deps);
  assert.equal(e1.status, "done");
  assert.equal(hit.posts().length, 1);
  const miss = openApi({ post: errors.outcomeUnknown, lookup: [ok({ results: [] })] });
  const e2 = await run(openMain, OPEN, setup({ api: miss }).deps);
  assert.equal(e2.error.code, "ORDER_UNKNOWN");
  assert.equal(miss.posts().length, 1);
  const net = openApi({ post: "network", lookup: [ok({ results: [] })] });
  const e3 = await run(openMain, OPEN, setup({ api: net }).deps);
  assert.equal(e3.error.code, "ORDER_UNKNOWN");
  assert.equal(net.posts().length, 1);
  const dup = openApi({ post: { status: 409, body: { error_code: "duplicate_client_order_id", error_message: "dup", order: filled() } } });
  assert.equal((await run(openMain, OPEN, setup({ api: dup }).deps)).status, "done");
});

test("12b. POST 500 internal_error is unknown: lookup hit is done, no second POST", async () => {
  const api = openApi({ post: { status: 500, body: { error_code: "internal_error", error_message: "boom" } }, lookup: [ok({ results: [] }), ok({ results: [filled()] })] });
  const env = await run(openMain, OPEN, setup({ api }).deps);
  assert.equal(env.status, "done");
  assert.equal(api.posts().length, 1);
});

test("13. rejected at execution: ORDER_REJECTED", async () => {
  const api = openApi({ poll: [ok(order({ status: "rejected", reason: "slippage_exceeded", client_order_id: CID }))] });
  const env = await run(openMain, OPEN, setup({ api }).deps);
  assert.equal(env.error.code, "ORDER_REJECTED");
  assert.equal(env.error.data?.reason ?? env.data.reason, "slippage_exceeded");
});

function closeApi(cid, { after = zeroPosition("1") } = {}) {
  return fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: cid }, reply: ok({ results: [] }) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: [ok(position()), ok(after)] },
    { method: "POST", path: "/v1/orders", reply: (call) => ({ status: 202, body: { placed: [order({ ...call.body, client_order_id: cid })] } }) },
    { method: "GET", path: /^\/v1\/orders\/[0-9a-f-]+$/, reply: ok(order({ status: "filled", fill_price: "60000", client_order_id: cid, side: "sell" })) },
  ]);
}

test("14. close: all, percent floored, reduce_only", async () => {
  const cid = clientOrderId(KEY, "close");
  const all = closeApi(cid);
  const e1 = await run(closeMain, ["--market", "BTC", "--idempotency-key", KEY], setup({ api: all }).deps);
  assert.equal(e1.status, "done");
  const p1 = all.posts()[0].body;
  assert.equal(p1.size, "0.000167");
  assert.equal(p1.side, "sell");
  assert.equal(p1.reduce_only, true);
  assert.equal(e1.data.tpslCanceledByVenue, true);
  const half = closeApi(cid, { after: position({ size: "0.000087" }) });
  const e2 = await run(closeMain, ["--market", "BTC", "--percent", "50", "--idempotency-key", KEY], setup({ api: half }).deps);
  assert.equal(half.posts()[0].body.size, "0.00008");
  assert.equal(e2.data.tpslCanceledByVenue, undefined);
  const big = closeApi(cid);
  const e3 = await run(closeMain, ["--market", "BTC", "--size", "1", "--idempotency-key", KEY], setup({ api: big }).deps);
  assert.equal(e3.error.code, "SIZE_TOO_BIG");
  assert.equal(big.posts().length, 0);
  const none = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/orders", reply: ok({ results: [] }) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(zeroPosition("1")) },
  ]);
  assert.equal((await run(closeMain, ["--market", "BTC", "--idempotency-key", KEY], setup({ api: none }).deps)).error.code, "NO_POSITION");
});

test("14b. a duty trades only from its own wallet and only hands-free; close and cancel still run", async () => {
  const env = { BEVO_SESSION_ID: "agent:main:bevo:duty:11111111-2222-3333-4444-555555555555" };
  const inDuty = (walletScope, approval, api) =>
    depsFor({ signer: fakeSigner({ item: keyItem(), walletScope, approval }), api, env });
  const mainApi = openApi();
  assert.equal((await run(openMain, OPEN, inDuty("main", "auto", mainApi))).error.code, "DUTY_WALLET_REQUIRED");
  assert.equal(mainApi.posts().length, 0);
  const cardApi = openApi();
  assert.equal((await run(openMain, OPEN, inDuty("duty", "card", cardApi))).error.code, "DUTY_NOT_HANDS_FREE");
  assert.equal(cardApi.posts().length, 0);
  const cid = clientOrderId(KEY, "close");
  const mainClose = closeApi(cid);
  assert.equal((await run(closeMain, ["--market", "BTC", "--idempotency-key", KEY], inDuty("main", "auto", mainClose))).error.code, "DUTY_WALLET_REQUIRED");
  assert.equal(mainClose.posts().length, 0);
  const exitApi = closeApi(cid);
  assert.equal((await run(closeMain, ["--market", "BTC", "--idempotency-key", KEY], inDuty("duty", "card", exitApi))).status, "done");
  const live = await run(openMain, OPEN, inDuty("duty", "auto", openApi()));
  assert.ok(!["DUTY_WALLET_REQUIRED", "DUTY_NOT_HANDS_FREE"].includes(live.error?.code));
  const chat = await run(openMain, OPEN, depsFor({ signer: fakeSigner({ item: keyItem() }), api: openApi() }));
  assert.ok(!["DUTY_WALLET_REQUIRED", "DUTY_NOT_HANDS_FREE"].includes(chat.error?.code));
});

test("15. cancel: query only, never a body; batch by symbol", async () => {
  const o = limitOrder();
  const api = fakeApi([
    { method: "DELETE", path: "/v1/orders", reply: ok(canceled(o)) },
    { method: "DELETE", path: "/v1/orders/batch", reply: ok({ canceled: [canceled(o)] }) },
  ]);
  const t = setup({ api });
  const e1 = await run(cancelMain, ["--order", o.order_id, "--idempotency-key", KEY], t.deps);
  assert.equal(e1.status, "done");
  const e2 = await run(cancelMain, ["--market", "btc", "--idempotency-key", KEY], t.deps);
  assert.equal(e2.data.canceled.length, 1);
  const e3 = await run(cancelMain, ["--all", "--idempotency-key", KEY], t.deps);
  assert.equal(e3.status, "done");
  const e4 = await run(cancelMain, ["--client-order-id", "bv-x", "--idempotency-key", KEY], t.deps);
  assert.equal(e4.status, "done");
  const dels = api.deletes();
  assert.equal(dels.length, 4);
  for (const d of dels) {
    assert.equal(d.raw, undefined);
    assert.equal(d.headers["content-type"], undefined);
  }
  assert.equal(dels[0].pq, `/v1/orders?order_id=${o.order_id}`);
  assert.equal(dels[1].pq, "/v1/orders/batch?symbol=BTC-PERP");
  assert.equal(dels[2].pq, "/v1/orders/batch?all=true");
  assert.equal(dels[3].pq, "/v1/orders?client_order_id=bv-x");
  assert.equal((await run(cancelMain, ["--all", "--market", "BTC", "--idempotency-key", KEY], t.deps)).error.code, "BAD_ARGS");
});

test("16. tpsl cancels the old one, then places; a wrong-side price sends nothing", async () => {
  const tpCid = clientOrderId(KEY, "tp");
  const old = tpOrder({ client_order_id: null });
  const api = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(position({ leverage: "1" })) },
    { method: "GET", path: "/v1/tickers/BTC-PERP", reply: ok(ticker) },
    { method: "GET", path: "/v1/orders", query: { symbol: "BTC-PERP" }, reply: ok({ results: [old, limitOrder()] }) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: tpCid }, reply: ok({ results: [] }) },
    { method: "DELETE", path: "/v1/orders", reply: ok(canceled(old)) },
    { method: "POST", path: "/v1/orders", reply: (call) => ({ status: 202, body: { placed: [tpOrder({ order_id: "55555555-5555-4555-8555-555555555555", client_order_id: call.body.client_order_id })] } }) },
  ]);
  const env = await run(tpslMain, ["--market", "BTC", "--tp", "75000", "--idempotency-key", KEY], setup({ api }).deps);
  assert.equal(env.status, "placed");
  assert.deepEqual(env.data.canceled, [old.order_id]);
  const iDel = api.calls.findIndex((c) => c.method === "DELETE");
  const iPost = api.calls.findIndex((c) => c.method === "POST");
  assert.ok(iDel >= 0 && iPost > iDel);
  assert.equal(api.deletes().length, 1);
  assert.deepEqual(api.posts()[0].body, {
    symbol: "BTC-PERP",
    side: "sell",
    size: "0.000167",
    trigger_price: "75000",
    trigger_by: "mark",
    max_slippage: "0.03",
    type: "take_profit",
    client_order_id: tpCid,
  });
  const api2 = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(position({ leverage: "1" })) },
    { method: "GET", path: "/v1/tickers/BTC-PERP", reply: ok(ticker) },
  ]);
  const e2 = await run(tpslMain, ["--market", "BTC", "--tp", "50000", "--idempotency-key", KEY], setup({ api: api2 }).deps);
  assert.equal(e2.error.code, "BAD_ARGS");
  assert.equal(api2.posts().length + api2.deletes().length, 0);
});

test("17. key revoked mid-trade: KEY_EXPIRED", async () => {
  const api = openApi({ post: errors.keyRevoked });
  const env = await run(openMain, OPEN, setup({ api }).deps);
  assert.equal(env.error.code, "KEY_EXPIRED");
  assert.equal(env.status, "needs_key");
  assert.equal(api.posts().length, 1);
});

const KC = ["--idempotency-key", KEY];
const acctApi = () => fakeApi([{ method: "GET", path: "/v1/account", reply: ok(account) }]);

function keySetup({ doc, walletScope = "main", byKey = {}, api, clock, run: wrap, pending = false, approval, env } = {}) {
  const signer = fakeSigner({ raw: doc === undefined ? undefined : JSON.stringify(doc), walletScope, pending, approval });
  const site = fakeSite({ byKey });
  const a = api ?? acctApi();
  const c = clock ?? fakeClock();
  const deps = depsFor({ signer, api: a, site, clock: c, randomBytes: newSeedBytes, env });
  if (wrap) deps.runCommand = wrap(site.run, signer);
  const stored = () => {
    const v = signer.store.get(signer.name);
    return v === undefined ? undefined : JSON.parse(v);
  };
  return { signer, site, api: a, clock: c, deps, stored };
}

const fullPath = (over = {}) => ({
  [`${KEY}:key`]: { views: [approvalView()] },
  [`${KEY}:finish`]: { views: [finishView("done")] },
  ...over,
});

const verifies = (pubHex, digest, sig) =>
  crypto.verify(
    null,
    Buffer.from(digest.slice(2), "hex"),
    crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pubHex.slice(2), "hex")]), format: "der", type: "spki" }),
    Buffer.from(sig.slice(2), "hex"),
  );

const acpOf = (site, action) => site.acpCalls().filter((c) => c.argv[3] === action);

test("key 1. the pending key is in the vault before the card is filed", async () => {
  let atFiling;
  const t = keySetup({
    byKey: { [`${KEY}:key`]: { views: [siteViews.pending] } },
    run: (inner, signer) => async (argv, opts) => {
      if (argv[0] === "acp") atFiling = JSON.parse(signer.store.get(signer.name));
      return inner(argv, opts);
    },
  });
  await run(keyCreateMain, KC, t.deps);
  assert.equal(atFiling.pending_key.public, NEW_PUBLIC);
  assert.equal(atFiling.pending_key.stage, "filed");
  assert.equal(atFiling.pending_key.siteKey, `${KEY}:key`);
  assert.equal(atFiling.pending_key.finishKey, `${KEY}:finish`);
  assert.equal(atFiling.pending_key.env, "testnet");
  assert.equal(atFiling.pending_key.days, 180);
  assert.deepEqual(t.signer.saves[0].opts, { kind: "venue_credentials", label: "Variational · 0x0000…00a1" });
});

test("key 1b. a vault never restored (pending) still takes the pending key and files the card", async () => {
  const t = keySetup({ pending: true, byKey: { [`${KEY}:key`]: { views: [siteViews.pending] } } });
  const env = await run(keyCreateMain, KC, t.deps);
  assert.equal(env.ok, true);
  assert.equal(env.status, "pending_owner_approval");
  assert.equal(t.stored().pending_key.public, NEW_PUBLIC);
  assert.equal(acpOf(t.site, "apikey").length, 1);
  const status = await run(statusMain, [], setup({ signer: fakeSigner({ pending: true }) }).deps);
  assert.equal(status.data.vaultState, "pending");
  assert.equal(status.data.keyAction, "create");
});

test("key 2. card still waiting at budget end: pending_owner_approval, pending kept, no finish", async () => {
  const t = keySetup({ byKey: { [`${KEY}:key`]: { views: [siteViews.pending] } } });
  const env = await run(keyCreateMain, KC, t.deps);
  assert.equal(env.ok, true);
  assert.equal(env.status, "pending_owner_approval");
  assert.equal(env.data.step, "key");
  assert.equal(env.data.siteKey, `${KEY}:key`);
  assert.equal(t.stored().pending_key.public, NEW_PUBLIC);
  assert.equal(acpOf(t.site, "apikey-finish").length, 0);
  assert.ok(t.clock.now() - t.clock.startedAt <= 110_000 - 8_000 - 35_000);
  const r = keySetup({ byKey: { [`${KEY}:key`]: { views: [{ status: "running" }] } } });
  assert.equal((await run(keyCreateMain, KC, r.deps)).status, "key_running");
});

test("key 3. full path: approve, sign the digest, finish, probe with the new key, adopt", async () => {
  const t = keySetup({ doc: { agent_key: { address: "x" } }, byKey: fullPath() });
  const env = await run(keyCreateMain, KC, t.deps);
  assert.equal(env.status, "saved");
  const [card] = acpOf(t.site, "apikey");
  assert.deepEqual(card.argv, ["acp", "site", "variational", "apikey", "--public", NEW_PUBLIC, "--days", "180", "--network", "testnet", "--idempotency-key", `${KEY}:key`, "--json"]);
  assert.equal(card.opts.env.BUTLER_SITE_WAIT_MS, "3000");
  const [finish] = acpOf(t.site, "apikey-finish");
  const sig = finish.argv[finish.argv.indexOf("--key-signature") + 1];
  assert.deepEqual(finish.argv, ["acp", "site", "variational", "apikey-finish", "--approval", `${KEY}:key`, "--key-signature", sig, "--network", "testnet", "--idempotency-key", `${KEY}:finish`, "--json"]);
  assert.match(sig, /^0x[0-9a-f]{128}$/);
  assert.equal(verifies(NEW_PUBLIC, DIGEST, sig), true);
  assert.equal(t.api.calls.length, 1);
  assert.equal(t.api.calls[0].path, "/v1/account");
  assert.equal(t.api.calls[0].headers["x-variational-key"], NEW_PUBLIC);
  const doc = t.stored();
  assert.equal(doc.pending_key, undefined);
  assert.deepEqual(doc.agent_key, { address: "x" });
  assert.equal(doc.api_key.public, NEW_PUBLIC);
  assert.equal(doc.api_key.scope, "trade");
  assert.equal(doc.api_key.name, `butler-${NEW_PUBLIC.slice(2, 10)}`);
  assert.equal(doc.api_key.validUntil, new Date(EXPIRES_MS).toISOString());
  assert.equal(env.data.validUntil, new Date(EXPIRES_MS).toISOString());
  assert.equal(env.data.public, NEW_PUBLIC);
  assert.equal(env.data.retiredKey, undefined);
  assert.equal(env.idempotencyKey, KEY);
});

test("key 4. approval for another wallet, network, digest, key or expiry: no finish, pending dropped", async () => {
  for (const [over, code] of [
    [{ wallet: OTHER_WALLET }, "WALLET_MISMATCH"],
    [{ env: "prod" }, "ENV_MISMATCH"],
    [{ digest: "0x12" }, "KEY_CREATE_NOT_DONE"],
    [{ public: PUBLIC }, "KEY_CREATE_NOT_DONE"],
    [{ op: "leverage" }, "KEY_CREATE_NOT_DONE"],
    [{ expiresAtMs: Date.parse("2026-12-02T00:00:00.000Z") + 200 * 86_400_000 }, "KEY_CREATE_NOT_DONE"],
    [{ expiresAtMs: Date.parse("2026-12-01T00:00:00.000Z") }, "KEY_CREATE_NOT_DONE"],
  ]) {
    const t = keySetup({ byKey: fullPath({ [`${KEY}:key`]: { views: [approvalView(over)] } }) });
    const env = await run(keyCreateMain, KC, t.deps);
    assert.equal(env.error?.code, code, JSON.stringify(over));
    assert.equal(acpOf(t.site, "apikey-finish").length, 0);
    assert.equal(t.api.calls.length, 0);
    assert.equal(t.stored(), undefined);
  }
});

test("key 5. resume: a signed pending key that Variational knows is adopted with no acp", async () => {
  for (const acct of [ok(account), accountPending, accountNotFound]) {
    const t = keySetup({ doc: { api_key: keyItem(), pending_key: pendingItem({ stage: "signed" }) }, api: fakeApi([{ method: "GET", path: "/v1/account", reply: acct }]) });
    const env = await run(keyCreateMain, ["--idempotency-key", "another-errand"], t.deps);
    assert.equal(env.status, "saved");
    assert.equal(t.site.calls.length, 0);
    assert.equal(t.api.calls[0].headers["x-variational-key"], NEW_PUBLIC);
    const doc = t.stored();
    assert.equal(doc.api_key.public, NEW_PUBLIC);
    assert.equal(doc.retired_key.public, PUBLIC);
    assert.equal(doc.pending_key, undefined);
    assert.equal(env.data.retiredKey, PUBLIC);
    assert.equal(env.data.revoke, undefined);
  }
  const gone = keySetup({ doc: { pending_key: pendingItem({ stage: "signed" }) }, api: fakeApi([{ method: "GET", path: "/v1/account", reply: errors.keyRevoked }]) });
  assert.equal((await run(keyCreateMain, KC, gone.deps)).error.code, "KEY_CREATE_NOT_DONE");
  assert.equal(gone.stored(), undefined);
  assert.equal(gone.site.calls.length, 0);
});

test("key 6. resume follows the stored card keys, not the new errand key", async () => {
  const old = "old-errand";
  const t = keySetup({
    doc: { pending_key: pendingItem({ key: old }) },
    byKey: { [`${old}:key`]: { filed: true, views: [approvalView()] }, [`${old}:finish`]: { views: [finishView("done")] } },
  });
  const env = await run(keyCreateMain, KC, t.deps);
  assert.equal(env.status, "saved");
  assert.equal(acpOf(t.site, "apikey").length, 0);
  const [finish] = acpOf(t.site, "apikey-finish");
  assert.equal(finish.argv[finish.argv.indexOf("--idempotency-key") + 1], `${old}:finish`);
  assert.equal(finish.argv[finish.argv.indexOf("--approval") + 1], `${old}:key`);
  for (const c of t.site.calls) assert.equal(JSON.stringify(c.argv).includes(`${KEY}:`), false);
});

test("key 7. card rejected or not done: pending dropped", async () => {
  for (const [view, code] of [
    [{ status: "rejected", summary: "declined" }, "OWNER_DECLINED"],
    [{ status: "not_done", summary: "Variational is not letting this account create keys now" }, "KEY_CREATE_NOT_DONE"],
    [{ status: "failed", summary: "expired", code: "SITE_CARD_EXPIRED" }, "KEY_CREATE_NOT_DONE"],
  ]) {
    const t = keySetup({ byKey: { [`${KEY}:key`]: { views: [view] } } });
    const env = await run(keyCreateMain, KC, t.deps);
    assert.equal(env.error.code, code);
    assert.equal(t.stored(), undefined);
    assert.equal(acpOf(t.site, "apikey-finish").length, 0);
  }
});

test("key 8. finish unknown and the probe finds nothing: KEY_CREATE_UNKNOWN, pending kept", async () => {
  const unknown = keySetup({ byKey: fullPath({ [`${KEY}:finish`]: { views: [finishView("unknown")] } }), api: fakeApi([{ method: "GET", path: "/v1/account", reply: errors.unknownKey }]) });
  const e1 = await run(keyCreateMain, KC, unknown.deps);
  assert.equal(e1.error.code, "KEY_CREATE_UNKNOWN");
  const kept = unknown.stored().pending_key;
  assert.equal(kept.public, NEW_PUBLIC);
  assert.equal(kept.stage, "signed");
  assert.equal(kept.digest, DIGEST);
  assert.equal(kept.expiresAtMs, EXPIRES_MS);
  const notDone = keySetup({ byKey: fullPath({ [`${KEY}:finish`]: { views: [finishView("not_done")] } }), api: fakeApi([{ method: "GET", path: "/v1/account", reply: errors.unknownKey }]) });
  assert.equal((await run(keyCreateMain, KC, notDone.deps)).error.code, "KEY_CREATE_NOT_DONE");
  assert.equal(notDone.stored(), undefined);
  const lateOk = keySetup({ byKey: fullPath({ [`${KEY}:finish`]: { views: [finishView("not_done")] } }) });
  assert.equal((await run(keyCreateMain, KC, lateOk.deps)).status, "saved");
});

test("key 9. --rotate: a duty files the old key's removal, the main wallet does not", async () => {
  const duty = keySetup({ doc: { api_key: keyItem() }, walletScope: "duty", byKey: fullPath() });
  const e1 = await run(keyCreateMain, [...KC, "--rotate"], duty.deps);
  assert.equal(e1.status, "saved");
  assert.equal(e1.data.retiredKey, PUBLIC);
  const [rev] = acpOf(duty.site, "apikey-revoke");
  assert.deepEqual(rev.argv, ["acp", "site", "variational", "apikey-revoke", "--public", PUBLIC, "--network", "testnet", "--idempotency-key", `${KEY}:revoke`, "--json"]);
  assert.deepEqual(e1.data.revoke, { siteKey: `${KEY}:revoke`, filed: true });
  assert.deepEqual(duty.stored().retired_key, { public: PUBLIC, env: "testnet", validUntil: keyItem().validUntil });
  const main = keySetup({ doc: { api_key: keyItem() }, byKey: fullPath() });
  const e2 = await run(keyCreateMain, [...KC, "--rotate"], main.deps);
  assert.equal(e2.status, "saved");
  assert.equal(e2.data.retiredKey, PUBLIC);
  assert.equal(acpOf(main.site, "apikey-revoke").length, 0);
  assert.equal(e2.data.revoke, undefined);
});

test("key 8b. finish unknown, key absent: dropped only when the approval is older than 24 h", async () => {
  const gone = () => fakeApi([{ method: "GET", path: "/v1/account", reply: errors.unknownKey }]);
  const old = keySetup({ byKey: fullPath({ [`${KEY}:finish`]: { views: [finishView("unknown")] } }), api: gone(), clock: fakeClock(T0 + 86_400_000 + 1) });
  const e1 = await run(keyCreateMain, KC, old.deps);
  assert.equal(e1.error.code, "KEY_CREATE_NOT_DONE");
  assert.equal(old.stored(), undefined);
  const fresh = keySetup({ byKey: fullPath({ [`${KEY}:finish`]: { views: [finishView("unknown")] } }), api: gone(), clock: fakeClock(T0 + 86_400_000 - 60_000) });
  const e2 = await run(keyCreateMain, KC, fresh.deps);
  assert.equal(e2.error.code, "KEY_CREATE_UNKNOWN");
  assert.equal(fresh.stored().pending_key.public, NEW_PUBLIC);
});

test("key 10. in a duty, key scripts run only from its own wallet and only hands-free; nothing written or filed", async () => {
  const env = { BEVO_SESSION_ID: "agent:main:bevo:duty:11111111-2222-3333-4444-555555555555" };
  const retired = { api_key: { ...keyItem(), public: NEW_PUBLIC }, retired_key: { public: PUBLIC, env: "testnet", validUntil: keyItem().validUntil } };
  for (const [walletScope, approval, code] of [["main", "auto", "DUTY_WALLET_REQUIRED"], ["duty", "card", "DUTY_NOT_HANDS_FREE"]]) {
    const create = keySetup({ walletScope, approval, env, byKey: fullPath() });
    assert.equal((await run(keyCreateMain, KC, create.deps)).error.code, code);
    assert.equal(create.stored(), undefined);
    assert.equal(create.site.calls.length, 0);
    const revoke = keySetup({ doc: retired, walletScope, approval, env, byKey: fullPath() });
    assert.equal((await run(keyRevokeMain, ["--public", PUBLIC, ...KC], revoke.deps)).error.code, code);
    assert.deepEqual(revoke.stored(), retired);
    assert.equal(revoke.site.calls.length, 0);
  }
});

test("key 10b. a live hands-free duty on its own wallet makes its key", async () => {
  const env = { BEVO_SESSION_ID: "agent:main:bevo:duty:11111111-2222-3333-4444-555555555555" };
  const t = keySetup({ walletScope: "duty", approval: "auto", env, byKey: fullPath() });
  const e = await run(keyCreateMain, KC, t.deps);
  assert.equal(e.status, "saved");
  assert.equal(t.stored().api_key.public, NEW_PUBLIC);
});

test("key 9b. the duty revoke uses the retired key's own network", async () => {
  const doc = { api_key: { ...keyItem(), env: "prod" } };
  const t = keySetup({ doc, walletScope: "duty", byKey: fullPath() });
  const env = await run(keyCreateMain, [...KC, "--rotate", "--network", "testnet"], t.deps);
  assert.equal(env.status, "saved");
  assert.equal(t.stored().api_key.env, "testnet");
  const [rev] = acpOf(t.site, "apikey-revoke");
  assert.equal(rev.argv[rev.argv.indexOf("--network") + 1], "prod");
});

test("key 9c. --rotate with a retired key still in the vault: KEY_RETIRED_PENDING, nothing filed or written", async () => {
  const doc = { api_key: keyItem({ seed: NEW_SEED }), retired_key: { public: PUBLIC, env: "testnet", validUntil: keyItem().validUntil } };
  const t = keySetup({ doc });
  const env = await run(keyCreateMain, [...KC, "--rotate"], t.deps);
  assert.equal(env.error.code, "KEY_RETIRED_PENDING");
  assert.equal(t.site.calls.length, 0);
  assert.equal(t.signer.saves.length, 0);
  assert.equal(t.stored().pending_key, undefined);
});

test("key 10. a usable key and no --rotate: nothing filed, nothing written", async () => {
  const t = keySetup({ doc: { api_key: keyItem() } });
  const env = await run(keyCreateMain, KC, t.deps);
  assert.equal(env.status, "done");
  assert.equal(env.data.state, "exists");
  assert.equal(env.data.public, PUBLIC);
  assert.equal(t.site.calls.length, 0);
  assert.equal(t.api.calls.length, 0);
  assert.equal(t.signer.saves.length, 0);
  const expired = keySetup({ doc: { api_key: keyItem({ days: -1 }) }, byKey: fullPath() });
  assert.equal((await run(keyCreateMain, KC, expired.deps)).status, "saved");
  assert.equal(expired.stored().retired_key.public, PUBLIC);
  assert.equal((await run(keyCreateMain, [...KC, "--days", "181"], t.deps)).error.code, "BAD_ARGS");
  assert.equal((await run(keyCreateMain, [...KC, "--network", "mainnet"], t.deps)).error.code, "BAD_ARGS");
});

test("key 11. key_revoke refuses the active key; alreadyGone clears the retired one", async () => {
  const active = keySetup({ doc: { api_key: keyItem() } });
  assert.equal((await run(keyRevokeMain, ["--public", PUBLIC, ...KC], active.deps)).error.code, "KEY_IS_ACTIVE");
  assert.equal(active.site.calls.length, 0);
  const none = keySetup({ doc: { api_key: keyItem() } });
  assert.equal((await run(keyRevokeMain, KC, none.deps)).data.state, "none");
  assert.equal(none.site.calls.length, 0);
  const stranger = keySetup({ doc: { api_key: keyItem() } });
  assert.equal((await run(keyRevokeMain, ["--public", NEW_PUBLIC, ...KC], stranger.deps)).error.code, "KEY_NOT_RETIRED");
  assert.equal((await run(keyRevokeMain, ["--public", "0x12", ...KC], stranger.deps)).error.code, "BAD_ARGS");
  const doc = { api_key: keyItem({ seed: NEW_SEED }), retired_key: { public: PUBLIC, env: "testnet", validUntil: keyItem().validUntil } };
  const t = keySetup({ doc, byKey: { [`${KEY}:revoke`]: { views: [revokeView()] } } });
  const env = await run(keyRevokeMain, KC, t.deps);
  assert.equal(env.status, "done");
  assert.equal(env.data.alreadyGone, true);
  const [rev] = acpOf(t.site, "apikey-revoke");
  assert.deepEqual(rev.argv, ["acp", "site", "variational", "apikey-revoke", "--public", PUBLIC, "--network", "testnet", "--idempotency-key", `${KEY}:revoke`, "--json"]);
  assert.equal(t.stored().retired_key, undefined);
  assert.equal(t.stored().api_key.public, NEW_PUBLIC);
  const wrong = keySetup({ doc, byKey: { [`${KEY}:revoke`]: { views: [revokeView({ wallet: OTHER_WALLET })] } } });
  assert.equal((await run(keyRevokeMain, KC, wrong.deps)).error.code, "KEY_REVOKE_NOT_DONE");
  assert.equal(wrong.stored().retired_key.public, PUBLIC);
});

test("key 12. no key action on the server, no acp, or no vault write: KEY_CREATE_UNAVAILABLE / VAULT_UNAVAILABLE", async () => {
  const off = keySetup({ byKey: { [`${KEY}:key`]: { acp: { status: "refused", code: "SITE_ACTION_NOT_ENABLED", error: "Variational apikey is switched off" } } } });
  const e1 = await run(keyCreateMain, KC, off.deps);
  assert.equal(e1.error.code, "KEY_CREATE_UNAVAILABLE");
  assert.equal(off.stored(), undefined);
  const noAcp = keySetup({
    run: () => async (argv) =>
      argv[0] === "bevo-read" ? { code: 1, stdout: JSON.stringify({ error: "Not found", code: "not_found" }), stderr: "" } : { code: "ENOENT", stdout: "", stderr: "" },
  });
  assert.equal((await run(keyCreateMain, KC, noAcp.deps)).error.code, "KEY_CREATE_UNAVAILABLE");
  assert.equal(noAcp.stored(), undefined);
  const net = keySetup({ byKey: { [`${KEY}:key`]: { acp: { status: "refused", code: "SITE_BAD_ARGS", error: "network must match the server's Variational network" } } } });
  assert.equal((await run(keyCreateMain, KC, net.deps)).error.code, "ENV_MISMATCH");
  const vault = keySetup();
  vault.signer.updateSecret = async () => {
    throw Object.assign(new Error("full"), { name: "VaultError", code: "full" });
  };
  const e4 = await run(keyCreateMain, KC, vault.deps);
  assert.equal(e4.error.code, "VAULT_UNAVAILABLE");
  assert.equal(vault.site.calls.length, 0);
  const bad = keySetup({ doc: { pending_key: { ...pendingItem(), stage: "x" } } });
  assert.equal((await run(keyCreateMain, KC, bad.deps)).error.code, "VAULT_ITEM_UNREADABLE");
  assert.equal(bad.site.calls.length, 0);
});

test("key 14. status names the key action", async () => {
  const statusApi = () =>
    fakeApi([
      { method: "GET", path: "/v1/account", reply: ok(account) },
      { method: "GET", path: "/v1/status", reply: ok({ status: "ok" }) },
    ]);
  const pend = await run(statusMain, [], keySetup({ doc: { pending_key: pendingItem() } }).deps);
  assert.equal(pend.data.keyAction, "resume");
  assert.deepEqual(pend.data.pending, { public: NEW_PUBLIC, stage: "filed" });
  assert.equal(JSON.stringify(pend).includes(NEW_SEED.slice(2)), false);
  assert.equal((await run(statusMain, [], keySetup().deps)).data.keyAction, "create");
  assert.equal((await run(statusMain, [], keySetup({ doc: { api_key: keyItem({ days: -1 }) } }).deps)).data.keyAction, "rotate");
  assert.equal((await run(statusMain, [], keySetup({ doc: { api_key: keyItem({ days: 5 }) }, api: statusApi() }).deps)).data.keyAction, "rotate");
  const retired = await run(statusMain, [], keySetup({ doc: { api_key: keyItem({ seed: NEW_SEED }), retired_key: { public: PUBLIC, env: "testnet", validUntil: keyItem().validUntil } }, api: statusApi() }).deps);
  assert.equal(retired.data.keyAction, "revoke_retired");
  assert.deepEqual(retired.data.retired, { public: PUBLIC, validUntil: keyItem().validUntil });
  const fine = await run(statusMain, [], keySetup({ doc: { api_key: keyItem() }, api: statusApi() }).deps);
  assert.equal(fine.data.keyAction, null);
  assert.equal(fine.data.pending, null);
});

const stdinOf = (obj) => Readable.from([Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj))]);
const saveInput = (over = {}) => {
  const item = keyItem();
  return { wallet: WALLET, public: item.public, secret: item.secret, env: "testnet", validUntil: item.validUntil, name: "Butler", scope: "trade", ...over };
};
const accountApi = () => fakeApi([{ method: "GET", path: "/v1/account", reply: ok(account) }]);

test("18. save_key: refusals, and a good item keeps the other keys", async () => {
  const sd = (input, signer = fakeSigner(), api = accountApi()) => ({ ...depsFor({ signer, api, clock: fakeClock() }), stdin: stdinOf(input) });
  assert.equal((await run(saveKeyMain, ["--secret", SEED], sd(saveInput()))).error.code, "BAD_ARGS");
  assert.equal((await run(saveKeyMain, [], sd(saveInput({ env: "prod" })))).error.code, "TESTNET_ONLY");
  assert.equal((await run(saveKeyMain, [], sd(saveInput({ wallet: OTHER_WALLET })))).error.code, "WALLET_MISMATCH");
  assert.equal((await run(saveKeyMain, [], sd(saveInput({ secret: OTHER_SEED })))).error.code, "KEY_INVALID");
  assert.equal((await run(saveKeyMain, [], sd(saveInput({ validUntil: new Date(Date.parse(saveInput().validUntil) + 200 * 86_400_000).toISOString() })))).error.code, "KEY_INVALID");
  const signer = fakeSigner({ raw: JSON.stringify({ agent_key: { address: "x" }, api_key: { old: true } }) });
  const api = accountApi();
  const env = await run(saveKeyMain, [], sd(saveInput(), signer, api));
  assert.equal(env.status, "saved");
  assert.equal(env.data.public, PUBLIC);
  assert.equal(env.data.account, "ok");
  const stored = JSON.parse(signer.store.get(signer.name));
  assert.deepEqual(stored.agent_key, { address: "x" });
  assert.equal(stored.api_key.public, PUBLIC);
  assert.equal(stored.api_key.env, "testnet");
  assert.deepEqual(signer.saves[0].opts, { kind: "venue_credentials", label: "Variational · 0x0000…00a1" });
  assert.equal(api.calls.length, 1);
  const bad = fakeSigner({ raw: "not json" });
  const e2 = await run(saveKeyMain, [], sd(saveInput(), bad));
  assert.equal(e2.error.code, "VAULT_ITEM_UNREADABLE");
  assert.equal(bad.store.get(bad.name), "not json");
});

test("19. the secret never reaches an envelope or stdout", async () => {
  const secretHex = SEED.slice(2);
  const newHex = NEW_SEED.slice(2);
  const outs = [];
  const check = (env) => {
    const text = JSON.stringify(env);
    outs.push(text);
    assert.equal(text.toLowerCase().includes(secretHex), false, text.slice(0, 200));
    assert.equal(text.toLowerCase().includes(newHex), false, text.slice(0, 200));
  };
  const planted = { api_key: keyItem(), pending_key: pendingItem() };
  const signedPlant = { api_key: keyItem(), pending_key: pendingItem({ stage: "signed" }) };
  const kc = (doc, byKey, api) => keySetup({ doc, byKey, api }).deps;
  check(await run(statusMain, [], keySetup({ doc: planted, api: fakeApi([{ method: "GET", path: "/v1/account", reply: ok(account) }, { method: "GET", path: "/v1/status", reply: ok({ status: "ok" }) }]) }).deps));
  check(await run(keyCreateMain, KC, kc(planted, { [`${KEY}:key`]: { filed: true, views: [siteViews.pending] } })));
  check(await run(keyCreateMain, KC, kc(planted, { [`${KEY}:key`]: { filed: true, views: [approvalView({ wallet: OTHER_WALLET })] } })));
  check(await run(keyCreateMain, KC, kc(planted, { [`${KEY}:key`]: { filed: true, views: [{ status: "rejected", summary: "no" }] } })));
  check(await run(keyCreateMain, KC, kc(signedPlant, { [`${KEY}:key`]: { filed: true, views: [approvalView()] }, [`${KEY}:finish`]: { filed: true, views: [finishView("unknown")] } }, fakeApi([{ method: "GET", path: "/v1/account", reply: errors.unknownKey }]))));
  check(await run(keyCreateMain, KC, kc(signedPlant, {}, fakeApi([{ method: "GET", path: "/v1/account", reply: ok(account) }]))));
  check(await run(keyCreateMain, KC, kc({ pending_key: { ...pendingItem(), days: "x" } })));
  check(await run(keyCreateMain, KC, kc(undefined, { [`${KEY}:key`]: { acp: { status: "refused", code: "SITE_ACTION_NOT_ENABLED", error: "off" } } })));
  check(await run(keyCreateMain, [NEW_SEED], kc(planted)));
  check(await run(keyCreateMain, ["--secret", NEW_SEED, ...KC], kc(planted)));
  check(await run(keyRevokeMain, ["--public", NEW_SEED.slice(0, 40), ...KC], kc(planted)));
  check(await run(openMain, OPEN, setup({ item: keyItem({ days: -1 }) }).deps));
  check(await run(openMain, OPEN, setup({ item: { ...keyItem(), public: keyItem({ seed: OTHER_SEED }).public } }).deps));
  check(await run(openMain, OPEN, setup({ item: { ...keyItem(), env: "x" } }).deps));
  check(await run(openMain, OPEN, setup({ signer: fakeSigner({ raw: `{"api_key":{"secret":"${SEED}"` }) }).deps));
  check(await run(openMain, OPEN, setup({ api: openApi({ post: errors.keyRevoked }) }).deps));
  check(await run(openMain, OPEN, setup({ api: openApi({ post: errors.outcomeUnknown }) }).deps));
  check(await run(openMain, OPEN, setup({ api: openApi({ post: errors.invalidBody }) }).deps));
  check(await run(statusMain, [], setup({ item: { ...keyItem(), scope: "nope" } }).deps));
  check(await run(statusMain, [], setup({ api: fakeApi([{ method: "GET", path: "/v1/account", reply: errors.keyExpired }, { method: "GET", path: "/v1/status", reply: ok({ status: "ok" }) }]) }).deps));
  const sd = (input) => ({ ...depsFor({ signer: fakeSigner(), api: accountApi(), clock: fakeClock() }), stdin: stdinOf(input) });
  check(await run(saveKeyMain, [SEED], sd(saveInput())));
  check(await run(saveKeyMain, [], sd(`{"secret":"${SEED}",`)));
  check(await run(saveKeyMain, [], sd(saveInput({ env: "prod" }))));
  check(await run(saveKeyMain, [], sd(saveInput({ wallet: OTHER_WALLET }))));
  check(await run(saveKeyMain, [], sd(saveInput({ public: keyItem({ seed: OTHER_SEED }).public }))));
  check(await run(saveKeyMain, [], sd({ ...saveInput(), [SEED]: 1 })));
  check(await run(saveKeyMain, [], sd(saveInput())));
  const script = fileURLToPath(new URL("../scripts/save_key.mjs", import.meta.url));
  const child = spawnSync(process.execPath, [script, "--secret", SEED], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(child.status, 2);
  assert.equal(child.stdout.includes(secretHex), false);
  assert.equal(child.stderr.includes(secretHex), false);
  assert.equal(JSON.parse(child.stdout).error.code, "BAD_ARGS");
  const kscript = fileURLToPath(new URL("../scripts/key_create.mjs", import.meta.url));
  const kchild = spawnSync(process.execPath, [kscript, "--secret", NEW_SEED], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(kchild.status, 2);
  assert.equal(kchild.stdout.includes(newHex), false);
  assert.equal(kchild.stderr.includes(newHex), false);
  assert.ok(outs.length >= 27);
});

test("20. status picks the path", async () => {
  const none = await run(statusMain, [], setup({ signer: fakeSigner() }).deps);
  assert.equal(none.data.path, "site");
  assert.equal(none.data.key, null);
  assert.equal(none.data.vaultState, "not_found");
  const pending = await run(statusMain, [], setup({ signer: fakeSigner({ pending: true }) }).deps);
  assert.equal(pending.data.vaultState, "pending");
  const statusApi = (acct) =>
    fakeApi([
      { method: "GET", path: "/v1/account", reply: acct },
      { method: "GET", path: "/v1/status", reply: ok({ status: "ok" }) },
    ]);
  const good = await run(statusMain, [], setup({ item: keyItem({ days: 20 }), api: statusApi(ok(account)) }).deps);
  assert.equal(good.data.path, "api");
  assert.equal(good.data.key.public, PUBLIC);
  assert.equal(good.data.api.account, "ok");
  assert.deepEqual(good.data.warnings, [{ code: "KEY_EXPIRING", daysLeft: 20 }]);
  assert.equal(JSON.stringify(good).includes(SEED.slice(2)), false);
  const expired = await run(statusMain, [], setup({ item: keyItem({ days: -1 }), api: statusApi(ok(account)) }).deps);
  assert.equal(expired.data.path, "stop");
  assert.equal(expired.data.api, null);
  const noAcct = await run(statusMain, [], setup({ api: statusApi(accountNotFound) }).deps);
  assert.equal(noAcct.data.path, "stop");
  const pend = await run(statusMain, [], setup({ api: statusApi(accountPending) }).deps);
  assert.equal(pend.data.path, "api");
  assert.deepEqual(pend.data.warnings, [{ code: "ACCOUNT_PENDING" }]);
  const rejectedKey = await run(statusMain, [], setup({ api: statusApi(errors.keyRevoked) }).deps);
  assert.equal(rejectedKey.data.path, "stop");
  assert.equal(rejectedKey.data.api.account, "key_rejected");
});

test("limit: would-fill refused; resting order placed with the documented body", async () => {
  const cid = clientOrderId(KEY, "limit");
  const api = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: cid }, reply: ok({ results: [] }) },
    { method: "GET", path: "/v1/tickers/BTC-PERP", reply: ok(ticker) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(zeroPosition("1")) },
    { method: "POST", path: "/v1/orders", reply: (call) => ({ status: 202, body: { placed: [limitOrder({ client_order_id: call.body.client_order_id })] } }) },
  ]);
  const t = setup({ api });
  const wf = await run(limitMain, ["--market", "BTC", "--side", "long", "--price", "61000", "--usd", "20", "--idempotency-key", KEY], t.deps);
  assert.equal(wf.error.code, "LIMIT_WOULD_FILL");
  assert.equal(api.posts().length, 0);
  const env = await run(limitMain, ["--market", "BTC", "--side", "long", "--price", "50000", "--usd", "20", "--idempotency-key", KEY], t.deps);
  assert.equal(env.status, "placed");
  assert.deepEqual(api.posts()[0].body, {
    symbol: "BTC-PERP",
    side: "buy",
    size: "0.0004",
    price: "50000",
    type: "limit",
    trigger_by: "mark",
    max_slippage: null,
    client_order_id: cid,
    reduce_only: false,
  });
});

test("limit: a market left isolated refuses a plain limit; --margin with --reduce-only is bad args", async () => {
  const cid = clientOrderId(KEY, "limit");
  const api = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: cid }, reply: ok({ results: [] }) },
    { method: "GET", path: "/v1/tickers/BTC-PERP", reply: ok(ticker) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(position({ size: "0", leverage: "1", margin: "isolated" })) },
  ]);
  const t = setup({ api });
  const env = await run(limitMain, ["--market", "BTC", "--side", "long", "--price", "50000", "--usd", "20", "--idempotency-key", KEY], t.deps);
  assert.equal(env.error.code, "MARGIN_MODE_SITE");
  assert.match(env.error.hint, /acp site variational limit … --margin cross/);
  assert.equal(api.posts().length, 0);
  assert.equal(t.site.calls.length, 0);
  const bad = await run(limitMain, ["--market", "BTC", "--side", "short", "--price", "70000", "--size", "0.001", "--reduce-only", "--margin", "cross", "--idempotency-key", KEY], setup().deps);
  assert.equal(bad.error.code, "BAD_ARGS");
});

test("reverse: twice the size, the other way; lists TP/SL left", async () => {
  const cid = clientOrderId(KEY, "reverse");
  const api = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/orders", query: { client_order_id: cid }, reply: ok({ results: [] }) },
    { method: "GET", path: "/v1/orders", query: { symbol: "BTC-PERP" }, reply: ok({ results: [tpOrder()] }) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: [ok(position()), ok(position({ size: "-0.000167" }))] },
    { method: "POST", path: "/v1/orders", reply: (call) => ({ status: 202, body: { placed: [order({ ...call.body, status: "filled", fill_price: "60000" })] } }) },
  ]);
  const env = await run(reverseMain, ["--market", "BTC", "--idempotency-key", KEY], setup({ api }).deps);
  assert.equal(env.status, "done");
  assert.equal(api.posts()[0].body.size, "0.000334");
  assert.equal(api.posts()[0].body.side, "sell");
  assert.equal(api.posts()[0].body.reduce_only, false);
  assert.equal(env.data.mirrored, true);
  assert.equal(env.data.tpslLeft.length, 1);
});

test("leverage script reports the ledger data", async () => {
  const api = fakeApi([
    { method: "GET", path: "/v1/instruments/BTC-PERP", reply: ok(instrument) },
    { method: "GET", path: "/v1/positions/BTC-PERP", reply: ok(zeroPosition("1")) },
  ]);
  const site = fakeSite({ views: [siteViews.done] });
  const env = await run(leverageMain, ["--market", "BTC", "--leverage", "1", "--idempotency-key", KEY], setup({ api, site }).deps);
  assert.equal(env.status, "done");
  assert.equal(env.data.leverage, "1");
  assert.equal(env.data.env, "testnet");
  assert.equal(api.posts().length, 0);
  assert.equal((await run(leverageMain, ["--market", "BTC", "--leverage", "6", "--idempotency-key", KEY], setup().deps)).error.code, "BAD_ARGS");
});

const readApi = (over = {}) =>
  fakeApi([
    { method: "GET", path: "/v1/account", reply: over.account ?? ok(account) },
    {
      method: "GET",
      path: "/v1/positions",
      reply: over.positions ?? ok({ results: [position(), zeroPosition("5"), { ...position({ size: "-0.0002", margin: "isolated" }), symbol: "ETH-PERP", isolated_margin: "3", unrealized_pnl: "-0.5" }] }),
    },
    { method: "GET", path: "/v1/orders", reply: over.orders ?? ok({ results: [limitOrder()] }) },
  ]);
const VR = ["--address", WALLET];

test("venue_read: the key read for a teardown; anything short of a whole answer is an error, never no_key", async () => {
  const good = readApi();
  const signer = fakeSigner({ item: keyItem() });
  const done = await run(venueReadMain, VR, depsFor({ signer, api: good }));
  assert.equal(done.ok, true);
  assert.equal(done.status, "done");
  assert.deepEqual(done.data, {
    wallet: WALLET,
    env: "testnet",
    equity: 4999.893466,
    positions: [
      { symbol: "BTC-PERP", market: "BTC", side: "long", size: "0.000167", marginMode: "cross", marginUsd: 2, unrealizedPnl: 0 },
      { symbol: "ETH-PERP", market: "ETH", side: "short", size: "-0.0002", marginMode: "isolated", marginUsd: 3, unrealizedPnl: -0.5 },
    ],
    orders: [{ orderId: limitOrder().order_id, symbol: "BTC-PERP", market: "BTC", type: "limit", side: "buy", reduceOnly: false, status: "open" }],
    complete: true,
  });
  assert.deepEqual(good.calls.map((c) => `${c.method} ${c.pq}`), ["GET /v1/account", "GET /v1/positions", "GET /v1/orders"]);
  assert.equal(JSON.stringify(done).toLowerCase().includes(SEED.slice(2)), false);
  assert.equal(JSON.stringify(done).includes(PUBLIC), false);

  for (const [label, s] of [
    ["missing item", fakeSigner()],
    ["no api_key", fakeSigner({ raw: JSON.stringify({ agent_key: { address: "x" }, pending_key: pendingItem() }) })],
    ["null api_key", fakeSigner({ raw: JSON.stringify({ api_key: null }) })],
  ]) {
    const api = readApi();
    const env = await run(venueReadMain, VR, depsFor({ signer: s, api }));
    assert.equal(env.status, "no_key", label);
    assert.equal(env.ok, true, label);
    assert.deepEqual(env.data, { wallet: WALLET, vaultState: "not_found" }, label);
    assert.equal(api.calls.length, 0, label);
  }
  const noVault = fakeSigner();
  noVault.getSecret = async () => {
    throw Object.assign(new Error("no vault"), { name: "VaultError", code: "no_vault" });
  };
  const nv = await run(venueReadMain, VR, depsFor({ signer: noVault, api: readApi() }));
  assert.equal(nv.status, "no_key");
  assert.equal(nv.data.vaultState, "no_vault");

  const odd = (getSecret) => Object.assign(fakeSigner(), { getSecret });
  for (const [label, s, code, api = readApi()] of [
    ["vault pending", fakeSigner({ pending: true }), "VAULT_PENDING"],
    ["vault down", odd(async () => { throw Object.assign(new Error("down"), { name: "VaultError", code: "unavailable" }); }), "VAULT_UNAVAILABLE"],
    ["vault odd status", odd(async () => ({ status: "error" })), "VAULT_UNAVAILABLE"],
    ["item not json", fakeSigner({ raw: "not json" }), "KEY_INVALID"],
    ["item not an object", fakeSigner({ raw: "[]" }), "KEY_INVALID"],
    ["expired key", fakeSigner({ item: keyItem({ days: -1 }) }), "KEY_EXPIRED"],
    ["account pending", fakeSigner({ item: keyItem() }), "ACCOUNT_PENDING", readApi({ account: accountPending })],
    ["no account", fakeSigner({ item: keyItem() }), "NO_ACCOUNT", readApi({ account: accountNotFound })],
    ["key revoked", fakeSigner({ item: keyItem() }), "KEY_EXPIRED", readApi({ account: errors.keyRevoked })],
    ["positions cursor", fakeSigner({ item: keyItem() }), "READ_INCOMPLETE", readApi({ positions: ok({ results: [], next_cursor: "abc" }) })],
    ["orders next", fakeSigner({ item: keyItem() }), "READ_INCOMPLETE", readApi({ orders: ok({ results: [], next: "/v1/orders?page=2" }) })],
    ["orders has_more", fakeSigner({ item: keyItem() }), "READ_INCOMPLETE", readApi({ orders: ok({ results: [], has_more: true }) })],
    ["positions without results", fakeSigner({ item: keyItem() }), "READ_INCOMPLETE", readApi({ positions: ok({}) })],
    ["no equity", fakeSigner({ item: keyItem() }), "UNEXPECTED", readApi({ account: ok({ ...account, equity: null }) })],
    ["venue down", fakeSigner({ item: keyItem() }), "VENUE_DOWN", readApi({ orders: { status: 503, body: { error_code: "service_unavailable", error_message: "down" } } })],
  ]) {
    const env = await run(venueReadMain, VR, depsFor({ signer: s, api }));
    assert.equal(env.ok, false, label);
    assert.equal(env.error.code, code, label);
    assert.notEqual(env.status, "no_key", label);
    assert.equal(api.posts().length + api.deletes().length, 0, label);
  }
  assert.equal((await run(venueReadMain, ["--address", "0x12"], depsFor({ signer, api: readApi() }))).error.code, "BAD_ARGS");
  assert.equal((await run(venueReadMain, [], depsFor({ signer, api: readApi() }))).error.code, "BAD_ARGS");
});

test("pinned to a duty wallet: reads, close and cancel run; every other script is refused before any API call", async () => {
  const PIN = "0x" + WALLET.slice(2).toUpperCase();
  const pinned = () => fakeSigner({ item: keyItem(), pinned: PIN });
  const cid = clientOrderId(KEY, "close");
  const closeS = pinned();
  const closeA = closeApi(cid);
  const closed = await run(closeMain, ["--market", "BTC", "--idempotency-key", KEY], depsFor({ signer: closeS, api: closeA }));
  assert.equal(closed.status, "done");
  assert.equal(closeA.posts().length, 1);
  assert.equal(closeA.posts()[0].body.reduce_only, true);
  assert.deepEqual(closeS.reads, [closeS.name]);
  const dutyEnv = { BEVO_SESSION_ID: "agent:main:bevo:duty:11111111-2222-3333-4444-555555555555" };
  assert.equal((await run(closeMain, ["--market", "BTC", "--idempotency-key", KEY], depsFor({ signer: pinned(), api: closeApi(cid), env: dutyEnv }))).status, "done");

  const o = limitOrder();
  const cancelA = fakeApi([{ method: "DELETE", path: "/v1/orders/batch", reply: ok({ canceled: [canceled(o)] }) }]);
  const cancelled = await run(cancelMain, ["--all", "--idempotency-key", KEY], depsFor({ signer: pinned(), api: cancelA }));
  assert.equal(cancelled.status, "done");
  assert.deepEqual(cancelA.deletes().map((d) => d.pq), ["/v1/orders/batch?all=true"]);

  const acct = await run(accountMain, [], depsFor({ signer: pinned(), api: fakeApi([{ method: "GET", path: "/v1/account", reply: ok(account) }, { method: "GET", path: "/v1/positions", reply: ok({ results: [] }) }]) }));
  assert.equal(acct.status, "done");
  assert.equal(acct.data.wallet, WALLET);
  assert.equal(acct.data.walletScope, "duty");

  const read = await run(venueReadMain, VR, depsFor({ signer: pinned(), api: readApi() }));
  assert.equal(read.status, "done");
  assert.equal(read.data.wallet, WALLET);

  for (const [main, argv] of [
    [openMain, OPEN],
    [limitMain, ["--market", "BTC", "--side", "long", "--price", "50000", "--usd", "20", "--idempotency-key", KEY]],
    [reverseMain, ["--market", "BTC", "--idempotency-key", KEY]],
    [tpslMain, ["--market", "BTC", "--tp", "75000", "--idempotency-key", KEY]],
    [leverageMain, ["--market", "BTC", "--leverage", "1", "--idempotency-key", KEY]],
    [keyCreateMain, KC],
    [keyRevokeMain, ["--public", PUBLIC, ...KC]],
    [statusMain, []],
  ]) {
    const s = pinned();
    const api = openApi();
    const site = fakeSite();
    const env = await run(main, argv, depsFor({ signer: s, api, site, randomBytes: newSeedBytes }));
    assert.equal(env.ok, false, main.name);
    assert.equal(env.error.code, "VENUE_WALLET_SIGNATURE_REFUSED", main.name);
    assert.equal(api.calls.length, 0, main.name);
    assert.equal(api.posts().length, 0, main.name);
    assert.equal(site.calls.length, 0, main.name);
    assert.equal(s.reads.length, 0, main.name);
    assert.equal(s.saves.length, 0, main.name);
  }

  const other = pinned();
  const otherApi = readApi();
  const mismatch = await run(venueReadMain, ["--address", OTHER_WALLET], depsFor({ signer: other, api: otherApi }));
  assert.equal(mismatch.error.code, "WALLET_MISMATCH");
  assert.equal(otherApi.calls.length, 0);
  assert.equal(other.reads.length, 0);
});
