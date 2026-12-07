# Changelog

## 3.1.3

- A browser account read counts as empty at delete only when both `Withdrawable` and `Balance`
  are under a cent. Before, `Withdrawable` alone decided, so cash Variational had not released
  yet (Balance 10, Withdrawable 0) read as empty and the delete could finish with it still there.
  A missing or unknown `Balance` is never empty. This covers the check before the delete and the
  re-check of an unconfirmed withdrawal.
- A finished or pending account read no longer replaces a saved money step (withdraw, close,
  cancel) whose result is not known yet, for example when its status could not be looked up. The
  "withdrawal unconfirmed" guard therefore survives the read.
- Small cash under the withdrawal minimum is shown as held only when `Balance` is under that
  minimum too. Withdrawable 0.5 with Balance 10 is the closable account row, not "held $0.50".

## 3.1.2

- If the delete's key read answers `VAULT_PENDING` (the vault is not restored from the phone,
  so it cannot say whether the duty wallet has a trading key), the delete checks the account in
  the browser, as for an ended key (`KEY_EXPIRED`, `KEY_INVALID`). Before, it waited 24 hours
  for "Delete anyway".
- The account row shown before such a delete reads "Variational account (checked in the browser
  at delete)". It no longer says the key ended.
- Every other key read failure (`VAULT_UNAVAILABLE`, `VENUE_DOWN`, `READ_INCOMPLETE`, no answer)
  still makes the delete wait.

## 3.1.1

- The `variational-open` template takes the skill's scripts folder as a setting,
  `VARIATIONAL_SCRIPTS` (what `echo ${BEVO_SKILLS_DIR:-$HOME/skills}/variational/scripts`
  prints), instead of reading `BEVO_SKILLS_DIR`. The hub validator refuses that env read.
- The trading key path runs only when the setting is a full path ending in
  `variational/scripts`, the four scripts are there, and the `SKILL.md` beside it is the
  `variational` skill at 3.1.0 or later. Anything else turns only that path off: the duty
  opens in the browser, as before 3.1.0.

## 3.1.0

- The `variational-open` template now opens through the Builder API when the duty can make a
  trading key. After the deposit it checks the installed skill (3.1.0 or later, with
  `account.mjs`, `key_create.mjs`, `open.mjs` and `venue_read.mjs`) and the server's
  `apikey`, `apikey-finish` and `leverage` cards, reads the account with `account.mjs`, and
  makes one key with `key_create.mjs` (key `vo:<duty>:apikey:<n>`) when there is none.
- It opens with `open.mjs` (key `vo:<duty>:apiopen:<n>`) only when the key's account shows at
  least 90% of the balance the browser saw. It sizes from the key's equity and the market's
  `minNotional`.
- It never opens twice. An open that may have gone out (`submitted`, a timeout,
  `ORDER_UNKNOWN`, a rate limit, any unknown answer) is run again only with the same key.
  An open cut off by a restart counts as sent. A dead key after a sent open (`KEY_EXPIRED`,
  `KEY_INVALID`, `NO_ACCOUNT`, ...) opens in the browser only after two empty browser reads at
  least 5 minutes apart. Leaving the API path always reads the account in the browser first.
- A new open key only for leverage failures (`LEVERAGE_NOT_SET`, `LEVERAGE_UNKNOWN`,
  `KEY_REUSED`; twice, then the browser) and refusals (`ORDER_REJECTED`, `SIZE_TOO_BIG`,
  `SIZE_INVALID`; three times, then `open_failed`), and only when no earlier try with that key
  may have sent an order.
- Anything else that stops the API path before an order (no skill, no cards, no key, a market
  the API cannot trade, a margin mode it cannot switch, a network mismatch) opens in the
  browser as before. A full browser budget waits an hour with the same key.
- No new notes or status states. Filed duties keep their old code until filed again.

## 3.0.4

- If the delete's key read fails because the trading key ended or Variational no longer knows
  it (`KEY_EXPIRED`, `KEY_INVALID`), the delete reads the account in the browser
  (`acp site variational account`) and cancels, closes and withdraws there, one step per pass.
  Before, it waited 24 hours for "Delete anyway".
- The check before the delete files nothing on a dead key. It shows one account row to close,
  and shows the account empty only after a browser read under 10 minutes old found no
  position, no resting order (the new `Orders` fact) and no cash above the withdrawal minimum.
- Positions and orders come only from the browser read. It never falls back to the balance
  row. A read that is missing a fact or says `unknown` files nothing and waits.
- Every other key read failure still makes the delete wait.

## 3.0.3

- Deleting a duty now reads its Variational account through the duty wallet's trading key
  (`scripts/venue_read.mjs`), when it has one. Before, it read only the server's balance row,
  which a key-only account does not have, so the money there was missed.
- With a key, the delete cancels and closes through the key (`cancel.mjs --all`, `close.mjs`).
  The withdraw is still the `acp site` card, and runs only once the key read shows no position
  and no order.
- If the key read fails, the delete waits. It never falls back to the balance row.
- Under the delete's wallet pin, only reads, `close` and `cancel` run. `open`, `limit`,
  `reverse`, `tpsl`, `leverage` and the key scripts are still refused.

## 3.0.2

- In a duty, key_create.mjs and key_revoke.mjs follow the trade rules before touching the
  vault: the duty's own wallet only (`DUTY_WALLET_REQUIRED`) and live with auto-execute
  (`DUTY_NOT_HANDS_FREE`). A duty on the main wallet no longer writes a half-made key into
  the main wallet's item before the server refuses it.

## 3.0.1

- open.mjs and limit.mjs take `--margin isolated` (cross by default; an add follows the
  position's mode). Before ordering they check Variational's mode for the market: the API
  cannot switch it, so a market on the other mode (an isolated position closed through the
  API leaves it isolated) sends nothing and answers `MARGIN_MODE_SITE`, and Butler files the
  `acp site` card, which switches and trades in one approval. Also `MARGIN_MODE_HELD` and
  `MARGIN_MODE_UNSUPPORTED`.

## 3.0.0

- Builder API path (testnet today) when the vault holds a trading key for the wallet;
  opens/limits set leverage through the server's `leverage` card first (needs bevo-server
  with `VARIATIONAL_LEVERAGE_ACTION_ENABLED`); Node 22+, no npm packages; without a key
  nothing changes.
- Step 0 runs `scripts/status.mjs` once per errand to pick the path (`api`, `site` or
  `stop`); `references/api.md` holds every script, code and key rule.
- The step-2 notes on more margin and on a deposit moved to `references/flows.md`
  (§ More margin, § Before a deposit); what they say is unchanged.
- Butler makes its own trading key: `scripts/key_create.mjs` (the Ed25519 seed is made in
  the container and never leaves the vault; the owning wallet approves one `apikey` card,
  then a no-card `apikey-finish` read creates it) and `scripts/key_revoke.mjs`; status.mjs
  adds `pending`, `retired` and `keyAction`. Needs bevo-server with
  `VARIATIONAL_APIKEY_ACTION_ENABLED`.
- In a duty, API trades follow the server's duty rules: its own wallet only
  (`DUTY_WALLET_REQUIRED`) and live with auto-execute (`DUTY_NOT_HANDS_FREE`); close and cancel
  need only its own wallet. `key_create.mjs` also works in a vault the phone has not restored yet.

## 2.3.4

- `variational-open`: files with a 1-minute timer instead of 5. It still sends one step a tick,
  so a new wallet opens in about 10 minutes instead of about 40. A quiet tick opens no browser
  session, so the browser sessions used stay the same.
- After an unclear answer it waits 5 minutes before it tries again, so 6 unclear answers in a
  row still take about 30 minutes before it gives up, as with the 5-minute timer.

## 2.3.3

- `variational-open`: the status that waits out the owner's browser allowance
  (`VARIATIONAL_DUTY_BROWSER_RESERVE`, `SITE_BROWSER_BUDGET`) is now `browser_limit`,
  "Browser limit reached · next try {next}". It used to read "Variational busy", which sent
  testers looking at Variational when the limit was the owner's own daily browser sessions.

## 2.3.2

- `variational-open`: `market_closed`, `saving_sessions`, the fee retry and the deposit recheck
  pass `next_at`, so the status line shows the real retry time. `saving_sessions` now reads
  "Variational busy". The README says how to write the title (fund as a number, never the check
  interval). `references/setup.md` lists both signup summaries.

## 2.3.1

- New duty template `templates/variational-open/` (`metadata.butler.templates`): opens one
  Variational position from the duty's own wallet and holds it. Strict order: read, sign up only
  on `Account: none yet`, move Base USDC to Arbitrum only once the account exists, deposit once,
  open, done. At most one send a tick; every key saved before it is sent; an unclear answer is
  read again, and a failure is reported only after 6 in a row. Filed as
  `variational-open@2.3.1` with `"wallet": "new"`, `fundUsdc` and `"autoExecute": true`.
- `fundUsdc` is exactly the money the owner named. With no `SIZE_USD`, the position is
  `cents_down(Balance * 0.9 * LEVERAGE)` after the deposit (`references/duty.md`). `SIZE_USD` may be
  at most that much: `cents_down((funds - fee) * 0.9 * LEVERAGE)` before money moves and
  `cents_down(Balance * 0.9 * LEVERAGE)` after the deposit; a bigger one stops with `too_big`.
- An open whose result is unclear twice, with no position on the read, stops with `open_failed`.
  A read that already shows a Variational balance goes straight to the open, with no second
  move or deposit.
- A duty never hand-writes `signup`, `deposit`, `open` or `tpsl`: the Butler refuses that code at
  filing and names the template. Needs the Butler version with that check.
- Unit tests for the template (`tests/test_template_variational_open.py`) run in CI.

## 2.2.0

- New read `acp site variational points`: last drop's points, weekly points, next drop and the
  $VAR Airdrop Terms status (`references/account.md`). A duty may call it once per UTC day
  (`references/duty.md`). Butler never signs the terms; the owner is told once.
- A wallet with a Variational account cannot be archived (`wallet_airdrop_hold`,
  `references/failures.md`). The account read now shows an `Airdrop terms` line when the terms are due.
- Duties can run Variational from their own wallet, with no card per step. File the duty with
  `"wallet": "new"`, `fundUsdc` and `"autoExecute": true` (`references/duty.md`). A duty on the
  main wallet is still refused.
- New `scripts/venue.py`: when a duty is deleted, it cancels orders, closes positions and
  withdraws from the duty's Variational account. It needs `python3`.
- New failure codes in `references/failures.md`.
- Teardown fixes in `scripts/venue.py`: the withdraw amount rounds down to cents (Omni refuses
  more than the max), an `unknown` withdraw or an old state entry (over 20 minutes) no longer
  blocks teardown, and precheck uses the same cash minimum as withdraw.
- Needs the server and Butler versions that allow duty runs.

## 2.1.1

- Variational opened to everyone and needs no access code any more. The skill says so
  instead of "the server fills it in"; if Variational ever asks for one again, the server
  still handles it. Nothing Butler does changes: never ask for a code, the owner only
  approves the `signup` card.

## 2.1.0

- The sign-up card needs no access code: the server fills in Variational's code itself, and
  the owner only approves the card (it accepts Variational's Terms). Butler never asks for a
  code, and no longer points owners at Variational's Discord.
- A failed sign-up is one answer, "Couldn't set up Variational right now": try again later,
  only when the owner asks.
- Needs the server that fills in the code; on an older one the card still asks for it.

## 2.0.9

- An owner with no access code is told where one comes from: someone who uses Variational,
  or Variational's Discord, https://discord.gg/variational (from Variational's official
  links page). Never a code, a code-listing site or a referral link.
- No server change needed: the sign-up card still only says to type the code, so Butler is
  the one who says where to get it.

## 2.0.8

- "Which swaps are open or closed?" is one `acp site variational markets` read, in seconds
  and with no sign-in, never one `account --market` read per market. It can be up to 10
  minutes behind; before filing on a market, its `account --market` line is still the answer.
- Needs the server with the `markets` read; an older one does not know it.

## 2.0.7

- "How much more can I add?" comes from the `Market` line, which now says how much more
  each side takes. Never price an order the owner did not ask for to find it, and never
  say how a figure was read.
- Price an open with its `--leverage` too: a room is only for the leverage it names (an
  unused market sits at Variational's default, 20x on NVDA, where far more fits than at 1x).
  Never offer a room at another leverage.
- Needs the server whose `Market` line carries each side's room and whose read takes
  `--leverage`; an older one says "how much more it takes is unknown" or refuses the flag.

## 2.0.6

- The `Estimate` line also says how much more Variational takes on that side now. An open
  above it ("THIS OPEN IS TOO BIG") is not filed: Variational would take it and then turn it
  down on a risk check. Never judge that from withdrawable or balance: the leverage limit is
  not in them.
- A turned-down order now ends `not_done` with Variational's reason ("took the order, then
  failed …", "refused the order: …"): read again and offer what fits.
- Variational can't be reached: nothing was sent; try once more later.
- Margin: `--amount` is the new total to the cent (the read's margin plus the change),
  and after it say only what the result says about each liquidation.
- "none given by Variational" is a position the read gave no liquidation price for; say
  that, never "unknown" or "safe".
- The failure table moved to `references/failures.md` (unchanged rows, plus the two above),
  keeping SKILL.md under the hub's 12,000-character body limit.
- Needs a server version whose estimate shows the side's room and whose results give
  Variational's reason. With an older one the skill still works, without the check.

## 2.0.5

- Before an open, or a deposit meant for one, read `account --market <SYMBOL>`. Closed,
  close-only or not listed: say so and file nothing.
- The minimum is the `Market` line's smallest order, never Hyperliquid's $15 perp minimum.
- For an open, the read also takes its `--side` and `--usd`/`--size`. Its `Estimate` line is
  Variational's price, fee and liquidation for that open, and the open's card shows the same.
  An open whose live liquidation estimate is much closer than its card's ends `not_done` with
  nothing sent.
- Liquidation direction comes only from the read ("13% below the mark") or the margin
  card's result ("closer"), never from comparing two liquidation prices yourself.
- Before adding isolated margin, name any cross position: its liquidation moves closer.
- Each position's TP/SL is on its own line; never lend one position's to another.
- Needs a server version whose account read supports `--market`, `--side` and
  `--usd`/`--size`.

## 2.0.4

- A wrong access code: tell the owner and wait. File a new `signup` card only when they ask
  to try another code, never on your own.

## 2.0.3

- Deposits and withdrawals pass `--fee`, Variational's `Transfer fee` from this errand's
  account read, and the card shows it. Tell the
  owner the fee before filing. A fee read as `unknown` means no deposit or withdrawal yet.
- A gap the size of the card's fee after a deposit or withdrawal is that fee, never missing
  money.
- Never write a Platforms row for Variational: nothing keeps it current.
- Needs a server version that supports `--fee`.

## 2.0.2

- Reads (`account`, `orders`) take no idempotency key, so every read is live.
- Every card's key is made from the errand: market, side, size and the date and time of
  the ask (`var:eth:long:50usd:20261027-1244`), plus the step (`:open`, `:deposit`). The
  same ask at another time gets a new card, not "already filed".

## 2.0.1

- The description names the reads too (balance, positions, orders, read live every time),
  so a "what's my balance" ask picks this skill instead of answering from memory.
- Figures are never taken from memory or an earlier chat, and never saved to memory.
- No internal names in the skill: no repositories, and the platform is "the server".
- Say to the owner: a read in plain words, and never internal terms such as an
  idempotency key or an approval id.
- The description is a quoted string, so it can hold a colon.

## 2.0.0

- Every act is `acp site variational <action>`, the reads are
  `acp site variational account` and `orders`, and a card is followed with
  `acp site status <key>`. The command's own output and codes say what to do; this skill
  adds only what is Variational's.
- Sign-up is its own card (`signup`); the owner types the access code on it.
- A deposit the wallet can't cover ends `not_done` after approval: read the wallet first.
- No pushed fill notes: `orders` lists resting orders and those that filled or were
  cancelled in a day.
- `references/flows.md`: errands that take more than one card.

## 1.0.1

- A deposit the wallet can't cover is refused before any card
  (`VARIATIONAL_INSUFFICIENT_USDC`): read every chain's USDC before offering a bridge, and
  never offer more than a chain holds.
- The account read is relayed in plain words, never field names: a wallet with no account
  answers `hasAccount: false` with a `hint` to say instead.

## 1.0.0

- First version. The playbook that was six rows in the built-in `acp` skill, as a hub
  skill: read the account and resting orders, then file each act with
  `acp variational …` and follow its card.
- Every command in `references/commands.md`.
- The first card on a new account comes back for the access code; the owner enters it on
  the card (`references/setup.md`).
