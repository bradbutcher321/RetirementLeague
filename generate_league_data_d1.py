"""
Writes docs/data/league.json from D1 -- the pipeline for Standings/Head to
Head/Overview/Game Records, following the same pattern as
generate_franchise_data_d1.py.

The game log (every game with the league's own label for it: Reg, Play,
Champ, 3rd, 5th, Sacko, Cons, Bye) is worked out from D1 too -- see
history_lib.derive_game_log. Earnings are the one thing ESPN has no record
of; they come from database/money.json (money_lib.py). The league's Google
Sheet used to supply both and was retired on 2026-12-29.

Everything else -- per-season record/points/rank/playoff-appearance/champ/
sacko, and draft order -- comes from D1's teams/matchups/draft_picks/
season_sackos, computed the same way generate_franchise_data_d1.py computes
them at the career level, just scoped to one year at a time here.

The output JSON shape matches what Standings/Head to Head/Overview/Game
Records already expect, so those pages need no changes.

Usage: python generate_league_data_d1.py
"""
import json
import os
import statistics
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "database"))
import history_lib as hl
from json_out import write_if_changed  # only when the data changed (audit X #31)
import money_lib
from generate_franchise_data_d1 import compute_weekly_sackos

OUTPUT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "docs", "data", "league.json")
MEDIAN_ERA_START_YEAR = 2025


def compact_games(games):
    return [
        [g["year"], g["week"], g["type"], g["p1"], g["p2"], g["s1"], g["s2"], g["winner"], g["gid"], g["median"]]
        for g in games
    ]


# --------------------------------------------------------------------------
# Loading D1
# --------------------------------------------------------------------------

def load_d1():
    teams = hl.d1_query(
        "SELECT year, team_id, team_name, owner_espn_id, regular_season_standing, final_standing FROM teams"
    )
    matchups = hl.d1_query(
        "SELECT year, week, team_id, opponent_team_id, team_score, opponent_score, "
        "is_playoff, outcome, bracket_type FROM matchups ORDER BY year, week"
    )
    draft_picks = hl.d1_query(
        "SELECT year, round_num, round_pick, team_id FROM draft_picks WHERE round_num = 1"
    )
    season_sackos = hl.d1_query("SELECT year, team_id, week, opponent_team_id FROM season_sackos")
    league_settings = hl.d1_query("SELECT year, reg_season_count, playoff_team_count FROM league_settings")
    return teams, matchups, draft_picks, season_sackos, league_settings


# --------------------------------------------------------------------------
# Per-season rollups (mirrors generate_franchise_data_d1.compute_record_and_points
# and compute_median_stats, scoped to a single year instead of a career)
# --------------------------------------------------------------------------

def compute_season_row(player, team, games_this_team_year, reg_median_by_year_week, is_sacko):
    year = team["year"]
    reg = [g for g in games_this_team_year if g["bracket_type"] == "NONE"]
    playoff = [g for g in games_this_team_year if g["is_playoff"]]

    def wl(rows):
        # A playoff bye (no opponent, no outcome) is deliberately not
        # counted as a win here, unlike the old sheet's Total W -- a team
        # that didn't play shouldn't be credited with a result.
        return sum(1 for g in rows if g["outcome"] == "W"), sum(1 for g in rows if g["outcome"] == "L")

    reg_w, reg_l = wl(reg)
    playoff_w, playoff_l = wl(playoff)
    tot_w, tot_l = wl(games_this_team_year)
    reg_pf = round(sum(g["team_score"] or 0 for g in reg), 2)
    reg_pa = round(sum(g["opponent_score"] or 0 for g in reg if g["opponent_team_id"] is not None), 2)
    tot_pf = round(sum(g["team_score"] or 0 for g in games_this_team_year), 2)
    tot_pa = round(sum(g["opponent_score"] or 0 for g in games_this_team_year
                        if g["opponent_team_id"] is not None), 2)

    med_w = med_l = 0
    if year >= MEDIAN_ERA_START_YEAR:
        for g in reg:
            median_score = reg_median_by_year_week.get((year, g["week"]))
            if median_score is None or g["team_score"] is None:
                continue
            if g["team_score"] > median_score:
                med_w += 1
            elif g["team_score"] < median_score:
                med_l += 1

    return {
        "year": year,
        "player": player,
        # That season's team name, for the Dashboard's past seasons.
        "team": team["team_name"],
        "reg_w": reg_w, "reg_l": reg_l, "reg_pf": reg_pf, "reg_pa": reg_pa,
        "tot_w": tot_w, "tot_l": tot_l, "tot_pf": tot_pf, "tot_pa": tot_pa,
        "med_w": med_w, "med_l": med_l,
        "champ": 1 if team["final_standing"] == 1 else 0,
        "playoff": 1 if (playoff_w + playoff_l) > 0 else 0,
        "sacko": 1 if is_sacko else 0,
        "reg_rank": team["regular_season_standing"],
        "final_rank": team["final_standing"],
    }


def main():
    print("Loading D1 (teams + matchups + draft_picks + season_sackos + league_settings)...")
    teams, matchups, draft_picks, season_sackos, league_settings = load_d1()

    # Overwrite ESPN's own final_standing with the league's actual rule --
    # see history_lib.apply_final_standings. Same helper
    # generate_franchise_data_d1.py uses, so this and the Franchise page can
    # never drift apart on it.
    hl.apply_final_standings(teams, matchups, season_sackos)

    # Keyed by (year, team_id), not just team_id -- see generate_franchise_data_d1
    # for why (a departed owner's team_id can be reassigned in a later year).
    team_id_to_player_by_year = {}
    for player, ids in hl.SHEET_NAME_TO_ESPN_IDS.items():
        for t in teams:
            if t["owner_espn_id"] in ids:
                team_id_to_player_by_year[(t["year"], t["team_id"])] = player

    sacko_teams = {(s["year"], s["team_id"]) for s in season_sackos}

    matchups_by_team_year = {}
    for m in matchups:
        matchups_by_team_year.setdefault((m["year"], m["team_id"]), []).append(m)

    # League-wide regular-season median score per (year, week), median era
    # only -- same computation as generate_franchise_data_d1. Excludes real
    # matchups ESPN hasn't decided yet (see the games filter below for why
    # that's not the same as a missing score).
    reg_scores_by_year_week = {}
    for m in matchups:
        if m["bracket_type"] != "NONE" or m["year"] < MEDIAN_ERA_START_YEAR:
            continue
        if m["opponent_team_id"] is not None and m["outcome"] is None:
            continue
        reg_scores_by_year_week.setdefault((m["year"], m["week"]), []).append(m["team_score"])
    reg_median_by_year_week = {k: statistics.median(v) for k, v in reg_scores_by_year_week.items() if v}

    season_out = []
    for t in teams:
        player = team_id_to_player_by_year.get((t["year"], t["team_id"]))
        if player is None:
            continue
        # Drop real matchups ESPN hasn't decided yet. currentMatchupPeriod
        # can tick over to a new week before that week's games actually
        # kick off, so a still-undecided matchup can already have a D1 row
        # -- scores both 0 pre-kickoff, or a real but partial live total
        # once they've started -- with outcome still None either way, and
        # compute_season_row's median comparison below only checks
        # team_score for None, not outcome. Byes are unaffected -- no
        # opponent, and outcome is always None for those even long after
        # the fact.
        games_this_team_year = [
            g for g in matchups_by_team_year.get((t["year"], t["team_id"]), [])
            if g["opponent_team_id"] is None or g["outcome"] is not None
        ]
        is_sacko = (t["year"], t["team_id"]) in sacko_teams
        season_out.append(compute_season_row(player, t, games_this_team_year, reg_median_by_year_week, is_sacko))
    season_out.sort(key=lambda s: (s["year"], s["player"]))

    draft_order = {}
    for d in draft_picks:
        player = team_id_to_player_by_year.get((d["year"], d["team_id"]))
        if player is None or not d["round_pick"]:
            continue
        draft_order.setdefault(player, {})[d["year"]] = d["round_pick"]

    games = hl.derive_game_log(teams, matchups, season_sackos)
    managers_by_year = {}
    for (year, _team_id), player in team_id_to_player_by_year.items():
        managers_by_year.setdefault(year, []).append(player)
    money = money_lib.career_money(
        compute_weekly_sackos(matchups, team_id_to_player_by_year), managers_by_year,
        money_lib.computed_earnings(teams, matchups, team_id_to_player_by_year))

    # The season that just ended, for the home page's season-final view:
    # only once this season's last week is decided.
    current_year = max(t["year"] for t in teams)
    prizes = money_lib.season_prizes(teams, matchups, team_id_to_player_by_year).get(current_year)
    season_final = None
    if prizes:
        named = [dict(t, player=team_id_to_player_by_year.get((t["year"], t["team_id"]))) for t in teams]
        sacko_row = next((s for s in season_sackos if s["year"] == current_year), None)
        sacko = sacko_row and (team_id_to_player_by_year.get((current_year, sacko_row["team_id"])),
                               team_id_to_player_by_year.get((current_year, sacko_row["opponent_team_id"])))
        season_final = money_lib.season_final(current_year, named, games, prizes, sacko)

    payload = {
        "generated_at": None,
        "games": compact_games(games),
        "seasons": season_out,
        "draft_order": draft_order,
        "earnings": {p: (m or {}).get("net_result") for p, m in money.items()},
        # Each season's regular-season length and playoff spots, for the
        # Standings page's playoff line and Clinched/Eliminated tags. String
        # keys, as JSON stores them, so the unchanged-data check below
        # compares like with like.
        "settings": {
            str(ls["year"]): {"reg_weeks": ls["reg_season_count"], "playoff_teams": ls["playoff_team_count"]}
            for ls in league_settings
        },
        # First season with a weekly median game, so Standings counts median
        # wins from the same year this script does.
        "median_era_start_year": MEDIAN_ERA_START_YEAR,
    }
    if season_final:
        payload["season_final"] = season_final
    payload["generated_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    # Only when the data changed (json_out.py, audit X #31): the old check
    # here compared int draft-order keys with the file's string ones, so it
    # never matched and every run committed a new timestamp.
    if not write_if_changed(OUTPUT_PATH, payload, separators=(",", ":")):
        return
    print(f"Wrote {OUTPUT_PATH}: {len(payload['games'])} games, {len(payload['seasons'])} season rows")


if __name__ == "__main__":
    main()
