import { randomBytes } from "node:crypto";
import {
  SkillError,
  okEnvelope,
  parseArgs,
  badArgs,
  budgetLeftMs,
  SCRIPT_STARTED_AT,
  DAY_MS,
  loadSigner,
  resolveWallet,
  dutyTradeRefusal,
  inDutySession,
  readApiKey,
  readVaultDoc,
  apiKeyFromDoc,
  isPlainObject,
  requireUsableKey,
  keyExpiry,
  keyWarnings,
  parseApiKeyItem,
  vaultName,
  vaultLabel,
  toApiSymbol,
  assetOfInstrument,
  signOf,
  isDecimal,
} from "./common.mjs";
import { createClient, ApiError, skillErrorFromApi, skillCodeOf, isApiError } from "./api.mjs";
import { runCommand } from "./site.mjs";

export const STDIN_MAX_BYTES = 4096;
export const STDIN_WAIT_MS = 30_000;
export const KEY_MAX_DAYS = 181;
export const SITE_NOTE = "Withdrawable and Transfer fee come from `acp site variational account`.";

export function withDeps(deps = {}) {
  const now = deps.now ?? Date.now;
  const startedAt = deps.startedAt ?? SCRIPT_STARTED_AT;
  return {
    env: deps.env ?? process.env,
    fetch: deps.fetch ?? ((...a) => globalThis.fetch(...a)),
    now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    runCommand: deps.runCommand ?? runCommand,
    stdin: deps.stdin ?? null,
    loadSigner: deps.loadSigner ?? loadSigner,
    randomBytes: deps.randomBytes ?? randomBytes,
    budgetLeftMs: deps.budgetLeftMs ?? (() => budgetLeftMs(now(), startedAt)),
  };
}

export async function guard(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) throw skillErrorFromApi(err);
    throw err;
  }
}

export function clientFor(key, d) {
  return createClient({ key, fetch: d.fetch, now: d.now, sleep: d.sleep, budgetLeftMs: d.budgetLeftMs });
}

export async function openSession(d, signerMod, { idempotencyKey = null, needTrade = false, exit = false } = {}) {
  const allowPinned = !needTrade || exit === true;
  const { address, walletScope, approval } = await resolveWallet(signerMod, { idempotencyKey, deadline: d.now() + d.budgetLeftMs(), allowPinned });
  if (needTrade) {
    const refused = dutyTradeRefusal({ inDuty: inDutySession(d.env), walletScope, approval, exit });
    if (refused) throw refused;
  }
  const read = await readApiKey(signerMod, address);
  const key = requireUsableKey(read, { needTrade, now: d.now() });
  const warnings = keyWarnings(keyExpiry(key.validUntil, d.now()));
  return { signerMod, wallet: address, walletScope, key, warnings, client: clientFor(key, d) };
}

export function compactPosition(p) {
  if (!p) return null;
  const sign = p.size ? signOf(String(p.size)) : 0;
  return {
    symbol: p.symbol ?? null,
    side: sign > 0 ? "long" : sign < 0 ? "short" : null,
    size: p.size ?? "0",
    entryPrice: p.entry_price ?? null,
    markPrice: p.mark_price ?? null,
    liquidationPrice: p.liquidation_price ?? null,
    leverage: p.leverage ?? null,
    marginMode: p.margin_mode ?? null,
    isolatedMargin: p.isolated_margin ?? null,
    unrealizedPnl: p.unrealized_pnl ?? null,
  };
}

export function compactOrder(o) {
  if (!o) return null;
  return {
    orderId: o.order_id ?? null,
    clientOrderId: o.client_order_id ?? null,
    parentOrderId: o.parent_order_id ?? null,
    symbol: o.symbol ?? null,
    type: o.type ?? null,
    side: o.side ?? null,
    size: o.size ?? null,
    price: o.price ?? null,
    triggerPrice: o.trigger_price ?? null,
    fillPrice: o.fill_price ?? null,
    reduceOnly: o.reduce_only ?? null,
    status: o.status ?? null,
    reason: o.reason ?? null,
    createdAt: o.created_at ?? null,
  };
}

export function compactInstrument(i, ticker = null) {
  if (!i) return null;
  return {
    symbol: i.symbol,
    asset: assetOfInstrument(i),
    underlying: i.underlying ?? null,
    status: i.status ?? null,
    closeOnly: i.close_only ?? null,
    minNotional: i.min_notional ?? null,
    sizeStep: i.size_step ?? null,
    marginModes: i.margin_modes ?? null,
    nextOpenAt: i.next_open_at ?? null,
    nextCloseAt: i.next_close_at ?? null,
    markPrice: ticker?.mark_price ?? null,
  };
}

function resultsOf(page) {
  return Array.isArray(page?.results) ? page.results : [];
}

function pendingView(p) {
  if (p === undefined || p === null) return null;
  const pub = isPlainObject(p) && typeof p.public === "string" && /^0x[0-9a-fA-F]{64}$/.test(p.public) ? p.public.toLowerCase() : null;
  const stage = isPlainObject(p) && (p.stage === "filed" || p.stage === "signed") ? p.stage : "unreadable";
  return { public: pub, stage };
}

function retiredView(r) {
  if (!isPlainObject(r) || typeof r.public !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(r.public)) return null;
  return { public: r.public.toLowerCase(), validUntil: typeof r.validUntil === "string" ? r.validUntil : null };
}

export async function statusMain(argv, deps = {}) {
  parseArgs(argv, {});
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  return guard(async () => {
    const { address, walletScope } = await resolveWallet(signerMod, { deadline: d.now() + d.budgetLeftMs() });
    const data = { wallet: address, walletScope, vaultState: null, key: null, api: null, path: "site", pending: null, retired: null, keyAction: null, warnings: [] };
    const vd = await readVaultDoc(signerMod, address);
    const doc = vd.state === "ok" && isPlainObject(vd.value) ? vd.value : null;
    data.pending = pendingView(doc?.pending_key);
    data.retired = retiredView(doc?.retired_key);
    const resume = doc !== null && doc.pending_key !== undefined && doc.pending_key !== null;
    const action = (fallback) => (resume ? "resume" : fallback);
    let read;
    try {
      read = apiKeyFromDoc(vd);
    } catch (err) {
      if (!(err instanceof SkillError) || err.code !== "KEY_INVALID") throw err;
      data.vaultState = "ok";
      data.path = "stop";
      data.reason = err.message;
      data.keyAction = action("rotate");
      data.warnings.push({ code: "KEY_INVALID" });
      return okEnvelope("done", data);
    }
    if (read.state !== "ok") {
      data.vaultState = read.vaultState;
      data.keyAction = read.vaultState === "not_found" || read.vaultState === "pending" ? action("create") : null;
      return okEnvelope("done", data);
    }
    data.vaultState = "ok";
    const key = read.key;
    const expiry = keyExpiry(key.validUntil, d.now());
    data.key = { public: key.public, env: key.env, scope: key.scope, validUntil: key.validUntil, daysLeft: expiry.daysLeft, state: expiry.state };
    data.keyAction = action(expiry.state === "expired" || expiry.state === "rotate" ? "rotate" : data.retired ? "revoke_retired" : null);
    if (expiry.state === "expired") {
      data.path = "stop";
      data.reason = "The Variational trading key has expired.";
      return okEnvelope("done", data);
    }
    data.warnings.push(...keyWarnings(expiry));
    const client = clientFor(key, d);
    let account = "ok";
    try {
      await client.get("/v1/account");
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const code = skillCodeOf(err.errorCode, err.status);
      if (code === "ACCOUNT_PENDING") account = "pending";
      else if (code === "NO_ACCOUNT") account = "not_found";
      else if (code === "KEY_INVALID" || code === "KEY_EXPIRED") account = "key_rejected";
      else throw err;
    }
    const st = await client.get("/v1/status");
    const apiStatus = typeof st?.status === "string" ? st.status : null;
    data.api = { status: apiStatus, account };
    if (account === "pending") data.warnings.push({ code: "ACCOUNT_PENDING" });
    if (apiStatus === "maintenance") data.warnings.push({ code: "API_MAINTENANCE" });
    if (apiStatus === "cancel_only") data.warnings.push({ code: "API_CANCEL_ONLY" });
    if (account === "not_found") {
      data.path = "stop";
      data.reason = "Variational has no account for this key's wallet.";
    } else if (account === "key_rejected") {
      data.path = "stop";
      data.reason = "Variational refused the saved trading key.";
      data.keyAction = action("rotate");
    } else {
      data.path = "api";
    }
    return okEnvelope("done", data);
  });
}

export async function accountMain(argv, deps = {}) {
  const args = parseArgs(argv, { market: { type: "string" } });
  const sym = args.market !== undefined ? toApiSymbol(args.market) : null;
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  return guard(async () => {
    const s = await openSession(d, signerMod);
    const base = { wallet: s.wallet, walletScope: s.walletScope, env: s.key.env, note: SITE_NOTE, warnings: s.warnings };
    let account;
    try {
      account = await s.client.get("/v1/account");
    } catch (err) {
      if (isApiError(err, "account_pending")) return okEnvelope("account_pending", base);
      if (isApiError(err, "account_not_found")) return okEnvelope("no_account", base);
      throw err;
    }
    const positions = resultsOf(await s.client.get("/v1/positions"))
      .filter((p) => p?.size && signOf(String(p.size)) !== 0)
      .map(compactPosition);
    const data = {
      ...base,
      account: {
        equity: account?.equity ?? null,
        unrealizedPnl: account?.unrealized_pnl ?? null,
        initialMargin: account?.initial_margin ?? null,
        maintenanceMargin: account?.maintenance_margin ?? null,
        cross: account?.cross ?? null,
        isolated: Array.isArray(account?.isolated) ? account.isolated : [],
      },
      positions,
    };
    if (sym) {
      const enc = encodeURIComponent(sym);
      const instrument = await s.client.get(`/v1/instruments/${enc}`);
      const ticker = await s.client.get(`/v1/tickers/${enc}`);
      const position = await s.client.get(`/v1/positions/${enc}`);
      data.market = { ...compactInstrument(instrument, ticker), position: compactPosition(position) };
    }
    return okEnvelope("done", data);
  });
}

export async function ordersMain(argv, deps = {}) {
  const args = parseArgs(argv, { market: { type: "string" } });
  const sym = args.market !== undefined ? toApiSymbol(args.market) : undefined;
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  return guard(async () => {
    const s = await openSession(d, signerMod);
    const open = resultsOf(await s.client.get("/v1/orders", { symbol: sym }));
    const history = resultsOf(await s.client.get("/v1/orders/history", { start: d.now() - DAY_MS, limit: 100, symbol: sym }));
    return okEnvelope("done", {
      wallet: s.wallet,
      env: s.key.env,
      open: open.map(compactOrder),
      lastDay: history.filter((o) => o?.type !== "market").map(compactOrder),
      warnings: s.warnings,
    });
  });
}

export async function marketsMain(argv, deps = {}) {
  const args = parseArgs(argv, { market: { type: "string" } });
  const sym = args.market !== undefined ? toApiSymbol(args.market) : null;
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  return guard(async () => {
    const s = await openSession(d, signerMod);
    const instruments = resultsOf(await s.client.get("/v1/instruments"));
    const tickers = new Map(resultsOf(await s.client.get("/v1/tickers")).map((t) => [t.symbol, t]));
    const list = instruments
      .filter((i) => sym === null || String(i.symbol).toUpperCase() === sym)
      .map((i) => compactInstrument(i, tickers.get(i.symbol)));
    if (sym && list.length === 0) {
      throw new SkillError("MARKET_UNKNOWN", `Variational lists no ${sym} market for the API.`, { hint: "Say so; file nothing." });
    }
    return okEnvelope("done", { env: s.key.env, markets: list, warnings: s.warnings });
  });
}

function readIncomplete(what) {
  return new SkillError("READ_INCOMPLETE", `Variational gave only part of the ${what}.`, {
    hint: "Nothing was changed. Read again later; never treat a part as the whole account.",
  });
}

function readUnexpected(message) {
  return new SkillError("UNEXPECTED", message, { hint: "Nothing was changed. Read again later." });
}

function wholePage(page, what) {
  if (!isPlainObject(page) || !Array.isArray(page.results)) throw readIncomplete(what);
  for (const k of ["next", "next_cursor", "cursor"]) {
    if (page[k] !== undefined && page[k] !== null) throw readIncomplete(what);
  }
  if (page.has_more === true) throw readIncomplete(what);
  return page.results;
}

function usdOrNull(value) {
  const s = value === undefined || value === null ? "" : String(value);
  return isDecimal(s) ? Number(s) : null;
}

function marketOfSymbol(symbol) {
  if (typeof symbol !== "string" || !symbol.trim()) throw readUnexpected("Variational named a position or order without a market.");
  const s = symbol.trim().toUpperCase();
  return s.endsWith("-PERP") ? s.slice(0, -5) : s;
}

async function teardownVaultDoc(signerMod, wallet) {
  let got;
  try {
    got = await signerMod.getSecret(vaultName(signerMod, wallet));
  } catch (err) {
    if (err?.name === "VaultError" && err.code === "no_vault") return { state: "none", vaultState: "no_vault" };
    if (err?.name === "VaultError") {
      throw new SkillError("VAULT_UNAVAILABLE", "The Butler's vault could not be read right now.", {
        data: { vaultCode: typeof err.code === "string" ? err.code : null },
      });
    }
    throw err;
  }
  if (got?.status === "not_found") return { state: "none", vaultState: "not_found" };
  if (got?.status === "pending") {
    throw new SkillError("VAULT_PENDING", "The Butler's vault is not restored yet, so its trading key cannot be read.", {
      hint: "Nothing was changed. Read again once the vault is restored.",
    });
  }
  if (got?.status !== "ok" || typeof got.value !== "string") {
    throw new SkillError("VAULT_UNAVAILABLE", "The Butler's vault answered something unreadable.");
  }
  let value;
  try {
    value = JSON.parse(got.value);
  } catch {
    return { state: "unreadable" };
  }
  if (!isPlainObject(value)) return { state: "unreadable" };
  return { state: "ok", value };
}

export async function venueReadMain(argv, deps = {}) {
  const args = parseArgs(argv, { address: { type: "string", required: true } });
  const stated = String(args.address).trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(stated)) throw badArgs("--address must be an EVM address");
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  return guard(async () => {
    const { address } = await resolveWallet(signerMod, { deadline: d.now() + d.budgetLeftMs(), allowPinned: true });
    if (address !== stated) {
      throw new SkillError("WALLET_MISMATCH", "--address is not the wallet this command signs for.", {
        hint: "Nothing was read.",
        data: { wallet: address },
      });
    }
    const read = apiKeyFromDoc(await teardownVaultDoc(signerMod, address));
    if (read.state !== "ok") return okEnvelope("no_key", { wallet: address, vaultState: read.vaultState });
    const key = requireUsableKey(read, { now: d.now() });
    const client = clientFor(key, d);
    const account = await client.get("/v1/account");
    const equity = usdOrNull(account?.equity);
    if (equity === null) throw readUnexpected("Variational gave no equity for the account.");
    const positions = [];
    for (const p of wholePage(await client.get("/v1/positions"), "positions")) {
      const size = p?.size === undefined || p?.size === null ? "" : String(p.size);
      if (!isDecimal(size)) throw readUnexpected("Variational gave a position without a size.");
      const sign = signOf(size);
      if (sign === 0) continue;
      const isolated = p.margin_mode === "isolated";
      positions.push({
        symbol: p.symbol,
        market: marketOfSymbol(p.symbol),
        side: sign > 0 ? "long" : "short",
        size,
        marginMode: p.margin_mode ?? null,
        marginUsd: usdOrNull(isolated ? p.isolated_margin : p.initial_margin),
        unrealizedPnl: usdOrNull(p.unrealized_pnl),
      });
    }
    const orders = [];
    for (const o of wholePage(await client.get("/v1/orders"), "orders")) {
      if (!isPlainObject(o) || typeof o.order_id !== "string" || !o.order_id) throw readUnexpected("Variational gave an order without an id.");
      orders.push({
        orderId: o.order_id,
        symbol: o.symbol,
        market: marketOfSymbol(o.symbol),
        type: o.type ?? null,
        side: o.side ?? null,
        reduceOnly: o.reduce_only ?? null,
        status: o.status ?? null,
      });
    }
    return okEnvelope("done", { wallet: address, env: key.env, equity, positions, orders, complete: true });
  });
}

export function readStdinText(stream,{ maxBytes = STDIN_MAX_BYTES, timeoutMs = STDIN_WAIT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.removeListener?.("data", onData);
      stream.removeListener?.("end", onEnd);
      stream.removeListener?.("error", onError);
      stream.pause?.();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      size += buf.length;
      if (size > maxBytes) return finish(badArgs(`stdin is over ${maxBytes} bytes`));
      chunks.push(buf);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks).toString("utf8"));
    const onError = () => finish(badArgs("stdin could not be read"));
    const timer = setTimeout(() => finish(badArgs("nothing arrived on stdin in time")), timeoutMs);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.resume?.();
  });
}

function vaultUnreadable() {
  return new SkillError("VAULT_ITEM_UNREADABLE", "The existing Variational vault item is not readable; nothing was written.", {
    hint: "Remove or repair the vault item by hand, then save the key again.",
  });
}

export async function saveKeyMain(argv, deps = {}) {
  if (Array.isArray(argv) && argv.length > 0) throw badArgs("the key goes on stdin");
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  const text = await readStdinText(d.stdin ?? process.stdin);
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    throw badArgs("stdin is not one JSON object");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw badArgs("stdin is not one JSON object");
  const allowed = new Set(["wallet", "public", "secret", "env", "validUntil", "name", "scope"]);
  for (const k of Object.keys(input)) if (!allowed.has(k)) throw badArgs("stdin has an unknown field");
  if (input.env !== "testnet") {
    throw new SkillError("TESTNET_ONLY", "Only a testnet key can be saved for now.", { hint: "Nothing was written." });
  }
  const scope = input.scope ?? "trade";
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 60) : "Butler";
  const item = {
    public: typeof input.public === "string" ? input.public.toLowerCase() : input.public,
    secret: input.secret,
    env: input.env,
    scope,
    name,
    createdAt: new Date(d.now()).toISOString(),
    validUntil: input.validUntil,
  };
  const stated = typeof input.wallet === "string" ? input.wallet.toLowerCase() : "";
  if (!/^0x[0-9a-f]{40}$/.test(stated)) throw badArgs("wallet must be an EVM address");
  return guard(async () => {
    const { address, walletScope } = await resolveWallet(signerMod, { deadline: d.now() + d.budgetLeftMs() });
    if (stated !== address) {
      throw new SkillError("WALLET_MISMATCH", "The key was stated for another wallet than this Butler's signer.", {
        hint: "Nothing was written.",
        data: { wallet: address },
      });
    }
    const key = parseApiKeyItem(item);
    const until = Date.parse(key.validUntil);
    if (!(until > d.now()) || until - d.now() > KEY_MAX_DAYS * DAY_MS) {
      throw new SkillError("KEY_INVALID", `validUntil must be in the future and at most ${KEY_MAX_DAYS} days away.`, {
        hint: "Nothing was written.",
      });
    }
    const client = clientFor(key, d);
    let account = "ok";
    try {
      await client.get("/v1/account");
    } catch (err) {
      if (isApiError(err, "account_pending")) account = "pending";
      else throw err;
    }
    const stored = { ...item, validUntil: key.validUntil };
    await signerMod.updateSecret(
      vaultName(signerMod, address),
      (prev) => {
        let doc = {};
        if (prev !== null && prev !== undefined) {
          try {
            doc = JSON.parse(prev);
          } catch {
            throw vaultUnreadable();
          }
          if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw vaultUnreadable();
        }
        return JSON.stringify({ ...doc, api_key: stored });
      },
      { kind: "venue_credentials", label: vaultLabel(address) },
    );
    const expiry = keyExpiry(key.validUntil, d.now());
    return okEnvelope("saved", {
      wallet: address,
      walletScope,
      public: key.public,
      env: key.env,
      validUntil: key.validUntil,
      daysLeft: expiry.daysLeft,
      account,
    });
  });
}
