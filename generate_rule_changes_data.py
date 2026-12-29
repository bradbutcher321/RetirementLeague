"""
Builds docs/data/rule-changes.json: a year-by-year rules timeline sourced
from D1's league_settings and teams tables (real ESPN rule/format and
manager-roster history, every year 2015-present) plus database/money.json
(buy-in and payout amounts per year -- ESPN has no record of money; see
money_lib.py).

Shape:
  - "snapshots": one full rules+money+managers record per year that changed
    *something* from the year before (format, buy-in, or who's in the
    league) -- always starts with the very first season. This is the list
    the page's year tabs are built from.
  - "current": the latest season's full record, same shape as a snapshot.
    If the latest season's payouts aren't final yet (still in progress),
    the payouts shown fall back to the most recent completed season's and
    say so via "payouts_year".
  - "changes": one entry per snapshot year after the first, describing what
    changed from the year before (used for the timeline below the tabs).

Usage: python generate_rule_changes_data.py
"""
import json
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "database"))
import history_lib as hl
from json_out import write_if_changed  # only when the data changed (audit X #31)
import money_lib

OUTPUT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "docs", "data", "rule-changes.json")

# Combo lineup slots all mean "FLEX" for a human-readable roster structure;
# bench/IR aren't part of the "starting lineup" a rules page cares about.
FLEX_SLOTS = {"RB/WR", "RB/WR/TE", "WR/TE", "OP"}
EXCLUDED_SLOTS = {"BE", "IR"}
STARTER_ORDER = ["QB", "RB", "WR", "TE", "FLEX", "D/ST", "K"]


def ppr_value(scoring_format):
    rec = next((s for s in scoring_format if s.get("abbr") == "REC"), None)
    return rec["points"] if rec else None


def ppr_label(ppr):
    if ppr is None:
        return "No reception scoring"
    if ppr == 0:
        return "Standard (no PPR)"
    if ppr == 1:
        return "Full PPR"
    return f"{ppr} PPR"


def roster_structure(position_slot_counts):
    merged = {}
    for slot, count in (position_slot_counts or {}).items():
        if slot in EXCLUDED_SLOTS:
            continue
        label = "FLEX" if slot in FLEX_SLOTS else slot
        merged[label] = merged.get(label, 0) + count
    ordered = [k for k in STARTER_ORDER if k in merged] + [k for k in merged if k not in STARTER_ORDER]
    return [{"position": k, "count": merged[k]} for k in ordered]


def rule_year(year, settings):
    return {
        "year": year,
        "team_count": settings.get("team_count"),
        "playoff_team_count": settings.get("playoff_team_count"),
        "ppr_label": ppr_label(ppr_value(settings.get("scoring_format", []))),
        "median_scoring": bool(settings.get("median_scoring")),
        "keeper_count": settings.get("keeper_count") or 0,
        "waiver_type": "FAAB" if settings.get("faab") else "Standard priority waivers",
        "roster_structure": roster_structure(settings.get("position_slot_counts")),
    }


# --------------------------------------------------------------------------
# D1 managers overlay (teams table: who owned a team each year)
# --------------------------------------------------------------------------

def load_managers_by_year():
    """{year: [manager nicknames...] sorted alphabetically} from D1's teams
    table, resolved through history_lib's hand-verified sheet-nickname map
    so names match what the Franchise/Overview pages already call people
    (e.g. "Joe G", "Chappy") instead of raw ESPN account names."""
    rows = hl.d1_query("SELECT year, owner_espn_id FROM teams ORDER BY year")
    managers_by_year = {}
    for r in rows:
        name = hl.ESPN_ID_TO_SHEET_NAME.get(r["owner_espn_id"], r["owner_espn_id"])
        managers_by_year.setdefault(r["year"], set()).add(name)
    return {y: sorted(names) for y, names in managers_by_year.items()}


def resolve_payouts(year, money_by_year, categories_by_year):
    """Prefer the Rules tab's named categories for this year -- falling
    forward from the latest documented season whose buy-in still matches
    this year's actual buy-in, since the category structure is a standing
    rule, not a fact that changes every year. Falls back to anonymous
    ordinal placings derived from actual earnings when no matching
    documented structure exists (true for 2015-2020, before superlative
    payouts existed)."""
    money = money_by_year.get(year)
    if not money:
        return None, []
    anchor_years = [
        y for y, c in categories_by_year.items()
        if y <= year and c["buy_in"] == money["buy_in"]
    ]
    if anchor_years:
        return money["buy_in"], categories_by_year[max(anchor_years)]["categories"]
    payouts = [{"label": f"{ordinal(i + 1)} Place", "amount": amt} for i, amt in enumerate(money["payouts"])]
    return money["buy_in"], payouts


def ordinal(n):
    if 11 <= n % 100 <= 13:
        return f"{n}th"
    return f"{n}{ {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th') }"


# --------------------------------------------------------------------------
# Diffing
# --------------------------------------------------------------------------

def roster_diff(prev_list, curr_list):
    prev = {r["position"]: r["count"] for r in prev_list}
    curr = {r["position"]: r["count"] for r in curr_list}
    parts = []
    changed_positions = set(prev) | set(curr)
    ordered_positions = [p for p in STARTER_ORDER if p in changed_positions] + \
        sorted(changed_positions - set(STARTER_ORDER))
    for pos in ordered_positions:
        p, c = prev.get(pos, 0), curr.get(pos, 0)
        if p == c:
            continue
        if p == 0:
            parts.append(f"added {pos}")
        elif c == 0:
            parts.append(f"dropped {pos}")
        else:
            parts.append(f"{pos} {p} → {c}")
    return f"Roster: {', '.join(parts)}" if parts else None


# Who has been commissioner, by the first season they held it (a season with no
# entry of its own carries the last one forward). 2014 isn't in the data, but
# Joe K ran it, so he shows as removed on the first rule set.
COMMISSIONER_FROM = {2014: "Joe K", 2015: "Brad", 2018: "Jared", 2019: "Joe G", 2020: "Joe K", 2021: "Chad", 2022: "Collin", 2023: "Jon"}


def commissioner_for(year):
    started = [y for y in COMMISSIONER_FROM if y <= year]
    return COMMISSIONER_FROM[max(started)] if started else None


def commissioner_diff(prev_name, curr_name):
    if prev_name == curr_name:
        return None
    parts = ([f"+{curr_name}"] if curr_name else []) + ([f"-{prev_name}"] if prev_name else [])
    return f"Commissioner: {', '.join(parts)}"


def managers_diff(prev_managers, curr_managers):
    prev, curr = set(prev_managers or []), set(curr_managers or [])
    added = sorted(curr - prev)
    removed = sorted(prev - curr)
    parts = [f"+{n}" for n in added] + [f"-{n}" for n in removed]
    return f"Managers: {', '.join(parts)}" if parts else None


def diff_entry(prev, curr, prev_money, curr_money):
    changes = []
    if prev["team_count"] != curr["team_count"]:
        changes.append(f"Teams: {prev['team_count']} → {curr['team_count']}")
    if prev["playoff_team_count"] != curr["playoff_team_count"]:
        changes.append(f"Playoff Teams: {prev['playoff_team_count']} → {curr['playoff_team_count']}")
    if prev["ppr_label"] != curr["ppr_label"]:
        changes.append(f"Scoring: {prev['ppr_label']} → {curr['ppr_label']}")
    if prev["median_scoring"] != curr["median_scoring"]:
        changes.append(f"Median Scoring: {'Yes' if prev['median_scoring'] else 'No'} → {'Yes' if curr['median_scoring'] else 'No'}")
    if prev["waiver_type"] != curr["waiver_type"]:
        changes.append(f"Waivers: {prev['waiver_type']} → {curr['waiver_type']}")
    if prev["keeper_count"] != curr["keeper_count"]:
        changes.append(f"Keepers: {prev['keeper_count'] or 'None'} → {curr['keeper_count'] or 'None'}")
    roster = roster_diff(prev["roster_structure"], curr["roster_structure"])
    if roster:
        changes.append(roster)
    if curr_money and prev_money and prev_money["buy_in"] != curr_money["buy_in"]:
        changes.append(f"Buy-in: ${prev_money['buy_in']} → ${curr_money['buy_in']}")
    managers = managers_diff(prev.get("managers"), curr.get("managers"))
    if managers:
        changes.append(managers)
    commissioner = commissioner_diff(prev.get("commissioner"), curr.get("commissioner"))
    if commissioner:
        changes.append(commissioner)
    return changes


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def main():
    print("Loading D1 (league_settings)...")
    rows = hl.d1_query("SELECT year, settings_json FROM league_settings ORDER BY year")
    settings_by_year = {r["year"]: json.loads(r["settings_json"]) for r in rows}
    years = sorted(settings_by_year)

    print("Loading D1 (teams -> managers)...")
    managers_by_year = load_managers_by_year()

    money_by_year = money_lib.money_by_year(managers_by_year)
    categories_by_year = money_lib.payout_rules()

    def full_record(year):
        rec = rule_year(year, settings_by_year[year])
        rec["managers"] = managers_by_year.get(year, [])
        rec["commissioner"] = commissioner_for(year)
        buy_in, payouts = resolve_payouts(year, money_by_year, categories_by_year)
        rec["buy_in"] = buy_in
        rec["payouts"] = payouts
        return rec

    records = {y: full_record(y) for y in years}
    current_year = years[-1]
    # The first rule set has no earlier year to diff against, so it carries the
    # prior commissioner itself for the page's +/- chips.
    records[years[0]]["previous_commissioner"] = commissioner_for(years[0] - 1)

    # A year gets its own snapshot (and a change entry) whenever the diff
    # against the year before is non-empty; the very first year always
    # starts the list since there's nothing before it to diff against.
    snapshot_years = [years[0]]
    changes = []
    for i in range(1, len(years)):
        prev_year, curr_year = years[i - 1], years[i]
        delta = diff_entry(
            records[prev_year], records[curr_year],
            money_by_year.get(prev_year), money_by_year.get(curr_year),
        )
        if delta:
            snapshot_years.append(curr_year)
            changes.append({"year": curr_year, "changes": delta})

    snapshots = [records[y] for y in snapshot_years]

    current = dict(records[current_year])
    if not current["payouts"]:
        # No buy-in recorded for the current year yet (e.g. a brand new
        # season); show the most recent year that has one as a reference.
        prior_years = [y for y in years if y != current_year and records[y]["payouts"]]
        if prior_years:
            ref_year = max(prior_years)
            current["buy_in"] = records[ref_year]["buy_in"]
            current["payouts"] = records[ref_year]["payouts"]
            current["payouts_year"] = ref_year

    output = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "snapshots": snapshots,
        "current": current,
        "changes": changes,
    }
    if not write_if_changed(OUTPUT_PATH, output, indent=2):
        return
    print(f"Wrote {len(snapshots)} snapshots ({snapshot_years}), {len(changes)} change years, current ({current_year}) to {OUTPUT_PATH}")


if __name__ == "__main__":
    main()
