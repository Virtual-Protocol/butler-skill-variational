import {
  SkillError,
  okEnvelope,
  parseArgs,
  badArgs,
  idempotencyKeyFrom,
  resolveWallet,
  inDutySession,
  dutyTradeRefusal,
  readVaultDoc,
  isPlainObject,
  parseApiKeyItem,
  parsePendingKey,
  publicKeyOfSeed,
  requireUsableKey,
  keyExpiry,
  withPending,
  dropPending,
  adoptPending,
  clearRetired,
  vaultName,
  vaultLabel,
  DAY_MS,
  DEFAULT_KEY_ENV,
  KEY_DAYS_MAX,
} from "./common.mjs";
import { ApiError } from "./api.mjs";
import {
  WAITING,
  ACP_TIMEOUT_CAP_MS,
  ACP_TIMEOUT_RESERVE_MS,
  LEDGER_POLL_MS,
  LEDGER_STOP_LEFT_MS,
  fileSite,
  readSiteRequest,
  keyRefusalError,
} from "./site.mjs";
import { withDeps, guard, clientFor } from "./read.mjs";

export const APPROVAL_MAX_AHEAD_MS = 181 * DAY_MS;

const PUBLIC_RE = /^0x[0-9a-f]{64}$/;
const DIGEST_RE = /^0x[0-9a-f]{64}$/;
const EXISTS = "exists";
const GONE = "gone";
const ABSENT = "absent";

export const apiKeyName = (pub) => `butler-${pub.slice(2, 10)}`;

function ok(status, data, KEY) {
  return { ...okEnvelope(status, data), idempotencyKey: KEY };
}

function vaultFailed(err, hint) {
  return new SkillError("VAULT_UNAVAILABLE", "The Butler's vault could not be used right now.", {
    hint,
    data: { vaultCode: typeof err?.code === "string" ? err.code : null },
  });
}

function unreadableItem() {
  return new SkillError("VAULT_ITEM_UNREADABLE", "The Variational vault item is not readable; nothing was written.", {
    hint: "Nothing was filed. Tell the owner the vault item needs repair; never ask for a key or accept one pasted.",
  });
}

function docOf(value) {
  if (value === null || value === undefined) return {};
  let doc;
  try {
    doc = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    doc = null;
  }
  if (!isPlainObject(doc)) throw unreadableItem();
  return doc;
}

async function writeDoc(signerMod, wallet, change, hint) {
  try {
    return await signerMod.updateSecret(
      vaultName(signerMod, wallet),
      (prev) => {
        const next = change(docOf(prev));
        if (next === null || next === undefined) return undefined;
        return Object.keys(next).length === 0 ? null : JSON.stringify(next);
      },
      { kind: "venue_credentials", label: vaultLabel(wallet) },
    );
  } catch (err) {
    if (err?.name === "VaultError") throw vaultFailed(err, hint);
    throw err;
  }
}

async function loadDoc(signerMod, wallet) {
  const read = await readVaultDoc(signerMod, wallet);
  if (read.state === "none") {
    if (read.vaultState === "not_found" || read.vaultState === "pending") return {};
    throw new SkillError("VAULT_UNAVAILABLE", "This Butler's vault is not ready, so no key can be kept.", {
      hint: "Nothing was filed. Use the `acp site variational` steps; never ask for a key or accept one pasted.",
      data: { vaultState: read.vaultState },
    });
  }
  if (read.state !== "ok" || !isPlainObject(read.value)) throw unreadableItem();
  return read.value;
}

function activeKeyOf(doc, now) {
  if (doc.api_key === undefined || doc.api_key === null) return { key: null, usable: false, env: null };
  let key;
  try {
    key = parseApiKeyItem(doc.api_key);
  } catch {
    const env = doc.api_key?.env === "testnet" || doc.api_key?.env === "prod" ? doc.api_key.env : null;
    return { key: null, usable: false, env };
  }
  let usable = true;
  try {
    requireUsableKey({ state: "ok", key }, { needTrade: true, now });
  } catch {
    usable = false;
  }
  return { key, usable, env: key.env };
}

function waitingEnvelope(step, siteKey, siteStatus, KEY, extra = {}) {
  const status = siteStatus === "pending_approval" ? "pending_owner_approval" : "key_running";
  return ok(status, { step, siteKey, siteStatus, ...extra }, KEY);
}

function acpTimeout(d) {
  return Math.min(ACP_TIMEOUT_CAP_MS, d.budgetLeftMs() - ACP_TIMEOUT_RESERVE_MS);
}

async function followSite(siteKey, d, { file, code, unavailableCode }) {
  const read = () => readSiteRequest(siteKey, { runCommand: d.runCommand, code, unavailableCode });
  let view = await read();
  if (view === null) {
    const timeoutMs = acpTimeout(d);
    if (!(timeoutMs > 1000)) return { state: "waiting", siteStatus: "not_filed" };
    const refusal = await file(timeoutMs);
    if (refusal) return { state: "refused", refusal };
    view = await read();
  }
  for (;;) {
    const status = view === null ? "queued" : view.status;
    if (!WAITING.has(status)) return { state: "settled", view };
    if (d.budgetLeftMs() - LEDGER_POLL_MS <= LEDGER_STOP_LEFT_MS) return { state: "waiting", siteStatus: status };
    await d.sleep(LEDGER_POLL_MS);
    view = await read();
  }
}

async function probe(key, d) {
  try {
    await clientFor(key, d).get("/v1/account");
    return EXISTS;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.errorCode === "account_pending" || err.errorCode === "account_not_found") return EXISTS;
    if (err.errorCode === "key_revoked" || err.errorCode === "key_expired") return GONE;
    if (err.errorCode === "unknown_key") return ABSENT;
    throw err;
  }
}

function notDone(message, hint, data = null) {
  return new SkillError("KEY_CREATE_NOT_DONE", message, { hint, data });
}

const APPROVAL_FINISH_MAX_MS = 86_400_000;

const AGAIN_HINT = "No key was made. Ask before trying again; a new attempt needs a new --idempotency-key.";

export function approvalRefusal(view, { pub, wallet, env, now }) {
  const d = view?.data;
  if (!isPlainObject(d) || d.op !== "apikey" || String(d.public ?? "").toLowerCase() !== pub) {
    return notDone("The approved card was for another key.", AGAIN_HINT);
  }
  if (String(d.wallet ?? "").toLowerCase() !== wallet) {
    return new SkillError("WALLET_MISMATCH", "The key was approved for another wallet.", {
      hint: "No key was made. Tell the owner; file nothing more.",
      data: { siteWallet: d.wallet ?? null, wallet },
    });
  }
  if (d.env !== env) {
    return new SkillError("ENV_MISMATCH", `The key was approved on ${String(d.env).slice(0, 20)}, not ${env}.`, {
      hint: "No key was made. Tell the owner the server and the key point at different Variational networks.",
      data: { siteEnv: d.env ?? null, keyEnv: env },
    });
  }
  if (typeof d.digest !== "string" || !DIGEST_RE.test(d.digest.toLowerCase())) {
    return notDone("The approved card carried no usable digest.", AGAIN_HINT);
  }
  if (!Number.isSafeInteger(d.expiresAtMs) || !(d.expiresAtMs > now) || d.expiresAtMs > now + APPROVAL_MAX_AHEAD_MS) {
    return notDone("The approved card carried an unusable expiry.", AGAIN_HINT);
  }
  return null;
}

async function dropAndThrow(signerMod, wallet, pub, err) {
  await writeDoc(signerMod, wallet, (doc) => dropPending(doc, pub), "Retry once in a minute.");
  throw err;
}

async function adopt(ctx, pk, expiresAtMs) {
  const { d, signerMod, wallet, walletScope, KEY, seed } = ctx;
  const item = {
    public: pk.public,
    secret: seed,
    env: pk.env,
    scope: "trade",
    name: apiKeyName(pk.public),
    createdAt: new Date(d.now()).toISOString(),
    validUntil: new Date(expiresAtMs).toISOString(),
  };
  const key = parseApiKeyItem(item);
  let retired = null;
  let retiredEnv = null;
  await writeDoc(
    signerMod,
    wallet,
    (doc) => {
      const next = adoptPending(doc, pk.public, { ...item, validUntil: key.validUntil });
      if (next === null) {
        throw new SkillError("KEY_CREATE_UNKNOWN", "The key being made changed in the vault while it was saved.", {
          hint: "Run status.mjs, then key_create.mjs again with the same key.",
        });
      }
      retired = next.retired_key && next.retired_key.public !== doc.retired_key?.public ? next.retired_key.public : null;
      retiredEnv = retired && (next.retired_key.env === "testnet" || next.retired_key.env === "prod") ? next.retired_key.env : key.env;
      return next;
    },
    "The key exists on Variational but is not saved yet. Run the same command again with the same key.",
  );
  const expiry = keyExpiry(key.validUntil, d.now());
  const data = { wallet, walletScope, public: key.public, env: key.env, validUntil: key.validUntil, daysLeft: expiry.daysLeft };
  if (retired) {
    data.retiredKey = retired;
    if (walletScope === "duty") {
      const revokeKey = `${pk.siteKey.replace(/:key$/, "")}:revoke`;
      const timeoutMs = acpTimeout(d);
      if (timeoutMs > 1000) {
        const refusal = await fileSite("apikey-revoke", { public: retired, network: retiredEnv }, revokeKey, { runCommand: d.runCommand, timeoutMs });
        data.revoke = refusal ? { siteKey: revokeKey, filed: false, siteCode: refusal.code } : { siteKey: revokeKey, filed: true };
      } else {
        data.revoke = { siteKey: revokeKey, filed: false, siteCode: "BUDGET" };
      }
    }
  }
  return ok("saved", data, KEY);
}

async function resume(ctx, pk) {
  const { d, signerMod, wallet } = ctx;
  if (pk.stage === "signed") {
    const state = await probe(pk, d);
    if (state === EXISTS) return adopt(ctx, pk, pk.expiresAtMs);
    if (state === GONE) {
      await dropAndThrow(signerMod, wallet, pk.public, notDone("The new key was removed or ended before Butler saved it.", AGAIN_HINT));
    }
  }
  const card = await followSite(pk.siteKey, d, {
    code: "KEY_CREATE_UNKNOWN",
    unavailableCode: "KEY_CREATE_UNAVAILABLE",
    file: (timeoutMs) => fileSite("apikey", { public: pk.public, days: String(pk.days), network: pk.env }, pk.siteKey, { runCommand: d.runCommand, timeoutMs }),
  });
  if (card.state === "refused") await dropAndThrow(signerMod, wallet, pk.public, keyRefusalError(card.refusal, pk.siteKey, "create"));
  if (card.state === "waiting") return waitingEnvelope("key", pk.siteKey, card.siteStatus, ctx.KEY, { public: pk.public });
  const view = card.view;
  if (view.status === "rejected") {
    await dropAndThrow(
      signerMod,
      wallet,
      pk.public,
      new SkillError("OWNER_DECLINED", "The owner declined the key card.", { hint: AGAIN_HINT, data: { siteKey: pk.siteKey } }),
    );
  }
  if (view.status !== "done") {
    const summary = typeof view.summary === "string" ? view.summary.slice(0, 300) : null;
    await dropAndThrow(signerMod, wallet, pk.public, notDone(summary ?? "The key card did not go through.", AGAIN_HINT, { siteStatus: view.status, siteCode: view.code ?? null }));
  }
  const refusal = approvalRefusal(view, { pub: pk.public, wallet, env: pk.env, now: d.now() });
  if (refusal) await dropAndThrow(signerMod, wallet, pk.public, refusal);
  const digest = view.data.digest.toLowerCase();
  const expiresAtMs = view.data.expiresAtMs;
  if (pk.stage !== "signed" || pk.digest !== digest || pk.expiresAtMs !== expiresAtMs) {
    await writeDoc(
      signerMod,
      wallet,
      (doc) => {
        if (!isPlainObject(doc.pending_key) || String(doc.pending_key.public ?? "").toLowerCase() !== pk.public) {
          throw new SkillError("KEY_CREATE_UNKNOWN", "The key being made changed in the vault.", { hint: "Run status.mjs, then key_create.mjs again." });
        }
        return withPending(doc, { ...doc.pending_key, stage: "signed", digest, expiresAtMs });
      },
      "Nothing more was filed. Run the same command again with the same key.",
    );
  }
  const signature = pk.signDigest(digest);
  const finish = await followSite(pk.finishKey, d, {
    code: "KEY_CREATE_UNKNOWN",
    unavailableCode: "KEY_CREATE_UNAVAILABLE",
    file: (timeoutMs) =>
      fileSite("apikey-finish", { approval: pk.siteKey, "key-signature": signature, network: pk.env }, pk.finishKey, { runCommand: d.runCommand, timeoutMs }),
  });
  if (finish.state === "refused") throw keyRefusalError(finish.refusal, pk.finishKey, "create");
  if (finish.state === "waiting") return waitingEnvelope("finish", pk.finishKey, finish.siteStatus, ctx.KEY, { public: pk.public });
  const fstatus = finish.view.status;
  const state = await probe(pk, d);
  if (state === EXISTS) return adopt(ctx, pk, expiresAtMs);
  const summary = typeof finish.view.summary === "string" ? finish.view.summary.slice(0, 300) : null;
  if (fstatus === "unknown" && state === ABSENT && Number.isSafeInteger(view.data.issuedAtMs) && d.now() - view.data.issuedAtMs > APPROVAL_FINISH_MAX_MS) {
    await dropAndThrow(signerMod, wallet, pk.public, notDone("The key was never made and its approval is too old to finish.", "No key was made. Run key_create.mjs again for a new card."));
  }
  if (fstatus === "done" || fstatus === "unknown") {
    throw new SkillError("KEY_CREATE_UNKNOWN", "Variational may or may not have made the key.", {
      hint: "Run the same command again with the same key in a minute; it checks again. Never a new key meanwhile.",
      data: { siteKey: pk.finishKey, siteStatus: fstatus, summary },
    });
  }
  await dropAndThrow(signerMod, wallet, pk.public, notDone(summary ?? "Variational did not make the key.", AGAIN_HINT, { siteStatus: fstatus, siteCode: finish.view.code ?? null }));
}

function daysArg(raw) {
  if (raw === undefined) return KEY_DAYS_MAX;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > KEY_DAYS_MAX) throw badArgs(`--days must be 1 to ${KEY_DAYS_MAX}`);
  return Number(raw);
}

function networkArg(raw) {
  if (raw === undefined) return undefined;
  if (raw !== "testnet" && raw !== "prod") throw badArgs("--network must be testnet or prod");
  return raw;
}

export async function keyCreateMain(argv, deps = {}) {
  const args = parseArgs(argv, {
    rotate: { type: "boolean" },
    days: { type: "string" },
    network: { type: "string" },
    "idempotency-key": { type: "string" },
  });
  const days = daysArg(args.days);
  const network = networkArg(args.network);
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  const KEY = idempotencyKeyFrom(args, "key_create", { isDev: signerMod.isDev === true });
  return guard(async () => {
    const { address: wallet, walletScope, approval } = await resolveWallet(signerMod, { idempotencyKey: KEY, deadline: d.now() + d.budgetLeftMs() });
    const refusal = dutyTradeRefusal({ inDuty: inDutySession(d.env), walletScope, approval, exit: false });
    if (refusal) throw refusal;
    const doc = await loadDoc(signerMod, wallet);
    const ctx = { d, signerMod, wallet, walletScope, KEY };
    if (doc.pending_key !== undefined && doc.pending_key !== null) {
      const pk = parsePendingKey(doc.pending_key);
      return resume({ ...ctx, seed: doc.pending_key.secret }, pk);
    }
    const active = activeKeyOf(doc, d.now());
    if (active.usable && !args.rotate) {
      const expiry = keyExpiry(active.key.validUntil, d.now());
      return ok("done", { state: "exists", wallet, walletScope, public: active.key.public, env: active.key.env, validUntil: active.key.validUntil, daysLeft: expiry.daysLeft }, KEY);
    }
    if (doc.retired_key !== undefined && doc.retired_key !== null && doc.api_key !== undefined && doc.api_key !== null) {
      throw new SkillError("KEY_RETIRED_PENDING", "An older key is still waiting to be removed.", {
        hint: "Nothing was filed. Run key_revoke.mjs first, then key_create.mjs again.",
      });
    }
    const env = network ?? active.env ?? DEFAULT_KEY_ENV;
    const seed = "0x" + Buffer.from(d.randomBytes(32)).toString("hex");
    const pub = publicKeyOfSeed(seed).pub;
    const pending = {
      public: pub,
      secret: seed,
      env,
      days,
      siteKey: `${KEY}:key`,
      finishKey: `${KEY}:finish`,
      createdAt: new Date(d.now()).toISOString(),
      stage: "filed",
    };
    await writeDoc(
      signerMod,
      wallet,
      (cur) => {
        if (cur.pending_key !== undefined && cur.pending_key !== null) {
          throw new SkillError("KEY_CREATE_BUSY", "Another key is already being made for this wallet.", {
            hint: "Nothing was filed. Run key_create.mjs again in a minute; it picks that one up.",
          });
        }
        return withPending(cur, pending);
      },
      "Nothing was filed. Retry once in a minute.",
    );
    return resume({ ...ctx, seed }, parsePendingKey(pending));
  });
}

export async function keyRevokeMain(argv, deps = {}) {
  const args = parseArgs(argv, { public: { type: "string" }, "idempotency-key": { type: "string" } });
  let asked;
  if (args.public !== undefined) {
    asked = String(args.public).toLowerCase();
    if (!PUBLIC_RE.test(asked)) throw badArgs("--public must be a 0x-prefixed 32-byte hex public key");
  }
  const d = withDeps(deps);
  const signerMod = await d.loadSigner(d.env);
  const KEY = idempotencyKeyFrom(args, "key_revoke", { isDev: signerMod.isDev === true });
  return guard(async () => {
    const { address: wallet, walletScope, approval } = await resolveWallet(signerMod, { idempotencyKey: KEY, deadline: d.now() + d.budgetLeftMs() });
    const refusal = dutyTradeRefusal({ inDuty: inDutySession(d.env), walletScope, approval, exit: false });
    if (refusal) throw refusal;
    const doc = await loadDoc(signerMod, wallet);
    const pubOf = (v) => (isPlainObject(v) && typeof v.public === "string" ? v.public.toLowerCase() : null);
    const target = asked ?? pubOf(doc.retired_key);
    if (target === null) return ok("done", { state: "none", wallet, walletScope }, KEY);
    if (target === pubOf(doc.api_key)) {
      throw new SkillError("KEY_IS_ACTIVE", "That is the key Butler trades with now.", {
        hint: "Nothing changed. Only a retired or unfinished key is removed here.",
      });
    }
    const source = target === pubOf(doc.retired_key) ? doc.retired_key : target === pubOf(doc.pending_key) ? doc.pending_key : null;
    if (source === null) {
      throw new SkillError("KEY_NOT_RETIRED", "Butler holds no retired or unfinished key with that public key.", {
        hint: "Nothing changed. Run status.mjs and use the key in data.retired.",
      });
    }
    const env = source.env === "testnet" || source.env === "prod" ? source.env : DEFAULT_KEY_ENV;
    const siteKey = `${KEY}:revoke`;
    const clear = () => writeDoc(signerMod, wallet, (cur) => clearRetired(cur, target), "Variational removed the key; run the same command again to tidy the vault.");
    const res = await followSite(siteKey, d, {
      code: "KEY_REVOKE_UNKNOWN",
      unavailableCode: "KEY_REVOKE_UNAVAILABLE",
      file: (timeoutMs) => fileSite("apikey-revoke", { public: target, network: env }, siteKey, { runCommand: d.runCommand, timeoutMs }),
    });
    if (res.state === "refused") throw keyRefusalError(res.refusal, siteKey, "revoke");
    if (res.state === "waiting") return waitingEnvelope("revoke", siteKey, res.siteStatus, KEY, { public: target });
    const view = res.view;
    const summary = typeof view.summary === "string" ? view.summary.slice(0, 300) : null;
    if (view.status === "rejected") {
      throw new SkillError("OWNER_DECLINED", "The owner declined removing the key.", {
        hint: "Nothing changed; the old key ends by itself. A new attempt needs a new --idempotency-key.",
      });
    }
    if (view.status === "done") {
      const v = view.data;
      if (!isPlainObject(v) || v.op !== "apikey-revoke" || String(v.public ?? "").toLowerCase() !== target || String(v.wallet ?? "").toLowerCase() !== wallet || v.env !== env) {
        throw new SkillError("KEY_REVOKE_NOT_DONE", "The removal card reported another key, wallet or network.", {
          hint: "Nothing in the vault changed. Tell the owner.",
        });
      }
      await clear();
      return ok("done", { state: "removed", wallet, walletScope, public: target, env, revoked: v.revoked === true, alreadyGone: v.alreadyGone === true }, KEY);
    }
    if (view.status === "unknown" && target === pubOf(doc.pending_key)) {
      const pk = parsePendingKey(doc.pending_key);
      if ((await probe(pk, d)) === GONE) {
        await clear();
        return ok("done", { state: "removed", wallet, walletScope, public: target, env, revoked: true, alreadyGone: false }, KEY);
      }
    }
    if (view.status === "unknown") {
      throw new SkillError("KEY_REVOKE_UNKNOWN", summary ?? "The key may or may not have been removed.", {
        hint: "Run the same command again with the same key later; never a new key meanwhile.",
        data: { siteKey },
      });
    }
    throw new SkillError("KEY_REVOKE_NOT_DONE", summary ?? "The key was not removed.", {
      hint: "Nothing changed; the old key ends by itself. Relay the summary.",
      data: { siteStatus: view.status, siteCode: view.code ?? null },
    });
  });
}
