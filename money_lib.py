"""
The league's real money: buy-ins, prize payouts and parlay buy-ins.

ESPN has no record of money, so it is kept in database/money.json: past
seasons as they were paid, and the prize rules a finished season's payouts
are worked out from (computed_earnings). Until 2026-12-29 it was the
league sheet's Money Tracker and Rules tabs. Franchise, League History and Rule Changes all read it
through here.
"""
import json
import os

MONEY_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "database", "money.json")


def _load():
    with open(MONEY_PATH, encoding="utf-8") as f:
        return json.load(f)


def seasons(managers_by_year=None, computed=None):
    """{year: {"buy_ins": {manager: $}, "earnings": {manager: $}}}.

    managers_by_year ({year: [manager, ...]}, from D1's teams) fills in a
    season the file doesn't have yet: every manager with a team that year
    owes the latest recorded season's buy-in. computed ({year: {manager: $}},
    from computed_earnings) is used for any season with no earnings written
    in the file; what the file says always wins."""
    out = {int(y): {"buy_ins": dict(s.get("buy_ins") or {}), "earnings": dict(s.get("earnings") or {})}
           for y, s in _load()["seasons"].items()}
    if managers_by_year and out:
        last = out[max(out)]["buy_ins"]
        amount = max(set(last.values()), key=list(last.values()).count) if last else 0
        for year, managers in managers_by_year.items():
            if year not in out and year > max(out) and amount:
                out[year] = {"buy_ins": {m: amount for m in managers}, "earnings": {}}
    for year, earned in (computed or {}).items():
        if year in out and not out[year]["earnings"]:
            out[year]["earnings"] = dict(earned)
    return out


def computed_earnings(teams, matchups, player_by_year_team):
    """{year: {manager: $}} for every finished season, from that season's
    payout rules: 1st/2nd/3rd Place by final standing (teams must already
    carry the league's own final standings, history_lib.apply_final_standings),
    Highest Points (Week) to the top single score and Highest Points (Season)
    to the most points, both counting every game, consolation included (the
    league's prize rule). A tie splits the prize. A season counts as finished
    once its championship week has no undecided game."""
    rules = payout_rules()
    by_year = {}
    for m in matchups:
        by_year.setdefault(m["year"], []).append(m)
    out = {}
    for year, rows in by_year.items():
        starts = [y for y in rules if y <= year]
        final_weeks = [m["week"] for m in rows if m["bracket_type"] == "WINNERS_BRACKET"]
        if not starts or not final_weeks:
            continue
        final_week = max(final_weeks)
        last_week = [m for m in rows if m["week"] == final_week and m["opponent_team_id"] is not None]
        if not last_week or any(m["outcome"] is None for m in last_week):
            continue
        played = [m for m in rows if m["opponent_team_id"] is None or m["outcome"] is not None]
        place = {t["final_standing"]: player_by_year_team.get((year, t["team_id"]))
                 for t in teams if t["year"] == year}
        best_week, totals = {}, {}
        for m in played:
            who, score = player_by_year_team.get((year, m["team_id"])), m["team_score"] or 0
            if who is None:
                continue
            best_week[who] = max(best_week.get(who, 0), score)
            totals[who] = round(totals.get(who, 0) + score, 2)

        def leaders(scores):
            top = max(scores.values())
            return [who for who, v in scores.items() if v == top]

        winners = {"1st Place": [place.get(1)], "2nd Place": [place.get(2)], "3rd Place": [place.get(3)],
                   "Highest Points (Week)": leaders(best_week), "Highest Points (Season)": leaders(totals)}
        earned = {}
        for category in rules[max(starts)]["categories"]:
            who = [w for w in winners.get(category["label"], []) if w]
            for w in who:
                earned[w] = earned.get(w, 0) + category["amount"] / len(who)
        out[year] = {w: int(a) if a == int(a) else round(a, 2) for w, a in earned.items()}
    return out


def career_money(weekly_sacko_counts, managers_by_year=None, computed=None):
    """{manager: {total_dues, total_earnings, parlays_purchased, net_result}},
    for every manager who has ever paid a buy-in. A parlay buy-in is
    parlay_cost for each weekly Sacko (weekly_sacko_counts, {manager: count},
    from generate_franchise_data_d1.compute_weekly_sackos); net_result is
    earnings less both kinds of buy-in."""
    cost = _load().get("parlay_cost", 20)
    money = {}
    for season in seasons(managers_by_year, computed).values():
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
