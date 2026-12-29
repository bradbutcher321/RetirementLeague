/**
 * "Connect ESPN" for the iPhone app: signs someone in with their ESPN login
 * and finds every fantasy football league they're in.
 *
 * The app shows ESPN's own login page and sends the two cookies it leaves:
 *   - SWID, the person's ESPN account id. NOT a secret: ESPN lists every
 *     member's id in public league data, so it proves nothing by itself.
 *   - espn_s2, the secret. ESPN ignores a wrong one and still answers with
 *     the public version of a fan's page, so "ESPN answered 200" and "the
 *     leagues came back" prove nothing either.
 * The proof is that the fan's private profile (their email) comes back: ESPN
 * leaves it out unless espn_s2 is real. The email is looked at, never kept.
 * Neither cookie is stored or logged.
 *
 * Checked with two real accounts on 2026-12-29: each one's espn_s2 with the
 * other's SWID comes back without the email, both ways round.
 *
 * OFF unless the var ESPN_LOGIN is "on" (nothing uses it until the app does).
 *
 * POST /app/connect/espn { espnS2, swid }
 *        -> { token, account, main, leagues }
 * GET  /app/me       Authorization: Bearer <token> -> { account, main, leagues }
 * POST /app/signout  Authorization: Bearer <token>
 *
 * `main` is this league's manager ({ manager, commissioner }), or null for
 * anyone else. Only then does the same token also go in auth_sessions, which
 * is what sessionManager() reads: so parlays, side bets, Secret Santa and the
 * rest open for this league's managers and stay closed to everyone else,
 * with no check of their own to forget.
 *
 * Tables: migrations/analytics_013_app_accounts.sql
 */
import { sessionManager } from "./auth.js";
import { buildManagerNames } from "./managerNames.js";
import { isCommissioner } from "./roles.js";

const FAN = "https://fan.api.espn.com/apis/v2/fans/";
const LEAGUES = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/";
const MAX_FAILS = 10;
const LOCK_SECONDS = 3600;

const enc = new TextEncoder();
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bearer = (request) => (request.headers.get("Authorization") || "").match(/^Bearer\s+([A-Za-z0-9_-]{20,})$/)?.[1] || "";

/** The football leagues on a fan's page, one row per team. */
export function fanLeagues(fan) {
  const out = [];
  for (const p of fan.preferences || []) {
    const e = p.metaData && p.metaData.entry;
    const g = e && e.groups && e.groups[0];
    if (!g || e.abbrev !== "FFL" || !g.groupId || !e.entryId) continue;
    out.push({
      provider: "espn",
      leagueId: String(g.groupId),
      season: Number(e.seasonId),
      name: String(g.groupName || "").slice(0, 80),
      teamId: String(e.entryId),
      teamName: String((e.entryMetadata && e.entryMetadata.teamName) || "").slice(0, 80),
    });
  }
  return out;
}

/** The fan's page if espn_s2 really is this account's, else null. */
async function provenFan(espnS2, swid) {
  const res = await fetch(`${FAN}${encodeURIComponent(swid)}?displayHiddenPrefs=true&context=fantasy&useCookieAuth=true&source=fantasyapp-ios`, {
    headers: { Cookie: `espn_s2=${espnS2}; SWID=${swid}`, Accept: "application/json" },
  });
  if (res.status >= 500) throw new Error(`ESPN fan request failed (${res.status})`);
  if (!res.ok) return null;
  const fan = await res.json();
  if (String(fan.id || "").toUpperCase() !== swid) return null;
  return fan.profile && fan.profile.email ? fan : null;
}

/** This league's name for whoever owns a team in it now, or null. */
async function mainManager(env, swid) {
  const res = await fetch(`${LEAGUES}${env.ESPN_YEAR}/segments/0/leagues/${env.ESPN_LEAGUE_ID}?view=mTeam`, {
    headers: { Cookie: `espn_s2=${env.ESPN_S2}; SWID=${env.ESPN_SWID}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`ESPN league request failed (${res.status})`);
  const data = await res.json();
  const members = new Map((data.members || []).map((m) => [m.id, m]));
  const names = buildManagerNames((data.teams || []).map((t) => ({ teamId: t.id, owners: (t.owners || []).map((o) => members.get(o)).filter(Boolean) })));
  const team = (data.teams || []).find((t) => (t.owners || []).some((o) => String(o).toUpperCase() === swid));
  if (!team) return null;
  const known = await env.DB.prepare("SELECT manager FROM auth_managers WHERE manager = ?1").bind(names.get(team.id)).first();
  if (!known) console.error("Connect ESPN: no auth_managers row for team", team.id);
  return known ? known.manager : null;
}

async function describe(env, account, manager) {
  const { results } = await env.DB.prepare(
    "SELECT provider, league_id AS leagueId, season, name, team_id AS teamId, team_name AS teamName FROM app_memberships WHERE account_id = ?1 ORDER BY season DESC, name"
  ).bind(account.id).all();
  return {
    account: { id: account.id, name: account.name },
    main: manager ? { manager, commissioner: await isCommissioner(env, manager) } : null,
    leagues: results.map((l) => ({ ...l, main: l.provider === "espn" && l.leagueId === String(env.ESPN_LEAGUE_ID) })),
  };
}

async function connect(request, env) {
  if (env.ESPN_LOGIN !== "on") return { status: 503, body: { error: "not_open" } };
  const body = await request.json().catch(() => null);
  const espnS2 = String((body && body.espnS2) || "");
  const swid = String((body && body.swid) || "").toUpperCase();
  // Both go into a Cookie header, so nothing that could end or add a cookie.
  if (!/^[A-Za-z0-9%+/=_.-]{40,2000}$/.test(espnS2) || !/^\{[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}\}$/.test(swid)) {
    return { status: 400, body: { error: "bad_cookies" } };
  }
  const failKey = `espnlogin:fails:${request.headers.get("CF-Connecting-IP") || "unknown"}`;
  const fails = Number(await env.COOLDOWN_KV.get(failKey)) || 0;
  if (fails >= MAX_FAILS) return { status: 429, body: { error: "locked" } };

  const fan = await provenFan(espnS2, swid);
  if (!fan) {
    await env.COOLDOWN_KV.put(failKey, String(fails + 1), { expirationTtl: LOCK_SECONDS });
    return { status: 403, body: { error: "not_proven" } };
  }

  const manager = await mainManager(env, swid);
  const now = Date.now();
  const name = String(fan.profile.firstName || "").slice(0, 40);
  const account = await env.DB.prepare(
    `INSERT INTO app_accounts (id, espn_swid, name, created) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(espn_swid) DO UPDATE SET name = excluded.name RETURNING id, name`
  ).bind(crypto.randomUUID(), swid, name, now).first();

  const token = newToken();
  const hash = await sha256(token);
  const writes = [
    env.DB.prepare("INSERT INTO app_sessions (token_hash, account_id, created) VALUES (?1, ?2, ?3)").bind(hash, account.id, now),
    env.DB.prepare("DELETE FROM app_memberships WHERE account_id = ?1 AND provider = 'espn'").bind(account.id),
    ...fanLeagues(fan).map((l) => env.DB.prepare(
      `INSERT OR REPLACE INTO app_memberships (account_id, provider, league_id, season, name, team_id, team_name)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
    ).bind(account.id, l.provider, l.leagueId, l.season, l.name, l.teamId, l.teamName)),
  ];
  if (manager) {
    writes.push(env.DB.prepare("INSERT INTO auth_sessions (token_hash, manager, kind, created, seen) VALUES (?1, ?2, 'app', ?3, ?3)").bind(hash, manager, now));
  }
  await env.DB.batch(writes);
  return { status: 200, body: { token, ...(await describe(env, account, manager)) } };
}

async function me(request, env) {
  const token = bearer(request);
  const account = token && await env.DB.prepare(
    "SELECT a.id, a.name FROM app_sessions s JOIN app_accounts a ON a.id = s.account_id WHERE s.token_hash = ?1"
  ).bind(await sha256(token)).first();
  if (!account) return { status: 401, body: { error: "signed_out" } };
  const s = await sessionManager(request, env);
  return { status: 200, body: await describe(env, account, s && s.manager) };
}

async function signout(request, env) {
  const token = bearer(request);
  if (token) {
    const hash = await sha256(token);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM app_sessions WHERE token_hash = ?1").bind(hash),
      env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash = ?1").bind(hash),
    ]);
  }
  return { status: 200, body: { ok: true } };
}

export const APP_ROUTES = {
  "/app/connect/espn": ["POST", connect],
  "/app/me": ["GET", me],
  "/app/signout": ["POST", signout],
};
