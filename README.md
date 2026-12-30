# Retirement League

Companion website for the Retirement League fantasy football league — a
static site (GitHub Pages), a Cloudflare Worker that talks to ESPN directly
for the live Dashboard and the parlay, and Python scripts that build the
history pages' data from the league's Cloudflare D1 databases. Every
database is backed up nightly (see Backups below). The league's Google
Sheet, where all of this started, was retired on 2026-12-29.

**Live site:** https://bradbutcher321.github.io/RetirementLeague/

## Pages

- **Live Dashboard** (`docs/index.html`) — current week's median splits,
  matchups, superlatives, and standings. Fetches directly from the
  `worker/` Cloudflare Worker on page load, auto-refreshing every couple
  minutes.
- **Franchise** (`docs/franchise.html`) — career stats per manager, picked
  from a dropdown, in tabs: Performance (streaks, regular season/playoffs),
  Scoring (points, median, money), Efficiency (starters vs. the best lineup
  that could've been set — see below), Rivalries, Draft & Roster, and
  History. Reads a static `docs/data/franchise.json` file, since this data
  only changes when results are entered.
- **Parlay** (`docs/parlay-results.html`) — the current week's parlay (with
  a week picker for past weeks). While legs are open, each manager enters
  theirs here in a sheet, and a commissioner can edit any leg, edit any
  week and lock the legs (`docs/parlay-edit.js`). `docs/parlay-stats.html`
  has the betting stats,
  breakdowns, and "how far parlays get" charts, each with their own
  year / all-time tabs. Reads live from the Worker's `/parlay-stats` route
  (see the Cloudflare architecture note below), not a committed file. A
  still-Pending pick whose game has actually started shows a live score
  (or live stat, for a player prop) that updates every 2 minutes, tinted
  green/red by whether it's currently covering -- see `liveLeg()` in
  `worker/src/parlayGrade.js`. Once a leg is decided, that same score/stat
  sticks around permanently as the reason why (the picks table's `detail`
  column), for the current week and every past week the picker can reach.
- **Rule Changes** (`docs/rule-changes.html`) — year tabs (2015, and every
  later year something changed) for a full rules card shown side by side
  with the current rules, each including buy-in/payout amounts and that
  year's managers; plus a timeline below recapping what changed each year
  (format, buy-in, and manager turnover). Reads a static
  `docs/data/rule-changes.json` file.
- **Draft Board** (`docs/draft-board.html`) — every year's snake draft as a
  round-by-round grid, one card per pick (position, positional rank, NFL
  team, keeper flag), with a year picker. Reads a static
  `docs/data/draft-board.json` file.
- **Standings** (`docs/standings.html`) — regular-season or final standings
  for any year.
- **Head to Head** (`docs/head-to-head.html`) — pick two teams to compare
  their all-time and postseason results, with every game listed.
- **League History** (`docs/overview.html`) — champions, sackos, title
  games, season and weekly scoring records, rankings, earnings, and streaks.
  The filename stays `overview.html` (it was titled "Overview" first) so old
  links and the analytics `page` key both keep working.
- **Game Records** (`docs/game-records.html`) — top-10 single-game records,
  all-time or for a single season. Tapping a game in a top 10 opens both
  teams' lineups from `docs/data/lineups/<year>.json` (2017 on: 2017 is
  starters only, 2018 on adds the bench).

Standings, Head to Head, League History, and Game Records all read
`docs/data/league.json` and share `league.css` / `league-common.js`.
Every page loads `theme.css` (the whole design system: surfaces, state
accents, heroes, tab rows, segmented controls, dropdowns, badges, trays) plus
`nav.css` / `nav.js`, and `page-common.js` for `esc()` / `formatUpdated()`.
A page's own `<style>` block should hold only what genuinely differs from
theme.css — if a rule would be identical on a second page, it belongs in
theme.css instead.

## How it updates

- **`worker/`** — a Cloudflare Worker (`worker/src/`) that the Dashboard
  calls directly. It hits the ESPN Fantasy API itself (JS port of the
  vendored `espn_api/` Python library's logic), computes the same payload
  `index.html` needs, and caches it in Workers KV for two minutes so
  repeated page loads don't hammer ESPN. It also runs on a Cloudflare Cron
  Trigger (see the Parlay bullet below) — the one part of this repo's
  scheduling that isn't GitHub Actions, because GitHub's own `schedule:`
  trigger proved unreliable at 30-minute granularity. See
  `worker/wrangler.toml` for config; `ESPN_SWID`/`ESPN_S2`/`GITHUB_PAT` are
  set via `wrangler secret put` rather than committed.
- **Site analytics** — every page loads `docs/track.js`, which sends an
  anonymous random id plus the page name to the Worker (`worker/src/analytics.js`),
  stored in a D1 database (`worker/schema.sql`). The Live Dashboard's "Site
  Activity" section shows active now, unique visitors and page views today,
  the last 7 days, and top pages. Set `localStorage.setItem('rl-notrack', '1')`
  in a browser to stop counting your own visits.
- **`generate_franchise_data_d1.py`** — reads career stats from D1 (the
  same history the Worker and Standings/League History pages use) plus real
  money from `database/money.json` (see Money below), and writes
  `docs/data/franchise.json`. Also
  computes lineup-efficiency stats (career/season
  starters-vs-optimal percentage, points left on the bench, the single
  worst bench miss, and an "optimal record" recomputing regular-season
  W/L with each week's best possible lineup instead of what was actually
  started) from D1's `roster_entries` table — per-player weekly box scores,
  starters and bench both, only populated 2019 on (see `database/schema.sql`)
  — using a greedy optimal-lineup solver (`optimal_lineup_points`) that
  fills each strict position slot with its best scorer(s) first, then the
  flex slot(s) with the best players left over; provably optimal since
  there's exactly one flex category. Runs Tuesday/Thursday mornings and
  on-demand, in the same workflow as the Draft Board and Rule Changes
  scripts below (`.github/workflows/refresh_franchise_data.yml`).
- **`generate_draft_board_data.py`** — reads `teams`, `draft_picks`, and
  `players` from D1 (plus each player's NFL team, taken from their
  earliest scored `roster_entries` row that year) and writes every year's
  draft as a round × slot grid to `docs/data/draft-board.json`. Runs on
  the same Tuesday/Thursday schedule as the Franchise script above.
- **The parlay** runs in the Worker (site audit X #26). The `picks` table in
  the `retirement-league-parlay` D1 database (`parlay_schema.sql`,
  `worker/migrations/parlay_011_engine.sql`) is the record:
  `worker/src/parlayData.js` saves a manager's leg (`syncLegs`) or a
  commissioner's week (`saveWeek`) straight into it, grades finished legs
  from ESPN every other minute while a game is on (`tick`, using
  `parlayGrade.js` and `parlayEspn.js`), keeps live scores in
  `parlay_live`, and rebuilds the stats blob in KV (`parlayStats.js`) that
  `GET /parlay-stats` serves. Grading covers every bet type except Coin
  Toss; a push, a player missing from the box score, or a sport ESPN
  doesn't cover is left for a commissioner (Commissioner > Parlay > Needs
  a look). The old Python path (grader, publisher,
  sheet-to-D1 sync and their three Actions) is in `archive/parlay_python/`;
  `archive/PARLAY_DATA_MIGRATION.md` has the history before that.

- **`generate_league_data_d1.py`** — writes `docs/data/league.json` from D1
  (`teams`/`matchups`/`draft_picks`/`season_sackos`): per-season rollups,
  draft order, and the game log. Each game carries the league's own label
  (Reg/Play/Champ/3rd/5th/Sacko/Cons/Bye), which ESPN doesn't have;
  `history_lib.derive_game_log` works it out from the bracket (checked
  against all 1,036 games the sheet's hand-kept Game Tracker held when it
  was retired: every label, score and weekly median matched). Earnings come
  from `database/money.json`. Runs every few hours, after each nightly D1
  refresh, and on-demand (`.github/workflows/refresh_league_data.yml`).
- **Money** — ESPN has no record of buy-ins or prize payouts, so they live
  in `database/money.json` (read through `money_lib.py`): past seasons as
  they were paid, plus the named prizes. A finished season with no earnings
  written there is worked out (`money_lib.computed_earnings`): 1st/2nd/3rd
  from the final standings, the top single week, and the most points all
  season, consolation games included. Earnings written in the file always
  win, for a season the league settled differently. A new season with no
  entry is given last season's buy-in for every manager with a team. Parlay
  buy-ins aren't stored: they are $20 for each weekly Sacko, counted from D1.
- **Final standings**: the Franchise and League scripts override ESPN's own
  `final_standing` with the league's actual rule
  (`database/history_lib.compute_final_standings`, one shared function so
  Franchise and Standings/League History can never disagree) — a team that made
  the real playoff bracket keeps ESPN's result; every other team just keeps
  its regular-season standing, since the "loser's bracket" placement games
  don't mean anything to this league; and from 2025 on, the two worst
  regular-season teams' spots are instead decided by the Sacko game
  (`season_sackos`) — the winner takes 2nd-to-last, the loser is the Sacko,
  dead last.
- **`generate_rule_changes_data.py`** — writes `docs/data/rule-changes.json`
  from D1's `league_settings` and `teams` tables (real ESPN rule and
  manager-roster history, every year 2015-present) plus
  `database/money.json` (buy-in and payout amounts). Runs on the same Tuesday/Thursday schedule as the Franchise
  and Draft Board scripts above (a rule/buy-in/manager change is rare, but
  riding the existing schedule is free), plus on-demand.
- **`database/update_history_d1.py`** — the daily foundation everything
  above reads from: re-derives the whole current season from ESPN
  (teams/matchups/draft picks/box scores) and writes it straight to D1 via
  `INSERT OR REPLACE`, so finished games and stat corrections show up
  without tracking "which week is new". Runs daily at 9am UTC and on-demand
  (`.github/workflows/update_history_d1.yml`).

## Backups

`.github/workflows/backup_databases.yml` runs `tools/backup_databases.py`
every night: it exports all four D1 databases (league history, the parlay,
sign-ins/settings/Secret Santa, and the iPhone app's) to plain `.sql` files,
restores each one into a scratch SQLite database to prove it loads, and
commits them to the private `bradbutcher321/RetirementLeague-backups` repo.
That repo's git history is the archive: any past night can be checked out.
A run that can't restore its own export fails and leaves the last good copy
in place; the Worker's daily health check reports a failed or overdue
backup like any other workflow, and Commissioner > Site & Data has a Run
now for it. The backup repo's README has the restore steps, and it also
holds the final copy of the retired Google Sheet (every tab).

Cloudflare's own Time Travel can also roll a D1 database back to any minute
of the last 30 days (`wrangler d1 time-travel restore`); the nightly backup
is the copy that doesn't depend on Cloudflare.

## Manual / one-off tools

Not scheduled anywhere — run by hand when their specific situation comes up.
Each has a full docstring; short version:

The one-time D1 backfill scripts (`build_history_db.py`,
`export_to_d1_sql.py`, `backfill_draft_positions.py`,
`import_season_sackos.py`, `compare_sheet_vs_d1.py`) are in `archive/`.
The last two read the retired Google Sheet and no longer run.

- **`database/refresh_league_settings.py`** — re-pushes `league_settings`
  for a range of years; useful after adding a new field to
  `history_lib.league_settings_row()` that existing D1 rows need to pick up.
- **`tools/`** — `stamp_versions.py` (the `?v=` stamper),
  `backup_databases.py` (the nightly backup) and `santa_announcer.py`.

## Repo layout

```
docs/                   GitHub Pages site (HTML/CSS/JS + franchise.json, league.json, draft-board.json, rule-changes.json)
worker/                 Cloudflare Worker: the live Dashboard, the parlay (picks, grading, stats), sign-in, push
espn_api/               Vendored ESPN Fantasy API client library (Python, football only -- the library's other sports were never imported here and are not vendored). Used by the database/ scripts
money_lib.py                  Buy-ins, payouts and parlay buy-ins, from database/money.json
generate_franchise_data_d1.py  Franchise page data pipeline (D1-backed)
generate_draft_board_data.py  Draft Board page data pipeline
generate_league_data_d1.py    Standings / Head to Head / League History / Game Records data pipeline (D1-backed)
generate_lineup_data_d1.py    Game Records' per-game lineups, 2019 on (D1-backed)
generate_old_lineup_data.py   One-off export of the 2017-2018 lineups straight from ESPN (needs ESPN cookies)
generate_rule_changes_data.py Rule Changes page data pipeline
database/history_lib.py       Shared D1 row-building + final-standings + wrangler-CLI logic, used by every D1-writing script above
database/update_history_d1.py Daily D1 sync from ESPN -- the foundation every *_d1.py script above reads from
tools/                  The ?v= stamper and the nightly database backup
.github/workflows/      Scheduled + manual automation
```
