import { publicKeyOfSeed, DAY_MS } from "../scripts/lib/common.mjs";

export const T0 = Date.parse("2026-12-02T00:00:00.000Z");
export const WALLET = "0x00000000000000000000000000000000000000a1";
export const OTHER_WALLET = "0x00000000000000000000000000000000000000b2";
export const SEED = "0x" + "11".repeat(32);
export const PUBLIC = publicKeyOfSeed(SEED).pub;
export const OTHER_SEED = "0x" + "22".repeat(32);
export const KEY = "var:btc:long:20usd:20261202-0000";

export function keyItem({ days = 100, env = "testnet", scope = "trade", seed = SEED, pub = null, now = T0 } = {}) {
  return {
    public: pub ?? publicKeyOfSeed(seed).pub,
    secret: seed,
    env,
    scope,
    name: "Butler",
    createdAt: new Date(now - DAY_MS).toISOString(),
    validUntil: new Date(now + days * DAY_MS).toISOString(),
  };
}

export const account = {
  equity: "4999.893466",
  unrealized_pnl: "0.01",
  initial_margin: "2",
  maintenance_margin: "1",
  cross: { balance: "4999.893466", available: "4997.89", initial_margin: "2", maintenance_margin: "1" },
  isolated: [],
};

export const accountPending = { status: 409, body: { error_code: "account_pending", error_message: "Account is being set up." } };
export const accountNotFound = { status: 404, body: { error_code: "account_not_found", error_message: "No account." } };

export function position({ size = "0.000167", leverage = "50", entry = "59744.83", margin = "cross" } = {}) {
  const open = size !== "0";
  return {
    symbol: "BTC-PERP",
    size,
    entry_price: open ? entry : null,
    mark_price: "60000",
    liquidation_price: open ? "40000" : null,
    leverage,
    margin_mode: margin,
    isolated_margin: margin === "isolated" && open ? "2" : margin === "isolated" ? "0" : null,
    initial_margin: open ? "2" : "0",
    maintenance_margin: open ? "1" : "0",
    unrealized_pnl: "0",
    realized_pnl: "0",
    cum_funding: "0",
    opened_at: open ? T0 : null,
    updated_at: open ? T0 : null,
  };
}

export const zeroPosition = (leverage = null) => position({ size: "0", leverage });

export const instrument = {
  symbol: "BTC-PERP",
  underlying: "BTC",
  settlement_asset: "USDC",
  contract_multiplier: 1,
  price_precision: { min_decimal_figures: 2, max_decimal_only_figures: 4, max_significant_figures: 6 },
  min_notional: "10",
  size_step: "0.00001",
  close_only: false,
  margin_modes: ["cross", "isolated"],
  status: "open",
  next_open_at: null,
  next_close_at: null,
  scheduled_delist_at: null,
};

export const ticker = { symbol: "BTC-PERP", mark_price: "60000", index_price: "60000", updated_at: T0 };

export function order(over = {}) {
  return {
    order_id: "11111111-1111-4111-8111-111111111111",
    client_order_id: null,
    parent_order_id: null,
    symbol: "BTC-PERP",
    side: "buy",
    size: "0.00033",
    reduce_only: false,
    max_slippage: "0.01",
    created_at: T0,
    type: "market",
    status: "queued",
    ...over,
  };
}

export const tpOrder = (over = {}) =>
  order({ order_id: "22222222-2222-4222-8222-222222222222", type: "take_profit", status: "untriggered", side: "sell", reduce_only: true, trigger_price: "70000", trigger_by: "mark", max_slippage: "0.03", ...over });
export const slOrder = (over = {}) =>
  order({ order_id: "33333333-3333-4333-8333-333333333333", type: "stop_loss", status: "untriggered", side: "sell", reduce_only: true, trigger_price: "50000", trigger_by: "mark", max_slippage: "0.03", ...over });
export const limitOrder = (over = {}) =>
  order({ order_id: "44444444-4444-4444-8444-444444444444", type: "limit", status: "open", price: "50000", trigger_by: "mark", max_slippage: null, ...over });
export const canceled = (o) => ({ ...o, status: "canceled", reason: "user_canceled" });

export const errors = {
  invalidQuery: { status: 400, body: { error_code: "invalid_query", error_message: "Bad query." } },
  invalidBody: { status: 400, body: { error_code: "invalid_body", error_message: "Bad body." } },
  keyRevoked: { status: 401, body: { error_code: "key_revoked", error_message: "Key revoked." } },
  keyExpired: { status: 401, body: { error_code: "key_expired", error_message: "Key expired." } },
  unknownKey: { status: 401, body: { error_code: "unknown_key", error_message: "Unknown key." } },
  rateLimited: (ms = 100) => ({ status: 429, body: { error_code: "rate_limited", error_message: "Slow down.", retry_after_ms: ms } }),
  timestamp: (serverTimeMs) => ({ status: 401, body: { error_code: "timestamp_out_of_window", error_message: "Clock.", server_time_ms: serverTimeMs } }),
  outcomeUnknown: { status: 504, body: { error_code: "outcome_unknown", error_message: "Unknown outcome." } },
};

export function siteView(status, over = {}) {
  const base = { status, requestKey: `${KEY}:lev`, summary: `leverage ${status}` };
  if (status === "done") {
    base.facts = { Market: "BTC", Leverage: "1x", Before: "50x", Network: "testnet" };
    base.data = { op: "leverage", market: "BTC", leverage: "1", leverageBefore: "50", changed: true, env: "testnet", wallet: WALLET };
  }
  return { ...base, ...over, data: over.data === undefined ? base.data : over.data };
}

export const siteViews = {
  done: siteView("done"),
  pending: siteView("pending_approval"),
  rejected: siteView("rejected"),
  failed: siteView("failed", { code: "SITE_CARD_EXPIRED" }),
  unknown: siteView("unknown"),
  envMismatch: siteView("done", { data: { op: "leverage", market: "BTC", leverage: "1", leverageBefore: "50", changed: true, env: "prod", wallet: WALLET } }),
  walletMismatch: siteView("done", { data: { op: "leverage", market: "BTC", leverage: "1", leverageBefore: "50", changed: true, env: "testnet", wallet: OTHER_WALLET } }),
};

export function fakeClock(start = T0) {
  let t = start;
  return { now: () => t, sleep: async (ms) => { t += ms; }, startedAt: start, advance: (ms) => { t += ms; } };
}

function vaultError(code, message) {
  return Object.assign(new Error(message), { name: "VaultError", code });
}

export function fakeSigner({ wallet = WALLET, item = undefined, raw = undefined, pending = false, isDev = false, walletScope = "main", approval = undefined, pinned = null } = {}) {
  const store = new Map();
  const name = `variational.${wallet.toLowerCase()}`;
  if (raw !== undefined) store.set(name, raw);
  else if (item !== undefined) store.set(name, JSON.stringify({ api_key: item }));
  const saves = [];
  const reads = [];
  const pin = pinned === null ? null : { walletId: "wal_pinned", address: pinned };
  return {
    SESSION_WALLET_DEFAULT: true,
    isDev,
    store,
    saves,
    reads,
    name,
    pinnedWallet: () => (pin === null ? null : { ...pin }),
    mainSigner: async () => {
      if (pin !== null) {
        throw Object.assign(new Error(`a wallet signature is refused here: this command signs only with the duty wallet ${pin.address}'s agent key`), {
          name: "SignerError",
          code: "venue_wallet_signature_refused",
        });
      }
      return { address: wallet, walletScope, approval };
    },
    venueCredentialName: (label, w) => `${label}.${String(w).toLowerCase()}`,
    getSecret: async (n) => {
      reads.push(n);
      if (pin !== null && n !== `variational.${pin.address.toLowerCase()}`) throw vaultError("forbidden", `reading ${n} is refused`);
      return store.has(n) ? { status: "ok", value: store.get(n), etag: "e1" } : { status: pending ? "pending" : "not_found" };
    },
    updateSecret: async (n, fn, opts) => {
      if (pin !== null) throw vaultError("forbidden", "updating a vault item is refused");
      const prev = store.has(n) ? store.get(n) : null;
      const next = await fn(prev);
      if (next === null) {
        store.delete(n);
        saves.push({ name: n, opts, deleted: true });
        return { status: "deleted" };
      }
      if (typeof next === "string") {
        store.set(n, next);
        saves.push({ name: n, opts });
        return { status: "saved" };
      }
      return { status: "unchanged" };
    },
  };
}

function toResponse(reply) {
  const body = reply.body === undefined ? "" : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
  return new Response(body === "" ? null : body, { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
}

export function fakeApi(routes = []) {
  const calls = [];
  const table = routes.map((r) => ({ ...r, used: 0 }));
  const fetch = async (url, init) => {
    const u = new URL(url);
    const call = {
      method: init.method,
      url,
      path: u.pathname,
      pq: u.pathname + u.search,
      query: Object.fromEntries(u.searchParams),
      headers: init.headers,
      raw: init.body,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    calls.push(call);
    for (const r of table) {
      if (r.method !== init.method) continue;
      if (r.path instanceof RegExp ? !r.path.test(call.pq) : r.path !== call.path) continue;
      if (r.query && !Object.entries(r.query).every(([k, v]) => call.query[k] === v)) continue;
      const seq = Array.isArray(r.reply) ? r.reply : [r.reply];
      const reply = seq[Math.min(r.used, seq.length - 1)];
      r.used += 1;
      if (reply === "network") throw new TypeError("fetch failed");
      const out = typeof reply === "function" ? await reply(call) : reply;
      return toResponse(out);
    }
    return toResponse({ status: 599, body: { error_code: "test_unrouted", error_message: `unrouted ${init.method} ${call.pq}` } });
  };
  return {
    fetch,
    calls,
    posts: () => calls.filter((c) => c.method === "POST"),
    deletes: () => calls.filter((c) => c.method === "DELETE"),
  };
}

export const ok = (body) => ({ status: 200, body });

export function fakeSite({ views = [], filedBefore = false, acp = { status: "pending_approval", requestKey: `${KEY}:lev` }, byKey = null } = {}) {
  const calls = [];
  let filed = filedBefore;
  let i = 0;
  const rows = new Map(Object.entries(byKey ?? {}).map(([k, v]) => [k, { views: v.views ?? [], filed: v.filed === true, acp: v.acp ?? null, i: 0 }]));
  const rowOf = (k) => {
    if (!rows.has(k)) rows.set(k, { views: [], filed: false, acp: null, i: 0 });
    return rows.get(k);
  };
  const run = async (argv, opts) => {
    calls.push({ argv, opts });
    if (byKey && argv[0] === "acp") {
      const k = argv[argv.indexOf("--idempotency-key") + 1];
      const row = rowOf(k);
      const reply = row.acp ?? { status: "pending_approval", requestKey: k };
      if (reply.status !== "refused") row.filed = true;
      return { code: reply.status === "refused" ? 1 : 0, stdout: JSON.stringify(reply), stderr: "" };
    }
    if (byKey && argv[0] === "bevo-read") {
      const row = rowOf(argv[2].replace(/^\/exec-requests\//, ""));
      if (!row.filed || row.views.length === 0) return { code: 1, stdout: JSON.stringify({ error: "Not found", code: "not_found" }), stderr: "" };
      const v = row.views[Math.min(row.i, row.views.length - 1)];
      row.i += 1;
      return { code: 0, stdout: JSON.stringify(v, null, 2), stderr: "" };
    }
    if (argv[0] === "acp") {
      filed = true;
      return { code: acp.status === "refused" ? 1 : 0, stdout: JSON.stringify(acp), stderr: "" };
    }
    if (argv[0] === "bevo-read") {
      if (!filed) return { code: 1, stdout: JSON.stringify({ error: "Not found", code: "not_found" }, null, 2), stderr: "" };
      const v = views[Math.min(i, views.length - 1)];
      i += 1;
      return { code: 0, stdout: JSON.stringify(v, null, 2), stderr: "" };
    }
    return { code: "ENOENT", stdout: "", stderr: "" };
  };
  return { run, calls, acpCalls: () => calls.filter((c) => c.argv[0] === "acp") };
}

export function depsFor({ signer, api, site = fakeSite(), clock = fakeClock(), stdin, randomBytes, env = {} } = {}) {
  return {
    randomBytes,
    env,
    fetch: api.fetch,
    now: clock.now,
    sleep: clock.sleep,
    startedAt: clock.startedAt,
    runCommand: site.run,
    loadSigner: async () => signer,
    stdin,
  };
}

export const NEW_SEED = "0x" + "44".repeat(32);
export const NEW_PUBLIC = publicKeyOfSeed(NEW_SEED).pub;
export const DIGEST = "0x02916bc5a4c872598ebd1d0b607fddc0931b5137ee2cb0a5bc79bbd3ee09363a";
export const EXPIRES_MS = T0 + 180 * DAY_MS - 3_600_000;
export const newSeedBytes = () => Buffer.from(NEW_SEED.slice(2), "hex");

export function pendingItem({ seed = NEW_SEED, stage = "filed", key = KEY, env = "testnet", ...over } = {}) {
  const p = {
    public: publicKeyOfSeed(seed).pub,
    secret: seed,
    env,
    days: 180,
    siteKey: `${key}:key`,
    finishKey: `${key}:finish`,
    createdAt: new Date(T0).toISOString(),
    stage,
  };
  if (stage === "signed") {
    p.digest = DIGEST;
    p.expiresAtMs = EXPIRES_MS;
  }
  return { ...p, ...over };
}

export function approvalView(dataOver = {}, over = {}) {
  return {
    status: "done",
    summary: "Butler's Variational key is approved",
    facts: { Key: `${NEW_PUBLIC.slice(0, 6)}…${NEW_PUBLIC.slice(-4)}`, Network: "testnet", "Valid until": new Date(EXPIRES_MS).toISOString().slice(0, 10) },
    data: {
      op: "apikey",
      public: NEW_PUBLIC,
      name: `butler-${NEW_PUBLIC.slice(2, 10)}`,
      scopes: ["read", "trade"],
      issuedAtMs: T0,
      expiresAtMs: EXPIRES_MS,
      digest: DIGEST,
      env: "testnet",
      wallet: WALLET,
      limits: { maxActiveKeys: 3, activeKeys: 1, canCreateKeys: true },
      approval: { request: { public_key: NEW_PUBLIC }, ownerSignature: "0x" + "ab".repeat(65) },
      ...dataOver,
    },
    ...over,
  };
}

export const finishView = (status = "done") => ({ status, summary: `key ${status}`, facts: { Network: "testnet" } });

export function revokeView(dataOver = {}, status = "done") {
  return {
    status,
    summary: `revoke ${status}`,
    data: { op: "apikey-revoke", public: PUBLIC, revoked: false, alreadyGone: true, env: "testnet", wallet: WALLET, limits: { maxActiveKeys: 3, activeKeys: 1, canCreateKeys: true }, ...dataOver },
  };
}
