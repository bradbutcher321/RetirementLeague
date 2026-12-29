"""
Builds docs/data/franchise.json from the D1 league-history database.

Everything ESPN itself knows about (records, streaks, rivalries, score
extremes, standings, draft position, roster moves, season-by-season history,
lineup efficiency) is computed here from D1's teams/matchups/draft_picks/
roster_entries tables. The weekly "Sacko" (lowest scorer of the week, capped
at 3/year since it costs $20 -- past the cap it falls to the next-lowest
scorer, cascading as needed) is also computed from D1's scores rather than
kept by hand; verified against every week the old league sheet recorded
since the rule started in 2025 and it matches exactly. Only real money
(buy-ins and prize payouts) has no ESPN equivalent; it comes from
database/money.json (money_lib.py).

Lineup efficiency (starters vs. the best lineup that could have been set
from that week's full roster -- see optimal_lineup_points) only covers
EFFICIENCY_START_YEAR on, since that's as far back as ESPN's API retains
per-week bench rosters (see database/schema.sql).

The output JSON shape is unchanged from that earlier pipeline's, so
docs/franchise.html needs no changes at all.

Usage: python generate_franchise_data_d1.py
"""
import json
import os
import statistics
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "database"))
import history_lib as hl
from json_out import write_if_changed  # only when the data changed (audit X #31)
from logo_mirror import mirror_player_logos
import money_lib

OUTPUT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "docs", "data", "franchise.json")
MEDIAN_ERA_START_YEAR = 2025
SACKO_START_YEAR = 2025
SACKO_CAP_PER_YEAR = 3
# roster_entries (per-player weekly box scores, starters + bench) only goes
# back to 2019 -- ESPN's API doesn't retain that detail for earlier seasons
# (see database/schema.sql) -- so lineup-efficiency stats can't cover a
# player's full career the way the rest of this file's stats do.
EFFICIENCY_START_YEAR = 2019
# Thresholds for the "close game" / "blowout" counts in compute_extremes.
CLOSE_GAME_MARGIN = 5
BLOWOUT_MARGIN = 50
STRICT_LINEUP_SLOTS = ("QB", "RB", "WR", "TE", "D/ST", "K")
FLEX_ELIGIBLE_POSITIONS = ("RB", "WR", "TE")


# --------------------------------------------------------------------------
# Loading D1
# --------------------------------------------------------------------------

def load_d1():
    teams = hl.d1_query(
        "SELECT year, team_id, team_name, owner_espn_id, regular_season_standing, "
        "final_standing, acquisitions, logo_url FROM teams"
    )
    matchups = hl.d1_query(
        "SELECT year, week, team_id, opponent_team_id, team_score, opponent_score, "
        "is_playoff, outcome, bracket_type FROM matchups ORDER BY year, week"
    )
    draft_picks = hl.d1_query(
        "SELECT year, round_num, round_pick, team_id FROM draft_picks WHERE round_num = 1"
    )
    season_sackos = hl.d1_query("SELECT year, team_id, week, opponent_team_id FROM season_sackos")
    league_settings = hl.d1_query("SELECT year, settings_json FROM league_settings")
    roster_entries = hl.d1_query(
        "SELECT year, week, team_id, player_id, player_name, position, is_starter, points "
        f"FROM roster_entries WHERE year >= {EFFICIENCY_START_YEAR}"
    )
    return teams, matchups, draft_picks, season_sackos, league_settings, roster_entries


# --------------------------------------------------------------------------
# Per-player derivations
# --------------------------------------------------------------------------

def compute_identity(teams_by_player):
    team_row_by_year = {t["year"]: t for t in teams_by_player}
    ordered_years = sorted(team_row_by_year)
    if not ordered_years:
        return {"current_team_name": None, "current_team_logo": None, "previous_team_names": [], "previous_team_logos": {}}
    names_in_order = [team_row_by_year[y]["team_name"] for y in ordered_years]
    current = names_in_order[-1]
    current_logo = team_row_by_year[ordered_years[-1]].get("logo_url") or None
    seen = []
    # One representative logo_url per distinct past name -- whichever year
    # that name was first used, matching the order `seen` already builds
    # previous_team_names in. A name can map to a dead/expired URL (ESPN
    # stores whatever a manager pasted in at the time, no validation or
    # hosting of its own) -- that's left for the frontend to handle
    # gracefully, not filtered out here.
    logos = {}
    for y in ordered_years[:-1]:
        name = team_row_by_year[y]["team_name"]
        if name != current and name not in seen:
            seen.append(name)
            logos[name] = {"year": y, "logo_url": team_row_by_year[y].get("logo_url") or None}
    return {"current_team_name": current, "current_team_logo": current_logo, "previous_team_names": seen, "previous_team_logos": logos}


def win_pct(w, l, t=0):
    total = w + l + t
    return round((w + 0.5 * t) / total * 100, 1) if total else None


def compute_record_and_points(games, reg_median_by_year_week):
    # bracket_type == 'NONE' is the true regular season; is_playoff is true
    # only for the real championship bracket. Consolation-ladder games
    # (bracket_type is WINNERS_/LOSERS_CONSOLATION_LADDER) are neither --
    # they're post-season placement games for teams that missed the real
    # playoffs, so they count toward total points/extremes but not this split.
    reg = [g for g in games if g["bracket_type"] == "NONE"]
    playoff = [g for g in games if g["is_playoff"]]
    # Tracked separately, not folded into reg or playoff -- these are the
    # "toilet bowl" for teams that missed the real playoffs. Not shown
    # anywhere on the site yet; kept here so it's available if that changes.
    consolation = [g for g in games if g["bracket_type"] == "LOSERS_CONSOLATION_LADDER"]

    def wlt(rows):
        w = sum(1 for g in rows if g["outcome"] == "W")
        l = sum(1 for g in rows if g["outcome"] == "L")
        t = sum(1 for g in rows if g["outcome"] == "T")
        return w, l, t

    reg_w, reg_l, reg_t = wlt(reg)
    # Median era (year >= MEDIAN_ERA_START_YEAR): the league's real regular-
    # season record includes the weekly median game as a second result
    # alongside the real head-to-head matchup -- same rule compute_streaks'
    # "combined" series and generate_league_data_d1.py's standings record
    # already apply. This career-level reg_w/reg_l (and the reg_pct it
    # feeds below) only ever counted the head-to-head half, same gap
    # compute_season_history had per-year.
    for g in reg:
        if g["year"] < MEDIAN_ERA_START_YEAR:
            continue
        median_score = reg_median_by_year_week.get((g["year"], g["week"]))
        if median_score is None or g["team_score"] is None:
            continue
        if g["team_score"] > median_score:
            reg_w += 1
        elif g["team_score"] < median_score:
            reg_l += 1
    playoff_w, playoff_l, _ = wlt(playoff)
    consolation_w, consolation_l, _ = wlt(consolation)

    total_pf = sum(g["team_score"] or 0 for g in games)
    total_pa = sum(g["opponent_score"] or 0 for g in games if g["opponent_team_id"] is not None)
    n = len(games) or 1

    return {
        "record": {"reg_w": reg_w, "reg_l": reg_l, "reg_t": reg_t, "playoff_w": playoff_w, "playoff_l": playoff_l,
                   "consolation_w": consolation_w, "consolation_l": consolation_l},
        "win_rates": {"reg_pct": win_pct(reg_w, reg_l, reg_t), "playoff_pct": win_pct(playoff_w, playoff_l)},
        "points": {
            "total_pf": round(total_pf, 2), "total_pa": round(total_pa, 2),
            "avg_pf": round(total_pf / n, 2), "avg_pa": round(total_pa / n, 2),
        },
    }, reg


def compute_all_play(matchups, team_id_to_player_by_year):
    """"Power Ranking": for every true-regular-season week (bracket_type
    'NONE'), compares a player's score against every OTHER player who
    played that same week -- not just who they were actually matched
    against -- answering "if you'd played everyone, every week, how
    would you have done." Summed across a player's whole career (every
    year, not just MEDIAN_ERA_START_YEAR on -- unlike
    reg_median_by_year_week below, there's no "median" concept this
    needs to stay comparable with, so it can use full history).
    Returns {player: {"w", "l", "t", "pct"}}, pct a normal win
    percentage with a tie counted as half a win."""
    by_week = {}
    for m in matchups:
        if m["bracket_type"] != "NONE":
            continue
        if m["opponent_team_id"] is not None and m["outcome"] is None:
            continue  # real matchup ESPN hasn't decided yet
        if m["team_score"] is None:
            continue
        player = team_id_to_player_by_year.get((m["year"], m["team_id"]))
        if not player:
            continue
        by_week.setdefault((m["year"], m["week"]), {})[player] = m["team_score"]

    record = {}
    for wk_scores in by_week.values():
        entries = list(wk_scores.items())
        for player, score in entries:
            r = record.setdefault(player, {"w": 0, "l": 0, "t": 0})
            for other, other_score in entries:
                if other == player:
                    continue
                if score > other_score:
                    r["w"] += 1
                elif score < other_score:
                    r["l"] += 1
                else:
                    r["t"] += 1

    for r in record.values():
        total = r["w"] + r["l"] + r["t"]
        r["pct"] = round((r["w"] + r["t"] * 0.5) / total * 100, 1) if total else None
    return record


def compute_median_stats(reg_games_by_year_week, player_reg_games):
    """Median-era (year >= MEDIAN_ERA_START_YEAR) regular-season median
    wins/losses."""
    med_w = med_l = 0
    for g in player_reg_games:
        if g["year"] < MEDIAN_ERA_START_YEAR:
            continue
        median_score = reg_games_by_year_week.get((g["year"], g["week"]))
        if median_score is None or g["team_score"] is None:
            continue
        if g["team_score"] > median_score:
            med_w += 1
        elif g["team_score"] < median_score:
            med_l += 1
    return {"wins": med_w, "losses": med_l, "pct": win_pct(med_w, med_l)}


def compute_extremes(games, cons_weeks):
    """cons_weeks: this manager's (year, week) consolation-bracket games, from
    the Game Tracker's hand-tagged "Cons" type (D1's bracket_type can't tell
    them from the Sacko/3rd/5th games). Their scores count for the high --
    the weekly high-score prize counts every game -- but not the low, since
    a lineup nobody set for a game with nothing riding on it isn't a real
    low score. Same rule as Game Records and League History."""
    scores = [g["team_score"] for g in games if g["team_score"] is not None]
    nonzero_scores = [g["team_score"] for g in games if g["team_score"] is not None and g["team_score"] > 0
                      and (g["year"], g["week"]) not in cons_weeks]
    win_margins, loss_margins = [], []
    for g in games:
        if g["opponent_team_id"] is None or g["team_score"] is None or g["opponent_score"] is None:
            continue
        margin = round(g["team_score"] - g["opponent_score"], 2)
        if margin > 0:
            win_margins.append(margin)
        elif margin < 0:
            loss_margins.append(-margin)
    return {
        "highest_score": max(scores) if scores else None,
        "lowest_score": min(nonzero_scores) if nonzero_scores else None,
        "biggest_win_margin": max(win_margins) if win_margins else None,
        "lowest_win_margin": min(win_margins) if win_margins else None,
        "biggest_loss_margin": max(loss_margins) if loss_margins else None,
        "lowest_loss_margin": min(loss_margins) if loss_margins else None,
        # Close/blowout counts, for achievement-style milestones ("Heartbreaker",
        # "Blowout Artist") -- cheap to add since win_margins/loss_margins are
        # already fully materialized above, just never counted before.
        "close_wins": sum(1 for m in win_margins if m < CLOSE_GAME_MARGIN),
        "close_losses": sum(1 for m in loss_margins if m < CLOSE_GAME_MARGIN),
        "blowout_wins": sum(1 for m in win_margins if m >= BLOWOUT_MARGIN),
        "blowout_losses": sum(1 for m in loss_margins if m >= BLOWOUT_MARGIN),
    }


def longest_and_current_streak(outcomes):
    """outcomes: ordered list of True (win) / False (loss). Returns
    (longest_win_streak, longest_loss_streak, current_streak) where current
    streak is positive for an active win streak, negative for a loss streak,
    0 if there are no outcomes at all."""
    if not outcomes:
        return 0, 0, 0
    longest_win = longest_loss = 0
    run = 0
    prev = None
    for outcome in outcomes:
        if outcome == prev:
            run += 1
        else:
            run = 1
            prev = outcome
        if outcome:
            longest_win = max(longest_win, run)
        else:
            longest_loss = max(longest_loss, run)
    current = run if prev else -run
    return longest_win, longest_loss, current


def compute_streaks(games, reg_games_by_year_week):
    h2h, combined, median = [], [], []
    for g in games:
        if g["opponent_team_id"] is None or g["team_score"] is None or g["opponent_score"] is None:
            continue
        beat_opponent = g["team_score"] > g["opponent_score"]
        h2h.append(beat_opponent)
        combined.append(beat_opponent)
        if g["bracket_type"] == "NONE" and g["year"] >= MEDIAN_ERA_START_YEAR:
            median_score = reg_games_by_year_week.get((g["year"], g["week"]))
            if median_score is not None:
                beat_median = g["team_score"] > median_score
                combined.append(beat_median)
                median.append(beat_median)

    def package(outcomes):
        w, l, cur = longest_and_current_streak(outcomes)
        return {"longest_win": w, "longest_loss": l, "current": cur}

    return {"head_to_head": package(h2h), "combined": package(combined), "median": package(median)}


def compute_rivalries(games, team_id_to_player_by_year, active_players):
    records = {}
    for g in games:
        opp_id = g["opponent_team_id"]
        if opp_id is None or g["team_score"] is None or g["opponent_score"] is None:
            continue
        opp_name = team_id_to_player_by_year.get((g["year"], opp_id))
        if not opp_name:
            continue
        rec = records.setdefault(opp_name, {"w": 0, "l": 0})
        if g["team_score"] > g["opponent_score"]:
            rec["w"] += 1
        elif g["team_score"] < g["opponent_score"]:
            rec["l"] += 1

    qualifying = {opp: r for opp, r in records.items() if r["w"] + r["l"] >= 3}
    if not qualifying:
        return {"nemesis": None, "favorite_opponent": None, "all": []}

    def pct(rec):
        total = rec["w"] + rec["l"]
        return rec["w"] / total if total else 0

    def package(opp):
        rec = qualifying[opp]
        return {"opponent": opp, "wins": rec["w"], "losses": rec["l"], "win_pct": round(pct(rec) * 100, 1)}

    def build(pick_fn):
        top_opp = pick_fn(qualifying)
        result = package(top_opp)
        if top_opp not in active_players:
            active_qualifying = {o: r for o, r in qualifying.items() if o in active_players and o != top_opp}
            if active_qualifying:
                result["also"] = package(pick_fn(active_qualifying))
        return top_opp, result

    nemesis_opp, nemesis = build(lambda pool: min(pool, key=lambda o: pct(pool[o])))
    favorite_opp, favorite = build(lambda pool: max(pool, key=lambda o: pct(pool[o])))
    if nemesis_opp == favorite_opp:
        favorite = None

    # Every qualifying opponent, not just the best/worst -- nemesis/favorite
    # above stay as they were for anything still reading just those two.
    all_opponents = sorted((package(opp) for opp in qualifying), key=lambda r: r["win_pct"], reverse=True)
    return {"nemesis": nemesis, "favorite_opponent": favorite, "all": all_opponents}


def compute_weekly_sackos(matchups, team_id_to_player_by_year):
    """The weekly Sacko is the lowest scorer of the week, every scheduled
    week (playoffs included) -- but capped at SACKO_CAP_PER_YEAR per person
    per year since it costs $20/week; past the cap it falls to the
    next-lowest scorer that week, cascading further if they're capped too.
    Returns {player: total count across all years}."""
    # A week counts once every game in it is decided: ESPN lists a coming
    # week's matchups at 0-0, which would hand an unplayed week's Sacko to
    # whichever team is listed first.
    open_weeks = {(m["year"], m["week"]) for m in matchups
                  if m["opponent_team_id"] is not None and m["outcome"] is None}
    scores_by_week = {}
    for m in matchups:
        if m["year"] < SACKO_START_YEAR or m["team_score"] is None or (m["year"], m["week"]) in open_weeks:
            continue
        scores_by_week.setdefault((m["year"], m["week"]), []).append((m["team_id"], m["team_score"]))

    counts = {}  # (year, player) -> count this year
    totals = {}  # player -> total count
    for (year, week), rows in sorted(scores_by_week.items()):
        for team_id, _ in sorted(rows, key=lambda r: r[1]):
            player = team_id_to_player_by_year.get((year, team_id))
            if player is None:
                continue
            if counts.get((year, player), 0) < SACKO_CAP_PER_YEAR:
                counts[(year, player)] = counts.get((year, player), 0) + 1
                totals[player] = totals.get(player, 0) + 1
                break
    return totals


def compute_moves(teams_by_player):
    """ESPN's own "Acquisitions" counter -- the number it surfaces as a
    team's transaction/moves count on its team-card view."""
    by_year = {t["year"]: t["acquisitions"] or 0 for t in teams_by_player}
    if not by_year:
        return {"total": 0, "avg_per_season": 0, "busiest_season": None}
    busiest_year = max(by_year, key=lambda y: by_year[y])
    return {
        "total": sum(by_year.values()),
        "avg_per_season": round(sum(by_year.values()) / len(by_year), 1),
        "busiest_season": {"year": busiest_year, "moves": by_year[busiest_year]},
    }


def compute_draft(teams_by_player, draft_pos_by_year_team):
    positions = [
        draft_pos_by_year_team[(t["year"], t["team_id"])]
        for t in teams_by_player if (t["year"], t["team_id"]) in draft_pos_by_year_team
    ]
    if not positions:
        return {"avg_position": None, "best_position": None, "worst_position": None}
    return {
        "avg_position": round(sum(positions) / len(positions), 1),
        "best_position": min(positions),
        "worst_position": max(positions),
    }


def compute_standings(teams_by_player, games, sacko_years):
    placements = [t["regular_season_standing"] for t in teams_by_player if t["regular_season_standing"] is not None]
    finals = {t["year"]: t["final_standing"] for t in teams_by_player}
    playoff_years = {g["year"] for g in games if g["is_playoff"]}
    bye_count = sum(1 for g in games if g["opponent_team_id"] is None)
    player_years = {t["year"] for t in teams_by_player}
    return {
        "reg_season_champs": sum(1 for p in placements if p == 1),
        "best_regular_finish": min(placements) if placements else None,
        "worst_regular_finish": max(placements) if placements else None,
        "playoff_appearances": len(playoff_years),
        "champ_appearances": sum(1 for f in finals.values() if f in (1, 2)),
        "championships": sum(1 for f in finals.values() if f == 1),
        "sackos": len(player_years & sacko_years),
        "byes": bye_count,
    }


def compute_season_history(teams_by_player, games, reg_median_by_year_week):
    games_by_year = {}
    for g in games:
        games_by_year.setdefault(g["year"], []).append(g)

    history = []
    for t in sorted(teams_by_player, key=lambda t: t["year"]):
        year = t["year"]
        year_games = games_by_year.get(year, [])
        reg = [g for g in year_games if g["bracket_type"] == "NONE"]
        playoff = [g for g in year_games if g["is_playoff"]]
        reg_w = sum(1 for g in reg if g["outcome"] == "W")
        reg_l = sum(1 for g in reg if g["outcome"] == "L")
        # Median era (year >= MEDIAN_ERA_START_YEAR): the league's actual
        # regular-season record includes the weekly median game as a second
        # result alongside the real head-to-head matchup -- same rule
        # compute_median_stats/generate_league_data_d1.py's standings record
        # already apply. reg_w/reg_l above only ever counted the
        # head-to-head half, which read as a stale pre-median record right
        # next to the (already median-inclusive) standing shown beside it.
        if year >= MEDIAN_ERA_START_YEAR:
            for g in reg:
                median_score = reg_median_by_year_week.get((g["year"], g["week"]))
                if median_score is None or g["team_score"] is None:
                    continue
                if g["team_score"] > median_score:
                    reg_w += 1
                elif g["team_score"] < median_score:
                    reg_l += 1
        playoff_w = sum(1 for g in playoff if g["outcome"] == "W")
        playoff_l = sum(1 for g in playoff if g["outcome"] == "L")
        made_playoffs = len(playoff) > 0
        points_for = sum(g["team_score"] or 0 for g in year_games)
        history.append({
            "year": year,
            "team_name": t["team_name"],
            "reg_record": f"{reg_w}-{reg_l}",
            "reg_standing": t["regular_season_standing"],
            "made_playoffs": made_playoffs,
            "playoff_record": f"{playoff_w}-{playoff_l}" if made_playoffs else None,
            "final_standing": t["final_standing"],
            "champion": t["final_standing"] == 1,
            "points_for": round(points_for, 2) if year_games else None,
        })
    return history


# --------------------------------------------------------------------------
# Lineup efficiency (starters vs. optimal, 2019+ only -- see EFFICIENCY_START_YEAR)
# --------------------------------------------------------------------------

def roster_slot_counts_by_year(league_settings):
    """year -> {slot: starting-slot count}, from league_settings.settings_json,
    with the two non-starting slots (BE, IR) dropped -- what's left is
    exactly the lineup optimal_lineup_points needs to fill."""
    out = {}
    for row in league_settings:
        counts = json.loads(row["settings_json"]).get("position_slot_counts") or {}
        out[row["year"]] = {k: v for k, v in counts.items() if k not in ("BE", "IR")}
    return out


def optimal_lineup_points(entries, slot_counts):
    """The most points a valid starting lineup could have scored from this
    team-week's full roster (bench and IR included -- anyone rostered was
    legally startable that week), given that year's starting-slot structure.
    Fills each strict slot (QB/RB/WR/TE/D-ST/K) with its best available
    player(s) first, then the flex slot(s) (RB/WR/TE) with the best players
    left over regardless of position. That greedy order is provably optimal
    here -- there's exactly one flex category and no overlap against the
    strict slots, so a player who out-scores the field at their own strict
    position can never be better used by bumping a worse player into flex
    instead.

    One known gap: eligibility is read from the player's primary `position`
    that week, not ESPN's actual per-player eligible-slot list (not stored
    here), so a rare real case like 2020's Taysom Hill -- ESPN listed him as
    TE-eligible that season despite being a true QB -- is treated as
    QB-only. That can only ever make this function's answer a slight
    underestimate of the true optimal, never an overestimate.
    """
    by_pos = {}
    for e in entries:
        by_pos.setdefault(e["position"], []).append(e)
    used_ids, total = set(), 0.0
    for pos in STRICT_LINEUP_SLOTS:
        need = slot_counts.get(pos, 0)
        if not need:
            continue
        for e in sorted(by_pos.get(pos, []), key=lambda e: -(e["points"] or 0))[:need]:
            used_ids.add(e["player_id"])
            total += e["points"] or 0
    flex_need = slot_counts.get("RB/WR/TE", 0)
    if flex_need:
        flex_pool = sorted(
            (e for e in entries if e["position"] in FLEX_ELIGIBLE_POSITIONS and e["player_id"] not in used_ids),
            key=lambda e: -(e["points"] or 0),
        )
        total += sum(e["points"] or 0 for e in flex_pool[:flex_need])
    return round(total, 2)


def compute_team_week_efficiency(roster_entries, matchups, slot_counts_by_year):
    """One row per (year, week, team_id) that has both a decided matchup and
    roster data: the actual score (what was really started, from the
    matchup itself), the optimal score (see optimal_lineup_points above),
    and that week's single highest-scoring benched player (for the "worst
    bench miss" stat). Shared across every player's aggregation below,
    computed once rather than re-scanned per player."""
    entries_by_team_week = {}
    for e in roster_entries:
        entries_by_team_week.setdefault((e["year"], e["week"], e["team_id"]), []).append(e)

    matchup_by_team_week = {(m["year"], m["week"], m["team_id"]): m for m in matchups if m["outcome"] is not None}

    rows = []
    for (year, week, team_id), entries in entries_by_team_week.items():
        slot_counts = slot_counts_by_year.get(year)
        m = matchup_by_team_week.get((year, week, team_id))
        if not slot_counts or not m or m["team_score"] is None:
            continue
        bench = [e for e in entries if not e["is_starter"]]
        best_bench = max(bench, key=lambda e: e["points"] or 0) if bench else None
        rows.append({
            "year": year, "week": week, "team_id": team_id,
            "bracket_type": m["bracket_type"], "opponent_score": m["opponent_score"],
            "actual": round(m["team_score"], 2),
            "optimal": optimal_lineup_points(entries, slot_counts),
            "best_bench": best_bench,
        })
    return rows


def compute_efficiency(team_week_rows, team_id_to_player_by_year, player):
    rows = [r for r in team_week_rows if team_id_to_player_by_year.get((r["year"], r["team_id"])) == player]
    if not rows:
        return None

    total_actual = sum(r["actual"] for r in rows)
    total_optimal = sum(r["optimal"] for r in rows)
    # A tiny epsilon rather than exact equality -- these are sums of
    # rounded-to-2-decimal floats, so a truly "perfect" lineup can still be
    # off by a fraction of a cent's worth of floating-point noise.
    perfect_lineups = sum(1 for r in rows if r["optimal"] - r["actual"] <= 0.005)

    worst = max(rows, key=lambda r: r["optimal"] - r["actual"])
    worst_game = None
    if worst["optimal"] - worst["actual"] > 0.005:
        worst_game = {
            "year": worst["year"], "week": worst["week"], "bracket_type": worst["bracket_type"],
            "actual": worst["actual"], "optimal": worst["optimal"],
            "diff": round(worst["optimal"] - worst["actual"], 2),
        }

    bench_rows = [r for r in rows if r["best_bench"]]
    worst_bench_miss = None
    if bench_rows:
        wb = max(bench_rows, key=lambda r: r["best_bench"]["points"] or 0)
        b = wb["best_bench"]
        worst_bench_miss = {
            "year": wb["year"], "week": wb["week"], "bracket_type": wb["bracket_type"],
            "player_name": b["player_name"], "points": round(b["points"] or 0, 2),
            "actual_score": wb["actual"], "optimal_score": wb["optimal"],
        }

    # Optimal record is regular-season only, matching how "record" is
    # scoped everywhere else in this file -- and compares this player's
    # optimal score against the OPPONENT'S REAL score, i.e. "what if only
    # I had set my best lineup," not a hypothetical rematch.
    reg_rows = [r for r in rows if r["bracket_type"] == "NONE" and r["opponent_score"] is not None]

    def outcome(mine, theirs):
        return "w" if mine > theirs else "l" if mine < theirs else "t"

    def record(score_key):
        w = sum(1 for r in reg_rows if outcome(r[score_key], r["opponent_score"]) == "w")
        l = sum(1 for r in reg_rows if outcome(r[score_key], r["opponent_score"]) == "l")
        t = sum(1 for r in reg_rows if outcome(r[score_key], r["opponent_score"]) == "t")
        return {"w": w, "l": l, "t": t}

    actual_record, optimal_record = record("actual"), record("optimal")

    by_year = {}
    for r in rows:
        y = by_year.setdefault(r["year"], {"actual": 0.0, "optimal": 0.0, "games": 0})
        y["actual"] += r["actual"]
        y["optimal"] += r["optimal"]
        y["games"] += 1
    by_season = [
        {"year": year, "games": v["games"], "pct": round(v["actual"] / v["optimal"] * 100, 1) if v["optimal"] else None}
        for year, v in sorted(by_year.items())
    ]

    return {
        "games_analyzed": len(rows),
        "career_pct": round(total_actual / total_optimal * 100, 1) if total_optimal else None,
        "points_left_on_bench": round(total_optimal - total_actual, 2),
        "avg_points_left": round((total_optimal - total_actual) / len(rows), 2),
        "perfect_lineups": perfect_lineups,
        "worst_game": worst_game,
        "worst_bench_miss": worst_bench_miss,
        "optimal_record": {"actual": actual_record, "optimal": optimal_record,
                            "extra_wins": optimal_record["w"] - actual_record["w"], "games": len(reg_rows)},
        "by_season": by_season,
    }


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def main():
    print("Loading D1 (teams + matchups + draft_picks + season_sackos + league_settings + roster_entries)...")
    teams, matchups, draft_picks, season_sackos, league_settings, roster_entries = load_d1()

    # Overwrite ESPN's own final_standing with the league's actual rule --
    # see history_lib.apply_final_standings.
    hl.apply_final_standings(teams, matchups, season_sackos)

    # Keyed by (year, team_id), not just team_id -- ESPN does sometimes
    # reassign a departed owner's numeric team_id to a new owner in a later
    # year (team_id 9 was Corey Costello in 2017-2018, then reassigned to
    # Collin starting 2019), so team_id alone isn't a stable identity key.
    team_id_to_player_by_year = {}
    for player, ids in hl.SHEET_NAME_TO_ESPN_IDS.items():
        for t in teams:
            if t["owner_espn_id"] in ids:
                team_id_to_player_by_year[(t["year"], t["team_id"])] = player

    sacko_years_by_player = {}
    for s in season_sackos:
        player = team_id_to_player_by_year.get((s["year"], s["team_id"]))
        if player:
            sacko_years_by_player.setdefault(player, set()).add(s["year"])

    draft_pos_by_year_team = {(d["year"], d["team_id"]): d["round_pick"] for d in draft_picks}

    matchups_by_team_year = {}
    for m in matchups:
        matchups_by_team_year.setdefault((m["year"], m["team_id"]), []).append(m)

    # Median-era regular-season median score per (year, week), across every
    # team that played that week -- used for combined/median streaks and luck.
    # Excludes real matchups ESPN hasn't decided yet (see the `games` filter
    # below for why that's not the same as a missing score).
    reg_scores_by_year_week = {}
    for m in matchups:
        if m["bracket_type"] != "NONE" or m["year"] < MEDIAN_ERA_START_YEAR:
            continue
        if m["opponent_team_id"] is not None and m["outcome"] is None:
            continue
        reg_scores_by_year_week.setdefault((m["year"], m["week"]), []).append(m["team_score"])
    reg_median_by_year_week = {k: statistics.median(v) for k, v in reg_scores_by_year_week.items() if v}

    all_players = list(hl.SHEET_NAME_TO_ESPN_IDS)
    current_year = max(t["year"] for t in teams)
    active_players = {team_id_to_player_by_year[(current_year, t["team_id"])] for t in teams
                       if t["year"] == current_year and (current_year, t["team_id"]) in team_id_to_player_by_year}

    cons_weeks_by_player = {}
    for g in hl.derive_game_log(teams, matchups, season_sackos):
        if g["type"] == "Cons":
            for name in (g["p1"], g["p2"]):
                if name:
                    cons_weeks_by_player.setdefault(name, set()).add((g["year"], g["week"]))
    weekly_sacko_counts = compute_weekly_sackos(matchups, team_id_to_player_by_year)
    managers_by_year = {}
    for (year, _team_id), name in team_id_to_player_by_year.items():
        managers_by_year.setdefault(year, []).append(name)
    money_block = money_lib.career_money(
        weekly_sacko_counts, managers_by_year,
        money_lib.computed_earnings(teams, matchups, team_id_to_player_by_year))

    slot_counts_by_year = roster_slot_counts_by_year(league_settings)
    team_week_efficiency = compute_team_week_efficiency(roster_entries, matchups, slot_counts_by_year)
    all_play = compute_all_play(matchups, team_id_to_player_by_year)

    players_out = []
    for player in all_players:
        teams_by_player = [t for t in teams if team_id_to_player_by_year.get((t["year"], t["team_id"])) == player]
        if not teams_by_player:
            continue

        games = []
        for t in teams_by_player:
            games += matchups_by_team_year.get((t["year"], t["team_id"]), [])
        # Drop real matchups ESPN hasn't decided yet. currentMatchupPeriod
        # can tick over to a new week before that week's games actually
        # kick off, so a still-undecided matchup can already have a D1 row
        # -- team_score/opponent_score both 0 pre-kickoff, or a real but
        # partial live total once they've started -- with outcome still
        # None either way. Every consumer below (record/points, extremes,
        # streaks, rivalries) only ever checked score fields for None, so a
        # 0-0 "game" that hasn't happened yet was passing straight through
        # as a counted loss (0 is not > or < 0, but score comparisons
        # elsewhere could go either way once real partial scores are
        # involved). Byes are unaffected -- opponent_team_id is None and
        # outcome is *always* None for those even long after the fact, and
        # everything downstream already treats a None opponent as "not a
        # real game" on its own.
        games = [g for g in games if g["opponent_team_id"] is None or g["outcome"] is not None]
        games.sort(key=lambda g: (g["year"], g["week"]))
        reg_games = [g for g in games if g["bracket_type"] == "NONE"]

        career, _ = compute_record_and_points(games, reg_median_by_year_week)
        median = compute_median_stats(reg_median_by_year_week, reg_games)
        career["median"] = median
        career["win_rates"]["median_pct"] = median["pct"]
        career["standings"] = compute_standings(teams_by_player, games, sacko_years_by_player.get(player, set()))

        years_played = sorted({t["year"] for t in teams_by_player})
        players_out.append({
            "name": player,
            **compute_identity(teams_by_player),
            "founded_year": years_played[0] if years_played else None,
            "seasons": len(years_played),
            "career": career,
            "extremes": compute_extremes(games, cons_weeks_by_player.get(player, set())),
            "streaks": compute_streaks(games, reg_median_by_year_week),
            "rivalries": compute_rivalries(games, team_id_to_player_by_year, active_players),
            "moves": compute_moves(teams_by_player),
            "draft": compute_draft(teams_by_player, draft_pos_by_year_team),
            "weekly_sackos": weekly_sacko_counts.get(player, 0),
            "money": money_block.get(player),
            "season_history": compute_season_history(teams_by_player, games, reg_median_by_year_week),
            "efficiency": compute_efficiency(team_week_efficiency, team_id_to_player_by_year, player),
            "all_play": all_play.get(player),
        })

    # Serve every logo from the site's own copy (logo_mirror.py).
    mirror_player_logos(players_out)

    output = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "median_era_start_year": MEDIAN_ERA_START_YEAR,
        "efficiency_start_year": EFFICIENCY_START_YEAR,
        "players": players_out,
    }

    if not write_if_changed(OUTPUT_PATH, output, indent=2):
        return
    print(f"Wrote {len(players_out)} franchises to {OUTPUT_PATH}")


if __name__ == "__main__":
    main()
