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
node "$S/open.mjs" --market <SYMBOL> --side <SIDE> --usd <USD> --leverage <N> --idempotency-key <KEY>:open
node "$S/close.mjs" --market <SYMBOL> --percent <1-100> --idempotency-key <KEY>:close
node "$S/reverse.mjs" --market <SYMBOL> --idempotency-key <KEY>:reverse
node "$S/limit.mjs" --market <SYMBOL> --side <SIDE> --price <PRICE> --usd <USD> --leverage <N> --idempotency-key <KEY>:limit
node "$S/tpsl.mjs" --market <SYMBOL> --tp <PRICE> --sl <PRICE> --idempotency-key <KEY>:tpsl
node "$S/cancel.mjs" --market <SYMBOL> --idempotency-key <KEY>:cancel
node "$S/leverage.mjs" --market <SYMBOL> --leverage <N> --idempotency-key <KEY>:lev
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
- scripts/close.mjs: no `--percent` or `--size` closes all of it. A full close also ends
  that market's TP/SL.
- scripts/reverse.mjs: flips the position at the same size. TP/SL orders are not moved:
  `data.tpslLeft` lists the ones still resting; offer a new tpsl only if they asked.
- scripts/limit.mjs: waits for the price. `--size` instead of `--usd`; `--reduce-only` only
  shrinks a position (no leverage step then). A price that would fill now is refused.
- scripts/tpsl.mjs: needs a position. It cancels the old TP (or SL) it replaces, then places
  the new one for the position's size now; an add later is not covered.
- scripts/cancel.mjs: one of `--market` (all orders there), `--all`, `--order <ID>` or
  `--client-order-id <ID>`.
- scripts/leverage.mjs: only the leverage step below, on its own.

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
| `NO_KEY`, `KEY_EXPIRED`, `KEY_INVALID` | Use the `acp site variational` steps; the key needs replacing. |
| `KEY_SCOPE_READ` | The key only reads: use the card for this act. |
| `KEY_EXPIRING`, `KEY_ROTATE_NEEDED` (warnings) | Tell the owner the key ends in `daysLeft` days. |
| `MARKET_CLOSED`, `MARKET_CLOSE_ONLY`, `MARKET_UNKNOWN` | Say so; file nothing. |
| `SIZE_TOO_SMALL`, `SIZE_TOO_BIG` | Say the limit in `data` and ask. |
| `POSITION_CONFLICT` | They hold the other side: offer close or reverse. |
| `LIMIT_WOULD_FILL` | Offer a market open, or a price past the mark. |
| `ORDER_REJECTED` | Nothing filled: relay `data.reason`. |
| `ORDER_UNKNOWN`, `LEVERAGE_UNKNOWN` | It may have happened: read account and orders first. |
| `LEVERAGE_UNAVAILABLE`, `LEVERAGE_NOT_ALLOWED` | Use the `acp site variational` card. |
| `LEVERAGE_NOT_SET`, `ENV_MISMATCH`, `WALLET_MISMATCH` | Nothing was ordered: relay it. |
| `RATE_LIMITED`, `VENUE_DOWN`, `BANNED` | Try once later; never loop. |

## The key

- A key lasts about 180 days. `KEY_EXPIRING` (30 days or less) and `KEY_ROTATE_NEEDED`
  (7 or less) are warnings: trades still run. Say it once per errand.
- Rotation is not automatic yet: an expired key stops the API path, and the owner needs a
  new one made outside the chat.
- A `testnet` key trades test money. Deposit, withdraw, margin and sign-up stay
  `acp site variational` cards, and never for a `testnet` key.

## Testing

Operators only, never from chat. scripts/save_key.mjs saves a testnet key for Butler's wallet:
it takes no arguments and reads one JSON object on stdin,
`{"wallet", "public", "secret", "env": "testnet", "validUntil", "name", "scope"}`. It checks
the wallet is Butler's, the halves match, the expiry is within 181 days and Variational
accepts the key, then saves it and prints everything but the secret.
