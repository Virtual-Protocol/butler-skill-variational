Farms one Variational Omni market from the duty's own wallet. Each round opens a position at
the market, holds it `HOLD_MIN` minutes, and closes it at the market. It stops after `MAX_ROUNDS`
rounds. It needs the `variational` skill installed: deleting the duty runs that skill's teardown.

```text
Base USDC → Arbitrum → sign up → read fee and smallest order → deposit → open → hold → close → again
```

## Filing

This template is filed differently from most. The generic advice to leave out `wallet` and
`fundUsdc` and send `spendBasis` does not apply here: Variational refuses a duty on the main
wallet (`SITE_DUTY_NOT_ALLOWED`).

```json
{"recipe": "variational-farm", "params": {"MARKET": "ETH", "MODE": "alternate"},
 "wallet": "new", "fundUsdc": 5, "autoExecute": true,
 "triggers": [{"kind": "timer", "intervalSeconds": 300}]}
```

- `"wallet": "new"`, `fundUsdc` (USDC on Base) and `"autoExecute": true`, every time. No
  `spendBasis`, no start card. The funding card is the owner's one approval.
- A 5-minute timer. The duty spends no browser session on a quiet tick.
- Before filing, the owner hears three things: the duty's own wallet signs by itself; it signs
  that wallet up on Variational, which accepts Variational's Terms; the wallet's balance is the
  most it can lose.
- `fundUsdc` is the money in play. About $0.20 to $0.50 of a $5 run goes to fees.

## What it does

- **Setup.** The funding card's USDC moves from Base to the wallet's own address on Arbitrum,
  one `acp trade` that names the wallet. The wallet signs up on Variational. One `account
  --market` read gives the transfer fee and the market's smallest order. One deposit sends the
  Arbitrum USDC in, rounded down to the cent. Round 1 opens about 10 minutes after approval.
- **Size.** `SIZE_USD`, or 90% of what the deposit put in, times `LEVERAGE`. Fixed for the run.
  Below the market's smallest order, it stops before the deposit.
- **Rounds.** `MODE` `long` or `short` opens that side every round. `alternate` opens a long,
  then a short, then a long. Each round is one `open` and one `close`: two browser sessions.
- **Browser sessions.** At most 8 rounds open in any 24 hours, so a day costs at most about 19
  sessions. When the owner's sessions run low, Variational holds the open and the duty waits an
  hour. A close still runs.
- **Market hours.** A closed market waits an hour and tries again.
- **Finish.** After the last close it says the rounds and the result on price moves, before
  fees. The money stays on Variational until the duty is deleted.

| Setting | Meaning |
| --- | --- |
| `MARKET` | Variational symbol, `ETH` by default |
| `MODE` | `long`, `short` or `alternate` (default, starts long) |
| `LEVERAGE` | 1 to 5, default 1 |
| `SIZE_USD` | optional; each position in dollars |
| `HOLD_MIN` | minutes each position stays open, 15 to 10080, default 180 |
| `MAX_ROUNDS` | rounds in all, 1 to 500, default 24 |

## What it will not do

- **Open twice.** Every open and close has its own key, saved before it is sent. An unclear
  answer is asked by that key, or checked with one account read, before a new key is used.
- **Deposit twice.** An unclear deposit is checked with a read, never sent again.
- **Set a take profit or stop loss.** It closes on time only. While the duty is paused, a
  position stays open on Variational with no stop. Deleting the duty closes it.
- **Withdraw.** Deleting the duty cancels, closes and withdraws by itself, then moves the money
  home.
- **Run from the main wallet, or without auto-execute.** Each ends the duty with a note.
