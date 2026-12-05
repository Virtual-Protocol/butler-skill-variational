# The API path (a trading key in the vault)

Step 0 of SKILL.md runs scripts/status.mjs once per errand. Its `data.path` decides:

- `api`: the vault holds a usable Variational trading key for Butler's wallet. Reads, open,
  close, reverse, limit, TP/SL and cancel run as this skill's scripts, signed in the
  container. No card: the owner's words are the approval, so "Never file an open without all
  three" (SKILL.md) holds before every open or limit, exactly as for a card.
- `site`: no key. Every act is `acp site variational …` (SKILL.md steps 1-4).
- `stop`: the key is expired, rejected or unreadable, or the wallet has no account for it.
  Say what `data.reason` says and file nothing.

Never ask the owner for a key, never take one pasted in chat, and never print one.

## The scripts

Each prints one JSON object: `{ok, status, data, error: {code, message, hint} | null}`.
Relay `data` in plain words; on an error, follow `error.hint`.

```sh
S="${BEVO_SKILLS_DIR:-$HOME/skills}/variational/scripts"
node "$S/status.mjs"
node "$S/account.mjs" --market <SYMBOL>
node "$S/orders.mjs" --market <SYMBOL>
node "$S/markets.mjs" --market <SYMBOL>
node "$S/open.mjs" --market <SYMBOL> --side <SIDE> --usd <USD> --leverage <N> [--margin isolated] --idempotency-key <KEY>:open
node "$S/close.mjs" --market <SYMBOL> --percent <1-100> --idempotency-key <KEY>:close
node "$S/reverse.mjs" --market <SYMBOL> --idempotency-key <KEY>:reverse
node "$S/limit.mjs" --market <SYMBOL> --side <SIDE> --price <PRICE> --usd <USD> --leverage <N> [--margin isolated] --idempotency-key <KEY>:limit
node "$S/tpsl.mjs" --market <SYMBOL> --tp <PRICE> --sl <PRICE> --idempotency-key <KEY>:tpsl
node "$S/cancel.mjs" --market <SYMBOL> --idempotency-key <KEY>:cancel
node "$S/leverage.mjs" --market <SYMBOL> --leverage <N> --idempotency-key <KEY>:lev
node "$S/key_create.mjs" --idempotency-key <KEY>
node "$S/key_revoke.mjs" --idempotency-key <KEY>
```

- scripts/status.mjs: the path, the key's expiry, and whether the account is ready.
- scripts/account.mjs: equity, cross balance, positions; `--market` adds the market's state,
  smallest order, size step, price and the position there. Withdrawable and the transfer fee
  are not in the API: they come from `acp site variational account`.
- scripts/orders.mjs: resting orders, and non-market orders of the last day.
- scripts/markets.mjs: which markets trade now; `--market` for one.
- scripts/open.mjs: a market order. `--size <COINS>` instead of `--usd`; `--side` defaults to
  long, `--leverage` to 1 (1 to 5). `--tp` and `--sl` attach a take profit and a stop loss.
  `--slippage` (default 0.01, at most 0.05) caps how far the fill may be from the mark.
  `--margin isolated` only when they ask for isolated; cross otherwise, and an add follows
  the position's mode. The API cannot switch a market's mode: when Variational has the
  market on the other mode (an isolated position closed here leaves it isolated), nothing
  is sent and the answer is `MARGIN_MODE_SITE`.
- scripts/close.mjs: no `--percent` or `--size` closes all of it. A full close also ends
  that market's TP/SL.
- scripts/reverse.mjs: flips the position at the same size. TP/SL orders are not moved:
  `data.tpslLeft` lists the ones still resting; offer a new tpsl only if they asked.
- scripts/limit.mjs: waits for the price. `--size` instead of `--usd`; `--reduce-only` only
  shrinks a position (no leverage step then). A price that would fill now is refused.
  `--margin` works as for open.mjs (never with `--reduce-only`).
- scripts/tpsl.mjs: needs a position. It cancels the old TP (or SL) it replaces, then places
  the new one for the position's size now; an add later is not covered.
- scripts/cancel.mjs: one of `--market` (all orders there), `--all`, `--order <ID>` or
  `--client-order-id <ID>`.
- scripts/leverage.mjs: only the leverage step below, on its own.
- scripts/key_create.mjs and scripts/key_revoke.mjs: Butler's own trading key (§ The key).

`<SYMBOL>` is what the owner named (`BTC`, `ETH`). A market the scripts do not handle
answers `API_MARKET_UNSUPPORTED`: use the `acp site variational` card for it.

## Keys and retries

Reads take no key. Every trade takes `--idempotency-key <KEY>:<step>`, with the errand key
of SKILL.md § Idempotency and retries. The same key never places a second order: a re-run
finds the first one and reports it. An error, a timeout or an unclear answer is never
re-run with a new key: run account.mjs and orders.mjs first.

## The leverage step

An open or a limit first makes the market's leverage what the owner asked. When Variational
already shows that leverage, nothing happens. Otherwise the script files the server's
`leverage` card with the key `<KEY>:lev` (in chat the owner approves it; an own-wallet duty
needs none) and waits for it. The card carries the key's network; a server on another network
 is refused as `ENV_MISMATCH`.

- `pending_owner_approval` or `leverage_running`: no order went out. Tell the owner to approve
  the leverage card. Once `acp site status <KEY>:lev` says `done`, run the same command with
  the same key. Never a new key while the card waits.
- `OWNER_DECLINED`: nothing happened; a new attempt needs a new errand key.
- `LEVERAGE_MISMATCH`: the order filled, but at another leverage. Tell the owner now, offer
  close.mjs, open nothing more.

## Statuses and codes

| Status or code | Say |
|---|---|
| `done`, `placed` | Relay `data`. A limit or TP/SL is placed, not filled. |
| `submitted` | Sent, not filled yet: run orders.mjs in a minute. |
| `account_pending` | Variational is still setting the account up. |
| `no_account`, `NO_ACCOUNT` | No Variational account for this key: file nothing. |
| `NO_KEY`, `KEY_EXPIRED`, `KEY_INVALID` | Use the `acp site variational` steps, or offer key_create.mjs (§ The key). |
| `KEY_SCOPE_READ` | The key only reads: use the card for this act. |
| `KEY_EXPIRING`, `KEY_ROTATE_NEEDED` (warnings) | Tell the owner the key ends in `daysLeft` days. |
| `MARKET_CLOSED`, `MARKET_CLOSE_ONLY`, `MARKET_UNKNOWN` | Say so; file nothing. |
| `SIZE_TOO_SMALL`, `SIZE_TOO_BIG` | Say the limit in `data` and ask. |
| `POSITION_CONFLICT` | They hold the other side: offer close or reverse. |
| `LIMIT_WOULD_FILL` | Offer a market open, or a price past the mark. |
| `MARGIN_MODE_SITE` | Nothing was sent. File the same act as its `acp site variational open` or `limit` card with `--margin <data.wanted>`: it switches the market and trades in one approval. |
| `MARGIN_MODE_HELD` | Their open position keeps its mode: say so; to change it they close first. |
| `MARGIN_MODE_UNSUPPORTED` | The market has only the mode in `data.marginModes`: say so and ask. |
| `ORDER_REJECTED` | Nothing filled: relay `data.reason`. |
| `ORDER_UNKNOWN`, `LEVERAGE_UNKNOWN` | It may have happened: read account and orders first. |
| `LEVERAGE_UNAVAILABLE`, `LEVERAGE_NOT_ALLOWED` | Use the `acp site variational` card. |
| `LEVERAGE_NOT_SET`, `ENV_MISMATCH`, `WALLET_MISMATCH` | Nothing was ordered: relay it. |
| `RATE_LIMITED`, `VENUE_DOWN`, `BANNED` | Try once later; never loop. |
| `DUTY_WALLET_REQUIRED` | A duty on the main wallet: nothing was sent. A Variational duty needs its own wallet. |
| `DUTY_NOT_HANDS_FREE` | The duty is not live with auto-execute: nothing was sent. It may still close and cancel. |

## The key

Butler makes its own key. The private half is made in the container, stays in Butler's
vault and is never shown, sent or asked for. The wallet that owns the Variational account
approves it: one card in chat, none in an own-wallet duty. It can read and trade, never
withdraw, and lasts up to 180 days.

`data.keyAction` of status.mjs says what to do:

| keyAction | Do |
|---|---|
| `create` | Offer it; on yes, `key_create.mjs --idempotency-key <KEY>`. |
| `rotate` | The key ends soon, ended or was refused: offer `key_create.mjs --rotate`. |
| `resume` | A key is half made: run key_create.mjs again (any errand key; it picks that one up). |
| `revoke_retired` | Duty: run key_revoke.mjs. Chat: only when the owner asks. |
| `null` | Nothing to do. |

key_create.mjs flags: `--rotate` replaces a key that still works; `--days <1-180>` (default
180); `--network testnet|prod` (default: the old key's network, else `testnet`).

| Status or code | Say |
|---|---|
| `saved` | The key is saved; trades now use it. `data.retiredKey` is the old one. |
| `done` with `data.state` `exists` | A working key is already saved; nothing filed. |
| `pending_owner_approval` | Ask the owner to approve the key card, then run the same command again. |
| `key_running` | Still being made: run the same command again in a minute. |
| `OWNER_DECLINED` | No key made; a new attempt needs a new errand key. |
| `KEY_CREATE_NOT_DONE` | No key made: relay the message. |
| `KEY_CREATE_UNKNOWN` | May exist: run the same command again later, never a new key meanwhile. A stuck half-made key: `key_revoke.mjs --public <pending public>` clears it. |
| `KEY_CREATE_UNAVAILABLE`, `VAULT_UNAVAILABLE` | Not possible here now: use the `acp site variational` steps. |
| `KEY_RETIRED_PENDING` | An older key still waits for removal: run key_revoke.mjs first, then key_create.mjs again. |
| `KEY_CREATE_BUSY` | Another key is being made: run key_create.mjs again in a minute. |

- `KEY_EXPIRING` (30 days or less) and `KEY_ROTATE_NEEDED` (7 or less) are warnings: trades
  still run. Say it once per errand and offer `--rotate`.
- After a rotation the old key still works until it ends. A duty removes it at once; in
  chat key_revoke.mjs removes it only when the owner asks (one card). It removes only a
  retired or half-made key, never the one in use (`KEY_IS_ACTIVE`). `KEY_REVOKE_NOT_DONE`,
  `KEY_REVOKE_UNKNOWN`, `KEY_REVOKE_UNAVAILABLE`: relay it; the old key ends by itself.
- In a duty, key_create.mjs and key_revoke.mjs run only on the duty's own wallet with
  auto-execute on, like trades: `DUTY_WALLET_REQUIRED` or `DUTY_NOT_HANDS_FREE`, nothing written.
- A `testnet` key trades test money. Deposit, withdraw, margin and sign-up stay
  `acp site variational` cards, and never for a `testnet` key.

## Testing

Operators only, never from chat. scripts/save_key.mjs saves a testnet key for Butler's wallet:
it takes no arguments and reads one JSON object on stdin,
`{"wallet", "public", "secret", "env": "testnet", "validUntil", "name", "scope"}`. It checks
the wallet is Butler's, the halves match, the expiry is within 181 days and Variational
accepts the key, then saves it and prints everything but the secret.
