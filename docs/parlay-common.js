// Parlay leg helpers shared by Parlay Results and Parlay Stats' Managers
// tab: what kind of bet a pick is, and the final-score pill a graded leg
// shows ("17-10", "44", "1 TD", "Pereira · Round 1"). Loaded after
// page-common.js (esc). Moved out of parlay-results.html so both pages
// draw a leg's result the same way.

// reconstructPickText (worker/src/parlayStats.js) writes every pick as
// "{bet type}: {details}", for bet types it knows and for ones it doesn't,
// and a pick with no bet type is never published -- so the prefix is always
// there to read.
const betTypeOf = p => String(p.pick || '').split(':')[0].trim();
// An over/under on a game's combined score. Mirrors parlay_note_parser.py's
// TOTAL_VS. A UFC "Total Rounds" bet is in that set but has no two scores to
// add -- the round a fight ended in is the one number there, and its graded
// detail reads "<winner> won (round 3)" -- so it simply never matches the
// two-score shape the sum below looks for.
const TOTAL_BET_TYPES = new Set(['Total Points', 'Total Goals', 'Total Rounds']);
// The bets that grade off one player's stat line rather than a game's score
// -- parlay_note_parser.py's PLAYER_OU plus PLAYER_ONLY.
const PLAYER_BET_TYPES = new Set(['Receiving Yards', 'Passing TD', 'Home Runs', 'Player Points',
  'Interceptions', 'Total Yards', 'Receptions', 'Passing Yards', 'Anytime TD', 'Coin Toss',
  'First TD', 'Last TD', 'TD Both Halves', 'Double Double', 'Triple Double', 'First Basket', 'First Goal',
  'Rushing Yards', 'Rushing Attempts', 'Pass Attempts', 'Pass Completions', 'Pass + Rush Yards', 'Longest Reception', 'Longest Rush', 'Rebounds', 'Assists', 'Threes Made', 'Steals',
  'Blocks', 'Pts + Reb', 'Pts + Ast', 'Pts + Reb + Ast', 'Reb + Ast', 'Steals + Blocks', 'Goals', 'Shots on Goal', 'Saves', 'Shots', 'Shots on Target']);
const isTotalBet = p => TOTAL_BET_TYPES.has(betTypeOf(p));
// What a live prop's running stat counts, [one, many] -- "1 TD", "0 TDs".
const PROP_STAT_UNITS = {
  'Anytime TD': ['TD', 'TDs'], 'Passing TD': ['Pass TD', 'Pass TDs'],
  'Passing Yards': ['Pass Yd', 'Pass Yds'], 'Receiving Yards': ['Rec Yd', 'Rec Yds'], 'Total Yards': ['Yd', 'Yds'],
  'Receptions': ['Rec', 'Rec'], 'Interceptions': ['INT', 'INTs'], 'Home Runs': ['HR', 'HRs'], 'Player Points': ['Pt', 'Pts'],
  'Rushing Yards': ['Rush Yd', 'Rush Yds'], 'Rushing Attempts': ['Carry', 'Carries'], 'Pass Attempts': ['Att', 'Att'],
  'Pass Completions': ['Comp', 'Comp'], 'Pass + Rush Yards': ['Yd', 'Yds'], 'Longest Reception': ['Yd Long', 'Yd Long'],
  'Longest Rush': ['Yd Long', 'Yd Long'], 'Rebounds': ['Reb', 'Reb'], 'Assists': ['Ast', 'Ast'], 'Threes Made': ['3PM', '3PM'],
  'Steals': ['Stl', 'Stl'], 'Blocks': ['Blk', 'Blk'], 'Pts + Reb': ['P+R', 'P+R'], 'Pts + Ast': ['P+A', 'P+A'],
  'Pts + Reb + Ast': ['PRA', 'PRA'], 'Reb + Ast': ['R+A', 'R+A'], 'Steals + Blocks': ['S+B', 'S+B'], 'Goals': ['Goal', 'Goals'],
  'Shots on Goal': ['Shot', 'Shots'], 'Saves': ['Save', 'Saves'], 'Shots': ['Shot', 'Shots'], 'Shots on Target': ['On Target', 'On Target'],
};

// Rewrites the graded detail -- free text out of the sheet's Grade Detail
// column, written by the grader (worker/src/parlayGrade.js) -- into what the chip shows.
// The sheet keeps the original wording as the audit trail; this is purely
// how it reads on the page, which is also why every past leg picks these
// up with no backfill.
function finalChipText(p, detail) {
  const bet = betTypeOf(p);

  // A totals bet is about the combined number, so "17-27" becomes 44.
  if (TOTAL_BET_TYPES.has(bet)) {
    detail = detail.replace(/^(\d+)\s*-\s*(\d+)\b/, (_m, a, b) => String(Number(a) + Number(b)));
  }

  // A player prop grades to "<player>: <stat>". The player's name is
  // already on the bet line beside it, while what the number measures
  // isn't -- so it reads the way the live stat did: "64 Rec Yds", "1 TD".
  // A bet type with no unit takes the label's place: "Coin Toss: 1".
  if (PLAYER_BET_TYPES.has(bet)) {
    detail = detail.replace(/^.+?:\s*(-?\d+(?:\.\d+)?)$/, (_m, n) => {
      const units = PROP_STAT_UNITS[bet];
      return units ? `${n} ${Number(n) === 1 ? units[0] : units[1]}` : `${bet}: ${n}`;
    });
  }

  // A UFC bout grades to "Pereira won (round 1)" -- tightened to
  // "Pereira · Round 1", the same middot separator the rest of the site
  // uses between a fact and its qualifier. A decision with no round
  // recorded keeps its plain "<winner> won".
  detail = detail.replace(/^(.+?)\s+won\s*\(round\s*(\d+(?:\.\d+)?)\)$/i,
    (_m, who, round) => `${who} · Round ${round}`);

  return detail;
}

// The pill beside the status: what the leg was graded from. Empty string
// until the leg is actually decided -- a live leg gets livePillHtml in the
// same spot instead, and a leg that hasn't kicked off gets nothing.
function finalChipHtml(p) {
  if (p.result !== 'Win' && p.result !== 'Loss' && p.result !== 'Void') return '';
  // A voided prop's detail is "<player>: DNP"; the player's already on the bet line.
  if (p.result === 'Void') return /:\s*DNP$/i.test(p.detail || '') ? '<span class="fin">DNP</span>' : '';
  // the grader writes a score-graded detail as "17-10 final";
  // the chip is already in the verdict's own slot, so a trailing "final"
  // in the value would be saying it twice. Other shapes (a prop's
  // "Player: 2", a 1st-half score, a UFC result) never end in that word.
  const raw = (p.detail || '').replace(/\s*\bfinal\b\s*$/i, '').trim();
  if (!raw) return '';
  const text = finalChipText(p, raw);
  // Digits, and a prop's short "64 Rec Yds", get the condensed scoreboard
  // face; anything else with words in it takes the body face a size down
  // -- see .fin.is-text. Either may shrink before the status does.
  const unitText = PLAYER_BET_TYPES.has(betTypeOf(p)) && /^-?\d+(\.\d+)?\s\S/.test(text) && text.length <= 12;
  const cls = /^[\d\s.–—-]+$/.test(text) || unitText ? 'fin' : 'fin is-text';
  return `<span class="${cls}" title="${esc(text)}">${esc(text)}</span>`;
}

// The parlay pages' number formats, once (audit X #33; they were copied
// into Parlay Results and Parlay Stats): odds "+1,250", money "$54,513",
// a rate "40.7%".
function fmtOdds(o) {
  if (o === null || o === undefined) return '—';
  const n = Math.round(o);
  return (n > 0 ? '+' : '') + n.toLocaleString();
}
function fmtMoney(n) {
  if (n === null || n === undefined) return '—';
  return '$' + Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 });
}
function fmtPct(n) {
  return n === null || n === undefined ? '—' : Number(n).toFixed(1) + '%';
}

// ---------- The logo or face behind a leg ----------
// Found from the words of the bet: a team bet has the team's logo, a total
// both teams', an NFL player bet the player's face. ESPN's team lists and
// photos, and the site's own player list. A leg it can't place has none.
const LegArt = (() => {
  const PATH = { NFL: 'football/nfl', NCAAF: 'football/college-football', NBA: 'basketball/nba', NCAAM: 'basketball/mens-college-basketball', NHL: 'hockey/nhl', MLB: 'baseball/mlb' };
  const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/^#\d+\s*/, '').replace(/[^a-z0-9]/g, '');
  // How the league writes a few teams.
  const ALSO = { buccs: 'buccaneers', bucs: 'buccaneers', niners: '49ers', preds: 'predators', pitt: 'pittsburgh', wv: 'westvirginia', pats: 'patriots', jags: 'jaguars', commies: 'commanders', cavs: 'cavaliers', mavs: 'mavericks', wolves: 'timberwolves', sixers: '76ers', miss: 'olemiss' };
  const teams = {}, seen = new Map();
  let faces = null;
  const read = url => fetch(url).then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json(); });
  function teamsOf(sport) {
    return teams[sport] = teams[sport] || read(`https://site.web.api.espn.com/apis/site/v2/sports/${PATH[sport]}/teams?limit=1000`).then(d => {
      const m = new Map(), list = d.sports[0].leagues[0].teams.map(x => x.team);
      // Full names first; a nickname only counts where the league has one of each (the pros).
      for (const key of ['displayName', 'shortDisplayName', 'location', 'nickname', 'abbreviation', ...(/^NCAA/.test(sport) ? [] : ['name'])]) for (const t of list) {
        const n = fold(t[key]), logo = (t.logos || []).find(l => (l.rel || []).includes('dark')) || (t.logos || [])[0];
        if (n && logo && !m.has(n)) m.set(n, logo.href);
      }
      return m;
    }).catch(err => { delete teams[sport]; throw err; });
  }
  const faceList = () => faces = faces || read('data/players-index.json').then(d => new Map(d.players.map(p => [fold(p[1]), p[0]]))).catch(err => { faces = null; throw err; });
  function subject(p) {
    const type = betTypeOf(p), text = String(p.pick || ''), rest = text.slice(text.indexOf(':') + 1).trim().replace(/^(Over|Under)\s+[\d.]+\s*/i, ''), [a, b] = rest.split(/ vs\.? /);
    const bare = (s = '') => s.replace(/\s+([+-]?\d+(\.\d+)?|PK)$/i, '').trim();
    if (TOTAL_BET_TYPES.has(type)) return { teams: [bare(a), bare(b)].filter(Boolean) };
    return b || type === 'Coin Toss' ? { teams: [bare(a)] } : { teams: [], player: bare(a).replace(/^\dx\s+/, '') };
  }
  async function find(p) {
    const s = subject(p);
    if (s.player) {
      const id = p.sport === 'NFL' ? (await faceList()).get(fold(s.player)) : null;
      return id ? { face: `https://a.espncdn.com/combiner/i?img=/i/headshots/nfl/players/full/${id}.png&w=96&h=70` } : null;
    }
    if (!PATH[p.sport]) return null;
    const m = await teamsOf(p.sport), logos = s.teams.map(t => m.get(ALSO[fold(t)]) || m.get(fold(t))).filter(Boolean);
    return logos.length ? { logos } : null;
  }
  const key = p => `${p.sport}|${p.pick}`;
  return {
    /** The picture for a leg ({ sport, pick }), or '' until load() has found one. */
    html(p) {
      const a = seen.get(key(p));
      if (!a) return '';
      const img = src => `<img src="${esc(src)}" alt="" onerror="this.remove()">`;
      return a.face ? `<span class="leg-art face" aria-hidden="true">${img(a.face)}</span>` : `<span class="leg-art${a.logos.length > 1 ? ' two' : ''}" aria-hidden="true">${a.logos.map(img).join('')}</span>`;
    },
    /** Looks up any legs not seen yet; true if there's something new to draw. */
    async load(list) {
      const todo = list.filter(p => String(p.pick || '').includes(':') && !seen.has(key(p)));
      const got = await Promise.all(todo.map(p => find(p).then(a => { seen.set(key(p), a); return !!a; }).catch(() => false)));
      return got.some(Boolean);
    },
  };
})();
