# Running Variational in a duty

A duty trades Variational only from its own wallet. It signs by itself, with no card per step.
A duty on the main wallet is refused (`SITE_DUTY_NOT_ALLOWED`). Read this before filing one.

## Funding

**Default.** File the duty with `"wallet": "new"`, `fundUsdc` (USDC on Base) and
`"autoExecute": true`. That is one owner card.

- Send `"wallet": "new"` every time. A duty that only calls `acp site` gets no wallet otherwise.
- Size `fundUsdc` at the deposit plus about 1.5 USDC for fees. Never less.
- The first run moves Base USDC to Arbitrum USDC with `acp trade ... --chain-out 42161`, then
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
- Money: `signup`, `deposit`, `open`, `tpsl`, `close`, `cancel`, `withdraw`.
- Never `limit`, `reverse` or `margin`: they are refused.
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

Run ticks no more often than every 15 minutes. Each read opens a browser session, and the owner
has a daily number of them. When few are left, `open` and `deposit` are refused
(`VARIATIONAL_DUTY_BROWSER_RESERVE`). `close`, `cancel` and `withdraw` still run.

## Deposit once

1. File `deposit` once, for the duty wallet's Arbitrum USDC rounded down to the cent:
   `math.floor(usdc * 100) / 100`. Never `round()`: 4.476661 rounds up to 4.48, more than the
   wallet holds, and the deposit is refused. Round every amount you send down the same way.
   Save its key in the duty's state before you send it.
2. Run `acp site status <key>` until it says `done`.
3. Then read the account.

Never deposit again on `unknown`. Read the account first. Also read the account after every
deposit, so the Platforms row exists.

## Withdraw

1. File `withdraw` with `--amount` and `--fee` from the read.
2. Wait for `done`. That means the USDC landed in the duty wallet.
3. Only then do anything else, and only then let the duty be deleted.

A withdrawal still landing blocks `deposit` (`SITE_WITHDRAWAL_LANDING`). Wait and try later.

## Stopping for good

Delete the duty. The delete cancels orders, closes positions and withdraws, by itself, with
`scripts/venue.py`. Then it moves everything to the main wallet. Do not run the script yourself.
If a market is closed, its close waits until the market opens.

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
