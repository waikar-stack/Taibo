import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, deleteField, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { GAME_TYPES, ballValue } from "./rules.js";

/* ---------- Helpers ---------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isNum = v => typeof v === 'number' && isFinite(v);
const fmt = x => Number.isInteger(x) ? String(x) : x.toFixed(1);
const DEL = Symbol('delete');
const LEGACY = '_legacy';
const defaults = () => ({ scoring: 'game', ties: 'top', basis: 'played', fee: 20, currency: '/=' });
const LOCAL_KEY = 'league-table-v1';
const today = () => new Date().toISOString().slice(0, 10);
const shortDate = d => d ? new Date(d + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
const longDate = d => d ? new Date(d + 'T00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }) : 'No date set';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const BALL = ['#F2B705', '#1F4FB0', '#C8231E', '#5B2C83', '#E8731A', '#1E7A3C', '#7A1F1F', '#111111'];
const ball = (n, size = '') => {
  const k = n <= 8 ? 'solid' : n <= 15 ? 'stripe' : 'cue';
  const c = n <= 8 ? BALL[n - 1] : n <= 15 ? BALL[n - 9] : '#F4F1EA';
  return `<span class="ball ${k} ${size}" style="--c:${c}" role="img" aria-label="${n}"><span>${n}</span></span>`;
};
const chalkUrl = mid => `chalk.html?league=${encodeURIComponent(currentId)}&md=${encodeURIComponent(mid)}`;
const names = list => list.map(p => esc(p.name)).join(' & ');

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}
function show(id) { ['loading', 'setup', 'signedOut', 'app'].forEach(s => $('#' + s).hidden = s !== id); }
function setPath(obj, path, val) {
  const keys = path.split('.'); let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!o[keys[i]] || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (val === DEL) delete o[last]; else o[last] = (val && typeof val === 'object') ? structuredClone(val) : val;
}

/* ---------- State ---------- */
let auth, db, user = null, unsubLeagues = null;
const leagues = new Map();
let currentId = null, tab = 'table', asOf = 'latest', selectedMd = null, formMode = 'points', gridKey = '', editingMd = null, gState = null;
const pending = new Map(); let pendingLeague = null, flushTimer = null;

const cur = () => leagues.get(currentId);
const playersOf = L => Object.entries(L.players || {}).map(([id, p]) => ({ id, ...p }))
  .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(b.name));
const matchdaysOf = L => Object.entries(L.matchdays || {}).map(([id, m]) => ({ id, ...m }))
  .sort((a, b) => {
    if (a.date && b.date && a.date !== b.date) return a.date < b.date ? -1 : 1;
    return (a.order ?? 0) - (b.order ?? 0);
  });
const isOwner = L => user && L.ownerUid === user.uid;
const canEdit = L => !!L && !!user && (isOwner(L) || (L.editors || []).includes((user.email || '').toLowerCase()));
const settingsOf = L => {
  const s = Object.assign(defaults(), L.settings || {});
  if (!isNum(Number(s.fee)) || s.fee === '' || s.fee === null) s.fee = 20;
  s.fee = Number(s.fee); return s;
};
const money = (L, n) => `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}${settingsOf(L).currency}`;

/* ---------- Saving (batched field updates) ---------- */
function queue(path, val) {
  const L = cur(); if (!L) return;
  if (pendingLeague && pendingLeague !== currentId) flushNow();
  pendingLeague = currentId;
  setPath(L, path, val);
  for (const k of [...pending.keys()]) if (k.startsWith(path + '.')) pending.delete(k);
  for (const [k, v] of pending) {
    if (path.startsWith(k + '.')) {
      if (v === DEL && val === DEL) return;
      const o = v === DEL ? {} : structuredClone(v);
      setPath(o, path.slice(k.length + 1), val);
      pending.set(k, o); schedule(); return;
    }
  }
  pending.set(path, val); schedule();
}
function schedule() { setStatus('saving'); clearTimeout(flushTimer); flushTimer = setTimeout(flushNow, 600); }
async function flushNow() {
  clearTimeout(flushTimer); flushTimer = null;
  if (!pending.size || !pendingLeague) return;
  const id = pendingLeague, upd = { updatedAt: serverTimestamp() };
  for (const [k, v] of pending) upd[k] = v === DEL ? deleteField() : v;
  pending.clear(); pendingLeague = null;
  setStatus('saving');
  try { await updateDoc(doc(db, 'leagues', id), upd); if (!pending.size) setStatus('saved'); }
  catch (e) { setStatus('error'); toast('Not saved: ' + (e.code === 'permission-denied' ? 'you don’t have edit access to this league.' : e.message)); }
}
function reapplyPending() {
  const L = pendingLeague && leagues.get(pendingLeague); if (!L) return;
  for (const [k, v] of pending) setPath(L, k, v);
}
function setStatus(s) {
  const el = $('#saveStatus'), L = cur();
  if (L && !canEdit(L)) { el.textContent = 'View only'; return; }
  el.textContent = { saving: 'Saving…', saved: 'Saved online', error: 'Not saved', idle: 'Saved online' }[s] || '';
}
window.addEventListener('beforeunload', flushNow);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });

/* ---------- Calculations ---------- */
// Games on a match day. Older data (one score per night) shows as a single game.
function gamesOf(L, md) {
  const g = Object.entries(md.games || {}).map(([id, x]) => ({ id, ...x })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (g.length) return g;
  const legacy = (L.scores || {})[md.id];
  if (legacy && Object.values(legacy).some(isNum)) return [{ id: LEGACY, order: 0, scores: legacy, balls: {}, legacy: true }];
  return [];
}
function gameResult(g, ids) {
  const e = Object.entries(g.scores || {}).filter(([pid, v]) => isNum(v) && ids.has(pid));
  if (!e.length) return { winners: new Set(), losers: new Set() };
  const vals = e.map(x => x[1]), mx = Math.max(...vals), mn = Math.min(...vals);
  return {
    winners: new Set(e.filter(x => x[1] === mx).map(x => x[0])),
    losers: e.length > 1 && mx !== mn ? new Set(e.filter(x => x[1] === mn).map(x => x[0])) : new Set()
  };
}
// Rank a list of {id, v} high to low. The top gets n points, then one less per place, down to 1.
function rankPoints(entries, n, ties) {
  const pts = {}, ranks = {};
  entries.forEach(e => {
    const higher = entries.filter(x => x.v > e.v).length, equal = entries.filter(x => x.v === e.v).length;
    pts[e.id] = ties === 'average' ? n - (higher + (equal + 1) / 2) + 1 : n - higher;
    ranks[e.id] = higher + 1;
  });
  return { pts, ranks };
}
// League points each player earned in one game (per-game scoring).
function gamePoints(L, g, ids) {
  const entries = Object.entries(g.scores || {}).filter(([pid, v]) => isNum(v) && ids.has(pid)).map(([id, v]) => ({ id, v }));
  return rankPoints(entries, entries.length, settingsOf(L).ties).pts;
}
function nightStats(L, md, players) {
  const ids = new Set(players.map(p => p.id)), st = {};
  gamesOf(L, md).forEach(g => {
    const r = gameResult(g, ids), gp = gamePoints(L, g, ids);
    Object.entries(g.scores || {}).forEach(([pid, v]) => {
      if (!isNum(v) || !ids.has(pid)) return;
      const s = st[pid] || (st[pid] = { total: 0, games: 0, gameWins: 0, gamePts: 0, perGame: [] });
      s.total += v; s.games++; s.gamePts += gp[pid]; s.perGame.push(gp[pid]);
      if (r.winners.has(pid)) s.gameWins++;
    });
  });
  return st;
}
// Night order: league points for the night, then game wins, then ball points.
function nightOrder(stats, pts) {
  return (a, b) => pts[b] - pts[a] || stats[b].gameWins - stats[a].gameWins || stats[b].total - stats[a].total;
}
function matchdayPoints(L, md, players) {
  const stats = nightStats(L, md, players), set = settingsOf(L);
  const played = players.filter(p => stats[p.id]).map(p => p.id);
  let pts;
  if (set.scoring === 'night') {
    const n = set.basis === 'all' ? players.length : played.length;
    pts = rankPoints(played.map(id => ({ id, v: stats[id].total })), n, set.ties).pts;
  } else {
    pts = Object.fromEntries(played.map(id => [id, stats[id].gamePts]));
  }
  const cmp = nightOrder(stats, pts), ranks = {}, winners = new Set();
  played.forEach(id => {
    ranks[id] = 1 + played.filter(o => cmp(o, id) < 0).length;
    if (ranks[id] === 1) winners.add(id);
  });
  return { pts, ranks, winners, stats, count: played.length };
}
function computeStandings(L, players, mds) {
  const rows = players.map(p => ({ p, pts: 0, nights: 0, wins: 0, games: 0, gameWins: 0, score: 0, form: [] }));
  mds.forEach(md => {
    const { pts, winners, stats } = matchdayPoints(L, md, players);
    rows.forEach(r => {
      const v = pts[r.p.id];
      if (v === undefined) { r.form.push(null); return; }
      const s = stats[r.p.id];
      r.pts += v; r.nights++; r.score += s.total; r.games += s.games; r.gameWins += s.gameWins;
      if (winners.has(r.p.id)) r.wins++;
      r.form.push({ v, top: winners.has(r.p.id), md });
    });
  });
  rows.sort((a, b) => b.pts - a.pts || b.wins - a.wins || b.gameWins - a.gameWins || b.score - a.score || String(a.p.name).localeCompare(b.p.name));
  rows.forEach((r, i) => {
    const q = rows[i - 1];
    r.pos = q && q.pts === r.pts && q.wins === r.wins && q.gameWins === r.gameWins && q.score === r.score ? q.pos : i + 1;
  });
  return rows;
}
// Last place on a night: bottom of the night's ranking. Still tied = they share the bill.
function nightLoser(L, md, players) {
  const { ranks } = matchdayPoints(L, md, players), ids = Object.keys(ranks);
  if (ids.length < 2) return [];
  const worst = Math.max(...ids.map(id => ranks[id]));
  return players.filter(p => ranks[p.id] === worst);
}
// Games on a match day for the table bill: the number typed in, or else the games logged.
const gamesPlayed = (L, md) => isNum(md.gameCount) ? md.gameCount : gamesOf(L, md).length;
function payments(L, ps) {
  const all = matchdaysOf(L), fee = settingsOf(L).fee;
  return all.filter(m => gamesOf(L, m).length).map(md => {
    const next = all[all.indexOf(all.find(m => m.id === md.id)) + 1] || null, payers = nightLoser(L, md, ps);
    const n = next ? gamesPlayed(L, next) : 0;
    const games = next && (n > 0 || isNum(next.gameCount)) ? n : null;
    const amount = games == null ? null : games * fee;
    return { from: md, to: next, payers, games, amount, share: amount == null || !payers.length ? null : amount / payers.length, paid: !!md.billPaid };
  });
}

/* ---------- Rendering ---------- */
function renderAll() {
  renderLeagueBar();
  const L = cur();
  $('#noLeague').hidden = !!L; $('#leagueMain').hidden = !L; $('#tabs').hidden = !L; $('#leagueName').hidden = !L;
  $('#importLocal2').hidden = !localLeagues().length;
  if (!L) { $('#subline').textContent = ''; $('#saveStatus').textContent = ''; gridKey = ''; return; }
  const name = $('#leagueName');
  if (document.activeElement !== name) name.value = L.name || '';
  name.readOnly = !canEdit(L);
  document.title = (L.name || 'League') + ' table';
  renderSub(); renderTabs();
  renderTable(); renderMatchdays(); renderForm(); renderPayments(); renderSheet(); renderSettings();
  if (!pending.size) setStatus('idle');
}

function renderLeagueBar() {
  const all = [...leagues.entries()].sort((a, b) => String(a[1].name).localeCompare(b[1].name));
  const mine = all.filter(([, l]) => canEdit(l)), others = all.filter(([, l]) => !canEdit(l));
  const opt = ([id, l]) => `<option value="${esc(id)}"${id === currentId ? ' selected' : ''}>${esc(l.name || 'Untitled league')}</option>`;
  $('#leagueSelect').innerHTML = !all.length ? '<option>No leagues</option>' :
    (mine.length ? `<optgroup label="Leagues you can edit">${mine.map(opt).join('')}</optgroup>` : '') +
    (others.length ? `<optgroup label="Other leagues">${others.map(opt).join('')}</optgroup>` : '');
  $('#leagueSelect').disabled = !all.length;
}

function renderSub() {
  const L = cur(), ms = matchdaysOf(L), n = playersOf(L).length, g = ms.reduce((a, m) => a + gamesOf(L, m).length, 0);
  const owner = isOwner(L) ? 'You own this league.' : `Run by ${L.ownerName || L.ownerEmail || 'another user'}.`;
  $('#subline').textContent = `${plural(n, 'player')}, ${plural(ms.length, 'match day')}, ${plural(g, 'game')}. ${owner}`;
}

function renderTabs() {
  $$('#tabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === tab));
  $$('[data-panel]').forEach(p => p.hidden = p.dataset.panel !== tab);
}

function moveBadge(prev, now) {
  if (prev == null) return '';
  const d = prev - now;
  return d > 0 ? `<span class="move up" title="Up ${d}">▲${d}</span>`
       : d < 0 ? `<span class="move down" title="Down ${-d}">▼${-d}</span>`
       : `<span class="move same" title="No change">–</span>`;
}

function renderCards(L, ps, rows) {
  const el = $('#cards'), out = [];
  const lead = rows.filter(r => r.pos === 1 && r.nights);
  if (lead.length) out.push(`<div class="card lead">${ball(1, 'lg')}<div><span class="k">Leading the table</span>
    <span class="v">${names(lead.map(r => r.p))}</span><span class="s">${fmt(lead[0].pts)} points, ${plural(lead[0].wins, 'night')} won</span></div></div>`);
  const pay = payments(L, ps), last = pay[pay.length - 1];
  if (last && last.payers.length) {
    const st = nightStats(L, last.from, ps)[last.payers[0].id];
    out.push(`<div class="card pay">${ball(8, 'lg')}<div><span class="k">Pays next gameweek</span>
      <span class="v">${names(last.payers)}</span><span class="s">Last on ${esc(last.from.label)} with ${fmt(st.total)} ball points. Table fee ${money(L, settingsOf(L).fee)} per game.</span></div></div>`);
  }
  const champ = (L.champions || []).slice(-1)[0];
  if (champ) out.push(`<div class="card">${ball(16, 'lg').replace('>16<', '>🏆<')}<div><span class="k">Champion</span>
    <span class="v">${esc(champ.name)}</span><span class="s">${esc(champ.season)}, ${fmt(champ.pts)} points, ${shortDate(champ.date)}</span></div></div>`);
  el.innerHTML = out.join(''); el.hidden = !out.length || asOf !== 'latest';
}

function renderTable() {
  const L = cur(), ps = playersOf(L), ms = matchdaysOf(L), sel = $('#asOf');
  if (asOf !== 'latest' && !ms.find(m => m.id === asOf)) asOf = 'latest';
  sel.innerHTML = `<option value="latest">Latest</option>` +
    ms.map(m => `<option value="${m.id}">After ${esc(m.label)}${m.date ? ' (' + shortDate(m.date) + ')' : ''}</option>`).join('');
  sel.value = asOf;
  const upto = asOf === 'latest' ? ms : ms.slice(0, ms.findIndex(m => m.id === asOf) + 1);
  const shownMd = asOf === 'latest' ? null : upto[upto.length - 1];
  $('#tableTitle').textContent = shownMd ? `Table after ${shownMd.label}` : 'Standings';
  const t = $('#standings');
  if (!ps.length) { $('#cards').hidden = true; t.innerHTML = '<tbody><tr><td class="empty">Add players and log some games to build the table.</td></tr></tbody>'; return; }
  const rows = computeStandings(L, ps, upto);
  renderCards(L, ps, rows);
  const withData = upto.filter(m => gamesOf(L, m).length);
  let prevPos = null;
  if (withData.length > 1) {
    const last = withData[withData.length - 1];
    prevPos = Object.fromEntries(computeStandings(L, ps, upto.filter(m => m !== last)).map(r => [r.p.id, r.pos]));
  }
  const anyPlayed = rows.some(r => r.nights);
  t.innerHTML = `<thead><tr><th class="l">Pos</th><th class="l">Player</th>
    <th title="Match days played">Nights</th><th title="Nights with the top total">Night wins</th>
    <th title="Games played">Games</th><th title="Games with the top score">Game wins</th>
    <th title="Total points from all games">Ball points</th><th>League pts</th>
    <th class="l" title="League points from the last 5 match days">Last 5</th></tr></thead><tbody>` +
    rows.map(r => {
      const form = r.form.slice(-5).map(f => f === null ? '<span class="chip dnp" title="Did not play">–</span>'
        : `<span class="chip${f.top ? ' top' : ''}" title="${esc(f.md.label)}">${fmt(f.v)}</span>`).join('');
      return `<tr class="${anyPlayed && r.pos === 1 ? 'lead' : ''}">
        <td class="l pos">${ball(r.pos)}${prevPos && r.nights ? moveBadge(prevPos[r.p.id], r.pos) : ''}</td>
        <td class="l pname">${esc(r.p.name || 'Unnamed')}</td><td>${r.nights}</td><td>${r.wins}</td>
        <td>${r.games}</td><td>${r.gameWins}</td>
        <td class="${r.score < 0 ? 'neg' : ''}">${fmt(r.score)}</td><td class="ptsbig">${fmt(r.pts)}</td>
        <td class="l"><span class="form">${form}</span></td></tr>`;
    }).join('') + '</tbody>';
}

function renderMatchdays() {
  const L = cur(), ms = matchdaysOf(L), ps = playersOf(L), ed = canEdit(L);
  $('#addMdBtn').hidden = !ed;
  const list = $('#mdList'), det = $('#mdDetail');
  if (!ms.length) {
    list.innerHTML = ''; det.innerHTML = `<p class="empty">${ed ? 'No match days yet. Add one, then log the games played.' : 'No match days yet.'}</p>`; return;
  }
  if (!selectedMd || !ms.find(m => m.id === selectedMd)) selectedMd = ms[ms.length - 1].id;
  list.innerHTML = ms.map(m => `<button class="mditem" type="button" data-md="${m.id}" aria-pressed="${m.id === selectedMd}">
      <strong>${esc(m.label || 'Match day')}</strong><span>${m.date ? shortDate(m.date) : 'No date'}, ${plural(gamesPlayed(L, m), 'game')}</span></button>`).join('');

  const md = ms.find(m => m.id === selectedMd), games = gamesOf(L, md), ids = new Set(ps.map(p => p.id));
  const { pts, ranks, winners, stats } = matchdayPoints(L, md, ps);
  const pmap = Object.fromEntries(ps.map(p => [p.id, p]));
  const present = md.present || ps.map(p => p.id);

  const here = `<div class="sect"><h4>Who’s here</h4><span class="muted">${present.filter(id => pmap[id]).length} of ${ps.length}</span></div>
    <div class="chips">${ps.map(p => `<button type="button" class="pchip" data-present="${p.id}" aria-pressed="${present.includes(p.id)}"${ed ? '' : ' disabled'}>${esc(p.name)}</button>`).join('')}</div>`;

  const gamesHtml = `<div class="sect"><h4>Games (${games.length})</h4><span class="actions">${ed && !md.live ? `<a class="btn primary small" href="${chalkUrl(md.id)}">Play on chalkboard</a>` : ''}${ed ? `<button class="btn small" type="button" data-add-game="${md.id}">Type in a game</button>` : ''}</span></div>
    ${md.live && GAME_TYPES[md.live.type] ? `<div class="livebar"><span>A ${GAME_TYPES[md.live.type].name} is on the chalkboard right now.</span><a href="${chalkUrl(md.id)}">${ed ? 'Continue on chalkboard' : 'Watch live'}</a></div>` : ''}
    <div class="games">${games.map((g, i) => {
      const r = gameResult(g, ids), gp = gamePoints(L, g, ids), perGame = settingsOf(L).scoring !== 'night';
      const e = Object.entries(g.scores || {}).filter(([pid, v]) => isNum(v) && pmap[pid]).sort((a, b) => b[1] - a[1]);
      return `<div class="game"><div class="game-head"><strong>Game ${i + 1}${GAME_TYPES[g.type] ? `, ${GAME_TYPES[g.type].name}` : ''}</strong>${ed ? `<span class="actions">
        <button class="btn small" type="button" data-edit-game="${md.id}|${g.id}">Edit</button>
        <button class="btn small danger" type="button" data-del-game="${md.id}|${g.id}">Delete</button></span>` : ''}</div>
        <div class="game-scores">${e.map(([pid, v]) => `<span class="gs${r.winners.has(pid) ? ' w' : ''}${r.losers.has(pid) ? ' l' : ''}"
          title="${r.winners.has(pid) ? 'Won the game' : r.losers.has(pid) ? 'Lowest in the game' : ''}">${esc(pmap[pid].name)}<b>${fmt(v)}</b>${perGame ? `<i class="gp" title="League points from this game">${fmt(gp[pid])} pts</i>` : ''}</span>`).join('')}</div></div>`;
    }).join('') || `<p class="muted" style="margin:0">No games logged yet.</p>`}</div>`;

  const played = ps.filter(p => stats[p.id]).sort((a, b) => ranks[a.id] - ranks[b.id]);
  const losers = new Set(nightLoser(L, md, ps).map(p => p.id));
  const results = played.length ? `<div class="sect"><h4>Night results</h4></div>
    <div class="scroll"><table class="std"><thead><tr><th class="l">Rank</th><th class="l">Player</th><th>Games</th><th>Game wins</th><th>Ball points</th>${settingsOf(L).scoring !== 'night' ? '<th>Points per game</th>' : ''}<th>League pts</th></tr></thead><tbody>
    ${played.map(p => `<tr class="${winners.has(p.id) ? 'lead' : ''}"><td class="l pos">${ball(ranks[p.id])}</td>
      <td class="l pname">${esc(p.name)}${losers.has(p.id) ? '<span class="tag">Pays next</span>' : ''}</td>
      <td>${stats[p.id].games}</td><td>${stats[p.id].gameWins}</td>
      <td class="${stats[p.id].total < 0 ? 'neg' : ''}">${fmt(stats[p.id].total)}</td>
      ${settingsOf(L).scoring !== 'night' ? `<td class="muted" style="font-size:.85rem">${stats[p.id].perGame.map(fmt).join(' + ')}</td>` : ''}<td class="ptsbig">${fmt(pts[p.id])}</td></tr>`).join('')}
    </tbody></table></div>` : '';

  const pay = payments(L, ps), mine = pay.find(x => x.from.id === md.id), prev = pay.find(x => x.to && x.to.id === md.id);
  const fee = settingsOf(L).fee;
  const logged = games.length;
  let bills = `<div class="bill gcount"><label for="gcount"><strong>Games played tonight</strong></label>
    <input id="gcount" class="field" type="number" min="0" step="1" inputmode="numeric" data-gcount="${md.id}"
      value="${isNum(md.gameCount) ? md.gameCount : ''}" placeholder="${logged}" style="width:90px;margin:0 8px"${ed ? '' : ' disabled'}>
    <span class="muted">${isNum(md.gameCount) ? (md.gameCount !== logged ? `${plural(logged, 'game')} logged with scores. The bill uses ${md.gameCount}.` : 'Matches the games logged.')
      : `Counting the ${plural(logged, 'game')} logged. Type a number if more games were played.`}</span></div>`;
  if (prev && prev.payers.length && prev.games != null) bills += `<div class="bill"><strong>Tonight’s table:</strong> ${plural(prev.games, 'game')} × ${money(L, fee)} = ${money(L, prev.amount)},
    paid by ${names(prev.payers)} (last on ${esc(prev.from.label)}).
    <label class="paid" style="margin-left:8px"><input type="checkbox" data-paid="${prev.from.id}"${prev.paid ? ' checked' : ''}${ed ? '' : ' disabled'}> Paid</label></div>`;
  if (mine && mine.payers.length) bills += `<div class="bill"><strong>${names(mine.payers)}</strong> finished last and pays the table at the next gameweek
    (${money(L, fee)} per game${mine.games != null ? `: ${plural(mine.games, 'game')} at ${esc(mine.to.label)} = ${money(L, mine.amount)}` : ''}).</div>`;

  det.innerHTML = `<div class="detail-head"><div><h3>${esc(md.label)}</h3><span class="muted">${longDate(md.date)}</span></div>
    ${ed ? `<div class="actions"><button class="btn small" type="button" data-edit-md="${md.id}">Edit details</button>
      <button class="btn small danger" type="button" data-del-md="${md.id}">Delete match day</button></div>` : ''}</div>
    ${bills}${here}${gamesHtml}${results}`;
}

function renderForm() {
  const L = cur(), ps = playersOf(L), ms = matchdaysOf(L);
  $$('#formMode button').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === formMode));
  $('#formHint').textContent = {
    points: 'League points each player earned on every match day. Yellow marks the night’s winner.',
    rank: 'Where each player finished on each match day (1 is the top total).',
    position: 'Each player’s position in the league table after every match day.'
  }[formMode];
  const t = $('#formGrid');
  if (!ps.length || !ms.length) { t.innerHTML = '<tbody><tr><td class="empty">Form appears once there are players and match days.</td></tr></tbody>'; return; }
  const order = computeStandings(L, ps, ms), days = ms.map(m => matchdayPoints(L, m, ps));
  const after = formMode === 'position' ? ms.map((m, i) => Object.fromEntries(computeStandings(L, ps, ms.slice(0, i + 1)).map(r => [r.p.id, r]))) : null;
  const lastCol = { points: 'Total', rank: 'Avg rank', position: 'Now' }[formMode];
  t.innerHTML = `<thead><tr><th class="sticky">Player</th>${ms.map(m => `<th>${esc(m.label)}<small>${shortDate(m.date)}</small></th>`).join('')}<th>${lastCol}</th></tr></thead><tbody>` +
    order.map(r => {
      const id = r.p.id; let sum = 0, cnt = 0;
      const cells = ms.map((m, i) => {
        const d = days[i];
        if (formMode === 'position') {
          const row = after[i][id];
          if (!row.nights) return '<td><span class="chip dnp">–</span></td>';
          const prev = i > 0 && after[i - 1][id].nights ? after[i - 1][id].pos : null;
          return `<td>${ball(row.pos, 'sm')}${moveBadge(prev, row.pos)}</td>`;
        }
        if (d.pts[id] === undefined) return '<td><span class="chip dnp" title="Did not play">–</span></td>';
        const v = formMode === 'points' ? d.pts[id] : d.ranks[id];
        sum += v; cnt++;
        const tip = `Ball points ${fmt(d.stats[id].total)} from ${plural(d.stats[id].games, 'game')}`;
        if (formMode === 'rank') return `<td title="${tip}">${ball(v, 'sm')}</td>`;
        return `<td><span class="chip${d.winners.has(id) ? ' top' : ''}" title="${tip}">${fmt(v)}</span></td>`;
      }).join('');
      const last = formMode === 'points' ? fmt(r.pts) : formMode === 'rank' ? (cnt ? fmt(Math.round(sum / cnt * 10) / 10) : '–') : (r.nights ? r.pos : '–');
      return `<tr><th class="sticky">${esc(r.p.name)}</th>${cells}<td class="tot">${last}</td></tr>`;
    }).join('') + '</tbody>';
}

function renderPayments() {
  const L = cur(), ps = playersOf(L), ed = canEdit(L), pay = payments(L, ps), fee = settingsOf(L).fee;
  $('#feeNote').textContent = `Table fee: ${money(L, fee)} per game. Whoever finishes last on a match day pays for every game at the next gameweek. If two players tie for last with the same game wins, they split it.`;
  const t = $('#payTable'), tp = $('#payPlayers');
  if (!pay.length) {
    t.innerHTML = '<tbody><tr><td class="empty">Bills appear once games are logged.</td></tr></tbody>'; tp.innerHTML = ''; return;
  }
  t.innerHTML = `<thead><tr><th class="l">Last on</th><th class="l">Pays</th><th class="l">For</th><th>Games</th><th>Amount</th><th class="l">Status</th></tr></thead><tbody>` +
    pay.slice().reverse().map(x => `<tr>
      <td class="l">${esc(x.from.label)} <span class="muted">${shortDate(x.from.date)}</span></td>
      <td class="l pname">${x.payers.length ? names(x.payers) : '<span class="muted">–</span>'}</td>
      <td class="l">${x.to ? `${esc(x.to.label)} <span class="muted">${shortDate(x.to.date)}</span>` : '<span class="muted">Next gameweek</span>'}</td>
      <td>${x.games ?? '–'}</td>
      <td class="ptsbig">${x.amount == null ? `<span class="muted" style="font:inherit;font-size:.9rem">${money(L, fee)} per game</span>` : money(L, x.amount)}</td>
      <td class="l">${x.to && x.payers.length ? `<label class="paid"><input type="checkbox" data-paid="${x.from.id}"${x.paid ? ' checked' : ''}${ed ? '' : ' disabled'}> Paid</label>` : '<span class="muted">Waiting</span>'}</td></tr>`).join('') + '</tbody>';
  const sum = {};
  pay.forEach(x => x.payers.forEach(p => {
    const s = sum[p.id] || (sum[p.id] = { p, times: 0, owed: 0, paid: 0 });
    s.times++;
    if (x.share != null) { s.owed += x.share; if (x.paid) s.paid += x.share; }
  }));
  const rows = Object.values(sum).sort((a, b) => (b.owed - b.paid) - (a.owed - a.paid) || b.times - a.times);
  tp.innerHTML = rows.length ? `<thead><tr><th class="l">Player</th><th>Times last</th><th>Total bills</th><th>Paid</th><th>Still owes</th></tr></thead><tbody>` +
    rows.map(s => `<tr><td class="l pname">${esc(s.p.name)}</td><td>${s.times}</td><td>${money(L, s.owed)}</td><td>${money(L, s.paid)}</td>
      <td class="ptsbig${s.owed - s.paid > 0 ? ' neg' : ''}">${money(L, s.owed - s.paid)}</td></tr>`).join('') + '</tbody>'
    : '<tbody><tr><td class="empty">No one has finished last yet.</td></tr></tbody>';
}

function renderSheet() {
  const L = cur(), ps = playersOf(L), ms = matchdaysOf(L), ed = canEdit(L);
  $('#sheetActions').hidden = !ed;
  const key = [currentId, ed, ps.map(p => p.id).join(','), ms.map(m => m.id).join(',')].join('|');
  if (key !== gridKey) { gridKey = key; buildGrid(L, ps, ms, ed); }
  else {
    const a = document.activeElement;
    $$('#grid input[data-pname]').forEach(el => { if (el !== a) el.value = (L.players[el.dataset.pname] || {}).name || ''; });
    ms.forEach(m => { const l = document.getElementById('ml-' + m.id); if (l) l.textContent = m.label; const d = document.getElementById('mdt-' + m.id); if (d) d.textContent = shortDate(m.date); });
  }
  updateGrid(L, ps, ms);
}
function buildGrid(L, ps, ms, ed) {
  const g = $('#grid');
  if (!ps.length && !ms.length) {
    g.innerHTML = `<tbody><tr><td class="empty">${ed ? 'No players yet. Add players and a match day, or paste your sheet from Excel.' : 'No scores yet.'}</td></tr></tbody>`; return;
  }
  g.innerHTML = `<thead><tr><th class="sticky">Player</th>` + ms.map(m => `<th><div class="mdhead">
      <button class="x" type="button" data-open-md="${m.id}" title="Open match day" style="padding:0;text-align:left;color:var(--ink)"><span class="mdlabel" id="ml-${m.id}">${esc(m.label)}</span></button>
      <span class="mddate" id="mdt-${m.id}">${shortDate(m.date)}</span></div></th>`).join('') +
    `<th class="tot">League pts</th></tr></thead><tbody>` +
    ps.map(p => `<tr><th class="sticky"><div class="prow">
        <input class="pinput" data-pname="${p.id}" value="${esc(p.name)}" aria-label="Player name"${ed ? '' : ' readonly'}>
        ${ed ? `<button class="x del" type="button" data-del-player="${p.id}" aria-label="Delete ${esc(p.name)}" title="Delete player">×</button>` : ''}
      </div></th>` + ms.map(m => `<td id="c-${m.id}-${p.id}"><div class="cell" style="justify-content:flex-end">
        <span id="v-${m.id}-${p.id}" style="font-variant-numeric:tabular-nums"></span><span class="chip" id="p-${m.id}-${p.id}"></span></div></td>`).join('') +
      `<td class="tot" id="t-${p.id}">0</td></tr>`).join('') + '</tbody>';
}
function updateGrid(L, ps, ms) {
  const totals = Object.fromEntries(ps.map(p => [p.id, 0]));
  ms.forEach(m => {
    const { pts, winners, stats } = matchdayPoints(L, m, ps);
    ps.forEach(p => {
      const chip = document.getElementById(`p-${m.id}-${p.id}`), val = document.getElementById(`v-${m.id}-${p.id}`), td = document.getElementById(`c-${m.id}-${p.id}`);
      if (!chip) return;
      const v = pts[p.id], s = stats[p.id];
      val.textContent = s ? fmt(s.total) : '';
      val.className = s && s.total < 0 ? 'neg' : '';
      chip.textContent = v === undefined ? '' : fmt(v);
      chip.style.visibility = v === undefined ? 'hidden' : 'visible';
      td.classList.toggle('win', winners.has(p.id));
      if (v !== undefined) totals[p.id] += v;
    });
  });
  ps.forEach(p => { const el = document.getElementById('t-' + p.id); if (el) el.textContent = fmt(totals[p.id]); });
}

function renderSettings() {
  const L = cur(), st = settingsOf(L), ed = canEdit(L), own = isOwner(L);
  $$('input[name=basis]').forEach(r => { r.checked = r.value === st.basis; r.disabled = !ed; });
  $$('input[name=ties]').forEach(r => { r.checked = r.value === st.ties; r.disabled = !ed; });
  $$('input[name=scoring]').forEach(r => { r.checked = r.value === st.scoring; r.disabled = !ed; });
  $('#basisBox').hidden = st.scoring !== 'night';
  const fi = $('#feeInput'), ci = $('#curInput');
  if (document.activeElement !== fi) fi.value = st.fee;
  if (document.activeElement !== ci) ci.value = st.currency;
  fi.disabled = ci.disabled = !ed;
  const ch = L.champions || [];
  $('#champList').innerHTML = ch.length ? ch.slice().reverse().map(c => `<li><span><strong>🏆 ${esc(c.name)}</strong> <span class="muted">${esc(c.season)}</span></span><span class="muted">${fmt(c.pts)} pts, ${shortDate(c.date)}</span></li>`).join('')
    : '<li class="muted">No champion crowned yet. When the season ends, crown the player at the top of the table.</li>';
  $('#champActions').hidden = !ed;
  const eds = L.editors || [];
  $('#people').innerHTML = `<li><span>${esc(L.ownerName || '')} <span class="muted">${esc(L.ownerEmail || '')}</span></span><span class="muted">Owner</span></li>` +
    eds.map(e => `<li><span>${esc(e)}</span>${own ? `<button class="btn small danger" type="button" data-rm-editor="${esc(e)}">Remove</button>` : '<span class="muted">Editor</span>'}</li>`).join('');
  $('#addEditorRow').hidden = !own;
  $('#dangerBox').hidden = !own;
  $('#importLocal').hidden = !localLeagues().length;
}

/* ---------- League actions ---------- */
function selectLeague(id) {
  flushNow();
  currentId = id; asOf = 'latest'; selectedMd = null; gridKey = '';
  if (id) history.replaceState(null, '', '#' + id);
  renderAll();
}
async function createLeague(data) {
  const ref = doc(collection(db, 'leagues'));
  await setDoc(ref, {
    name: data.name || 'New league', ownerUid: user.uid, ownerName: user.displayName || '',
    ownerEmail: (user.email || '').toLowerCase(), editors: data.editors || [],
    settings: Object.assign(defaults(), data.settings || {}),
    players: data.players || {}, matchdays: data.matchdays || {}, scores: {}, champions: data.champions || [],
    createdAt: serverTimestamp(), updatedAt: serverTimestamp()
  });
  return ref.id;
}
async function newLeague() {
  const name = prompt('Name of the new league:', 'New league'); if (name === null) return;
  try { const id = await createLeague({ name: name.trim() || 'New league' }); selectLeague(id); tab = 'sheet'; renderAll(); toast('League created'); }
  catch (e) { toast('Couldn’t create the league: ' + e.message); }
}

/* ---------- Match day and game actions ---------- */
function openMdDialog(mid) {
  const L = cur(); editingMd = mid || null;
  const md = mid ? L.matchdays[mid] : { label: 'GW' + (matchdaysOf(L).length + 1), date: today() };
  $('#mdDialogTitle').textContent = mid ? 'Edit match day' : 'Add match day';
  $('#mdName').value = md.label || ''; $('#mdDate').value = md.date || '';
  $('#mdGames').value = isNum(md.gameCount) ? md.gameCount : '';
  $('#mdDialog').showModal(); $('#mdName').focus();
}
function saveMdDialog() {
  const L = cur(), label = $('#mdName').value.trim() || 'Match day', date = $('#mdDate').value || '';
  const gRaw = $('#mdGames').value.trim(), gN = Number(gRaw);
  if (gRaw !== '' && (!Number.isInteger(gN) || gN < 0)) { toast('Enter a whole number of games'); return; }
  if (editingMd) { queue(`matchdays.${editingMd}.label`, label); queue(`matchdays.${editingMd}.date`, date); queue(`matchdays.${editingMd}.gameCount`, gRaw === '' ? DEL : gN); }
  else {
    const ms = matchdaysOf(L), ps = playersOf(L), last = ms[ms.length - 1];
    const present = last && last.present ? last.present.filter(id => L.players[id]) : ps.map(p => p.id);
    const id = uid(), order = Math.max(0, ...ms.map(m => (m.order ?? 0) + 1));
    const md = { label, date, order, present, games: {} }; if (gRaw !== '') md.gameCount = gN;
    queue(`matchdays.${id}`, md);
    selectedMd = id; tab = 'matchdays';
  }
  flushNow(); $('#mdDialog').close(); renderAll(); toast(editingMd ? 'Match day updated' : 'Match day added. Now add the games.');
}
function deleteMatchday(mid) {
  const L = cur(), md = L.matchdays[mid]; if (!md) return;
  if (!confirm(`Delete ${md.label || 'this match day'} and all its games?`)) return;
  queue(`matchdays.${mid}`, DEL); if ((L.scores || {})[mid]) queue(`scores.${mid}`, DEL); flushNow();
  gridKey = ''; renderAll(); toast('Match day deleted');
}
function togglePresent(pid) {
  const L = cur(), md = L.matchdays[selectedMd]; if (!md) return;
  const base = md.present || playersOf(L).map(p => p.id);
  queue(`matchdays.${selectedMd}.present`, base.includes(pid) ? base.filter(x => x !== pid) : [...base, pid]);
  renderMatchdays();
}
function deleteGame(mid, gid) {
  if (!confirm('Delete this game and its points?')) return;
  if (gid === LEGACY) queue(`scores.${mid}`, DEL); else queue(`matchdays.${mid}.games.${gid}`, DEL);
  flushNow(); renderAll(); toast('Game deleted');
}
function deletePlayer(pid) {
  const L = cur(), p = L.players[pid]; if (!p) return;
  if (!confirm(`Delete ${p.name || 'this player'} and all their points?`)) return;
  queue(`players.${pid}`, DEL);
  Object.keys(L.scores || {}).forEach(mid => { if (pid in (L.scores[mid] || {})) queue(`scores.${mid}.${pid}`, DEL); });
  Object.entries(L.matchdays || {}).forEach(([mid, md]) => {
    if (md.present && md.present.includes(pid)) queue(`matchdays.${mid}.present`, md.present.filter(x => x !== pid));
    Object.entries(md.games || {}).forEach(([gid, g]) => {
      if ((g.scores || {})[pid] !== undefined) queue(`matchdays.${mid}.games.${gid}.scores.${pid}`, DEL);
      if ((g.balls || {})[pid]) queue(`matchdays.${mid}.games.${gid}.balls.${pid}`, DEL);
    });
  });
  flushNow(); renderAll(); toast('Player deleted');
}
function addPlayer() {
  const L = cur(), name = prompt('Player name:', 'Player ' + (playersOf(L).length + 1)); if (name === null) return;
  const order = Math.max(0, ...playersOf(L).map(p => (p.order ?? 0) + 1)), id = uid();
  queue(`players.${id}`, { name: name.trim() || 'Player', order });
  Object.entries(L.matchdays || {}).forEach(([mid, md]) => { if (md.present && mid === selectedMd) queue(`matchdays.${mid}.present`, [...md.present, id]); });
  flushNow(); renderAll();
}

/* ---------- Game dialog ---------- */
const logText = pid => (gState.balls[pid] || []).map(n => n < 0 ? `−${-n}` : `+${n}`).join(' ');
function openGame(mid, gid) {
  const L = cur(), mdRaw = L.matchdays[mid], md = { id: mid, ...mdRaw }, ps = playersOf(L);
  const games = gamesOf(L, md), g = gid ? games.find(x => x.id === gid) : null;
  const valid = id => !!L.players[id];
  const present = (md.present && md.present.length ? md.present : ps.map(p => p.id)).filter(valid);
  gState = {
    mid, gid: gid || null, legacy: !!(g && g.legacy),
    order: g ? (g.order ?? 0) : Math.max(-1, ...games.map(x => x.order ?? 0)) + 1,
    sel: g ? Object.keys(g.scores || {}).filter(valid) : present,
    scores: g ? { ...g.scores } : {}, balls: g ? structuredClone(g.balls || {}) : {}, foul: false,
    type: g ? (g.type || 'any') : ((games[games.length - 1] || {}).type || '19')
  };
  gState.active = gState.sel[0] || null;
  $('#gameTitle').textContent = g ? `Edit game ${games.indexOf(g) + 1}` : `Game ${games.length + 1}`;
  $('#gameSub').textContent = `${md.label}${md.date ? ', ' + longDate(md.date) : ''}`;
  renderGamePick(); renderGameRows(); renderPadBalls(); renderPad();
  $('#gameDialog').showModal();
}
function renderGamePick() {
  $('#gPick').innerHTML = playersOf(cur()).map(p =>
    `<button type="button" class="pchip" data-gpick="${p.id}" aria-pressed="${gState.sel.includes(p.id)}">${esc(p.name)}</button>`).join('');
}
function renderGameRows() {
  const sel = playersOf(cur()).filter(p => gState.sel.includes(p.id));
  if (!gState.sel.includes(gState.active)) gState.active = sel[0] ? sel[0].id : null;
  $('#gRows').innerHTML = sel.length ? sel.map(p => {
    const v = gState.scores[p.id];
    return `<div class="grow-row${gState.active === p.id ? ' active' : ''}" data-grow="${p.id}">
      <div><strong>${esc(p.name)}</strong><span class="glog" id="glog-${p.id}">${logText(p.id)}</span></div>
      <input type="number" step="any" inputmode="decimal" data-gscore="${p.id}" value="${isNum(v) ? v : ''}" placeholder="0" aria-label="${esc(p.name)} points">
    </div>`;
  }).join('') : '<p class="muted">Pick at least two players.</p>';
}
function setActive(pid) {
  gState.active = pid;
  $$('#gRows .grow-row').forEach(r => r.classList.toggle('active', r.dataset.grow === pid));
  renderPad();
}
function renderPadBalls() {
  $$('#gType button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.gtype === gState.type)));
  const seq = GAME_TYPES[gState.type] ? GAME_TYPES[gState.type].sequence : Array.from({ length: 15 }, (_, i) => i + 1);
  $('#padBalls').innerHTML = seq.map(n => `<button type="button" class="padball" data-ball="${n}" aria-label="Ball ${n}, ${ballValue(gState.type, n)} points">${ball(n)}<small>${ballValue(gState.type, n)}</small></button>`).join('');
}
function renderPad() {
  $('#gFoul').setAttribute('aria-pressed', String(gState.foul));
  const a = gState.active && cur().players[gState.active];
  $('#padFor').textContent = a ? `${gState.foul ? 'Foul: taking points off' : 'Adding potted balls for'} ${a.name}` : 'Pick a player to tap balls for';
}
function updateRow(pid) {
  const i = document.querySelector(`[data-gscore="${pid}"]`), l = document.getElementById('glog-' + pid);
  if (i) i.value = isNum(gState.scores[pid]) ? gState.scores[pid] : '';
  if (l) l.textContent = logText(pid);
}
function tapBall(n) {
  const pid = gState.active; if (!pid) { toast('Pick a player first'); return; }
  const v = ballValue(gState.type, n), val = gState.foul ? -v : v;
  (gState.balls[pid] = gState.balls[pid] || []).push(val);
  gState.scores[pid] = (isNum(gState.scores[pid]) ? gState.scores[pid] : 0) + val;
  gState.foul = false; updateRow(pid); renderPad();
}
function undoTap() {
  const pid = gState.active, b = pid && gState.balls[pid];
  if (!b || !b.length) { toast('Nothing to undo'); return; }
  gState.scores[pid] = (isNum(gState.scores[pid]) ? gState.scores[pid] : 0) - b.pop(); updateRow(pid);
}
function saveGame() {
  if (gState.sel.length < 2) { toast('A game needs at least two players'); return; }
  const L = cur(), scores = {}, balls = {};
  gState.sel.forEach(pid => {
    const v = gState.scores[pid]; scores[pid] = isNum(v) ? v : 0;
    if ((gState.balls[pid] || []).length) balls[pid] = gState.balls[pid];
  });
  const gid = !gState.gid || gState.legacy ? uid() : gState.gid;
  const game = { order: gState.order, scores, balls };
  if (GAME_TYPES[gState.type]) game.type = gState.type;
  queue(`matchdays.${gState.mid}.games.${gid}`, game);
  if (gState.legacy) queue(`scores.${gState.mid}`, DEL);
  const md = L.matchdays[gState.mid];
  if (md.present) { const add = gState.sel.filter(id => !md.present.includes(id)); if (add.length) queue(`matchdays.${gState.mid}.present`, [...md.present, ...add]); }
  flushNow(); $('#gameDialog').close(); renderAll(); toast('Game saved');
}

/* ---------- Import / export ---------- */
function parsePaste(text) {
  const sep = text.includes('\t') ? '\t' : ',';
  const rows = text.replace(/\r/g, '').trim().split('\n').map(l => l.split(sep).map(c => c.trim()));
  const numeric = c => c !== '' && c !== undefined && isFinite(Number(c));
  const header = rows.find(r => r.slice(1).some(c => c && !numeric(c)) && !r.slice(1).some(numeric));
  const dataRows = rows.filter(r => r[0] && !/^date$/i.test(r[0]) && r.slice(1).some(numeric));
  if (!dataRows.length) return null;
  const width = Math.max(...dataRows.map(r => r.length)), cols = [];
  for (let c = 1; c < width; c++) if (dataRows.some(r => numeric(r[c]))) cols.push(c);
  const players = {}, matchdays = {}, pids = dataRows.map(() => uid());
  dataRows.forEach((r, i) => players[pids[i]] = { name: r[0], order: i });
  cols.forEach((c, i) => {
    const scores = {};
    dataRows.forEach((r, j) => { if (numeric(r[c])) scores[pids[j]] = Number(r[c]); });
    matchdays[uid()] = { label: (header && header[c]) || 'GW' + (i + 1), date: '', order: i, present: Object.keys(scores), games: { [uid()]: { order: 0, scores, balls: {} } } };
  });
  return { players, matchdays };
}
function toOnline(L) {
  const players = {}, matchdays = {}, pmap = {};
  const pl = Array.isArray(L.players) ? L.players : Object.entries(L.players || {}).map(([id, p]) => ({ id, ...p }));
  const md = Array.isArray(L.matchdays) ? L.matchdays : Object.entries(L.matchdays || {}).map(([id, m]) => ({ id, ...m }));
  pl.forEach((p, i) => { const id = uid(); pmap[p.id] = id; players[id] = { name: String(p.name || 'Player'), order: p.order ?? i }; });
  const remap = obj => { const o = {}; Object.entries(obj || {}).forEach(([pid, v]) => { if (pmap[pid]) o[pmap[pid]] = v; }); return o; };
  md.forEach((m, i) => {
    const games = {};
    const src = m.games && Object.keys(m.games).length ? Object.values(m.games)
      : (L.scores && L.scores[m.id] ? [{ order: 0, scores: L.scores[m.id] }] : []);
    src.forEach((g, j) => { const sc = remap(g.scores); if (Object.keys(sc).length) games[uid()] = { order: g.order ?? j, scores: sc, balls: remap(g.balls) }; });
    const x = { label: String(m.label || 'GW' + (i + 1)), date: m.date || '', order: m.order ?? i, games };
    if (Array.isArray(m.present)) x.present = m.present.map(p => pmap[p]).filter(Boolean);
    if (m.billPaid) x.billPaid = true;
    matchdays[uid()] = x;
  });
  return { name: L.name || 'Imported league', settings: L.settings, players, matchdays, champions: L.champions || [] };
}
function localLeagues() {
  try { const s = JSON.parse(localStorage.getItem(LOCAL_KEY)); return s && Array.isArray(s.leagues) ? s.leagues : []; } catch (e) { return []; }
}
async function importLocal() {
  const ls = localLeagues(); if (!ls.length) return;
  if (!confirm(`Copy ${plural(ls.length, 'league')} saved in this browser to your online account?`)) return;
  let last = null;
  for (const L of ls) last = await createLeague(toOnline(L));
  try { localStorage.setItem(LOCAL_KEY + '-imported', localStorage.getItem(LOCAL_KEY)); localStorage.removeItem(LOCAL_KEY); } catch (e) {}
  selectLeague(last); toast(`Copied ${plural(ls.length, 'league')} online`);
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
const slug = s => (s || 'league').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'league';

/* ---------- Events ---------- */
function bindEvents() {
  $('#signInBtn').onclick = async () => {
    const provider = new GoogleAuthProvider(); provider.setCustomParameters({ prompt: 'select_account' });
    try { await signInWithPopup(auth, provider); }
    catch (e) {
      if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) await signInWithRedirect(auth, provider);
      else if (e.code !== 'auth/popup-closed-by-user') toast('Sign-in failed: ' + (e.code === 'auth/unauthorized-domain' ? 'add this website to Firebase Authentication → Settings → Authorized domains.' : e.message));
    }
  };
  $('#signOutBtn').onclick = async () => { await flushNow(); signOut(auth); };
  $('#leagueSelect').onchange = e => selectLeague(e.target.value);
  $('#newLeague').onclick = newLeague; $('#createFirst').onclick = newLeague;
  $('#leagueName').addEventListener('input', e => { if (canEdit(cur())) { queue('name', e.target.value); renderLeagueBar(); } });
  $('#tabs').onclick = e => { const b = e.target.closest('button[data-tab]'); if (b) { tab = b.dataset.tab; renderTabs(); } };
  $('#asOf').onchange = e => { asOf = e.target.value; renderTable(); };
  $('#formMode').onclick = e => { const b = e.target.closest('button[data-mode]'); if (b) { formMode = b.dataset.mode; renderForm(); } };

  document.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    const d = b.dataset;
    if (d.md) { selectedMd = d.md; renderMatchdays(); }
    else if (d.openMd) { selectedMd = d.openMd; tab = 'matchdays'; renderTabs(); renderMatchdays(); window.scrollTo(0, 0); }
    else if (d.editMd) openMdDialog(d.editMd);
    else if (d.delMd) deleteMatchday(d.delMd);
    else if (d.present) togglePresent(d.present);
    else if (d.addGame) openGame(d.addGame, null);
    else if (d.editGame) { const [m, g] = d.editGame.split('|'); openGame(m, g); }
    else if (d.delGame) { const [m, g] = d.delGame.split('|'); deleteGame(m, g); }
    else if (d.delPlayer) deletePlayer(d.delPlayer);
    else if (d.rmEditor) { const L = cur(); queue('editors', (L.editors || []).filter(x => x !== d.rmEditor)); flushNow(); renderSettings(); }
  });
  document.addEventListener('change', e => {
    const el = e.target;
    if (el.dataset && el.dataset.gcount) {
      const raw = el.value.trim(), n = Number(raw);
      if (raw !== '' && (!Number.isInteger(n) || n < 0)) { toast('Enter a whole number of games'); return; }
      queue(`matchdays.${el.dataset.gcount}.gameCount`, raw === '' ? DEL : n); flushNow(); renderAll();
      toast(raw === '' ? 'Counting logged games' : `${plural(n, 'game')} saved for the table bill`);
      return;
    }
    if (el.dataset && el.dataset.paid) {
      queue(`matchdays.${el.dataset.paid}.billPaid`, el.checked); flushNow(); renderAll(); toast(el.checked ? 'Marked as paid' : 'Marked as not paid');
    }
  });

  $('#grid').addEventListener('input', e => {
    const el = e.target;
    if (el.dataset.pname && canEdit(cur())) { queue(`players.${el.dataset.pname}.name`, el.value); renderAll(); }
  });

  $('#addPlayer').onclick = addPlayer;
  $('#addMdBtn').onclick = () => openMdDialog(null);
  $('#addMdBtn2').onclick = () => openMdDialog(null);
  $('#mdCancel').onclick = () => $('#mdDialog').close();
  $('#mdSave').onclick = saveMdDialog;
  $('#mdName').addEventListener('keydown', e => { if (e.key === 'Enter') saveMdDialog(); });

  // Game dialog
  $('#gType').onclick = e => { const b = e.target.closest('[data-gtype]'); if (b) { gState.type = b.dataset.gtype; renderPadBalls(); } };
  $('#padBalls').onclick = e => { const b = e.target.closest('[data-ball]'); if (b) tapBall(+b.dataset.ball); };
  $('#gPick').onclick = e => {
    const b = e.target.closest('[data-gpick]'); if (!b) return;
    const pid = b.dataset.gpick;
    gState.sel = gState.sel.includes(pid) ? gState.sel.filter(x => x !== pid) : [...gState.sel, pid];
    renderGamePick(); renderGameRows(); renderPad();
  };
  $('#gRows').addEventListener('click', e => { const r = e.target.closest('[data-grow]'); if (r && !e.target.matches('input')) setActive(r.dataset.grow); });
  $('#gRows').addEventListener('focusin', e => { if (e.target.dataset.gscore) setActive(e.target.dataset.gscore); });
  $('#gRows').addEventListener('input', e => {
    const pid = e.target.dataset.gscore; if (!pid) return;
    const raw = e.target.value.trim();
    gState.scores[pid] = raw === '' ? undefined : Number(raw);
    gState.balls[pid] = [];
    const l = document.getElementById('glog-' + pid); if (l) l.textContent = '';
  });
  $('#gRows').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.dataset.gscore) {
      e.preventDefault();
      const all = $$('#gRows input'), i = all.indexOf(e.target);
      if (all[i + 1]) all[i + 1].focus(); else $('#gSave').focus();
    }
  });
  $('#gFoul').onclick = () => { gState.foul = !gState.foul; renderPad(); };
  $('#gUndo').onclick = undoTap;
  $('#gCancel').onclick = () => $('#gameDialog').close();
  $('#gSave').onclick = saveGame;

  $$('input[name=basis],input[name=ties],input[name=scoring]').forEach(r => r.addEventListener('change', () => {
    queue(`settings.${r.name}`, r.value); flushNow(); renderAll();
  }));
  $('#feeInput').addEventListener('change', e => {
    const v = Number(e.target.value); if (!isFinite(v) || v < 0) { toast('Enter a fee of 0 or more'); return; }
    queue('settings.fee', v); flushNow(); renderAll();
  });
  $('#curInput').addEventListener('change', e => { queue('settings.currency', e.target.value); flushNow(); renderAll(); });

  $('#crownBtn').onclick = () => {
    const L = cur(), ps = playersOf(L), top = computeStandings(L, ps, matchdaysOf(L)).filter(r => r.pos === 1 && r.nights);
    if (!top.length) { toast('Log some games first'); return; }
    const name = top.map(r => r.p.name).join(' & ');
    if (!confirm(`Crown ${name} champion of “${L.name}” with ${fmt(top[0].pts)} points?`)) return;
    queue('champions', [...(L.champions || []), { name, pts: top[0].pts, season: L.name || 'Season', date: today() }]);
    flushNow(); renderAll(); toast(`${name} crowned champion 🏆`);
  };
  $('#newSeasonBtn').onclick = async () => {
    const L = cur(), name = prompt('Name of the new season. Players, rules, editors and past champions carry over.', (L.name || 'League') + ' – new season');
    if (name === null) return;
    const players = {}; playersOf(L).forEach((p, i) => players[uid()] = { name: p.name, order: i });
    try {
      const id = await createLeague({ name: name.trim() || 'New season', settings: settingsOf(L), players, champions: L.champions || [], editors: L.editors || [] });
      selectLeague(id); toast('New season started');
    } catch (e) { toast('Couldn’t start the season: ' + e.message); }
  };

  $('#addEditor').onclick = () => {
    const L = cur(), email = $('#editorEmail').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Enter a valid email address'); return; }
    const eds = L.editors || [];
    if (eds.includes(email) || email === L.ownerEmail) { toast('That person can already edit'); return; }
    queue('editors', [...eds, email]); flushNow(); $('#editorEmail').value = ''; renderSettings(); toast('Editor added');
  };

  $('#deleteLeague').onclick = async () => {
    const L = cur();
    if (!confirm(`Delete “${L.name}” with all its players and games, for everyone? This can’t be undone.`)) return;
    pending.clear(); pendingLeague = null;
    const gone = currentId;
    try {
      await deleteDoc(doc(db, 'leagues', gone)); leagues.delete(gone);
      const next = [...leagues.entries()].find(([, l]) => l.ownerUid === user.uid) || [...leagues.entries()][0];
      history.replaceState(null, '', location.pathname); selectLeague(next ? next[0] : null); toast('League deleted');
    } catch (e) { toast('Couldn’t delete: ' + e.message); }
  };

  $('#exportCsv').onclick = () => {
    const L = cur(), ps = playersOf(L), ms = matchdaysOf(L);
    const upto = asOf === 'latest' ? ms : ms.slice(0, ms.findIndex(m => m.id === asOf) + 1);
    const rows = computeStandings(L, ps, upto), q = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v;
    const days = upto.map(m => matchdayPoints(L, m, ps).pts);
    const lines = [['Pos', 'Player', 'Nights', 'Night wins', 'Games', 'Game wins', 'Ball points', 'League points', ...upto.map(m => m.label + ' pts')].map(q).join(',')];
    rows.forEach(r => lines.push([r.pos, r.p.name, r.nights, r.wins, r.games, r.gameWins, r.score, r.pts, ...days.map(d => d[r.p.id] ?? '')].map(q).join(',')));
    download(slug(L.name) + '-table.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv');
  };
  $('#exportJson').onclick = () => {
    const L = cur();
    download(slug(L.name) + '-backup.json', JSON.stringify({ format: 'league-table-v3', league: {
      name: L.name, settings: settingsOf(L), players: L.players || {}, matchdays: L.matchdays || {}, scores: L.scores || {}, champions: L.champions || [] } }, null, 2), 'application/json');
  };
  $('#importBtn').onclick = () => $('#importFile').click();
  $('#importFile').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const list = data.league ? [data.league] : Array.isArray(data.leagues) ? data.leagues : data.players ? [data] : null;
      if (!list || !list.length) throw new Error('bad');
      let last = null; for (const L of list) last = await createLeague(toOnline(L));
      selectLeague(last); toast(`Restored ${plural(list.length, 'league')}`);
    } catch (err) { alert('That file isn’t a league backup. Choose a .json file made with “Download backup”.'); }
  });
  $('#importLocal').onclick = importLocal; $('#importLocal2').onclick = importLocal;

  $('#pasteBtn').onclick = () => { $('#pasteArea').value = ''; $('#pasteDialog').showModal(); $('#pasteArea').focus(); };
  $('#pasteCancel').onclick = () => $('#pasteDialog').close();
  $('#pasteApply').onclick = () => {
    const parsed = parsePaste($('#pasteArea').value);
    if (!parsed) { alert('No player rows with scores were found. Each row needs a name in the first column and scores after it.'); return; }
    const L = cur();
    if ((playersOf(L).length || matchdaysOf(L).length) && !confirm(`Replace the players and games in “${L.name}” with the pasted data?`)) return;
    queue('players', parsed.players); queue('matchdays', parsed.matchdays); queue('scores', {});
    flushNow(); $('#pasteDialog').close(); gridKey = ''; renderAll();
    toast(`Loaded ${plural(Object.keys(parsed.players).length, 'player')} and ${plural(Object.keys(parsed.matchdays).length, 'match day')}`);
  };
}

/* ---------- Start ---------- */
function start() {
  const fb = initializeApp(firebaseConfig);
  auth = getAuth(fb); db = getFirestore(fb);
  bindEvents();
  onAuthStateChanged(auth, u => {
    user = u;
    if (unsubLeagues) { unsubLeagues(); unsubLeagues = null; }
    leagues.clear(); currentId = null; gridKey = '';
    if (!u) { show('signedOut'); return; }
    show('app');
    const av = $('#avatar'); av.hidden = !u.photoURL; if (u.photoURL) av.src = u.photoURL;
    $('#userName').textContent = u.displayName || u.email || '';
    unsubLeagues = onSnapshot(collection(db, 'leagues'), snap => {
      $('#loadError').hidden = true;
      leagues.clear(); snap.forEach(d => leagues.set(d.id, d.data()));
      if (!currentId || !leagues.has(currentId)) {
        const h = location.hash.slice(1);
        const mine = [...leagues.entries()].filter(([, l]) => l.ownerUid === u.uid);
        currentId = leagues.has(h) ? h : (mine[0] || [...leagues.entries()][0] || [null])[0];
        gridKey = '';
      }
      reapplyPending(); renderAll();
    }, err => {
      const box = $('#loadError'); box.hidden = false;
      box.textContent = err.code === 'permission-denied'
        ? 'Leagues couldn’t load because the database rules block it. Publish the rules from firestore.rules (see README).'
        : 'Leagues couldn’t load: ' + err.message;
    });
  });
}

const rackEl = document.getElementById('rack');
if (rackEl) rackEl.innerHTML = [[1], [9, 2], [10, 8, 3], [11, 7, 14, 4], [5, 13, 15, 6, 12]]
  .map(r => `<div class="r">${r.map(n => ball(n, 'lg')).join('')}</div>`).join('');

const configured = firebaseConfig && firebaseConfig.apiKey && !/^YOUR/i.test(firebaseConfig.apiKey);
if (configured) start(); else show('setup');
