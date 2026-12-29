"""
The league's real money: buy-ins, prize payouts and parlay buy-ins.

ESPN has no record of money, so it is kept by hand in database/money.json
(the league sheet's Money Tracker and Rules tabs until 2026-12-29, when the
sheet was retired). Franchise, League History and Rule Changes all read it
through here.
"""
import json
import os

MONEY_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "database", "money.json")


def _load():
    with open(MONEY_PATH, encoding="utf-8") as f:
        return json.load(f)


def seasons(managers_by_year=None):
    """{year: {"buy_ins": {manager: $}, "earnings": {manager: $}}}.

    managers_by_year ({year: [manager, ...]}, from D1's teams) fills in a
    season the file doesn't have yet: every manager with a team that year
    owes the latest recorded season's buy-in, and nothing is paid out yet."""
    out = {int(y): {"buy_ins": dict(s.get("buy_ins") or {}), "earnings": dict(s.get("earnings") or {})}
           for y, s in _load()["seasons"].items()}
    if managers_by_year and out:
        last = out[max(out)]["buy_ins"]
        amount = max(set(last.values()), key=list(last.values()).count) if last else 0
        for year, managers in managers_by_year.items():
            if year not in out and year > max(out) and amount:
                out[year] = {"buy_ins": {m: amount for m in managers}, "earnings": {}}
    return out


def career_money(weekly_sacko_counts, managers_by_year=None):
    """{manager: {total_dues, total_earnings, parlays_purchased, net_result}},
    for every manager who has ever paid a buy-in. A parlay buy-in is
    parlay_cost for each weekly Sacko (weekly_sacko_counts, {manager: count},
    from generate_franchise_data_d1.compute_weekly_sackos); net_result is
    earnings less both kinds of buy-in."""
    cost = _load().get("parlay_cost", 20)
    money = {}
    for season in seasons(managers_by_year).values():
        for manager, amount in season["buy_ins"].items():
            entry = money.setdefault(manager, {"total_dues": 0.0, "total_earnings": 0.0})
            entry["total_dues"] += amount
        for manager, amount in season["earnings"].items():
            entry = money.setdefault(manager, {"total_dues": 0.0, "total_earnings": 0.0})
            entry["total_earnings"] += amount
    for manager, entry in money.items():
        entry["parlays_purchased"] = float(cost * weekly_sacko_counts.get(manager, 0))
        entry["net_result"] = entry["total_earnings"] - entry["total_dues"] - entry["parlays_purchased"]
    return money


def money_by_year(managers_by_year=None):
    """{year: {"buy_in": the amount most managers paid, "payouts": every
    payout that season, largest first}} for Rule Changes."""
    out = {}
    for year, season in seasons(managers_by_year).items():
        paid = [a for a in season["buy_ins"].values() if a]
        if not paid:
            continue
        out[year] = {"buy_in": int(max(set(paid), key=paid.count)),
                     "payouts": sorted((int(a) for a in season["earnings"].values() if a), reverse=True)}
    return out


def payout_rules():
    """{first season: {"buy_in": $, "categories": [{"label", "amount"}]}},
    the named prizes (1st Place, Highest Points (Week), ...)."""
    return {int(y): r for y, r in _load()["payout_rules"].items()}
