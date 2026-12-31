// What the alerts say and when (src/push.js, src/santa.js). Needs nothing installed:
//   cd worker; node --test
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { currentEvents } from "../src/push.js";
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
