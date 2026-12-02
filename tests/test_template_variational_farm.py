"""`templates/variational-farm/duty.py` against a stand-in `bevo` and a small Variational ledger.

Each test runs the program to the end of its ticks, or to `bevo.done()`, on a clock that moves
five minutes a tick, and reads what it sent: site actions and their keys, the bridge, notes and
status lines. The ledger answers a key it has seen with its first answer, as the server does.
"""
import json
import math
import os
import pathlib
import re
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
DUTY = ROOT / "templates" / "variational-farm" / "duty.py"
RECIPE = json.loads((ROOT / "templates" / "variational-farm" / "recipe.json").read_text())
SERVICE = "0b6f6a51-8a7e-4c39-9a2c-9d1c1f6f0c11"
WALLET = "7d3c2b1a-0000-4000-8000-000000000001"
KEY_RE = re.compile(r"^[A-Za-z0-9:_.\-]{1,128}$")
NEVER = {"points", "withdraw", "limit", "reverse", "margin", "tpsl", "cancel"}
TICK_S = 300


class Done(SystemExit):
    pass


class BevoError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class Result:
    def __init__(self, ok=True, code=None, message=None):
        self.ok, self.code, self.message = ok, code, message


class Clock:
    def __init__(self, at=1_800_000_000.0):
        self.at = at

    def now(self):
        return self.at


class Variational:
    """One duty wallet's Variational account behind `acp site variational`."""

    def __init__(self, clock, base=5.0, arb=0.0, signed_up=False, balance=0.0, fee="0.1", price=3000.0,
                 smallest_usd=3.0, status="open"):
        self.clock = clock
        self.base, self.arb, self.signed_up, self.balance = base, arb, signed_up, balance
        self.fee, self.price, self.smallest_usd, self.market_status = fee, price, smallest_usd, status
        self.position = None
        self.ledger, self.calls, self.status_asks, self.script = {}, [], [], {}
        self.trades, self.bridges, self.bridge_script = {}, [], []
        self.bridge_out = 4.476661

    def site(self, action, args, key):
        self.calls.append({"action": action, "args": dict(args), "key": key, "at": self.clock.now()})
        if key in self.ledger:
            return dict(self.ledger[key])
        planned = self.script.get(action)
        if planned:
            got = planned.pop(0)
            if isinstance(got, str):
                raise BevoError("refused: %s" % got, code=got)
            if callable(got):
                got = got(action, args, key)
            if got is not None:
                return dict(got)
        answer = getattr(self, "do_" + action)(args)
        self.ledger[key] = answer
        return dict(answer)

    def site_status(self, key):
        self.status_asks.append(key)
        return dict(self.ledger.get(key) or {"status": "not_found"})

    def facts(self):
        if not self.signed_up:
            return {"Account": "none yet"}
        out = {"Balance": "%s USDC" % self.balance, "Unrealized PnL": "0 USDC", "Withdrawable": "%s USDC" % self.balance,
               "Transfer fee": "%s USDC per deposit or withdrawal" % self.fee}
        if self.position:
            p = self.position
            out["Position ETH"] = "%s %s, entry $%s, mark $%s" % (p["side"], p["size"], "{:,.2f}".format(p["entry"]),
                                                                   "{:,.2f}".format(self.price))
        else:
            out["Positions"] = "none"
        qty = "0.001"
        texts = {
            "open": "open for trading; smallest long %s ETH (about $%s), smallest short %s ETH (about $%s); "
                    "takes at most about $50,000 more long and about $50,000 more short now" % (
                        qty, self.smallest_usd, qty, self.smallest_usd),
            "closed": "closed for trading right now: nothing can be opened or closed there until it reopens",
            "not listed": "not a market on Variational",
        }
        out["Market ETH"] = texts[self.market_status]
        return out

    def do_signup(self, args):
        self.signed_up = True
        return {"status": "done", "summary": "Variational is set up for Butler's wallet."}

    def do_account(self, args):
        return {"status": "done", "summary": "Butler's Variational account", "facts": self.facts()}

    def do_deposit(self, args):
        amount = float(args["amount"])
        if amount > self.arb + 1e-9:
            return {"status": "not_done", "summary": "deposit not done: more than the wallet holds"}
        self.arb = round(self.arb - amount, 6)
        self.balance = round(self.balance + amount - float(self.fee), 6)
        return {"status": "done", "summary": "Deposited", "data": {"op": "deposit", "amountUsd": amount}}

    def do_open(self, args):
        if self.market_status != "open":
            return {"status": "not_done", "summary": "open stopped: ETH is closed for trading right now (closed)"}
        usd = float(args["usd"])
        if usd < self.smallest_usd:
            return {"status": "not_done",
                    "summary": "open stopped: $%s is 0.0009 at %s, below Omni's minimum 0.001" % (args["usd"], self.price)}
        if self.position and self.position["side"] != args["side"]:
            return {"status": "not_done", "summary": "open stopped: a %s ETH position is open" % self.position["side"]}
        qty = math.floor(usd / self.price * 10000) / 10000
        self.position = {"side": args["side"], "size": qty, "entry": self.price}
        return {"status": "done", "summary": "Opened", "data": {
            "op": "open", "market": "ETH", "side": args["side"], "filledSize": qty, "fillPriceUsd": self.price,
            "quotedPriceUsd": self.price, "notionalUsd": round(qty * self.price, 2), "feeUsd": 0.002}}

    def do_close(self, args):
        if not self.position:
            return {"status": "not_done", "summary": "close not done: no open ETH position"}
        p, self.position = self.position, None
        return {"status": "done", "summary": "Closed", "data": {
            "op": "close", "market": "ETH", "closedSize": p["size"], "fillPriceUsd": self.price, "positionLeft": 0}}

    def bridge(self, argv, key):
        self.bridges.append(argv)
        if key in self.trades:
            return Result(True)
        planned = self.bridge_script.pop(0) if self.bridge_script else None
        if planned == "lost":
            return Result(None, "TIMEOUT", "no answer")
        self.trades[key] = "executed"
        self.base = 0.0
        self.arb = round(self.arb + self.bridge_out, 6)
        return Result(True)


class FakeBevo(types.ModuleType):
    def __init__(self, var, clock, ticks, state, prices=None):
        super().__init__("bevo")
        self.SERVICE_ID = SERVICE
        self.BevoError = BevoError
        self.SITE_PENDING = frozenset({"pending_approval", "queued", "running"})
        self.var, self.clock, self.n_ticks, self.state = var, clock, ticks, state
        self.prices = list(prices or [])
        self.notes, self.statuses, self.fails, self.logs, self.dones, self.reads = [], [], [], [], [], []

    def key(self, *parts):
        assert parts and all(p is not None and str(p) != "" for p in parts), parts
        return re.sub(r"[^A-Za-z0-9:_.\-]", "-", ":".join(str(p) for p in parts))

    def site(self, name, action, args, idempotency_key=None):
        assert name == "variational", name
        assert idempotency_key and KEY_RE.match(idempotency_key), idempotency_key
        assert all(isinstance(v, str) for v in args.values()), args
        return self.var.site(action, args, idempotency_key)

    def site_status(self, key):
        return self.var.site_status(key)

    def run(self, argv, timeout=300):
        assert argv[:2] == ["acp", "trade"], argv
        return self.var.bridge(argv, argv[argv.index("--idempotency-key") + 1])

    def settled(self, key, route=None, wait=0, again=False):
        return "executed" if self.var.trades.get(key) == "executed" else "unknown"

    def exec_status(self, key, route="trade"):
        return {"state": "executed" if key in self.var.trades else "not_found"}

    def failure(self, key, route=None):
        return None

    def read(self, path, params=None):
        self.reads.append((path, dict(params or {})))
        assert path == "/wallets", path
        balances = [{"chainId": 8453, "symbol": "USDC", "amount": str(self.var.base)},
                    {"chainId": 42161, "symbol": "USDC", "amount": str(self.var.arb)}]
        return {"wallets": [
            {"walletId": "other", "boundDutyId": None, "chainType": "ethereum", "status": "active", "balances": []},
            {"walletId": WALLET, "boundDutyId": SERVICE, "chainType": "ethereum", "status": "active",
             "balances": [b for b in balances if float(b["amount"]) > 0]},
        ]}

    def ticks(self):
        for _ in range(self.n_ticks):
            self.clock.at += TICK_S
            if self.prices:
                self.var.price = self.prices.pop(0)
            yield object()

    def status(self, next, last=None, next_at=None, **values):
        self.statuses.append((next, values))

    def notify(self, text, quiet=False, push=None, **values):
        self.notes.append((text, values))

    def fail(self, reason):
        self.fails.append(reason)

    def log(self, message):
        self.logs.append(message)

    def done(self, summary=None, **values):
        self.dones.append((summary, values))
        raise Done(0)


PARAMS = {"MARKET": "ETH", "MODE": "alternate", "HOLD_MIN": 15}


def ready_state(**extra):
    return {"signed_up": True, "fee": "0.1", "market": "open", "smallest": {"long": 3.0, "short": 3.0},
            "deposit": 4.37, "size": 3.93, "reads": 1, **extra}


def ready_var(clock, **kw):
    return Variational(clock, base=0.0, signed_up=True, balance=4.37, **kw)


def run(var, clock, ticks=3, params=None, state=None, prices=None):
    fake = FakeBevo(var, clock, ticks, state if state is not None else {}, prices)
    old_bevo, saved = sys.modules.get("bevo"), os.environ.get("PARAMS")
    sys.modules["bevo"] = fake
    os.environ["PARAMS"] = json.dumps({**PARAMS, **(params or {})})
    try:
        with mock.patch("time.time", clock.now):
            exec(compile(DUTY.read_text(), str(DUTY), "exec"), {"__name__": "__main__"})
    except Done:
        pass
    finally:
        if saved is None:
            os.environ.pop("PARAMS", None)
        else:
            os.environ["PARAMS"] = saved
        if old_bevo is None:
            sys.modules.pop("bevo", None)
        else:
            sys.modules["bevo"] = old_bevo
    return fake


def calls(var, action):
    return [c for c in var.calls if c["action"] == action]


def opt(argv, name):
    return argv[argv.index(name) + 1]


def k(*parts):
    return ":".join(["vf", SERVICE] + [str(p) for p in parts])


class VariationalFarmTest(unittest.TestCase):
    def test_setup_end_to_end_then_round_one_opens_long(self):
        clock = Clock()
        var = Variational(clock)
        fake = run(var, clock, ticks=2)
        self.assertEqual(len(var.bridges), 1)
        bridge = var.bridges[0]
        self.assertEqual([opt(bridge, f) for f in ("--chain-in", "--chain-out", "--wallet", "--idempotency-key",
                                                   "--amount-in")],
                         ["8453", "42161", WALLET, k("bridge", 0), "5"])
        self.assertEqual([c["action"] for c in var.calls], ["signup", "account", "deposit", "open"])
        self.assertEqual(var.calls[1]["args"], {"market": "ETH"})
        deposit = calls(var, "deposit")[0]
        self.assertEqual(deposit["args"], {"amount": "4.47", "fee": "0.1"})
        opened = calls(var, "open")[0]
        self.assertEqual(opened["args"], {"market": "ETH", "usd": "3.93", "side": "long", "leverage": "1"})
        self.assertEqual(opened["key"], k("open", 1, 0))
        self.assertEqual([n for n, _ in fake.notes], ["deposited", "opened"])
        self.assertEqual(fake.dones, [])
        self.assertEqual(fake.fails, [])

    def test_alternates_waits_hold_min_and_finishes_after_max_rounds(self):
        clock = Clock()
        var = ready_var(clock)
        fake = run(var, clock, ticks=40, params={"MAX_ROUNDS": 3}, state=ready_state(),
                   prices=[3000.0] * 5 + [3030.0] * 40)
        opens, closes = calls(var, "open"), calls(var, "close")
        self.assertEqual([c["args"]["side"] for c in opens], ["long", "short", "long"])
        self.assertEqual([c["key"] for c in opens], [k("open", r, 0) for r in (1, 2, 3)])
        self.assertEqual([c["key"] for c in closes], [k("close", r, 0) for r in (1, 2, 3)])
        for o, c in zip(opens, closes):
            self.assertGreaterEqual(c["at"] - o["at"], 15 * 60)
        name, values = fake.dones[-1]
        self.assertEqual((name, values["rounds"]), ("finished", 3))
        self.assertIsInstance(values["total"], float)
        self.assertEqual(len([n for n, _ in fake.notes if n == "closed_one"]), 2)
        self.assertEqual({c["action"] for c in var.calls} & NEVER, set())
        self.assertIsNone(var.position)

    def test_mode_short_opens_a_short_every_round(self):
        clock = Clock()
        var = ready_var(clock)
        run(var, clock, ticks=30, params={"MODE": "short", "MAX_ROUNDS": 2}, state=ready_state())
        self.assertEqual([c["args"]["side"] for c in calls(var, "open")], ["short", "short"])

    def test_unknown_open_is_read_before_any_new_key(self):
        clock = Clock()
        var = ready_var(clock)

        def landed(action, args, key):
            var.do_open(args)
            return {"status": "unknown", "summary": "the result is unclear"}
        var.script["open"] = [landed]
        fake = run(var, clock, ticks=3, state=ready_state())
        self.assertEqual(len(calls(var, "open")), 1)
        self.assertEqual(len(calls(var, "account")), 1)
        self.assertIn("opened", [n for n, _ in fake.notes])
        self.assertEqual(fake.state["opened"]["side"], "long")

        clock = Clock()
        var = ready_var(clock)
        var.script["open"] = [{"status": "unknown", "summary": "the result is unclear"}]
        run(var, clock, ticks=3, state=ready_state())
        self.assertEqual([c["key"] for c in calls(var, "open")], [k("open", 1, 0), k("open", 1, 1)])
        self.assertEqual(len(calls(var, "account")), 1)

    def test_pending_and_unknown_outcome_are_asked_by_the_same_key(self):
        clock = Clock()
        var = ready_var(clock)

        def queued(action, args, key):
            var.ledger[key] = var.do_open(args)
            return {"status": "queued", "idempotencyKey": key}
        var.script["open"] = [queued]
        fake = run(var, clock, ticks=1, state=ready_state())
        self.assertEqual(len(calls(var, "open")), 1)
        self.assertEqual(var.status_asks, [k("open", 1, 0)])
        self.assertIn("opened", [n for n, _ in fake.notes])

        clock = Clock()
        var = ready_var(clock)

        def lost(action, args, key):
            var.ledger[key] = var.do_open(args)
            return {"status": "unknown_outcome", "ok": False, "idempotencyKey": key}
        var.script["open"] = [lost]
        fake = run(var, clock, ticks=1, state=ready_state())
        self.assertEqual([c["key"] for c in calls(var, "open")], [k("open", 1, 0), k("open", 1, 0)])
        self.assertIn("opened", [n for n, _ in fake.notes])

    def test_refusals_keep_the_key_or_stop_with_a_note(self):
        clock = Clock()
        var = ready_var(clock)
        var.script["open"] = ["VARIATIONAL_DUTY_BROWSER_RESERVE"]
        fake = run(var, clock, ticks=13, state=ready_state())
        opens = calls(var, "open")
        self.assertEqual([c["key"] for c in opens], [k("open", 1, 0), k("open", 1, 0)])
        self.assertGreaterEqual(opens[1]["at"] - opens[0]["at"], 3600)
        self.assertIn("saving_sessions", [s for s, _ in fake.statuses])

        clock = Clock()
        var = ready_var(clock)
        var.script["open"] = ["VARIATIONAL_DUTY_NOT_RUNNING"]
        fake = run(var, clock, ticks=1, state=ready_state())
        self.assertEqual([c["key"] for c in calls(var, "open")], [k("open", 1, 0), k("open", 1, 0)])
        self.assertEqual((fake.dones, fake.fails), ([], []))

        for code, note in (("VARIATIONAL_DUTY_NOT_AUTO", "needs_auto"), ("SITE_DUTY_NOT_ALLOWED", "needs_own_wallet")):
            clock = Clock()
            var = ready_var(clock)
            var.script["open"] = [code]
            fake = run(var, clock, ticks=2, state=ready_state())
            self.assertEqual(fake.dones, [(note, {})])
            self.assertIsNone(fake.state["pending"])

    def test_refused_opens_too_small_and_a_size_below_the_smallest_at_setup(self):
        clock = Clock()
        var = ready_var(clock)
        var.script["open"] = [{"status": "not_done", "summary": "open stopped: Variational turned the order down"}] * 3
        fake = run(var, clock, ticks=5, state=ready_state())
        self.assertEqual([c["key"] for c in calls(var, "open")], [k("open", 1, t) for t in range(3)])
        self.assertEqual(fake.dones[-1][0], "open_failed")
        self.assertIn("turned the order down", fake.dones[-1][1]["why"])

        clock = Clock()
        var = ready_var(clock, smallest_usd=4.5)
        fake = run(var, clock, ticks=2, state=ready_state())
        self.assertEqual(len(calls(var, "open")), 1)
        self.assertEqual(fake.dones[-1], ("too_small", {"size": 3.93, "market": "ETH"}))

        clock = Clock()
        var = Variational(clock, smallest_usd=4.5)
        fake = run(var, clock, ticks=3)
        self.assertEqual(calls(var, "deposit"), [])
        self.assertEqual(fake.dones[-1][0], "too_small")

    def test_close_with_no_position_counts_the_round_and_opens_the_next(self):
        clock = Clock()
        var = ready_var(clock)

        def gone(action, args, key):
            var.position = None
            return None
        var.script["close"] = [gone]
        fake = run(var, clock, ticks=6, params={"MAX_ROUNDS": 3}, state=ready_state())
        self.assertIn(("closed_elsewhere", {"round": 1, "market": "ETH"}), fake.notes)
        self.assertEqual([c["args"]["side"] for c in calls(var, "open")], ["long", "short"])

    def test_an_unclear_deposit_is_never_sent_twice(self):
        clock = Clock()
        var = Variational(clock)

        def landed(action, args, key):
            var.do_deposit(args)
            return {"status": "unknown", "summary": "the result is unclear"}
        var.script["deposit"] = [landed]
        fake = run(var, clock, ticks=4)
        self.assertEqual(len(calls(var, "deposit")), 1)
        self.assertEqual(fake.state["deposit"], 4.37)
        self.assertEqual(len(calls(var, "open")), 1)

        clock = Clock()
        var = Variational(clock)
        var.script["deposit"] = [{"status": "unknown", "summary": "the result is unclear"}]
        fake = run(var, clock, ticks=4)
        self.assertEqual(len(calls(var, "deposit")), 1)
        self.assertEqual(fake.dones, [])
        var.do_deposit({"amount": "4.47"})
        fake = run(var, clock, ticks=6, state=fake.state)
        self.assertEqual(len(calls(var, "deposit")), 1)
        self.assertGreaterEqual(len(calls(var, "open")), 1)
        self.assertNotIn("bridging", [s for s, _ in fake.statuses])

        clock = Clock()
        var = Variational(clock)
        var.script["deposit"] = [{"status": "unknown", "summary": "the result is unclear"}]
        fake = run(var, clock, ticks=20)
        self.assertEqual(len(calls(var, "deposit")), 1)
        self.assertEqual(fake.dones[-1][0], "setup_failed")
        self.assertEqual(calls(var, "open"), [])
        self.assertLessEqual(len(calls(var, "account")), 8)

    def test_status_and_notes_fit_the_servers_1024_char_env_value(self):
        recipe = json.loads((DUTY.parent / "recipe.json").read_text())
        for field in ("status", "notes"):
            self.assertLessEqual(len(json.dumps(recipe[field], separators=(",", ":"))), 1024, field)

    def test_at_most_eight_opens_in_any_24_hours(self):
        clock = Clock()
        var = ready_var(clock)
        fake = run(var, clock, ticks=320, params={"MAX_ROUNDS": 30}, state=ready_state())
        times = [c["at"] for c in calls(var, "open")]
        self.assertGreater(len(times), 8)
        for t in times:
            self.assertLessEqual(len([u for u in times if t <= u < t + 86400]), 8)
        self.assertIn("saving_sessions", [s for s, _ in fake.statuses])

    def test_a_clear_round_costs_two_browser_sessions(self):
        clock = Clock()
        var = ready_var(clock)
        run(var, clock, ticks=30, params={"MAX_ROUNDS": 4}, state=ready_state())
        self.assertEqual([c["action"] for c in var.calls], ["open", "close"] * 4)
        self.assertEqual(var.status_asks, [])

    def test_every_key_fits_the_grammar_and_read_keys_never_repeat(self):
        clock = Clock()
        var = Variational(clock)
        var.script["open"] = [{"status": "unknown"}, {"status": "unknown"}]
        fake = run(var, clock, ticks=40, params={"MAX_ROUNDS": 3})
        keys = [c["key"] for c in var.calls] + [opt(b, "--idempotency-key") for b in var.bridges]
        self.assertTrue(all(KEY_RE.match(x) and len(x) <= 128 for x in keys), keys)
        reads = [c["key"] for c in calls(var, "account")]
        self.assertGreaterEqual(len(reads), 3)
        self.assertEqual(len(reads), len(set(reads)))
        self.assertEqual(fake.dones[-1][0], "finished")

    def test_the_recipe_names_every_note_status_and_setting_the_code_uses(self):
        code = DUTY.read_text()
        used_status = set(re.findall(r'bevo\.status\("(\w+)"', code))
        used_notes = set(re.findall(r'bevo\.(?:done|notify)\("(\w+)"', code))
        self.assertEqual(sorted(used_status - set(RECIPE["status"])), [])
        self.assertEqual(sorted(used_notes - set(RECIPE["notes"])), [])
        self.assertEqual(sorted(set(RECIPE["notes"]) - used_notes), [])
        settings = set(re.findall(r'PARAMS\.get\("(\w+)"\)', code))
        self.assertEqual(settings, set(RECIPE["params"]["properties"]))
        self.assertLessEqual(len(RECIPE["status"]), 12)
        self.assertLessEqual(len(RECIPE["notes"]), 16)

    def test_bad_settings_stop_once_with_the_reason(self):
        for params, words in (({"MODE": "both"}, "MODE"), ({"LEVERAGE": 6}, "LEVERAGE"), ({"HOLD_MIN": 5}, "HOLD_MIN"),
                              ({"MAX_ROUNDS": 0}, "MAX_ROUNDS"), ({"SIZE_USD": 0.5}, "SIZE_USD"),
                              ({"MARKET": "ETH/USD"}, "MARKET")):
            clock = Clock()
            var = Variational(clock)
            fake = run(var, clock, ticks=3, params=params)
            self.assertEqual(len(fake.dones), 1)
            self.assertEqual(fake.dones[0][0], "bad_settings")
            self.assertIn(words, fake.dones[0][1]["why"])
            self.assertEqual((var.calls, var.bridges), ([], []))


if __name__ == "__main__":
    unittest.main()
