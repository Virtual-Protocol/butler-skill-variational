import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseArgs,
  keyExpiry,
  keyWarnings,
  floorToStep,
  cmpDec,
  toUnits,
  fromUnits,
  divDec,
  toApiSymbol,
  assetOfInstrument,
  clientOrderId,
  parseApiKeyItem,
  requireUsableKey,
  idempotencyKeyFrom,
  checkSigner,
  envelopeFromError,
  parsePendingKey,
  withPending,
  dropPending,
  adoptPending,
  clearRetired,
  DAY_MS,
} from "../scripts/lib/common.mjs";
import { keyItem, pendingItem, SEED, OTHER_SEED, NEW_SEED, NEW_PUBLIC, PUBLIC, DIGEST, EXPIRES_MS, T0 } from "./fixtures.mjs";

const codeOf = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test("parseArgs", () => {
  const spec = { market: { type: "string", required: true }, all: { type: "boolean" } };
  assert.deepEqual(parseArgs(["--market", "BTC"], spec), { market: "BTC", all: false });
  assert.deepEqual(parseArgs(["--market=ETH", "--all"], spec), { market: "ETH", all: true });
  assert.equal(codeOf(() => parseArgs(["--nope", "1", "--market", "x"], spec)), "BAD_ARGS");
  assert.equal(codeOf(() => parseArgs(["--market", "a", "--market", "b"], spec)), "BAD_ARGS");
  assert.equal(codeOf(() => parseArgs(["BTC"], spec)), "BAD_ARGS");
  assert.equal(codeOf(() => parseArgs([], spec)), "BAD_ARGS");
  assert.equal(codeOf(() => parseArgs(["--market"], spec)), "BAD_ARGS");
  try {
    parseArgs(["--0xabcdef0123456789"], spec);
  } catch (e) {
    assert.equal(e.message.includes("abcdef"), false);
  }
});

test("idempotency key rules", () => {
  assert.equal(idempotencyKeyFrom({ "idempotency-key": "a:b-c.d_e" }, "open"), "a:b-c.d_e");
  assert.equal(codeOf(() => idempotencyKeyFrom({ "idempotency-key": "bad key" }, "open")), "BAD_ARGS");
  assert.equal(codeOf(() => idempotencyKeyFrom({ "idempotency-key": "x".repeat(121) }, "open")), "BAD_ARGS");
  assert.equal(codeOf(() => idempotencyKeyFrom({}, "open")), "IDEMPOTENCY_KEY_REQUIRED");
  assert.match(idempotencyKeyFrom({}, "open", { isDev: true }), /^bv-open-/);
});

test("key expiry at 31, 30, 8, 7, 1, 0, -1 days", () => {
  const at = (days) => keyExpiry(new Date(T0 + days * DAY_MS).toISOString(), T0);
  assert.equal(at(31).state, "ok");
  assert.equal(at(30).state, "expiring");
  assert.equal(at(8).state, "expiring");
  assert.equal(at(7).state, "rotate");
  assert.equal(at(1).state, "rotate");
  assert.equal(at(0).state, "expired");
  assert.equal(at(-1).state, "expired");
  assert.equal(at(30).daysLeft, 30);
  assert.deepEqual(keyWarnings(at(31)), []);
  assert.deepEqual(keyWarnings(at(20)), [{ code: "KEY_EXPIRING", daysLeft: 20 }]);
  assert.deepEqual(keyWarnings(at(5)), [{ code: "KEY_ROTATE_NEEDED", daysLeft: 5 }]);
});

test("decimals", () => {
  assert.equal(floorToStep("0.000337", "0.00001"), "0.00033");
  assert.equal(floorToStep("-0.000337", "0.00001"), "0.00033");
  assert.equal(floorToStep("12.5", "1"), "12");
  assert.equal(floorToStep("0.000001", "0.00001"), "0");
  assert.equal(cmpDec("1.0", "1"), 0);
  assert.equal(cmpDec("0.1", "0.09"), 1);
  assert.equal(cmpDec("-2", "1"), -1);
  assert.equal(fromUnits(toUnits("4999.893466")), "4999.893466");
  assert.equal(fromUnits(toUnits("-0.5")), "-0.5");
  assert.equal(divDec("20", "60000"), "0.000333333333333333");
  assert.equal(codeOf(() => toUnits("1e5")), "BAD_ARGS");
});

test("symbols", () => {
  assert.equal(toApiSymbol("btc"), "BTC-PERP");
  assert.equal(toApiSymbol("BTC-PERP"), "BTC-PERP");
  assert.equal(toApiSymbol(" eth "), "ETH-PERP");
  assert.equal(codeOf(() => toApiSymbol("BTC/USD")), "BAD_ARGS");
  assert.equal(codeOf(() => toApiSymbol("")), "BAD_ARGS");
  assert.equal(assetOfInstrument({ symbol: "BTC-PERP", underlying: "BTC" }), "BTC");
  assert.equal(assetOfInstrument({ symbol: "XAUS-PERP", underlying: "XAU" }), null);
  assert.equal(assetOfInstrument({ symbol: "b-PERP", underlying: "b" }), null);
  assert.equal(assetOfInstrument({ symbol: "BTC-PERP" }), null);
});

test("clientOrderId", () => {
  const a = clientOrderId("k1", "open");
  assert.equal(a, clientOrderId("k1", "open"));
  assert.notEqual(a, clientOrderId("k1", "tp"));
  assert.notEqual(a, clientOrderId("k2", "open"));
  assert.ok(a.length <= 36);
  assert.match(a, /^[A-Za-z0-9_:-]+$/);
});

test("parseApiKeyItem", () => {
  const key = parseApiKeyItem(keyItem());
  assert.equal(key.env, "testnet");
  assert.equal(JSON.stringify(key).includes(SEED.slice(2)), false);
  assert.equal(Object.keys(key.toJSON()).includes("secret"), false);
  assert.equal(codeOf(() => parseApiKeyItem({ ...keyItem(), public: parseApiKeyItem(keyItem({ seed: OTHER_SEED })).public })), "KEY_INVALID");
  assert.equal(codeOf(() => parseApiKeyItem({ ...keyItem(), env: "mainnet" })), "KEY_INVALID");
  assert.equal(codeOf(() => parseApiKeyItem({ ...keyItem(), scope: "admin" })), "KEY_INVALID");
  assert.equal(codeOf(() => parseApiKeyItem({ ...keyItem(), validUntil: "soon" })), "KEY_INVALID");
  assert.equal(codeOf(() => parseApiKeyItem({ ...keyItem(), secret: "0x12" })), "KEY_INVALID");
  assert.equal(codeOf(() => parseApiKeyItem("{not json")), "KEY_INVALID");
});

test("requireUsableKey", () => {
  const read = (over) => ({ state: "ok", key: parseApiKeyItem(keyItem(over)) });
  assert.equal(codeOf(() => requireUsableKey({ state: "none", vaultState: "not_found" })), "NO_KEY");
  assert.equal(codeOf(() => requireUsableKey(read({ days: -1 }), { now: T0 })), "KEY_EXPIRED");
  assert.equal(codeOf(() => requireUsableKey(read({ scope: "read" }), { needTrade: true, now: T0 })), "KEY_SCOPE_READ");
  assert.equal(requireUsableKey(read({ scope: "read" }), { now: T0 }).scope, "read");
});

test("checkSigner", () => {
  const good = { SESSION_WALLET_DEFAULT: true, mainSigner() {}, getSecret() {}, updateSecret() {}, venueCredentialName() {} };
  assert.equal(checkSigner(good), good);
  assert.equal(codeOf(() => checkSigner({})), "SIGNER_NOT_CONFIGURED");
  assert.equal(codeOf(() => checkSigner({ ...good, SESSION_WALLET_DEFAULT: undefined })), "SIGNER_OUTDATED");
  assert.equal(codeOf(() => checkSigner({ ...good, updateSecret: undefined })), "SIGNER_OUTDATED");
});

test("envelopeFromError maps signer and vault errors", () => {
  const v = Object.assign(new Error("x"), { name: "VaultError", code: "unavailable" });
  assert.equal(envelopeFromError(v).error.code, "VAULT_UNAVAILABLE");
  const s = Object.assign(new Error("y"), { code: "approval_rejected" });
  assert.equal(envelopeFromError(s).error.code, "OWNER_DECLINED");
  assert.equal(envelopeFromError(new Error("z")).error.code, "UNEXPECTED");
});

test("parsePendingKey", () => {
  const pk = parsePendingKey(pendingItem());
  assert.equal(pk.public, NEW_PUBLIC);
  assert.equal(pk.stage, "filed");
  assert.equal(pk.digest, null);
  assert.equal(JSON.stringify(pk).includes(NEW_SEED.slice(2)), false);
  assert.equal(typeof pk.signDigest, "function");
  const signed = parsePendingKey(pendingItem({ stage: "signed" }));
  assert.equal(signed.digest, DIGEST);
  assert.equal(signed.expiresAtMs, EXPIRES_MS);
  for (const bad of [
    null,
    [],
    { ...pendingItem(), public: PUBLIC },
    { ...pendingItem(), secret: "0x12" },
    { ...pendingItem(), env: "mainnet" },
    { ...pendingItem(), days: 181 },
    { ...pendingItem(), days: "180" },
    { ...pendingItem(), siteKey: "bad key" },
    { ...pendingItem(), stage: "done" },
    { ...pendingItem({ stage: "signed" }), digest: undefined },
    { ...pendingItem({ stage: "signed" }), expiresAtMs: "1" },
  ]) {
    assert.equal(codeOf(() => parsePendingKey(bad)), "VAULT_ITEM_UNREADABLE");
  }
});

test("pending, adopt and clear transforms", () => {
  const other = { agent_key: { address: "x" } };
  const p = pendingItem();
  const withP = withPending({ ...other, api_key: keyItem() }, p);
  assert.deepEqual(withP.pending_key, p);
  assert.deepEqual(withP.agent_key, other.agent_key);
  assert.equal(dropPending(withP, PUBLIC), null);
  assert.equal("pending_key" in dropPending(withP, NEW_PUBLIC), false);
  const fresh = keyItem({ seed: NEW_SEED });
  assert.equal(adoptPending(withP, PUBLIC, fresh), null);
  const adopted = adoptPending(withP, NEW_PUBLIC, fresh);
  assert.equal("pending_key" in adopted, false);
  assert.equal(adopted.api_key.public, NEW_PUBLIC);
  assert.deepEqual(adopted.retired_key, { public: PUBLIC, env: "testnet", validUntil: keyItem().validUntil });
  assert.deepEqual(adopted.agent_key, other.agent_key);
  assert.equal(JSON.stringify(adopted.retired_key).includes(SEED.slice(2)), false);
  const first = adoptPending(withPending(other, p), NEW_PUBLIC, fresh);
  assert.equal("retired_key" in first, false);
  assert.equal(clearRetired(adopted, NEW_PUBLIC), null);
  const cleared = clearRetired(adopted, PUBLIC);
  assert.equal("retired_key" in cleared, false);
  assert.equal(cleared.api_key.public, NEW_PUBLIC);
  assert.equal("pending_key" in clearRetired(withPending(other, p), NEW_PUBLIC), false);
});
