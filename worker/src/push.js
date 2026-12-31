/**
 * Notifications for the Home Screen app (site audit II #37).
 *
 * The site's You sheet (nav.js) subscribes through the service worker and
 * posts the subscription here along with who the visitor is ("This is me",
 * #36) and which notifications they want. Rows live in the analytics D1
 * database (see schema.sql: push_subs, push_sent).
 *
 * POST /push/subscribe   { sub, me, prefs }  -> stores or updates the row
 * POST /push/unsubscribe { endpoint }        -> drops it
 *
 * checkPushEvents() runs from the cron (index.js scheduled()) on the same
 * dashboard build as the median snapshot, and sends:
 *   final   your matchup is over (every starter on both sides has played)
 *   median  you're locked above the median (Median Watch's own rule; never
 *          in the playoffs, which have no median game)
 *   lineup  a starter of yours is on bye, ruled out, or questionable with a
 *          0 projection, Thursday morning until the last kickoff (site audit
 *          III #6, the Lineup Check box on the dashboard); one message per
 *          run however many starters, each starter once per week
 *   recap   every game this week is over, so Week in Review is up (everyone)
 *   record  a Game Records record was set, broken or tied, good or bad, or
 *          something landed in its top five -- a team score, margin,
 *          combined points, a starter's game (everyone; site audit III #14,
 *          the Record Watch box on the dashboard)
 *   parlay  your parlay leg hit, died or was voided
 *   rival   your Daddy / your Bitch (docs/rivals.js: who beats you most, who
 *          you beat most): the morning of the week's first kickoff when you
 *          play one, once when they pull 10 points ahead of you, and the
 *          final (which stands in for the plain "matchup is final")
 *   parlayAll  every leg that hits while the parlay is alive, then one
 *          "killed" when it dies (killed_by in the parlay data); legs
 *          whose games start after the kill send nothing
 *   monday it comes down to Monday night (audit XI #18): Monday from 6 PM ET,
 *          a matchup whose only players left play Monday night and whose
 *          trailing side has the points left to make it a game; both sides
 *   legIn  your parlay leg isn't in yet (site audit IV #10): Wednesday from
 *          7 PM ET and Thursday from 3 PM ET while Parlay Legs is open,
 *          only to a manager with no leg, saying how many are in
 *          (checkLegReminders, from the same cron run)
 *   recap also carries "Your Wrapped is ready", once a season, when the title
 *          game is in the site's own files (checkWrapped)
 * Big plays go only to the iPhone app, which has a switch for them
 *          (checkBigPlays): touchdowns and plays worth 5 or more, to both
 *          sides of the matchup, as the Feed records them.
 * Each event is sent once: its key goes in push_sent the first time it is
 * seen, whether or not anyone was subscribed, so a new subscriber never
 * gets a backlog of things that already happened.
 *
 * What each event said is kept in push_log too (audit IV #11), so You >
 * Notifications can list the last seven days: GET /push/recent (recent).
 */
import { sendPush } from "./webpush.js";
// The records rules, shared with the dashboard (docs/record-watch.js).
import RecordWatch from "../../docs/record-watch.js";
// The lineup rules and their Thursday-to-Monday window (docs/lineup-check.js).
import LineupCheck from "../../docs/lineup-check.js";
// Who beats you most / who you beat most, shared with the standings tags and the tap-a-name sheet.
import Rivals from "../../docs/rivals.js";
import { commissioners } from "./roles.js";
import { legsSummary } from "./legs.js";
import { sessionManager } from "./auth.js";

const PREF_KEYS = ["final", "median", "lineup", "rival", "recap", "record", "parlay", "parlayAll", "legIn", "monday", "health"];
// Off unless asked for: everyone else's legs is a lot of buzzing, and it
// came after people had already subscribed with the four above on. "health"
// is the commissioner's daily site check (healthCheck.js). "rival" is new
// and stands in for the plain final alert on a rival game, so it waits to be asked.
const PREF_OFF_BY_DEFAULT = new Set(["parlayAll", "health", "rival"]);
const SITE = "https://bradbutcher321.github.io/RetirementLeague/";
const f2 = (n) => (Number(n) || 0).toFixed(2);

function cleanPrefs(p) {
  const out = {};
  for (const k of PREF_KEYS) out[k] = PREF_OFF_BY_DEFAULT.has(k) ? !!(p && p[k] === true) : !p || p[k] !== false;
  return out;
}

export async function subscribe(request, env) {
  const body = await request.json().catch(() => null);
  const sub = body && body.sub;
  const endpoint = sub && sub.endpoint;
  const keys = sub && sub.keys;
  if (!endpoint || !/^https:\/\//.test(endpoint) || !keys || !keys.p256dh || !keys.auth) {
    return { status: 400, body: { error: "bad subscription" } };
  }
  const me = typeof body.me === "string" ? body.me.slice(0, 40) : "";
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO push_subs (endpoint, p256dh, auth, me, prefs, created, updated) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = ?2, auth = ?3, me = ?4, prefs = ?5, updated = ?6`
  ).bind(endpoint, keys.p256dh, keys.auth, me, JSON.stringify(cleanPrefs(body.prefs)), now).run();
  return { status: 200, body: { ok: true } };
}

export async function unsubscribe(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !body.endpoint) return { status: 400, body: { error: "no endpoint" } };
  await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?1").bind(body.endpoint).run();
  return { status: 200, body: { ok: true } };
}

const LOG_KEEP_MS = 14 * 24 * 3600 * 1000;
const logStmt = (env, e, ts) => env.DB.prepare(
  "INSERT OR IGNORE INTO push_log (k, ts, to_mgr, pref, title, body, url, repl, about) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
).bind(e.key, ts, e.to || null, e.pref, e.message.title, e.message.body, e.message.url || "", e.replaces || null, e.about || null);
const inChunks = async (env, stmts) => { for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50)); };

/** Marks events as sent, and keeps what they said. `merged` is `events` after
 * mergeEvents (one message per group); the log gets those, push_sent every key.
 * The sent keys go in first so an overlapping cron run sees them as sent. */
async function recordSent(env, events, merged, ts) {
  await inChunks(env, events.map((e) => env.DB.prepare("INSERT OR IGNORE INTO push_sent (k, ts) VALUES (?1, ?2)").bind(e.key, ts)));
  await inChunks(env, merged.map((e) => logStmt(env, e, ts)));
  await env.DB.prepare("DELETE FROM push_log WHERE ts < ?1").bind(ts - LOG_KEEP_MS).run().catch(() => {});
}

/** Once, the first time the log exists: logs the events push_sent already had
 * (this week's), at the time each was first seen, so the list isn't empty
 * until the next event. */
async function backfillLog(env, events, seen) {
  const done = await env.DB.prepare("SELECT v FROM site_settings WHERE k = 'push_log_backfill'").first().catch(() => ({}));
  if (done) return;
  const old = events.filter((e) => seen.has(e.key));
  const merged = mergeEvents(old);
  await inChunks(env, merged.map((e) => logStmt(env, e, seen.get(e.key))));
  await env.DB.prepare("INSERT OR REPLACE INTO site_settings (k, v, updated) VALUES ('push_log_backfill', '1', ?1)").bind(Date.now()).run();
}

/** GET /push/recent -> the last seven days of alerts that went to everyone
 * or, with a signed-in key (Authorization: Bearer), to that manager, newest
 * first. The name comes from the key, never the address (audit X #3): before
 * that, ?me=Name read any manager's alerts. Without a key, only the
 * league-wide ones. */
export async function recent(request, env) {
  const who = await sessionManager(request, env).catch(() => null);
  const me = who ? who.manager : "";
  const { results } = await env.DB.prepare(
    `SELECT k, ts, pref, title, body, url, repl, about FROM push_log
     WHERE ts > ?1 AND (to_mgr IS NULL OR LOWER(to_mgr) = LOWER(?2)) ORDER BY ts DESC LIMIT 80`
  ).bind(Date.now() - 7 * 24 * 3600 * 1000, me).all();
  return { status: 200, body: { alerts: results.map((r) => ({ k: r.k, ts: r.ts, pref: r.pref, title: r.title, body: r.body, url: r.url, replaces: r.repl, about: r.about })) } };
}

/** The same alert for phones with the iPhone app, through the app's own server
 * (its src/push.js, which knows those phones and what each one wants). The
 * website's alerts go out whether or not it answers. */
const tellApp = async (env, call, ...args) => {
  if (!env.APP) return null;
  try { return await env.APP[call](...args); } catch (err) { console.error("App notifications failed:", err && err.stack || err); return null; }
};

/** Sends, and forgets a subscription the push service says is gone. */
async function deliver(env, sub, message) {
  const status = await sendPush(env, sub, { ...message, url: SITE + (message.url || "") }).catch((err) => { console.error("Push send failed:", err && err.stack || err); return 0; });
  if (status === 404 || status === 410) {
    await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?1").bind(sub.endpoint).run();
  }
  return status;
}

// The history Record Watch ranks live games against, from the site's own
// data files (league.json rows are [year, week, type, p1, p2, s1, s2, winner,
// ...]; data/lineups/records.json for the player records). Kept for ten
// minutes, the cron's pace; null when league.json can't be read, which just
// skips the alerts.
let recordCache = { at: 0, value: null };
// league.json as rows, shared by the records and the rivals; kept ten minutes.
let leagueCache = { at: 0, rows: null };
async function leagueRows() {
  if (leagueCache.rows && Date.now() - leagueCache.at < 10 * 60 * 1000) return leagueCache.rows;
  const res = await fetch(SITE + "data/league.json");
  if (!res.ok) throw new Error("HTTP " + res.status);
  const { games } = await res.json();
  leagueCache = { at: Date.now(), rows: games.map((g) => ({ year: g[0], week: g[1], type: g[2], p1: g[3], p2: g[4], s1: g[5], s2: g[6], winner: g[7] })) };
  return leagueCache.rows;
}
// The head-to-head book for the Rival alerts: this season's managers are the
// ones on the live dashboard. null when league.json can't be read.
let rivalCache = { at: 0, book: null };
async function rivalBook(dashboard) {
  try {
    const rows = await leagueRows();
    if (!rivalCache.book || rivalCache.at !== leagueCache.at) {
      rivalCache = { at: leagueCache.at, book: Rivals.build(rows, (dashboard.teams || []).map((t) => t.manager).filter(Boolean)) };
    }
    return rivalCache.book;
  } catch (err) {
    console.error("Rival check couldn't read league.json:", err && err.stack || err);
    return null;
  }
}
async function recordBook() {
  if (Date.now() - recordCache.at < 10 * 60 * 1000) return recordCache.value;
  try {
    const rows = await leagueRows();
    const players = await fetch(SITE + "data/lineups/records.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
    recordCache = { at: Date.now(), value: RecordWatch.build(rows, players) };
  } catch (err) {
    console.error("Record check couldn't read league.json:", err && err.stack || err);
    recordCache = { at: Date.now() - 9 * 60 * 1000, value: null }; // try again in a minute
  }
  return recordCache.value;
}

/** Every event the current dashboard and parlay data say has happened:
 * [{ key, to: manager name or null for everyone, pref, message }]. */
export function currentEvents(year, dashboard, parlay, book, rivals, now = new Date()) {
  const out = [];
  const week = dashboard.week;
  const teams = dashboard.teams || [];
  const known = Boolean(dashboard.medianStatusKnown);
  const done = (t) => !(t.remaining || 0) && !(t.inPlay || 0);
  const scored = teams.some((t) => (t.current || 0) > 0);
  const weekOver = known && scored && teams.every(done);
  const playoffs = Boolean(dashboard.regularSeasonWeeks) && week > dashboard.regularSeasonWeeks;

  if (known && scored) {
    for (const m of dashboard.matchups || []) {
      if (m.awayRemaining || m.awayInPlay || m.homeRemaining || m.homeInPlay) continue;
      const sides = [
        [m.awayManager, m.awayScore, m.homeManager, m.homeScore],
        [m.homeManager, m.homeScore, m.awayManager, m.awayScore],
      ];
      for (const [me, mine, opp, theirs] of sides) {
        if (!me) continue;
        const verb = mine > theirs ? "beat" : mine < theirs ? "lost to" : "tied";
        const head = mine > theirs ? "W" : mine < theirs ? "L" : "T";
        out.push({
          key: `final:${year}:${week}:${me}`,
          to: me,
          pref: "final",
          message: {
            title: `Week ${week} final: ${head} ${f2(mine)}–${f2(theirs)}`,
            body: `You ${verb} ${opp}${mine !== theirs ? ` by ${f2(Math.abs(mine - theirs))}` : ""}.`,
            url: "index.html",
            tag: `final-${week}`,
          },
        });
      }
    }
  }

  // It comes down to Monday night (audit XI #18). From 6 PM Eastern on
  // Monday, a matchup whose players left all play Monday night and haven't
  // started, where the side behind has at least half the gap still
  // projected. Both managers get it once: the margin and who's left.
  if (known && mondayEvening(now)) {
    const last = (p) => { const w = String(p.name || "").split(" "); return w.length > 1 ? w.slice(1).join(" ") : w[0]; };
    const list = (ps) => { const n = ps.map(last); return n.length < 3 ? n.join(" and ") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`; };
    const projOf = (ps) => ps.reduce((t, p) => t + (Number(p.projectedPoints) || 0), 0);
    for (const m of dashboard.matchups || []) {
      const left = { away: (m.awayPlayers || []).filter((p) => p.game && p.game.state !== "post"), home: (m.homePlayers || []).filter((p) => p.game && p.game.state !== "post") };
      const all = [...left.away, ...left.home];
      if (!all.length || !all.every((p) => p.game.state === "pre" && etWeekday(p.game.date) === "Mon")) continue;
      const a = Number(m.awayScore) || 0, b = Number(m.homeScore) || 0, gap = Math.abs(a - b);
      const behind = a < b ? "away" : b < a ? "home" : null;
      if (behind && (!left[behind].length || projOf(left[behind]) < gap * 0.5)) continue;
      for (const [side, other] of [["away", "home"], ["home", "away"]]) {
        const me = m[side + "Manager"], opp = m[other + "Manager"];
        if (!me || !opp) continue;
        const mine = left[side], theirs = left[other];
        const lead = side === "away" ? a - b : b - a;
        const head = lead > 0 ? `You lead ${opp} by ${f2(lead)}.` : lead < 0 ? `${opp} leads you by ${f2(-lead)}.` : `You and ${opp} are tied at ${f2(a)}.`;
        const you = mine.length ? ` ${list(mine)} ${mine.length === 1 ? "is" : "are"} still to play for you (${projOf(mine).toFixed(1)} projected).` : " You're done.";
        const them = theirs.length ? ` ${opp} has ${list(theirs)} (${projOf(theirs).toFixed(1)}).` : ` ${opp} is done.`;
        out.push({
          key: `monday:${year}:${week}:${me}`,
          to: me,
          pref: "monday",
          message: { title: "It's on Monday night", body: head + you + them, url: "index.html", tag: `monday-${week}` },
        });
      }
    }
  }

  // Your Daddy and Your Bitch (docs/rivals.js). Only the games between you
  // and one of them; the record each message quotes is from before this week
  // (league.json can be a week behind, so the live game is added by hand).
  if (rivals) {
    const wk = { year: Number(year), week };
    const kickoff = Date.parse(dashboard.firstKickoff);
    const morning = Number.isFinite(kickoff) && Date.now() >= kickoff - 12 * 3600 * 1000;
    for (const m of dashboard.matchups || []) {
      const over = !(m.awayRemaining || m.awayInPlay || m.homeRemaining || m.homeInPlay);
      for (const [me, mine, opp, theirs] of [
        [m.awayManager, m.awayScore, m.homeManager, m.homeScore],
        [m.homeManager, m.homeScore, m.awayManager, m.awayScore],
      ]) {
        const k = me && opp && rivals.kind(me, opp);
        if (!k) continue;
        const label = Rivals.LABEL[k];
        const r = rivals.rec(me, opp, wk);
        const said = r ? `You're ${r.w}\u2013${r.l} against ${opp} all-time and have ${Rivals.word(r)}.` : `You haven't played ${opp} before.`;
        if (morning) {
          out.push({
            key: `rival:play:${year}:${week}:${me}`,
            to: me,
            pref: "rival",
            message: {
              title: k === "daddy" ? `Revenge game vs. ${label}` : `${label} is up next`,
              body: `${opp} this week. ${said}`,
              url: "index.html",
              tag: `rival-${week}`,
            },
          });
        }
        if (known && scored && !over && theirs - mine >= 10 && theirs >= 40) {
          out.push({
            key: `rival:lead:${year}:${week}:${me}`,
            to: me,
            pref: "rival",
            message: {
              title: `${label} is pulling away from you`,
              body: `${opp} leads ${f2(theirs)}\u2013${f2(mine)}. ${said}`,
              url: "index.html",
              tag: `rival-${week}`,
            },
          });
        }
        if (known && scored && over) {
          const w = (r ? r.w : 0) + (mine > theirs ? 1 : 0), l = (r ? r.l : 0) + (mine < theirs ? 1 : 0);
          out.push({
            key: `rival:final:${year}:${week}:${me}`,
            to: me,
            pref: "rival",
            replaces: `final:${year}:${week}:${me}`,
            message: {
              title: mine > theirs ? `You beat ${label}` : mine < theirs ? `${label} beat you` : `You tied ${label}`,
              body: `Week ${week} final: ${f2(mine)}\u2013${f2(theirs)}. You're now ${w}\u2013${l} against ${opp} all-time.`,
              url: "index.html",
              tag: `final-${week}`,
            },
          });
        }
      }
    }
  }

  // Median Watch's lock: at least half the league is finished and below
  // your current score, so nobody left can pass you. Regular season only:
  // the playoffs have no median game. Not sent once the
  // whole week is over, when Week in Review says it instead.
  if (known && !weekOver && !playoffs) {
    const half = Math.floor(teams.length / 2);
    const finished = teams.filter(done).map((t) => t.current || 0).sort((a, b) => a - b);
    if (finished.length >= half && half > 0) {
      const line = finished[half - 1];
      for (const t of teams) {
        if (!t.manager || !((t.current || 0) > line)) continue;
        out.push({
          key: `median:${year}:${week}:${t.manager}`,
          to: t.manager,
          pref: "median",
          message: {
            title: "Median win clinched",
            body: `${f2(t.current)} is safe in the top half for Week ${week}: that's a win.`,
            url: "index.html",
            tag: `median-${week}`,
          },
        });
      }
    }
  }

  // A starter who can't score (the Lineup Check box, lineup-check.js). One
  // event per starter per week, so he is told about once; `merge` lets
  // checkPushEvents fold the new ones for a manager into a single message.
  const LINEUP_SAY = { bye: "is on bye", out: "is out", zero: "is questionable and projected to score 0 points" };
  for (const m of dashboard.matchups || []) {
    for (const [me, players, team] of [[m.awayManager, m.awayPlayers, m.awayId], [m.homeManager, m.homePlayers, m.homeId]]) {
      if (!me) continue;
      for (const { player, kind } of LineupCheck.problems(players, dashboard, Date.now())) {
        out.push({
          key: `lineup:${year}:${week}:${me}:${player.id || player.name}`,
          to: me,
          pref: "lineup",
          merge: `lineup:${year}:${week}:${me}`,
          message: {
            title: `Lineup check, Week ${week}`,
            body: `${player.name} (${player.slot}) ${LINEUP_SAY[kind]}.`,
            url: "index.html",
            tag: `lineup-${week}`,
            team, // for the app's button that opens this team in ESPN
          },
        });
      }
    }
  }

  // A record the games have just set or broken, good or bad (the Record Watch
  // box on the dashboard, record-watch.js). Each is sent once: the key names
  // the record and who, and the box can't flip back because a record that is
  // only "beaten" while games are live is one a score can't slip back from.
  // Anything in the five best (or worst) ever is one too, the minute it's
  // true; if it goes on to break the record, that's a second one.
  if (book && known && scored) {
    const games = (dashboard.matchups || []).map((m) => RecordWatch.fromMatchup(m, Number(year), week, known));
    for (const game of games) {
      for (const it of RecordWatch.evaluate(book, game, games)) {
        const key = `record:${year}:${week}:${it.key}`, near = RecordWatch.top(it);
        if (near) out.push({ key: `${key}:top`, unless: key, to: null, pref: "record", message: { ...near, url: "index.html", tag: `record-${year}-${week}-${it.key}` } });
        if (!it.achieved || it.rank !== 1) continue;
        out.push({
          key,
          to: null,
          pref: "record",
          message: {
            title: it.title,
            body: `${RecordWatch.plain(it)}. ${it.sub}.`,
            url: "index.html",
            tag: `record-${year}-${week}-${it.key}`,
          },
        });
      }
    }
  }

  if (weekOver) {
    // Everyone tied is named. The weekly Sacko is a regular-season thing: in
    // the playoffs it would name someone who isn't in the Sacko game.
    const at = (v) => teams.filter((t) => (t.current || 0) === v).map((t) => t.manager).join(" and ");
    const all = teams.map((t) => t.current || 0), top = Math.max(...all), low = Math.min(...all);
    out.push({
      key: `recap:${year}:${week}`,
      to: null,
      pref: "recap",
      message: {
        title: `Week ${week} in Review is up`,
        body: `Top score ${at(top)} ${f2(top)}.${playoffs ? "" : ` Sacko ${at(low)} ${f2(low)}.`}`,
        url: "index.html",
        tag: `recap-${week}`,
      },
    });
  }

  const pw = parlay && parlay.weeks && parlay.weeks[parlay.weeks.length - 1];
  if (pw && pw.picks) {
    for (const [name, p] of Object.entries(pw.picks)) {
      if (p.result !== "Win" && p.result !== "Loss" && p.result !== "Void") continue;
      if (p.pick === "No bet") continue;
      const hit = p.result === "Win";
      out.push({
        key: `parlay:${pw.year}:${pw.week}:${name}`,
        to: name,
        pref: "parlay",
        message: {
          title: p.result === "Void" ? "Your parlay leg was voided" : hit ? "Your parlay leg hit" : "Your parlay leg died",
          body: String(p.pick || ""),
          url: "parlay-results.html",
          tag: `parlay-${pw.year}-${pw.week}`,
        },
      });
    }

    // Everyone's legs until the parlay dies. The kill is the first loss by
    // game time (the publisher's killed_by); a hit only counts if its game
    // started before the killing game did, so a late hit graded in the same
    // refresh as the kill stays quiet.
    const killers = (pw.killed_by || []).filter((n) => pw.picks[n] && pw.picks[n].result === "Loss");
    const killedAt = killers.length ? killers.map((n) => String(pw.picks[n].gametime || "")).sort()[0] : null;
    for (const [name, p] of Object.entries(pw.picks)) {
      if (p.result !== "Win") continue;
      if (killedAt !== null && !(String(p.gametime || "") < killedAt)) continue;
      // Legs in as of this one: hits whose games started no later than it.
      const hits = Object.values(pw.picks).filter((q) => q.result === "Win" && String(q.gametime || "") <= String(p.gametime || "")).length;
      out.push({
        key: `parlayall:${pw.year}:${pw.week}:${name}`,
        to: null,
        about: name,
        pref: "parlayAll",
        message: {
          title: `${name}'s leg hit`,
          body: `${String(p.pick || "")} · ${hits} of ${Object.values(pw.picks).filter((q) => q.result !== "Void").length} in`,
          url: "parlay-results.html",
          tag: `parlayall-${pw.year}-${pw.week}-${name}`,
        },
      });
    }
    if (killers.length) {
      const who = killers.join(" & ");
      out.push({
        key: `parlaykill:${pw.year}:${pw.week}`,
        to: null,
        pref: "parlayAll",
        message: {
          title: `${who} killed the parlay`,
          body: killers.map((n) => String(pw.picks[n].pick || "")).join(" · "),
          url: "parlay-results.html",
          tag: `parlayall-${pw.year}-${pw.week}-kill`,
        },
      });
    }
  }
  return out;
}

/** Events that share a `merge` become one: the first, with every body in
 * order (a manager with two starters out gets one message, not two). */
function mergeEvents(events) {
  const groups = new Map();
  const out = [];
  for (const e of events) {
    const first = e.merge && groups.get(e.merge);
    if (first) first.message = { ...first.message, body: `${first.message.body} ${e.message.body}` };
    else {
      const copy = { ...e, message: { ...e.message } };
      if (e.merge) groups.set(e.merge, copy);
      out.push(copy);
    }
  }
  return out;
}

export async function checkPushEvents(env, dashboard) {
  if (!env.VAPID_PRIVATE_JWK || !dashboard || !dashboard.teams) return;
  const parlay = await env.COOLDOWN_KV.get("parlay_stats_v1", "json").catch(() => null);
  const events = currentEvents(env.ESPN_YEAR, dashboard, parlay, await recordBook(), await rivalBook(dashboard));
  if (!events.length) return;

  // Only the ones not seen before. The batch's INSERT OR IGNORE makes a
  // second overlapping cron run see them as already sent.
  const keys = [...new Set(events.flatMap((e) => (e.unless ? [e.key, e.unless] : [e.key])))];
  const seen = new Map();
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    const { results } = await env.DB.prepare(`SELECT k, ts FROM push_sent WHERE k IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).all();
    for (const r of results) seen.set(r.k, r.ts);
  }
  await backfillLog(env, events, seen).catch((err) => console.error("Alert log backfill failed:", err && err.stack || err));
  const newEvents = events.filter((e) => !seen.has(e.key) && !(e.unless && seen.has(e.unless)));
  if (!newEvents.length) return;
  const fresh = mergeEvents(newEvents);
  await recordSent(env, newEvents, fresh, Date.now());
  await sendFresh(env, fresh);
}

/** Delivers each new event to the subscribers it's for. */
async function sendFresh(env, fresh) {
  const { results: subs } = await env.DB.prepare("SELECT * FROM push_subs").all();
  const sends = [tellApp(env, "events", fresh)];
  // A rival game's result replaces the plain "matchup is final" for anyone
  // with Rivals on, so they get one message about it, not two.
  const replaced = new Set(fresh.filter((e) => e.replaces).map((e) => e.replaces));
  for (const e of fresh) {
    for (const sub of subs) {
      const prefs = cleanPrefs(JSON.parse(sub.prefs || "{}"));
      if (!prefs[e.pref]) continue;
      if (replaced.has(e.key) && prefs.rival) continue;
      if (e.to && (sub.me || "").toLowerCase() !== e.to.toLowerCase()) continue;
      // Your own leg already comes from "parlay" when that's on.
      if (e.about && prefs.parlay && (sub.me || "").toLowerCase() === e.about.toLowerCase()) continue;
      sends.push(deliver(env, sub, e.message));
    }
  }
  await Promise.allSettled(sends);
}

// ---------- "Your leg isn't in yet" (site audit IV #10) ----------
const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", hourCycle: "h23" });
const etParts = (d) => Object.fromEntries(ET_PARTS.formatToParts(d).map((x) => [x.type, x.value]));
/** Eastern weekday ("Mon") of an ISO time. */
const etWeekday = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? etParts(new Date(t)).weekday : ""; };
/** Monday, 6 PM Eastern or later (the Monday-night alert, audit XI #18). */
function mondayEvening(now = new Date()) {
  const p = etParts(now);
  return p.weekday === "Mon" && Number(p.hour) >= 18;
}

/** Which reminder `now` is in the window of: "wed" from 7 PM Eastern
 * Wednesday, "thu" from 3 PM Eastern Thursday (the legs lock at 5 PM), else
 * null. The cron fires on the hour, so the first run in the window sends it
 * and the key keeps the rest quiet. */
export function legReminderSlot(now = new Date()) {
  const p = Object.fromEntries(ET_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  const hour = Number(p.hour);
  if (p.weekday === "Wed" && hour >= 19) return "wed";
  if (p.weekday === "Thu" && hour >= 15 && hour < 17) return "thu";
  return null;
}

/** Tells each manager with no leg in that it isn't, while Parlay Legs is open. */
export async function checkLegReminders(env, now = new Date()) {
  if (!env.VAPID_PRIVATE_JWK) return;
  const slot = legReminderSlot(now);
  if (!slot) return;
  const sum = await legsSummary(env);
  if (!sum.windowOpen || sum.locked || !sum.missing.length) return;
  const left = Math.max(0, sum.locksAt - now.getTime());
  const hours = Math.round(left / 3600000);
  const locks = slot === "wed" ? "Legs lock tomorrow at 5:00 PM ET." : hours <= 1 ? "Legs lock at 5:00 PM ET, in about an hour." : `Legs lock at 5:00 PM ET, in about ${hours} hours.`;
  const events = sum.missing.map((name) => ({
    key: `legin:${sum.year}:${sum.week}:${slot}:${name}`,
    to: name,
    pref: "legIn",
    message: {
      title: "Your parlay leg isn't in yet",
      body: `${sum.legsIn.length} of ${sum.players.length} legs are in. ${locks}`,
      url: "parlay-legs.html",
      tag: `legin-${sum.year}-${sum.week}`,
    },
  }));
  const keys = events.map((e) => e.key);
  const { results } = await env.DB.prepare(`SELECT k FROM push_sent WHERE k IN (${keys.map(() => "?").join(",")})`).bind(...keys).all();
  const seen = new Set(results.map((r) => r.k));
  const fresh = events.filter((e) => !seen.has(e.key));
  if (!fresh.length) return;
  await recordSent(env, fresh, fresh, now.getTime());
  await sendFresh(env, fresh);
}

// ---------- Big plays, for the iPhone app ----------
const BIG = 5;                                  // points, the same as the Feed's Big plays
const TDS = ["4", "25", "43", "101", "102", "105"]; // ESPN's touchdown stats: pass, rush, catch, two kinds of return, a defense's
const PLAY_FRESH = 10 * 60 * 1000;              // a row older than this isn't news any more
const PLAY_LATE = 5 * 3600 * 1000;              // this long after kickoff, a change is ESPN's correction

/** Which of these score_events rows are worth an alert: a touchdown, or 5 or
 * more at once. `rows` are newest first; `now` and `kick` (player id -> his
 * kickoff) leave out what's old and what's a correction. */
export function bigPlays(rows, now, kick = new Map()) {
  const read = (s) => { try { return JSON.parse(s || "{}"); } catch (e) { return {}; } };
  return rows.filter((r) => r.kind !== "proj" && r.player_id && r.delta > 0 && now - r.ts < PLAY_FRESH && !(now - kick.get(r.player_id) > PLAY_LATE)).map((r) => {
    const s = read(r.stats), ps = read(r.prev_stats), td = TDS.some((k) => (s[k] || 0) > (ps[k] || 0));
    return { r, s, ps, td };
    // A defense opens with its shutout points, which isn't a play.
  }).filter(({ r, ps, td }) => (td || r.delta >= BIG) && (td || r.pos !== "D/ST" || Object.keys(ps).length)).reverse();
}

/** Right after the Feed saves new rows. Each row goes once however many
 * builds see it, and a touchdown that's taken back and given again isn't
 * told twice: his total has to pass the best it's been. */
export async function checkBigPlays(env, dashboard, now = Date.now()) {
  if (!env.APP || !dashboard || dashboard.archived) return 0;
  const season = Number(env.ESPN_YEAR), week = dashboard.week;
  const { results } = await env.HISTORY_DB.prepare("SELECT * FROM score_events WHERE season = ?1 AND week = ?2 ORDER BY id DESC LIMIT 120").bind(season, week).all();
  const sides = new Map(), kick = new Map();
  for (const m of dashboard.matchups || []) {
    for (const [a, b] of [["away", "home"], ["home", "away"]]) {
      sides.set(m[a + "Manager"], { ms: m[a + "Score"], opp: m[b + "Manager"], os: m[b + "Score"] });
      for (const p of m[a + "Players"] || []) if (p.game && Date.parse(p.game.date)) kick.set(p.id, Date.parse(p.game.date));
    }
  }
  const plays = [];
  for (const { r, s, ps } of bigPlays(results, now, kick)) {
    const at = sides.get(r.manager);
    if (!at) continue; // on a bye: nothing rides on it
    const was = await env.HISTORY_DB.prepare("SELECT MAX(total) AS top FROM score_events WHERE season = ?1 AND week = ?2 AND player_id = ?3 AND id < ?4").bind(season, week, r.player_id, r.id).first();
    if (was && was.top != null && r.total <= was.top + 0.005) continue;
    const mine = await env.DB.prepare("INSERT OR IGNORE INTO push_sent (k, ts) VALUES (?1, ?2)").bind(`play:${season}:${week}:${r.id}`, now).run();
    if (!mine.meta.changes) continue;
    plays.push({ m: r.manager, ms: at.ms, opp: at.opp, os: at.os, pid: r.player_id, n: r.player, pos: r.pos, tm: r.team, d: r.delta, s, ps });
  }
  if (plays.length) await tellApp(env, "plays", { year: season, week, plays });
  return plays.length;
}

// ---------- Season Wrapped ----------
/** "Your 2026 Wrapped is ready", once a season: after the title game is final
 * and in league.json, which is what Wrapped is made from (the nightly
 * refresh, a few hours after Monday night). Between 8 AM and 11 PM Eastern.
 * No cron runs on Tuesday, so anyone opening Live that morning sets it off;
 * the first run Tuesday evening does if nobody has. */
export async function checkWrapped(env, dashboard, now = new Date()) {
  if (!env.VAPID_PRIVATE_JWK || !dashboard || dashboard.archived || !dashboard.regularSeasonWeeks || dashboard.week <= dashboard.regularSeasonWeeks) return false;
  const teams = (dashboard.teams || []).filter((t) => t.manager), hour = Number(etParts(now).hour), year = Number(env.ESPN_YEAR);
  if (!teams.length || hour < 8 || hour >= 23) return false;
  const key = `wrapped:${year}`;
  if (await env.DB.prepare("SELECT 1 AS x FROM push_sent WHERE k = ?1").bind(key).first()) return false;
  const title = (await leagueRows()).find((g) => g.year === year && g.type === "Champ" && g.winner && g.winner !== "In Progress");
  // Still that week and someone's still to play: not over yet, whatever the file says.
  if (!title || (dashboard.week === title.week && teams.some((t) => t.remaining || t.inPlay))) return false;
  const mine = await env.DB.prepare("INSERT OR IGNORE INTO push_sent (k, ts) VALUES (?1, ?2)").bind(key, now.getTime()).run();
  if (!mine.meta.changes) return false;
  const events = teams.map((t) => ({
    key: `${key}:${t.manager}`, to: t.manager, pref: "recap",
    message: { title: `Your ${year} Wrapped is ready`, body: "Best week, worst lineup call, and the rest of your season.", url: `wrapped.html?m=${encodeURIComponent(t.manager)}&year=${year}`, tag: `wrapped-${year}` },
  }));
  await recordSent(env, events, events, now.getTime());
  await sendFresh(env, events);
  return true;
}

/** Sends one message to every subscriber with `pref` on (no per-manager
 * targeting, no once-only key: the caller decides when to call). */
export async function notifyPref(env, pref, message) {
  // The site health alert also goes to the commissioners' iPhones: the app has no switch for it.
  if (pref === "health") await tellApp(env, "message", { ...message, url: "commissioner.html#site" }, (await commissioners(env)).map((m) => m.toLowerCase()));
  if (!env.VAPID_PRIVATE_JWK) return;
  const { results: all } = await env.DB.prepare("SELECT * FROM push_subs").all();
  // The site health alert is the commissioners' (its switch is on the Commissioner
  // page); a phone that still has it on from before that is skipped.
  const only = pref === "health" ? new Set((await commissioners(env)).map((m) => m.toLowerCase())) : null;
  const subs = only ? all.filter((s) => only.has((s.me || "").toLowerCase())) : all;
  await Promise.allSettled(subs.filter((s) => cleanPrefs(JSON.parse(s.prefs || "{}"))[pref]).map((s) => deliver(env, s, message)));
}

/** The Commissioner page's own message: to everyone who has a subscription,
 * or just one manager's devices (`to`, a name). Ignores each person's
 * notification choices on purpose: it is the commissioner talking.
 * -> { sent, gone, devices } */
export async function broadcast(env, message, to = null) {
  if (!env.VAPID_PRIVATE_JWK) return { error: "not_configured" };
  const { results } = await env.DB.prepare("SELECT * FROM push_subs").all();
  // `to`: one manager, a list of managers, or null for everyone.
  const want = to == null ? null : new Set((Array.isArray(to) ? to : [to]).map((n) => String(n).toLowerCase()));
  const subs = want ? results.filter((s) => want.has((s.me || "").toLowerCase())) : results;
  const [app, ...codes] = await Promise.all([tellApp(env, "message", message, want && [...want]), ...subs.map((s) => deliver(env, s, { ...message, tag: message.tag || "commissioner" }))]);
  return { devices: subs.length + (app ? app.devices : 0), sent: codes.filter((c) => c >= 200 && c < 300).length + (app ? app.sent : 0), gone: codes.filter((c) => c === 404 || c === 410).length };
}

/** Who has notifications on, website or iPhone app: [{ me, devices, health }] by manager. */
export async function subscriberSummary(env) {
  const [{ results: subs }, app] = await Promise.all([env.DB.prepare("SELECT me, prefs FROM push_subs").all(), tellApp(env, "managers")]);
  const results = [...subs, ...(app || []).map((me) => ({ me }))];
  const by = new Map();
  for (const r of results) {
    const key = r.me || "";
    const row = by.get(key) || { me: key, devices: 0, health: false };
    row.devices++;
    if (cleanPrefs(JSON.parse(r.prefs || "{}")).health) row.health = true;
    by.set(key, row);
  }
  return [...by.values()];
}
