Opens one Variational position from the duty's own wallet and holds it. It is the only way a
duty signs up, deposits or opens on Variational: hand-written duty code that calls `signup`,
`deposit`, `open` or `tpsl` is refused at filing. It needs the `variational` skill installed:
deleting the duty runs that skill's teardown, which closes the position and brings the money home.

```text
read → sign up (only if no account) → read → Base USDC to Arbitrum → deposit once
→ trading key (made once) → key read → open through the API → done
  (no key possible: browser read → browser open)
```

## Filing

```json
{"recipe": "variational-open@3.1.1", "params": {"MARKET": "ETH", "SIDE": "long", "LEVERAGE": 1,
 "VARIATIONAL_SCRIPTS": "<full path>"}, "wallet": "new", "fundUsdc": 5, "autoExecute": true,
 "triggers": [{"kind": "timer", "intervalSeconds": 300}]}
```

- `recipe` is the ref `recipe_search "variational"` returns. No `code`, no `brief`: a rewrite
  is refused.
- `"wallet": "new"`, `fundUsdc` (USDC on Base) and `"autoExecute": true`, every time. No
  `spendBasis`, no start card. Variational refuses a duty on the main wallet.
- `fundUsdc` is exactly the money the owner named. "$5 on ETH" is `fundUsdc: 5` with no
  `SIZE_USD`: the position is 90% of what lands on Variational, times `LEVERAGE` ($4.87
  landed opens $4.38 at 1x).
- `SIZE_USD` only when the owner names a position size ("a $15 position with $10 at 2x"),
  at most about 90% of `fundUsdc` × `LEVERAGE`.
- `LEVERAGE` 1 unless the owner names one, at most 5.
- `VARIATIONAL_SCRIPTS` is what `echo ${BEVO_SKILLS_DIR:-$HOME/skills}/variational/scripts`
  prints. Wrong or missing, it opens in the browser.
- A 5-minute timer. A quiet tick opens no browser session.
- Before filing, the owner hears three things: the duty's own wallet signs by itself; it signs
  that wallet up on Variational, which accepts Variational's Terms; the wallet's balance is the
  most it can lose.
- Title: `Variational: {MARKET} {SIDE}, $<fund>, {LEVERAGE}x`, fund (`fundUsdc`) as a number.
  No `{SIZE_USD}` unless in params. Never name the check interval: it opens once.

## What it does

- **One step a tick.** Each tick sends at most one thing: a browser read, a sign-up, the move
  to Arbitrum, the deposit, the key or the open. Key reads send nothing.
- **API first.** After the deposit the duty makes one trading key for its wallet and opens
  through it. Without the skill's 3.1.0 scripts, the server's key cards or a key, it opens in
  the browser. The key stays for the teardown.
- **Sign-up.** Only when the read says `Account: none yet`. After it, a new read checks it.
  Still no account after 3 tries: it stops with a note.
- **Checks before money moves.** The `Market` line must be open, and the size must be at least
  its smallest order and fit the funds at `LEVERAGE`. A market that is not listed, or a size
  that cannot fit, stops it while the money is still in the duty wallet. A closed market waits
  an hour.
- **Deposit.** The wallet's Arbitrum USDC, rounded down to the cent, with the read's
  `Transfer fee`. Once.
- **Open.** At the market, at most 90% of the balance × `LEVERAGE`, only once the key sees the
  money the browser saw. Then it says the side, size, entry and leverage.
- **Already holding that market.** It counts the position as opened and opens nothing more.

## What it will not do

- **Open or deposit twice.** Every key is saved before it is sent. An API open that may have
  gone out is run again only with its own key. If the key dies, it opens in the browser only
  after two empty browser reads 5 minutes apart.
- **Sign up without a read** that says the wallet has no account, or move money before the
  account exists.
- **Set a take profit or stop loss, close, or withdraw.** The position stays open with no stop
  until the duty is deleted. Deleting the duty closes it and moves the money home.
- **Give up on one unclear answer.** It reports a failure after 6 in a row.
- **Run from the main wallet, or without auto-execute.** Each ends the duty with a note.
