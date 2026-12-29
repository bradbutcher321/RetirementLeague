/**
 * Live Dashboard data endpoint.
 *
 * Replaces the old "proxy that dispatches a GitHub Action to update a
 * Google Sheet" design. This Worker now talks to ESPN directly and caches
 * the result (see readCache/writeCache), so the site reads straight from here â€” no Sheets, no
 * GitHub Actions, no CSV parsing, and no multi-minute lag between a visit
 * and fresh data (Workers cold-start in single-digit milliseconds; the
 * only real latency left is the ESPN call itself and, when the cooldown is
 * active, none at all since it's served straight from the cache).
 *
 * GET /            -> cached data if fetched within the last 15 seconds,
 *                      otherwise fetches fresh from ESPN, caches it, and
 *                      returns it. Falls back to serving stale cache (with
 *                      an `error` field) if a fresh ESPN fetch fails.
 * GET /?force=1    -> bypasses the cooldown (manual testing).
 * GET /?week=N     -> a finished week, rebuilt the same way (the dashboard's
 *                      week stepper); cached for three hours. N at or past
 *                      the live week is just the live dashboard.
 * GET /player?id=&week=&last= -> one player's game log (see playerLog.js).
 * POST /hit       -> records a page view (see analytics.js; the numbers are
 *                      read on the Commissioner page, through /admin).
 * POST /parlay-entry -> Parlay Legs' commissioner save, written straight to the picks table (parlayData.js); checks a signed-in
 *                      commissioner (or the PIN) and dispatches the Action
 *                      that writes the week to the sheet (see parlayEntry.js).
 * GET /parlay-week?year=&week= -> one week's raw rows, for Edit Week.
 * GET /median-history -> the week's projected median over time, for Median
 *                      Watch's chart (see medianHistory.js; the rows are
 *                      written by scheduled() below).
 * GET /feed?week=&since=&big=&live= -> every change to a starter's points
 *                      in a week, for the Feed page and the dashboard's Flow
 *                      captions (see scoreFeed.js; the rows are written after
 *                      each live build, here and in scheduled()). live=1 (the
 *                      Feed page's poll) also refreshes the live dashboard on
 *                      the same 15-second rule as GET /, so that page needs
 *                      no second request, and adds who plays whom and the
 *                      live board (scores and NFL games; scoreFeed.js feedBoard).
 * GET /parlay-stats  -> the parlay stats blob from KV plus the live scores
 *                      (parlayData.js, which keeps the parlay; audit X #26).
 * (scheduled() also runs healthCheck.js once a day; site audit III #26.)
 * POST /push/subscribe, /push/unsubscribe -> Home Screen app
 *                      notifications (see push.js, site audit II #37).
 * GET /push/recent -> the last seven days of alerts for the signed-in manager
 *                      (You > Notifications > Recent; push.js, audit IV #11).
 * POST /auth/claim, GET /auth/me, POST /auth/signout, POST /auth/admin ->
 *                      manager sign-in (see auth.js, site audit III #24).
 * POST /admin, GET /site-info -> the Commissioner page's tools, and what the
 *                      Live page shows from them (see admin.js, roles.js).
 * GET /videos?season= -> the weekly recap videos, signed-in managers only
 *                      (see videos.js; secret VIDEO_PLAYLISTS).
 * GET/POST /legs, GET /legs/games, GET /legs/players -> Parlay Legs, each
 *                      manager entering their own leg (see legs.js).
 * GET /roster?week= -> bye weeks, every roster and the week's best free
 *                      agents, for the Your Roster page (see roster.js).
 * /santa and /santa/* -> Secret Santa, sign-ups to Unwrap night (see santa.js).
 * POST /feedback, GET /feedback/mine -> bug reports and ideas from a
 *                      signed-in manager's You sheet (see feedback.js).
 * GET /polls, POST /polls/vote -> league votes (see league.js, audit X #20).
 * GET /idiot, POST /idiot/vote -> Idiot of the Week (see idiot.js, audit XI #19).
 * GET/POST /bets, POST /bets/answer|cancel|settle -> side bets (see bets.js, audit XI #20).
 *
 * Required setup:
 *   - Secrets:     ESPN_SWID, ESPN_S2, GITHUB_PAT, PARLAY_PIN, AUTH_SECRET
 *                  (wrangler secret put ...)
 *   - Plain vars:  ESPN_LEAGUE_ID, ESPN_YEAR, ALLOWED_ORIGIN
 *   - KV namespace bound as: COOLDOWN_KV (already existed for the old design)
 *   - D1 table `cache` in DB (schema.sql)
 */
import { buildDashboard } from "./dashboard.js";
import { recordHit } from "./analytics.js";
import { checkSacko, publish as publishParlay, tick as parlayTick, tickDue as parlayTickDue, withLive } from "./parlayData.js";
import { enterParlay, getParlayWeek } from "./parlayEntry.js";
import { getMedianHistory, recordMedianSnapshot } from "./medianHistory.js";
import { checkLegReminders, checkPushEvents, recent, subscribe, unsubscribe } from "./push.js";
import { getPlayerLog } from "./playerLog.js";
import { getDraft } from "./draft.js";
import { feedBoard, getFeed, recordScoreEvents } from "./scoreFeed.js";
import { cached } from "./cache.js";
import { AUTH_ROUTES, sessionManager } from "./auth.js";
import { APP_ROUTES } from "./espnLogin.js";
import { LEG_ROUTES, autoLock, guardSavedWeek, mirrorSavedWeek } from "./legs.js";
import { isCommissioner } from "./roles.js";
import { ADMIN_ROUTES, siteInfo } from "./admin.js";
import { VIDEO_ROUTES } from "./videos.js";
import { FEEDBACK_ROUTES } from "./feedback.js";
import { POLL_ROUTES, sendScheduledPushes } from "./league.js";
import { SANTA_ROUTES, checkSantaDeadlines, checkSantaHype, checkSantaReminder, checkSantaRoast } from "./santa.js";
import { ROSTER_ROUTES } from "./roster.js";
import { runHealthCheck } from "./healthCheck.js";
import { checkIdiot, finishedWeek, idiotGet, idiotVote } from "./idiot.js";
import { BET_ROUTES, settleBets } from "./bets.js";

const PUSH_ROUTES = { "/push/subscribe": subscribe, "/push/unsubscribe": unsubscribe };

const COOLDOWN_SECONDS = 15;
// A finished week only changes with ESPN's stat corrections.
const PAST_WEEK_SECONDS = 3 * 60 * 60;
const CACHE_KEY = "dashboard:v2";
// The 15-second cache is a row in D1, whose free tier allows 100k row
// writes a day (a rebuild every 15s all day is under 6k). KV allows only
// 1k, which rebuilds that often would use up within hours, so KV just gets a copy
// every ten minutes, read only if D1 fails. (The Cache API would be the
// other free option, but it does nothing on a *.workers.dev hostname.)
const KV_COPY_SECONDS = 600;

/** { fetchedAt, kvAt, data } for the last dashboard build, or null. */
async function readCache(env) {
  try {
    const row = await env.DB.prepare("SELECT fetched_at, kv_at, data FROM cache WHERE k = ?1").bind(CACHE_KEY).first();
    if (row) return { fetchedAt: row.fetched_at, kvAt: row.kv_at, data: JSON.parse(row.data) };
  } catch (err) {
    console.error("D1 cache read failed:", err);
  }
  const entry = await env.COOLDOWN_KV.get(CACHE_KEY, "json");
  return entry && { ...entry, kvAt: entry.fetchedAt };
}

async function writeCache(env, now, data, previous) {
  const json = JSON.stringify(data);
  let kvDue = !previous?.kvAt || now - previous.kvAt >= KV_COPY_SECONDS;
  const kvAt = kvDue ? now : previous.kvAt;
  try {
    await env.DB.prepare(
      `INSERT INTO cache (k, fetched_at, kv_at, data) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(k) DO UPDATE SET fetched_at = excluded.fetched_at, kv_at = excluded.kv_at, data = excluded.data`
    ).bind(CACHE_KEY, now, kvAt, json).run();
  } catch (err) {
    console.error("D1 cache write failed:", err);
    kvDue = true; // KV is the only cache left, so keep it current
  }
  if (kvDue) await env.COOLDOWN_KV.put(CACHE_KEY, JSON.stringify({ fetchedAt: now, data }));
}

/** The live dashboard: the cached build if it's under COOLDOWN_SECONDS old
 * (unless `force`), otherwise a fresh one, cached, with the Feed's score
 * changes saved after the response. A failed build falls back to the
 * cache. -> { data, cacheHit, error?, entry } */
async function liveDashboard(env, ctx, entry, force) {
  const now = Math.floor(Date.now() / 1000);
  if (!force && entry && now - entry.fetchedAt < COOLDOWN_SECONDS) return { data: entry.data, cacheHit: true };
  try {
    const dashboard = await buildDashboard(env, entry?.data);
    await writeCache(env, now, dashboard, entry);
    ctx.waitUntil(recordScoreEvents(env, entry?.data, dashboard).catch((err) => console.error("Feed write failed:", err)));
    return { data: dashboard, cacheHit: false };
  } catch (err) {
    if (entry) return { data: entry.data, cacheHit: true, error: String(err) };
    throw err;
  }
}

const pastWeekDashboard = (env, week) =>
  cached(env, `dashboard:week:${env.ESPN_YEAR}:${week}`, PAST_WEEK_SECONDS, () => buildDashboard(env, null, { week }));

/** The Feed page's poll: the week's new rows, plus each manager's opponent
 * that week and the live board (feedBoard: the ticker's scores and Live
 * now's games), from the live dashboard, or a finished week's cached rebuild
 * on the days between the live week turning over and its first score. */
async function liveFeed(env, ctx, url) {
  const entry = await readCache(env);
  const live = await liveDashboard(env, ctx, entry, false).catch(() => null);
  const liveWeek = live?.data?.week || null;
  const body = await getFeed(env, url, liveWeek);
  let dash = live?.data;
  if (body.week && liveWeek && body.week < liveWeek) dash = await pastWeekDashboard(env, body.week).catch(() => null);
  body.liveWeek = liveWeek;
  body.updatedAt = live?.data?.updatedAt || null;
  body.pairs = (dash?.matchups || []).map((m) => [m.awayManager, m.homeManager]);
  body.board = feedBoard(dash);
  return body;
}

// Reflects the request's own Origin back when it's the production site or a
// local dev server (any localhost/127.0.0.1 port -- covers whatever port a
// static file server happens to pick for local staging), otherwise falls
// back to the configured production origin. A static single-origin header
// would reject every local testing setup outright.
function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  if (origin === env.ALLOWED_ORIGIN) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(env, request) {
  const origin = request && request.headers.get("Origin");
  const allowOrigin = isAllowedOrigin(origin, env) ? origin : (env.ALLOWED_ORIGIN || "*");
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}

function jsonResponse(data, headers, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

/** The cron's parlay run: grade and refresh live scores when something is due. */
async function runParlay(env) {
  const why = await parlayTickDue(env);
  if (!why) return { status: 204 };
  const out = await parlayTick(env);
  if (out.graded.length || out.review.length) console.log(`Parlay (${why}):`, JSON.stringify(out));
  return { status: 200, body: out };
}

export default {
  async fetch(request, env, ctx) {
    const headers = corsHeaders(env, request);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    const path = new URL(request.url).pathname;
    if (path === "/hit") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const ok = await recordHit(request, env).catch(() => false);
      return new Response(null, { status: ok ? 204 : 400, headers });
    }
    if (path === "/parlay-entry") {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      // A signed-in commissioner needs no PIN; anyone else still does.
      const who = await sessionManager(request, env).catch(() => null);
      const commissioner = !!who && (await isCommissioner(env, who.manager));
      const result = await enterParlay(request, env, { commissioner, guard: (p) => guardSavedWeek(env, p), after: (p) => mirrorSavedWeek(env, p) }).catch((err) => ({ status: 502, body: { error: String(err) } }));
      return jsonResponse(result.body, headers, result.status);
    }
    if (path === "/parlay-week") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await getParlayWeek(env, new URL(request.url)).catch((err) => ({ status: 502, body: { error: String(err) } }));
      return jsonResponse(result.body, headers, result.status);
    }
    if (path === "/median-history") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const url = new URL(request.url);
      return jsonResponse(await getMedianHistory(env, url).catch((err) => ({ error: String(err), points: [] })), headers);
    }
    if (path === "/feed") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const url = new URL(request.url);
      const body = await (url.searchParams.get("live") === "1" ? liveFeed(env, ctx, url) : getFeed(env, url))
        .catch((err) => ({ error: String(err), events: [] }));
      return jsonResponse(body, headers);
    }
    if (path === "/draft") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const body = await getDraft(env).catch((err) => ({ error: String(err) }));
      return jsonResponse(body, headers, body.error ? 502 : 200);
    }
    if (path === "/player") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await getPlayerLog(env, new URL(request.url)).catch((err) => ({ status: 502, body: { error: String(err) } }));
      return jsonResponse(result.body, headers, result.status);
    }
    if (path === "/push/recent") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await recent(request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (PUSH_ROUTES[path]) {
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await PUSH_ROUTES[path](request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, headers, result.status);
    }
    if (AUTH_ROUTES[path] || APP_ROUTES[path]) {
      const [method, route] = AUTH_ROUTES[path] || APP_ROUTES[path];
      if (request.method !== method) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (ADMIN_ROUTES[path]) {
      const [method, route] = ADMIN_ROUTES[path];
      if (request.method !== method) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (path === "/idiot" || path === "/idiot/vote") {
      // Idiot of the Week (idiot.js, audit XI #19). The GET also opens the
      // week's vote if its games are over and the cron hasn't yet.
      const want = path === "/idiot" ? "GET" : "POST";
      if (request.method !== want) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await (path === "/idiot"
        ? idiotGet(request, env, { dashboard: (await readCache(env).catch(() => null))?.data, loadWeek: (w) => pastWeekDashboard(env, w) })
        : idiotVote(request, env)).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (BET_ROUTES[path]) {
      const route = BET_ROUTES[path][request.method];
      if (!route) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (path === "/site-info") {
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      return jsonResponse(await siteInfo(env).catch(() => ({ announcement: null, draft: null })), { ...headers, "Cache-Control": "public, max-age=60" });
    }
    if (FEEDBACK_ROUTES[path] || ROSTER_ROUTES[path] || POLL_ROUTES[path]) {
      const [method, route] = FEEDBACK_ROUTES[path] || ROSTER_ROUTES[path] || POLL_ROUTES[path];
      if (request.method !== method) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (VIDEO_ROUTES[path]) {
      const [method, route] = VIDEO_ROUTES[path];
      if (request.method !== method) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env).catch((err) => ({ status: 502, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (SANTA_ROUTES[path]) {
      const route = SANTA_ROUTES[path][request.method];
      if (!route) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env, ctx).catch((err) => ({ status: 500, body: { error: String(err) } }));
      // A reaction-cam photo comes back as the picture itself.
      if (result.binary) return new Response(result.binary, { status: result.status, headers: { ...headers, "Content-Type": result.type, "Cache-Control": "private, no-store" } });
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (LEG_ROUTES[path]) {
      const route = LEG_ROUTES[path][request.method];
      if (!route) return jsonResponse({ error: "Method not allowed" }, headers, 405);
      const result = await route(request, env).catch((err) => ({ status: 500, body: { error: String(err) } }));
      return jsonResponse(result.body, { ...headers, "Cache-Control": "no-store" }, result.status);
    }
    if (path === "/parlay-stats") {
      // The stats blob parlayData.js keeps in KV (rebuilt whenever a pick or
      // result changes), plus the live scores from parlay_live (audit X #26).
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, headers, 405);
      let data = await env.COOLDOWN_KV.get("parlay_stats_v1", "json");
      if (!data) data = (await publishParlay(env, { force: true }).catch(() => ({}))).payload;
      if (!data) return jsonResponse({ error: "No parlay stats published yet" }, headers, 404);
      return jsonResponse(await withLive(env, data).catch(() => data), headers);
    }
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, headers, 405);
    }

    const url = new URL(request.url);
    const force = url.searchParams.get("force") === "1";

    const entry = await readCache(env);

    // gameStates, averages and scoreLines are for the next build, not for the page.
    const publicView = ({ gameStates, averages, scoreLines, ...rest }) => rest;

    // The live cache knows which week is live; a week before it is history.
    const week = parseInt(url.searchParams.get("week"), 10);
    const liveWeek = entry?.data?.liveWeek || entry?.data?.week;
    if (week >= 1 && liveWeek && week < liveWeek) {
      try {
        const past = await pastWeekDashboard(env, week);
        return jsonResponse(publicView(past), headers);
      } catch (err) {
        return jsonResponse({ error: String(err) }, headers, 502);
      }
    }

    // An ESPN hiccup or bad credentials serves the stale cache, with an
    // `error` field, rather than nothing.
    try {
      const { data, cacheHit, error } = await liveDashboard(env, ctx, entry, force);
      return jsonResponse({ ...publicView(data), cacheHit, ...(error ? { error } : {}) }, headers);
    } catch (err) {
      return jsonResponse({ error: String(err) }, headers, 502);
    }
  },

  // Cloudflare Cron Trigger (see wrangler.toml [triggers]). The cadence
  // varies by day/time (off midweek, hourly on a game day, every minute
  // during an actual game window) -- see the crons list in wrangler.toml.
  // The parlay grades and keeps live scores here on even minutes when a
  // leg's game is near (parlayData.js tickDue).
  //
  // The same run also saves a projected-median snapshot (medianHistory.js),
  // which is what gives that chart its 10-minutes-in-a-game, hourly-
  // otherwise cadence. It reuses the cached dashboard when a visitor just
  // refreshed it and otherwise builds its own and caches it, so the next
  // visitor gets it for free. The same build is what the notifications are
  // checked against (push.js), and what the Feed's score changes are read
  // from (scoreFeed.js).
  //
  // Game windows fire every minute so the Feed sees each score change on
  // its own even with nobody on the dashboard. The parlay refresh and the
  // median snapshot keep their 10-minute pace: they run only on a run whose
  // minute ends in 0 (every hourly run does).
  async scheduled(event, env, ctx) {
    const at = new Date(event.scheduledTime || Date.now());
    const tenth = at.getUTCMinutes() % 10 === 0;
    // Daily site health check (healthCheck.js): the 13:00 UTC run, on days a cron fires then.
    if (at.getUTCHours() === 13 && at.getUTCMinutes() === 0) {
      ctx.waitUntil(runHealthCheck(env).catch((err) => console.error("Health check failed:", err)));
    }
    const [parlay, median] = await Promise.allSettled([
      // The parlay (parlayData.js, audit X #26): every other minute while a
      // leg's game is on or waiting to be graded; nothing the rest of the time.
      at.getUTCMinutes() % 2 === 0 ? runParlay(env) : { status: 204 },
      (async () => {
        const entry = await readCache(env);
        const now = Math.floor(Date.now() / 1000);
        let dashboard = entry?.data;
        let feed = null;
        if (!entry || now - entry.fetchedAt >= COOLDOWN_SECONDS) {
          dashboard = await buildDashboard(env, entry?.data);
          await writeCache(env, now, dashboard, entry);
          feed = recordScoreEvents(env, entry?.data, dashboard).catch((err) => console.error("Feed write failed:", err));
        }
        const [snap, push, legs] = await Promise.allSettled([
          tenth ? recordMedianSnapshot(env, dashboard) : null,
          checkPushEvents(env, dashboard),
          checkLegReminders(env),
          // Thursday 5 PM: the final Hard Rock odds check on the week's legs (legs.js).
          autoLock(env, at).catch((err) => console.error("Auto lock failed:", err && err.stack || err)),
          checkSantaReminder(env),
          checkSantaHype(env),
          checkSantaRoast(env),
          checkSantaDeadlines(env),
          sendScheduledPushes(env),
          checkIdiot(env, dashboard, (w) => pastWeekDashboard(env, w)),
          // The weekly Sacko from the finished week's scores (parlayData.js).
          finishedWeek(env, dashboard, (w) => pastWeekDashboard(env, w)).then((fin) => checkSacko(env, fin))
            .catch((err) => console.error("Sacko check failed:", err)),
          settleBets(env, dashboard, (w) => pastWeekDashboard(env, w)),
          feed,
        ]);
        if (push.status === "rejected") console.error("Push check failed:", push.reason);
        if (legs.status === "rejected") console.error("Leg reminder check failed:", legs.reason);
        if (snap.status === "rejected") throw snap.reason;
      })(),
    ]);
    if (parlay.status === "rejected") console.error("Parlay run failed:", parlay.reason && parlay.reason.stack || parlay.reason);
    if (median.status === "rejected") console.error("Median snapshot failed:", median.reason);
  },
};
