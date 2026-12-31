/**
 * Builds the full Live Dashboard payload directly from ESPN. This replaced a
 * Python script that did the same work and then wrote it into a Google Sheet;
 * two deliberate simplifications carried over from it, both narrow edge
 * cases:
 *
 *   1. A roster player's pro team is read from the top-level `proTeamId`
 *      only, not cross-checked against that week's stats entries. That extra
 *      check exists to handle a player traded *during* a past week being
 *      looked up later — irrelevant here since this only ever looks at the
 *      current, live week.
 *   2. If ESPN hasn't started returning live projected scores yet for a
 *      matchup (pre-kickoff), projected is reported as 0 instead of being
 *      recomputed by summing each starter's individual projection. That
 *      per-player figure requires parsing ESPN's full stats array, which
 *      isn't needed for anything else here. In practice this only affects
 *      the brief window before Thursday kickoff, when the page already
 *      shows the countdown card instead of real numbers anyway.
 */
import { fetchLeague, fetchRosters, fetchBoxScores, fetchNflScoreboard, findMatchupPeriod } from "./espn.js";
import { buildManagerNames } from "./managerNames.js";

const BENCH_SLOTS = new Set([20, 21]); // BE, IR — see espn_api football/constant.py POSITION_MAP

// Starter lineup slots, in the order the expanded matchup view displays
// them — see espn_api football/constant.py POSITION_MAP for the full slot
// id table. Slot 23 ("RB/WR/TE") is the FLEX spot.
const SLOT_LABELS = { 0: "QB", 2: "RB", 4: "WR", 6: "TE", 23: "FLEX", 16: "D/ST", 17: "K" };
const SLOT_ORDER = [0, 2, 4, 6, 23, 16, 17];

// A FLEX-slotted player's *real* position (needed to pick the right stat
// line) isn't in the lineup slot — it's ESPN's separate defaultPositionId,
// a different numbering than SLOT_LABELS above.
export const DEFAULT_POSITION_MAP = { 1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "D/ST" };

// Subset of espn_api football/constant.py PLAYER_STATS_MAP needed to build
// a readable per-position stat line from a player's raw `stats` object.
export function formatStatLine(position, stats) {
  const s = stats || {};
  const n = (id) => s[id] || 0;
  switch (position) {
    case "QB": {
      const parts = [`${n(1)}/${n(0)}, ${n(3)} YDS`];
      if (n(4)) parts.push(`${n(4)} TD`);
      if (n(20)) parts.push(`${n(20)} INT`);
      if (n(24)) parts.push(`${n(24)} RUSH YDS`);
      return parts.join(", ");
    }
    case "RB": {
      const rush = [`${n(23)} CAR, ${n(24)} YDS`];
      if (n(25)) rush.push(`${n(25)} TD`);
      const rec = n(41) || n(53);
      if (!rec) return rush.join(", ");
      const recParts = [`${rec} REC, ${n(42) || n(61)} YDS`];
      if (n(43)) recParts.push(`${n(43)} TD`);
      return `${rush.join(", ")} · ${recParts.join(", ")}`;
    }
    case "WR":
    case "TE": {
      const parts = [`${n(41) || n(53)} REC, ${n(42) || n(61)} YDS`];
      if (n(43)) parts.push(`${n(43)} TD`);
      return parts.join(", ");
    }
    case "K":
      return `${n(83)}/${n(84)} FG, ${n(86)}/${n(87)} XP`;
    case "D/ST": {
      const parts = [];
      if (n(99)) parts.push(`${n(99)} SACK`);
      if (n(95)) parts.push(`${n(95)} INT`);
      if (n(96)) parts.push(`${n(96)} FR`);
      const defTd = n(105) || n(94);
      if (defTd) parts.push(`${defTd} TD`);
      return parts.join(", ");
    }
    default:
      return "";
  }
}

/** proTeamId -> live NFL game state, from the public scoreboard feed. This
 * is the authoritative source for whether a player's game is upcoming, in
 * progress, or over — used both for the per-player detail panel and (via
 * countGameStatus below) the matchup-level in-play/remaining counts,
 * instead of guessing from a fixed post-kickoff time window. */
function buildGameStateMap(scoreboardData) {
  const map = new Map();
  for (const event of scoreboardData?.events || []) {
    const comp = event.competitions?.[0];
    if (!comp) continue;
    const status = comp.status || {};
    const possessionTeamId = comp.situation?.possession ? parseInt(comp.situation.possession, 10) : null;
    const competitors = comp.competitors || [];
    for (const c of competitors) {
      const teamId = parseInt(c.team?.id, 10);
      if (!teamId) continue;
      const opponent = competitors.find((o) => o !== c);
      map.set(teamId, {
        date: event.date,
        ownAbbrev: c.team?.abbreviation || "",
        teamScore: parseInt(c.score, 10) || 0,
        opponentScore: opponent ? parseInt(opponent.score, 10) || 0 : 0,
        opponentAbbrev: opponent?.team?.abbreviation || "",
        period: status.period || 0,
        displayClock: status.displayClock || "",
        state: status.type?.state || "pre", // "pre" | "in" | "post"
        hasPossession: possessionTeamId === teamId,
        home: c.homeAway === "home",
      });
    }
  }
  return map;
}

// Stat 210 in ESPN's raw stats is games played, on the season line and on
// each week's line alike.
const GAMES_PLAYED_STAT = "210";
const NOT_PLAYING = new Set(["OUT", "INJURY_RESERVE", "SUSPENSION"]);

/** playerId -> { avg, gp }: each rostered player's average over completed
 * weeks, for Median Watch's Average mode. The mRoster view carries the
 * season line, which already includes this week's points for
 * anyone whose game has started, so this week's line is taken back out --
 * otherwise a game in progress would drag the average around. */
function buildSeasonAverages(league, season, week) {
  const out = new Map();
  for (const team of league.teams || []) {
    for (const entry of team.roster?.entries || []) {
      const player = entry.playerPoolEntry?.player || {};
      const stats = player.stats || [];
      const seasonLine = stats.find((s) => s.seasonId === season && s.statSourceId === 0 && s.statSplitTypeId === 0 && s.scoringPeriodId === 0);
      // Listed even with no season line, so a player missing from the map
      // means he joined a roster after it was built (see seasonAverages()).
      if (!seasonLine) { out.set(player.id, { avg: null, gp: 0 }); continue; }
      const weekLine = stats.find((s) => s.statSourceId === 0 && s.statSplitTypeId === 1 && s.scoringPeriodId === week);
      const gp = (seasonLine.stats?.[GAMES_PLAYED_STAT] || 0) - (weekLine?.stats?.[GAMES_PLAYED_STAT] || 0);
      const total = (seasonLine.appliedTotal || 0) - (weekLine?.appliedTotal || 0);
      out.set(player.id, { avg: gp > 0 ? round2(total / gp) : null, gp });
    }
  }
  return out;
}

// The averages only move when a week is completed, so the rosters behind
// them are fetched once an hour rather than on every rebuild.
const AVERAGES_MAX_AGE_MS = 60 * 60 * 1000;

/** The season averages, reused from the previous build when they're for
 * the same week, under an hour old, and cover every player on this week's
 * box scores (a pickup since then forces a refetch). A failed roster fetch
 * keeps the old map rather than failing the dashboard. */
async function seasonAverages(env, previous, week, boxPlayerIds) {
  const cached = previous?.averages;
  const reusable = cached && cached.week === week;
  if (reusable && Date.now() - cached.at < AVERAGES_MAX_AGE_MS) {
    const map = new Map(cached.players);
    if (boxPlayerIds.every((id) => map.has(id))) return { map, cache: cached };
  }
  try {
    const map = buildSeasonAverages(await fetchRosters(env), Number(env.ESPN_YEAR), week);
    return { map, cache: { week, at: Date.now(), players: [...map] } };
  } catch (err) {
    if (reusable) return { map: new Map(cached.players), cache: cached };
    return { map: new Map(), cache: null };
  }
}

/** Share of an in-progress game still to play, off the game clock:
 * 0.5 at halftime, 0 in overtime. */
function shareLeft(game) {
  if (game.period > 4) return 0;
  if (game.period < 1) return 1;
  const [m, s] = String(game.clock || "0:00").split(":").map((x) => parseInt(x, 10) || 0);
  return Math.min(1, Math.max(0, ((4 - game.period) * 15 + m + s / 60) / 60));
}

/** What a starter counts for in Average mode, and where it came from:
 *   final -- his game is over: actual points.
 *   live  -- playing: points so far, plus his average (or ESPN's projection
 *            when he has under two games) for the share of the game left.
 *   avg   -- not kicked off: his average over completed weeks.
 *   proj  -- not kicked off, under two games played: ESPN's projection.
 *   out   -- ruled out, suspended or on IR before kickoff: 0.
 *   bye   -- his team has no game this week: 0. */
function averageValue(card, seasonAvg, gameKnown, injuryStatus) {
  const base = seasonAvg && seasonAvg.gp >= 2 ? seasonAvg.avg : card.projectedPoints;
  const state = card.game?.state;
  if (state === "post") return { value: card.livePoints || 0, src: "final" };
  if (state === "in") return { value: round2((card.livePoints || 0) + base * shareLeft(card.game)), src: "live" };
  if (!card.game && gameKnown) return { value: 0, src: "bye" };
  if (NOT_PLAYING.has(injuryStatus)) return { value: 0, src: "out" };
  return { value: base, src: seasonAvg && seasonAvg.gp >= 2 ? "avg" : "proj" };
}

function buildPlayerCard(entry, gameStateByProTeam, seasonAverages) {
  const player = entry.playerPoolEntry?.player || entry.player || {};
  const slot = SLOT_LABELS[entry.lineupSlotId] || "";
  const position = slot === "FLEX" ? DEFAULT_POSITION_MAP[player.defaultPositionId] || "RB" : slot;
  const stats = player.stats || [];
  const actualStat = stats.find((s) => s.statSourceId === 0);
  const projStat = stats.find((s) => s.statSourceId === 1);
  const game = gameStateByProTeam.get(player.proTeamId) || null;
  const injuryStatus = player.injuryStatus || entry.injuryStatus;
  const card = {
    // ESPN's player id, for the game log (playerLog.js).
    id: player.id || entry.playerId,
    name: player.fullName || "",
    slot,
    // ESPN's report (QUESTIONABLE, OUT, ...), only when there is one: the
    // Lineup Check box on your matchup card reads it (docs/index.html).
    ...(injuryStatus && injuryStatus !== "ACTIVE" ? { injury: injuryStatus } : {}),
    livePoints: actualStat ? round2(actualStat.appliedTotal) : null,
    projectedPoints: projStat ? round2(projStat.appliedTotal) : 0,
    statLine: actualStat ? formatStatLine(position, actualStat.stats) : "",
    game: game && {
      team: game.ownAbbrev,
      opponent: game.opponentAbbrev,
      date: game.date,
      teamScore: game.teamScore,
      opponentScore: game.opponentScore,
      period: game.period,
      clock: game.displayClock,
      state: game.state,
      hasPossession: game.hasPossession,
      home: !!game.home,
    },
  };
  const seasonAvg = seasonAverages.get(player.id || entry.playerId);
  const a = averageValue(card, seasonAvg, gameStateByProTeam.size > 0, injuryStatus);
  card.seasonAvg = seasonAvg ? seasonAvg.avg : null;
  card.gamesPlayed = seasonAvg ? seasonAvg.gp : 0;
  card.avgPoints = round2(a.value);
  card.avgSource = a.src;
  return card;
}

// The stats the Feed describes a change with (scoreFeed.js), by ESPN stat
// id: passing, rushing, receiving, fumbles, kicking and defense.
const FEED_STATS = [1, 3, 4, 19, 20, 23, 24, 25, 26, 41, 42, 43, 44, 53, 61, 63, 72,
  74, 77, 80, 83, 85, 86, 88, 95, 96, 97, 98, 99, 101, 102, 105, 120];

/** Each starter's points right now, for the Feed (scoreFeed.js): who has
 * him, his points and the stats behind them, and where his game is. Also what
 * ESPN projects him for (pj), his injury report (inj) and his game's state
 * (gs), which is how the Feed tells a lineup move or injury news from a play
 * when a team's projection moves. */
function starterLines(entries, manager, gameStateByProTeam) {
  return entries.filter((e) => SLOT_ORDER.includes(e.lineupSlotId)).map((e) => {
    const player = e.playerPoolEntry?.player || e.player || {};
    const actual = (player.stats || []).find((s) => s.statSourceId === 0);
    const projected = (player.stats || []).find((s) => s.statSourceId === 1);
    const injury = player.injuryStatus || e.injuryStatus;
    const s = {};
    for (const id of FEED_STATS) {
      const v = actual?.stats?.[id];
      if (v) s[id] = v;
    }
    const game = gameStateByProTeam.get(player.proTeamId);
    return {
      id: player.id || e.playerId,
      m: manager,
      n: player.fullName || "",
      pos: DEFAULT_POSITION_MAP[player.defaultPositionId] || "",
      pts: actual ? round2(actual.appliedTotal || 0) : 0,
      s,
      tm: game?.ownAbbrev || "",
      op: game?.opponentAbbrev || "",
      q: game?.period || 0,
      clk: game?.displayClock || "",
      pj: projected ? round2(projected.appliedTotal || 0) : 0,
      inj: injury && injury !== "ACTIVE" ? injury : "",
      gs: game?.state || "",
    };
  });
}

/** { firstKickoff, lastKickoff } (ISO) over the week's NFL games, or {} when
 * the scoreboard gave none. */
function weekKickoffs(gameStateByProTeam) {
  const times = [...gameStateByProTeam.values()].map((g) => Date.parse(g.date)).filter(Number.isFinite);
  if (!times.length) return {};
  return { firstKickoff: new Date(Math.min(...times)).toISOString(), lastKickoff: new Date(Math.max(...times)).toISOString() };
}

/** Starters only (bench/IR excluded), in standard lineup order. */
function buildStarters(entries, gameStateByProTeam, seasonAverages) {
  return entries
    .filter((e) => SLOT_ORDER.includes(e.lineupSlotId))
    .sort((a, b) => SLOT_ORDER.indexOf(a.lineupSlotId) - SLOT_ORDER.indexOf(b.lineupSlotId))
    .map((e) => buildPlayerCard(e, gameStateByProTeam, seasonAverages));
}

const BENCH_ORDER = ["QB", "RB", "WR", "TE", "K", "D/ST"];
/** The bench (not injured reserve), for the app's matchup page. Lean next to
 * a starter's card: nothing about season averages, which only Median Watch
 * reads, but his position, since "BE" doesn't say it. */
export function buildBench(entries, gameStateByProTeam) {
  return entries
    .filter((e) => e.lineupSlotId === 20)
    .map((e) => {
      const player = e.playerPoolEntry?.player || e.player || {};
      const pos = DEFAULT_POSITION_MAP[player.defaultPositionId] || "";
      const { seasonAvg, gamesPlayed, avgPoints, avgSource, ...card } = buildPlayerCard(e, gameStateByProTeam, new Map());
      const actual = (player.stats || []).find((s) => s.statSourceId === 0);
      return { ...card, slot: "BE", pos, statLine: actual ? formatStatLine(pos, actual.stats) : "" };
    })
    .sort((a, b) => BENCH_ORDER.indexOf(a.pos) - BENCH_ORDER.indexOf(b.pos));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function formatRecord(wins, losses, ties) {
  return ties ? `${wins}-${losses}-${ties}` : `${wins}-${losses}`;
}

function formatStreak(streakType, streakLength) {
  if (!streakLength) return null;
  if (streakType === "WIN") return `W${streakLength}`;
  if (streakType === "LOSS") return `L${streakLength}`;
  return null; // TIE / NONE — nothing worth showing
}

function parseTeam(data) {
  const overall = data.record?.overall || {};
  const wins = overall.wins || 0;
  const losses = overall.losses || 0;
  const ties = overall.ties || 0;
  let name = data.name || "Unknown";
  if (name === "Unknown") name = `${data.location || "Unknown"} ${data.nickname || "Unknown"}`;
  return {
    teamId: data.id,
    name,
    wins,
    losses,
    ties,
    record: formatRecord(wins, losses, ties),
    streak: formatStreak(overall.streakType, overall.streakLength),
    pointsFor: overall.pointsFor || 0,
    pointsAgainst: round2(overall.pointsAgainst || 0),
    playoffPct: (data.currentSimulationResults?.playoffPct || 0) * 100,
    standing: data.playoffSeed || data.rankFinal || data.rankCalculatedFinal || 999,
    ownerIds: data.owners || [],
  };
}

/** teamId -> that team's actual score per week, in week order, straight from
 * the league-wide schedule array (mMatchup view) — same source
 * Team._fetch_schedule reads in the vendored Python library.
 *
 * Built once for every team rather than scanned per team on demand: the
 * weekly high, the prior-week high and each team's prior points all want the
 * same lists, which was three dozen full passes over the schedule for the
 * same answer. */
function scoresByTeam(schedule) {
  const byTeam = new Map();
  const push = (teamId, score) => {
    if (teamId === undefined) return;
    if (!byTeam.has(teamId)) byTeam.set(teamId, []);
    byTeam.get(teamId).push(typeof score === "number" ? score : null);
  };
  for (const matchup of schedule) {
    const home = matchup.home || {};
    const away = matchup.away || {};
    push(home.teamId, home.totalPoints);
    push(away.teamId, away.totalPoints);
  }
  return byTeam;
}

/** Each team's record and points through weeks before `currentWeek`, rebuilt
 * from the schedule: one head-to-head result per week plus one result against
 * the weekly median (top half of that week's scores wins). Used so the
 * dashboard can add the current week on top without double counting once ESPN
 * folds a finished week into its own totals. Playoff weeks (after
 * `regularWeeks`) never count: no median game, and not regular-season games. */
function priorStandings(schedule, currentWeek, regularWeeks) {
  const byWeek = new Map();
  for (const m of schedule) {
    const week = m.matchupPeriodId;
    if (!week || week >= currentWeek || (regularWeeks && week > regularWeeks)) continue;
    const home = m.home || {};
    const away = m.away || {};
    if (typeof home.totalPoints !== "number") continue;
    const list = byWeek.get(week) || [];
    if (away.teamId !== undefined && typeof away.totalPoints === "number") {
      list.push({ teamId: home.teamId, own: home.totalPoints, opp: away.totalPoints });
      list.push({ teamId: away.teamId, own: away.totalPoints, opp: home.totalPoints });
    } else {
      list.push({ teamId: home.teamId, own: home.totalPoints, opp: null });
    }
    byWeek.set(week, list);
  }
  const out = new Map();
  const get = (id) => {
    if (!out.has(id)) out.set(id, { w: 0, l: 0, t: 0, pf: 0, pa: 0 });
    return out.get(id);
  };
  for (const sides of byWeek.values()) {
    for (const s of sides) {
      const r = get(s.teamId);
      r.pf += s.own;
      if (s.opp !== null) {
        r.pa += s.opp;
        if (s.own > s.opp) r.w++;
        else if (s.own < s.opp) r.l++;
        else r.t++;
      }
    }
    const half = Math.floor(sides.length / 2);
    [...sides].sort((a, b) => b.own - a.own).forEach((s, i) => {
      if (i < half) get(s.teamId).w++;
      else get(s.teamId).l++;
    });
  }
  return out;
}

/** teamId -> the teamIds it still plays in the regular season, in order,
 * starting with the current matchup period's opponent (site audit II #31,
 * strength of the schedule left). */
function opponentsAhead(schedule, fromPeriod, lastPeriod) {
  const out = new Map();
  const add = (id, opp) => {
    if (id === undefined || opp === undefined) return;
    if (!out.has(id)) out.set(id, []);
    out.get(id).push(opp);
  };
  [...schedule]
    .filter((m) => m.matchupPeriodId >= fromPeriod && m.matchupPeriodId <= lastPeriod)
    .sort((a, b) => a.matchupPeriodId - b.matchupPeriodId)
    .forEach((m) => {
      add(m.home?.teamId, m.away?.teamId);
      add(m.away?.teamId, m.home?.teamId);
    });
  return out;
}

/** The league's own name for a playoff game, as league.json's game types
 * have it: 'Play', 'Champ', '5th', '3rd', 'Sacko', or 'Cons' for a
 * consolation game nothing rides on (consolation games count for highs,
 * never for lows). ESPN only says which ladder a game is in
 * (playoffTierType); the rest comes from the bracket's shape. Checked
 * against every playoff game of 2023-2025 (six-team bracket, three weeks):
 *   WINNERS_BRACKET            'Champ' in the last week, 'Play' before it
 *   WINNERS_CONSOLATION_LADDER '5th' before the last week; in the last week
 *                              the 5th-place game's rematch is 'Cons' and
 *                              the other game is '3rd'
 *   LOSERS_CONSOLATION_LADDER  'Cons', except the last week's game between
 *                              the two lowest seeds: the Sacko game
 * Null in the regular season. `previousPairs` are the teamId pairs of the
 * week before; `lowestSeeds` the two lowest-seeded teamIds. */
export function bracketLabel(tier, period, lastPeriod, ids, previousPairs, lowestSeeds) {
  if (!tier || tier === "NONE") return null;
  const last = period === lastPeriod;
  const [a, b] = ids;
  if (tier === "WINNERS_BRACKET") return last ? "Champ" : "Play";
  if (tier === "WINNERS_CONSOLATION_LADDER") {
    if (!last) return "5th";
    const rematch = previousPairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
    return rematch ? "Cons" : "3rd";
  }
  if (tier === "LOSERS_CONSOLATION_LADDER") return last && lowestSeeds.includes(a) && lowestSeeds.includes(b) ? "Sacko" : "Cons";
  return null;
}

/** Highest single-week score anywhere in the league, through `upToWeek`. */
function findWeeklyHigh(weekScores, upToWeek) {
  let best = { teamId: null, week: null, score: -1 };
  for (const [teamId, scores] of weekScores) {
    scores.slice(0, upToWeek).forEach((score, idx) => {
      if (score !== null && score > best.score) {
        best = { teamId, week: idx + 1, score };
      }
    });
  }
  return best;
}

function parseBoxSide(sideData) {
  if (!sideData || !sideData.teamId) return null;
  let score, projected;
  if ("totalPointsLive" in sideData) {
    score = round2(sideData.totalPointsLive);
    projected = typeof sideData.totalProjectedPointsLive === "number" ? round2(sideData.totalProjectedPointsLive) : 0;
  } else {
    score = round2(sideData.totalPoints);
    projected = 0; // see file header — pre-live-scoring fallback simplification
  }
  const winProbability =
    typeof sideData.winProbability === "number" ? round2(sideData.winProbability * 100) : null;
  const entries = sideData.rosterForCurrentScoringPeriod?.entries || [];
  return { teamId: sideData.teamId, score, projected, winProbability, entries };
}

/** A roster slot's real-world game is either not started yet ("remaining"),
 * in progress right now ("inPlay"), or over — read directly from the NFL
 * scoreboard's own game state rather than guessing from a fixed time
 * window after kickoff, so an overtime or otherwise-long game doesn't get
 * marked "done" just because a few hours have passed. A bye week (no
 * entry in gameStateByProTeam) counts as neither. */
function countGameStatus(entries, gameStateByProTeam) {
  let remaining = 0;
  let inPlay = 0;
  for (const entry of entries) {
    if (BENCH_SLOTS.has(entry.lineupSlotId)) continue;
    const player = entry.playerPoolEntry?.player || entry.player || {};
    const game = gameStateByProTeam.get(player.proTeamId);
    if (!game) continue; // bye week, or NFL scoreboard unavailable
    if (game.state === "pre") remaining++;
    else if (game.state === "in") inPlay++;
  }
  return { remaining, inPlay };
}

// ESPN slot id per position, for the best-lineup math below; 23 is FLEX.
const POSITION_SLOT = { QB: 0, RB: 2, WR: 4, TE: 6, "D/ST": 16, K: 17 };
const FLEX_POSITIONS = new Set(["RB", "WR", "TE"]);

/** The most a legal lineup could have scored from this side's whole roster
 * (bench and IR included), the Week in Review's "left the win on the bench"
 * figure. Same greedy fill as generate_franchise_data_d1.py's
 * optimal_lineup_points: each strict slot takes its best players, then
 * FLEX the best RB/WR/TE left over. */
function bestLineupPoints(entries, slotCounts) {
  const players = entries.map((entry) => {
    const player = entry.playerPoolEntry?.player || entry.player || {};
    const actual = (player.stats || []).find((s) => s.statSourceId === 0);
    return { position: DEFAULT_POSITION_MAP[player.defaultPositionId] || "", points: actual ? actual.appliedTotal || 0 : 0 };
  }).sort((a, b) => b.points - a.points);
  const used = new Set();
  let total = 0;
  for (const [position, slotId] of Object.entries(POSITION_SLOT)) {
    let need = slotCounts[slotId] || 0;
    for (const p of players) {
      if (!need) break;
      if (p.position !== position) continue;
      used.add(p);
      total += p.points;
      need--;
    }
  }
  let flex = slotCounts[23] || 0;
  for (const p of players) {
    if (!flex) break;
    if (used.has(p) || !FLEX_POSITIONS.has(p.position)) continue;
    total += p.points;
    flex--;
  }
  return round2(total);
}

/** `previous` is the last cached dashboard, if any. Its NFL game states
 * stand in for this build's when the public scoreboard comes back failed
 * or empty -- otherwise one blip blanks every player's team/opponent/
 * kickoff line and zeroes the to-play counts for a whole cache window.
 * Its season averages are reused for up to an hour (seasonAverages()).
 *
 * `opts.week`, when it's a week before the live one, builds that finished
 * week instead -- the dashboard's week stepper. Records are rebuilt as they
 * stood after that week, and the live-only pieces (playoff odds, streaks,
 * season averages) are left out. */
export async function buildDashboard(env, previous = null, opts = {}) {
  const league = await fetchLeague(env);

  const liveWeek = Math.min(league.scoringPeriodId, league.status.finalScoringPeriod);
  const archived = opts.week >= 1 && opts.week < liveWeek;
  const currentWeek = archived ? opts.week : liveWeek;
  const matchupPeriodsObj = league.settings?.scheduleSettings?.matchupPeriods || {};
  const matchupPeriod = findMatchupPeriod(matchupPeriodsObj, currentWeek) ?? league.status.currentMatchupPeriod;

  const membersById = new Map((league.members || []).map((m) => [m.id, m]));
  const teamsRaw = (league.teams || []).map((t) => {
    const parsed = parseTeam(t);
    parsed.owners = parsed.ownerIds.map((id) => membersById.get(id)).filter(Boolean);
    return parsed;
  });
  const teamsById = new Map(teamsRaw.map((t) => [t.teamId, t]));
  const schedule = league.schedule || [];
  const regularPeriods = league.settings?.scheduleSettings?.matchupPeriodCount || 0;
  const priorByTeam = priorStandings(schedule, currentWeek, regularPeriods);
  if (archived) {
    // ESPN's records, streaks and odds are today's; a past week shows the
    // record it ended with, and is ordered by the one it started with (what
    // the standings' Through mode lists).
    const after = priorStandings(schedule, currentWeek + 1, regularPeriods);
    const before = (id) => priorByTeam.get(id) || { w: 0, pf: 0 };
    const end = (id) => after.get(id) || { w: 0, l: 0, t: 0, pf: 0 };
    for (const t of teamsRaw) {
      const r = end(t.teamId);
      Object.assign(t, { wins: r.w, losses: r.l, ties: r.t, record: formatRecord(r.w, r.l, r.t), streak: null, playoffPct: 0 });
    }
    [...teamsRaw]
      .sort((a, b) => before(b.teamId).w - before(a.teamId).w || before(b.teamId).pf - before(a.teamId).pf
        || end(b.teamId).w - end(a.teamId).w || end(b.teamId).pf - end(a.teamId).pf)
      .forEach((t, i) => { t.standing = i + 1; });
  }
  const weekScores = scoresByTeam(schedule);
  const managerNames = buildManagerNames(teamsRaw);
  const aheadByTeam = opponentsAhead(schedule, matchupPeriod, regularPeriods);
  const slotCounts = league.settings?.rosterSettings?.lineupSlotCounts || {};
  // For each playoff game's own name (bracketLabel): the season's last
  // matchup period, last week's pairings, and the two lowest seeds (ESPN's
  // playoffSeed, read before an archived build re-ranks the teams).
  const lastPeriod = Math.max(0, ...Object.keys(matchupPeriodsObj).map(Number).filter(Number.isFinite));
  const previousPairs = schedule
    .filter((m) => m.matchupPeriodId === matchupPeriod - 1 && m.home && m.away)
    .map((m) => [m.home.teamId, m.away.teamId]);
  const lowestSeeds = (league.teams || [])
    .filter((t) => typeof t.playoffSeed === "number")
    .sort((x, y) => y.playoffSeed - x.playoffSeed)
    .slice(0, 2)
    .map((t) => t.id);

  let nflScoreboardError = null;
  const [boxData, nflScoreboard] = await Promise.all([
    fetchBoxScores(env, currentWeek, matchupPeriod),
    // Public API, separate from ESPN's private fantasy endpoints — degrade
    // to "no live NFL game info" rather than failing the whole dashboard
    // if it's ever unreachable. The message is surfaced in the response
    // below (only when present) so a failure is visible without needing
    // to tail the Worker's logs.
    fetchNflScoreboard(env, currentWeek).catch((err) => {
      nflScoreboardError = err.message;
      return null;
    }),
  ]);
  const boxPlayerIds = (boxData.schedule || []).flatMap((m) => [m.home, m.away])
    .flatMap((side) => side?.rosterForCurrentScoringPeriod?.entries || [])
    .map((e) => e.playerPoolEntry?.player?.id || e.playerId);
  // A finished week counts every starter's final points, no averages needed.
  const averages = archived ? { map: new Map(), cache: previous?.averages || null } : await seasonAverages(env, previous, currentWeek, boxPlayerIds);
  let gameStateByProTeam = buildGameStateMap(nflScoreboard);
  // A game's state only ever moves pre -> in -> post, so a few-minutes-old
  // copy can under-report progress but never claim a game is over early.
  let nflScoreboardStale = false;
  if (gameStateByProTeam.size === 0 && previous?.week === currentWeek && previous.gameStates?.length) {
    gameStateByProTeam = new Map(previous.gameStates);
    nflScoreboardStale = true;
  }

  const currentScores = [];
  const projectedScores = [];
  const averageScores = [];
  const teamCurrentById = new Map(); // teamId -> { current, projected, average }
  const teamStatusById = new Map(); // teamId -> { remaining, inPlay } starters left to play / in play
  const matchups = [];
  const scoreLines = [];

  for (const boxMatchup of boxData.schedule || []) {
    const home = parseBoxSide(boxMatchup.home);
    const away = parseBoxSide(boxMatchup.away);
    if (!home && !away) continue;

    for (const side of [home, away]) {
      if (!side) continue;
      if (archived) side.projected = side.score; // a finished week's projection is its final
      teamStatusById.set(side.teamId, countGameStatus(side.entries, gameStateByProTeam));
      side.starters = buildStarters(side.entries, gameStateByProTeam, averages.map);
      side.best = bestLineupPoints(side.entries, slotCounts);
      if (!archived) scoreLines.push(...starterLines(side.entries, managerNames.get(side.teamId) || "", gameStateByProTeam));
      const average = round2(side.starters.reduce((sum, p) => sum + p.avgPoints, 0));
      currentScores.push(side.score);
      projectedScores.push(side.projected);
      averageScores.push(average);
      teamCurrentById.set(side.teamId, { current: side.score, projected: side.projected, average });
    }
    if (!home || !away) continue; // bye week — no matchup card to show

    const homeTeam = teamsById.get(home.teamId);
    const awayTeam = teamsById.get(away.teamId);
    // Already counted into teamStatusById just above — no need to walk both
    // rosters a second time for the same numbers.
    const awayStatus = teamStatusById.get(away.teamId);
    const homeStatus = teamStatusById.get(home.teamId);
    const bracket = bracketLabel(boxMatchup.playoffTierType, matchupPeriod, lastPeriod, [home.teamId, away.teamId], previousPairs, lowestSeeds);
    matchups.push({
      // Playoff weeks only: 'Play', 'Champ', '5th', '3rd', 'Sacko' or 'Cons'.
      ...(bracket ? { bracket } : {}),
      // ESPN's team ids: the site's "Open in ESPN" links (audit V #15).
      awayId: away.teamId,
      homeId: home.teamId,
      awayName: awayTeam?.name || "",
      awayManager: managerNames.get(away.teamId) || "",
      awayRecord: awayTeam?.record || "",
      awayStreak: awayTeam?.streak || null,
      awayScore: away.score,
      awayProjected: away.projected,
      awayWinProbability: away.winProbability,
      awayRemaining: awayStatus.remaining,
      awayInPlay: awayStatus.inPlay,
      homeName: homeTeam?.name || "",
      homeManager: managerNames.get(home.teamId) || "",
      homeRecord: homeTeam?.record || "",
      homeStreak: homeTeam?.streak || null,
      homeScore: home.score,
      homeProjected: home.projected,
      homeWinProbability: home.winProbability,
      homeRemaining: homeStatus.remaining,
      homeInPlay: homeStatus.inPlay,
      awayBest: away.best,
      homeBest: home.best,
      awayPlayers: away.starters,
      homePlayers: home.starters,
      awayBench: buildBench(away.entries, gameStateByProTeam),
      homeBench: buildBench(home.entries, gameStateByProTeam),
    });
  }

  const teams = teamsRaw
    .map((t) => {
      const live = teamCurrentById.get(t.teamId) || { current: 0, projected: 0, average: 0 };
      const status = teamStatusById.get(t.teamId) || { remaining: 0, inPlay: 0 };
      // Points from weeks before the current one, straight from the schedule, so
      // the dashboard can add this week on top without double counting once ESPN
      // rolls a finished week into pointsFor.
      const priorPoints = round2(
        (weekScores.get(t.teamId) || [])
          .slice(0, Math.max(currentWeek - 1, 0))
          .reduce((sum, v) => sum + (v || 0), 0)
      );
      return {
        name: t.name,
        manager: managerNames.get(t.teamId) || "",
        teamId: t.teamId,
        record: t.record,
        current: live.current,
        projected: live.projected,
        // Median Watch's Average mode: see averageValue() above.
        average: live.average,
        remaining: status.remaining,
        inPlay: status.inPlay,
        priorPoints,
        prior: (() => {
          const p = priorByTeam.get(t.teamId) || { w: 0, l: 0, t: 0, pf: 0, pa: 0 };
          return { w: p.w, l: p.l, t: p.t, pf: round2(p.pf), pa: round2(p.pa) };
        })(),
        // Managers still to play this regular season, this week's first.
        ahead: (aheadByTeam.get(t.teamId) || []).map((id) => managerNames.get(id) || ""),
        standing: t.standing,
        pointsFor: round2(t.pointsFor),
        pointsAgainst: t.pointsAgainst,
        playoffPct: t.playoffPct,
      };
    })
    .sort((a, b) => a.standing - b.standing);

  const currentMedian = currentScores.length ? round2(median(currentScores)) : 0;
  const projectedMedian = projectedScores.length ? round2(median(projectedScores)) : 0;
  const averageMedian = averageScores.length ? round2(median(averageScores)) : 0;

  const priorHigh = findWeeklyHigh(weekScores, Math.max(currentWeek - 1, 0));
  const anyPlayoffData = teamsRaw.some((t) => t.playoffPct);

  return {
    updatedAt: new Date().toISOString(),
    week: currentWeek,
    // The week being played now, and the fantasy season's last one: the
    // week stepper's bounds and the game log's past/future split.
    liveWeek,
    finalWeek: league.status.finalScoringPeriod,
    ...(archived ? { archived: true } : {}),
    currentMedian,
    projectedMedian,
    averageMedian,
    playoffTeamCount: league.settings?.scheduleSettings?.playoffTeamCount || 0,
    // Regular-season weeks, for the standings' Clinched/Eliminated math.
    regularSeasonWeeks: league.settings?.scheduleSettings?.matchupPeriodCount || 0,
    // False when the NFL scoreboard couldn't be read, in which case every team
    // looks like it has nobody left to play and the dashboard must not claim
    // teams are finished or locked.
    medianStatusKnown: gameStateByProTeam.size > 0,
    // The week's first and last NFL kickoffs, which bound the Lineup Check
    // box on your matchup card; absent when no game time is known.
    ...(archived ? {} : weekKickoffs(gameStateByProTeam)),
    teams: teams.map((t) => ({ ...t, playoffPct: anyPlayoffData ? round2(t.playoffPct) : null })),
    matchups,
    priorSeasonHigh: priorHigh.score > 0
      ? {
          team: teamsById.get(priorHigh.teamId)?.name || "",
          manager: managerNames.get(priorHigh.teamId) || "",
          week: priorHigh.week,
          score: round2(priorHigh.score),
        }
      : null,
    ...(nflScoreboardError ? { nflScoreboardError } : {}),
    ...(nflScoreboardStale ? { nflScoreboardStale } : {}),
    // Carried in the cache for the next build (fallback game states, reused
    // averages, the Feed's last look at every starter); index.js strips
    // them from the response.
    gameStates: [...gameStateByProTeam],
    averages: averages.cache,
    ...(archived ? {} : { scoreLines }),
  };
}
