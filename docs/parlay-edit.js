// Entering a leg, and a commissioner's Edit the week, on the Parlay page
// (parlay-results.html). Loaded after nav.js, page-common.js and
// parlay-note.js; the page draws the week itself and calls in here.
// This was the Parlay Legs page until 2026-12-29; parlay-legs.html now
// only sends old links along.
const ParlayEdit = (() => {
  let hooks = { board(){}, saved(){} };
  const ESPN = 'https://site.web.api.espn.com/apis/site/v2/sports';
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  // The sports the board covers, in the sheet's own names.
  const SPORTS = ['NFL', 'NCAAF', 'NBA', 'NCAAM', 'NHL', 'MLB', 'Futbol'];
  const TOTAL = { NHL: 'Total Goals', Futbol: 'Total Goals' };
  // The sports Florida's Hard Rock Bet takes player bets in (none for college
  // football or college basketball). Which bets is the Worker's list
  // (PROP_BETS in hardrock.js): the page shows whatever a game comes with.
  const PROPS = { NFL: 1, NBA: 1, NHL: 1, MLB: 1, Futbol: 1 };
  // "Total Yards" is the sheet's name for rushing + receiving yards; the
  // page uses Hard Rock's.
  const PROP_LABEL = { 'Total Yards': 'Rush + Rec Yards', 'Player Points': 'Points', 'Passing TD': 'Passing TDs' };
  // Yes-only bets beside Anytime TD: a player and a price, no line.
  const YES_BETS = ['First TD', 'Last TD', 'TD Both Halves', 'Double Double', 'Triple Double', 'First Basket', 'First Goal'];
  const isYes = b => b === 'Anytime TD' || YES_BETS.includes(b);
  const YES_LABEL = { 'TD Both Halves': 'Both halves', 'Double Double': 'Dbl double', 'Triple Double': 'Trpl double' };
  // A bet in a few letters, for the line under a player's name.
  const PROP_SHORT = { 'Receiving Yards': 'Rec', Receptions: 'Catches', 'Rushing Yards': 'Rush', 'Total Yards': 'Rush+Rec', 'Rushing Attempts': 'Carries',
    'Passing Yards': 'Pass', 'Passing TD': 'Pass TD', 'Pass Completions': 'Comp', 'Pass Attempts': 'Att', Interceptions: 'INT', 'Pass + Rush Yards': 'Pass+Rush',
    'Longest Reception': 'Long rec', 'Longest Rush': 'Long rush', 'Player Points': 'Pts', Rebounds: 'Reb', Assists: 'Ast', 'Threes Made': '3s',
    'Pts + Reb + Ast': 'PRA', 'Pts + Reb': 'P+R', 'Pts + Ast': 'P+A', 'Reb + Ast': 'R+A', Steals: 'Stl', Blocks: 'Blk', 'Steals + Blocks': 'S+B',
    Goals: 'Goals', 'Shots on Goal': 'Shots', Saves: 'Saves', Shots: 'Shots', 'Shots on Target': 'On target', 'Home Runs': 'HR' };

  let board = null;           // GET /legs
  let loadError = '';
  const games = {};           // sport -> [games] | 'loading' | 'error'
  // Every player bet Hard Rock has on a game, asked when its player bets
  // open: game id -> 'loading' | { teams: [a, b], players: [{ n, t, td, s }] }
  // (eventPlayers in the Worker's hardrock.js). No players = none up yet.
  const gamePlayers = {};
  // A game's other spreads and totals, asked when its card opens: game id ->
  // 'loading' | { sp: [{line: price}, {..}] (away, home), tot: {Over: {..}, Under: {..}} }
  const altLines = {};
  const hrDown = {};          // sport -> true when Hard Rock couldn't be reached: ESPN's games, DraftKings lines
  const gamesAt = {};         // sport -> when its games and lines were read
  let saving = false, saveMsg = '';
  // Whose leg the picker is on: a commissioner may enter anyone's; null is your own.
  let target = null;
  const blank = () => ({ sport: 'NFL', open: null, gid: null, bet: null, side: null, player: null, tds: 1, line: '', odds: '', hr: false, q: '', pq: '', more: false, team: 0, step: {}, typed: false, text: '' });
  let st = blank();

  const fmtOdds = o => o == null || o === '' || Number.isNaN(Number(o)) ? '' : (Number(o) > 0 ? '+' : '') + Math.round(Number(o));
  const num = t => { const v = parseFloat(String(t).replace(/[,\s+]/g, '')); return Number.isNaN(v) ? null : v; };
  function parts(iso){
    const [d, t] = iso.split('T'), [y, m, day] = d.split('-').map(Number), [h, min] = t.split(':').map(Number);
    return { day: `${DAYS[new Date(Date.UTC(y, m - 1, day)).getUTCDay()]} ${m}/${day}`, time: `${h % 12 || 12}:${String(min).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` };
  }
  const kick = iso => { const p = parts(iso); return `${p.day} · ${p.time}`; };
  // An epoch ms as Eastern "Thu 1:00 PM".
  const etWhen = ms => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' }).replace(',', '');
  const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/^#\d+\s*/, '').replace(/[^a-z0-9]/g, '');
  const totalName = sport => TOTAL[sport] || 'Total Points';
  const isProp = b => !['Money Line', 'Spread', 'Alt Spread', 'Total Points', 'Total Goals', 'Total Rounds'].includes(b);
  const tm = (g, i) => i ? g.h : g.a;
  const byId = id => (games[st.sport] || []).find?.(g => g.id === id);

  // ---------- Legs (kept in step with worker/src/legs.js) ----------
  function pickText(l){
    if (l.bet_type === NO_BET) return 'No bet';
    if (['Spread', 'Alt Spread', '1st Half Spread'].includes(l.bet_type)) return `${l.bet_type}: ${l.team} ${l.line} vs. ${l.opponent}`;
    if (l.bet_type === 'Money Line') return `${l.bet_type}: ${l.team} vs. ${l.opponent}`;
    if (['Total Points', 'Total Goals', 'Total Rounds'].includes(l.bet_type)) return `${l.bet_type}: ${l.side} ${l.line} ${l.team} vs. ${l.opponent}`;
    if (l.bet_type === 'Other') return l.player_prop;
    if (l.bet_type === 'Coin Toss' || isYes(l.bet_type)) return `${l.bet_type}: ${l.player_prop}`;
    return `${l.bet_type}: ${l.side} ${l.line} ${l.player_prop}`;
  }
  // pickText with the button's name for the bet ("Rush + Rec Yards"), for
  // what the page shows; pickText itself stays the sheet's wording.
  const shownText = l => { const t = pickText(l), lab = PROP_LABEL[l.bet_type]; return lab && t.startsWith(l.bet_type + ':') ? lab + t.slice(l.bet_type.length) : t; };
  const NO_BET = 'No Bet';
  function betHtml(l){
    if (l.bet_type === 'Other') return esc(l.player_prop);
    if (l.bet_type === NO_BET) return '<b>No bet</b>';
    const t = shownText(l), i = t.indexOf(':');
    return `<b>${esc(t.slice(0, i))}</b> ·${esc(t.slice(i + 1))}`;
  }
  const FAMILY = { 'Money Line': 'ml', Spread: 'spread', 'Alt Spread': 'spread', 'Total Points': 'total', 'Total Goals': 'total', 'Total Rounds': 'total' };
  const gameKey = l => l.team && l.opponent && l.gametime ? `${l.gametime.slice(0, 10)}|${[fold(l.team), fold(l.opponent)].sort().join('|')}` : '';
  /** 'same', 'opposite', 'also' (another bet on the same game) or null. */
  function clash(a, b){
    if (a.bet_type === 'Other' || b.bet_type === 'Other') return null;
    const fa = FAMILY[a.bet_type], fb = FAMILY[b.bet_type];
    if (!fa && a.bet_type === b.bet_type && a.player_prop && fold(a.player_prop) === fold(b.player_prop)) {
      return !a.side || !b.side || a.side === b.side ? 'same' : 'opposite';
    }
    const sameGame = (a.game_id && a.game_id === b.game_id) || (gameKey(a) && gameKey(a) === gameKey(b));
    if (!sameGame) return null;
    if (fa && fa === fb) return fa === 'total' ? (a.side === b.side ? 'same' : 'opposite') : (fold(a.team) === fold(b.team) ? 'same' : 'opposite');
    return 'also';
  }
  const me = () => board && board.me;
  const forWhom = () => (board && board.commish && target) || me();
  const others = () => board ? board.legs.filter(l => l.player !== forWhom()) : [];
  const mine = () => board && board.legs.find(l => l.player === forWhom());
  const monos = list => list.length ? `<span class="monos">${list.map(l => `<span class="mono" title="${esc(l.player)}">${esc(monogram(l.player))}</span>`).join('')}</span>` : '';

  /** The leg a tap or a typed field describes, as the Worker takes it. */
  function legFor(g, bet, side, player){
    const leg = { sport: g.sport, game_id: g.id, gametime: g.t, bet_type: bet, team: '', opponent: '', player_prop: '', line: '', side: '' };
    if (bet === 'Money Line' || bet === 'Spread') Object.assign(leg, { team: tm(g, side), opponent: tm(g, 1 - side) });
    else if (FAMILY[bet] === 'total') Object.assign(leg, { team: g.a, opponent: g.h, side });
    else Object.assign(leg, { player_prop: bet === 'Anytime TD' && st.tds > 1 && player === st.player ? `${st.tds}x ${player}` : player || '', side: isYes(bet) ? '' : side || '' });
    return leg;
  }
  const blocker = leg => {
    const hits = others().map(o => [o, clash(leg, o)]).filter(x => x[1]);
    return hits.find(x => x[1] === 'same') || hits.find(x => x[1] === 'opposite') || null;
  };

  // ---------- The leg being built ----------
  function setPick(g, bet, side){
    Object.assign(st, { gid: g.id, bet, side, player: null, tds: 1, line: '', odds: '' });
    const o = g.odds;
    if (!o) return;
    const i = side === 'Under' ? 1 : side === 'Over' ? 0 : side;
    if (bet === 'Money Line') st.odds = o.ml[i] ?? '';
    else if (bet === 'Spread') [st.line, st.odds] = [o.sp[i][0] || '', o.sp[i][1] ?? ''];
    else if (FAMILY[bet] === 'total') [st.line, st.odds] = [o.tot[i][0] || '', o.tot[i][1] ?? ''];
  }
  const needsLine = () => st.bet && st.bet !== 'Money Line' && !isYes(st.bet);
  function draft(){
    if (st.typed) return st.text.trim() ? { typed: st.text.trim(), odds: num(st.odds) } : null;
    const g = byId(st.gid);
    if (!g || !st.bet) return null;
    if (isProp(st.bet) && (!st.player || (!isYes(st.bet) && !st.side))) return null;
    if (!isProp(st.bet) && st.side == null) return null;
    return { ...legFor(g, st.bet, st.side, st.player), line: needsLine() ? String(st.line).trim() : '', odds: num(st.odds) };
  }
  function verdict(){
    const d = draft();
    if (!d) return { d: null, ok: false, html: '' };
    const bad = saveMsg ? `<div class="msg bad">${esc(saveMsg)}</div>` : '';
    if (d.typed) return { d, ok: d.odds != null, html: bad + `<div class="msg">${d.odds == null ? 'Add the odds. ' : ''}Everyone sees it as you typed it. A commissioner checks it later.</div>` };
    const stop = blocker(d);
    if (stop) return { d, ok: false, html: `<div class="msg bad">${esc(stop[0].player)} ${stop[1] === 'same' ? 'already has this leg' : 'has the other side of this'}: ${esc(shownText(stop[0]))}. Pick something else.</div>` };
    const also = others().filter(o => clash(d, o) === 'also');
    const alsoHtml = also.length ? `<div class="msg">Also on this game: ${also.map(o => `<b>${esc(o.player)}</b> · ${esc(shownText(o))}`).join('; ')}</div>` : '';
    const miss = needsLine() && !/^[+-]?\d+(\.\d+)?$/.test(d.line) ? 'Add the line.' : d.odds == null || Math.abs(d.odds) < 100 ? 'Add the odds, like -110 or +150.' : '';
    return { d, ok: !miss, html: bad + alsoHtml + (miss ? `<div class="msg">${miss}</div>` : '') };
  }
  function slip(g){
    const v = verdict();
    if (!v.d) return '';
    return `<div class="slip">
      <div class="slip-text" id="slip-text">${esc(shownText(v.d))}</div>
      <div class="slip-sub"><span class="sport">${esc(g.sport)}</span> · ${esc(kick(g.t))}${isProp(st.bet) ? ` · ${esc(g.a)} @ ${esc(g.h)}` : ''} · <span id="slip-src">${esc(srcText(g))}</span></div>
      <div class="two">
        ${needsLine() ? `<label class="field"><span>Line</span><input class="in" id="f-line" data-f="line" inputmode="numbers-and-punctuation" autocomplete="off" value="${esc(st.line)}" placeholder="${st.bet === 'Spread' ? '-3.5' : '75.5'}"></label>` : ''}
        <label class="field"><span>Odds</span><input class="in" id="f-odds" data-f="odds" inputmode="numbers-and-punctuation" autocomplete="off" value="${esc(fmtOdds(st.odds) || st.odds)}" placeholder="-110"></label>
      </div>
      <div id="slip-msg">${v.html}</div>
      <button type="button" class="gold-btn solid" id="save" data-act="save"${v.ok && !saving ? '' : ' disabled'}>${saving ? 'Saving…' : 'Save leg'}</button>
    </div>`;
  }
  // Hard Rock's price for the pick at the line now in the Line box (its main
  // line, or any other line it offers), or null if it has none there.
  function hrAt(g){
    if (st.bet === 'Anytime TD'){ const p = playerOf(g, st.player); return (p && p.td[st.tds - 1]) ?? null; }
    if (isYes(st.bet)){ const p = playerOf(g, st.player), y = p && p.yn.find(x => x[0] === st.bet); return y ? y[1] : null; }
    const line = num(st.line);
    if (line == null && st.bet !== 'Money Line') return null;
    if (isProp(st.bet)){
      const r = st.side && (betOf(g, st.player, st.bet) || [0, []])[1].find(x => x[0] === line);
      return (r && r[st.side === 'Over' ? 1 : 2]) ?? null;
    }
    const o = g.odds, alt = typeof altLines[g.id] === 'object' ? altLines[g.id] : null;
    if (!o || o.src !== 'HR' || st.side == null) return null;
    if (st.bet === 'Money Line') return o.ml[st.side] ?? null;
    if (st.bet === 'Spread') return (Number(o.sp[st.side][0]) === line ? o.sp[st.side][1] : alt && alt.sp[st.side][line]) ?? null;
    const i = st.side === 'Under' ? 1 : 0;
    return (Number(o.tot[i][0]) === line ? o.tot[i][1] : alt && (alt.tot[st.side] || {})[line]) ?? null;
  }
  // Under the pick: whether its odds are Hard Rock's.
  function srcText(g){
    const prop = isProp(st.bet);
    if (prop && gamePlayers[g.id] === 'loading') return 'getting Hard Rock\'s line…';
    if (!prop && altLines[g.id] === 'loading' && hrAt(g) == null) return 'getting Hard Rock\'s line…';
    const p = hrAt(g);
    if (p != null) return num(st.odds) === p ? 'Hard Rock line' : `Hard Rock has ${fmtOdds(p)} for this`;
    if (!prop && g.odds && g.odds.src === 'DK') return 'DraftKings line (couldn\'t reach Hard Rock)';
    if (isYes(st.bet)) return 'Hard Rock has no price for this: type the odds from your book';
    return needsLine() && String(st.line).trim() && (prop ? betOf(g, st.player, st.bet) : g.odds && g.odds.src === 'HR')
      ? 'Hard Rock doesn\'t offer this line: type the odds from your book' : 'Hard Rock has no line for this: type the line and odds from your book';
  }
  function refreshSlip(){
    const v = verdict(), t = document.getElementById('slip-text'), m = document.getElementById('slip-msg'), b = document.getElementById('save');
    const src = document.getElementById('slip-src'), g = byId(st.gid);
    if (src && g) src.textContent = srcText(g);
    if (t && v.d && !v.d.typed) t.textContent = shownText(v.d);
    if (m) m.innerHTML = v.html;
    if (b) b.disabled = !v.ok || saving;
    if (typeof drawPickbar === 'function') drawPickbar();
  }

  // ---------- Loading ----------
  // ---------- Games and lines ----------
  // The board lists the games Hard Rock Bet has up, with Hard Rock's lines
  // (the Worker reads them, at most every 15 minutes). ESPN's schedule is
  // read here, since ESPN turns away the Worker's servers, never a browser's:
  // it gives each game its id (what the leg is graded by), its teams and
  // rosters. The two are matched by kickoff and team names, and an ESPN game
  // Hard Rock doesn't have isn't listed. Only when Hard Rock can't be
  // reached does the list fall back to ESPN's games with the DraftKings
  // line its scoreboard carries.
  const SCOREBOARDS = {
    NFL: [['football/nfl', '']], NCAAF: [['football/college-football', '&groups=80&limit=300']],
    NBA: [['basketball/nba', '']], NCAAM: [['basketball/mens-college-basketball', '&groups=50&limit=300']],
    NHL: [['hockey/nhl', '']], MLB: [['baseball/mlb', '']],
    Futbol: ['eng.1', 'uefa.champions', 'esp.1', 'usa.1', 'ger.1', 'ita.1'].map(l => [`soccer/${l}`, '']),
  };
  const EASTERN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function easternIso(date){
    const p = Object.fromEntries(EASTERN.formatToParts(date).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00`;
  }
  const canonical = c => {
    const name = c.team.shortDisplayName || c.team.displayName || '';
    const rank = c.curatedRank && c.curatedRank.current;
    return rank && rank <= 25 ? `#${rank} ${name}` : name;
  };
  const american = v => { if (v == null || v === '') return null; if (/^even$/i.test(String(v))) return 100; const n = Number(String(v).replace('+', '')); return Number.isFinite(n) && n ? n : null; };
  // DraftKings prices to the point (-152); Hard Rock's run in fives, so a
  // DraftKings stand-in is rounded to the nearest five (-152 -> -150).
  const dkOdds = v => { const n = american(v); if (n == null) return null; const r = Math.round(Math.abs(n) / 5) * 5; return Math.sign(n) * Math.max(r, 100); };
  function espnOdds(comp){
    const o = (comp.odds || [])[0];
    if (!o) return null;
    const side = (m, k) => (o[m] && o[m][k] && (o[m][k].close || o[m][k].open)) || {};
    const ln = s => s && s.line ? String(s.line).replace(/^[ou]/, '') : '';
    const out = { src: 'DK',
      ml: [dkOdds(side('moneyline', 'away').odds), dkOdds(side('moneyline', 'home').odds)],
      sp: ['away', 'home'].map(k => [ln(side('pointSpread', k)), dkOdds(side('pointSpread', k).odds)]),
      tot: ['over', 'under'].map(k => [ln(side('total', k)), dkOdds(side('total', k).odds)]) };
    if (!out.tot[0][0] && o.overUnder != null) out.tot = [[String(o.overUnder), null], [String(o.overUnder), null]];
    return out;
  }
  const sameTeam = (name, [display, location, nick]) => {
    const n = fold(name);
    return n === fold(display) || (fold(location) && n.startsWith(fold(location)) && n.endsWith(fold(nick))) || n === fold(location)
      // Hard Rock names a pro team by its nickname alone ("Dolphins"), and some clubs short ("Brighton").
      || n === fold(nick) || (n.length >= 5 && fold(display).startsWith(n));
  };
  // Both teams by name, or, when ESPN and the book spell one school
  // differently ("App State"), the only event that hour with the other team.
  function matchEvent(g, events){
    const near = events.filter(e => Math.abs(e.at - g.at) < 3 * 3600 * 1000);
    const both = near.find(e => (sameTeam(e.away, g.am) && sameTeam(e.home, g.hm)) || (sameTeam(e.away, g.hm) && sameTeam(e.home, g.am)));
    if (both) return both;
    const one = near.filter(e => [e.away, e.home].some(n => sameTeam(n, g.am) || sameTeam(n, g.hm)));
    return one.length === 1 ? one[0] : null;
  }
  function hrOdds(g, e){
    const m = Object.fromEntries(e.markets.map(x => [x.key, x.outcomes]));
    // Away then home; a two-way market whose one side didn't match by name
    // takes the outcome that isn't the other team's.
    const pair = list => {
      list = (list || []).filter(o => o.name !== 'Draw');
      let a = list.find(o => sameTeam(o.name, g.am)), h = list.find(o => sameTeam(o.name, g.hm));
      if (list.length === 2){ if (a && !h) h = list.find(o => o !== a); if (h && !a) a = list.find(o => o !== h); }
      return [a, h];
    };
    const signed = n => (n > 0 ? '+' : '') + n;
    return { src: 'HR',
      ml: pair(m.h2h).map(o => o ? o.price : null),
      sp: pair(m.spreads).map(o => o && o.point != null ? [signed(o.point), o.price] : ['', null]),
      tot: ['Over', 'Under'].map(s => (m.totals || []).find(o => o.name === s)).map(o => o && o.point != null ? [String(o.point), o.price] : ['', null]) };
  }
  async function scoreboard(path, q, day){
    for (let i = 0; i < 3; i++){
      try {
        const r = await fetch(`${ESPN}/${path}/scoreboard?dates=${day}${q}`);
        if (r.ok) return (await r.json()).events || [];
      } catch { /* try again */ }
      await new Promise(res => setTimeout(res, 1200));
    }
    throw new Error('espn');
  }
  // ESPN's schedule for a sport, Thursday through Monday, games not yet
  // started -- free, and all the search needs to find a game. Kept as a
  // promise so the search and the sport chips share one read.
  const sched = {};           // sport -> Promise<[games]>, each with ESPN's (DraftKings) line as g.dk
  function loadSchedule(sport){
    // One league-day that won't answer (ESPN sometimes serves one without the
    // header browsers need) is skipped; the sport fails only if every one does.
    if (!sched[sport]) sched[sport] = Promise.all(board.days.flatMap(day => SCOREBOARDS[sport].map(([path, q]) => scoreboard(path, q, day).catch(() => null)))).then(lists => {
      if (lists.every(l => l === null)) throw new Error('espn');
      lists = lists.filter(Boolean);
      const seen = new Map();
      for (const ev of lists.flat()){
        const comp = ev.competitions && ev.competitions[0];
        const cs = (comp && comp.competitors) || [];
        const away = cs.find(c => c.homeAway === 'away'), home = cs.find(c => c.homeAway === 'home');
        if (!away || !home || !away.team || !home.team || seen.has(ev.id)) continue;
        if (comp.status && comp.status.type && comp.status.type.state !== 'pre') continue; // started or over
        seen.set(ev.id, { id: ev.id, sport, t: easternIso(new Date(comp.date)), at: Date.parse(comp.date),
          a: canonical(away), h: canonical(home), aid: away.team.id, hid: home.team.id,
          am: [away.team.displayName, away.team.location, away.team.name], hm: [home.team.displayName, home.team.location, home.team.name],
          dk: espnOdds(comp) });
      }
      const list = [...seen.values()].sort((x, y) => x.t.localeCompare(y.t) || x.a.localeCompare(y.a));
      sched[sport].list = list;
      return list;
    }).catch(err => { delete sched[sport]; throw err; });
    return sched[sport];
  }
  // A sport's games: the ones Hard Rock has up, with its lines on them.
  const gamesP = {};
  function loadGames(sport){
    if (games[sport] && games[sport] !== 'error') return gamesP[sport] || Promise.resolve();
    games[sport] = 'loading';
    return gamesP[sport] = (async () => {
      try {
        const hr = fetch(`${WORKER_URL}/legs/games?sport=${encodeURIComponent(sport)}`).then(r => r.json()).catch(() => ({ down: true }));
        const list = await loadSchedule(sport);
        const d = await hr;
        const events = Array.isArray(d.events) ? d.events : [];
        hrDown[sport] = !!d.down || !Array.isArray(d.events);
        const out = [];
        for (const g of list){
          const e = matchEvent(g, events);
          if (e) out.push({ ...g, ev: e.id, odds: hrOdds(g, e) });
          else if (hrDown[sport]) out.push({ ...g, ev: '', odds: g.dk });
        }
        games[sport] = out;
        gamesAt[sport] = Date.now();
      } catch { games[sport] = 'error'; }
      render();
    })();
  }
  // Lines older than 15 minutes are read again the next time the page is
  // looked at (the Worker's own copy is never older than that either).
  function refreshLines(){
    let stale = false;
    for (const sp of SPORTS) if (Array.isArray(games[sp]) && Date.now() - gamesAt[sp] > 15 * 60000){ delete games[sp]; delete sched[sp]; stale = true; }
    if (!stale) return;
    for (const k of Object.keys(gamePlayers)) delete gamePlayers[k];
    for (const k of Object.keys(altLines)) delete altLines[k];
    render();
  }
  // A game's other spreads and totals, so a line typed in the slip gets
  // Hard Rock's price for it.
  async function loadAlt(g){
    if (altLines[g.id] || !g.ev) return;
    altLines[g.id] = 'loading';
    try {
      const d = await fetch(`${WORKER_URL}/legs/game?sport=${encodeURIComponent(g.sport)}&event=${encodeURIComponent(g.ev)}`).then(r => r.json());
      const names = Object.keys(d.sp || {});
      let a = names.find(n => sameTeam(n, g.am)), h = names.find(n => sameTeam(n, g.hm));
      if (names.length === 2){ if (a && !h) h = names.find(n => n !== a); if (h && !a) a = names.find(n => n !== h); }
      altLines[g.id] = { sp: [(d.sp || {})[a] || {}, (d.sp || {})[h] || {}], tot: d.tot || {} };
    } catch { altLines[g.id] = { sp: [{}, {}], tot: {} }; }
    if (st.gid === g.id) refreshSlip();
  }
  // ---------- Find a team or player, any sport (audit VIII #11) ----------
  // ESPN's site search names each player's team and each team's league, one
  // small request per search. That says which sport to look in; that
  // sport's games (loadGames) say whether Hard Rock has the team's game up.
  const LEAGUE_SPORT = Object.fromEntries(Object.entries(SCOREBOARDS).flatMap(([sp, list]) => list.map(([path]) => [path.split('/')[1], sp])));
  const sq = { q: '', hits: null, busy: false };
  let sqTimer = 0;
  const drawGlist = () => { const el = document.getElementById('glist'); if (el) el.innerHTML = gameList(); };
  function runSearch(){
    clearTimeout(sqTimer);
    const q = st.q;
    if (fold(q).length < 3) { Object.assign(sq, { q, hits: null, busy: false }); drawGlist(); return; }
    Object.assign(sq, { q, hits: null, busy: true });
    drawGlist();
    sqTimer = setTimeout(async () => {
      const hits = [];
      try {
        const d = await fetch(`https://site.web.api.espn.com/apis/search/v2?query=${encodeURIComponent(q.trim())}&limit=25`).then(r => r.json());
        for (const r of d.results || []) {
          if (r.type !== 'player' && r.type !== 'team') continue;
          for (const c of r.contents || []) {
            const sport = LEAGUE_SPORT[c.defaultLeagueSlug];
            // A player only matters where there are player bets to make.
            if (!sport || (r.type === 'player' && !PROPS[sport])) continue;
            hits.push(r.type === 'team'
              ? { kind: 'team', sport, teamId: (/~t:(\d+)/.exec(c.uid || '') || [])[1] }
              : { kind: 'player', sport, name: c.displayName, team: c.subtitle || '' });
          }
        }
      } catch { /* the team names already on the page still match */ }
      if (st.q !== q) return;
      await Promise.all([...new Set(hits.map(h => h.sport))].map(sp => loadGames(sp)));
      if (st.q !== q) return;
      Object.assign(sq, { q, hits, busy: false });
      drawGlist();
    }, 300);
  }
  function resultsHtml(){
    const q = fold(st.q);
    const listed = sp => Array.isArray(games[sp]) ? games[sp] : [];
    const found = new Map(), players = [], none = [];
    // Team names on the games already read, as you type.
    for (const sp of SPORTS) for (const g of listed(sp)) if (fold(g.a).includes(q) || fold(g.h).includes(q)) found.set(g.id, g);
    if (sq.q === st.q && sq.hits) for (const h of sq.hits) {
      const list = listed(h.sport);
      const g = list.find(x => h.kind === 'team' ? (x.aid === h.teamId || x.hid === h.teamId) : (sameTeam(h.team, x.am) || sameTeam(h.team, x.hm)));
      if (g && h.kind === 'player') { if (!players.some(p => p.name === h.name && p.g.id === g.id)) players.push({ name: h.name, g }); }
      else if (g) found.set(g.id, g);
      else if (h.kind === 'player' && Array.isArray(games[h.sport]) && none.length < 3 && !none.some(n => n.name === h.name)) none.push(h);
    }
    const when = g => `${parts(g.t).day} · ${parts(g.t).time}`;
    const rows = players.map(({ name, g }) => `<button type="button" class="lsr-row" data-hit="${esc(g.id)}" data-hsport="${esc(g.sport)}" data-hplayer="${esc(name)}">
        <span class="lsr-k">${esc(name)}<span class="lsr-tag">${esc(g.sport)}</span></span><span class="lsr-s">${esc(g.a)} at ${esc(g.h)} · ${esc(when(g))}</span></button>`)
      .concat([...found.values()].sort((a, b) => a.t.localeCompare(b.t)).map(g => `<button type="button" class="lsr-row" data-hit="${esc(g.id)}" data-hsport="${esc(g.sport)}">
        <span class="lsr-k">${esc(g.a)} <span class="at">at</span> ${esc(g.h)}<span class="lsr-tag">${esc(g.sport)}</span></span><span class="lsr-s">${esc(when(g))} · ${esc(lineText(g))}</span></button>`))
      .concat(none.map(h => `<div class="lsr-none">${esc(h.name)}${h.team ? ` (${esc(h.team)})` : ''} · no game on Hard Rock this week</div>`));
    if (sq.busy) rows.push('<p class="empty">Searching every sport…</p>');
    else if (!rows.length) rows.push(`<p class="empty">${q.length < 3 ? 'Keep typing: a team or a player, any sport.' : `Nothing on Hard Rock this week for “${esc(st.q.trim())}”.`}</p>`);
    return `<div class="lsr">${rows.join('')}</div>`;
  }
  const playersOf = g => { const d = g && gamePlayers[g.id]; return d && typeof d === 'object' ? d : null; };
  const playerOf = (g, name) => { const d = playersOf(g); return (d && name && d.players.find(p => p.n === name)) || null; };
  /** One player's [bet, lines, main] for a bet, or null. */
  const betOf = (g, name, bet) => { const p = playerOf(g, name); return (p && p.s.find(x => x[0] === bet)) || null; };
  async function loadPlayers(g){
    if (gamePlayers[g.id]) return;
    gamePlayers[g.id] = 'loading';
    try {
      if (!g.ev) throw new Error('no event');
      const d = await fetch(`${WORKER_URL}/legs/players?sport=${encodeURIComponent(g.sport)}&event=${encodeURIComponent(g.ev)}`).then(r => r.json());
      gamePlayers[g.id] = { teams: d.teams || [], players: sortPlayers((d.players || []).map(p => ({ ...p, yn: p.yn || [] }))), down: !!d.down };
    } catch { gamePlayers[g.id] = { teams: [], players: [], down: true }; }
    // Found by name in the search box: straight to that player's page.
    const hit = st.gid === g.id && !st.player && st.pq ? gamePlayers[g.id].players.filter(p => fold(p.n) === fold(st.pq)) : [];
    if (hit.length === 1) Object.assign(st, { player: hit[0].n, pq: '' });
    render();
  }
  // Touchdown scorers by price, likeliest first; elsewhere by the sport's
  // first bet -- the biggest line, then the shortest price -- the way a
  // sportsbook lists them.
  function sortPlayers(list){
    const key = p => { const s = p.s[0], r = s && s[1][s[2]]; return [p.td[0] ?? 1e9, r ? -r[0] : 1e9, r ? (r[1] ?? 1e9) : 1e9]; };
    return list.map(p => [key(p), p]).sort((a, b) => a[0][0] - b[0][0] || a[0][1] - b[0][1] || a[0][2] - b[0][2] || a[1].n.localeCompare(b[1].n)).map(x => x[1]);
  }
  // The line a bet's row is on: where its stepper was left, else the main line.
  const stepAt = s => Math.min(s[1].length - 1, Math.max(0, st.step[s[0]] ?? s[2]));
  async function loadBoard(){
    try {
      const r = await fetch(WORKER_URL + '/legs', { cache: 'no-store', headers: authHeaders() });
      if (!r.ok) throw new Error();
      board = await r.json();
      loadError = '';
    } catch { if (!board) loadError = "Couldn't load this week's legs. Pull down or reload to try again."; }
    render();
    if (isCm()) refreshFromBoard();
    hooks.board();
  }

  // ---------- Drawing ----------
  const sportChips = () => `<div class="picks">${SPORTS.map(k => `<button type="button" class="pick${st.sport === k ? ' on' : ''}" data-sport="${k}">${k}</button>`).join('')}</div>`;
  function shownGames(){
    const list = games[st.sport];
    if (!Array.isArray(list)) return list;
    return list;
  }
  function gameList(){
    if (fold(st.q)) return resultsHtml();
    const list = shownGames();
    if (list === 'loading' || list == null) return '<p class="empty">Finding this week\'s games…</p>';
    if (list === 'error') return `<p class="empty bad">Couldn't load the games. <button type="button" class="link-btn" data-sport="${st.sport}">Try again</button></p>`;
    if (!list.length) return `<p class="empty">${hrDown[st.sport] ? `No ${esc(st.sport)} games Thursday through Monday.` : `Hard Rock has no ${esc(st.sport)} lines up yet for Thursday through Monday. It posts most a day or two before the game.`}</p>`;
    let last = '', h = hrDown[st.sport] ? '<p class="fine" style="margin-top:0">Couldn\'t reach Hard Rock just now, so these are ESPN\'s games with DraftKings lines.</p>' : '';
    for (const g of list){
      const d = parts(g.t).day;
      if (d !== last){ h += `<div class="day">${d}</div>`; last = d; }
      h += st.open === g.id ? gameCard(g) : gameRow(g);
    }
    return h;
  }
  // A game's one line: the teams, then kickoff, the favourite's spread and
  // the total. The same head, flipped, closes an open card.
  const CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  function lineText(g){
    const o = g.odds;
    if (!o) return 'No line yet';
    const bits = [];
    const fav = [0, 1].find(i => /^-/.test(String(o.sp[i][0])));
    if (fav != null) bits.push(`${tm(g, fav)} ${o.sp[fav][0]}`);
    else if (o.ml[0] != null && o.ml[1] != null) bits.push(`${tm(g, o.ml[0] < o.ml[1] ? 0 : 1)} ${fmtOdds(Math.min(o.ml[0], o.ml[1]))}`);
    if (o.tot[0][0]) bits.push(`O/U ${o.tot[0][0]}`);
    return bits.join(' · ') || 'No line yet';
  }
  const takenOn = g => others().filter(l => l.game_id === g.id || (l.gametime && gameKey(l) === gameKey({ team: g.a, opponent: g.h, gametime: g.t })));
  const gameHead = (g, open) => `<button type="button" class="gm-head" data-open="${g.id}" aria-expanded="${open}">
      <span class="tms">${esc(g.a)} <span>at</span> ${esc(g.h)}${!open && st.gid === g.id ? '<span class="pk">Your pick</span>' : ''}<span class="ln">${parts(g.t).time} · ${esc(lineText(g))}${g.odds && g.odds.src === 'DK' ? ' · DraftKings line' : ''}</span></span>
      ${monos(takenOn(g))}${CHEV}</button>`;
  const gameRow = g => `<div class="gm-row">${gameHead(g, false)}</div>`;
  function cell(g, bet, side, top, odds){
    if (!top && odds == null) return '<button type="button" class="cell none" disabled aria-label="No line"><b>—</b></button>';
    const stop = blocker(legFor(g, bet, side));
    const on = st.gid === g.id && st.bet === bet && st.side === side;
    const label = `${bet === 'Money Line' ? `${tm(g, side)} to win` : bet === 'Spread' ? `${tm(g, side)} ${top}` : `${side} ${g.odds.tot[side === 'Over' ? 0 : 1][0]}`} ${fmtOdds(odds)}${stop ? `, ${stop[0].player} has ${stop[1] === 'same' ? 'it' : 'the other side'}` : ''}`;
    return `<button type="button" class="cell${on ? ' on' : ''}${stop ? ' taken' : ''}" data-cell="${g.id}|${bet}|${side}" aria-label="${esc(label)}">
      <b>${esc(top)}</b>${bet === 'Money Line' ? '' : `<span>${fmtOdds(odds) || '—'}</span>`}${stop ? `<i class="who">${esc(monogram(stop[0].player))}</i>` : ''}</button>`;
  }
  function gameCard(g){
    if (!altLines[g.id] && g.ev) setTimeout(() => loadAlt(g));
    const open = st.gid === g.id, o = g.odds || { ml: [null, null], sp: [['', null], ['', null]], tot: [['', null], ['', null]] };
    const tot = totalName(g.sport);
    const row = i => `<span class="tm">${esc(tm(g, i))}</span>
      ${cell(g, 'Spread', i, o.sp[i][0], o.sp[i][1])}
      ${cell(g, tot, i ? 'Under' : 'Over', o.tot[i][0] ? `${i ? 'U' : 'O'} ${o.tot[i][0]}` : '', o.tot[i][1])}
      ${cell(g, 'Money Line', i, fmtOdds(o.ml[i]), o.ml[i])}`;
    const props = PROPS[g.sport];
    return `<div class="gm${open ? ' open' : ''}">
      ${gameHead(g, true)}
      <div class="gm-grid"><span></span><span class="hd">Spread</span><span class="hd">Total</span><span class="hd">Winner</span>${row(0)}${row(1)}</div>
      ${props ? `<button type="button" class="link-btn" data-more="${g.id}">${open && st.more ? 'Hide player bets' : g.sport === 'NFL' ? 'Touchdown scorer and player bets' : 'Player bets'}</button>` : '<div style="height:8px"></div>'}
      ${open && st.more ? propPanel(g) : ''}
      ${open && (!isProp(st.bet) || st.more) ? slip(g) : ''}
    </div>`;
  }
  const RIGHT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
  const LEFT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>';
  // The game's players: one team at a time, or every match for the box.
  function playerRows(g){
    const d = playersOf(g), q = fold(st.pq);
    const shown = d.players.filter(p => q ? fold(p.n).includes(q) : p.t === st.team);
    return shown.map(p => {
      const bits = p.s.slice(0, 3).map(x => `${PROP_SHORT[x[0]] || x[0]} ${x[1][x[2]][0]}`);
      const sub = (q && d.teams[p.t] ? [d.teams[p.t]] : []).concat(bits.length ? bits : ['Touchdown only']).join(' · ') + (p.s.length > 3 ? ` · +${p.s.length - 3}` : '');
      return `<button type="button" class="prow${st.player === p.n ? ' on' : ''}" data-player="${esc(p.n)}">
        <span class="nm"><b>${esc(p.n)}</b><span>${esc(sub)}</span></span>
        <span class="rt">${p.td[0] != null ? `<i>TD</i><b>${fmtOdds(p.td[0])}</b>` : ''}${RIGHT}</span></button>`;
    }).join('') || `<p class="empty">${q ? 'No match.' : 'No player bets for this team yet.'}</p>`;
  }
  function playerList(g){
    const d = playersOf(g);
    return `<div><input class="in" id="f-pq" data-pq type="search" autocomplete="off" placeholder="Find a player" value="${esc(st.pq)}" aria-label="Find a player" style="margin-top:10px">
      <div class="pp-teams" id="pteams"${fold(st.pq) ? ' hidden' : ''}>${[0, 1].map(i => `<button type="button" class="pick${st.team === i ? ' on' : ''}" data-team="${i}">${esc(d.teams[i] || (i ? g.h : g.a))}</button>`).join('')}</div>
      <div class="plist" id="plist">${playerRows(g)}</div></div>`;
  }
  // One player's page: touchdowns, then every over/under on him.
  function playerPage(g, p){
    const d = playersOf(g);
    const who = stop => stop ? `<i class="who">${esc(monogram(stop[0].player))}</i>` : '';
    let h = `<div><div class="pp-head"><button type="button" class="pp-back" data-act="players" aria-label="All players">${LEFT}</button>
      <span class="nm"><b>${esc(p.n)}</b><span>${esc(d.teams[p.t] || '')}</span></span>
      <button type="button" class="link-btn" data-act="players" style="padding:0 4px">All players</button></div>`;
    if (p.td.some(v => v != null)) {
      h += `<div class="pp-lab">Touchdowns</div><div class="pp-td">${[1, 2, 3].map(n => {
        const v = p.td[n - 1];
        if (v == null) return `<button type="button" class="pbet" disabled><span>${n}+ TD${n > 1 ? 's' : ''}</span><b>—</b></button>`;
        const stop = blocker({ ...legFor(g, 'Anytime TD', '', p.n), player_prop: n > 1 ? `${n}x ${p.n}` : p.n });
        return `<button type="button" class="pbet${st.bet === 'Anytime TD' && st.tds === n ? ' on' : ''}${stop ? ' taken' : ''}" data-tds="${n}"><span>${n}+ TD${n > 1 ? 's' : ''}</span><b>${fmtOdds(v)}</b>${who(stop)}</button>`;
      }).join('')}</div>`;
    }
    // Yes-only bets: football's sit under the touchdown prices, the rest get their own row.
    if (p.yn.length) {
      h += `${p.td.some(v => v != null) ? '' : '<div class="pp-lab">Yes bets</div>'}<div class="pp-td" style="margin-top:6px">${p.yn.map(([bet, v]) => {
        const stop = blocker(legFor(g, bet, '', p.n));
        return `<button type="button" class="pbet${st.bet === bet ? ' on' : ''}${stop ? ' taken' : ''}" data-yn="${esc(bet)}"><span>${esc(YES_LABEL[bet] || bet)}</span><b>${fmtOdds(v)}</b>${who(stop)}</button>`;
      }).join('')}</div>`;
    }
    if (p.s.length) h += '<div class="pp-lab" style="margin-bottom:-4px">Over / under</div>';
    for (const s of p.s) {
      const bet = s[0], i = stepAt(s), r = s[1][i], name = PROP_LABEL[bet] || bet;
      const side = (label, v) => {
        if (v == null) return `<button type="button" class="pbet" disabled aria-label="${label}: not offered"><span>${label}</span><b>—</b></button>`;
        const stop = blocker(legFor(g, bet, label, p.n));
        return `<button type="button" class="pbet${st.bet === bet && st.side === label ? ' on' : ''}${stop ? ' taken' : ''}" data-ou="${esc(bet)}|${label}" aria-label="${esc(name)} ${label} ${r[0]}, ${fmtOdds(v)}"><span>${label}</span><b>${fmtOdds(v)}</b>${who(stop)}</button>`;
      };
      h += `<div class="pp-st">${esc(name)}</div><div class="pp-ou">
        <span class="pp-step"><button type="button" data-step="${esc(bet)}|-1" aria-label="${esc(name)}: lower line"${i > 0 ? '' : ' disabled'}>−</button><b>${r[0]}</b><button type="button" data-step="${esc(bet)}|1" aria-label="${esc(name)}: higher line"${i < s[1].length - 1 ? '' : ' disabled'}>+</button></span>
        ${side('Over', r[1])}${side('Under', r[2])}</div>`;
    }
    return h + '</div>';
  }
  function propPanel(g){
    if (!gamePlayers[g.id]) setTimeout(() => loadPlayers(g));
    const d = playersOf(g);
    if (!d) return '<div class="more"><p class="empty">Getting Hard Rock\'s player bets…</p></div>';
    if (!d.players.length) return `<div class="more"><p class="empty">${d.down ? 'Couldn\'t reach Hard Rock for this game\'s player bets. Close and open them to try again, or type your leg in below.' : 'Hard Rock has no player bets up for this game yet. It posts most a day or two before the game.'}</p></div>`;
    const p = playerOf(g, st.player);
    // The list or the player, never both: picking one puts the rest away.
    return `<div class="more">${p ? playerPage(g, p) : playerList(g)}</div>`;
  }
  const typedForm = () => `
    <label class="field"><span>Your leg, the way you'd text it</span>
      <textarea class="in" id="f-text" data-f="text" autocomplete="off" placeholder="Golf: Scheffler to finish top 5">${esc(st.text)}</textarea></label>
    <label class="field" style="max-width:160px"><span>Odds</span><input class="in" id="f-odds" data-f="odds" inputmode="numbers-and-punctuation" autocomplete="off" value="${esc(st.odds)}" placeholder="+150"></label>
    <div id="slip-msg">${verdict().html}</div>
    <div class="acts"><button type="button" class="gold-btn quiet" data-act="untype">Back to the games</button><button type="button" class="gold-btn solid" id="save" data-act="save"${verdict().ok && !saving ? '' : ' disabled'}>${saving ? 'Saving…' : 'Save as typed'}</button></div>`;

  // What a taken leg is about, short: the game for a game bet, the player
  // for a prop, the text for a typed one.
  const takenWhat = l => l.bet_type === 'Other' ? l.player_prop : isProp(l.bet_type) ? `${l.player_prop}, ${PROP_LABEL[l.bet_type] || l.bet_type}` : `${l.team}–${l.opponent}`;
  // ---------- After a save: notifications (audit VIII #16) ----------
  // Most managers come here once a week and have no notifications on, so
  // right after their leg is saved is when to offer them: the leg's result,
  // the lock reminder, the Monday final. On iPhone Safari that means the
  // Home Screen app first. "Not now" hides it for a month.
  let pushHow = null, askNow = false;
  const ASK_KEY = 'rl-push-ask-until';
  const askHidden = () => { try { return Date.now() < Number(localStorage.getItem(ASK_KEY) || 0); } catch { return false; } };
  if (window.rlPush) rlPush.how().then(h => { pushHow = h; }).catch(() => {});
  function askHtml(){
    if (!askNow || askHidden() || !['ask', 'install', 'blocked'].includes(pushHow)) return '';
    const later = '<button type="button" class="gold-btn quiet" data-act="push-later">Not now</button>';
    if (pushHow === 'blocked') return `<div class="ask"><b>Notifications are blocked for this site</b><p>Turn them on in ${/iPhone|iPad/.test(navigator.userAgent) ? 'Settings › Notifications › League' : 'your browser settings'} to hear when your leg hits.</p><div class="acts">${later}</div></div>`;
    const head = '<b>Get a ping when your leg hits or dies?</b><p>Plus a reminder before legs lock, and your final score Monday night.</p>';
    if (pushHow === 'install') return `<div class="ask">${head}<ol><li>Tap Share at the bottom of Safari</li><li>Choose Add to Home Screen</li><li>Open League from your Home Screen, then You › Notifications › Notify me</li></ol><div class="acts">${later}</div></div>`;
    return `<div class="ask">${head}<div class="acts"><button type="button" class="gold-btn solid" data-act="push-on">Turn on</button>${later}</div></div>`;
  }
  /** The page draws askHtml() under your leg; its buttons come back here. */
  function askTap(act){
    if (act === 'push-later'){ try { localStorage.setItem(ASK_KEY, String(Date.now() + 30 * 864e5)); } catch { /* private mode */ } askNow = false; hooks.board(); return; }
    // Straight from the tap: Safari only shows the permission prompt then.
    rlPush.enable().then(ok => { pushHow = ok ? 'on' : Notification.permission === 'denied' ? 'blocked' : 'ask'; askNow = !ok; hooks.board(); })
      .catch(() => { askNow = false; hooks.board(); });
  }
  function drawMine(){
    if (!board) return loadError ? `<p class="empty bad">${esc(loadError)}</p>` : '<p class="empty">Loading…</p>';
    if (!getAuth()) return '<p class="empty">Sign in to enter your leg: open the link the commissioner texted you, or tap You and sign in with your code.</p>';
    if (!me()) return '<p class="empty bad">Your sign-in has run out. Tap You and sign in again.</p>';
    if (!board.players.includes(forWhom())) return '<p class="empty">Only the twelve managers in this year\'s parlay enter legs.</p>';
    const m = mine();
    if (!board.canEnter) return `<p class="empty">The legs are locked in. Text the group chat if yours needs a fix.</p>`;
    const now = m && m.bet_type !== NO_BET ? `<div class="pk-now"><div><div class="s">${forWhom() === me() ? 'Your leg' : 'Their leg'} now</div><div class="t">${esc(shownText(m))} <span class="pl-leg-odds">${fmtOdds(m.odds)}</span></div></div>${m.sheet ? '' : '<button type="button" class="link-btn" data-act="remove">Remove</button>'}</div>` : '';
    const err = saveMsg && !verdict().d ? `<p class="msg bad">${esc(saveMsg)}</p>` : '';
    if (st.typed) return now + typedForm();
    const taken = others().filter(l => l.bet_type !== NO_BET).sort((a, b) => (a.gametime || '9').localeCompare(b.gametime || '9'));
    return now + err
      + (taken.length ? `<div class="taken-line"><b>Taken:</b> ${taken.map(l => `${esc(l.player)} (${esc(takenWhat(l))})`).join(', ')}</div>` : '')
      + `<input class="in" id="f-q" data-q type="search" autocomplete="off" placeholder="Find a team or player" value="${esc(st.q)}" aria-label="Find a team or player, any sport" style="margin-bottom:10px">`
      + `<div id="chipbox"${fold(st.q) ? ' hidden' : ''}>${sportChips()}</div>`
      + `<div style="margin-top:12px"><div id="glist">${gameList()}</div></div>`
      + '<button type="button" class="link-btn" data-act="type">Can\'t find it? Type it in</button>';
  }

  // A poll landing while you type would rebuild the field under you, so the
  // redraw waits until you leave it.
  let held = false;
  // The sheet is built once and only on the page while it's open (page-common.js
  // holds pull to refresh back whenever a .sheet is there).
  const box = document.createElement('div');
  box.innerHTML = `<div class="scrim"></div><div class="sheet pk-sheet" role="dialog" aria-modal="true" aria-labelledby="pk-title" tabindex="-1">
    <div class="sheet-grab"><span></span></div>
    <div class="sheet-head pk-head"><h2 id="pk-title"></h2><button type="button" class="x" aria-label="Close">✕</button></div>
    <div class="sheet-body"><div id="mine"></div></div>
    <div class="pickbar" id="pickbar" hidden></div></div>`;
  const [scrim, sheet] = box.children, mineEl = sheet.querySelector('#mine'), titleEl = sheet.querySelector('#pk-title');
  let backTo = null;
  const isOpen = () => sheet.isConnected;
  function openLeg(name){
    target = name && name !== me() ? name : null;
    saveMsg = ''; removeArmed = 0; st = { ...blank(), sport: st.sport };
    if (!isOpen()) { backTo = document.activeElement; sheet.style.cssText = ''; document.body.append(scrim, sheet); }
    sheet.querySelector('.sheet-body').scrollTop = 0;
    held = false;
    render();
    sheet.focus({ preventScroll: true });
  }
  function closeLeg(){
    if (!isOpen()) return;
    if (slipObs) slipObs.disconnect();
    scrim.remove(); sheet.remove();
    if (backTo && backTo.isConnected) backTo.focus({ preventScroll: true });
    if (cmOn) renderCm();
  }
  scrim.addEventListener('click', () => { if (!saving) closeLeg(); });
  sheet.querySelector('.x').addEventListener('click', () => { if (!saving) closeLeg(); });
  document.addEventListener('keydown', e => {
    if (!isOpen()) return;
    if (e.key === 'Escape' && !saving) closeLeg();
    else if (e.key === 'Tab'){
      const all = [...sheet.querySelectorAll('button:not(:disabled), input, textarea')].filter(x => x.offsetParent), first = all[0], last = all[all.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === sheet)){ e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
    }
  });
  mineEl.addEventListener('focusout', () => setTimeout(() => { if (held) render(); }, 0));
  function render(){
    if (!isOpen()) return;
    const who = forWhom();
    titleEl.textContent = who && who !== me() ? `${who}'s leg` : 'Your leg';
    held = mineEl.contains(document.activeElement) && document.activeElement.matches('input, textarea');
    if (held) { refreshSlip(); return; }
    mineEl.innerHTML = drawMine();
    watchSlip();
    if (board && board.canEnter && me() && !st.typed) loadGames(st.sport);
  }

  // ---------- Your pick, pinned (audit VIII #11) ----------
  // While a pick is made but its slip (with Save) is off screen -- scrolled
  // past, or its game closed -- a bar at the foot of the sheet carries it.
  const pickbarEl = sheet.querySelector('#pickbar');
  let slipSeen = false, slipObs = null;
  const BAR_CLEAR = 70; // the bar itself
  function watchSlip(){
    if (slipObs) slipObs.disconnect();
    const b = document.getElementById('save');
    const r = b && b.getBoundingClientRect();
    slipSeen = !!r && r.top < innerHeight - BAR_CLEAR && r.bottom > 0;
    if (b && 'IntersectionObserver' in window){
      slipObs = new IntersectionObserver(es => { slipSeen = es[es.length - 1].isIntersecting; drawPickbar(); }, { rootMargin: `0px 0px -${BAR_CLEAR}px 0px` });
      slipObs.observe(b);
    }
    drawPickbar();
  }
  function drawPickbar(){
    const v = board && board.canEnter && me() && !st.typed ? verdict() : null;
    if (!v || !v.d || v.d.typed || slipSeen){ pickbarEl.hidden = true; return; }
    pickbarEl.innerHTML = `<button type="button" class="pb-text" data-pb="go">${esc(shownText(v.d))}<small>${v.ok ? `${esc(fmtOdds(v.d.odds))} · tap to see it` : 'Not finished · tap to finish it'}</small></button>
      <button type="button" class="gold-btn solid" data-pb="save"${v.ok && !saving ? '' : ' disabled'}>${saving ? 'Saving…' : 'Save'}</button>`;
    pickbarEl.hidden = false;
  }
  pickbarEl.addEventListener('click', e => {
    const b = e.target.closest('[data-pb]');
    if (!b || b.disabled || saving) return;
    if (b.dataset.pb === 'save'){ const v = verdict(); if (v.ok) send({ leg: v.d }); return; }
    st.open = st.gid;
    render();
    const slipEl = document.querySelector('.slip');
    if (slipEl) slipEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });

  // ---------- Saving ----------
  const ERRORS = {
    same: b => `${b.by} already has this leg: ${b.pick}. Pick something else.`,
    opposite: b => `${b.by} has the other side of this: ${b.pick}. Pick something else.`,
    locked: () => 'Legs are locked for the week.',
    started: () => 'That game has already started. Pick another.',
    leg_started: () => 'Your leg\'s game has started, so it\'s locked in.',
    signed_out: () => 'Your sign-in has run out. Tap You and sign in again.',
    bad_odds: () => 'Those odds don\'t look right. Use American odds, like -110 or +150.',
    bad_line: () => 'That line doesn\'t look right. Use a number, like -3.5 or 47.5.',
    not_commissioner: () => "Only a commissioner can enter someone else's leg.",
    not_a_player: () => 'Only the twelve managers in this year\'s parlay enter legs.',
  };
  async function send(body){
    saving = true; saveMsg = '';
    render();
    let res = null, out = {};
    try {
      res = await fetch(WORKER_URL + '/legs', { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify({ ...body, player: forWhom() }) });
      out = await res.json().catch(() => ({}));
    } catch { /* no connection */ }
    saving = false;
    if (out.legs) board = { ...board, ...out };
    if (res && res.ok) {
      if (isCm()) refreshFromBoard([forWhom()]);
      st = { ...blank(), sport: st.sport };
      askNow = !body.remove && forWhom() === me();
      if (navigator.vibrate) navigator.vibrate(10);
      if (!body.remove) closeLeg();
      hooks.board();
    } else {
      saveMsg = ERRORS[out.error] ? ERRORS[out.error](out) : `Couldn't save it (${res ? out.error || res.status : 'no connection'}). Try again.`;
    }
    render();
  }

  // ---------- Taps and typing ----------
  mineEl.addEventListener('click', e => {
    const t = e.target.closest('button');
    if (!t || t.disabled || saving) return;
    const d = t.dataset;
    const g = byId(st.gid);
    saveMsg = d.act === 'save' ? saveMsg : '';
    if (d.sport){ st = { ...blank(), sport: d.sport }; if (games[d.sport] === 'error') delete games[d.sport]; }
    else if (d.hit){
      const sport = d.hsport, id = d.hit, player = d.hplayer || '';
      st = { ...blank(), sport, open: id };
      // A player opens their game's player bets with their name in the filter.
      // (or, once the game's player bets are in, straight on their page).
      if (player && PROPS[sport]) { const pl = playerOf(byId(id), player); Object.assign(st, { gid: id, more: true, bet: null, pq: pl ? '' : player, player: pl ? player : null, team: pl ? pl.t : 0 }); }
      if (games[sport] === 'error') delete games[sport];
      render();
      const el = document.querySelector('.gm');
      if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    else if (d.open){
      st.open = st.open === d.open ? null : d.open;
      render();
      // An open card can start above the screen when a taller one above it closes.
      const el = st.open && document.querySelector(`.gm [data-open="${CSS.escape(st.open)}"]`);
      if (el && el.getBoundingClientRect().top < 130) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    else if (d.cell){
      const [id, bet, side] = d.cell.split('|');
      const game = byId(id);
      if (st.gid === id && st.bet === bet && String(st.side) === side && !st.more) Object.assign(st, { gid: null, bet: null, side: null });
      else { setPick(game, bet, /^\d$/.test(side) ? Number(side) : side); st.more = false; }
    }
    else if (d.more){ const was = st.gid === d.more && st.more; if (was && playersOf(g) && playersOf(g).down) delete gamePlayers[g.id]; Object.assign(st, { gid: d.more, bet: null, side: null, player: null, tds: 1, line: '', odds: '', pq: '', team: 0, step: {}, more: !was }); }
    else if (d.team){ st.team = Number(d.team); }
    else if (d.player){ Object.assign(st, { player: d.player, bet: null, side: null, tds: 1, line: '', odds: '', hr: false, step: {} }); const p = playerOf(g, d.player); if (p) st.team = p.t; }
    else if (d.act === 'players') Object.assign(st, { player: null, bet: null, side: null, tds: 1, line: '', odds: '', hr: false, step: {} });
    else if (d.tds){ const p = playerOf(g, st.player), v = p && p.td[Number(d.tds) - 1]; Object.assign(st, { bet: 'Anytime TD', tds: Number(d.tds), side: null, line: '', odds: v ?? '', hr: v != null }); }
    else if (d.yn){ const p = playerOf(g, st.player), y = p && p.yn.find(x => x[0] === d.yn); if (!y) return; Object.assign(st, { bet: d.yn, tds: 1, side: null, line: '', odds: y[1], hr: true }); }
    else if (d.ou || d.step){
      // A price tap picks that bet at the line its row is on; a stepper moves
      // the row's line, and the pick with it when the pick is that bet.
      const [bet, arg] = (d.ou || d.step).split('|'), s = betOf(g, st.player, bet);
      if (!s) return;
      if (d.step) st.step[bet] = Math.min(s[1].length - 1, Math.max(0, stepAt(s) + Number(arg)));
      else Object.assign(st, { bet, side: arg, tds: 1 });
      if (st.bet === bet){ const r = s[1][stepAt(s)], v = r[st.side === 'Over' ? 1 : 2]; Object.assign(st, { line: String(r[0]), odds: v ?? '', hr: v != null }); }
    }
    else if (d.act === 'save'){
      const v = verdict();
      if (!v.ok) return;
      send({ leg: v.d });
      return;
    }
    else if (d.act === 'type') Object.assign(st, { typed: true, odds: '' });
    else if (d.act === 'untype') st.typed = false;
    else if (d.act === 'remove'){ if (confirmRemove(t)) send({ remove: true }); return; }
    else return;
    render();
  });
  // Remove asks once, on the button itself: a second tap within 4s does it.
  let removeArmed = 0;
  function confirmRemove(btn){
    if (Date.now() - removeArmed < 4000) return true;
    removeArmed = Date.now();
    btn.textContent = 'Tap again to remove';
    setTimeout(() => { if (btn.isConnected) btn.textContent = 'Remove'; }, 4000);
    return false;
  }
  mineEl.addEventListener('input', e => {
    const t = e.target;
    if (t.dataset.f){
      st[t.dataset.f] = t.value; saveMsg = '';
      // A line Hard Rock offers brings its price with it.
      const g = t.dataset.f === 'line' && byId(st.gid), p = g ? hrAt(g) : null;
      if (p != null){ st.odds = p; const o = document.getElementById('f-odds'); if (o) o.value = fmtOdds(p); }
      // A typed line Hard Rock has moves that bet's row to it.
      const s = g && isProp(st.bet || '') ? betOf(g, st.player, st.bet) : null, at = s ? s[1].findIndex(r => r[0] === num(st.line)) : -1;
      if (at >= 0) st.step[st.bet] = at;
      refreshSlip();
    }
    else if ('q' in t.dataset){
      st.q = t.value;
      // The sport chips step aside while you search every sport.
      const chips = document.getElementById('chipbox');
      if (chips) chips.hidden = !!fold(st.q);
      runSearch();
    }
    else if ('pq' in t.dataset){
      st.pq = t.value;
      const g = byId(st.gid), box = document.getElementById('plist'), teams = document.getElementById('pteams');
      if (g && box && playersOf(g)){ box.innerHTML = playerRows(g); if (teams) teams.hidden = !!fold(st.pq); }
    }
  });

  // ---------- Commissioner: every leg, every week, on this page ----------
  // Edit the week. A signed-in commissioner (Brad,
  // Jon) edits the week in place (ed.cur against ed.orig as loaded) and one
  // bar saves the whole week through POST /parlay-entry, no PIN. Re-pick and
  // Pick go through the sportsbook board above (the Worker saves that leg
  // at once); Edit pick opens the text boxes; "Type it like the note" fills
  // the boxes from a line written the way the group chat writes a pick, and
  // every path that names a game finds its sport and kickoff on ESPN.
  const BET_TYPES = ['Money Line', 'Spread', 'Alt Spread', '1st Half Spread', 'Anytime TD', 'Total Points', 'Total Goals',
    'Total Rounds', 'Receiving Yards', 'Passing TD', 'Passing Yards', 'Receptions', 'Total Yards', 'Home Runs',
    'Player Points', 'Interceptions', 'Coin Toss'];
  // The player over/unders the board added with Hard Rock's full list.
  const MORE_OU = ['Rushing Yards', 'Rushing Attempts', 'Pass Attempts', 'Pass Completions', 'Pass + Rush Yards', 'Longest Reception', 'Longest Rush', 'Rebounds', 'Assists',
    'Threes Made', 'Steals', 'Blocks', 'Pts + Reb', 'Pts + Ast', 'Pts + Reb + Ast', 'Reb + Ast', 'Steals + Blocks', 'Goals', 'Shots on Goal', 'Saves', 'Shots', 'Shots on Target'];
  BET_TYPES.push(...MORE_OU, ...YES_BETS);
  // Which boxes a bet type uses.
  const FIELDS_FOR = {};
  ['Spread', 'Alt Spread', '1st Half Spread'].forEach(b => { FIELDS_FOR[b] = ['team', 'opponent', 'line']; });
  FIELDS_FOR['Money Line'] = ['team', 'opponent'];
  ['Total Points', 'Total Goals', 'Total Rounds'].forEach(b => { FIELDS_FOR[b] = ['team', 'opponent', 'side', 'line']; });
  ['Receiving Yards', 'Passing TD', 'Home Runs', 'Player Points', 'Interceptions', 'Total Yards', 'Receptions', 'Passing Yards', ...MORE_OU]
    .forEach(b => { FIELDS_FOR[b] = ['player_prop', 'side', 'line']; });
  ['Anytime TD', 'Coin Toss', ...YES_BETS].forEach(b => { FIELDS_FOR[b] = ['player_prop']; });
  const ALL_FIELDS = ['team', 'opponent', 'player_prop', 'line', 'side'];
  const LABELS = { team: 'Team', opponent: 'Opponent', player_prop: 'Player', line: 'Line', side: 'Side' };
  const RESULTS = ['Pending', 'Win', 'Loss', 'Void'];
  const dryRun = new URLSearchParams(location.search).has('dry');

  const ed = { year: null, week: null, orig: null, cur: null, status: '', open: new Set(), finding: new Set(),
    keys: {}, parseWhy: {}, gameWhy: {}, hint: {}, q: {}, asOf: 0, stamp: 0, steps: null };
  let stats = null;                 // GET /parlay-stats: { players, weeks }
  let cmOn = false, cmSaving = false, lockMsg = '';
  const clone = o => JSON.parse(JSON.stringify(o));
  const isCm = () => !!(board && board.commish);
  const roster = () => (stats && stats.players && stats.players.length ? stats.players : (board ? board.players : []));
  const onBoardWeek = () => !!board && ed.year === board.year && ed.week === board.week;
  const canPick = () => onBoardWeek() && !!board.canEnter;
  const weekSaved = (y, w) => !!stats && stats.weeks.some(x => x.year === y && x.week === w);
  const oddsText = o => o == null || o === '' ? '' : (Number(o) > 0 ? '+' : '') + Math.round(Number(o));
  const parseOdds = t => { const v = parseFloat(String(t).replace(/[,\s$+]/g, '')); return Number.isNaN(v) ? null : v; };
  const blankRow = () => ({ sport: '', bet_type: '', team: '', opponent: '', player_prop: '', line: '', side: '', odds: '', gametime: '', result: '', raw_pick: '' });

  // ---------- The week as rows ----------
  // A saved week as the picks table has it.
  function fromServer(d){
    const rows = {};
    for (const n of roster()) {
      const r = d.rows[n] || {};
      rows[n] = { ...blankRow(), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v == null ? '' : String(v)])),
        odds: oddsText(r.odds), gametime: (r.gametime || '').slice(0, 16) };
    }
    return { sacko: d.sacko || '', final_odds: oddsText(d.final_odds), final_payout: d.final_payout == null ? '' : String(d.final_payout), rows };
  }
  // The board's copy of one manager's leg, with the Result the picks table
  // has for the same pick.
  function boardRow(n, prev){
    const l = board.legs.find(x => x.player === n);
    if (!l) return blankRow();
    const r = { ...blankRow(), ...Object.fromEntries(['sport', 'bet_type', 'team', 'opponent', 'player_prop', 'line', 'side', 'raw_pick'].map(f => [f, l[f] == null ? '' : String(l[f])])),
      odds: oddsText(l.odds), gametime: (l.gametime || '').slice(0, 16) };
    r.result = r.bet_type === NO_BET ? 'Void' : prev && prev.bet_type === r.bet_type && prev.raw_pick === r.raw_pick ? prev.result : '';
    return r;
  }
  function buildBase(d){
    const base = d ? fromServer(d) : { sacko: '', final_odds: '', final_payout: '', rows: Object.fromEntries(roster().map(n => [n, blankRow()])) };
    if (onBoardWeek()) {
      for (const n of roster()) base.rows[n] = boardRow(n, base.rows[n]);
      const m = board.meta;
      if (m) Object.assign(base, { sacko: m.sacko || '', final_odds: oddsText(m.final_odds), final_payout: m.final_payout == null ? '' : String(m.final_payout) });
    }
    return base;
  }
  const isChanged = n => JSON.stringify(ed.cur.rows[n]) !== JSON.stringify(ed.orig.rows[n]);
  const weekChanged = () => ['sacko', 'final_odds', 'final_payout'].some(k => ed.cur[k] !== ed.orig[k]);
  const changeCount = () => ed.cur ? roster().filter(isChanged).length + (weekChanged() ? 1 : 0) : 0;
  const gkey = r => [r.bet_type, r.team, r.opponent, r.player_prop].join('|');
  const setKeys = () => { ed.keys = {}; for (const n of roster()) if (ed.cur.rows[n].bet_type) ed.keys[n] = gkey(ed.cur.rows[n]); };

  async function loadWeek(year, week){
    Object.assign(ed, { year, week, orig: null, cur: null, status: 'Loading…', open: new Set(), finding: new Set(),
      keys: {}, parseWhy: {}, gameWhy: {}, hint: {}, q: {}, steps: null, asOf: board ? board.asOf : 0 });
    const stamp = ++ed.stamp;
    renderCm();
    let d = null;
    try {
      const res = await fetch(`${WORKER_URL}/parlay-week?year=${year}&week=${week}`, { cache: 'no-store' });
      if (res.ok) d = await res.json();
      else if (res.status !== 404) throw new Error(String(res.status));
    } catch {
      if (stamp === ed.stamp) { ed.status = "Couldn't load that week. Try again."; renderCm(); }
      return;
    }
    if (stamp !== ed.stamp) return;   // switched again meanwhile
    ed.orig = buildBase(d);
    ed.cur = clone(ed.orig);
    ed.status = '';
    setKeys();
    renderCm();
  }

  // The board moved (a manager saved, or a Pick above): rows the commissioner
  // hasn't touched follow it; a row being edited keeps its boxes.
  function refreshFromBoard(only){
    if (!ed.orig || !onBoardWeek() || cmSaving) return;
    if (!only) ed.asOf = board.asOf;
    for (const n of only || roster()) {
      const nb = boardRow(n, ed.orig.rows[n]);
      if (JSON.stringify(nb) === JSON.stringify(ed.orig.rows[n])) continue;
      const touched = isChanged(n);
      ed.orig.rows[n] = nb;
      if (!touched) { ed.cur.rows[n] = clone(nb); if (nb.bet_type) ed.keys[n] = gkey(nb); else delete ed.keys[n]; }
    }
    renderCm();
  }

  // ---------- Finding the game ----------
  // Sport and kickoff come from ESPN for every row whose teams or player
  // changed (parlay-note.js). A game
  // it can't find leaves the boxes as they are and says why.
  async function lookRow(n, canon){
    const r = ed.cur && ed.cur.rows[n];
    if (!r || !r.bet_type || !((r.team && r.opponent) || r.player_prop) || !BET_TYPES.includes(r.bet_type)) return;
    const key = gkey(r);
    if (!canon && ed.keys[n] === key) return;
    ed.keys[n] = key;
    ed.finding.add(n);
    renderCm();
    const stamp = ed.stamp;
    let res;
    try { res = await ParlayNote.findGame({ bet_type: r.bet_type, team: r.team, opponent: r.opponent, player_prop: r.player_prop }); }
    catch { res = { found: false, why: "ESPN didn't answer. Try again in a minute." }; }
    if (stamp !== ed.stamp) return;
    ed.finding.delete(n);
    const now = ed.cur.rows[n];
    if (gkey(now) !== key) { renderCm(); return; }   // edited again: the newer lookup rules
    if (res.found) {
      now.sport = res.sport;
      now.gametime = res.gametime.slice(0, 16);
      // ESPN's own spelling of the teams (and a ranked team's #), as a pasted note always got.
      if (canon && res.team) { now.team = res.team; now.opponent = res.opponent; ed.keys[n] = gkey(now); }
      delete ed.gameWhy[n];
    } else {
      ed.gameWhy[n] = res.why;
      if (/didn't answer/.test(res.why)) delete ed.keys[n];   // not an answer: the next edit tries again
    }
    renderCm();
  }

  /** "Spread: Bills -5 vs. Raiders (-110)" typed into one row's box. */
  function fillFromText(n){
    const text = (ed.q[n] || '').trim();
    if (!text) return;
    const p = ParlayNote.parse(`${n}: ${text}`, roster()).picks[n];
    const bad = t => { ed.hint[n] = { bad: true, t }; renderCm(); };
    if (!p) return bad('Start with the bet type, like Spread: Bills -5 vs. Raiders (-110).');
    if (!BET_TYPES.includes(p.bet_type)) return bad(p.why);
    const r = ed.cur.rows[n];
    Object.assign(r, { bet_type: p.bet_type, team: p.team, opponent: p.opponent, player_prop: p.player_prop, line: p.line, side: p.side,
      odds: p.odds == null ? r.odds : oddsText(p.odds) });
    delete ed.parseWhy[n];
    ed.hint[n] = p.ok ? { t: 'Filled the boxes.' } : { bad: true, t: `${p.why}. Finish the boxes by hand.` };
    if (p.ok) ed.q[n] = '';
    lookRow(n, true);
    renderCm();
  }

  // ---------- Drawing ----------
  const fmtRowOdds = r => fmtOdds(parseOdds(r.odds)) || '—';
  function rowWhy(n){ return [ed.parseWhy[n], ed.gameWhy[n]].filter(Boolean); }
  const act = (a, n, label) => `<button type="button" class="link-btn" data-act="${a}" data-p="${esc(n)}">${label}</button>`;

  function editForm(n){
    const r = ed.cur.rows[n];
    const fields = r.bet_type ? (FIELDS_FOR[r.bet_type] || ALL_FIELDS) : [];
    const withCur = (list, v) => v && !list.includes(v) ? [...list, v] : list;
    const opt = (list, v) => list.map(x => `<option value="${esc(x)}"${x === v ? ' selected' : ''}>${esc(x || '—')}</option>`).join('');
    const sel = (f, list) => `<select class="in" data-p="${esc(n)}" data-f="${f}">${opt(withCur(list, r[f]), r[f])}</select>`;
    const inp = (f, extra = '') => `<input class="in" data-p="${esc(n)}" data-f="${f}" value="${esc(r[f])}" autocomplete="off" ${extra}>`;
    const fld = (label, html, cls = '') => `<label class="field ${cls}"><span>${label}</span>${html}</label>`;
    const was = ed.orig.rows[n];
    const typed = was.bet_type === 'Other' ? `<div class="typed-q"><small>They typed</small>“${esc(was.player_prop)}”</div>` : '';
    const h = ed.hint[n];
    return `<div class="edit-form">${typed}
      <div class="fill-row"><label class="field"><span>Type it like the note (optional)</span>
        <input class="in" data-q="${esc(n)}" value="${esc(ed.q[n] || '')}" placeholder="Spread: Bills -5 vs. Raiders (-110)" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <button type="button" class="gold-btn quiet" data-act="fill" data-p="${esc(n)}">Fill</button></div>
      ${h ? `<div class="hint${h.bad ? ' bad' : ''}">${esc(h.t)}</div>` : ''}
      <div class="two">
        ${fld('Bet type', sel('bet_type', ['', ...BET_TYPES]))}
        ${fld('Sport', sel('sport', ['', ...ParlayNote.SPORTS]))}
        ${fields.map(f => f === 'side' ? fld('Side', sel('side', ['', 'Over', 'Under']))
          : fld(LABELS[f], inp(f, f === 'line' ? 'inputmode="numbers-and-punctuation"' : ''), f === 'player_prop' ? 'full' : '')).join('')}
        ${fld('Odds', inp('odds', 'inputmode="numbers-and-punctuation" placeholder="-110"'))}
        ${fld('Kickoff (Eastern)', inp('gametime', 'type="datetime-local" step="60"'), 'full')}
      </div></div>`;
  }

  function cmRow(n){
    const r = ed.cur.rows[n];
    if (r.bet_type === NO_BET) {
      return `<div class="pl-leg out${isChanged(n) ? ' changed' : ''}${n === me() ? ' me' : ''}">
        <div class="pl-leg-top"><span class="pl-leg-name">${esc(n)}</span><span class="pl-leg-odds">No bet</span></div>
        <div class="res-row"><span class="fine" style="margin:0">Off the slip, like a void</span><span class="btns">${(canPick() ? act('pick', n, 'Pick') : '') + act('nobet-undo', n, 'Undo')}</span></div></div>`;
    }
    const has = !!r.bet_type, open = ed.open.has(n);
    const why = rowWhy(n);
    const bad = has && why.length > 0;
    let game = '';
    if (has) {
      if (ed.finding.has(n)) game = '<span class="leg-wait">Finding the game…</span>';
      else if (r.gametime) game = `<span><span class="sport">${esc(r.sport || '—')}</span> · ${esc(kick(r.gametime + ':00'))}</span>`;
      else game = '<span style="color:var(--loss);font-weight:600">No game time</span>';
      if (ed.orig.rows[n].bet_type === 'Other' && r.bet_type === 'Other') game = '<span class="badge gold">Typed in</span>' + (r.gametime ? game : '');
    }
    const results = has && !(onBoardWeek() && board.open)
      ? `<div class="seg" data-res="${esc(n)}">${RESULTS.map(x => `<button type="button" data-v="${x}" class="${(r.result || 'Pending') === x ? 'on' : ''}">${x}</button>`).join('')}</div>` : '<span></span>';
    const btns = (canPick() ? act('pick', n, has ? 'Re-pick' : 'Pick') : '') + (has || open ? '' : act('nobet', n, 'No bet')) + act('edit', n, open ? 'Done' : has ? 'Edit pick' : 'Edit');
    const l = { ...r, odds: parseOdds(r.odds) };
    return `<div class="pl-leg${has ? '' : ' out'}${isChanged(n) ? ' changed' : ''}${bad ? ' bad' : ''}${n === me() ? ' me' : ''}">
      <div class="pl-leg-top"><span class="pl-leg-name">${esc(n)}</span><span class="pl-leg-odds">${has ? fmtRowOdds(r) : 'Not in yet'}</span></div>
      ${has ? `<div class="pl-leg-bet">${betHtml(l)}</div>` : ''}
      ${game ? `<div class="pl-leg-game">${game}</div>` : ''}
      ${has ? why.map(w => `<div class="leg-why">${esc(w)}</div>`).join('') : ''}
      <div class="res-row">${results}<span class="btns">${btns}</span></div>
      ${open ? editForm(n) : ''}</div>`;
  }

  function weekCardHtml(){
    const c = ed.cur;
    const body = !c ? `<p class="empty${/Couldn/.test(ed.status) ? ' bad' : ''}">${esc(ed.status || 'Loading…')}</p>`
      : `<div class="meta-grid">
        <label class="field"><span>Sacko</span><select class="in" data-w="sacko">${['', ...roster()].map(p => `<option value="${esc(p)}"${p === c.sacko ? ' selected' : ''}>${esc(p || '—')}</option>`).join('')}</select></label>
        <label class="field"><span>Final odds</span><input class="in" data-w="final_odds" value="${esc(c.final_odds)}" inputmode="numbers-and-punctuation" autocomplete="off" placeholder="+478887"></label>
        <label class="field"><span>Final payout</span><input class="in" data-w="final_payout" value="${esc(c.final_payout)}" inputmode="decimal" autocomplete="off" placeholder="95797.48"></label>
      </div>
      ${lockMsg ? `<p class="fine">${esc(lockMsg)}</p>` : ''}${onBoardWeek() ? pricedHtml() : ''}`;
    return ['The bet', body];
  }
  // Shut to members: locked by a commissioner, or past Thursday 5 PM and not
  // reopened (for a commissioner, `open` is just the members' window).
  function shut(){ return board.locked || !board.open; }

  // What the lock (Lock legs, or Thursday 5 PM on its own) found on Hard
  // Rock: the legs it repriced, and the ones it left as entered, to check
  // against the bet slip by hand.
  function pricedHtml(){
    const p = shut() && board.priced;
    if (!p || !p.legs || !p.legs.length) return '';
    const found = p.legs.filter(x => x.how === 'updated' || x.how === 'same');
    const changed = p.legs.filter(x => x.how === 'updated'), check = p.legs.filter(x => x.how === 'moved' || x.how === 'kept');
    const row = (x, odds) => `<div class="pr-row"><span>${esc(x.player)}<small>${esc(x.why || x.pick)}</small></span><span class="pr-odds">${odds}</span></div>`;
    return `<div class="priced"><p class="fine" style="margin-top:0">Hard Rock odds pulled ${esc(etWhen(p.at))}: <b>${found.length} of ${p.legs.length}</b> legs found, ${changed.length ? `${changed.length} changed` : 'none changed'}.</p>
      ${changed.length ? `<h4>Changed</h4>${changed.map(x => row(x, `<s>${fmtOdds(x.was)}</s><b>${fmtOdds(x.odds)}</b>`)).join('')}` : ''}
      ${check.length ? `<h4>Check by hand</h4>${check.map(x => row(x, fmtOdds(x.was) || '—')).join('')}` : ''}</div>`;
  }

  const weekCardEl = document.getElementById('week-body'), weekTitleEl = document.getElementById('week-title');
  const boardEl = document.getElementById('board'), barEl = document.getElementById('savebar');
  const inField = el => el.contains(document.activeElement) && document.activeElement.matches('input, select, textarea');
  let cmHeld = false;
  function renderCm(){
    if (!isCm() || !cmOn) return;
    barHtml();
    // No redraw out from under a field you're typing in; it waits for you to leave.
    cmHeld = [weekCardEl, boardEl].some(inField);
    if (cmHeld) return;
    const [title, body] = weekCardHtml();
    weekTitleEl.innerHTML = title;
    weekCardEl.innerHTML = body;
    const n = changeCount();
    document.getElementById('board-title').innerHTML = `<span>Week ${ed.week || board.week}</span>${ed.cur ? `<span class="chip${n ? ' gold' : ''}">${n ? `${n} change${n === 1 ? '' : 's'}` : 'No changes'}</span>` : ''}`;
    if (!ed.cur) boardEl.innerHTML = `<p class="empty${/Couldn/.test(ed.status) ? ' bad' : ''}">${esc(ed.status || 'Loading…')}</p>`;
    else {
      const o = ed.orig.rows;
      const order = roster().slice().sort((a, b) => (!!o[b].bet_type - !!o[a].bet_type) || (o[a].gametime || '9').localeCompare(o[b].gametime || '9') || a.localeCompare(b));
      boardEl.innerHTML = order.map(cmRow).join('') + (ed.steps ? `<div class="steps">${ed.steps.map(([s, t]) => `<p class="msg${s === 'fail' ? ' bad' : s === 'done' ? ' ok' : ''}">${t}</p>`).join('')}</div>` : '');
    }
  }
  function barHtml(){
    const n = changeCount();
    barEl.hidden = !cmOn || !ed.cur || !(n || cmSaving);
    if (barEl.hidden) return;
    const mode = weekSaved(ed.year, ed.week) ? 'edit' : 'new';
    const label = cmSaving ? 'Saving…' : ed.finding.size ? 'Finding games…' : mode === 'new' ? `Save Week ${ed.week}` : 'Save changes';
    barEl.innerHTML = `<span>${n} change${n === 1 ? '' : 's'}<small>Nothing is saved until you tap.</small></span>
      <button type="button" class="gold-btn solid" data-act="save"${cmSaving || ed.finding.size || !stats ? ' disabled' : ''}>${label}</button>`;
  }
  for (const el of [weekCardEl, boardEl]) el.addEventListener('focusout', () => setTimeout(() => { if (cmHeld) renderCm(); }, 0));
  addEventListener('beforeunload', e => { if (cmOn && ed.cur && changeCount() && !cmSaving) e.preventDefault(); });

  // ---------- Week and numbers ----------
  // Nothing unsaved, or you're fine losing it.
  const okToLeave = () => !cmOn || !ed.cur || !changeCount() || confirm(`Drop your unsaved changes to ${ed.year} Week ${ed.week}?`);
  function startEdit(year, week){ cmOn = true; lockMsg = ''; return loadWeek(year, week); }
  function stopEdit(){ cmOn = false; barEl.hidden = true; Object.assign(ed, { orig: null, cur: null, year: null, week: null }); ed.stamp++; }
  // Locking pulls Hard Rock's price for every leg; the week editor then
  // shows what moved, with the Sacko, odds and payout to fill in.
  async function setLock(lock){
    let res = null, out = {};
    try {
      res = await fetch(WORKER_URL + '/legs/lock', { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify({ locked: lock }) });
      out = await res.json().catch(() => ({}));
    } catch { /* no connection */ }
    if (out.legs) board = { ...board, ...out };
    if (!res || !res.ok) return `Couldn't change the lock (${res ? out.error || res.status : 'no connection'}). Try again.`;
    if (cmOn && out.legs) refreshFromBoard();
    return '';
  }
  document.getElementById('week-card').addEventListener('change', e => {
    const k = e.target.dataset.w;
    if (!k || !ed.cur) return;
    ed.cur[k] = e.target.value;
    if (e.target.matches('select')) e.target.blur();
    renderCm();
  });
  document.getElementById('week-card').addEventListener('input', e => {
    const k = e.target.dataset.w;
    if (k && ed.cur) { ed.cur[k] = e.target.value; barHtml(); }
  });

  // ---------- The rows ----------
  boardEl.addEventListener('click', e => {
    const seg = e.target.closest('[data-res] button');
    if (seg && ed.cur) { ed.cur.rows[seg.parentElement.dataset.res].result = seg.dataset.v; renderCm(); return; }
    const b = e.target.closest('[data-act]');
    if (!b || !ed.cur) return;
    const n = b.dataset.p;
    if (b.dataset.act === 'edit') { if (ed.open.has(n)) ed.open.delete(n); else ed.open.add(n); renderCm(); }
    else if (b.dataset.act === 'pick' && !saving) openLeg(n);
    else if (b.dataset.act === 'fill') fillFromText(n);
    else if (b.dataset.act === 'nobet' || b.dataset.act === 'nobet-undo') {
      ed.cur.rows[n] = b.dataset.act === 'nobet' ? { ...blankRow(), bet_type: NO_BET, raw_pick: 'No bet', result: 'Void' } : blankRow();
      ed.open.delete(n); delete ed.keys[n]; delete ed.parseWhy[n]; delete ed.gameWhy[n]; delete ed.hint[n];
      renderCm();
    }
  });
  boardEl.addEventListener('input', e => {
    const t = e.target;
    if (t.dataset.q != null && 'q' in t.dataset) ed.q[t.dataset.q] = t.value;
    else if (t.dataset.f && ed.cur) { ed.cur.rows[t.dataset.p][t.dataset.f] = t.value; delete ed.parseWhy[t.dataset.p]; barHtml(); }
  });
  boardEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && 'q' in e.target.dataset) { e.preventDefault(); const n = e.target.dataset.q; e.target.blur(); fillFromText(n); }
  });
  boardEl.addEventListener('change', e => {
    const t = e.target, n = t.dataset.p;
    if (!ed.cur || !t.dataset.f) return;
    const r = ed.cur.rows[n];
    if (t.dataset.f === 'bet_type') {
      // Clear the boxes the new bet type doesn't use.
      const keep = FIELDS_FOR[t.value] || ALL_FIELDS;
      ALL_FIELDS.forEach(f => { if (!keep.includes(f)) r[f] = ''; });
      if (!t.value) { Object.assign(r, { ...blankRow(), raw_pick: r.raw_pick }); delete ed.gameWhy[n]; }
    }
    r[t.dataset.f] = t.value;
    delete ed.parseWhy[n];
    if (['bet_type', 'team', 'opponent', 'player_prop'].includes(t.dataset.f)) lookRow(n);
    if (t.matches('select')) t.blur();   // a pick from a list is finished; redraw now
    renderCm();
  });

  // ---------- Save ----------
  // A row's Raw Pick, when it has none yet, reads the way the note writes it.
  const rawFor = r => r.raw_pick || (r.bet_type ? `${pickText({ ...r, odds: parseOdds(r.odds) })} (${fmtRowOdds(r)})` : '');
  function editPayload(){
    const rows = {};
    for (const n of roster()) {
      const r = ed.cur.rows[n];
      rows[n] = { ...r, odds: parseOdds(r.odds), gametime: r.gametime ? `${r.gametime}:00` : '', raw_pick: rawFor(r),
        result: r.bet_type ? (r.result || 'Pending') : '' };
    }
    const payout = parseFloat(String(ed.cur.final_payout).replace(/[$,\s]/g, ''));
    return { sacko: ed.cur.sacko, final_odds: parseOdds(ed.cur.final_odds), final_payout: Number.isNaN(payout) ? null : payout, rows };
  }
  const SAVE_ERRORS = {
    wrong_pin: () => 'Your sign-in has run out. Tap You and sign in again.',
    not_configured: () => 'Your sign-in has run out. Tap You and sign in again.',
    cooldown: b => `Just saved. Try again in ${b.retryAfterSeconds}s.`,
  };
  const steps = list => { ed.steps = list; renderCm(); };

  async function saveWeek(){
    if (cmSaving || !ed.cur || !changeCount() || ed.finding.size || !stats) return;
    const year = ed.year, week = ed.week, mode = weekSaved(year, week) ? 'edit' : 'new';
    const sent = clone(ed.cur);
    const body = { picks: { year, week, mode, loaded_at: ed.asOf, dry_run: dryRun, ...editPayload() } };
    cmSaving = true;
    steps([['', 'Sending…']]);
    let res = null, out = {};
    try {
      res = await fetch(WORKER_URL + '/parlay-entry', { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify(body) });
      out = await res.json().catch(() => ({}));
    } catch { /* no connection */ }
    if (!res || !res.ok) {
      cmSaving = false;
      steps([['fail', esc(res && SAVE_ERRORS[out.error] ? SAVE_ERRORS[out.error](out) : `Couldn't send it (${res ? out.error || res.status : 'no connection'}). Try again.`)]]);
      return;
    }
    const label = `${year} Week ${week}`;
    if (body.picks.dry_run) { cmSaving = false; steps([['done', `${label} checks out. Dry run, so nothing was saved.`]]); return; }
    // Saved, straight into the picks table (audit X #26): what was sent is the new baseline.
    if (ed.year === year && ed.week === week && ed.orig) ed.orig = clone(sent);
    cmSaving = false;
    steps([['done', `Saved ${label}.`]]);
    // A new week is saved now, so the next save edits it.
    hooks.saved();
  }
  barEl.addEventListener('click', e => { if (e.target.closest('[data-act="save"]')) saveWeek(); });

  // ---------- Start ----------
  addEventListener('rl-auth', loadBoard);
  // Everyone else's legs land while you look: every 45 seconds, and on return.
  setInterval(() => { if (document.visibilityState === 'visible' && !saving) { loadBoard(); refreshLines(); } }, 45000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { loadBoard(); refreshLines(); } });

  return {
    /** hooks: board() when the week's legs change, saved() after a week is saved. */
    start: h => { hooks = h; return loadBoard(); },
    load: loadBoard, board: () => board, setStats: d => { stats = d; if (cmOn && ed.cur) renderCm(); },
    openLeg, isCm, shut, setLock, askHtml, askTap,
    startEdit, stopEdit, okToLeave,
  };
})();
