/**
 * Hard Rock Bet Florida's own lines, read the way its website reads them
 * logged out: no account, no key, no monthly allowance. (The Odds API's free
 * plan, which this replaces, ran out of credits mid-month.)
 *
 *   - a league's games:    GET  /java-graphql/competitions/{id}/events
 *   - their main lines:    the site's websocket, which answers a list of game
 *                          ids with each game's money line, spread and total
 *                          (asking REST for the same is 1.5 MB of alternates)
 *   - one game in full:    GET  /java-graphql/events/{id}?includeMarkets=true
 *                          &marketTypes=...  (alternate lines, player bets)
 *   - prices:              every selection carries a rootIdx, a step on the
 *                          book's 144-step price ladder (getRootLadder). The
 *                          steps between -200 and +200 are all fives.
 *
 * Everything comes back in the shape the board already used:
 *   event  { id, at, home, away, markets: [{ key, outcomes }] }
 *   outcome { name, price, point?, description? }   (description = the player)
 * with The Odds API's market keys (h2h, spreads, alternate_spreads, totals,
 * alternate_totals, spreads_h1, player_*), so legs.js prices a leg the same
 * way from either.
 */
import { cached } from "./cache.js";

const API = "https://api.hardrocksportsbook.com";
const WS = "wss://api.hardrocksportsbook.com/graphql-ws";
const Q = "channel=FLORIDA_ONLINE&segment=fl&region=us&language=enus";
const LOGIN = { SportsbookLoginRequest: { application: "sportsbook", channel: "FLORIDA_ONLINE", locale: "enus-us-x-fl" } };

// The board's sports: Hard Rock's sport code, its competition ids, and the
// market types of the three main lines. Soccer's winner is three-way.
const MAIN = { ml: "FTOT:ML", sp: "FTOT:SPRD", ou: "FTOT:OU" };
export const HR_SPORTS = {
  NFL: { code: "AMERICAN_FOOTBALL", comps: ["2295257447167426824"], ...MAIN },
  NCAAF: { code: "AMERICAN_FOOTBALL", comps: ["700696001136984066"], ...MAIN },
  NBA: { code: "BASKETBALL", comps: ["7594438161586061565"], ...MAIN },
  NCAAM: { code: "BASKETBALL", comps: ["691032891339243522"], ...MAIN },
  NHL: { code: "ICE_HOCKEY", comps: ["691036012789334019"], ...MAIN },
  MLB: { code: "BASEBALL", comps: ["2899138833758814469"], ml: "FTEI:ML", sp: "FTEI:SPRD", ou: "FTEI:OU" },
  // Premier League, Champions League, La Liga, Bundesliga, Serie A. (MLS has
  // no id to read in its off-season; add it here when its games are back.)
  Futbol: { code: "SOCCER", comps: ["8214517063054262534", "336901293924417784", "1916690381013778691", "5060202920918384902", "7840846839937761530"],
    ml: "FT:AXB", sp: "FT:SPRD", ou: "FT:OU" },
};

// A bet type's market types (after the sport code) and the key its prices
// come back under. Player bets with several lines per player come as one
// "MULTILINE" market each; some games carry the single-line one instead.
const BET_MARKETS = {
  "1st Half Spread": { key: "spreads_h1", types: ["P:SPRD"], period: "H1" },
  "Anytime TD": { key: "player_anytime_td", types: ["FT:PROPATD", "FT:ALTPROPTTD2", "FT:ALTPROPTTD3"] },
  "Receiving Yards": { key: "player_reception_yds", types: ["FT:PROPRCYDSMULTILINE", "FT:PROPRCYDS"] },
  "Total Yards": { key: "player_rush_reception_yds", types: ["FT:PROPRSPRCYDSMULTILINE", "FT:PROPRSPRCYDS"] },
  Receptions: { key: "player_receptions", types: ["FT:PROPRECMULTILINE", "FT:PROPREC"] },
  "Passing Yards": { key: "player_pass_yds", types: ["FT:PROPPSYDSMULTILINE", "FT:PROPPSYDS"] },
  "Passing TD": { key: "player_pass_tds", types: ["FT:PROPPSTDMULTILINE", "FT:PROPPSTD"] },
  Interceptions: { key: "player_pass_interceptions", types: ["FT:PROPINTMULTILINE", "FT:PROPINT"] },
  "Player Points": { key: "player_points", types: ["FT:PROPPTSMULTILINE", "FT:PROPPTS"] },
  "Home Runs": { key: "batter_home_runs", types: ["FT:PROPHRMULTILINE", "FT:PROPHR"] },
};
const GAME_LINES = ["Money Line", "Spread", "Alt Spread", "Total Points", "Total Goals", "Total Rounds"];
export const hrBet = (bet) => GAME_LINES.includes(bet) || !!BET_MARKETS[bet];
/** The key a player bet's prices come back under, or null. */
export const propKeyFor = (bet) => (BET_MARKETS[bet] && bet !== "1st Half Spread" ? BET_MARKETS[bet].key : null);

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Hard Rock ${res.status}`);
  return res.json();
}

/** The price ladder: American odds by rootIdx. It rarely changes; kept a day. */
export function ladder(env) {
  return cached(env, "hr:ladder", 24 * 3600, async () => {
    const d = await getJson(`${API}/sportsbook/v1/api/getRootLadder`);
    const out = [];
    for (const r of d.PriceAdjustmentDetailsResponse.rootLadder) out[r.rootIndex] = Number(r.moneyline);
    if (out.length < 100) throw new Error("Hard Rock ladder");
    return out;
  });
}

/** A sport's games still to come: [{ id, at, away, home }]. Hard Rock names
 * a game "A vs B"; which of the two is at home it doesn't say, and nothing
 * here needs it (teams are matched by name). */
export async function listEvents(sport) {
  const cfg = HR_SPORTS[sport];
  if (!cfg) return [];
  const lists = await Promise.all(cfg.comps.map((id) => getJson(`${API}/java-graphql/competitions/${id}/events?${Q}`).then((d) => d.data || [], (err) => { console.error("Hard Rock list:", sport, id, String(err)); return null; })));
  if (lists.every((l) => l === null)) throw new Error("Hard Rock list");
  const out = [];
  for (const e of lists.filter(Boolean).flat()) {
    const names = String(e.name || "").split(/\s+(?:vs\.?|@)\s+/i);
    if (e.outright || e.inplay || e.displayed === false || names.length !== 2) continue;
    out.push({ id: String(e.id), at: Number(e.eventTime), away: names[0].trim(), home: names[1].trim() });
  }
  return out;
}

/** The websocket's answer for a list of game ids: each game with the market
 * types asked for, main lines only. Resolves with what arrived by the time
 * the book says it is done (or `ms` runs out). */
function wsEvents(ids, types, ms = 9000) {
  return new Promise((resolve, reject) => {
    const got = [];
    let ws, asked = false, timer = null;
    const finish = (err) => {
      clearTimeout(timer);
      try { ws.close(); } catch { /* already shut */ }
      if (got.length || !err) resolve(got); else reject(err);
    };
    try { ws = new WebSocket(WS); } catch (err) { reject(err); return; }
    timer = setTimeout(() => finish(new Error("Hard Rock websocket timed out")), ms);
    ws.addEventListener("open", () => ws.send(JSON.stringify(LOGIN)));
    ws.addEventListener("error", () => finish(new Error("Hard Rock websocket")));
    ws.addEventListener("close", () => finish(new Error("Hard Rock websocket closed")));
    ws.addEventListener("message", (m) => {
      let d = null;
      try { d = JSON.parse(typeof m.data === "string" ? m.data : ""); } catch { return; }
      if (!asked) {
        asked = true;
        ws.send(JSON.stringify({ SubscriptionRequest: { subscribe: { ids, descendants: true, mostBalancedMarkets: true, marketTypes: types } } }));
        return;
      }
      const r = d && d.SubscriptionResponse;
      if (r && r.data && r.data.markets) got.push(r.data);
      else if (r && r.subscriptions) finish(null);
    });
  });
}

// ---------- Hard Rock's markets -> the board's ----------
const dec = (a) => (a > 0 ? a / 100 + 1 : 100 / -a + 1);
const tail = (name) => { const m = /\s([+-]?\d+(?:\.\d+)?)$/.exec(name || ""); return m ? Number(m[1]) : null; };
const open = (m) => m.displayed !== false && (!m.state || m.state === "OPEN");
/** A selection's American price, or null when it isn't on offer. */
function priceOf(lad, s) {
  if (!s || s.displayed === false || (s.state && s.state !== "ACTIVE") || !(s.rootIdx >= 0)) return null;
  const v = lad[s.rootIdx];
  return Number.isFinite(v) ? v : null;
}
/** How lopsided a two-way market is: its main line is the least lopsided. */
const gap = (outs) => (outs.length === 2 && outs.every((o) => o.price != null) ? Math.abs(dec(outs[0].price) - dec(outs[1].price)) : 1e9);

/** One event's raw markets as [{ key, outcomes }]. `cfg` is the sport's row
 * in HR_SPORTS; `bets` adds the bet types whose markets were asked for. */
export function toMarkets(raw, cfg, lad, bets = []) {
  const type = (t) => `${cfg.code}:${t}`;
  const of = (t, period) => (raw || []).filter((m) => m.type === type(t) && open(m) && (!period || m.period === period));
  const out = [];

  const ml = of(cfg.ml)[0];
  if (ml) {
    const outcomes = ml.selections.map((s) => ({ name: s.type === "X" ? "Draw" : s.name, price: priceOf(lad, s) })).filter((o) => o.price != null);
    if (outcomes.length >= 2) out.push({ key: "h2h", outcomes });
  }
  // A spread or a total: the main line under `key`, every line under `alt`.
  const twoWay = (list, key, alt, name) => {
    const all = list.map((m) => m.selections.map((s) => ({ name: name(s), price: priceOf(lad, s), point: tail(s.name) })).filter((o) => o.price != null && o.point != null))
      .filter((outs) => outs.length === 2).sort((a, b) => gap(a) - gap(b));
    if (!all.length) return;
    if (key) out.push({ key, outcomes: all[0] });
    out.push({ key: alt, outcomes: all.flat() });
  };
  const team = (s) => String(s.name).replace(/\s[+-]?\d+(?:\.\d+)?$/, "");
  const side = (s) => (/^under/i.test(s.type || s.name) ? "Under" : "Over");
  twoWay(of(cfg.sp), "spreads", "alternate_spreads", team);
  twoWay(of(cfg.ou), "totals", "alternate_totals", side);

  for (const bet of bets) {
    const b = BET_MARKETS[bet];
    if (!b) continue;
    if (bet === "1st Half Spread") { twoWay(b.types.flatMap((t) => of(t, b.period)), null, b.key, team); continue; }
    // A player bet: each player's lines, the main one (closest prices) first.
    const by = new Map();   // player -> point -> { Over, Under }
    const tds = { 2: [], 3: [] };
    for (const t of b.types) for (const m of of(t)) {
      const player = String(m.name || "").split(" - ")[0].trim();
      if (!player) continue;
      const n = /ALTPROPTTD(\d)$/.exec(t);
      for (const s of m.selections) {
        const price = priceOf(lad, s), point = tail(s.name) ?? tail(` ${String(m.subtype || "").split("#")[1] || ""}`);
        if (price == null || point == null) continue;
        if (n) { if (side(s) === "Over" && tds[n[1]]) tds[n[1]].push({ name: "Yes", description: player, price }); continue; }
        const lines = by.get(player) || by.set(player, new Map()).get(player);
        const row = lines.get(point) || lines.set(point, {}).get(point);
        row[side(s)] ??= price;
      }
    }
    const outcomes = [];
    for (const [player, lines] of by) {
      const rows = [...lines].map(([point, r]) => ({ point, r, g: r.Over != null && r.Under != null ? Math.abs(dec(r.Over) - dec(r.Under)) : 1e9 })).sort((x, y) => x.g - y.g);
      for (const { point, r } of rows) {
        if (bet === "Anytime TD") { if (r.Over != null) outcomes.push({ name: "Yes", description: player, price: r.Over }); continue; }
        for (const k of ["Over", "Under"]) if (r[k] != null) outcomes.push({ name: k, description: player, price: r[k], point });
      }
    }
    if (outcomes.length) out.push({ key: b.key, outcomes });
    for (const k of [2, 3]) if (tds[k].length) out.push({ key: `player_tds_${k}`, outcomes: tds[k] });
  }
  return out;
}

/** A sport's games between `from` and `to` (epoch ms) with their money line,
 * spread and total: [{ id, at, home, away, markets }]. A game Hard Rock
 * lists but hasn't priced yet comes back with no markets. */
export async function sportLines(env, sport, from, to) {
  const cfg = HR_SPORTS[sport];
  if (!cfg) return [];
  const now = Date.now();
  const [lad, all] = await Promise.all([ladder(env), listEvents(sport)]);
  const events = all.filter((e) => e.at > now && e.at >= from && e.at <= to).sort((a, b) => a.at - b.at);
  if (!events.length) return [];
  const raw = await wsEvents(events.map((e) => e.id), [cfg.ml, cfg.sp, cfg.ou].map((t) => `${cfg.code}:${t}`));
  const byId = new Map(raw.map((r) => [String(r.id), r]));
  return events.map((e) => {
    const r = byId.get(e.id);
    // The websocket names the two teams outright; the list's are split from "A vs B".
    const p = r && Array.isArray(r.participants) && r.participants.length === 2 ? r.participants.slice().sort((a, b) => a.position - b.position).map((x) => x.name) : null;
    return { ...e, ...(p ? { away: p[0], home: p[1] } : {}), markets: r ? toMarkets(r.markets, cfg, lad).filter((m) => !m.key.startsWith("alternate_")) : [] };
  });
}

/** One game's markets right now, for these bet types: its three main lines,
 * every alternate spread and total, and the player bets asked for. */
export async function eventMarkets(env, sport, id, bets = []) {
  const cfg = HR_SPORTS[sport];
  if (!cfg || !/^\d+$/.test(String(id))) throw new Error("bad_event");
  const types = [cfg.ml, cfg.sp, cfg.ou, ...bets.flatMap((b) => (BET_MARKETS[b] ? BET_MARKETS[b].types : []))];
  const [lad, ev] = await Promise.all([ladder(env),
    getJson(`${API}/java-graphql/events/${id}?${Q}&includeMarkets=true&marketTypes=${[...new Set(types)].map((t) => `${cfg.code}:${t}`).join(",")}`)]);
  if (ev.inplay) return [];
  return toMarkets(ev.markets, cfg, lad, bets);
}
