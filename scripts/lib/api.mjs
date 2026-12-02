import { createHash } from "node:crypto";
import { SkillError } from "./common.mjs";

export const API_URLS = Object.freeze({
  prod: "https://api.omni.variational.io",
  testnet: "https://api.omni.testnet.variational.io",
});

export const SIGNING_PREFIX = "variational-omni-api/v1";

export function bodyText(body) {
  return body === undefined || body === null ? "" : JSON.stringify(body);
}

export function pathWithQuery(path, query) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null) continue;
    params.append(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function signedString({ env, publicKey, timestampMs, method, pathWithQuery: pq, bodyText: text }) {
  const hash = createHash("sha256").update(Buffer.from(text ?? "", "utf8")).digest("hex");
  return [SIGNING_PREFIX, env, publicKey, String(timestampMs), method.toUpperCase(), pq, hash].join("\n");
}

export function signRequest(key, { method, path, query, body, timestampMs }) {
  const m = method.toUpperCase();
  const pq = pathWithQuery(path, query);
  const text = bodyText(body);
  const base = API_URLS[key.env];
  if (!base) throw new SkillError("KEY_INVALID", "The saved trading key names no known environment.");
  const signature = key.sign(signedString({ env: key.env, publicKey: key.public, timestampMs, method: m, pathWithQuery: pq, bodyText: text }));
  const headers = {
    "x-variational-key": key.public,
    "x-request-timestamp-ms": String(timestampMs),
    "x-variational-signature": signature,
  };
  const init = { method: m, headers };
  if (text !== "") {
    headers["content-type"] = "application/json";
    init.body = text;
  }
  return { url: base + pq, init };
}

export class ApiError extends Error {
  constructor({ status = 0, errorCode = null, message = "", retryAfterMs = null, serverTimeMs = null, order, fields = null, requestId = null } = {}) {
    super(message || errorCode || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.retryAfterMs = retryAfterMs;
    this.serverTimeMs = serverTimeMs;
    this.order = order;
    this.fields = fields;
    this.requestId = requestId;
  }
}

function headerOf(res, name) {
  try {
    return res?.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

export function apiErrorFrom(status, json, res = null) {
  const body = json && typeof json === "object" ? json : {};
  return new ApiError({
    status,
    errorCode: typeof body.error_code === "string" ? body.error_code : null,
    message: typeof body.error_message === "string" ? body.error_message : "",
    retryAfterMs: Number.isFinite(body.retry_after_ms) ? body.retry_after_ms : null,
    serverTimeMs: Number.isFinite(body.server_time_ms) ? body.server_time_ms : null,
    order: Object.hasOwn(body, "order") ? body.order : undefined,
    fields: Array.isArray(body.error_fields) ? body.error_fields : null,
    requestId: typeof body.request_id === "string" ? body.request_id : headerOf(res, "x-request-id"),
  });
}

const GET_RETRY_CODES = new Set(["rate_limited", "overloaded", "request_timeout"]);
const GET_RETRY_MAX_WAIT_MS = 5000;
const UNKNOWN_KEY_WAIT_MS = 2000;

export function createClient({ key, fetch: fetchFn = globalThis.fetch, now = Date.now, sleep, budgetLeftMs = () => Infinity }) {
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let offsetMs = 0;

  async function request(method, path, { query, body } = {}) {
    let resynced = false;
    let keyRetried = false;
    let transientRetried = false;
    for (;;) {
      const { url, init } = signRequest(key, { method, path, query, body, timestampMs: Math.round(now() + offsetMs) });
      let res;
      try {
        res = await fetchFn(url, init);
      } catch {
        if (method === "GET") {
          if (!transientRetried && budgetLeftMs() > 1000 + 15_000) {
            transientRetried = true;
            await wait(1000);
            continue;
          }
          throw new ApiError({ status: 0, errorCode: "network_error", message: "Variational could not be reached." });
        }
        throw new ApiError({ status: 0, errorCode: "outcome_unknown", message: "The connection failed after the request went out." });
      }
      let text = "";
      try {
        text = await res.text();
      } catch {
        text = "";
      }
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (res.status >= 200 && res.status < 300) return json;
      const err = apiErrorFrom(res.status, json, res);
      if (err.errorCode === "timestamp_out_of_window" && err.serverTimeMs !== null && !resynced) {
        resynced = true;
        offsetMs = err.serverTimeMs - now();
        continue;
      }
      if (err.errorCode === "unknown_key" && !keyRetried && budgetLeftMs() > UNKNOWN_KEY_WAIT_MS + 15_000) {
        keyRetried = true;
        await wait(UNKNOWN_KEY_WAIT_MS);
        continue;
      }
      if (method === "GET" && GET_RETRY_CODES.has(err.errorCode) && !transientRetried) {
        const ms = err.retryAfterMs ?? 1000;
        if (ms <= GET_RETRY_MAX_WAIT_MS && budgetLeftMs() > ms + 15_000) {
          transientRetried = true;
          await wait(ms);
          continue;
        }
      }
      if (method !== "GET" && res.status >= 500 && (!err.errorCode || err.errorCode === "internal_error")) {
        throw new ApiError({ status: res.status, errorCode: "outcome_unknown", message: "Variational did not say whether the request went through.", requestId: err.requestId });
      }
      throw err;
    }
  }

  return {
    get: (path, query) => request("GET", path, { query }),
    post: (path, body) => request("POST", path, { body }),
    del: (path, query) => request("DELETE", path, { query }),
  };
}

const CODE_MAP = {
  missing_credentials: "KEY_INVALID",
  malformed_credentials: "KEY_INVALID",
  invalid_signature: "KEY_INVALID",
  unknown_key: "KEY_INVALID",
  key_revoked: "KEY_EXPIRED",
  key_expired: "KEY_EXPIRED",
  insufficient_scope: "KEY_SCOPE_READ",
  account_pending: "ACCOUNT_PENDING",
  account_not_found: "NO_ACCOUNT",
  unknown_symbol: "MARKET_UNKNOWN",
  instrument_not_supported: "MARKET_UNKNOWN",
  instrument_not_permitted: "MARKET_UNKNOWN",
  market_not_trading: "MARKET_CLOSED",
  market_status_unavailable: "MARKET_CLOSED",
  below_min_notional: "SIZE_TOO_SMALL",
  above_max_notional: "SIZE_TOO_BIG",
  size_exceeds_liquidity: "SIZE_TOO_BIG",
  market_limit_exceeded: "SIZE_TOO_BIG",
  invalid_size_increment: "SIZE_INVALID",
  invalid_price_increment: "PRICE_INVALID",
  invalid_trigger_price: "TRIGGER_INVALID",
  reduce_only_required: "NO_POSITION",
  reduce_only_wrong_side: "NO_POSITION",
  reduce_only_exceeds_position: "NO_POSITION",
  no_position_to_reduce: "NO_POSITION",
  order_not_found: "ORDER_NOT_FOUND",
  order_filled: "ORDER_FILLED",
  order_queued: "ORDER_QUEUED",
  conflicting_order: "ORDER_CONFLICT",
  too_many_orders: "ORDER_CONFLICT",
  rate_limited: "RATE_LIMITED",
  banned: "BANNED",
  overloaded: "VENUE_DOWN",
  service_unavailable: "VENUE_DOWN",
  internal_error: "VENUE_DOWN",
  request_timeout: "VENUE_DOWN",
  risk_check_unavailable: "VENUE_DOWN",
  quote_unavailable: "VENUE_DOWN",
  network_error: "VENUE_DOWN",
  outcome_unknown: "ORDER_UNKNOWN",
};

const HINTS = {
  KEY_INVALID: "Variational refused the saved key. Use the `acp site variational` steps; tell the owner the key needs replacing. Never ask for a key or accept one pasted.",
  KEY_EXPIRED: "The key is revoked or expired. Use the `acp site variational` steps; tell the owner the key needs replacing. Never ask for a key or accept one pasted.",
  KEY_SCOPE_READ: "The key can only read. Use the `acp site variational` card for this act.",
  ACCOUNT_PENDING: "Variational is still setting up this account. Say so and try again later.",
  NO_ACCOUNT: "Butler's wallet has no Variational account for this key. Say so; file nothing.",
  MARKET_UNKNOWN: "Variational does not list this market for the API. Say so; file nothing.",
  MARKET_CLOSED: "The market is not trading now. Say so; file nothing.",
  SIZE_TOO_SMALL: "Below Variational's smallest order. Say the smallest and ask.",
  SIZE_TOO_BIG: "Too big for Variational right now. Say so and ask for a smaller size.",
  SIZE_INVALID: "The size does not fit the market's size step. Read the market again and ask.",
  PRICE_INVALID: "The price has too many digits for this market. Ask for a rounder price.",
  TRIGGER_INVALID: "The trigger price is on the wrong side or out of range. Ask again.",
  NO_POSITION: "There is no position to reduce on that side. Read the account again.",
  ORDER_NOT_FOUND: "No such order. Read the orders again.",
  ORDER_FILLED: "The order already filled; nothing to cancel.",
  ORDER_QUEUED: "The order is executing and cannot be canceled now. Read the orders again in a minute.",
  ORDER_CONFLICT: "Another order is in the way. Read the orders and say what is there.",
  RATE_LIMITED: "Variational is rate-limiting. Wait a minute; never loop.",
  BANNED: "Variational blocked this key for now. Tell the owner; send nothing more.",
  VENUE_DOWN: "Variational is not answering right now. Try once later; never loop.",
  ORDER_UNKNOWN: "It may or may not have gone through. Run account.mjs and orders.mjs before anything else; never send it again.",
  API_REFUSED: "Variational refused the request. Relay the message; file nothing more.",
};

export function skillCodeOf(errorCode, httpStatus = 0) {
  if (errorCode && CODE_MAP[errorCode]) return CODE_MAP[errorCode];
  if (!errorCode && httpStatus >= 500) return "VENUE_DOWN";
  return "API_REFUSED";
}

export function skillErrorFromApi(err, extra = null) {
  const code = skillCodeOf(err.errorCode, err.status);
  const message = String(err.message || err.errorCode || `HTTP ${err.status}`).slice(0, 300);
  const data = { apiCode: err.errorCode ?? null, httpStatus: err.status ?? 0, ...(extra ?? {}) };
  if (err.fields) data.fields = err.fields;
  if (err.retryAfterMs !== null && err.retryAfterMs !== undefined) data.retryAfterMs = err.retryAfterMs;
  if (err.order) data.order = err.order;
  if (err.requestId) data.requestId = err.requestId;
  return new SkillError(code, message, { hint: HINTS[code] ?? null, status: code === "KEY_EXPIRED" ? "needs_key" : "error", data });
}

export function isApiError(err, code = null) {
  return err instanceof ApiError && (code === null || err.errorCode === code);
}
