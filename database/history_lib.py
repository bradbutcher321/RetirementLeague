"""
Shared logic for building league-history rows from ESPN data. Used by both
build_history_db.py (local SQLite -- one-time backfill / dev copy) and
update_history_d1.py (the weekly job that writes straight to Cloudflare D1).
Keeping the row-building logic in one place means both writers agree on
exactly what a "row" is instead of two hand-maintained copies drifting apart.
"""
import json
import os
import shutil
import subprocess
import tempfile
import time
from datetime import datetime

# ESPN's playoffTierType has 4 values: NONE (regular season), WINNERS_BRACKET
# (the championship bracket), WINNERS_CONSOLATION_LADDER (placement games
# among teams that DID make the playoffs but were eliminated before the
# final), and LOSERS_CONSOLATION_LADDER (the "toilet bowl" for teams that
# missed the playoffs). Verified against a real season: a manager's known
# playoff win/loss total exactly equalled WINNERS_BRACKET +
# WINNERS_CONSOLATION_LADDER games, with LOSERS_CONSOLATION_LADDER excluded --
# i.e. "made the playoffs" means being on the winners side at all, not just
# reaching the championship game itself.
REAL_PLAYOFF_BRACKET_TYPES = ("WINNERS_BRACKET", "WINNERS_CONSOLATION_LADDER")

# The year the Sacko game started deciding last/2nd-to-last place. Verified
# against every sheet-recorded year: from this year on, the sheet's Final
# Standings exactly matches "Sacko loser -> last, Sacko winner -> 2nd-to-
# last, every other non-playoff team keeps its regular-season standing."
# Before it, the sheet shows no such override -- every non-playoff team's
# final standing is just its regular-season standing, full stop (a small
# number of exceptions turned out to be the sheet's own data-entry slips,
# not a real rule, and aren't reproduced here).
SACKO_RULE_START_YEAR = 2025

D1_DATABASE_NAME = "retirement-league-history"
WORKER_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "worker")
# On Windows, "npx" the plain command isn't directly executable (it's
# npx.cmd) and CreateProcess won't resolve that the way a shell would;
# resolving the real path here keeps this working the same on a local
# Windows dev machine and a Linux CI runner without needing shell=True.
NPX = shutil.which("npx.cmd") or shutil.which("npx") or "npx"

LEAGUE_ID = 58101
SEASON_MIN_YEAR = 2015     # league inception -- earliest year any data exists
BOX_SCORE_MIN_YEAR = 2019  # earliest year ESPN retains per-week roster/stat data

MANAGER_COLUMNS = ("espn_id", "display_name", "first_name", "last_name")
TEAM_COLUMNS = ("year", "team_id", "team_name", "team_abbrev", "owner_espn_id", "division_id",
                "division_name", "wins", "losses", "ties", "points_for", "points_against",
                "regular_season_standing", "final_standing", "playoff_pct", "streak_length",
                "streak_type", "waiver_rank", "draft_projected_rank", "acquisitions",
                "acquisition_budget_spent", "drops", "trades", "move_to_ir", "logo_url")
MATCHUP_COLUMNS = ("year", "week", "team_id", "opponent_team_id", "team_score", "opponent_score",
                    "is_playoff", "outcome", "bracket_type")
ROSTER_COLUMNS = ("year", "week", "team_id", "player_id", "player_name", "pro_team", "position",
                   "lineup_slot", "is_starter", "points", "projected_points", "stats_json")
DRAFT_COLUMNS = ("year", "round_num", "round_pick", "team_id", "nominating_team_id", "player_id",
                  "player_name", "bid_amount", "keeper_status")
LEAGUE_SETTINGS_COLUMNS = ("year", "name", "team_count", "reg_season_count", "playoff_team_count",
                            "playoff_seed_tie_rule", "scoring_type", "median_scoring", "settings_json")
SEASON_SACKO_COLUMNS = ("year", "team_id", "week", "opponent_team_id", "source")

# Sheet nickname -> ESPN member id(s), hand-verified against D1's managers
# table (first_name/last_name). A list because Flanders' ESPN account
# changed in 2022 ("nicksupz" -> a re-registered "New - nicksupz"); both ids
# are the same person, just different accounts in different years.
SHEET_NAME_TO_ESPN_IDS = {
    "Brad": ["{3D7C21AB-9890-4D8D-8AFF-3036DD3E1793}"],       # Bradley Butcher
    "Flanders": ["{F42F0C91-BB3C-452A-ADB1-DDE83BA7FFFF}",    # Nick Flanders (2015-2021 account)
                 "{74C1B994-16CF-4EEB-81E5-4C1D1CC144EF}"],   # Nick Flanders (2022+ account)
    "Jared": ["{2FD532B2-DF44-4A8B-927E-BD5166ECE13A}"],      # Jared Scott
    "Joe G": ["{5D571B07-0F2E-4FFD-971B-070F2E5FFD2E}"],      # Joseph Gioffre
    "Joe K": ["{876F3438-87D6-498D-BC7E-05FA7CDF6E1C}"],      # Joe Kennedy
    "Chad": ["{C9F6D3FF-4CC6-40D2-B6D3-FF4CC6B0D21E}"],       # Chad Gioffre
    "Jeff": ["{034CDDD4-3BDB-4993-AE6A-84A3E373BF74}"],       # Jeff Reisner
    "Ben": ["{DF056524-CB7D-4F9E-8E21-76A999083891}"],        # Benjamin Reisner
    "Kris": ["{967F62C1-8093-4AD6-9D8F-50E2B9E52D44}"],       # Kris Cruz
    "Collin": ["{E0BF6829-AD9A-448A-948F-D96BD1AD07F9}"],     # Collin Rzeznik
    "Jon": ["{BF9F0CA5-49D9-4E13-8471-DAC6E35A0B27}"],        # Jonathan Dannenhoffer
    "TJ": ["{FD69B08B-CB13-4743-A9B0-8BCB13D74361}"],         # Tj Munroe
    "Chappy": ["{EB483C2B-06E5-4EEA-B724-941C230DA1D5}"],     # Daniel Chappelle (2015-2016)
    "Corey": ["{03143942-F76B-4746-801F-075A39FA7D55}"],      # Corey Costello (2017-2018)
}

ESPN_ID_TO_SHEET_NAME = {espn_id: name for name, ids in SHEET_NAME_TO_ESPN_IDS.items() for espn_id in ids}


def manager_name(owner: dict) -> tuple:
    """Prefer firstName/lastName over displayName -- displayName is usually
    the ESPN account username, not the person's real name."""
    return owner.get("firstName") or "", owner.get("lastName") or ""


def current_nfl_season_year() -> int:
    """The NFL season that's active (or most recently active) right now.
    The season named e.g. "2025" runs roughly Sept 2025 - Feb 2026, so
    before September it's still last year's season."""
    now = datetime.now()
    return now.year if now.month >= 8 else now.year - 1


def manager_rows(teams) -> list:
    seen = {}
    for team in teams:
        for owner in team.owners:
            espn_id = owner.get("id")
            if not espn_id or espn_id in seen:
                continue
            first, last = manager_name(owner)
            seen[espn_id] = (espn_id, owner.get("displayName"), first, last)
    return list(seen.values())


def fix_mojibake(s):
    """ESPN still returns some old team names (Jeff's 2016 "Run EZE 🤑") as
    UTF-8 bytes that were read as Latin-1 when saved. Undo that when the
    round trip decodes cleanly; leave every other string alone."""
    if not s:
        return s
    try:
        fixed = s.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s
    return fixed


def team_rows(year, teams) -> list:
    rows = []
    for team in teams:
        primary_owner = team.owners[0]["id"] if team.owners else None
        rows.append((
            year, team.team_id, fix_mojibake(team.team_name), fix_mojibake(team.team_abbrev), primary_owner,
            team.division_id, team.division_name, team.wins, team.losses, team.ties,
            team.points_for, team.points_against, team.standing, team.final_standing,
            team.playoff_pct, team.streak_length, team.streak_type, team.waiver_rank,
            team.draft_projected_rank, team.acquisitions, team.acquisition_budget_spent,
            team.drops, team.trades, team.move_to_ir, team.logo_url,
        ))
    return rows


def draft_rows(league) -> list:
    rows = []
    for pick in league.draft:
        team_id = pick.team.team_id if pick.team else None
        nominating_id = pick.nominatingTeam.team_id if pick.nominatingTeam else None
        rows.append((
            league.year, pick.round_num, pick.round_pick, team_id, nominating_id,
            pick.playerId, pick.playerName, pick.bid_amount, pick.keeper_status,
        ))
    return rows


def league_settings_row(league) -> tuple:
    s = league.settings
    settings_json = json.dumps({
        "reg_season_count": s.reg_season_count,
        "matchup_periods": s.matchup_periods,
        "veto_votes_required": s.veto_votes_required,
        "team_count": s.team_count,
        "playoff_team_count": s.playoff_team_count,
        "keeper_count": s.keeper_count,
        "trade_deadline": s.trade_deadline,
        "division_map": s.division_map,
        "tie_rule": s.tie_rule,
        "playoff_tie_rule": s.playoff_tie_rule,
        "playoff_matchup_period_length": s.playoff_matchup_period_length,
        "playoff_seed_tie_rule": s.playoff_seed_tie_rule,
        "scoring_type": s.scoring_type,
        "median_scoring": s.median_scoring,
        "position_slot_counts": {k: v for k, v in s.position_slot_counts.items() if v},
        "scoring_format": s.scoring_format,
        "faab": s.faab,
        "acquisition_budget": s.acquisition_budget,
        "acquisition_limit": s.acquisition_limit,
        "matchup_acquisition_limit": s.matchup_acquisition_limit,
        "matchup_limit_per_scoring_period": s.matchup_limit_per_scoring_period,
        "minimum_bid": s.minimum_bid,
        "waiver_process_days": s.waiver_process_days,
        "waiver_process_hour": s.waiver_process_hour,
        "trade_revision_hours": s.trade_revision_hours,
    })
    return (
        league.year, s.name, s.team_count, s.reg_season_count, s.playoff_team_count,
        s.playoff_seed_tie_rule, s.scoring_type, 1 if s.median_scoring else 0, settings_json,
    )


def matchup_weeks(league) -> list:
    """One representative NFL week per matchup period, in order. Almost
    always a 1:1 mapping; only differs for old multi-week playoff rounds,
    where we fall back to that round's first NFL week."""
    periods = league.settings.matchup_periods
    weeks = sorted(weeks[0] for weeks in periods.values())
    cutoff = getattr(league, "currentMatchupPeriod", None)
    if cutoff:
        weeks = [w for w in weeks if w <= cutoff]
    return weeks


def season_only_matchup_rows(league) -> list:
    """Team-level matchup rows built from ESPN's raw schedule -- works for
    years where ESPN gives us records and weekly team totals but no
    per-matchup roster snapshot at all (2015-2018). Reads the raw schedule
    directly (not the Team objects' schedule/scores/outcomes, which discard
    playoffTierType) so a real playoff game can be told apart from a
    consolation-ladder placement game, the same distinction box_scores_to_rows
    makes for 2019+."""
    data = league.espn_request.league_get(params={"view": "mMatchupScore"})
    rows = []
    for m in data.get("schedule", []):
        week = m.get("matchupPeriodId")
        bracket_type = m.get("playoffTierType") or "NONE"
        is_playoff = 1 if bracket_type in REAL_PLAYOFF_BRACKET_TYPES else 0
        winner = m.get("winner", "UNDECIDED")

        def outcome_for(is_home):
            if winner == "UNDECIDED":
                return None
            if winner == "TIE":
                return "T"
            return "W" if (winner == "HOME") == is_home else "L"

        home, away = m.get("home") or {}, m.get("away") or {}
        home_id, away_id = home.get("teamId"), away.get("teamId")
        home_score, away_score = home.get("totalPoints"), away.get("totalPoints")

        if home_id is not None:
            rows.append((league.year, week, home_id, away_id, home_score, away_score,
                         is_playoff, outcome_for(True), bracket_type))
        if away_id is not None:
            rows.append((league.year, week, away_id, home_id, away_score, home_score,
                         is_playoff, outcome_for(False), bracket_type))
    return rows


def box_scores_to_rows(year, week, box_scores) -> tuple:
    """Turns a week's list of BoxScore objects into (matchup_rows, roster_rows)
    ready for INSERT OR REPLACE, matching MATCHUP_COLUMNS / ROSTER_COLUMNS."""
    matchup_rows = []
    roster_rows = []

    for box in box_scores:
        # box.is_playoff is true for ESPN's consolation-ladder placement
        # games too, not just the real championship bracket -- only
        # WINNERS_BRACKET counts as "made the playoffs".
        bracket_type = box.matchup_type
        is_playoff = 1 if bracket_type in REAL_PLAYOFF_BRACKET_TYPES else 0
        home_id = box.home_team.team_id if box.home_team is not None else None
        away_id = box.away_team.team_id if box.away_team is not None else None
        sides = [(home_id, box.home_score, away_id, box.away_score, box.home_lineup, True)]
        if away_id is not None:
            sides.append((away_id, box.away_score, home_id, box.home_score, box.away_lineup, False))

        # box.winner ('UNDECIDED' until final) is the reliable signal here,
        # not the scores -- ESPN's box score API returns 0 (not None) for
        # both scores on a matchup period that's technically "current"
        # (currentMatchupPeriod ticks over before that week's games
        # actually kick off) but hasn't been played yet, and a real but
        # partial live total once it has, so neither case can be told
        # apart from a finished game by score alone.
        def outcome_for(is_home):
            if box.winner == "UNDECIDED" or opp_id is None:
                return None
            if box.winner == "TIE":
                return "T"
            return "W" if (box.winner == "HOME") == is_home else "L"

        for team_id, team_score, opp_id, opp_score, lineup, is_home in sides:
            if team_id is None:
                continue
            outcome = outcome_for(is_home)
            matchup_rows.append((year, week, team_id, opp_id, team_score, opp_score, is_playoff, outcome, bracket_type))

            for p in lineup:
                is_starter = 0 if p.slot_position in ("BE", "IR") else 1
                stats_blob = json.dumps({"actual": p.breakdown, "projected": p.projected_breakdown})
                roster_rows.append((
                    year, week, team_id, p.playerId, p.name, p.proTeam, p.position,
                    p.slot_position, is_starter, p.points, p.projected_points, stats_blob,
                ))

    return matchup_rows, roster_rows


def compute_season_sacko_row(year, teams_this_year, matchups_this_year):
    """The Sacko game is a manually-arranged matchup between the two
    worst regular-season teams, played in the championship week (the same
    week as the WINNERS_BRACKET final) -- confirmed with the league owner;
    the losers-bracket path means nothing for this. Returns a
    SEASON_SACKO_COLUMNS-shaped row for the loser of that matchup, or None
    if the season isn't far enough along to tell yet (the championship
    hasn't been played, or the bottom two teams' matchup that week isn't
    decided). Only ever call this for a year with no existing season_sackos
    row -- history before this rule was formalized was tracked differently
    and isn't reconstructable from bracket data (see migration 004)."""
    champ_weeks = [m["week"] for m in matchups_this_year if m["bracket_type"] == "WINNERS_BRACKET"]
    if not champ_weeks:
        return None
    champ_week = max(champ_weeks)

    standings = sorted(
        (t for t in teams_this_year if t.get("regular_season_standing") is not None),
        key=lambda t: t["regular_season_standing"],
    )
    if len(standings) < 2:
        return None
    bottom_two = {standings[-1]["team_id"], standings[-2]["team_id"]}

    for m in matchups_this_year:
        if m["week"] != champ_week or m["outcome"] != "L":
            continue
        if m["team_id"] in bottom_two and m["opponent_team_id"] in bottom_two:
            return (year, m["team_id"], champ_week, m["opponent_team_id"], "computed")
    return None


def compute_final_standings(year, teams_this_year, matchups_this_year, season_sacko_row):
    """{team_id: final_standing} for one year -- the league's actual rule,
    not ESPN's raw final_standing field, which is shaped by the "loser's
    bracket" (LOSERS_CONSOLATION_LADDER) placement games the league doesn't
    consider meaningful for final standing:
      - A team that played a real playoff-bracket game (WINNERS_BRACKET or
        WINNERS_CONSOLATION_LADDER -- see REAL_PLAYOFF_BRACKET_TYPES) keeps
        ESPN's own final_standing: that's the actual championship result.
      - Every other team keeps its regular-season standing, unchanged.
      - From SACKO_RULE_START_YEAR on, the exception: the two worst
        regular-season teams don't just keep the bottom two spots
        automatically -- the Sacko game (season_sackos) decides which of
        them is which. The winner takes the better (2nd-to-last) spot; the
        loser is the Sacko, dead last.

    season_sacko_row is this year's row from D1's season_sackos table --
    {team_id (loser), opponent_team_id (winner)} -- or None if this year's
    Sacko game hasn't been decided yet (mid-season) or doesn't apply.
    """
    playoff_team_ids = {m["team_id"] for m in matchups_this_year if m["is_playoff"]}
    if not playoff_team_ids:
        # No team has reached a real playoff-bracket game yet this year, so
        # the regular season itself is still in progress -- every team's
        # regular_season_standing is a live, moving snapshot, not a final
        # placement. Assigning it here would crown whoever's currently
        # leading the live regular season a "champion" before the
        # playoffs even start. Leave ESPN's own (still-provisional)
        # final_standing alone instead of computing one.
        return {t["team_id"]: t["final_standing"] for t in teams_this_year}
    final = {}
    for t in teams_this_year:
        if t["team_id"] in playoff_team_ids:
            final[t["team_id"]] = t["final_standing"]
        else:
            final[t["team_id"]] = t["regular_season_standing"]

    if year >= SACKO_RULE_START_YEAR and season_sacko_row:
        team_count = len(teams_this_year)
        loser_id, winner_id = season_sacko_row["team_id"], season_sacko_row["opponent_team_id"]
        if loser_id in final:
            final[loser_id] = team_count
        if winner_id in final:
            final[winner_id] = team_count - 1

    return final


def apply_final_standings(teams, matchups, season_sackos):
    """Overwrites every team dict's final_standing in place with the
    league's actual rule (see compute_final_standings above) instead of
    ESPN's own value. Mutating in place means every downstream read of
    t["final_standing"] picks up the corrected value automatically, with no
    separate lookup to keep in sync -- shared by generate_franchise_data_d1.py
    and generate_league_data_d1.py so they can never drift apart on it."""
    teams_by_year, matchups_by_year = {}, {}
    for t in teams:
        teams_by_year.setdefault(t["year"], []).append(t)
    for m in matchups:
        matchups_by_year.setdefault(m["year"], []).append(m)
    season_sacko_by_year = {s["year"]: s for s in season_sackos}
    for year, teams_this_year in teams_by_year.items():
        final_by_team = compute_final_standings(
            year, teams_this_year, matchups_by_year.get(year, []), season_sacko_by_year.get(year)
        )
        for t in teams_this_year:
            t["final_standing"] = final_by_team.get(t["team_id"], t["final_standing"])


# League History, Head to Head and Game Records list every game with the
# league's own label for it. ESPN only gives four coarse buckets
# (bracket_type), so the label is worked out here. Checked against all 1,036
# games the league sheet's hand-kept Game Tracker held when the sheet was
# retired (2015 through 2026 week 14): every label, score and weekly median
# came out the same.
GAME_TYPE_ORDER = ("Reg", "Cons", "Play", "Bye", "5th", "Sacko", "3rd", "Champ")


def derive_game_log(teams, matchups, season_sackos):
    """Every decided game since 2015, one dict per game, oldest first:
    {year, week, type, p1, p2, s1, s2, winner, margin, gid, median}.

    type is Reg (regular season), Play (a playoff game before the final),
    Champ, 3rd (the semifinal losers, final week), 5th (the first-round
    losers, the week after they lost), Sacko (season_sackos' game), Bye
    (a playoff week off: p2 and s2 are None), or Cons (any other placement
    game, which nothing rides on). A game ESPN hasn't decided is left out,
    and a bye is held back until the rest of its week is decided. p1 is the
    lower ESPN team id. winner is a manager's name or "TIE". gid numbers the
    games in order. median is the middle of every score that week."""
    import statistics

    name = {(t["year"], t["team_id"]): ESPN_ID_TO_SHEET_NAME.get(t["owner_espn_id"]) for t in teams}
    # The Sacko game is in the final week unless its row names another.
    sacko_games = {(s["year"], frozenset((s["team_id"], s["opponent_team_id"]))): s.get("week") for s in season_sackos}
    by_year = {}
    for m in matchups:
        by_year.setdefault(m["year"], []).append(m)

    games = []
    for year in sorted(by_year):
        rows = by_year[year]
        final_weeks = [m["week"] for m in rows if m["bracket_type"] == "WINNERS_BRACKET"]
        final_week = max(final_weeks) if final_weeks else None
        lost_playoff = {(m["week"], m["team_id"]) for m in rows
                        if m["bracket_type"] == "WINNERS_BRACKET" and m["outcome"] == "L"}
        by_week = {}
        for m in rows:
            by_week.setdefault(m["week"], []).append(m)
        for week in sorted(by_week):
            week_rows = by_week[week]
            real = [m for m in week_rows if m["opponent_team_id"] is not None]
            week_done = bool(real) and all(m["outcome"] is not None for m in real)
            week_games = []
            for m in week_rows:
                team, opp, bracket = m["team_id"], m["opponent_team_id"], m["bracket_type"]
                if opp is None:
                    if week_done:
                        week_games.append(("Bye", team, None, m["team_score"], None))
                    continue
                if m["outcome"] is None or team > opp:
                    continue
                if bracket == "NONE":
                    gtype = "Reg"
                elif bracket == "WINNERS_BRACKET":
                    gtype = "Champ" if week == final_week else "Play"
                elif bracket == "WINNERS_CONSOLATION_LADDER":
                    both_just_lost = (week - 1, team) in lost_playoff and (week - 1, opp) in lost_playoff
                    gtype = ("3rd" if week == final_week else "5th") if both_just_lost else "Cons"
                else:
                    pair = (year, frozenset((team, opp)))
                    gtype = "Sacko" if pair in sacko_games and week == (sacko_games[pair] or final_week) else "Cons"
                week_games.append((gtype, team, opp, m["team_score"], m["opponent_score"]))
            scores = [s for g in week_games for s in (g[3], g[4]) if s is not None]
            median = round(statistics.median(scores), 2) if scores else None
            week_games.sort(key=lambda g: (GAME_TYPE_ORDER.index(g[0]), g[1]))
            for gtype, team, opp, s1, s2 in week_games:
                p1, p2 = name.get((year, team)), name.get((year, opp)) if opp is not None else None
                if p1 is None or (opp is not None and p2 is None):
                    continue
                winner = p1 if s2 is None or s1 > s2 else p2 if s2 > s1 else "TIE"
                games.append({
                    "year": year, "week": week, "type": gtype, "p1": p1, "p2": p2, "s1": s1, "s2": s2,
                    "winner": winner, "margin": 0 if s2 is None else round(abs(s1 - s2), 2),
                    "gid": len(games) + 1, "median": median,
                })
    return games


def sql_value(v):
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def insert_or_replace_sql(table, columns, rows) -> list:
    stmts = []
    for row in rows:
        values = ", ".join(sql_value(v) for v in row)
        stmts.append(f"INSERT OR REPLACE INTO {table} ({', '.join(columns)}) VALUES ({values});")
    return stmts


def _comparable(v):
    """One value as D1 hands it back: numbers as floats (a REAL column
    returns 12.0 for 12, and True for 1), JSON text parsed so key order
    doesn't count as a change."""
    if isinstance(v, (bool, int, float)):
        return float(v)
    if isinstance(v, str) and v[:1] in "{[":
        try:
            return json.dumps(json.loads(v), sort_keys=True)
        except ValueError:
            pass
    return v


def changed_rows(table, columns, key_columns, rows, where="1=1", db_name=None) -> list:
    """The rows (in `columns` order) that differ from what D1 already has
    under `where`, or aren't there yet -- so a rerun only pays D1's
    rows-written cost for what actually changed."""
    if not rows:
        return []
    existing = d1_query(f"SELECT {', '.join(columns)} FROM {table} WHERE {where}", db_name=db_name)
    key_idx = [columns.index(c) for c in key_columns]
    have = {}
    for r in existing:
        row = tuple(_comparable(r[c]) for c in columns)
        have[tuple(row[i] for i in key_idx)] = row
    changed = []
    for row in rows:
        norm = tuple(_comparable(v) for v in row)
        if have.get(tuple(norm[i] for i in key_idx)) != norm:
            changed.append(row)
    return changed


def _run_wrangler_d1(args, attempts, timeout=120):
    """Runs `wrangler d1 execute` and returns the finished process, retrying
    up to `attempts` times (15s then 30s apart) on a non-zero exit or a hang.
    Callers only pass attempts > 1 for statements that are safe to repeat
    (reads, INSERT OR REPLACE). Returns the last attempt's result, or None if
    the last attempt timed out."""
    result = None
    for attempt in range(1, attempts + 1):
        try:
            result = subprocess.run(
                [NPX, "-y", "wrangler", "d1", "execute", *args],
                cwd=WORKER_DIR, capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=timeout,
            )
            if result.returncode == 0:
                return result
            detail = f"exit {result.returncode}"
        except subprocess.TimeoutExpired:
            result = None
            detail = f"timed out after {timeout}s"
        if attempt < attempts:
            wait = 15 * attempt
            print(f"wrangler d1 execute failed ({detail}); retrying in {wait}s ({attempt}/{attempts})")
            time.sleep(wait)
    return result


def run_d1_sql(statements, label, db_name=None, attempts=1):
    """Writes `statements` to a temp .sql file and applies it to Cloudflare
    D1 via `wrangler d1 execute --remote`, raising SystemExit with the
    wrangler output on failure. This is the write counterpart to d1_query()
    below, and is shared by every script that writes to D1 directly
    (update_history_d1.py, refresh_league_settings.py,
    backfill_draft_positions.py, import_season_sackos.py)
    instead of each re-implementing the same
    temp-file/subprocess/error-handling around wrangler. Output is
    ascii-encoded defensively on failure -- wrangler output has crashed a
    plain print() on Windows consoles before with a non-ascii character.
    Pass attempts > 1 only when re-applying the statements is harmless
    (INSERT OR REPLACE)."""
    if not statements:
        return
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False, encoding="utf-8") as f:
        f.write("\n".join(statements))
        path = f.name
    try:
        result = _run_wrangler_d1([db_name or D1_DATABASE_NAME, "--remote", f"--file={path}"], attempts)
        if result is None or result.returncode != 0:
            if result is not None:
                print(result.stdout.encode("ascii", "replace").decode("ascii"))
                print(result.stderr.encode("ascii", "replace").decode("ascii"))
            raise SystemExit(f"wrangler d1 execute failed for {label}")
    finally:
        os.unlink(path)


def d1_query(sql, db_name=None, attempts=3):
    """Runs a read-only query against remote D1 via `wrangler d1 execute
    --json` and returns the result rows as a list of dicts. Uses the same
    wrangler-CLI approach as the write path (update_history_d1.py) rather
    than D1's raw HTTP API, so both read and write inherit wrangler's
    already-proven auth/retry behavior. db_name defaults to
    D1_DATABASE_NAME (retirement-league-history) -- pass it explicitly to
    query a different D1 database, same as run_d1_sql already does.
    Retries (reads are always safe to repeat): on the GitHub runner this
    failed about half the time after a ~30s hang. With --json wrangler
    reports its error on stdout, not stderr, so both go in the exception."""
    result = _run_wrangler_d1([db_name or D1_DATABASE_NAME, "--remote", f"--command={sql}", "--json"], attempts)
    if result is None:
        raise RuntimeError(f"D1 query timed out after {attempts} attempt(s)\nSQL: {sql}")
    if result.returncode != 0:
        raise RuntimeError(
            f"D1 query failed (exit {result.returncode}):\nstderr: {result.stderr}\n"
            f"stdout: {result.stdout[:2000]}\nSQL: {sql}"
        )
    data = json.loads(result.stdout)
    return data[0]["results"]
