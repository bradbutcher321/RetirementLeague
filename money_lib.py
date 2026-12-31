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


def season_prizes(teams, matchups, player_by_year_team):
    """{year: [{"label", "winners": [manager, ...], "amount", "score",
    "week"}]} for every finished season, from that season's payout rules:
    1st/2nd/3rd Place by final standing (teams must already carry the
    league's own final standings, history_lib.apply_final_standings),
    Highest Points (Week) to the top single score and Highest Points (Season)
    to the most points, both counting every game, consolation included (the
    league's prize rule from 2025 on). "score" is the winning week or season
    total, "week" the top week's. More than one winner is a tie, and they
    split the amount. A season counts as finished once its championship week
    has no undecided game."""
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
            if score > best_week.get(who, (0, None))[0]:
                best_week[who] = (score, m["week"])
            totals[who] = round(totals.get(who, 0) + score, 2)
        if not totals:
            continue
        top_week = max(v[0] for v in best_week.values())
        top_total = max(totals.values())
        week_winners = [w for w, v in best_week.items() if v[0] == top_week]
        found = {
            "1st Place": {"winners": [place.get(1)]},
            "2nd Place": {"winners": [place.get(2)]},
            "3rd Place": {"winners": [place.get(3)]},
            "Highest Points (Week)": {"winners": week_winners, "score": top_week,
                                      "week": best_week[week_winners[0]][1]},
            "Highest Points (Season)": {"winners": [w for w, v in totals.items() if v == top_total],
                                        "score": top_total},
        }
        prizes = []
        for category in rules[max(starts)]["categories"]:
            hit = found.get(category["label"])
            winners = [w for w in (hit or {}).get("winners", []) if w]
            if winners:
                prizes.append({**hit, "label": category["label"], "winners": winners, "amount": category["amount"]})
        out[year] = prizes
    return out


def computed_earnings(teams, matchups, player_by_year_team):
    """{year: {manager: $}} for every finished season: season_prizes added
    up per manager."""
    out = {}
    for year, prizes in season_prizes(teams, matchups, player_by_year_team).items():
        earned = {}
        for prize in prizes:
            for w in prize["winners"]:
                earned[w] = earned.get(w, 0) + prize["amount"] / len(prize["winners"])
        out[year] = {w: int(a) if a == int(a) else round(a, 2) for w, a in earned.items()}
    return out


def season_final(year, teams, games, prizes, sacko=None):
    """What the home page shows once a season is over (docs/live.js
    renderSeasonFinal): the champion, one line per other prize and the Sacko.
    prizes is season_prizes' list for the year, games the game log
    (history_lib.derive_game_log), teams the rows carrying the league's final
    standings and a "player" name, sacko (loser, winner) of the Sacko game.
    Amounts are left out when money.json records the season's payouts
    differently from the rules (the league settled it by hand)."""
    recorded = seasons().get(year, {}).get("earnings") or {}
    earned = {}
    for prize in prizes:
        for w in prize["winners"]:
            earned[w] = earned.get(w, 0) + prize["amount"] / len(prize["winners"])
    show_money = not recorded or {k: float(v) for k, v in recorded.items()} == {k: float(v) for k, v in earned.items()}

    def num(v):
        return f"{v:,.2f}"

    def game(gtype):
        return next((g for g in games if g["year"] == year and g["type"] == gtype), None)

    def beat(g, winner):
        if not g or g["winner"] != winner:
            return ""
        loser = g["p2"] if g["p1"] == winner else g["p1"]
        hi, lo = max(g["s1"], g["s2"]), min(g["s1"], g["s2"])
        return f"beat {loser} {num(hi)} to {num(lo)}"

    def week_of(who, prize):
        """The week this winner scored it: a tie can be from two different weeks."""
        return next((g["week"] for g in games if g["year"] == year
                     and any(g[p] == who and abs(g[s] - prize["score"]) < 0.005 for p, s in (("p1", "s1"), ("p2", "s2")))), prize["week"])

    out = {"year": year, "prizes": []}
    for prize in prizes:
        each = prize["amount"] / len(prize["winners"])
        amount = (int(each) if each == int(each) else round(each, 2)) if show_money else None
        for who in prize["winners"]:
            label = prize["label"]
            if label == "1st Place":
                team = next((t for t in teams if t["year"] == year and t.get("player") == who), None)
                titles = sum(1 for t in teams if t.get("player") == who and t["final_standing"] == 1 and t["year"] <= year)
                nth = "First" if titles == 1 else f"{titles}{'th' if 10 < titles % 100 < 14 else {1: 'st', 2: 'nd', 3: 'rd'}.get(titles % 10, 'th')}"
                won = beat(game("Champ"), who)
                out["champion"] = {"player": who, "team": (team or {}).get("team_name", "").strip(), "amount": amount,
                                   "sub": f"{nth} title." + (f" {won[0].upper()}{won[1:]}." if won else "")}
            elif label == "2nd Place":
                out["prizes"].append({"label": "2nd place", "player": who, "sub": "lost the title game", "amount": amount})
            elif label == "3rd Place":
                out["prizes"].append({"label": "3rd place", "player": who, "sub": beat(game("3rd"), who), "amount": amount})
            elif label == "Highest Points (Week)":
                out["prizes"].append({"label": "Top week", "player": who,
                                      "sub": f"{num(prize['score'])} in Week {week_of(who, prize)}", "amount": amount})
            elif label == "Highest Points (Season)":
                out["prizes"].append({"label": "Most points", "player": who,
                                      "sub": f"{num(prize['score'])} all season", "amount": amount})
    if sacko and sacko[0]:
        out["sacko"] = {"player": sacko[0], "sub": f"lost the Sacko game to {sacko[1]}" if sacko[1] else ""}
    return out if "champion" in out else None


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
