// What the alerts say and when (src/push.js, src/santa.js). Needs nothing installed:
//   cd worker; node --test
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { checkBigPlays, checkWrapped, currentEvents } from "../src/push.js";
import RecordWatch from "../../docs/record-watch.js";
import { SANTA_ROUTES } from "../src/santa.js";

/** Cloudflare's D1, near enough, over a database in memory. */
function d1(schema) {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const stmt = (sql, args = []) => {
    // node wants ?1 ?2 given by number, as D1 does.
    return { bind: (...a) => stmt(sql, a), first: async () => db.prepare(sql).get(...args) || null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; } };
  };
  return { prepare: (sql) => stmt(sql), batch: async (list) => { for (const s of list) await s.run(); }, db };
}
const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

const NAMES = ["Ben", "Brad", "Chad", "Collin", "Flanders", "Jared", "Jeff", "Joe G", "Joe K", "Jon", "Kris", "TJ"];
/** A week as dashboard.js gives it: `s` is each manager's score, `left` who still has someone to play. */
function week(n, s, left = {}, over = {}) {
  const pairs = NAMES.reduce((a, m, i) => (i % 2 ? a : [...a, [m, NAMES[i + 1]]]), []);
  return { week: n, regularSeasonWeeks: 14, finalWeek: 17, medianStatusKnown: true, teams: NAMES.map((m) => ({ manager: m, current: s[m], remaining: left[m] || 0, inPlay: 0 })),
    matchups: pairs.map(([a, h]) => ({ awayManager: a, homeManager: h, awayScore: s[a], homeScore: s[h], awayRemaining: left[a] || 0, homeRemaining: left[h] || 0, awayInPlay: 0, homeInPlay: 0, awayPlayers: [], homePlayers: [], ...(n > 14 ? { bracket: "Cons" } : {}) })), ...over };
}
const scores = Object.fromEntries(NAMES.map((m, i) => [m, 80 + i * 5]));
const of = (list, pref) => list.filter((e) => e.pref === pref);

test("a median win is only clinched in the regular season", () => {
  const left = { Ben: 1 };
  assert.equal(of(currentEvents(2026, week(14, scores, left), null, null, null), "median").length, 5);
  for (const n of [15, 16, 17]) assert.equal(of(currentEvents(2026, week(n, scores, left), null, null, null), "median").length, 0);
});

test("the recap names everyone tied, and nobody a Sacko in the playoffs", () => {
  const said = (n, s) => of(currentEvents(2026, week(n, s), null, null, null), "recap")[0].message.body;
  assert.equal(said(14, scores), "Top score TJ 135.00. Sacko Ben 80.00.");
  assert.equal(said(14, { ...scores, Kris: 135, Brad: 80 }), "Top score Kris and TJ 135.00. Sacko Ben and Brad 80.00.");
  assert.equal(said(17, scores), "Top score TJ 135.00.");
});

const key = (n) => `made-up-sign-in-for-${n.replace(" ", "-")}`, sha = (n) => createHash("sha256").update(key(n)).digest("hex");
/** A server with Secret Santa under way: the loop is made up, in NAMES' order. */
function santaEnv(set = {}) {
  const DB = d1(schema), put = (k, v) => DB.db.prepare("INSERT OR REPLACE INTO site_settings (k, v, updated) VALUES (?, ?, 0)").run(k, JSON.stringify(v));
  put("santa_draw", { chain: NAMES, at: 1 }); put("santa_start", { at: 2, crew: NAMES }); put("santa", { eventAt: Date.parse("2027-01-02T18:00:00-05:00"), place: "Jon's house", ...set });
  for (const n of NAMES) DB.db.prepare("INSERT INTO auth_sessions (token_hash, manager, kind, created, seen) VALUES (?, ?, 'app', ?, ?)").run(sha(n), n, Date.now(), Date.now());
  const sent = [], kv = new Map(), waits = [];
  const env = { DB, VAPID_PRIVATE_JWK: "x", COOLDOWN_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v) },
    APP: { message: async (m, to) => { sent.push({ ...m, to: to && [...to].sort() }); return { devices: to ? to.length : 12, sent: 0 }; }, managers: async () => NAMES.filter((n) => n !== "Ben" && n !== "Chad") } };
  const post = async (who, body, path = "/santa/admin") => { const r = await SANTA_ROUTES[path].POST(new Request("https://x" + path, { method: "POST", headers: { Authorization: `Bearer ${key(who)}` }, body: JSON.stringify(body) }), env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits.splice(0)); return r; };
  return { env, sent, post };
}

test("Unwrap night: everyone hears it start, then each Santa one gift ahead, once", async () => {
  const { sent, post } = santaEnv(), low = NAMES.map((n) => n.toLowerCase());
  await post("Jon", { action: "host", step: 0 });
  assert.deepEqual(sent.map((m) => [m.tag, m.body, m.to]), [["santa-live", "Follow along on your phone.", low.slice(1).sort()], ["santa-live", "You're up first. Get the shirt you're giving.", ["ben"]]]);
  // Nothing at the vote: a buzz then would tell Brad who had him.
  sent.length = 0;
  await post("Jon", { action: "host", step: 0 });
  assert.equal(sent.length, 0);
  await post("Jon", { action: "host", step: 1 });
  assert.deepEqual(sent.map((m) => [m.title, m.to]), [["You're up next", ["brad"]]]);
  for (const step of [2, 1, 2, 3]) await post("Jon", { action: "host", step });
  assert.equal(sent.length, 1);
  await post("Jon", { action: "host", step: 4 });
  assert.deepEqual(sent[1].to, ["chad"]);
  for (let step = 5; step < 36; step++) await post("Brad", { action: "host", step });
  assert.deepEqual(sent.map((m) => m.to[0]), low.slice(1)); // nobody twice, and not Ben again at the end
  // Every one of them went out no sooner than the screens named them.
  assert.ok(sent.every((m) => !NAMES.some((n) => m.body.includes(n))));
});

test("called off by mistake: the real start is still heard", async () => {
  const { sent, post } = santaEnv();
  await post("Jon", { action: "host", step: 1 }); await post("Jon", { action: "host", on: false });
  sent.length = 0;
  await post("Jon", { action: "host", step: 0 }); await post("Jon", { action: "host", step: 1 });
  assert.deepEqual(sent.map((m) => m.tag), ["santa-live", "santa-live", "santa-next"]);
});

test("asking about Unwrap night: only those who haven't answered, once an hour, commissioners only", async () => {
  const { sent, post } = santaEnv();
  await post("Brad", { going: true }, "/santa/rsvp"); await post("Kris", { going: false }, "/santa/rsvp");
  assert.equal((await post("Kris", { action: "rsvp" })).status, 403);
  const r = await post("Jon", { action: "rsvp" }), rest = NAMES.filter((n) => n !== "Brad" && n !== "Kris");
  assert.deepEqual(r.body, { ok: true, asked: rest, unreached: ["Ben", "Chad"] });
  assert.deepEqual(sent.map((m) => [m.body, m.to]), [["Saturday, 6:00 PM at Jon's house. Say you're in, or that you can't make it.", rest.map((n) => n.toLowerCase())]]);
  assert.equal((await post("Jon", { action: "rsvp" })).body.error, "asked_already");
  assert.equal(sent.length, 1);
});

test("records: the five best ever as well, with everyone tied, and consolation games only for highs", () => {
  const g = (year, week, p1, s1, p2, s2, type = "Reg") => ({ year, week, type, p1, p2, s1, s2, winner: s1 > s2 ? p1 : p2 });
  const past = [g(2019, 1, "Kris", 170, "TJ", 90), g(2020, 2, "Jon", 165, "TJ", 90), g(2020, 3, "Brad", 160, "Jeff", 91), g(2021, 4, "Ben", 150, "Jeff", 92), g(2021, 5, "Chad", 150, "Jeff", 93), g(2022, 6, "Joe K", 149, "Jeff", 60)];
  const book = RecordWatch.build(past, null);
  const run = (s, over = {}) => of(currentEvents(2026, week(14, { ...Object.fromEntries(NAMES.map((n) => [n, 100])), ...s }, {}, over), null, book, null), "record").filter((e) => /teamHi/.test(e.key)).map((e) => [e.key.replace("record:2026:14:teamHi:", ""), e.message.title, e.message.body]);
  assert.deepEqual(run({ Kris: 162 }), [["Kris:top", "3rd highest score ever", "Kris scored 162.00. Record 170.00 · Kris 2019 Week 1."]]);
  assert.deepEqual(run({ Kris: 150 }), [["Kris:top", "Tied for the 4th highest score ever", "Kris scored 150.00, the same as Ben 2021 Week 4 and Chad 2021 Week 5. Record 170.00 · Kris 2019 Week 1."]]);
  assert.deepEqual(run({ Kris: 170 }), [["Kris:top", "Tied for the highest score ever", "Kris scored 170.00, the same as Kris 2019 Week 1."]]);
  // Two in one week, one of them the other's opponent: both ranks count both.
  assert.deepEqual(run({ Kris: 171.2, TJ: 172 }).map((x) => x.slice(0, 2)).sort(), [["Kris:top", "2nd highest score ever"], ["TJ", "New league scoring record"]]);
});

test("a record is told while they're still playing, and once more if it goes on to break it", () => {
  const book = RecordWatch.build([{ year: 2019, week: 1, type: "Reg", p1: "Kris", p2: "TJ", s1: 170, s2: 90, winner: "Kris" }], null), s = { ...Object.fromEntries(NAMES.map((n) => [n, 50])), Kris: 120 };
  const e = of(currentEvents(2026, week(14, s, { Kris: 1 }), null, book, null), "record").filter((x) => /teamHi:Kris/.test(x.key));
  assert.deepEqual(e.map((x) => [x.message.title, x.message.body, x.unless]), [["2nd highest score ever", "Kris is at 120.00 and still playing. Record 170.00 · Kris 2019 Week 1.", "record:2026:14:teamHi:Kris"]]);
  assert.deepEqual(of(currentEvents(2026, week(14, { ...s, Kris: 171 }, { Kris: 1 }), null, book, null), "record").filter((x) => /teamHi:Kris/.test(x.key)).map((x) => x.key), ["record:2026:14:teamHi:Kris"]);
});

test("a consolation game never makes a low", () => {
  const book = RecordWatch.build([{ year: 2019, week: 1, type: "Reg", p1: "Kris", p2: "TJ", s1: 170, s2: 90, winner: "Kris" }], null);
  const keys = of(currentEvents(2026, week(17, { ...scores, Ben: 20 }), null, book, null), "record").map((e) => e.key.split(":")[3]);
  assert.ok(keys.length && keys.every((k) => ["teamHi", "lossHi"].includes(k)), keys.join());
});

const feedSchema = `CREATE TABLE score_events (id INTEGER PRIMARY KEY, season, week, ts, player_id, manager, player, pos, prev, total, delta, stats, prev_stats, team, opp, kind)`;
test("big plays: touchdowns and 5 or more, once each, never a correction or a shutout's opening points", async () => {
  const HISTORY_DB = d1(feedSchema), DB = d1(schema), sent = [], now = Date.parse("2027-01-03T19:00:00Z"), kick = "2027-01-03T18:00Z";
  const env = { ESPN_YEAR: "2026", HISTORY_DB, DB, APP: { plays: async (x) => void sent.push(...x.plays.map((p) => [p.n, p.m, p.opp, p.d])) } };
  const d = week(17, scores), row = (pid, m, n, pos, total, delta, s, ps, over = {}) => HISTORY_DB.db.prepare("INSERT INTO score_events (season, week, ts, player_id, manager, player, pos, total, delta, stats, prev_stats, kind) VALUES (2026, 17, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(over.ts || now - 1000, pid, m, n, pos, total, delta, JSON.stringify(s), JSON.stringify(ps), over.kind || null);
  d.matchups[0].awayPlayers = [{ id: 1, game: { date: kick } }, { id: 7, game: { date: "2027-01-03T10:00Z" } }];
  row(1, "Ben", "Touchdown", "RB", 8, 3, { 25: 1 }, {}); row(2, "Brad", "Long one", "WR", 9, 5.2, { 42: 52 }, {}); row(3, "Brad", "Short", "WR", 4, 4.9, { 42: 49 }, {});
  row(-16004, "Kris", "Shutout D/ST", "D/ST", 10, 10, { 120: 0 }, {}); row(5, "TJ", "Old", "RB", 20, 20, { 25: 1 }, {}, { ts: now - 3600e3 }); row(7, "Ben", "Corrected", "RB", 20, 6, { 25: 1 }, {});
  row(0, "Brad", "Lineup change", "", 0, 9, {}, {}, { kind: "proj" }); row(9, "Brad", "Taken back", "WR", 2, -6, {}, { 43: 1 });
  await checkBigPlays(env, d, now); await checkBigPlays(env, d, now);
  assert.deepEqual(sent, [["Touchdown", "Ben", "Brad", 3], ["Long one", "Brad", "Ben", 5.2]]);
  // His touchdown comes off, then goes back on: no news. The next one is.
  sent.length = 0;
  row(1, "Ben", "Touchdown", "RB", 5, -3, {}, { 25: 1 }); row(1, "Ben", "Touchdown", "RB", 8, 3, { 25: 1 }, {}); row(1, "Ben", "Touchdown", "RB", 14, 6, { 25: 2 }, { 25: 1 });
  await checkBigPlays(env, d, now);
  assert.deepEqual(sent, [["Touchdown", "Ben", "Brad", 6]]);
});

test("Wrapped: once, by day, after the title game is in the site's files", async () => {
  const DB = d1(schema), sent = [], env = { ESPN_YEAR: "2026", DB, VAPID_PRIVATE_JWK: "x", APP: { events: async (e) => void sent.push(...e) } }, was = globalThis.fetch, clock = Date.now;
  let winner = "In Progress", t = clock();
  // league.json is kept ten minutes, so each look is an hour on.
  Date.now = () => (t += 3600e3);
  globalThis.fetch = async () => Response.json({ games: [[2025, 17, "Champ", "Kris", "TJ", 100, 90, "Kris"], [2026, 17, "Champ", "Brad", "Jon", 120, 110, winner]] });
  try {
    const at = (iso, n = 17, left) => checkWrapped(env, week(n, scores, left), new Date(iso));
    assert.equal(await at("2027-01-05T15:00:00Z"), false);
    winner = "Brad";
    assert.equal(await at("2027-01-05T08:00:00Z"), false); // 3 AM Eastern
    assert.equal(await at("2027-01-05T15:00:00Z", 14), false);
    assert.equal(await at("2027-01-04T15:00:00Z", 17, { Kris: 1 }), false);
    assert.equal(await at("2027-01-05T15:00:00Z", 18, { Kris: 9 }), true); // ESPN already on to week 18
    assert.equal(await at("2027-01-05T16:00:00Z"), false);
    assert.equal(sent.length, 12);
    assert.deepEqual(sent.find((e) => e.to === "Joe G").message.url, "wrapped.html?m=Joe%20G&year=2026");
  } finally { globalThis.fetch = was; Date.now = clock; }
});
