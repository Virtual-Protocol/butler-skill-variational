import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const isDev = true;
export const SESSION_WALLET_DEFAULT = true;

const VAULT_FILE = process.env.DEV_SIGNER_VAULT || fileURLToPath(new URL("./.vault.json", import.meta.url));
const LABEL_RE = /^[a-z0-9_-]{1,40}$/;
const WALLET_PART_RE = /^[A-Za-z0-9]{1,64}$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export class VaultError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "VaultError";
    this.code = code;
  }
}

function signerError(code, message) {
  const err = new Error(message);
  err.name = "SignerError";
  err.code = code;
  return err;
}

export async function mainSigner() {
  const address = process.env.DEV_VARIATIONAL_WALLET ?? "";
  if (!EVM_ADDRESS_RE.test(address)) {
    throw signerError("MAIN_SIGNER_UNAVAILABLE", "DEV_VARIATIONAL_WALLET must be the wallet address the key belongs to.");
  }
  return {
    address: address.toLowerCase(),
    walletScope: "main",
    approval: "auto",
    getAddress: async () => address.toLowerCase(),
    signTypedData: async () => {
      throw signerError("SIGN_TYPE_REFUSED", "The Variational dev signer signs nothing.");
    },
    sendTransaction: async () => {
      throw signerError("SIGN_TYPE_REFUSED", "The Variational dev signer sends nothing.");
    },
  };
}

export function venueCredentialName(label, wallet) {
  if (typeof label !== "string" || !LABEL_RE.test(label) || typeof wallet !== "string") return null;
  const part = EVM_ADDRESS_RE.test(wallet) ? wallet.toLowerCase() : wallet;
  return WALLET_PART_RE.test(part) ? `${label}.${part}` : null;
}

const etagOf = (item) => createHash("sha256").update(JSON.stringify([item.label, item.kind, item.value])).digest("hex");

function readVault() {
  if (!existsSync(VAULT_FILE)) return {};
  try {
    const doc = JSON.parse(readFileSync(VAULT_FILE, "utf8"));
    return doc && typeof doc === "object" ? doc : {};
  } catch {
    throw new VaultError("unavailable", "dev/.vault.json is not readable");
  }
}

function writeVault(doc) {
  const tmp = `${VAULT_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, VAULT_FILE);
  chmodSync(VAULT_FILE, 0o600);
}

export async function getSecret(name) {
  const item = readVault()[name];
  if (!item) return { status: "not_found" };
  return { status: "ok", value: item.value, label: item.label, kind: item.kind, updatedAt: item.updatedAt, etag: etagOf(item) };
}

export async function saveSecret(name, value, { label = "", kind = "secret", ifMatch } = {}) {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 4096) throw new VaultError("invalid", "value must be a string of at most 4096 bytes");
  const doc = readVault();
  const cur = doc[name];
  if (ifMatch === null && cur) throw new VaultError("conflict");
  if (typeof ifMatch === "string" && (!cur || etagOf(cur) !== ifMatch)) throw new VaultError("conflict");
  const item = { label, kind, value, updatedAt: new Date().toISOString() };
  doc[name] = item;
  writeVault(doc);
  return { version: 1, state: "ok", etag: etagOf(item) };
}

export async function deleteSecret(name) {
  const doc = readVault();
  if (!doc[name]) throw new VaultError("not_found");
  delete doc[name];
  writeVault(doc);
  return { version: 1 };
}

export async function updateSecret(name, fn, { label, kind, tries = 3 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const got = await getSecret(name);
    const prev = got.status === "ok" ? got : null;
    const next = await fn(prev?.value ?? null);
    if (next === undefined) return { status: "unchanged" };
    if (next === null) {
      if (prev) await deleteSecret(name);
      return { status: "deleted" };
    }
    try {
      const saved = await saveSecret(name, next, { label: label ?? prev?.label ?? "", kind: kind ?? prev?.kind ?? "secret", ifMatch: prev?.etag ?? null });
      return { status: "saved", ...saved };
    } catch (err) {
      if (!(err instanceof VaultError && err.code === "conflict") || attempt >= tries) throw err;
    }
  }
}
