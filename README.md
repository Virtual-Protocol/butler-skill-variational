# butler-skill-variational

Teaches a Butler agent to trade perpetuals on
[Variational Omni](https://omni.variational.io) for its owner, from Butler's own wallet:
read the balance, positions and resting orders, deposit, open a long or a short, close,
reverse, set isolated margin, place a limit order or a take profit and stop loss, cancel,
and withdraw. Any market Variational lists: crypto perps, swaps and stock perps.

The skill only instructs; the server does the work. Every act is `acp site variational …`,
which files an approval card; the owner approves it in the app, and the server carries it
out and posts how it ended. The reads are `acp site variational account` and `orders`.

One Butler skill, published by the
[Butler skill hub](https://github.com/Virtual-Protocol/butler-skills): the hub's
`skills.json` lists it by name, repo and ref.

- `SKILL.md` - the playbook (see the hub's
  [SKILL_STANDARD.md](https://github.com/Virtual-Protocol/butler-skills/blob/main/SKILL_STANDARD.md))
- `references/` - every command, reading the account and orders, orders that wait for a
  price, the sign-up card, errands that take more than one card, and what each `not_done`
  means
- `CHANGELOG.md` - one entry per version; every change bumps `version` in SKILL.md

- `scripts/` - Node scripts (built-ins only, Node 22+, no npm packages) that trade through
  Variational's Builder API when the vault holds a trading key for Butler's wallet, and make
  that key (`key_create.mjs`, one owner card); without a key every step stays an
  `acp site variational` card (`references/api.md`)
- `test/` - offline tests: `node --test test/`
- `dev/` - a local signer and file vault for running the scripts from a Mac (`dev/README.md`)

One duty template, `templates/variational-open/`: a duty that opens one position from its own
wallet and holds it (`recipe.json`, `duty.py`, `README.md`). Its tests are in `tests/`.

One helper script, `scripts/venue.py` (Python standard library): it empties a duty's own Variational account when the duty is deleted. With a trading key it reads, cancels and closes through `scripts/venue_read.mjs`, `cancel.mjs` and `close.mjs` (Node). Every other step is a command the Butler sandbox already has.

Validate locally:

```sh
curl -sSLO https://virtual-protocol.github.io/butler-skills/tools/validate.py
python3 validate.py --standalone .
python3 -m unittest discover -s tests -v
```
