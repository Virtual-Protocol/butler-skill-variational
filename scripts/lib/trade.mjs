import {
  SkillError,
  okEnvelope,
  parseArgs,
  badArgs,
  idempotencyKeyFrom,
  clientOrderId,
  toApiSymbol,
  assetOfInstrument,
  isDecimal,
  cmpDec,
  absDec,
  negDec,
  mulDec,
  divDec,
  floorToStep,
  signOf,
  MAX_LEVERAGE,
} from "./common.mjs";
import { isApiError } from "./api.mjs";
import { ensureMarketLeverage } from "./site.mjs";
import { withDeps, guard, openSession, compactPosition, compactOrder } from "./read.mjs";

export const DEFAULT_SLIPPAGE = "0.01";
export const MAX_SLIPPAGE = "0.05";
export const TPSL_SLIPPAGE = "0.03";
export const FILL_WAIT_MS = 12_000;
export const FILL_POLL_MS = 1000;
export const TPSL_NOTE = "fixed size; an add later is not covered";

const TRADE_FLAG = { "idempotency-key": { type: "string" } };

function decArg(raw, name, { positive = true } = {}) {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  if (!/^\d{1,16}(\.\d{1,12})?$/.test(s)) throw badArgs(`--${name} must be a plain decimal number with at most 12 decimals`);
  if (positive && cmpDec(s, "0") <= 0) throw badArgs(`--${name} must be greater than 0`);
  return s;
}

function leverageArg(raw) {
  const s = raw === undefined ? "1" : String(raw).trim();
  if (!/^[1-9]$/.test(s) || Number(s) > MAX_LEVERAGE) throw badArgs(`--leverage must be 1 to ${MAX_LEVERAGE}`);
  return s;
}

function sideArg(raw, { required = false } = {}) {
  if (raw === undefined) {
    if (required) throw badArgs("--side is required (long or short)");
    return "long";
  }
  const s = String(raw).trim().toLowerCase();
  if (s !== "long" && s !== "short") throw badArgs("--side must be long or short");
  return s;
}

function slippageArg(raw) {
  const s = decArg(raw ?? DEFAULT_SLIPPAGE, "slippage");
  if (cmpDec(s, MAX_SLIPPAGE) > 0) throw badArgs(`--slippage must be at most ${MAX_SLIPPAGE}`);
  return s;
}

const apiSide = (side) => (side === "long" ? "buy" : "sell");
const oppositeApiSide = (side) => (side === "long" ? "sell" : "buy");
const sideOfSize = (size) => (signOf(String(size ?? "0")) > 0 ? "long" : signOf(String(size ?? "0")) < 0 ? "short" : null);

async function startTrade(argv, spec, script, deps) {
  const args = parseArgs(argv, { ...spec, ...TRADE_FLAG });
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  const KEY = idempotencyKeyFrom(args, script, { isDev: signerMod.isDev === true });
  return { args, d, signerMod, KEY };
}

function ok(status, data, KEY) {
  return { ...okEnvelope(status, data), idempotencyKey: KEY };
}

async function instrumentOf(s, sym) {
  return s.client.get(`/v1/instruments/${encodeURIComponent(sym)}`);
}

async function positionOf(s, sym) {
  return s.client.get(`/v1/positions/${encodeURIComponent(sym)}`);
}

async function markOf(s, sym) {
  const t = await s.client.get(`/v1/tickers/${encodeURIComponent(sym)}`);
  const mark = t?.mark_price;
  if (!isDecimal(String(mark ?? "")) || cmpDec(String(mark), "0") <= 0) {
    throw new SkillError("VENUE_DOWN", "Variational has no price for this market right now.", {
      hint: "Nothing was sent. Try once later; never loop.",
    });
  }
  return String(mark);
}

function requireTradable(instr, { opening }) {
  if (instr?.status === "closed" || instr?.status === "halted") {
    throw new SkillError("MARKET_CLOSED", `${instr.symbol} is ${instr.status} now.`, {
      hint: "Nothing was sent. Say so; file nothing.",
      data: { nextOpenAt: instr.next_open_at ?? null },
    });
  }
  if (opening && instr?.close_only === true) {
    throw new SkillError("MARKET_CLOSE_ONLY", `${instr.symbol} only accepts orders that reduce a position now.`, {
      hint: "Nothing was sent. Say so; file nothing.",
    });
  }
  const asset = assetOfInstrument(instr);
  if (asset === null) {
    throw new SkillError("API_MARKET_UNSUPPORTED", "This market is not handled by the API scripts.", {
      hint: "Use the `acp site variational` steps for this market.",
    });
  }
  if (!isDecimal(String(instr?.size_step ?? ""))) {
    throw new SkillError("MARKET_CLOSED", `${instr.symbol} has no size step now (no price).`, {
      hint: "Nothing was sent. Say so; file nothing.",
    });
  }
  return asset;
}

export async function findByCid(s, cid) {
  let page;
  try {
    page = await s.client.get("/v1/orders", { client_order_id: cid });
  } catch (err) {
    if (isApiError(err, "order_not_found")) return null;
    throw err;
  }
  const list = Array.isArray(page?.results) ? page.results : [];
  return list.find((o) => o?.client_order_id === cid) ?? null;
}

function orderUnknown(cid) {
  return new SkillError("ORDER_UNKNOWN", "Variational did not say whether the order went through.", {
    hint: "Run account.mjs and orders.mjs before anything else; never send it again with a new key.",
    data: { clientOrderId: cid },
  });
}

export async function postOrder(s, body) {
  const cid = body.client_order_id;
  try {
    const res = await s.client.post("/v1/orders", body);
    const placed = Array.isArray(res?.placed) ? res.placed : [];
    if (!placed[0]) throw orderUnknown(cid);
    return { order: placed[0], placed, replayed: false };
  } catch (err) {
    if (isApiError(err, "duplicate_client_order_id")) {
      let order = err.order ?? null;
      if (!order) {
        try {
          order = await findByCid(s, cid);
        } catch {
          order = null;
        }
      }
      if (order) return { order, placed: null, replayed: true };
      throw orderUnknown(cid);
    }
    if (isApiError(err, "outcome_unknown")) {
      let order = null;
      try {
        order = await findByCid(s, cid);
      } catch {
        order = null;
      }
      if (order) return { order, placed: null, replayed: true };
      throw orderUnknown(cid);
    }
    throw err;
  }
}

export async function waitForFill(s, d, order) {
  let o = order;
  const until = d.now() + FILL_WAIT_MS;
  while (o?.status === "queued" && d.now() < until && d.budgetLeftMs() > 20_000) {
    await d.sleep(FILL_POLL_MS);
    try {
      o = (await s.client.get(`/v1/orders/${encodeURIComponent(o.order_id)}`)) ?? o;
    } catch {
      break;
    }
  }
  return o;
}

function rejected(order) {
  return new SkillError("ORDER_REJECTED", `Variational rejected the order${order?.reason ? ` (${order.reason})` : ""}.`, {
    hint: "Nothing filled. Relay the reason; ask before trying again with a new key.",
    data: { reason: order?.reason ?? null, detail: order?.detail ?? null, orderId: order?.order_id ?? null, clientOrderId: order?.client_order_id ?? null },
  });
}

function childIds(placed) {
  const out = {};
  for (const o of placed ?? []) {
    if (o?.type === "take_profit") out.tpOrderId = o.order_id;
    if (o?.type === "stop_loss") out.slOrderId = o.order_id;
  }
  return out;
}

function submitted(order, extra, KEY, warnings) {
  return ok("submitted", { ...extra, orderId: order.order_id, clientOrderId: order.client_order_id ?? null, orderStatus: order.status, warnings }, KEY);
}

function waitingEnvelope(lev, { market, leverage, KEY, warnings }) {
  const status = lev.siteStatus === "pending_approval" ? "pending_owner_approval" : "leverage_running";
  return ok(status, { step: "leverage", siteKey: lev.siteKey, siteStatus: lev.siteStatus, market, leverage, warnings }, KEY);
}

async function leverageStep(s, d, { sym, asset, leverage, KEY, position }) {
  if (position?.leverage !== null && position?.leverage !== undefined && isDecimal(String(position.leverage)) && cmpDec(String(position.leverage), leverage) === 0) {
    return { state: "skipped" };
  }
  const lev = await ensureMarketLeverage(
    { asset, leverage, key: `${KEY}:lev`, apiKey: s.key, wallet: s.wallet },
    { runCommand: d.runCommand, sleep: d.sleep, budgetLeftMs: d.budgetLeftMs },
  );
  if (lev.state === "waiting") return lev;
  const after = await positionOf(s, sym);
  if (after?.leverage !== null && after?.leverage !== undefined && cmpDec(String(after.leverage), leverage) !== 0) {
    throw new SkillError("LEVERAGE_NOT_SET", `Variational still shows ${after.leverage}x on ${asset}.`, {
      hint: "Nothing was ordered. Say so; run account.mjs --market before anything else.",
      data: { leverage, positionLeverage: after.leverage, site: lev.data },
    });
  }
  return lev;
}

function marginArg(raw) {
  if (raw === undefined) return undefined;
  const m = String(raw).trim().toLowerCase();
  if (m !== "cross" && m !== "isolated") throw badArgs("--margin must be cross or isolated");
  return m;
}

function marginStep({ instr, position, asked, asset, siteCommand }) {
  const modes = Array.isArray(instr?.margin_modes) ? instr.margin_modes : null;
  const held = sideOfSize(position?.size) !== null;
  const now = typeof position?.margin_mode === "string" ? position.margin_mode : null;
  const want = asked ?? (held && now ? now : modes && modes.length === 1 ? modes[0] : "cross");
  if (modes && !modes.includes(want)) {
    throw new SkillError("MARGIN_MODE_UNSUPPORTED", `${asset} trades on ${modes.join(" or ")} margin only on Variational.`, {
      hint: "Nothing was sent. Say so and ask; never pick the mode for them.",
      data: { marginModes: modes, wanted: want },
    });
  }
  if (now === want || (now === null && want === "cross") || (modes && modes.length === 1)) return want;
  if (held) {
    throw new SkillError("MARGIN_MODE_HELD", `The open ${asset} position is on ${now ?? "unknown"} margin; a position keeps its mode.`, {
      hint: "Nothing was sent. Say so; to change the mode they close it first.",
      data: { marketMode: now, wanted: want },
    });
  }
  throw new SkillError("MARGIN_MODE_SITE", `Variational has ${asset} on ${now ?? "unknown"} margin, and the API cannot switch it to ${want}.`, {
    hint: `Nothing was sent. File the card instead: \`acp site variational ${siteCommand} … --margin ${want}\`; it switches the market and places the order in one approval.`,
    data: { marketMode: now, wanted: want },
  });
}

function checkTpSl({ side, mark, tp, sl }) {
  const long = side === "long";
  if (tp !== undefined && (long ? cmpDec(tp, mark) <= 0 : cmpDec(tp, mark) >= 0)) {
    throw badArgs(`--tp must be ${long ? "above" : "below"} the mark price ${mark} for a ${side}`);
  }
  if (sl !== undefined && (long ? cmpDec(sl, mark) >= 0 : cmpDec(sl, mark) <= 0)) {
    throw badArgs(`--sl must be ${long ? "below" : "above"} the mark price ${mark} for a ${side}`);
  }
}

function sizeFor({ usd, size, price, step, minNotional }) {
  const raw = usd !== undefined ? divDec(usd, price) : size;
  const floored = floorToStep(raw, step);
  const notional = mulDec(floored, price);
  if (cmpDec(floored, "0") <= 0 || (isDecimal(String(minNotional ?? "")) && cmpDec(notional, String(minNotional)) < 0)) {
    throw new SkillError("SIZE_TOO_SMALL", `Below Variational's smallest order (${minNotional} USDC).`, {
      hint: "Nothing was sent. Say the smallest and ask; never pick a size for them.",
      data: { minNotional: minNotional ?? null, size: floored, notional, sizeStep: step },
    });
  }
  return { size: floored, notional };
}

async function finishFilled(s, d, { order, placed, sym, extra, KEY, leverage }) {
  const o = await waitForFill(s, d, order);
  if (o.status === "rejected" || o.status === "canceled") throw rejected(o);
  if (o.status !== "filled") return { envelope: submitted(o, extra, KEY, s.warnings) };
  const position = await positionOf(s, sym);
  const data = {
    ...extra,
    fillPrice: o.fill_price ?? null,
    orderId: o.order_id,
    clientOrderId: o.client_order_id ?? null,
    position: compactPosition(position),
    ...childIds(placed),
    warnings: s.warnings,
  };
  if (leverage !== undefined && position?.leverage !== null && position?.leverage !== undefined && cmpDec(String(position.leverage), leverage) !== 0) {
    throw new SkillError("LEVERAGE_MISMATCH", `It filled, but Variational shows ${position.leverage}x, not ${leverage}x.`, {
      hint: `it filled at ${position.leverage}x; tell the owner now, offer close.mjs, open nothing more`,
      data: { ...data, order: compactOrder(o) },
    });
  }
  return { order: o, position, data };
}

export async function openMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    {
      market: { type: "string", required: true },
      side: { type: "string" },
      usd: { type: "string" },
      size: { type: "string" },
      leverage: { type: "string" },
      tp: { type: "string" },
      sl: { type: "string" },
      slippage: { type: "string" },
      margin: { type: "string" },
    },
    "open",
    deps,
  );
  const sym = toApiSymbol(args.market);
  const side = sideArg(args.side);
  const margin = marginArg(args.margin);
  if ((args.usd === undefined) === (args.size === undefined)) throw badArgs("give exactly one of --usd or --size");
  const usd = decArg(args.usd, "usd");
  const size = decArg(args.size, "size");
  const leverage = leverageArg(args.leverage);
  const tp = decArg(args.tp, "tp");
  const sl = decArg(args.sl, "sl");
  const slippage = slippageArg(args.slippage);
  const cid = clientOrderId(KEY, "open");
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true });
    const instr = await instrumentOf(s, sym);
    const asset = requireTradable(instr, { opening: true });
    const extra = { market: asset, symbol: sym, side, leverage };
    let existing = await findByCid(s, cid);
    let placed = null;
    if (!existing) {
      const position = await positionOf(s, sym);
      const held = sideOfSize(position?.size);
      if (held && held !== side) {
        throw new SkillError("POSITION_CONFLICT", `There is an open ${held} on ${asset}.`, {
          hint: "Nothing was sent. Offer close.mjs or reverse.mjs instead.",
          data: { positionSize: position.size },
        });
      }
      marginStep({ instr, position, asked: margin, asset, siteCommand: "open" });
      const mark = await markOf(s, sym);
      const sized = sizeFor({ usd, size, price: mark, step: String(instr.size_step), minNotional: instr.min_notional });
      checkTpSl({ side, mark, tp, sl });
      const lev = await leverageStep(s, d, { sym, asset, leverage, KEY, position });
      if (lev.state === "waiting") return waitingEnvelope(lev, { market: asset, leverage, KEY, warnings: s.warnings });
      const body = {
        symbol: sym,
        side: apiSide(side),
        size: sized.size,
        max_slippage: slippage,
        type: "market",
        client_order_id: cid,
        reduce_only: false,
      };
      if (tp !== undefined) body.take_profit = { trigger_price: tp, trigger_by: "mark", max_slippage: TPSL_SLIPPAGE };
      if (sl !== undefined) body.stop_loss = { trigger_price: sl, trigger_by: "mark", max_slippage: TPSL_SLIPPAGE };
      const res = await postOrder(s, body);
      existing = res.order;
      placed = res.placed;
    }
    const out = await finishFilled(s, d, { order: existing, placed, sym, extra: { ...extra, size: existing.size ?? null }, KEY, leverage });
    if (out.envelope) return out.envelope;
    return ok("done", { ...out.data, size: out.order.size ?? null }, KEY);
  });
}

export async function closeMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    { market: { type: "string", required: true }, percent: { type: "string" }, size: { type: "string" }, slippage: { type: "string" } },
    "close",
    deps,
  );
  const sym = toApiSymbol(args.market);
  if (args.percent !== undefined && args.size !== undefined) throw badArgs("give --percent or --size, not both");
  let percent;
  if (args.percent !== undefined) {
    percent = decArg(args.percent, "percent");
    if (cmpDec(percent, "100") > 0) throw badArgs("--percent must be 1 to 100");
  }
  const size = decArg(args.size, "size");
  const slippage = slippageArg(args.slippage);
  const cid = clientOrderId(KEY, "close");
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true, exit: true });
    const instr = await instrumentOf(s, sym);
    const asset = requireTradable(instr, { opening: false });
    let existing = await findByCid(s, cid);
    let placed = null;
    let all = null;
    let side = null;
    if (!existing) {
      const position = await positionOf(s, sym);
      side = sideOfSize(position?.size);
      if (!side) throw new SkillError("NO_POSITION", `There is no open ${asset} position.`, { hint: "Nothing was sent. Read the account again." });
      const held = absDec(String(position.size));
      const step = String(instr.size_step);
      let target = held;
      if (percent !== undefined) target = floorToStep(divDec(mulDec(held, percent), "100"), step);
      else if (size !== undefined) target = floorToStep(size, step);
      if (cmpDec(target, "0") <= 0) {
        throw new SkillError("SIZE_TOO_SMALL", "That part is smaller than the market's size step.", {
          hint: "Nothing was sent. Ask for a bigger part or close all.",
          data: { sizeStep: step, positionSize: position.size },
        });
      }
      if (cmpDec(target, held) > 0) {
        throw new SkillError("SIZE_TOO_BIG", "That is more than the position holds.", {
          hint: "Nothing was sent. Offer to close all of it.",
          data: { positionSize: position.size },
        });
      }
      all = cmpDec(target, held) === 0;
      const res = await postOrder(s, {
        symbol: sym,
        side: oppositeApiSide(side),
        size: target,
        max_slippage: slippage,
        type: "market",
        client_order_id: cid,
        reduce_only: true,
      });
      existing = res.order;
      placed = res.placed;
    }
    const extra = { market: asset, symbol: sym, side: side ?? null, size: existing.size ?? null };
    const out = await finishFilled(s, d, { order: existing, placed, sym, extra, KEY });
    if (out.envelope) return out.envelope;
    const closedAll = sideOfSize(out.position?.size) === null;
    const data = { ...out.data, closedAll, requestedAll: all };
    if (closedAll) data.tpslCanceledByVenue = true;
    return ok("done", data, KEY);
  });
}

export async function reverseMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    { market: { type: "string", required: true }, slippage: { type: "string" } },
    "reverse",
    deps,
  );
  const sym = toApiSymbol(args.market);
  const slippage = slippageArg(args.slippage);
  const cid = clientOrderId(KEY, "reverse");
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true });
    const instr = await instrumentOf(s, sym);
    const asset = requireTradable(instr, { opening: true });
    let existing = await findByCid(s, cid);
    let before = null;
    if (!existing) {
      const position = await positionOf(s, sym);
      const side = sideOfSize(position?.size);
      if (!side) throw new SkillError("NO_POSITION", `There is no open ${asset} position to flip.`, { hint: "Nothing was sent. Read the account again." });
      before = String(position.size);
      const res = await postOrder(s, {
        symbol: sym,
        side: oppositeApiSide(side),
        size: mulDec(absDec(before), "2"),
        max_slippage: slippage,
        type: "market",
        client_order_id: cid,
        reduce_only: false,
      });
      existing = res.order;
    }
    const out = await finishFilled(s, d, { order: existing, placed: null, sym, extra: { market: asset, symbol: sym, size: existing.size ?? null }, KEY });
    if (out.envelope) return out.envelope;
    const page = await s.client.get("/v1/orders", { symbol: sym });
    const tpslLeft = (Array.isArray(page?.results) ? page.results : [])
      .filter((o) => (o?.type === "take_profit" || o?.type === "stop_loss") && o?.status === "untriggered")
      .map(compactOrder);
    const mirrored = before !== null && out.position?.size !== undefined ? cmpDec(String(out.position.size), negDec(before)) === 0 : null;
    return ok("done", { ...out.data, before, mirrored, tpslLeft }, KEY);
  });
}

export async function limitMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    {
      market: { type: "string", required: true },
      side: { type: "string", required: true },
      price: { type: "string", required: true },
      usd: { type: "string" },
      size: { type: "string" },
      leverage: { type: "string" },
      "reduce-only": { type: "boolean" },
      margin: { type: "string" },
    },
    "limit",
    deps,
  );
  const sym = toApiSymbol(args.market);
  const side = sideArg(args.side, { required: true });
  const margin = marginArg(args.margin);
  const price = decArg(args.price, "price");
  if ((args.usd === undefined) === (args.size === undefined)) throw badArgs("give exactly one of --usd or --size");
  const usd = decArg(args.usd, "usd");
  const size = decArg(args.size, "size");
  const reduceOnly = args["reduce-only"] === true;
  if (reduceOnly && margin !== undefined) throw badArgs("--margin is only for an order that opens; drop it with --reduce-only");
  const leverage = leverageArg(args.leverage);
  const cid = clientOrderId(KEY, "limit");
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true });
    const instr = await instrumentOf(s, sym);
    const asset = requireTradable(instr, { opening: !reduceOnly });
    const extra = { market: asset, symbol: sym, side, price, reduceOnly, leverage: reduceOnly ? null : leverage };
    let order = await findByCid(s, cid);
    if (!order) {
      const mark = await markOf(s, sym);
      if (side === "long" ? cmpDec(price, mark) >= 0 : cmpDec(price, mark) <= 0) {
        throw new SkillError("LIMIT_WOULD_FILL", `A ${side} limit at ${price} would fill now (mark ${mark}).`, {
          hint: "Nothing was sent. Offer open.mjs at the market instead, or a price on the other side of the mark.",
          data: { mark },
        });
      }
      const sized = sizeFor({ usd, size, price, step: String(instr.size_step), minNotional: instr.min_notional });
      if (!reduceOnly) {
        const position = await positionOf(s, sym);
        marginStep({ instr, position, asked: margin, asset, siteCommand: "limit" });
        const lev = await leverageStep(s, d, { sym, asset, leverage, KEY, position });
        if (lev.state === "waiting") return waitingEnvelope(lev, { market: asset, leverage, KEY, warnings: s.warnings });
      }
      const res = await postOrder(s, {
        symbol: sym,
        side: apiSide(side),
        size: sized.size,
        price,
        type: "limit",
        trigger_by: "mark",
        max_slippage: null,
        client_order_id: cid,
        reduce_only: reduceOnly,
      });
      order = res.order;
    }
    if (order.status === "rejected" || order.status === "canceled") throw rejected(order);
    const status = order.status === "filled" ? "done" : order.status === "open" ? "placed" : "submitted";
    return ok(status, { ...extra, size: order.size ?? null, orderId: order.order_id, clientOrderId: order.client_order_id ?? null, orderStatus: order.status, warnings: s.warnings }, KEY);
  });
}

export async function tpslMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    { market: { type: "string", required: true }, tp: { type: "string" }, sl: { type: "string" } },
    "tpsl",
    deps,
  );
  const sym = toApiSymbol(args.market);
  const tp = decArg(args.tp, "tp");
  const sl = decArg(args.sl, "sl");
  if (tp === undefined && sl === undefined) throw badArgs("give --tp, --sl or both");
  const legs = [];
  if (tp !== undefined) legs.push({ type: "take_profit", price: tp, cid: clientOrderId(KEY, "tp") });
  if (sl !== undefined) legs.push({ type: "stop_loss", price: sl, cid: clientOrderId(KEY, "sl") });
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true });
    const instr = await instrumentOf(s, sym);
    const asset = requireTradable(instr, { opening: false });
    const position = await positionOf(s, sym);
    const side = sideOfSize(position?.size);
    if (!side) throw new SkillError("NO_POSITION", `There is no open ${asset} position.`, { hint: "Nothing was sent. A TP/SL needs a position." });
    const mark = await markOf(s, sym);
    checkTpSl({ side, mark, tp, sl });
    const ours = new Set(legs.map((l) => l.cid));
    const page = await s.client.get("/v1/orders", { symbol: sym });
    const resting = (Array.isArray(page?.results) ? page.results : []).filter(
      (o) => legs.some((l) => l.type === o?.type) && (o?.status === "untriggered" || o?.status === "open") && !ours.has(o?.client_order_id),
    );
    const canceled = [];
    for (const o of resting) {
      const res = await s.client.del("/v1/orders", { order_id: o.order_id });
      if (res?.status !== "canceled") {
        throw new SkillError("ORDER_CONFLICT", "An old TP/SL could not be canceled; nothing new was placed.", {
          hint: "Read the orders and say what is there.",
          data: { orderId: o.order_id, status: res?.status ?? null, canceled },
        });
      }
      canceled.push(o.order_id);
    }
    const size = absDec(String(position.size));
    const out = {};
    for (const leg of legs) {
      let order = await findByCid(s, leg.cid);
      if (!order) {
        const res = await postOrder(s, {
          symbol: sym,
          side: oppositeApiSide(side),
          size,
          trigger_price: leg.price,
          trigger_by: "mark",
          max_slippage: TPSL_SLIPPAGE,
          type: leg.type,
          client_order_id: leg.cid,
        });
        order = res.order;
      }
      if (order.status === "rejected" || order.status === "canceled") throw rejected(order);
      out[leg.type === "take_profit" ? "tpOrderId" : "slOrderId"] = order.order_id;
    }
    return ok("placed", { market: asset, symbol: sym, side, size, tp: tp ?? null, sl: sl ?? null, ...out, canceled, note: TPSL_NOTE, warnings: s.warnings }, KEY);
  });
}

export async function cancelMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    { order: { type: "string" }, "client-order-id": { type: "string" }, market: { type: "string" }, all: { type: "boolean" } },
    "cancel",
    deps,
  );
  const modes = [args.order !== undefined, args["client-order-id"] !== undefined, args.market !== undefined, args.all === true].filter(Boolean).length;
  if (modes !== 1) throw badArgs("give exactly one of --order, --client-order-id, --market or --all");
  if (args.order !== undefined && !/^[0-9a-fA-F-]{8,64}$/.test(args.order)) throw badArgs("--order must be an order id");
  if (args["client-order-id"] !== undefined && !/^[A-Za-z0-9_:-]{1,36}$/.test(args["client-order-id"])) throw badArgs("--client-order-id must be 1-36 of [A-Za-z0-9_:-]");
  const sym = args.market !== undefined ? toApiSymbol(args.market) : undefined;
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true, exit: true });
    if (args.order !== undefined || args["client-order-id"] !== undefined) {
      const query = args.order !== undefined ? { order_id: args.order } : { client_order_id: args["client-order-id"] };
      let order;
      try {
        order = await s.client.del("/v1/orders", query);
      } catch (err) {
        if (!isApiError(err, "outcome_unknown")) throw err;
        try {
          order = args.order !== undefined ? await s.client.get(`/v1/orders/${encodeURIComponent(args.order)}`) : await findByCid(s, args["client-order-id"]);
        } catch {
          order = null;
        }
        if (order?.status !== "canceled") throw orderUnknown(args["client-order-id"] ?? null);
      }
      return ok("done", { canceled: [compactOrder(order)], warnings: s.warnings }, KEY);
    }
    const query = args.all === true ? { all: "true" } : { symbol: sym };
    let res;
    try {
      res = await s.client.del("/v1/orders/batch", query);
    } catch (err) {
      if (!isApiError(err, "outcome_unknown")) throw err;
      throw new SkillError("ORDER_UNKNOWN", "Variational did not say which orders were canceled.", {
        hint: "Run orders.mjs and say what is still there; never send it again blindly.",
      });
    }
    const list = Array.isArray(res?.canceled) ? res.canceled : [];
    return ok("done", { canceled: list.map(compactOrder), market: sym ?? null, all: args.all === true, warnings: s.warnings }, KEY);
  });
}

export async function leverageMain(argv, deps = {}) {
  const { args, d, signerMod, KEY } = await startTrade(
    argv,
    { market: { type: "string", required: true }, leverage: { type: "string", required: true } },
    "leverage",
    deps,
  );
  const sym = toApiSymbol(args.market);
  const leverage = leverageArg(args.leverage);
  return guard(async () => {
    const s = await openSession(d, signerMod, { idempotencyKey: KEY, needTrade: true });
    const instr = await instrumentOf(s, sym);
    const asset = assetOfInstrument(instr);
    if (asset === null) {
      throw new SkillError("API_MARKET_UNSUPPORTED", "This market is not handled by the API scripts.", {
        hint: "Use the `acp site variational` steps for this market.",
      });
    }
    const lev = await ensureMarketLeverage(
      { asset, leverage, key: `${KEY}:lev`, apiKey: s.key, wallet: s.wallet },
      { runCommand: d.runCommand, sleep: d.sleep, budgetLeftMs: d.budgetLeftMs },
    );
    if (lev.state === "waiting") return waitingEnvelope(lev, { market: asset, leverage, KEY, warnings: s.warnings });
    const position = await positionOf(s, sym);
    return ok("done", { ...lev.data, siteKey: `${KEY}:lev`, position: compactPosition(position), warnings: s.warnings }, KEY);
  });
}
