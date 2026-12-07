import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "scripts"))

import venue as v

ADDRESS = "0x" + "ab" * 20
WALLET = "wal_1"
PINNED = {"BEVO_SIGNER_WALLET_ID": WALLET, "BEVO_SIGNER_ADDRESS": ADDRESS}


def position(market="ETH", margin=10.0, pnl=1.5):
    return {"market": market, "side": "long", "marginUsd": margin, "pnlUsd": pnl}


def order(order_id="o1", market="ETH", kind="limit", margin=4.0):
    return {"orderId": order_id, "market": market, "type": kind, "marginUsd": margin}


def row(positions=(), orders=(), equity=50.0, value=50.0, duty_id=None, updated="2026-12-01T10:00:00Z"):
    return {
        "siteHost": v.SITE_HOST,
        "account": ADDRESS.lower(),
        "usdValue": value,
        "dutyId": duty_id,
        "updatedAt": updated,
        "detail": {
            "kind": "perp",
            "equityUsd": equity,
            "positions": list(positions),
            "orders": list(orders),
        },
    }


def facts(withdrawable="12.5 USDC", fee="0.1 USDC per deposit or withdrawal", account=None):
    data = {"Withdrawable": withdrawable, "Transfer fee": fee}
    if account:
        data["Account"] = account
    return {"idempotencyKey": "read-key", "status": "done", "ok": True, "facts": data}


ETH_FACT = (
    "long 0.01, entry $3,000.00, mark $3,100.00, value $1,031.50, PnL +$1.00, liquidation none, "
    "cross (shares the account balance), 5x, take profit none, stop loss none"
)


def dead_facts(positions=(), orders="none", withdrawable="0.00 USDC", fee="0.1 USDC per deposit or withdrawal", key="read-key",
               balance=""):
    data = {"Balance": withdrawable if balance == "" else balance, "Withdrawable": withdrawable, "Transfer fee": fee}
    if balance is None:
        del data["Balance"]
    for market, text in positions:
        data["Position " + market] = text
    if not positions:
        data["Positions"] = "none"
    if orders is not None:
        data["Orders"] = orders
    return {"idempotencyKey": key, "status": "done", "ok": True, "facts": data}


NO_JSON = object()
NO_KEY = {"ok": True, "status": "no_key", "data": {"wallet": ADDRESS, "vaultState": "not_found"}, "error": None}


def api_position(market="ETH", side="long", margin=10.0, pnl=1.5):
    return {
        "symbol": market + "-PERP",
        "market": market,
        "side": side,
        "size": "0.01" if side == "long" else "-0.01",
        "marginMode": "cross",
        "marginUsd": margin,
        "unrealizedPnl": pnl,
    }


def api_order(order_id="o1", market="ETH", kind="limit"):
    return {
        "orderId": order_id,
        "symbol": market + "-PERP",
        "market": market,
        "type": kind,
        "side": "buy",
        "reduceOnly": False,
        "status": "open",
    }


def api_done(equity=49.88, positions=(), orders=(), env="prod"):
    data = {
        "wallet": ADDRESS,
        "env": env,
        "equity": equity,
        "positions": list(positions),
        "orders": list(orders),
        "complete": True,
    }
    return {"ok": True, "status": "done", "data": data, "error": None}


def api_error(code):
    return {"ok": False, "status": "error", "data": None, "error": {"code": code, "message": code, "hint": None}}


def node_done(status="done"):
    return {"ok": True, "status": status, "data": {}, "error": None}


class Fake:
    def __init__(self, platforms=None, duties=None, statuses=None, account=None, steps=None, api=None, api_steps=None):
        self.platforms = [] if platforms is None else platforms
        self.duties = [] if duties is None else duties
        self.statuses = statuses or {}
        self.account = account if account is not None else facts()
        self.steps = steps or {}
        self.api = NO_KEY if api is None else api
        self.api_steps = api_steps or {}
        self.status_bodies = {}
        self.calls = []

    def node(self, argv):
        script = os.path.basename(argv[1])
        if script == "venue_read.mjs":
            answer = self.api
        else:
            answer = self.api_steps.get(script, node_done())
            if isinstance(answer, dict) and "ok" not in answer:
                answer = answer.get(argv[argv.index("--market") + 1] if "--market" in argv else "all", node_done())
        if answer is NO_JSON:
            return False, "not json"
        return answer.get("ok") is True, json.dumps(answer)

    def __call__(self, argv, env, timeout):
        self.calls.append(list(argv))
        if argv[0] == "node":
            return self.node(argv)
        if argv[:3] == ["bevo-read", "get", "/platform-balances"]:
            return True, json.dumps({"platforms": self.platforms})
        if argv[:3] == ["bevo-read", "get", "/duties"]:
            return True, json.dumps({"duties": self.duties})
        if argv[:3] == ["acp", "site", "status"]:
            status = self.statuses.get(argv[3])
            if status is None:
                return False, ""
            body = dict(self.status_bodies.get(argv[3], {}))
            body.update({"idempotencyKey": argv[3], "status": status})
            return True, json.dumps(body)
        if argv[:4] == ["acp", "site", "variational", "account"]:
            return True, json.dumps(self.account)
        if argv[:3] == ["acp", "site", "variational"]:
            result = self.steps.get(argv[3], "done")
            return True, json.dumps({"status": result, "summary": "ok"})
        return False, ""

    def money_steps(self):
        return [c[3] for c in self.calls if c[:3] == ["acp", "site", "variational"] and c[3] != "account"]

    def node_steps(self):
        return [c[1:] for c in self.calls if c[0] == "node" and os.path.basename(c[1]) != "venue_read.mjs"]

    def row_reads(self):
        return [c for c in self.calls if c[:3] == ["bevo-read", "get", "/platform-balances"]]

    def browser_reads(self):
        return [c for c in self.calls if c[:4] == ["acp", "site", "variational", "account"]]


class Base(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.clock = [1_800_000_000.0]

    def fresh_home(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)

    def venue(self, fake, env=None):
        return v.Venue(run=fake, env=env or {}, now=lambda: self.clock[0], home=self.home.name)

    def check_shape(self, out):
        self.assertEqual(out["venue"], "variational")
        self.assertEqual(json.loads(json.dumps(out)), out)

    def check_precheck_shape(self, out):
        self.check_shape(out)
        for key in ("readable", "freeUsd", "inTransitUsd", "positions", "orders"):
            self.assertIn(key, out)
        for p in out["positions"]:
            self.assertEqual(sorted(p), ["closable", "key", "title", "valueUsd"])
            self.assertTrue(p["valueUsd"] is None or p["valueUsd"] >= 0)
        for o in out["orders"]:
            self.assertEqual(sorted(o), ["key", "reservedUsd", "title"])

    def check_withdraw_shape(self, out, mode):
        self.check_shape(out)
        self.assertEqual(out["mode"], mode)
        for item in out["moved"]:
            self.assertIn("txHash", item)
        for item in out["pending"]:
            self.assertIn("approvalId", item)
        for item in out["kept"]:
            self.assertIn(item["reason"], ("position_kept", "not_closable", "close_failed", "below_minimum", "refused", "unreadable"))


class PrecheckTests(Base):
    def test_no_row_is_empty(self):
        out = v.precheck(self.venue(Fake()), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertTrue(out["readable"])
        self.assertEqual((out["freeUsd"], out["inTransitUsd"], out["positions"], out["orders"]), (0, 0, [], []))

    def test_solana_is_empty_without_reads(self):
        fake = Fake()
        out = v.precheck(self.venue(fake), WALLET, "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")
        self.check_precheck_shape(out)
        self.assertTrue(out["readable"])
        self.assertEqual(fake.calls, [])

    def test_positions_and_orders_are_mapped(self):
        fake = Fake(platforms=[row([position()], [order()], equity=60.0, value=60.0)])
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertEqual(out["positions"], [{"key": "pos:ETH", "title": "ETH long", "valueUsd": 11.5, "closable": True}])
        self.assertEqual(out["orders"], [{"key": "order:o1", "title": "ETH limit order", "reservedUsd": 4.0}])
        self.assertEqual(out["freeUsd"], 48.5)

    def test_small_cash_is_held(self):
        fake = Fake(platforms=[row(equity=0.5, value=0.5)])
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertEqual(out["freeUsd"], 0)
        self.assertEqual(out["held"][0]["valueUsd"], 0.5)

    def test_cash_in_the_minimum_band_is_held_with_default_fee(self):
        fake = Fake(platforms=[row(equity=1.2, value=1.2)])
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.assertEqual(out["freeUsd"], 0)
        self.assertEqual(out["held"][0]["valueUsd"], 1.2)

    def test_cash_band_follows_the_saved_fee(self):
        venue = self.venue(Fake(platforms=[row(equity=1.2, value=1.2)]))
        venue.save_fee(WALLET, 0.1)
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertEqual(out["freeUsd"], 1.2)
        self.assertEqual(out["held"], [])
        venue.save_fee(WALLET, 1.0)
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertEqual(out["freeUsd"], 0)
        self.assertEqual(len(out["held"]), 1)

    def test_withdraw_unknown_clears_when_row_is_empty_and_newer(self):
        fake = Fake(platforms=[row(equity=0, value=0, updated="2026-12-01T10:00:00Z")], statuses={"k1": "unknown"})
        venue = self.venue(fake)
        filed = int(v.parse_time("2026-12-01T09:00:00Z"))
        self.clock[0] = filed + 60
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": filed})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertTrue(out["readable"])

    def test_old_withdraw_unknown_is_ignored(self):
        venue = self.venue(Fake(statuses={"k1": "unknown"}))
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0]) - v.STATE_TTL_S - 5})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertTrue(out["readable"])

    def test_tearing_down_with_stale_row_is_to_be_checked(self):
        duties = [{"id": "d1", "disabledReason": "tearing_down", "enabledChangedAt": "2026-12-01T11:00:00Z"}]
        fake = Fake(platforms=[row(duty_id="d1", updated="2026-12-01T10:00:00Z", value=0, equity=0)], duties=duties)
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertEqual(out["positions"][0]["title"], "Variational account (to be checked)")
        self.assertTrue(out["positions"][0]["closable"])

    def test_tearing_down_with_fresh_row_is_not_flagged(self):
        duties = [{"id": "d1", "disabledReason": "tearing_down", "enabledChangedAt": "2026-12-01T09:00:00Z"}]
        fake = Fake(platforms=[row(duty_id="d1", updated="2026-12-01T10:00:00Z", value=0, equity=0)], duties=duties)
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.assertEqual(out["positions"], [])

    def test_withdraw_running_counts_as_in_transit(self):
        venue = self.venue(Fake(statuses={"k1": "running"}))
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertTrue(out["readable"])
        self.assertEqual(out["inTransitUsd"], 7.25)

    def test_old_withdraw_still_running_reports_in_transit(self):
        venue = self.venue(Fake(statuses={"k1": "running"}))
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0]) - v.STATE_TTL_S - 5})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertTrue(out["readable"])
        self.assertEqual(out["inTransitUsd"], 7.25)

    def test_expired_settled_step_is_cleared_once_and_keeps_fee(self):
        fake = Fake(statuses={"k1": "done"})
        venue = self.venue(fake)
        venue.save_fee(WALLET, 0.1)
        venue.save_state(WALLET, {"step": "close", "key": "k1", "filedAt": int(self.clock[0]) - v.STATE_TTL_S - 5})
        v.precheck(venue, WALLET, ADDRESS)
        self.assertEqual(len([c for c in fake.calls if c[:3] == ["acp", "site", "status"]]), 1)
        self.assertIsNone(venue.load_state(WALLET))
        self.assertEqual(venue.load_fee(WALLET), 0.1)
        fake.calls.clear()
        v.precheck(venue, WALLET, ADDRESS)
        self.assertEqual([c for c in fake.calls if c[:3] == ["acp", "site", "status"]], [])
        self.assertEqual(venue.load_fee(WALLET), 0.1)

    def test_expired_withdraw_with_failed_status_read_stays_unreadable(self):
        venue = self.venue(Fake())
        venue.save_state(
            WALLET, {"step": "withdraw", "key": "k9", "amountUsd": 7.25, "filedAt": int(self.clock[0]) - v.STATE_TTL_S - 5}
        )
        out = v.precheck(venue, WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertFalse(out["readable"])
        self.assertEqual(venue.load_state(WALLET)["key"], "k9")

    def test_withdraw_unknown_is_unreadable(self):
        venue = self.venue(Fake(statuses={"k1": "unknown"}))
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertFalse(out["readable"])
        self.assertEqual(out["reason"], "withdrawal unconfirmed")

    def test_other_step_in_flight_is_an_order_row(self):
        venue = self.venue(Fake(statuses={"k2": "queued"}))
        venue.save_state(WALLET, {"step": "close", "key": "k2", "market": "ETH", "filedAt": int(self.clock[0])})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertEqual(out["orders"][0]["title"], "Variational close in progress")

    def test_read_failure_is_unreadable(self):
        class Down(Fake):
            def __call__(self, argv, env, timeout):
                return False, ""

        out = v.precheck(self.venue(Down()), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertFalse(out["readable"])


class WithdrawTests(Base):
    def test_pin_mismatch_is_refused(self):
        fake = Fake(platforms=[row([position()])])
        out = v.withdraw(self.venue(fake, env={"BEVO_SIGNER_WALLET_ID": "other", "BEVO_SIGNER_ADDRESS": ADDRESS}), WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(out["kept"][0]["reason"], "refused")
        self.assertEqual(fake.calls, [])

    def test_missing_pin_is_refused(self):
        fake = Fake()
        out = v.withdraw(self.venue(fake, env={}), WALLET, ADDRESS, "cash")
        self.assertEqual(out["kept"][0]["reason"], "refused")
        self.assertEqual(fake.calls, [])

    def test_all_cancels_then_closes_then_withdraws(self):
        fake = Fake(platforms=[row([position()], [order()])])
        venue = self.venue(fake, env=PINNED)
        first = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(first, "all")
        self.assertEqual(fake.money_steps(), ["cancel"])
        self.assertEqual(first["moved"][0]["key"], "orders:ETH")

        fake.platforms = [row([position()], [])]
        second = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(second, "all")
        self.assertEqual(fake.money_steps(), ["cancel", "close"])
        self.assertEqual(second["moved"][0]["key"], "pos:ETH")

        fake.platforms = [row([], [])]
        third = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(third, "all")
        self.assertEqual(fake.money_steps(), ["cancel", "close", "withdraw"])
        call = [c for c in fake.calls if c[3:4] == ["withdraw"]][0]
        self.assertEqual(call[call.index("--amount") + 1], "12.50")
        self.assertEqual(call[call.index("--fee") + 1], "0.1")
        self.assertEqual(third["moved"][0]["valueUsd"], 12.5)

    def test_withdraw_still_running_is_pending_and_recorded(self):
        fake = Fake(platforms=[row([], [])], steps={"withdraw": "running"})
        venue = self.venue(fake, env=PINNED)
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(out["pending"][0]["valueUsd"], 12.5)
        state = venue.load_state(WALLET)
        self.assertEqual((state["step"], state["amountUsd"]), ("withdraw", 12.5))
        self.assertTrue(state["key"].startswith("var-td:%s:withdraw:" % WALLET))

    def test_in_flight_step_returns_pending_without_filing(self):
        fake = Fake(platforms=[row([], [])], statuses={"k1": "running"})
        venue = self.venue(fake, env=PINNED)
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 5.0, "filedAt": int(self.clock[0])})
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.assertEqual(len(out["pending"]), 1)
        self.assertEqual(fake.money_steps(), [])

    def test_below_minimum_is_kept(self):
        fake = Fake(platforms=[row([], [])], account=facts(withdrawable="0.8 USDC"))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(out["kept"][0]["reason"], "below_minimum")
        self.assertEqual(fake.money_steps(), [])

    def test_fee_pushes_the_minimum_up(self):
        fake = Fake(platforms=[row([], [])], account=facts(withdrawable="1.2 USDC", fee="1.0 USDC per deposit or withdrawal"))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.assertEqual(out["kept"][0]["reason"], "below_minimum")

    def withdraw_amount(self, withdrawable):
        fake = Fake(platforms=[row([], [])], account=facts(withdrawable=withdrawable))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        call = [c for c in fake.calls if c[3:4] == ["withdraw"]][0]
        return call[call.index("--amount") + 1], out

    def test_amount_rounds_down_to_cents(self):
        self.assertEqual(self.withdraw_amount("12.505921 USDC")[0], "12.50")
        self.assertEqual(self.withdraw_amount("18.736")[0], "18.73")
        self.assertEqual(self.withdraw_amount("20.00")[0], "20.00")
        self.assertEqual(self.withdraw_amount("12.50 USDC")[0], "12.50")
        self.assertEqual(self.withdraw_amount("12.509999")[1]["moved"][0]["valueUsd"], 12.5)

    def test_unknown_withdraw_with_empty_account_clears(self):
        fake = Fake(
            platforms=[row([], [], equity=0, value=0)],
            account=facts(withdrawable="0.00 USDC"),
            statuses={"k1": "unknown"},
        )
        venue = self.venue(fake, env=PINNED)
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual((out["moved"], out["pending"], out["kept"]), ([], [], []))
        self.assertIsNone(venue.load_state(WALLET))
        self.assertEqual(venue.load_fee(WALLET), 0.1)

    def test_unknown_withdraw_with_cash_stays_unreadable(self):
        fake = Fake(platforms=[row([], [])], statuses={"k1": "unknown"})
        venue = self.venue(fake, env=PINNED)
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.assertEqual(out["kept"][0]["reason"], "unreadable")
        self.assertEqual(fake.money_steps(), [])
        self.assertIsNotNone(venue.load_state(WALLET))

    def test_old_unknown_state_is_ignored_in_withdraw(self):
        fake = Fake(platforms=[row([], [])], statuses={"k1": "unknown"})
        venue = self.venue(fake, env=PINNED)
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0]) - v.STATE_TTL_S - 5})
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.assertEqual(fake.money_steps(), ["withdraw"])
        self.assertEqual(out["moved"][0]["valueUsd"], 12.5)

    def test_old_in_flight_state_is_ignored_in_withdraw(self):
        fake = Fake(platforms=[row([], [])], statuses={"k1": "running"})
        venue = self.venue(fake, env=PINNED)
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0]) - v.STATE_TTL_S - 5})
        v.withdraw(venue, WALLET, ADDRESS, "all")
        self.assertEqual(fake.money_steps(), ["withdraw"])

    def test_withdraw_keeps_the_fee_through_later_steps(self):
        fake = Fake(platforms=[row([], [])], account=facts(fee="0.8 USDC per deposit or withdrawal"))
        venue = self.venue(fake, env=PINNED)
        v.withdraw(venue, WALLET, ADDRESS, "all")
        self.assertEqual(venue.load_fee(WALLET), 0.8)
        self.assertIsNotNone(venue.load_state(WALLET))

    def test_cash_never_closes(self):
        fake = Fake(platforms=[row([position()], [order(kind="tp")])])
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "cash")
        self.check_withdraw_shape(out, "cash")
        self.assertEqual(fake.money_steps(), ["withdraw"])
        self.assertEqual([k["reason"] for k in out["kept"]], ["position_kept", "position_kept"])

    def test_no_account_does_nothing(self):
        fake = Fake(account=facts(account="none yet"))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual((out["moved"], out["pending"], out["kept"]), ([], [], []))
        self.assertEqual(fake.money_steps(), [])

    def test_closed_market_is_kept_not_closable(self):
        class Closed(Fake):
            def __call__(self, argv, env, timeout):
                if argv[3:4] == ["close"]:
                    return True, json.dumps({"status": "not_done", "summary": "the market is closed"})
                return super().__call__(argv, env, timeout)

        fake = Closed(platforms=[row([position("AAPL")], [])])
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(out["kept"][0]["reason"], "not_closable")

    def test_unfinished_read_is_pending(self):
        fake = Fake(account={"idempotencyKey": "rk", "status": "running"})
        venue = self.venue(fake, env=PINNED)
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(len(out["pending"]), 1)
        self.assertEqual(venue.load_state(WALLET)["step"], "read")


class ApiPrecheckTests(Base):
    def test_key_with_no_row_reads_the_live_equity(self):
        fake = Fake(api=api_done(equity=49.88))
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertTrue(out["readable"])
        self.assertEqual((out["freeUsd"], out["positions"], out["orders"], out["held"]), (49.88, [], [], []))
        self.assertEqual(fake.row_reads(), [])
        read = [c for c in fake.calls if c[0] == "node"]
        self.assertEqual(read, [["node", os.path.join(v.SCRIPT_DIR, "venue_read.mjs"), "--address", ADDRESS]])
        self.assertTrue(os.path.isabs(read[0][1]))

    def test_api_position_and_order_are_listed(self):
        fake = Fake(api=api_done(equity=60.0, positions=[api_position()], orders=[api_order()]))
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertTrue(out["readable"])
        self.assertEqual(out["positions"], [{"key": "pos:ETH", "title": "ETH long", "valueUsd": 11.5, "closable": True}])
        self.assertEqual(out["orders"], [{"key": "order:o1", "title": "ETH limit order", "reservedUsd": None}])
        self.assertEqual(out["freeUsd"], 48.5)

    def test_api_cash_in_the_minimum_band_is_held(self):
        out = v.precheck(self.venue(Fake(api=api_done(equity=1.2))), WALLET, ADDRESS)
        self.assertEqual(out["freeUsd"], 0)
        self.assertEqual(out["held"][0]["valueUsd"], 1.2)

    def test_every_api_failure_is_unreadable_even_with_an_empty_row(self):
        class BadExit(Fake):
            def node(self, argv):
                return False, json.dumps(NO_KEY)

        incomplete = api_done()
        incomplete["data"]["complete"] = False
        text_equity = api_done()
        text_equity["data"]["equity"] = "49.88"
        cases = [(code, Fake(api=api_error(code))) for code in (
            "VENUE_DOWN", "ACCOUNT_PENDING", "NO_ACCOUNT",
            "VAULT_UNAVAILABLE", "READ_INCOMPLETE", "WALLET_MISMATCH",
        )]
        cases.append(("no answer", Fake(api=NO_JSON)))
        cases.append(("no answer", BadExit()))
        cases.append(("UNEXPECTED", Fake(api=incomplete)))
        cases.append(("UNEXPECTED", Fake(api=text_equity)))
        for code, fake in cases:
            with self.subTest(code=code, fake=type(fake).__name__):
                fake.platforms = [row(equity=0, value=0)]
                out = v.precheck(self.venue(fake), WALLET, ADDRESS)
                self.check_precheck_shape(out)
                self.assertFalse(out["readable"])
                self.assertEqual(out["reason"], v.api_reason(code))
                self.assertEqual(fake.row_reads(), [])

    def test_prod_key_ignores_a_stale_empty_row(self):
        fake = Fake(platforms=[row(equity=0, value=0)], api=api_done(equity=20.0, positions=[api_position()]))
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.assertTrue(out["readable"])
        self.assertEqual([p["key"] for p in out["positions"]], ["pos:ETH"])
        self.assertEqual(fake.row_reads(), [])

    def test_testnet_key_with_a_row_is_unreadable(self):
        fake = Fake(platforms=[row(equity=0, value=0)], api=api_done(env="testnet"))
        out = v.precheck(self.venue(fake), WALLET, ADDRESS)
        self.assertFalse(out["readable"])
        self.assertEqual(len(fake.row_reads()), 1)
        clean = Fake(api=api_done(env="testnet"))
        out = v.precheck(self.venue(clean), WALLET, ADDRESS)
        self.assertTrue(out["readable"])
        self.assertEqual(out["freeUsd"], 49.88)
        down = Fake(api=api_done(env="testnet"))
        down.platforms = None
        out = v.precheck(self.venue(down), WALLET, ADDRESS)
        self.assertFalse(out["readable"])

    def test_unconfirmed_withdraw_settles_only_when_the_api_is_flat(self):
        for equity, positions, readable in ((0.0, [], True), (5.0, [], False), (0.0, [api_position()], False)):
            with self.subTest(equity=equity, positions=len(positions)):
                venue = self.venue(Fake(statuses={"k1": "unknown"}, api=api_done(equity=equity, positions=positions)))
                venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
                out = v.precheck(venue, WALLET, ADDRESS)
                self.assertEqual(out["readable"], readable)
                if not readable:
                    self.assertEqual(out["reason"], "withdrawal unconfirmed")


class ApiWithdrawTests(Base):
    def script(self, name):
        return os.path.join(v.SCRIPT_DIR, name)

    def test_all_cancels_then_closes_through_the_key_and_withdraws_nothing(self):
        fake = Fake(
            platforms=[row(equity=0, value=0)],
            api=api_done(equity=60.0, positions=[api_position("ETH"), api_position("BTC", side="short")], orders=[api_order()]),
        )
        venue = self.venue(fake, env=PINNED)
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(
            fake.node_steps(),
            [
                [self.script("cancel.mjs"), "--all", "--idempotency-key", v.step_key(venue, WALLET, "cancel", "all")],
                [self.script("close.mjs"), "--market", "ETH", "--idempotency-key", v.step_key(venue, WALLET, "close", "ETH")],
                [self.script("close.mjs"), "--market", "BTC", "--idempotency-key", v.step_key(venue, WALLET, "close", "BTC")],
            ],
        )
        self.assertEqual([m["key"] for m in out["moved"]], ["orders:all", "pos:ETH", "pos:BTC"])
        self.assertEqual(fake.money_steps(), [])
        self.assertEqual(fake.browser_reads(), [])
        self.assertEqual(fake.row_reads(), [])
        self.assertIsNone(venue.load_state(WALLET))

    def test_flat_account_withdraws_the_browser_amount_without_the_row(self):
        fake = Fake(api=api_done(equity=12.6), account=facts(withdrawable="12.509 USDC"))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(fake.money_steps(), ["withdraw"])
        call = [c for c in fake.calls if c[3:4] == ["withdraw"]][0]
        self.assertEqual(call[call.index("--amount") + 1], "12.50")
        self.assertEqual(out["moved"][0]["valueUsd"], 12.5)
        self.assertEqual(fake.row_reads(), [])
        self.assertEqual(fake.node_steps(), [])

    def test_cash_mode_keeps_positions_and_files_no_api_step(self):
        fake = Fake(api=api_done(equity=60.0, positions=[api_position()], orders=[api_order()]))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "cash")
        self.check_withdraw_shape(out, "cash")
        self.assertEqual(fake.node_steps(), [])
        self.assertEqual(fake.money_steps(), ["withdraw"])
        self.assertEqual([k["reason"] for k in out["kept"]], ["position_kept", "position_kept"])

    def run_close(self, answer, positions=None):
        fake = Fake(api=api_done(equity=60.0, positions=positions or [api_position()]), api_steps={"close.mjs": answer})
        venue = self.venue(fake, env=PINNED)
        out = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(out, "all")
        self.assertEqual(fake.browser_reads(), [])
        self.assertNotIn("withdraw", fake.money_steps())
        return fake, out, venue

    def test_close_outcomes(self):
        fake, out, _ = self.run_close(api_error("NO_POSITION"))
        self.assertEqual((out["moved"], out["pending"], out["kept"]), ([], [], []))
        fake, out, _ = self.run_close(api_error("MARKET_CLOSED"))
        self.assertEqual([k["reason"] for k in out["kept"]], ["not_closable"])
        fake, out, _ = self.run_close(api_error("SIZE_TOO_SMALL"))
        self.assertEqual([k["reason"] for k in out["kept"]], ["close_failed"])
        fake, out, _ = self.run_close(node_done("submitted"))
        self.assertEqual([p["key"] for p in out["pending"]], ["pos:ETH"])
        for answer in (api_error("ORDER_UNKNOWN"), api_error("RATE_LIMITED"), api_error("VENUE_DOWN"), NO_JSON):
            with self.subTest(answer=answer):
                fake, out, _ = self.run_close(
                    {"ETH": answer, "BTC": node_done()}, positions=[api_position("ETH"), api_position("BTC")]
                )
                self.assertEqual([p["key"] for p in out["pending"]], ["pos:ETH"])
                self.assertEqual([s[2] for s in fake.node_steps()], ["ETH"])
                self.assertEqual(fake.money_steps(), [])
        for code in ("API_MARKET_UNSUPPORTED", "KEY_SCOPE_READ"):
            with self.subTest(code=code):
                fake, out, venue = self.run_close(api_error(code))
                self.assertEqual(fake.money_steps(), ["close"])
                self.assertEqual(out["moved"][0]["key"], "pos:ETH")
                self.assertEqual(venue.load_state(WALLET)["step"], "close")

    def test_cancel_unknown_is_pending_and_nothing_closes(self):
        for answer in (api_error("ORDER_UNKNOWN"), NO_JSON):
            with self.subTest(answer=answer):
                fake = Fake(
                    api=api_done(equity=60.0, positions=[api_position()], orders=[api_order()]),
                    api_steps={"cancel.mjs": answer},
                )
                out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
                self.check_withdraw_shape(out, "all")
                self.assertEqual([p["key"] for p in out["pending"]], ["orders:all"])
                self.assertEqual([os.path.basename(s[0]) for s in fake.node_steps()], ["cancel.mjs"])
        fake = Fake(api=api_done(equity=60.0, positions=[api_position()], orders=[api_order()]), api_steps={"cancel.mjs": api_error("API_REFUSED")})
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.assertEqual([k["reason"] for k in out["kept"]], ["close_failed"])
        self.assertEqual([os.path.basename(s[0]) for s in fake.node_steps()], ["cancel.mjs", "close.mjs"])

    def test_api_read_failure_files_nothing(self):
        for answer in (
            api_error("VENUE_DOWN"),
            api_error("NO_ACCOUNT"),
            api_error("VAULT_UNAVAILABLE"),
            NO_JSON,
        ):
            with self.subTest(answer=answer):
                fake = Fake(platforms=[row([], [])], api=answer)
                out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
                self.check_withdraw_shape(out, "all")
                self.assertEqual(out["kept"], [v.kept_row("account", "Variational account", 0, "unreadable")])
                self.assertEqual((fake.money_steps(), fake.node_steps(), fake.browser_reads()), ([], [], []))

    def test_unconfirmed_withdraw_follows_the_api(self):
        for equity, flat in ((0.0, True), (3.0, False)):
            with self.subTest(equity=equity):
                fake = Fake(statuses={"k1": "unknown"}, api=api_done(equity=equity))
                venue = self.venue(fake, env=PINNED)
                venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
                out = v.withdraw(venue, WALLET, ADDRESS, "all")
                self.check_withdraw_shape(out, "all")
                self.assertEqual(fake.money_steps(), [])
                if flat:
                    self.assertEqual((out["moved"], out["pending"], out["kept"]), ([], [], []))
                    self.assertIsNone(venue.load_state(WALLET))
                else:
                    self.assertEqual(out["kept"][0]["reason"], "unreadable")
                    self.assertIsNotNone(venue.load_state(WALLET))

    def test_testnet_key_beside_a_row_files_nothing(self):
        fake = Fake(platforms=[row([], [])], api=api_done(env="testnet", positions=[api_position()]))
        out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
        self.assertEqual(out["kept"][0]["reason"], "unreadable")
        self.assertEqual((fake.money_steps(), fake.node_steps()), ([], []))

    def test_long_wallet_ids_keep_keys_within_120_chars(self):
        long_id = "w" * 80
        fake = Fake(api=api_done(equity=60.0, positions=[api_position("ABCDEFGHIJKLMNOPQRST")], orders=[api_order()]))
        venue = self.venue(fake, env={"BEVO_SIGNER_WALLET_ID": long_id, "BEVO_SIGNER_ADDRESS": ADDRESS})
        v.withdraw(venue, long_id, ADDRESS, "all")
        keys = [s[s.index("--idempotency-key") + 1] for s in fake.node_steps()]
        self.assertEqual(len(keys), 2)
        for key in keys:
            self.assertLessEqual(len(key), 120)
            self.assertRegex(key, r"^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$")
        self.assertGreater(len(v.step_key(venue, long_id, "close", "ABCDEFGHIJKLMNOPQRST")), 120)
        self.assertNotIn(long_id, keys[1])
        self.assertEqual(keys, [v.api_step_key(venue, long_id, "cancel", "all"), v.api_step_key(venue, long_id, "close", "ABCDEFGHIJKLMNOPQRST")])


class DeadKeyPrecheckTests(Base):
    def dead(self, code="KEY_EXPIRED", read=None, age=0, status="done"):
        fake = Fake(platforms=[row(equity=0, value=0)], api=api_error(code))
        venue = self.venue(fake)
        if read is not None:
            venue.save_state(WALLET, {"step": "read", "key": "rk", "filedAt": int(self.clock[0]) - age})
            fake.statuses["rk"] = status
            fake.status_bodies["rk"] = read
        out = v.precheck(venue, WALLET, ADDRESS)
        self.check_precheck_shape(out)
        self.assertEqual((fake.row_reads(), fake.money_steps(), fake.browser_reads(), fake.node_steps()), ([], [], [], []))
        return out

    def assert_closable(self, out):
        self.assertTrue(out["readable"])
        self.assertEqual(out["positions"], [v.dead_key_row()])
        self.assertEqual(out["positions"][0]["valueUsd"], None)
        self.assertEqual((out["orders"], out["held"], out["freeUsd"]), ([], [], 0))

    def test_no_fresh_read_is_one_closable_row_and_files_nothing(self):
        self.assertEqual(v.BROWSER_READ, ("KEY_EXPIRED", "KEY_INVALID", "VAULT_PENDING"))
        for code in v.BROWSER_READ:
            with self.subTest(code=code):
                self.fresh_home()
                out = self.dead(code)
                self.assert_closable(out)
                self.assertEqual(out["positions"][0]["title"], "Variational account (checked in the browser at delete)")
                self.assertNotIn("ended", out["positions"][0]["title"])

    def test_fresh_flat_read_is_empty(self):
        for code in v.BROWSER_READ:
            for read in (dead_facts(), facts(account="none yet")):
                with self.subTest(code=code, read=read["facts"]):
                    self.fresh_home()
                    out = self.dead(code, read=read, age=v.READ_FRESH_S - 1)
                    self.assertTrue(out["readable"])
                    self.assertEqual((out["positions"], out["orders"], out["held"], out["freeUsd"]), ([], [], [], 0))

    def test_other_key_read_failures_stay_unreadable(self):
        for code in ("VAULT_UNAVAILABLE", "VENUE_DOWN"):
            with self.subTest(code=code):
                self.fresh_home()
                fake = Fake(platforms=[row(equity=0, value=0)], api=api_error(code))
                out = v.precheck(self.venue(fake), WALLET, ADDRESS)
                self.assertFalse(out["readable"])
                self.assertEqual(out["reason"], v.api_reason(code))
                self.assertEqual((fake.browser_reads(), fake.money_steps()), ([], []))

                fake = Fake(platforms=[row(equity=0, value=0)], api=api_error(code),
                            account=dead_facts(positions=[("ETH", ETH_FACT)], withdrawable="40 USDC"))
                out = v.withdraw(self.venue(fake, env=PINNED), WALLET, ADDRESS, "all")
                self.assertEqual(out["kept"], [v.kept_row("account", "Variational account", 0, "unreadable")])
                self.assertEqual((fake.browser_reads(), fake.money_steps(), fake.node_steps()), ([], [], []))

    def test_empty_needs_the_balance_empty_too(self):
        for name, read in (("cash not released", dead_facts(withdrawable="0 USDC", balance="10 USDC")),
                           ("balance missing", dead_facts(withdrawable="0 USDC", balance=None)),
                           ("balance unknown", dead_facts(withdrawable="0 USDC", balance="unknown USDC"))):
            with self.subTest(case=name):
                self.fresh_home()
                self.assert_closable(self.dead(read=read))
        self.fresh_home()
        out = self.dead(read=dead_facts(withdrawable="0.004 USDC", balance="0.004 USDC"))
        self.assertEqual((out["positions"], out["orders"], out["held"], out["freeUsd"]), ([], [], [], 0))

    def test_small_held_cash_needs_a_small_balance_too(self):
        for name, read in (("cash not released", dead_facts(withdrawable="0.5 USDC", balance="10 USDC")),
                           ("balance missing", dead_facts(withdrawable="0.5 USDC", balance=None)),
                           ("balance unknown", dead_facts(withdrawable="0.5 USDC", balance="unknown USDC"))):
            with self.subTest(case=name):
                self.fresh_home()
                out = self.dead(read=read)
                self.assert_closable(out)
                self.assertEqual(out["held"], [])
        self.fresh_home()
        out = self.dead(read=dead_facts(withdrawable="0.5 USDC", balance="0.5 USDC"))
        self.assertEqual((out["positions"], out["held"]), ([], [v.held_row(0.5)]))

    def test_fresh_small_cash_is_held(self):
        out = self.dead(read=dead_facts(withdrawable="0.5 USDC"))
        self.assertEqual(out["positions"], [])
        self.assertEqual(out["held"], [v.held_row(0.5)])

    def test_anything_unclear_is_the_closable_row(self):
        cases = {
            "position": (dead_facts(positions=[("ETH", ETH_FACT)]), 0, "done"),
            "order": (dead_facts(orders="1 resting: BTC"), 0, "done"),
            "orders missing": (dead_facts(orders=None), 0, "done"),
            "orders unknown": (dead_facts(orders="unknown"), 0, "done"),
            "withdrawable unknown": (dead_facts(withdrawable="unknown USDC"), 0, "done"),
            "fee unknown": (dead_facts(withdrawable="0.5 USDC", fee="unknown USDC per deposit or withdrawal"), 0, "done"),
            "cash to withdraw": (dead_facts(withdrawable="12.5 USDC"), 0, "done"),
            "read too old": (dead_facts(), v.READ_FRESH_S + 1, "done"),
            "read running": (dead_facts(), 0, "running"),
            "read failed": (dead_facts(), 0, "not_done"),
        }
        for name, (read, age, status) in cases.items():
            with self.subTest(case=name):
                self.assert_closable(self.dead(read=read, age=age, status=status))

    def test_unconfirmed_withdraw_stays_unreadable(self):
        fake = Fake(api=api_error("KEY_INVALID"), statuses={"k1": "unknown"})
        venue = self.venue(fake)
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
        out = v.precheck(venue, WALLET, ADDRESS)
        self.assertFalse(out["readable"])
        self.assertEqual(out["reason"], "withdrawal unconfirmed")
        self.assertEqual((fake.row_reads(), fake.money_steps(), fake.browser_reads()), ([], [], []))

    def test_orders_fact_forms(self):
        self.assertEqual(v.fact_orders("none"), [])
        self.assertIsNone(v.fact_orders("unknown"))
        self.assertIsNone(v.fact_orders(None))
        self.assertEqual(v.fact_orders("3 resting: BTC, ETH, BTC"), ["BTC", "ETH"])
        self.assertIsNone(v.fact_orders("0 resting: BTC"))
        self.assertIsNone(v.fact_orders("2 resting: BTC, "))


class DeadKeyWithdrawTests(Base):
    def dead(self, account, code="KEY_EXPIRED"):
        fake = Fake(platforms=[row(equity=0, value=0)], api=api_error(code), account=account)
        return fake, self.venue(fake, env=PINNED)

    def step_markets(self, fake):
        return [(c[3], c[c.index("--market") + 1]) for c in fake.calls if "--market" in c]

    def test_cancels_then_closes_then_withdraws_from_the_browser_facts(self):
        for code in v.BROWSER_READ:
            with self.subTest(code=code):
                self.fresh_home()
                self.cancel_close_withdraw(code)

    def cancel_close_withdraw(self, code):
        fake, venue = self.dead(dead_facts(positions=[("ETH", ETH_FACT)], orders="1 resting: BTC", withdrawable="40 USDC"),
                                code=code)
        first = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(first, "all")
        self.assertEqual(self.step_markets(fake), [("cancel", "BTC")])
        self.assertEqual(first["moved"][0]["key"], "orders:BTC")

        fake.account = dead_facts(positions=[("ETH", ETH_FACT)], withdrawable="40 USDC", key="read-2")
        second = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(second, "all")
        self.assertEqual(self.step_markets(fake), [("cancel", "BTC"), ("close", "ETH")])
        self.assertEqual(second["moved"], [v.moved_row("pos:ETH", "ETH long", 1031.5)])

        fake.account = dead_facts(withdrawable="12.509 USDC", fee="0.2 USDC per deposit or withdrawal", key="read-3")
        third = v.withdraw(venue, WALLET, ADDRESS, "all")
        self.check_withdraw_shape(third, "all")
        self.assertEqual(fake.money_steps(), ["cancel", "close", "withdraw"])
        call = [c for c in fake.calls if c[3:4] == ["withdraw"]][0]
        self.assertEqual(call[call.index("--amount") + 1], "12.50")
        self.assertEqual(call[call.index("--fee") + 1], "0.2")
        self.assertEqual(len(fake.browser_reads()), 3)
        self.assertEqual(fake.row_reads(), [])
        self.assertEqual(fake.node_steps(), [])

    def test_unclear_read_files_nothing(self):
        cases = {
            "not done": {"idempotencyKey": "rk", "status": "not_done"},
            "orders missing": dead_facts(orders=None, withdrawable="40 USDC"),
            "orders unknown": dead_facts(orders="unknown", withdrawable="40 USDC"),
            "withdrawable unknown": dead_facts(positions=[("ETH", ETH_FACT)], withdrawable="unknown USDC"),
        }
        for name, account in cases.items():
            with self.subTest(case=name):
                fake, venue = self.dead(account)
                out = v.withdraw(venue, WALLET, ADDRESS, "all")
                self.check_withdraw_shape(out, "all")
                self.assertEqual(out["kept"], [v.kept_row("account", "Variational account", 0, "unreadable")])
                self.assertEqual((fake.money_steps(), fake.node_steps(), fake.row_reads()), ([], [], []))

    def test_pending_read_is_pending(self):
        for code in v.BROWSER_READ:
            with self.subTest(code=code):
                self.fresh_home()
                fake, venue = self.dead({"idempotencyKey": "rk", "status": "running"}, code=code)
                out = v.withdraw(venue, WALLET, ADDRESS, "all")
                self.assertEqual(out["pending"], [v.pending_row("account", "Variational account read", 0)])
                self.assertEqual(fake.money_steps(), [])
                self.assertEqual(venue.load_state(WALLET)["step"], "read")

    def test_unconfirmed_withdraw_follows_the_facts(self):
        for withdrawable, flat in (("0.00 USDC", True), ("7.25 USDC", False)):
            with self.subTest(withdrawable=withdrawable):
                fake, venue = self.dead(dead_facts(withdrawable=withdrawable))
                fake.statuses["k1"] = "unknown"
                venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
                out = v.withdraw(venue, WALLET, ADDRESS, "all")
                self.check_withdraw_shape(out, "all")
                self.assertEqual((fake.money_steps(), fake.row_reads()), ([], []))
                if flat:
                    self.assertEqual((out["moved"], out["pending"], out["kept"]), ([], [], []))
                    self.assertIsNone(venue.load_state(WALLET))
                else:
                    self.assertEqual(out["kept"], [v.kept_row("cash", "Variational withdrawal", 7.25, "unreadable")])
                    self.assertEqual(venue.load_state(WALLET)["key"], "k1")

    def test_unconfirmed_withdraw_needs_the_balance_empty_too(self):
        for balance, flat in (("10 USDC", False), (None, False), ("0.004 USDC", True)):
            with self.subTest(balance=balance):
                self.fresh_home()
                withdrawable = "0.004 USDC" if flat else "0 USDC"
                fake, venue = self.dead(dead_facts(withdrawable=withdrawable, balance=balance))
                fake.statuses["k1"] = "unknown"
                venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
                out = v.withdraw(venue, WALLET, ADDRESS, "all")
                self.assertEqual(fake.money_steps(), [])
                if flat:
                    self.assertEqual((out["moved"], out["pending"], out["kept"]), ([], [], []))
                    self.assertIsNone(venue.load_state(WALLET))
                else:
                    self.assertEqual(out["kept"], [v.kept_row("cash", "Variational withdrawal", 7.25, "unreadable")])
                    self.assertEqual(venue.load_state(WALLET)["key"], "k1")

    def test_a_read_never_replaces_an_unsettled_withdraw_step(self):
        for status, read in ((None, dead_facts(withdrawable="0 USDC")),
                             ("unknown", dead_facts(withdrawable="7.25 USDC"))):
            with self.subTest(status=status):
                self.fresh_home()
                fake, venue = self.dead(read)
                if status:
                    fake.statuses["k1"] = status
                saved = {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])}
                venue.save_state(WALLET, saved)
                v.withdraw(venue, WALLET, ADDRESS, "all")
                after = venue.load_state(WALLET)
                self.assertEqual({k: after.get(k) for k in saved}, saved)
                self.assertEqual(fake.money_steps(), [])
                out = v.precheck(venue, WALLET, ADDRESS)
                self.assertFalse(out["readable"])
                self.assertEqual(out["reason"], "withdrawal unconfirmed")
        self.fresh_home()
        fake, venue = self.dead(dead_facts(withdrawable="0 USDC"))
        fake.statuses["k1"] = "done"
        venue.save_state(WALLET, {"step": "withdraw", "key": "k1", "amountUsd": 7.25, "filedAt": int(self.clock[0])})
        v.withdraw(venue, WALLET, ADDRESS, "all")
        self.assertEqual(venue.load_state(WALLET)["step"], "read")

    def test_read_account_saves_a_finished_read(self):
        venue = self.venue(Fake())
        outcome, _ = v.read_account(venue, WALLET, None)
        self.assertEqual(outcome, "done")
        state = venue.load_state(WALLET)
        self.assertEqual((state["step"], state["key"], state["filedAt"]), ("read", "read-key", int(self.clock[0])))


class ArgsTests(Base):
    def test_both_wallet_flags_work(self):
        for flag in ("--walletid", "--wallet"):
            args = v.parse_args(["precheck", flag, WALLET, "--address", ADDRESS, "--json"])
            self.assertEqual(args.walletid, WALLET)

    def test_withdraw_needs_a_mode(self):
        with self.assertRaises(SystemExit) as caught:
            v.parse_args(["withdraw", "--walletid", WALLET, "--address", ADDRESS])
        self.assertEqual(caught.exception.code, 2)

    def test_main_prints_one_json_object(self):
        import io
        from contextlib import redirect_stdout

        buffer = io.StringIO()
        with redirect_stdout(buffer):
            code = v.main(["precheck", "--walletid", WALLET, "--address", ADDRESS, "--json"], venue=self.venue(Fake()))
        self.assertEqual(code, 0)
        self.assertEqual(len(buffer.getvalue().strip().splitlines()), 1)
        self.check_precheck_shape(json.loads(buffer.getvalue()))


if __name__ == "__main__":
    unittest.main()
