import { createHash, createPrivateKey, createPublicKey, randomUUID, sign as edSign } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

export const SCRIPT_BUDGET_MS = 110_000;
export const BUDGET_MARGIN_MS = 8_000;
export const SCRIPT_STARTED_AT = Date.now();
export const DAY_MS = 86_400_000;
export const VAULT_LABEL = "variational";
export const KEY_EXPIRING_DAYS = 30;
export const KEY_ROTATE_DAYS = 7;
export const MAX_LEVERAGE = 5;
export const DEFAULT_KEY_ENV = "testnet";
export const KEY_DAYS_MAX = 180;

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;
const DIGEST_RE = /^0x[0-9a-f]{64}$/i;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/;

export function budgetLeftMs(now = Date.now(), startedAt = SCRIPT_STARTED_AT) {
  return Math.max(0, startedAt + SCRIPT_BUDGET_MS - BUDGET_MARGIN_MS - now);
}

export class SkillError extends Error {
  constructor(code, message, { hint = null, status = "error", data = null } = {}) {
    super(message);
    this.name = "SkillError";
    this.code = code;
    this.hint = hint;
    this.status = status;
    this.data = data;
  }
}

export function okEnvelope(status, data = null) {
  return { ok: true, status, data, error: null };
}

export function errorEnvelope(code, message, { hint = null, status = "error", data = null } = {}) {
  return { ok: false, status, data, error: { code, message, hint } };
}

export function toJson(obj) {
  return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

export function normalizeCode(code) {
  return String(code)
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

const DECLINED = new Set(["APPROVAL_REJECTED", "APPROVAL_EXPIRED", "OWNER_DECLINED"]);

export function envelopeFromError(err) {
  if (err instanceof SkillError) {
    return errorEnvelope(err.code, err.message, { hint: err.hint, status: err.status, data: err.data });
  }
  if (err && err.name === "VaultError") {
    return errorEnvelope("VAULT_UNAVAILABLE", "The Butler's vault could not be used right now.", {
      hint: "Retry once in a minute; if it still fails, use the `acp site variational` steps.",
      data: { vaultCode: typeof err.code === "string" ? err.code : null },
    });
  }
  if (err && typeof err.code === "string" && err.code.trim()) {
    const raw = normalizeCode(err.code);
    const code = raw === "IDEMPOTENCY_KEY_REUSED" ? "KEY_REUSED" : raw;
    if (DECLINED.has(code)) {
      return errorEnvelope("OWNER_DECLINED", "The owner declined or let the card expire.", {
        hint: "Nothing happened. Ask before trying again; a new attempt needs a new --idempotency-key.",
        data: { signerCode: code },
      });
    }
    return errorEnvelope(code, String(err.message ?? code).slice(0, 300), { hint: err.hint ?? null });
  }
  return errorEnvelope("UNEXPECTED", String(err?.message ?? err).slice(0, 300), {
    hint: "Unexpected failure. Run status.mjs and account.mjs before retrying anything that trades.",
  });
}

let runIdempotencyKey = null;

export async function runScript(main) {
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  console.log = (...a) => console.error(...a);
  console.info = (...a) => console.error(...a);
  let envelope;
  try {
    envelope = await main();
  } catch (err) {
    envelope = envelopeFromError(err);
    if (process.env.SKILL_DEBUG) console.error(err);
  }
  if (runIdempotencyKey && envelope.idempotencyKey === undefined) {
    envelope = { ...envelope, idempotencyKey: runIdempotencyKey };
  }
  stdoutWrite(toJson(envelope) + "\n");
  process.exitCode = envelope.ok ? 0 : envelope.error?.code === "BAD_ARGS" ? 2 : 1;
}

export function badArgs(message) {
  return new SkillError("BAD_ARGS", message, { hint: "Check the command in references/api.md." });
}

export function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== "string" || !tok.startsWith("--")) throw badArgs("unexpected positional argument");
    let name = tok.slice(2);
    let value;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const def = Object.hasOwn(spec, name) ? spec[name] : null;
    if (!def) throw badArgs(/^[a-z][a-z-]{0,30}$/.test(name) ? `unknown option --${name}` : "unknown option");
    if (out[name] !== undefined) throw badArgs(`--${name} given twice`);
    if (def.type === "boolean") {
      if (value !== undefined) {
        if (value !== "true" && value !== "false") throw badArgs(`--${name} takes no value`);
        out[name] = value === "true";
      } else {
        out[name] = true;
      }
      continue;
    }
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw badArgs(`--${name} needs a value`);
      i++;
    }
    out[name] = value;
  }
  for (const [name, def] of Object.entries(spec)) {
    if (def.type === "boolean" && out[name] === undefined) out[name] = false;
    if (def.required && out[name] === undefined) throw badArgs(`--${name} is required`);
  }
  return out;
}

export function idempotencyKeyFrom(args, script, { isDev = false } = {}) {
  const given = args["idempotency-key"];
  if (given !== undefined) {
    if (!IDEMPOTENCY_KEY_RE.test(given)) throw badArgs("--idempotency-key must be 1-120 chars of [A-Za-z0-9:_.-]");
    runIdempotencyKey = given;
    return given;
  }
  if (!isDev) {
    throw new SkillError("IDEMPOTENCY_KEY_REQUIRED", `${script} trades: --idempotency-key is required.`, {
      hint: "Pass the errand key plus the step, e.g. --idempotency-key var:eth:long:50usd:20261202-1244:open.",
    });
  }
  runIdempotencyKey = `bv-${script}-${randomUUID()}`;
  return runIdempotencyKey;
}

export function clientOrderId(key, leg) {
  return "bv-" + createHash("sha256").update(`${key}|${leg}`).digest("hex").slice(0, 32);
}

export async function loadSigner(env = process.env) {
  const path = env.BEVO_SIGNER;
  if (!path) {
    throw new SkillError("SIGNER_NOT_CONFIGURED", "BEVO_SIGNER is not set.", {
      hint: "The container sets BEVO_SIGNER; locally export BEVO_SIGNER=<abs path>/dev/local-signer.mjs.",
    });
  }
  if (!isAbsolute(path)) {
    throw new SkillError("SIGNER_NOT_CONFIGURED", "BEVO_SIGNER must be an absolute path.");
  }
  let mod;
  try {
    mod = await import(pathToFileURL(path).href);
  } catch {
    throw new SkillError("SIGNER_NOT_CONFIGURED", "BEVO_SIGNER could not be loaded.");
  }
  return checkSigner(mod);
}

export function checkSigner(mod) {
  const needs = ["mainSigner", "getSecret", "updateSecret", "venueCredentialName"];
  if (typeof mod?.mainSigner !== "function") {
    throw new SkillError("SIGNER_NOT_CONFIGURED", "BEVO_SIGNER module does not export mainSigner.");
  }
  if (mod.SESSION_WALLET_DEFAULT !== true || needs.some((n) => typeof mod[n] !== "function")) {
    throw new SkillError("SIGNER_OUTDATED", "BEVO_SIGNER is an older signer without the vault helpers.", {
      hint: "The container must be redeployed onto the current image; until then use the `acp site variational` steps.",
    });
  }
  return mod;
}

export async function resolveWallet(signerMod, { idempotencyKey, deadline, allowPinned = false } = {}) {
  if (allowPinned === true && typeof signerMod.pinnedWallet === "function") {
    const pin = await signerMod.pinnedWallet();
    if (pin) {
      const address = typeof pin.address === "string" ? pin.address.toLowerCase() : "";
      if (!/^0x[0-9a-f]{40}$/.test(address)) {
        throw new SkillError("SIGNER_NOT_CONFIGURED", "The signer named no wallet.");
      }
      return { address, walletScope: "duty", approval: null };
    }
  }
  const opts = {};
  if (idempotencyKey) opts.idempotencyKey = idempotencyKey;
  if (Number.isFinite(deadline)) opts.deadline = deadline;
  const signer = await signerMod.mainSigner(opts);
  const address = typeof signer?.address === "string" ? signer.address.toLowerCase() : "";
  if (!/^0x[0-9a-f]{40}$/.test(address)) {
    throw new SkillError("SIGNER_NOT_CONFIGURED", "The signer named no wallet.");
  }
  return { address, walletScope: signer.walletScope ?? null, approval: signer.approval ?? null };
}

export const DUTY_SESSION_RE = /^agent:main:bevo:duty:[0-9a-f-]{36}$/i;

export function inDutySession(env = process.env) {
  return DUTY_SESSION_RE.test(String(env?.BEVO_SESSION_ID ?? "").trim());
}

export function dutyTradeRefusal({ inDuty, walletScope, approval, exit }) {
  if (!inDuty) return null;
  if (walletScope !== "duty") {
    return new SkillError("DUTY_WALLET_REQUIRED", "A duty trades on Variational only from its own wallet, and this one runs on the main wallet.", {
      hint: "Nothing was sent. Tell the owner: a Variational duty needs its own wallet (the variational-open template sets one up).",
    });
  }
  if (!exit && approval !== "auto") {
    return new SkillError("DUTY_NOT_HANDS_FREE", "This duty is not live with auto-execute, so on Variational it only closes and cancels.", {
      hint: "Nothing was sent. The owner turns on auto-execute for the duty, or resumes it, first.",
    });
  }
  return null;
}

export function vaultName(signerMod, wallet) {
  const name = signerMod.venueCredentialName(VAULT_LABEL, wallet);
  if (typeof name !== "string") throw new SkillError("SIGNER_NOT_CONFIGURED", "No vault name for this wallet.");
  return name;
}

export function shortWallet(wallet) {
  return `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
}

export function vaultLabel(wallet) {
  return `Variational · ${shortWallet(wallet)}`;
}

function keyInvalid(message) {
  return new SkillError("KEY_INVALID", message, {
    status: "needs_key",
    hint: "The saved trading key is unusable: use the `acp site variational` steps and tell the owner the key needs replacing. Never ask for a key or accept one pasted.",
  });
}

export function publicKeyOfSeed(seedHex) {
  const seed = Buffer.from(seedHex.slice(2), "hex");
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const pub = "0x" + createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { priv, pub };
}

export function parseApiKeyItem(item) {
  let obj = item;
  if (typeof item === "string") {
    try {
      obj = JSON.parse(item);
    } catch {
      throw keyInvalid("The saved trading key is not readable.");
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw keyInvalid("The saved trading key is not readable.");
  const pub = typeof obj.public === "string" ? obj.public : "";
  const secret = typeof obj.secret === "string" ? obj.secret : "";
  if (!HEX32_RE.test(pub)) throw keyInvalid("The saved trading key has no valid public key.");
  if (!HEX32_RE.test(secret)) throw keyInvalid("The saved trading key has no valid private seed.");
  if (obj.env !== "testnet" && obj.env !== "prod") throw keyInvalid("The saved trading key names no known environment.");
  if (obj.scope !== "trade" && obj.scope !== "read") throw keyInvalid("The saved trading key names no known scope.");
  const until = typeof obj.validUntil === "string" ? Date.parse(obj.validUntil) : NaN;
  if (!Number.isFinite(until)) throw keyInvalid("The saved trading key has no valid expiry.");
  let derived;
  try {
    derived = publicKeyOfSeed(secret);
  } catch {
    throw keyInvalid("The saved trading key's private seed is unusable.");
  }
  if (derived.pub !== pub.toLowerCase()) throw keyInvalid("The saved trading key's public and private halves do not match.");
  const fields = {
    public: pub.toLowerCase(),
    env: obj.env,
    scope: obj.scope,
    name: typeof obj.name === "string" ? obj.name.slice(0, 60) : null,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : null,
    validUntil: new Date(until).toISOString(),
  };
  return keyHandle(fields, derived.priv);
}

function keyHandle(fields, priv) {
  return Object.freeze({
    ...fields,
    sign(text) {
      return "0x" + edSign(null, Buffer.from(String(text), "utf8"), priv).toString("hex");
    },
    signDigest(digest) {
      if (typeof digest !== "string" || !DIGEST_RE.test(digest)) {
        throw new SkillError("DIGEST_INVALID", "Only a 32-byte hex digest is signed.", { hint: "Nothing was signed." });
      }
      return "0x" + edSign(null, Buffer.from(digest.slice(2), "hex"), priv).toString("hex");
    },
    toJSON() {
      return { ...fields };
    },
  });
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function pendingUnreadable() {
  return new SkillError("VAULT_ITEM_UNREADABLE", "The key being made for Variational is not readable in the vault.", {
    hint: "Nothing was filed. Tell the owner the vault item needs repair; never ask for a key or accept one pasted.",
  });
}

export function parsePendingKey(item) {
  if (!isPlainObject(item)) throw pendingUnreadable();
  const pub = typeof item.public === "string" ? item.public.toLowerCase() : "";
  const secret = typeof item.secret === "string" ? item.secret : "";
  if (!HEX32_RE.test(pub) || !HEX32_RE.test(secret)) throw pendingUnreadable();
  if (item.env !== "testnet" && item.env !== "prod") throw pendingUnreadable();
  if (!Number.isInteger(item.days) || item.days < 1 || item.days > KEY_DAYS_MAX) throw pendingUnreadable();
  for (const k of ["siteKey", "finishKey"]) {
    if (typeof item[k] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(item[k])) throw pendingUnreadable();
  }
  if (item.stage !== "filed" && item.stage !== "signed") throw pendingUnreadable();
  const fields = {
    public: pub,
    env: item.env,
    days: item.days,
    siteKey: item.siteKey,
    finishKey: item.finishKey,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : null,
    stage: item.stage,
    digest: null,
    expiresAtMs: null,
  };
  if (item.stage === "signed") {
    if (typeof item.digest !== "string" || !DIGEST_RE.test(item.digest)) throw pendingUnreadable();
    if (!Number.isSafeInteger(item.expiresAtMs)) throw pendingUnreadable();
    fields.digest = item.digest.toLowerCase();
    fields.expiresAtMs = item.expiresAtMs;
  }
  let derived;
  try {
    derived = publicKeyOfSeed(secret);
  } catch {
    throw pendingUnreadable();
  }
  if (derived.pub !== pub) throw pendingUnreadable();
  return keyHandle(fields, derived.priv);
}

export function withPending(doc, pending) {
  return { ...doc, pending_key: pending };
}

export function dropPending(doc, pub) {
  if (!isPlainObject(doc?.pending_key) || String(doc.pending_key.public ?? "").toLowerCase() !== pub) return null;
  const { pending_key: _drop, ...rest } = doc;
  return rest;
}

export function adoptPending(doc, pub, apiKeyItem) {
  if (!isPlainObject(doc?.pending_key) || String(doc.pending_key.public ?? "").toLowerCase() !== pub) return null;
  const { pending_key: _drop, ...rest } = doc;
  const old = rest.api_key;
  const oldPub = isPlainObject(old) && typeof old.public === "string" ? old.public.toLowerCase() : "";
  const next = { ...rest, api_key: apiKeyItem };
  if (HEX32_RE.test(oldPub) && oldPub !== pub) {
    next.retired_key = { public: oldPub, env: old.env ?? null, validUntil: old.validUntil ?? null };
  }
  return next;
}

export function clearRetired(doc, pub) {
  const match = (v) => isPlainObject(v) && String(v.public ?? "").toLowerCase() === pub;
  if (!match(doc?.retired_key) && !match(doc?.pending_key)) return null;
  const next = { ...doc };
  if (match(next.retired_key)) delete next.retired_key;
  if (match(next.pending_key)) delete next.pending_key;
  return next;
}

export async function readVaultDoc(signerMod, wallet) {
  let got;
  try {
    got = await signerMod.getSecret(vaultName(signerMod, wallet));
  } catch (err) {
    if (err?.name === "VaultError" && err.code === "no_vault") return { state: "none", vaultState: "no_vault" };
    if (err?.name === "VaultError") {
      throw new SkillError("VAULT_UNAVAILABLE", "The Butler's vault could not be read right now.", {
        hint: "Retry once in a minute; if it still fails, use the `acp site variational` steps.",
        data: { vaultCode: typeof err.code === "string" ? err.code : null },
      });
    }
    throw err;
  }
  if (got?.status === "pending") return { state: "none", vaultState: "pending" };
  if (got?.status !== "ok") return { state: "none", vaultState: "not_found" };
  try {
    return { state: "ok", value: JSON.parse(got.value) };
  } catch {
    return { state: "unreadable" };
  }
}

export function apiKeyFromDoc(read) {
  if (read.state === "none") return read;
  if (read.state === "unreadable") throw keyInvalid("The vault item for Variational is not readable.");
  const value = read.value;
  if (!value || typeof value !== "object" || value.api_key === undefined || value.api_key === null) {
    return { state: "none", vaultState: "not_found" };
  }
  return { state: "ok", key: parseApiKeyItem(value.api_key) };
}

export async function readApiKey(signerMod, wallet) {
  return apiKeyFromDoc(await readVaultDoc(signerMod, wallet));
}

export function keyExpiry(validUntilIso, nowMs = Date.now()) {
  const until = Date.parse(validUntilIso);
  const leftMs = until - nowMs;
  const daysLeft = Math.floor(leftMs / DAY_MS);
  let state = "ok";
  if (!(leftMs > 0)) state = "expired";
  else if (leftMs <= KEY_ROTATE_DAYS * DAY_MS) state = "rotate";
  else if (leftMs <= KEY_EXPIRING_DAYS * DAY_MS) state = "expiring";
  return { daysLeft, state };
}

export function keyWarnings(expiry) {
  if (expiry.state === "expiring") return [{ code: "KEY_EXPIRING", daysLeft: expiry.daysLeft }];
  if (expiry.state === "rotate") return [{ code: "KEY_ROTATE_NEEDED", daysLeft: expiry.daysLeft }];
  return [];
}

export function noKeyError(vaultState = null) {
  return new SkillError("NO_KEY", "There is no Variational trading key for this wallet.", {
    status: "needs_key",
    hint: "no trading key for this wallet: use the `acp site variational` steps or offer key_create.mjs; never ask for a key or accept one pasted",
    data: { vaultState },
  });
}

export function requireUsableKey(read, { needTrade = false, now = Date.now() } = {}) {
  if (!read || read.state !== "ok") throw noKeyError(read?.vaultState ?? null);
  const key = read.key;
  const expiry = keyExpiry(key.validUntil, now);
  if (expiry.state === "expired") {
    throw new SkillError("KEY_EXPIRED", "The Variational trading key has expired.", {
      status: "needs_key",
      hint: "Nothing was sent. Offer to run key_create.mjs --rotate (one owner card), or use the `acp site variational` steps; never ask for a key or accept one pasted.",
      data: { validUntil: key.validUntil },
    });
  }
  if (needTrade && key.scope !== "trade") {
    throw new SkillError("KEY_SCOPE_READ", "The Variational key can only read, not trade.", {
      hint: "Nothing was sent. Use the `acp site variational` card for this act.",
    });
  }
  return key;
}

const SCALE = 10n ** 18n;
const DEC_RE = /^-?\d+(\.\d+)?$/;

export function isDecimal(value) {
  return typeof value === "string" && DEC_RE.test(value.trim());
}

export function toUnits(value) {
  const s = String(value).trim();
  if (!DEC_RE.test(s)) throw new SkillError("BAD_ARGS", `not a decimal number: ${s.slice(0, 30)}`);
  const neg = s.startsWith("-");
  const [int, frac = ""] = (neg ? s.slice(1) : s).split(".");
  const units = BigInt(int) * SCALE + BigInt((frac + "0".repeat(18)).slice(0, 18) || "0");
  return neg ? -units : units;
}

export function fromUnits(units) {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const int = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(18, "0").replace(/0+$/, "");
  const s = frac ? `${int}.${frac}` : `${int}`;
  return neg && s !== "0" ? `-${s}` : s;
}

export function cmpDec(a, b) {
  const x = toUnits(a);
  const y = toUnits(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function absDec(a) {
  const x = toUnits(a);
  return fromUnits(x < 0n ? -x : x);
}

export function negDec(a) {
  return fromUnits(-toUnits(a));
}

export function addDec(a, b) {
  return fromUnits(toUnits(a) + toUnits(b));
}

export function mulDec(a, b) {
  return fromUnits((toUnits(a) * toUnits(b)) / SCALE);
}

export function divDec(a, b) {
  const y = toUnits(b);
  if (y === 0n) throw new SkillError("VENUE_DOWN", "Variational gave a zero price.");
  return fromUnits((toUnits(a) * SCALE) / y);
}

export function floorToStep(value, step) {
  const s = toUnits(step);
  if (s <= 0n) throw new SkillError("MARKET_CLOSED", "Variational gave no size step for this market.");
  const v = toUnits(value);
  const abs = v < 0n ? -v : v;
  return fromUnits((abs / s) * s);
}

export function signOf(value) {
  const x = toUnits(value);
  return x > 0n ? 1 : x < 0n ? -1 : 0;
}

export function toApiSymbol(market) {
  const m = String(market ?? "").trim().toUpperCase();
  const base = m.endsWith("-PERP") ? m.slice(0, -5) : m;
  if (!/^[A-Z0-9][A-Z0-9._-]{0,19}$/.test(base)) throw badArgs("--market must be a market symbol such as BTC");
  return `${base}-PERP`;
}

export function assetOfInstrument(instr) {
  const u = instr?.underlying;
  if (typeof u !== "string" || !/^[A-Z0-9]+$/.test(u)) return null;
  return instr.symbol === `${u}-PERP` ? u : null;
}
