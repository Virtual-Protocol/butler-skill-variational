"""Farm one Variational Omni market from the duty's own wallet: open a long, a short or each in
turn, close it after HOLD_MIN minutes, and repeat up to MAX_ROUNDS rounds.

Setup runs once: the funding card's USDC moves from Base to the wallet's own address on Arbitrum
(one `acp trade` naming the wallet), the wallet signs up on Variational, one `account --market`
read takes the transfer fee and the smallest order, and one deposit sends the Arbitrum USDC in,
rounded down to the cent. Each round is then one `open` and, HOLD_MIN minutes later, one `close`:
two browser sessions, at most 8 rounds in any 24 hours.

Every site call carries its own key, saved before it is sent. An answer that is not clear is
asked by that key, or checked with one account read, before anything is sent under a new key,
so one open never becomes two. It never withdraws: deleting the duty brings the money home.

Settings: MARKET, MODE, LEVERAGE, SIZE_USD, HOLD_MIN, MAX_ROUNDS.
"""

import json
import math
import os
import re
import time

import bevo

PARAMS = json.loads(os.environ.get("PARAMS") or "{}")

SITE = "variational"
ROUNDS_PER_DAY = 8
SIZE_SHARE = 0.9
UNCLEAR_LIMIT = 6
REFUSED_OPENS_LIMIT = 3
SETUP_TRIES = 3
DEPOSIT_WAIT_S = 3600
DEPOSIT_RECHECK_S = 900
SAME_KEY_REFUSALS = 3
WAIT_LONG_S = 3600
FEE_RETRY_S = 1800
BRIDGE_WAIT_S = 3600
DAY_S = 86400
MIN_USDC = 1.0
BASE = 8453
ARBITRUM = 42161

WAIT_CODES = frozenset({"VARIATIONAL_DUTY_BROWSER_RESERVE", "SITE_BROWSER_BUDGET"})
RETRY_CODES = frozenset({
    "SITE_RUN_IN_PROGRESS", "SITE_WITHDRAWAL_LANDING", "SITE_BROWSER_UNAVAILABLE",
    "VARIATIONAL_DUTY_NOT_RUNNING",
})
SETTLED = frozenset({"done", "not_done", "failed", "rejected", "unknown"})
WAITING = frozenset({"pending_approval", "queued", "running"})
RESEND = frozenset({"not_found", "unknown_outcome"})

MARKET_RE = re.compile(r"^[A-Za-z0-9]{1,40}$")
FEE_RE = re.compile(r"^(\d+(?:\.\d+)?) USDC per deposit or withdrawal$")
BALANCE_RE = re.compile(r"^(-?\d+(?:\.\d+)?) USDC$")
POSITION_RE = re.compile(r"^(long|short) -?(\d+(?:\.\d+)?)(?:,|$)")
ENTRY_RE = re.compile(r"entry \$([\d,]+(?:\.\d+)?)")
SMALLEST_RE = re.compile(r"smallest (long|short) (\d+(?:\.\d+)?) \S+ \(about \$(\d+(?:\.\d+)?)\)")
MINIMUM_RE = re.compile(r"below \S+ minimum")
NO_POSITION_RE = re.compile(r"no open \S+ position")


def num(value):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def cents_down(value):
    return math.floor(round(value * 100, 6)) / 100


def plain(value):
    value = float(value)
    if value == int(value):
        return str(int(value))
    text = repr(value)
    if "e" in text or "E" in text:
        text = ("%.8f" % value).rstrip("0").rstrip(".")
    return text


MARKET = str(PARAMS.get("MARKET") or "ETH").strip().upper()
MODE = str(PARAMS.get("MODE") or "alternate").strip().lower()
LEVERAGE = num(PARAMS.get("LEVERAGE") if PARAMS.get("LEVERAGE") is not None else 1)
SIZE_USD = num(PARAMS.get("SIZE_USD"))
HOLD_MIN = num(PARAMS.get("HOLD_MIN") if PARAMS.get("HOLD_MIN") is not None else 180)
MAX_ROUNDS = num(PARAMS.get("MAX_ROUNDS") if PARAMS.get("MAX_ROUNDS") is not None else 24)


def whole(value, low, high):
    return value is not None and value == int(value) and low <= value <= high


def settings_problem():
    if not MARKET_RE.match(MARKET):
        return "MARKET is a Variational symbol such as ETH, letters and digits only"
    if MODE not in ("long", "short", "alternate"):
        return "MODE is long, short or alternate"
    if not whole(LEVERAGE, 1, 5):
        return "LEVERAGE is a whole number from 1 to 5"
    if PARAMS.get("SIZE_USD") is not None and (SIZE_USD is None or SIZE_USD < 1):
        return "SIZE_USD is at least 1"
    if not whole(HOLD_MIN, 15, 10080):
        return "HOLD_MIN is a whole number of minutes from 15 to 10080"
    if not whole(MAX_ROUNDS, 1, 500):
        return "MAX_ROUNDS is a whole number from 1 to 500"
    return None


def key_for(*parts):
    return bevo.key("vf", bevo.SERVICE_ID, *parts)


def put(**values):
    bevo.state.update(values)


def get(name, default=None):
    value = bevo.state.get(name)
    return default if value is None else value


def tries(name):
    return int(get("tries", {}).get(name) or 0)


def misses(name):
    return int(get("tries", {}).get(name + "_missed") or 0)


def bump(name, missed=True):
    counts = {**get("tries", {}), name: tries(name) + 1}
    if missed:
        counts[name + "_missed"] = misses(name) + 1
    put(tries=counts)


def rounds_done():
    return int(get("round", 0))


def side_of(rnd):
    if MODE == "alternate":
        return "long" if rnd % 2 == 0 else "short"
    return MODE


def recent_opens(now):
    return [t for t in get("opens", []) if now - float(t) < DAY_S]


def fact_number(facts, label, pattern):
    match = pattern.match(str(facts.get(label) or "").strip())
    return num(match.group(1)) if match else None


def fact_for(facts, prefix):
    want = (prefix + " " + MARKET).lower()
    for label, text in facts.items():
        if str(label).strip().lower() == want:
            return str(text)
    return None


def market_state(facts):
    text = fact_for(facts, "Market")
    if text is None:
        return "unclear", None
    if text.startswith("open for trading"):
        smallest = {side: num(usd) for side, _, usd in SMALLEST_RE.findall(text)}
        if not smallest:
            return "unclear", None
        return "open", smallest
    if text.startswith("close-only") or text.startswith("closed for trading"):
        return "closed", None
    if text.startswith("not a market"):
        return "not_listed", None
    return "unclear", None


def held(facts):
    text = fact_for(facts, "Position")
    if text is None:
        if str(facts.get("Positions") or "").strip() == "none" or str(facts.get("Account") or "").strip() == "none yet":
            return {}
        if any(str(label).startswith("Position ") for label in facts):
            return {}
        return None
    match = POSITION_RE.match(text.strip())
    if not match:
        return None
    return {"side": match.group(1), "size": num(match.group(2)), "price": entry_from_row(text)}


def entry_from_row(text):
    match = ENTRY_RE.search(text)
    return num(match.group(1).replace(",", "")) if match else None


def own_wallet():
    try:
        got = bevo.read("/wallets", {"fresh": "1"})
    except bevo.BevoError as error:
        bevo.log("wallets read failed: %s" % error)
        return None
    for wallet in (got or {}).get("wallets") or []:
        if wallet.get("boundDutyId") == bevo.SERVICE_ID and wallet.get("status") != "archived" \
                and wallet.get("chainType") in (None, "ethereum"):
            return wallet
    return {}


def usdc_on(wallet, chain_id):
    rows = wallet.get("balances")
    if rows is None:
        return None
    total = 0.0
    for row in rows:
        if str(row.get("symbol") or "").upper() == "USDC" and row.get("chainId") == chain_id:
            amount = num(row.get("amount"))
            if amount is None:
                return None
            total += amount
    return total


def unclear(what):
    n = int(get("unclear", 0)) + 1
    put(unclear=n)
    bevo.log("%s (%d in a row)" % (what, n))
    bevo.status("unclear")
    if n >= UNCLEAR_LIMIT:
        bevo.fail("Variational gave no clear answer %d times in a row: %s" % (n, what))


def market_closed():
    put(wait_until=time.time() + WAIT_LONG_S)
    bevo.status("market_closed", market=MARKET)


def saving_sessions():
    put(wait_until=time.time() + WAIT_LONG_S)
    bevo.status("saving_sessions")


def waiting_status(kind):
    if kind == "signup":
        bevo.status("signing_up")
    elif kind == "deposit":
        bevo.status("depositing")
    elif kind == "open":
        bevo.status("opening", side=side_of(rounds_done()), market=MARKET)
    elif kind == "close":
        bevo.status("closing", market=MARKET)
    else:
        bevo.status("unclear")


def site_call(kind, action, args, key, **extra):
    pending = {"kind": kind, "action": action, "args": args, "key": key, "refused": 0, **extra}
    put(pending=pending)
    send(pending)


def send(pending):
    put(pending={**pending, "resend": False})
    try:
        answer = bevo.site(SITE, pending["action"], pending["args"], idempotency_key=pending["key"])
    except bevo.BevoError as error:
        refused(pending, getattr(error, "code", None), str(error))
        return
    except ValueError as error:
        put(pending=None)
        bevo.done("bad_settings", why=str(error)[:120])
        return
    take(pending, answer)


def check_pending():
    pending = get("pending")
    if pending.get("resend"):
        send(pending)
        return
    try:
        answer = bevo.site_status(pending["key"])
    except bevo.BevoError as error:
        unclear("status of %s: %s" % (pending["key"], error))
        return
    take(pending, answer)


def take(pending, answer):
    status = str((answer or {}).get("status") or "")
    if status in WAITING:
        waiting_status(pending["kind"])
        return
    if status in RESEND:
        put(pending={**pending, "resend": True})
        waiting_status(pending["kind"])
        return
    if status not in SETTLED:
        unclear("%s %s answered %r" % (pending["action"], pending["key"], status))
        return
    put(pending=None, unclear=0)
    TAKERS[pending["kind"]](pending, answer)


def refused(pending, code, why):
    bevo.log("%s %s refused: %s" % (pending["action"], pending["key"], why))
    if code in WAIT_CODES:
        put(pending={**pending, "resend": True})
        saving_sessions()
    elif code in RETRY_CODES:
        put(pending={**pending, "resend": True})
        waiting_status(pending["kind"])
    elif code == "VARIATIONAL_DUTY_NOT_AUTO":
        put(pending=None)
        bevo.done("needs_auto")
    elif code == "SITE_DUTY_NOT_ALLOWED":
        put(pending=None)
        bevo.done("needs_own_wallet")
    elif code == "SITE_BAD_ARGS":
        put(pending=None)
        bevo.done("bad_settings", why=why[:120])
    else:
        n = int(pending.get("refused") or 0) + 1
        if n >= SAME_KEY_REFUSALS:
            put(pending=None)
            next_try(pending["kind"])
        else:
            put(pending={**pending, "refused": n, "resend": True})
        bevo.fail("Variational refused %s: %s" % (pending["action"], why[:200]))


def next_try(kind):
    if kind == "open":
        put(open_try=int(get("open_try", 0)) + 1)
    elif kind == "close":
        put(close_try=int(get("close_try", 0)) + 1)
    elif kind in ("signup", "deposit"):
        bump(kind)


def soft_failure(answer):
    code = answer.get("code")
    if code in WAIT_CODES:
        saving_sessions()
        return True
    if code in RETRY_CODES:
        return True
    return False


def fund_step():
    wallet = own_wallet()
    if wallet is None:
        unclear("the duty wallet could not be read")
        return None
    if not wallet:
        bevo.done("needs_own_wallet")
        return None
    arb = usdc_on(wallet, ARBITRUM)
    if arb is None:
        unclear("the duty wallet's Arbitrum USDC could not be read")
        return None
    if arb >= MIN_USDC:
        return arb
    bridge = get("bridge", {})
    now = time.time()
    if bridge.get("key"):
        fate = bevo.settled(bridge["key"], route="trade")
        if fate in ("dropped", "again"):
            why = bevo.failure(bridge["key"], route="trade") or "the move to Arbitrum did not go through"
            n = int(bridge.get("try") or 0) + 1
            if n >= SETUP_TRIES:
                bevo.done("setup_failed", why=why[:120])
                return None
            put(bridge={"try": n})
            bevo.status("bridging")
            return None
        if fate == "unknown" and bevo.exec_status(bridge["key"], route="trade").get("state") == "not_found":
            return file_bridge(wallet, bridge)
        if now - float(bridge.get("at") or now) > BRIDGE_WAIT_S:
            bevo.done("setup_failed", why="the USDC moved to Arbitrum has not landed after an hour")
            return None
        bevo.status("bridging")
        return None
    base = usdc_on(wallet, BASE)
    if base is None:
        unclear("the duty wallet's Base USDC could not be read")
        return None
    if base < MIN_USDC:
        bevo.status("starting")
        return None
    return file_bridge(wallet, {**bridge, "amount": cents_down(base)})


def file_bridge(wallet, bridge):
    n = int(bridge.get("try") or 0)
    key = bridge.get("key") or key_for("bridge", n)
    amount = bridge.get("amount")
    put(bridge={"try": n, "key": key, "amount": amount, "at": bridge.get("at") or time.time()})
    result = bevo.run(
        ["acp", "trade", "--token-in", "usdc", "--amount-in", plain(amount), "--token-out", "usdc",
         "--chain-in", str(BASE), "--chain-out", str(ARBITRUM), "--wallet", str(wallet["walletId"]),
         "--idempotency-key", key]
    )
    if result.ok is not True:
        bevo.log("bridge %s: %s %s" % (key, result.code, result.message))
    bevo.status("bridging")
    return None


def setup():
    if get("deposit_unclear"):
        deposit_step(None)
        return
    funds = fund_step()
    if not get("signed_up"):
        signup_step()
        return
    if get("fee") is None or get("market") is None:
        read_step()
        return
    if funds is None:
        return
    deposit_step(funds)


def signup_step():
    if misses("signup") >= SETUP_TRIES:
        bevo.done("setup_failed", why="Variational did not set up the wallet after %d tries" % SETUP_TRIES)
        return
    site_call("signup", "signup", {}, key_for("signup", tries("signup")))


def read_step(verify=None):
    n = int(get("reads", 0))
    purpose = verify or get("verify")
    put(reads=n + 1, verify=None)
    site_call("read", "account", {"market": MARKET}, key_for("read", n), verify=purpose)


def smallest_needed():
    smallest = get("smallest", {})
    sides = ("long", "short") if MODE == "alternate" else (MODE,)
    values = [num(smallest.get(side)) for side in sides]
    return None if any(v is None for v in values) else max(values)


def size_for(net):
    if SIZE_USD is not None:
        return SIZE_USD
    return cents_down(net * SIZE_SHARE * LEVERAGE)


def deposit_step(arb):
    if get("deposit_unclear"):
        put(verify="deposit")
        bevo.status("depositing")
        return
    amount = cents_down(arb)
    fee = num(get("fee"))
    size = size_for(amount - fee)
    need = smallest_needed()
    if amount - fee < MIN_USDC or (need is not None and size < need):
        bevo.done("too_small", size=size, market=MARKET)
        return
    if misses("deposit") >= SETUP_TRIES:
        bevo.done("setup_failed", why="Variational did not take the deposit after %d tries" % SETUP_TRIES)
        return
    site_call("deposit", "deposit", {"amount": plain(amount), "fee": get("fee")},
              key_for("deposit", tries("deposit")), amount=amount)


def funded(net, amount=None):
    put(deposit=cents_down(net), size=size_for(net), deposit_unclear=None, verify=None)
    bevo.notify("deposited", quiet=True, amount=amount if amount is not None else cents_down(net),
                fee=num(get("fee")) or 0, size=size_for(net), market=MARKET)
    bevo.status("resting", round=rounds_done() + 1, side=side_of(rounds_done()))


def take_signup(pending, answer):
    status = answer.get("status")
    if status == "done":
        put(signed_up=True)
        read_step()
        return
    if status in ("failed", "rejected") and soft_failure(answer):
        bump("signup", missed=False)
        return
    if status in ("not_done", "unknown"):
        read_step("signup")
        return
    bump("signup")
    bevo.status("signing_up")


def take_read(pending, answer):
    verify = pending.get("verify")
    status = answer.get("status")
    if status != "done":
        if status in ("failed", "rejected") and soft_failure(answer):
            put(verify=verify)
            return
        put(verify=verify)
        unclear("account read %s: %s" % (pending["key"], answer.get("summary") or status))
        return
    facts = answer.get("facts") if isinstance(answer.get("facts"), dict) else {}
    if str(facts.get("Account") or "").strip() == "none yet":
        if verify in ("open", "close", "deposit"):
            put(verify=verify)
            unclear("the account read says the wallet has no Variational account")
            return
        put(signed_up=False, verify=None)
        if verify == "signup":
            bump("signup")
        bevo.status("signing_up")
        return
    put(signed_up=True)
    if verify == "open":
        verify_open(facts)
    elif verify == "close":
        verify_close(facts)
    elif verify == "deposit":
        verify_deposit(facts)
    else:
        put(verify=None)
        setup_read(facts)


def setup_read(facts):
    state, smallest = market_state(facts)
    if state == "not_listed":
        bevo.done("bad_market", market=MARKET)
        return
    if state == "closed":
        put(market=None)
        market_closed()
        return
    if state == "unclear":
        put(market=None)
        unclear("the %s market line could not be read" % MARKET)
        return
    fee = fact_number(facts, "Transfer fee", FEE_RE)
    if fee is None:
        bump("fee")
        if misses("fee") >= SETUP_TRIES:
            bevo.done("setup_failed", why="Variational's transfer fee could not be read")
            return
        put(fee=None, market="open", smallest=smallest, wait_until=time.time() + FEE_RETRY_S)
        bevo.status("unclear")
        return
    raw = FEE_RE.match(str(facts.get("Transfer fee")).strip()).group(1)
    put(fee=raw, market="open", smallest=smallest)
    bevo.status("depositing")


def verify_open(facts):
    position = held(facts)
    if position is None:
        put(verify="open")
        unclear("the %s position could not be read" % MARKET)
        return
    put(verify=None)
    if position:
        adopt(position["side"], position["size"], position["price"], None)
        return
    put(open_try=int(get("open_try", 0)) + 1)
    bevo.status("opening", side=side_of(rounds_done()), market=MARKET)


def verify_close(facts):
    position = held(facts)
    if position is None:
        put(verify="close")
        unclear("the %s position could not be read" % MARKET)
        return
    put(verify=None)
    if position:
        put(close_try=int(get("close_try", 0)) + 1)
        bevo.status("closing", market=MARKET)
        return
    end_round(None, None)


def verify_deposit(facts):
    balance = fact_number(facts, "Balance", BALANCE_RE)
    if balance is None:
        put(verify="deposit")
        unclear("the Variational balance could not be read")
        return
    if balance < MIN_USDC:
        since = num(get("deposit_unclear_at")) or time.time()
        if time.time() - since < DEPOSIT_WAIT_S:
            put(deposit_unclear_at=since, verify="deposit", wait_until=time.time() + DEPOSIT_RECHECK_S)
            bevo.status("depositing")
            return
        bevo.done("setup_failed", why="the deposit's result is unclear and Variational shows no balance after an hour")
        return
    if get("fee") is None:
        fee = fact_number(facts, "Transfer fee", FEE_RE)
        put(fee=plain(fee) if fee is not None else "0")
    funded(balance)


def take_deposit(pending, answer):
    status = answer.get("status")
    if status == "done":
        amount = num(pending.get("amount"))
        funded(amount - num(get("fee")), amount)
        return
    if status == "unknown":
        put(deposit_unclear=True, deposit_unclear_at=time.time(), verify="deposit")
        bevo.status("depositing")
        return
    if status in ("failed", "rejected") and soft_failure(answer):
        bump("deposit", missed=False)
        return
    bevo.log("deposit %s: %s" % (pending["key"], answer.get("summary") or status))
    bump("deposit")
    put(fee=None)
    bevo.status("depositing")


def open_step():
    rnd = rounds_done()
    side = side_of(rnd)
    args = {"market": MARKET, "usd": plain(get("size")), "side": side, "leverage": str(int(LEVERAGE))}
    site_call("open", "open", args, key_for("open", rnd + 1, int(get("open_try", 0))), side=side)


def adopt(side, size, price, fee):
    now = time.time()
    put(opened={"side": side, "size": size, "price": price, "fee": fee, "at": now},
        opens=recent_opens(now) + [now], refused_opens=0, close_try=0, verify=None)
    bevo.notify("opened", quiet=True, round=rounds_done() + 1, side=side, size=size, price=price,
                market=MARKET, hold=int(HOLD_MIN))
    bevo.status("holding", round=rounds_done() + 1, side=side, left=int(HOLD_MIN))


def take_open(pending, answer):
    status = answer.get("status")
    data = answer.get("data") if isinstance(answer.get("data"), dict) else {}
    if status == "done":
        price = num(data.get("fillPriceUsd")) or num(data.get("quotedPriceUsd"))
        adopt(pending.get("side"), num(data.get("filledSize")), price, num(data.get("feeUsd")))
        return
    if status == "unknown":
        put(verify="open")
        bevo.status("unclear")
        return
    summary = str(answer.get("summary") or "")
    if status in ("failed", "rejected") and soft_failure(answer):
        put(open_try=int(get("open_try", 0)) + 1)
        return
    if status == "not_done" and MINIMUM_RE.search(summary):
        bevo.done("too_small", size=get("size"), market=MARKET)
        return
    if status == "not_done" and "not a market" in summary:
        bevo.done("bad_market", market=MARKET)
        return
    put(open_try=int(get("open_try", 0)) + 1)
    if status == "not_done" and ("closed for trading" in summary or "close-only" in summary):
        market_closed()
        return
    n = int(get("refused_opens", 0)) + 1
    put(refused_opens=n)
    bevo.log("open %s: %s" % (pending["key"], summary or status))
    if n >= REFUSED_OPENS_LIMIT:
        put(refused_opens=0)
        bevo.done("open_failed", why=(summary or status)[:120])
        return
    bevo.status("opening", side=side_of(rounds_done()), market=MARKET)


def close_step():
    rnd = rounds_done()
    site_call("close", "close", {"market": MARKET}, key_for("close", rnd + 1, int(get("close_try", 0))))


def take_close(pending, answer):
    status = answer.get("status")
    data = answer.get("data") if isinstance(answer.get("data"), dict) else {}
    if status == "done":
        if (num(data.get("positionLeft")) or 0) > 0:
            put(close_try=int(get("close_try", 0)) + 1)
            bevo.status("closing", market=MARKET)
            return
        price = num(data.get("fillPriceUsd")) or num(data.get("quotedPriceUsd"))
        end_round(price, num(data.get("closedSize")))
        return
    if status == "unknown":
        put(verify="close")
        bevo.status("unclear")
        return
    summary = str(answer.get("summary") or "")
    put(close_try=int(get("close_try", 0)) + 1)
    if status in ("failed", "rejected") and soft_failure(answer):
        return
    if status == "not_done" and NO_POSITION_RE.search(summary):
        end_round(None, None, elsewhere=True)
        return
    if status == "not_done" and ("closed for trading" in summary or "close-only" in summary):
        market_closed()
        return
    unclear("close %s: %s" % (pending["key"], summary or status))


def end_round(price, closed, elsewhere=False):
    opened = get("opened", {})
    rnd = rounds_done() + 1
    entry = num(opened.get("price"))
    size = closed if closed is not None else num(opened.get("size"))
    pnl = None
    if price is not None and entry is not None and size is not None:
        sign = 1 if opened.get("side") == "long" else -1
        pnl = round((price - entry) * size * sign, 2)
    total = round(float(get("total", 0)) + (pnl or 0), 2)
    put(round=rnd, opened=None, open_try=0, close_try=0, refused_opens=0, total=total, verify=None)
    left = int(MAX_ROUNDS) - rnd
    if elsewhere:
        bevo.notify("closed_elsewhere", round=rnd, market=MARKET)
    elif pnl is not None and left > 0:
        bevo.notify("closed_one", quiet=True, round=rnd, side=opened.get("side"), price=price, pnl=pnl, left=left)
    else:
        bevo.log("round %d closed; its price was not read" % rnd)
    if left <= 0:
        put(finished=True)
        bevo.done("finished", rounds=rnd, total=total, market=MARKET)
        return
    bevo.status("resting", round=rnd + 1, side=side_of(rnd))


TAKERS = {
    "signup": take_signup,
    "read": take_read,
    "deposit": take_deposit,
    "open": take_open,
    "close": take_close,
}


def step():
    if get("finished"):
        return
    problem = settings_problem()
    if problem:
        bevo.done("bad_settings", why=problem)
        return
    now = time.time()
    if now < float(get("wait_until", 0)):
        return
    if get("pending"):
        check_pending()
        return
    if get("verify"):
        read_step()
        return
    if get("deposit") is None:
        setup()
        return
    opened = get("opened")
    if opened:
        held_s = now - float(opened.get("at") or now)
        if held_s < HOLD_MIN * 60:
            left = int(math.ceil((HOLD_MIN * 60 - held_s) / 60))
            bevo.status("holding", round=rounds_done() + 1, side=opened.get("side"), left=left)
            return
        close_step()
        return
    if rounds_done() >= MAX_ROUNDS:
        put(finished=True)
        bevo.done("finished", rounds=rounds_done(), total=float(get("total", 0)), market=MARKET)
        return
    if len(recent_opens(now)) >= ROUNDS_PER_DAY:
        bevo.status("saving_sessions")
        return
    open_step()


step()

for tick in bevo.ticks():
    step()
