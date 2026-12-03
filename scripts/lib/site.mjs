import { execFile } from "node:child_process";
import { SkillError, cmpDec, isDecimal } from "./common.mjs";

export const SITE_WAIT_ENV_MS = "3000";
export const ACP_TIMEOUT_CAP_MS = 25_000;
export const ACP_TIMEOUT_RESERVE_MS = 30_000;
export const LEDGER_POLL_MS = 3000;
export const LEDGER_STOP_LEFT_MS = 35_000;

export const WAITING = new Set(["queued", "pending_approval", "running"]);

export function runCommand(argv, { timeoutMs = 25_000, env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(
      argv[0],
      argv.slice(1),
      { timeout: Math.max(1000, timeoutMs), env: { ...process.env, ...env }, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err && err.code === "ENOENT") return resolve({ code: "ENOENT", stdout: "", stderr: "" });
        const code = err ? (typeof err.code === "number" ? err.code : err.killed ? "TIMEOUT" : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

function matchingBrace(s, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function lastJsonObject(text) {
  const s = String(text ?? "");
  try {
    const whole = JSON.parse(s);
    if (whole !== null && typeof whole === "object" && !Array.isArray(whole)) return whole;
  } catch {}
  let found = null;
  let i = 0;
  while (i < s.length) {
    if (s[i] !== "{") {
      i += 1;
      continue;
    }
    const end = matchingBrace(s, i);
    if (end === -1) break;
    try {
      const value = JSON.parse(s.slice(i, end + 1));
      if (value !== null && typeof value === "object" && !Array.isArray(value)) found = value;
      i = end + 1;
    } catch {
      i += 1;
    }
  }
  return found;
}

function unavailable(message, data = null) {
  return new SkillError("LEVERAGE_UNAVAILABLE", message, {
    hint: "Nothing was ordered. The leverage step needs the server's Variational leverage card; use the `acp site variational` steps instead.",
    data,
  });
}

export async function readSiteRequest(key, { runCommand: run = runCommand, code = "LEVERAGE_UNKNOWN", unavailableCode = "LEVERAGE_UNAVAILABLE" } = {}) {
  const res = await run(["bevo-read", "get", `/exec-requests/${key}`, "--param", "route=site"], { timeoutMs: 20_000 });
  if (res.code === "ENOENT") {
    if (unavailableCode === "LEVERAGE_UNAVAILABLE") throw unavailable("bevo-read is not available here.");
    throw new SkillError(unavailableCode, "bevo-read is not available here.", {
      hint: "Use the `acp site variational` steps; never ask for a key or accept one pasted.",
      data: { siteKey: key },
    });
  }
  const obj = lastJsonObject(res.stdout) ?? lastJsonObject(res.stderr);
  if (obj && obj.code === "not_found") return null;
  if (obj && typeof obj.status === "string") return obj;
  if (code === "LEVERAGE_UNKNOWN") {
    throw new SkillError(code, "The leverage card's state could not be read.", {
      hint: `Nothing was ordered. Check it with \`acp site status ${key}\`, then run the same command again with the same key.`,
      data: { siteKey: key },
    });
  }
  throw new SkillError(code, "The card's state could not be read.", {
    hint: `Check it with \`acp site status ${key}\`, then run the same command again.`,
    data: { siteKey: key },
  });
}

export async function fileSite(action, args, key, { runCommand: run = runCommand, timeoutMs = ACP_TIMEOUT_CAP_MS } = {}) {
  const argv = ["acp", "site", "variational", action];
  for (const [name, value] of Object.entries(args)) argv.push(`--${name}`, String(value));
  argv.push("--idempotency-key", key, "--json");
  const res = await run(argv, { timeoutMs, env: { BUTLER_SITE_WAIT_MS: SITE_WAIT_ENV_MS } });
  if (res.code === "ENOENT") return { code: "ENOENT", message: "acp is not available here." };
  const obj = lastJsonObject(res.stdout) ?? lastJsonObject(res.stderr);
  if (obj && obj.status === "refused") {
    return { code: typeof obj.code === "string" ? obj.code : "SITE_REFUSED", message: String(obj.error ?? obj.message ?? obj.code ?? "refused").slice(0, 300) };
  }
  if (obj && typeof obj.code === "string" && !obj.status) {
    return { code: obj.code, message: String(obj.error ?? obj.message ?? obj.code).slice(0, 300) };
  }
  return null;
}

export function fileSiteLeverage({ asset, leverage, key, network }, deps = {}) {
  return fileSite("leverage", { market: asset, leverage, network }, key, deps);
}

export function keyRefusalError(refusal, key, verb = "create") {
  const data = { siteCode: refusal.code, siteKey: key };
  const prefix = verb === "revoke" ? "KEY_REVOKE" : "KEY_CREATE";
  const unavailableHint =
    verb === "revoke"
      ? "Nothing changed. The server cannot remove Variational keys from here now; the old key ends by itself."
      : "Nothing was made. The server cannot make Variational keys from here now: use the `acp site variational` steps; never ask for a key or accept one pasted.";
  switch (refusal.code) {
    case "ENOENT":
    case "SITE_NOT_ENABLED":
    case "SITE_ACTION_NOT_ENABLED":
    case "SITE_SIGNER_NOT_READY":
    case "VARIATIONAL_DUTY_NOT_RUNNING":
    case "VARIATIONAL_DUTY_NOT_AUTO":
    case "VARIATIONAL_DUTY_BROWSER_RESERVE":
      return new SkillError(`${prefix}_UNAVAILABLE`, refusal.message, { hint: unavailableHint, data });
    case "SITE_BAD_ARGS":
      if (/not set up/i.test(refusal.message)) return new SkillError(`${prefix}_UNAVAILABLE`, refusal.message, { hint: unavailableHint, data });
      if (/network/i.test(refusal.message)) {
        return new SkillError("ENV_MISMATCH", refusal.message, {
          hint: "Nothing changed. Tell the owner the server and the key point at different Variational networks.",
          data,
        });
      }
      return new SkillError(`${prefix}_NOT_DONE`, refusal.message, { hint: "Nothing changed. Relay the message.", data });
    case "SITE_DUTY_NOT_ALLOWED":
      return new SkillError(`${prefix}_UNAVAILABLE`, refusal.message, { hint: unavailableHint, data });
    case "IDEMPOTENCY_KEY_REUSED":
      return new SkillError("KEY_REUSED", refusal.message, { hint: "That key was used for another ask. Use a new errand key.", data });
    default:
      return new SkillError(`${prefix}_NOT_DONE`, refusal.message, { hint: "Nothing changed. Relay the message.", data });
  }
}

export function refusalError(refusal, key) {
  const data = { siteCode: refusal.code, siteKey: key };
  switch (refusal.code) {
    case "ENOENT":
    case "SITE_NOT_ENABLED":
    case "SITE_ACTION_NOT_ENABLED":
    case "SITE_SIGNER_NOT_READY":
    case "VARIATIONAL_DUTY_NOT_RUNNING":
    case "VARIATIONAL_DUTY_NOT_AUTO":
    case "VARIATIONAL_DUTY_BROWSER_RESERVE":
      return unavailable(refusal.message, data);
    case "SITE_BAD_ARGS":
      if (/network/i.test(refusal.message)) {
        return new SkillError("ENV_MISMATCH", refusal.message, {
          hint: "Nothing was ordered. Tell the owner the server and the key point at different Variational networks.",
          data,
        });
      }
      return new SkillError("LEVERAGE_NOT_SET", refusal.message, {
        hint: "Nothing was ordered and the leverage did not change. Relay the message.",
        data,
      });
    case "SITE_DUTY_NOT_ALLOWED":
      return new SkillError("LEVERAGE_NOT_ALLOWED", refusal.message, {
        hint: "Nothing was ordered. A leverage change is not allowed from here; tell the owner.",
        data,
      });
    case "IDEMPOTENCY_KEY_REUSED":
      return new SkillError("KEY_REUSED", refusal.message, {
        hint: "That key was used for another ask. Use a new errand key.",
        data,
      });
    default:
      return new SkillError("LEVERAGE_NOT_SET", refusal.message, {
        hint: "Nothing was ordered and the leverage did not change. Relay the message.",
        data,
      });
  }
}

export function leverageOutcome(view, { asset, leverage, env, wallet, key }) {
  const siteKey = key;
  const summary = typeof view?.summary === "string" ? view.summary.slice(0, 300) : null;
  switch (view?.status) {
    case "done":
      break;
    case "rejected":
      throw new SkillError("OWNER_DECLINED", "The owner declined the leverage card.", {
        hint: "Nothing was ordered. Ask before trying again; a new attempt needs a new errand key.",
        data: { summary },
      });
    case "unknown":
      throw new SkillError("LEVERAGE_UNKNOWN", "The leverage change may or may not have happened.", {
        hint: "Nothing was ordered. Run account.mjs --market <SYMBOL> and say what it shows; never re-run with a new key.",
        data: { summary },
      });
    case "not_done":
    case "failed":
    default:
      throw new SkillError("LEVERAGE_NOT_SET", summary ?? "The leverage was not changed.", {
        hint: "Nothing was ordered. Relay the summary.",
        data: { siteStatus: view?.status ?? null, siteCode: view?.code ?? null, siteKey },
      });
  }
  const d = view.data;
  const ok =
    d &&
    typeof d === "object" &&
    d.op === "leverage" &&
    d.market === asset &&
    isDecimal(String(d.leverage ?? "")) &&
    cmpDec(String(d.leverage), String(leverage)) === 0;
  if (!ok) {
    throw new SkillError("LEVERAGE_NOT_SET", "The leverage card did not report this market at this leverage.", {
      hint: "Nothing was ordered. Run account.mjs --market <SYMBOL> and say what it shows.",
      data: { summary },
    });
  }
  if (d.env !== env) {
    throw new SkillError("ENV_MISMATCH", `The leverage was set on ${String(d.env).slice(0, 20)}, but the key trades on ${env}.`, {
      hint: "Nothing was ordered. Tell the owner the server and the key point at different Variational networks.",
      data: { siteEnv: d.env ?? null, keyEnv: env },
    });
  }
  if (String(d.wallet ?? "").toLowerCase() !== wallet) {
    throw new SkillError("WALLET_MISMATCH", "The leverage was set for another wallet.", {
      hint: "Nothing was ordered. Tell the owner; file nothing more.",
      data: { siteWallet: d.wallet ?? null, wallet },
    });
  }
  return {
    op: "leverage",
    market: d.market,
    leverage: String(d.leverage),
    leverageBefore: d.leverageBefore ?? null,
    changed: d.changed ?? null,
    env: d.env,
    wallet,
  };
}

export async function ensureMarketLeverage({ asset, leverage, key, apiKey, wallet }, deps) {
  const run = deps.runCommand;
  const left = deps.budgetLeftMs;
  const target = { asset, leverage, env: apiKey.env, wallet, key };
  let view = await readSiteRequest(key, { runCommand: run });
  if (view === null) {
    const timeoutMs = Math.min(ACP_TIMEOUT_CAP_MS, left() - ACP_TIMEOUT_RESERVE_MS);
    if (!(timeoutMs > 1000)) {
      throw new SkillError("LEVERAGE_NOT_SET", "Not enough time left to file the leverage card.", {
        hint: "Nothing was ordered. Run the same command again with the same key.",
        data: { siteKey: key },
      });
    }
    const refusal = await fileSiteLeverage({ asset, leverage, key, network: apiKey.env }, { runCommand: run, timeoutMs });
    if (refusal) throw refusalError(refusal, key);
    view = await readSiteRequest(key, { runCommand: run });
  }
  for (;;) {
    const status = view === null ? "queued" : view.status;
    if (!WAITING.has(status)) return { state: "done", data: leverageOutcome(view, target) };
    if (left() - LEDGER_POLL_MS <= LEDGER_STOP_LEFT_MS) return { state: "waiting", siteStatus: status, siteKey: key };
    await deps.sleep(LEDGER_POLL_MS);
    view = await readSiteRequest(key, { runCommand: run });
  }
}
