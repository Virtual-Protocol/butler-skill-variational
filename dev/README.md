# Local dev signer

`dev/local-signer.mjs` stands in for the container's `bevo-signer.mjs`
(virtuals-agent `docs/skills-contract.md`, "The signer" and "The vault") so the scripts run
from a Mac against Omni testnet. It lives outside `scripts/`, so the hub never publishes it.

- `mainSigner()` answers the wallet in `DEV_VARIATIONAL_WALLET` and signs nothing.
- The vault is `dev/.vault.json` (mode 0600, gitignored), shaped like the container's:
  item `variational.<lowercase wallet>`, kind `venue_credentials`, value
  `{"api_key": {public, secret, env, scope, name, createdAt, validUntil}}`, with the same
  etag compare-and-swap. `DEV_SIGNER_VAULT` moves the file.
- It exports `isDev = true`, so a trade script makes its own idempotency key when none is
  given.

No `npm install`: the scripts use only Node built-ins (Node 22 or newer).

## Run

```bash
cd butler-skills-suite/butler-skill-variational
export BEVO_SIGNER=$PWD/dev/local-signer.mjs
export DEV_VARIATIONAL_WALLET=<the wallet the testnet key belongs to>

node scripts/save_key.mjs < /path/to/key.json
node scripts/status.mjs
node scripts/account.mjs --market BTC
node scripts/markets.mjs --market BTC
```

`key.json` is `{"wallet", "public", "secret", "env": "testnet", "validUntil", "name", "scope"}`.
Keep it outside the repo, never echo it, and delete it once saved.

The leverage step calls `acp` and `bevo-read`, which only exist in a Butler container; on a
Mac an open or a limit whose market is not already at the asked leverage stops with
`LEVERAGE_UNAVAILABLE` before any order. `leverage.mjs` needs the server's `leverage` site
action (`VARIATIONAL_LEVERAGE_ACTION_ENABLED`).

## Tests

```bash
node --test test/
```

Offline: a fake fetch, a fake signer and a fake `acp`/`bevo-read`.
