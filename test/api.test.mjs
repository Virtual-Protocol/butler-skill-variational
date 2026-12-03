import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { parseApiKeyItem, publicKeyOfSeed } from "../scripts/lib/common.mjs";
import {
  API_URLS,
  bodyText,
  pathWithQuery,
  signedString,
  signRequest,
  createClient,
  apiErrorFrom,
  skillErrorFromApi,
  ApiError,
} from "../scripts/lib/api.mjs";
import { keyItem, fakeApi, ok, errors, T0 } from "./fixtures.mjs";

const VECTOR_SEED = "0x" + "3".repeat(64);
const VECTOR_PUBLIC = "0x17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce";
const VECTOR_SIGNATURE =
  "0x9f0fd3388c95fcd9ee6e581a03a4757fbd4aeec8cb103731b98e9800e5f9e73ae9c35db7ce6d8df1918a6a3257dd308999f3c695af1670b7d21372b7bf3b600b";

test("official signing vector", () => {
  assert.equal(publicKeyOfSeed(VECTOR_SEED).pub, VECTOR_PUBLIC);
  const key = parseApiKeyItem(keyItem({ seed: VECTOR_SEED }));
  assert.equal(key.public, VECTOR_PUBLIC);
  const pq = pathWithQuery("/v1/orders", { limit: 10, symbol: "BTC-PERP" });
  assert.equal(pq, "/v1/orders?limit=10&symbol=BTC-PERP");
  const text = signedString({ env: "test", publicKey: VECTOR_PUBLIC, timestampMs: 1790000000123, method: "GET", pathWithQuery: pq, bodyText: "" });
  assert.equal(
    text,
    [
      "variational-omni-api/v1",
      "test",
      VECTOR_PUBLIC,
      "1790000000123",
      "GET",
      "/v1/orders?limit=10&symbol=BTC-PERP",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ].join("\n"),
  );
  assert.equal(key.sign(text), VECTOR_SIGNATURE);
});

function callMjsReference({ seedHex, pubHex, env, url, method, path, bodyArg, ts }) {
  const pub = pubHex.toLowerCase();
  const seed = Buffer.from(seedHex.replace(/^0x/, ""), "hex");
  const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const body = bodyArg ? JSON.stringify(JSON.parse(bodyArg)) : "";
  const msg = ["variational-omni-api/v1", env, pub, ts, method, path, crypto.createHash("sha256").update(body).digest("hex")].join("\n");
  const sig = "0x" + crypto.sign(null, Buffer.from(msg), key).toString("hex");
  return {
    url: url + path,
    headers: { "x-variational-key": pub, "x-request-timestamp-ms": ts, "x-variational-signature": sig, ...(body ? { "content-type": "application/json" } : {}) },
    body: body || undefined,
  };
}

test("call.mjs parity for a market order POST", () => {
  const item = keyItem();
  const key = parseApiKeyItem(item);
  const body = { symbol: "BTC-PERP", side: "buy", size: "0.00033", max_slippage: "0.01", type: "market", client_order_id: "bv-abc", reduce_only: false };
  const ours = signRequest(key, { method: "POST", path: "/v1/orders", body, timestampMs: 1790000000123 });
  const ref = callMjsReference({
    seedHex: item.secret,
    pubHex: item.public,
    env: "testnet",
    url: API_URLS.testnet,
    method: "POST",
    path: "/v1/orders",
    bodyArg: JSON.stringify(body),
    ts: "1790000000123",
  });
  assert.equal(ours.url, ref.url);
  assert.deepEqual(ours.init.headers, ref.headers);
  assert.equal(ours.init.body, ref.body);
  assert.equal(bodyText(body), ref.body);
});

test("content-type only when there is a body", () => {
  const key = parseApiKeyItem(keyItem());
  const get = signRequest(key, { method: "GET", path: "/v1/account", timestampMs: T0 });
  assert.equal(get.init.headers["content-type"], undefined);
  assert.equal(get.init.body, undefined);
  const del = signRequest(key, { method: "DELETE", path: "/v1/orders", query: { order_id: "x" }, timestampMs: T0 });
  assert.equal(del.init.headers["content-type"], undefined);
  assert.equal(del.init.body, undefined);
  assert.equal(del.url, `${API_URLS.testnet}/v1/orders?order_id=x`);
  const post = signRequest(key, { method: "POST", path: "/v1/orders", body: { a: 1 }, timestampMs: T0 });
  assert.equal(post.init.headers["content-type"], "application/json");
  assert.equal(post.init.body, '{"a":1}');
  assert.match(post.init.headers["x-variational-signature"], /^0x[0-9a-f]{128}$/);
});

test("pathWithQuery keeps order and skips undefined", () => {
  assert.equal(pathWithQuery("/v1/orders/history", { start: 5, limit: 100, symbol: undefined }), "/v1/orders/history?start=5&limit=100");
  assert.equal(pathWithQuery("/v1/orders", {}), "/v1/orders");
});

test("error body parsing", () => {
  const err = apiErrorFrom(400, {
    error_code: "validation_failed",
    error_message: "bad",
    error_fields: [{ field: "size", code: "x" }],
    request_id: "r1",
    retry_after_ms: null,
  });
  assert.equal(err.errorCode, "validation_failed");
  assert.equal(err.message, "bad");
  assert.deepEqual(err.fields, [{ field: "size", code: "x" }]);
  assert.equal(err.requestId, "r1");
  const se = skillErrorFromApi(err);
  assert.equal(se.code, "API_REFUSED");
  assert.equal(se.data.apiCode, "validation_failed");
  assert.equal(se.data.httpStatus, 400);
  assert.equal(skillErrorFromApi(apiErrorFrom(401, errors.keyRevoked.body)).status, "needs_key");
  assert.equal(skillErrorFromApi(apiErrorFrom(401, errors.keyRevoked.body)).code, "KEY_EXPIRED");
  assert.equal(skillErrorFromApi(apiErrorFrom(409, { error_code: "account_pending", error_message: "x" })).code, "ACCOUNT_PENDING");
  assert.equal(skillErrorFromApi(apiErrorFrom(422, { error_code: "below_min_notional", error_message: "x" })).code, "SIZE_TOO_SMALL");
  assert.equal(skillErrorFromApi(apiErrorFrom(400, { error_code: "reduce_only_wrong_side", error_message: "x" })).code, "NO_POSITION");
  assert.equal(skillErrorFromApi(apiErrorFrom(503, null)).code, "VENUE_DOWN");
  assert.equal(skillErrorFromApi(new ApiError({ status: 0, errorCode: "outcome_unknown" })).code, "ORDER_UNKNOWN");
  assert.equal(skillErrorFromApi(apiErrorFrom(400, { error_code: "x", error_message: "y".repeat(500) })).message.length, 300);
});

function clientWith(api, { now = () => T0, sleeps = [] } = {}) {
  return createClient({ key: parseApiKeyItem(keyItem()), fetch: api.fetch, now, sleep: async (ms) => sleeps.push(ms) });
}

test("timestamp resync and one retry", async () => {
  const api = fakeApi([{ method: "GET", path: "/v1/account", reply: [errors.timestamp(T0 + 60_000), ok({ equity: "1" })] }]);
  const res = await clientWith(api).get("/v1/account");
  assert.equal(res.equity, "1");
  assert.equal(api.calls.length, 2);
  assert.equal(api.calls[0].headers["x-request-timestamp-ms"], String(T0));
  assert.equal(api.calls[1].headers["x-request-timestamp-ms"], String(T0 + 60_000));
  const api2 = fakeApi([{ method: "GET", path: "/v1/account", reply: [errors.timestamp(T0 + 60_000)] }]);
  await assert.rejects(clientWith(api2).get("/v1/account"), (e) => e.errorCode === "timestamp_out_of_window");
  assert.equal(api2.calls.length, 2);
});

test("unknown_key waits 2 s and retries once", async () => {
  const sleeps = [];
  const api = fakeApi([{ method: "GET", path: "/v1/account", reply: [errors.unknownKey, ok({ equity: "1" })] }]);
  await clientWith(api, { sleeps }).get("/v1/account");
  assert.equal(api.calls.length, 2);
  assert.deepEqual(sleeps, [2000]);
  const api2 = fakeApi([{ method: "POST", path: "/v1/orders", reply: [errors.unknownKey] }]);
  await assert.rejects(clientWith(api2).post("/v1/orders", { a: 1 }), (e) => e.errorCode === "unknown_key");
  assert.equal(api2.calls.length, 2);
});

test("POST network failure is outcome_unknown and never resent", async () => {
  const api = fakeApi([{ method: "POST", path: "/v1/orders", reply: ["network"] }]);
  await assert.rejects(clientWith(api).post("/v1/orders", { a: 1 }), (e) => e.errorCode === "outcome_unknown");
  assert.equal(api.posts().length, 1);
  const api2 = fakeApi([{ method: "POST", path: "/v1/orders", reply: [{ status: 502, body: "" }] }]);
  await assert.rejects(clientWith(api2).post("/v1/orders", { a: 1 }), (e) => e.errorCode === "outcome_unknown");
  assert.equal(api2.posts().length, 1);
  const api3 = fakeApi([{ method: "DELETE", path: "/v1/orders", reply: ["network"] }]);
  await assert.rejects(clientWith(api3).del("/v1/orders", { order_id: "x" }), (e) => e.errorCode === "outcome_unknown");
  assert.equal(api3.deletes().length, 1);
});

test("GET retries once on rate limit within 5 s, never on POST", async () => {
  const sleeps = [];
  const api = fakeApi([{ method: "GET", path: "/v1/account", reply: [errors.rateLimited(100), ok({})] }]);
  await clientWith(api, { sleeps }).get("/v1/account");
  assert.deepEqual(sleeps, [100]);
  const api2 = fakeApi([{ method: "GET", path: "/v1/account", reply: [errors.rateLimited(9000), ok({})] }]);
  await assert.rejects(clientWith(api2).get("/v1/account"), (e) => e.errorCode === "rate_limited");
  assert.equal(api2.calls.length, 1);
  const api3 = fakeApi([{ method: "POST", path: "/v1/orders", reply: [errors.rateLimited(100), ok({})] }]);
  await assert.rejects(clientWith(api3).post("/v1/orders", {}), (e) => e.errorCode === "rate_limited");
  assert.equal(api3.calls.length, 1);
  const api4 = fakeApi([{ method: "GET", path: "/v1/account", reply: ["network", ok({ equity: "2" })] }]);
  assert.equal((await clientWith(api4).get("/v1/account")).equity, "2");
});

test("signDigest signs the raw 32 digest bytes; anything else is refused", () => {
  const key = parseApiKeyItem(keyItem());
  const digest = "0x02916bc5a4c872598ebd1d0b607fddc0931b5137ee2cb0a5bc79bbd3ee09363a";
  const sig = key.signDigest(digest);
  assert.match(sig, /^0x[0-9a-f]{128}$/);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key.public.slice(2), "hex")]);
  const pub = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  const sigBytes = Buffer.from(sig.slice(2), "hex");
  assert.equal(crypto.verify(null, Buffer.from(digest.slice(2), "hex"), pub, sigBytes), true);
  assert.equal(crypto.verify(null, Buffer.from(digest, "utf8"), pub, sigBytes), false);
  assert.equal(key.signDigest(digest.toUpperCase().replace("0X", "0x")), sig);
  for (const bad of ["0x12", digest + "00", digest.slice(2), "0x" + "zz".repeat(32), 42, null]) {
    assert.throws(() => key.signDigest(bad), (e) => e.code === "DIGEST_INVALID");
  }
});
