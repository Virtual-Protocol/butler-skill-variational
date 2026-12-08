# Running Variational in a duty

A duty that opens one position and holds it is the `variational-open` template; never write the
code. Hand-written code calling `signup`, `deposit`, `open` or `tpsl` is refused at filing. Find it
with `recipe_search "variational"` and file with `"recipe"` set to the ref it returns, `"params"`
`{MARKET, SIDE, LEVERAGE}` (`SIZE_USD` only if the owner named a position size), and no `code` or
`brief`. Its README has the filing JSON.

A duty trades Variational only from its own wallet. It signs by itself, with no card per step.
A duty on the main wallet is refused (`SITE_DUTY_NOT_ALLOWED`). Read this before filing one.

## Funding

**Default.** File the duty with `"wallet": "new"`, `fundUsdc` (USDC on Base) and
`"autoExecute": true`. That is one owner card.

- Send `"wallet": "new"` every time. A duty that only calls `acp site` gets no wallet otherwise.
- `fundUsdc` is exactly the money the owner named: "$5 on ETH" is `fundUsdc: 5`. With no
  `SIZE_USD`, the template opens `cents_down(Balance * 0.9 * LEVERAGE)` once the deposit lands
  (a $4.87 balance at 1x opens $4.38). `SIZE_USD` only when the owner names a position size.
- The template moves Base USDC to Arbitrum USDC with `acp trade ... --chain-out 42161`, then
  waits for it to land. Variational takes USDC on Arbitrum only.

**Fallback.** Run `bevo-wallet fund --chain-id 42161` for a new wallet. Then file the duty bound
to that wallet. The owner sees a bind card.

## What to tell the owner

- The duty trades Variational from its own wallet and signs its own steps.
- It signs that wallet up on Variational. That accepts Variational's Terms
  (https://docs.variational.io/legal/terms-of-use).
- The wallet's balance is the most it can lose.

## What a duty may run

- Reads: `account`, `orders`, `markets`, `points`.
- Money: `close`, `cancel`, `withdraw`. `signup`, `deposit` and `open` run only from the
  `variational-open` template; hand-written code calling them or `tpsl` is refused at filing.
- Never `limit`, `reverse` or `margin`: they are refused.
- Scripts: the `variational-open` template runs `account.mjs`, `key_create.mjs` and
  `open.mjs` itself. Hand-written duty code never runs a key or trade script.
- A duty that is stopped or being deleted may only `close`, `cancel` and `withdraw`.
- `deposit`, `open`, `signup` and `tpsl` need `autoExecute` on and the duty running.

## Calling commands

- Use the bare name: `["acp", "site", "variational", ...]`. Never a full path.
- In a duty, every `acp site` call carries `--idempotency-key`, reads too: the duty lint
  refuses a call without one. This is the duty case only. In chat, reads never take a key
  (`SKILL.md`).
- A read gets a new key each tick: the slot plus `SERVICE_ID`.
- Take figures from the `facts` labels: `Withdrawable`, `Transfer fee`.

## Each tick

1. One `account --market <M>` read.
2. At most one money step.

Each read opens a browser session, and the owner has a daily number of them. The template reads
only when it needs to, so its 1-minute timer is fine. When few are left, `open` and `deposit`
are refused (`VARIATIONAL_DUTY_BROWSER_RESERVE`). `close`, `cancel` and `withdraw` still run.

## The template's API open

From 3.0.0 the `variational-open` template opens through a trading key when it can.
File it with `VARIATIONAL_SCRIPTS` set to what
`echo ${BEVO_SKILLS_DIR:-$HOME/skills}/variational/scripts` prints. A missing or wrong path only
turns the trading key path off: the duty then opens in the browser.

- After the deposit it checks that this skill is 3.0.0 or later and that the server has the
  `apikey`, `apikey-finish` and `leverage` cards. Then it reads the account with
  `account.mjs`. With no key, it makes one, once, with `key_create.mjs`. That costs about two
  browser sessions.
- The open is `open.mjs`. Its leverage step can file the leverage card.
- An open that may have gone out is only ever run again with the same key, also after a
  restart. If the key dies, the duty opens in the browser only after two browser reads, 5
  minutes apart, show no position.
- Whenever it leaves the API path, its first browser step is an account read, never an open.
- Anything that stops the API path before an order goes out (no skill, no cards, no key, a
  market the API cannot trade, a margin mode it cannot switch) falls back to the browser open.
- The key stays with the duty wallet. Deleting the duty uses it for the teardown.

## Deposit once

The `variational-open` template deposits, once, rounded down to the cent. Never write a deposit
into duty code.

## Withdraw

1. File `withdraw` with `--amount` and `--fee` from the read.
2. Wait for `done`. That means the USDC landed in the duty wallet.
3. Only then do anything else, and only then let the duty be deleted.

A withdrawal still landing blocks `deposit` (`SITE_WITHDRAWAL_LANDING`). Wait and try later.

## Stopping for good

Delete the duty. The delete cancels orders, closes positions and withdraws, by itself, with
`scripts/venue.py`. Then it moves everything to the main wallet. Do not run the script yourself.
If a market is closed, its close waits until the market opens.

When the duty wallet has a trading key, the delete reads the account through that key
(`scripts/venue_read.mjs`) and cancels and closes through it (`cancel.mjs`, `close.mjs`). The
withdraw is still the `acp site variational withdraw` card. If the key read fails because the key
ended or Variational no longer knows it, the delete reads the account in the browser
(`acp site variational account`) and cancels, closes and withdraws there. A key the vault cannot
answer yet (`VAULT_PENDING`, the vault is not restored from the phone) is treated the same way:
checked in the browser. It never falls back to the balance row. Any other failed key read makes
the delete wait.

## Points and the airdrop

- Call `points` at most once per UTC day, with `--idempotency-key var-pts:<UTC date>:<SERVICE_ID>`
  (for example `var-pts:2026-12-04:svc_123`). A same-day replay returns the first answer and opens
  no browser.
- Variational drops points weekly. After each drop, tell the owner the new week's points once, from
  `Points last drop`: only when its dates differ from the ones saved in the duty's state, then save
  the new dates.
- On `Airdrop terms: required, not signed ...`, do nothing more: the owner was already told. Never
  sign, never open Omni.
- The duty wallet is kept after the duty is deleted, and cannot be archived while it has a
  Variational account (`409 wallet_airdrop_hold`, `references/failures.md`). Do not try.
