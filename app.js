import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, deleteField, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

/* ---------- Helpers ---------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isNum = v => typeof v === 'number' && isFinite(v);
const fmt = x => Number.isInteger(x) ? String(x) : x.toFixed(1);
const DEL = Symbol('delete');
const defaults = () => ({ ties: 'top', basis: 'played' });
const LOCAL_KEY = 'league-table-v1';
const shortDate = d => d ? new Date(d + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
const longDate = d => d ? new Date(d + 'T00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }) : 'No date set';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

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
let currentId = null, tab = 'table', asOf = 'latest', selectedMd = null, formMode = 'points', gridKey = '', editingMd = null;
const pending = new Map(); let pendingLeague = null, flushTimer = null;

const cur = () => leagues.get(currentId);
const playersOf = L => Object.entries(L.players || {}).map(([id, p]) => ({ id, ...p }))
  .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.name).localeCompare(b.name));
const matchdaysOf = L => Object.entries(L.matchdays || {}).map(([id, m]) => ({ id, ...m }))
  .sort((a, b) => {
    if (a.date && b.date && a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (!!a.date !== !!b.date && (a.order ?? 0) === (b.order ?? 0)) return a.date ? -1 : 1;
    return (a.order ?? 0) - (b.order ?? 0);
  });
const scoreOf = (L, mid, pid) => (L.scores && L.scores[mid] || {})[pid];
const hasData = (L, md) => Object.values((L.scores || {})[md.id] || {}).some(isNum);
const isOwner = L => user && L.ownerUid === user.uid;
const canEdit = L => !!L && !!user && (isOwner(L) || (L.editors || []).includes((user.email || '').toLowerCase()));
const settingsOf = L => Object.assign(defaults(), L.settings || {});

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
function matchdayPoints(L, md, players) {
  const sc = (L.scores || {})[md.id] || {}, st = settingsOf(L);
  const entries = players.filter(p => isNum(sc[p.id])).map(p => ({ id: p.id, v: sc[p.id] }));
  const n = st.basis === 'all' ? players.length : entries.length;
  const pts = {}, ranks = {}, winners = new Set();
  entries.forEach(e => {
    const higher = entries.filter(x => x.v > e.v).length, equal = entries.filter(x => x.v === e.v).length;
    pts[e.id] = st.ties === 'average' ? n - (higher + (equal + 1) / 2) + 1 : n - higher;
    ranks[e.id] = higher + 1;
    if (higher === 0) winners.add(e.id);
  });
  return { pts, ranks, winners, count: entries.length };
}
function computeStandings(L, players, mds) {
  const rows = players.map(p => ({ p, pts: 0, played: 0, wins: 0, score: 0, form: [] }));
  mds.forEach(md => {
    const { pts, winners } = matchdayPoints(L, md, players);
    rows.forEach(r => {
      const v = pts[r.p.id];
      if (v === undefined) { r.form.push(null); return; }
      r.pts += v; r.played++; r.score += scoreOf(L, md.id, r.p.id);
      if (winners.has(r.p.id)) r.wins++;
      r.form.push({ v, top: winners.has(r.p.id), md });
    });
  });
  rows.sort((a, b) => b.pts - a.pts || b.wins - a.wins || b.score - a.score || String(a.p.name).localeCompare(b.p.name));
  rows.forEach((r, i) => {
    const q = rows[i - 1];
    r.pos = q && q.pts === r.pts && q.wins === r.wins && q.score === r.score ? q.pos : i + 1;
  });
  return rows;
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
  renderTable(); renderMatchdays(); renderForm(); renderSheet(); renderSettings();
  if (!pending.size) setStatus('idle');
}

function renderLeagueBar() {
  const all = [...leagues.entries()].sort((a, b) => String(a[1].name).localeCompare(b[1].name));
  const mine = all.filter(([, l]) => isOwner(l) || canEdit(l)), others = all.filter(([, l]) => !canEdit(l));
  const opt = ([id, l]) => `<option value="${esc(id)}"${id === currentId ? ' selected' : ''}>${esc(l.name || 'Untitled league')}</option>`;
  $('#leagueSelect').innerHTML = !all.length ? '<option>No leagues</option>' :
    (mine.length ? `<optgroup label="Leagues you can edit">${mine.map(opt).join('')}</optgroup>` : '') +
    (others.length ? `<optgroup label="Other leagues">${others.map(opt).join('')}</optgroup>` : '');
  $('#leagueSelect').disabled = !all.length;
}

function renderSub() {
  const L = cur(), n = playersOf(L).length, m = matchdaysOf(L).length;
  const owner = isOwner(L) ? 'You own this league.' : `Run by ${L.ownerName || L.ownerEmail || 'another user'}.`;
  $('#subline').textContent = `${plural(n, 'player')}, ${plural(m, 'match day')}. ${owner}`;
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
  if (!ps.length) { t.innerHTML = '<tbody><tr><td class="empty">Add players and match day scores to build the table.</td></tr></tbody>'; return; }
  const rows = computeStandings(L, ps, upto);
  const withData = upto.filter(m => hasData(L, m));
  let prevPos = null;
  if (withData.length > 1) {
    const last = withData[withData.length - 1];
    prevPos = Object.fromEntries(computeStandings(L, ps, upto.filter(m => m !== last)).map(r => [r.p.id, r.pos]));
  }
  const anyPlayed = rows.some(r => r.played);
  t.innerHTML = `<thead><tr><th class="l">Pos</th><th class="l">Player</th><th title="Match days played">Played</th>
    <th title="Match days with the top score">Wins</th><th title="Sum of game scores">Score</th><th>Points</th>
    <th class="l" title="Points from the last 5 match days">Last 5</th></tr></thead><tbody>` +
    rows.map(r => {
      const form = r.form.slice(-5).map(f => f === null ? '<span class="chip dnp" title="Did not play">–</span>'
        : `<span class="chip${f.top ? ' top' : ''}" title="${esc(f.md.label)}">${fmt(f.v)}</span>`).join('');
      return `<tr class="${anyPlayed && r.pos === 1 ? 'lead' : ''}">
        <td class="l pos">${r.pos}${prevPos && r.played ? moveBadge(prevPos[r.p.id], r.pos) : ''}</td>
        <td class="l pname">${esc(r.p.name || 'Unnamed')}</td><td>${r.played}</td><td>${r.wins}</td>
        <td class="${r.score < 0 ? 'neg' : ''}">${fmt(r.score)}</td><td class="ptsbig">${fmt(r.pts)}</td>
        <td class="l"><span class="form">${form}</span></td></tr>`;
    }).join('') + '</tbody>';
}

function renderMatchdays() {
  const L = cur(), ms = matchdaysOf(L), ps = playersOf(L), ed = canEdit(L);
  $('#addMdBtn').hidden = !ed;
  const list = $('#mdList'), det = $('#mdDetail');
  if (!ms.length) {
    list.innerHTML = ''; det.innerHTML = `<p class="empty">${ed ? 'No match days yet. Add one to enter scores.' : 'No match days yet.'}</p>`; return;
  }
  if (!selectedMd || !ms.find(m => m.id === selectedMd)) selectedMd = ms[ms.length - 1].id;
  list.innerHTML = ms.map(m => {
    const c = Object.values((L.scores || {})[m.id] || {}).filter(isNum).length;
    return `<button class="mditem" type="button" data-md="${m.id}" aria-pressed="${m.id === selectedMd}">
      <strong>${esc(m.label || 'Match day')}</strong><span>${m.date ? shortDate(m.date) : 'No date'}, ${plural(c, 'score')}</span></button>`;
  }).join('');
  const md = ms.find(m => m.id === selectedMd), { pts, ranks, winners } = matchdayPoints(L, md, ps);
  const played = ps.filter(p => isNum(scoreOf(L, md.id, p.id))).sort((a, b) => ranks[a.id] - ranks[b.id]);
  const missed = ps.filter(p => !isNum(scoreOf(L, md.id, p.id)));
  det.innerHTML = `<div class="detail-head"><div><h3>${esc(md.label)}</h3><span class="muted">${longDate(md.date)}</span></div>
    ${ed ? `<div class="actions"><button class="btn small" type="button" data-edit-md="${md.id}">Edit match day</button>
      <button class="btn small danger" type="button" data-del-md="${md.id}">Delete match day</button></div>` : ''}</div>
    <div class="scroll"><table class="std"><thead><tr><th class="l">Rank</th><th class="l">Player</th><th>Score</th><th>Points</th></tr></thead><tbody>
    ${played.map(p => `<tr class="${winners.has(p.id) ? 'lead' : ''}"><td class="l pos">${ranks[p.id]}</td><td class="l pname">${esc(p.name)}</td>
      <td class="${scoreOf(L, md.id, p.id) < 0 ? 'neg' : ''}">${fmt(scoreOf(L, md.id, p.id))}</td><td class="ptsbig">${fmt(pts[p.id])}</td></tr>`).join('')
      || '<tr><td class="empty" colspan="4">No scores entered for this match day.</td></tr>'}
    </tbody></table></div>
    ${missed.length ? `<p class="muted" style="margin:10px 0 0">Didn’t play: ${missed.map(p => esc(p.name)).join(', ')}</p>` : ''}`;
}

function renderForm() {
  const L = cur(), ps = playersOf(L), ms = matchdaysOf(L);
  $$('#formMode button').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === formMode));
  $('#formHint').textContent = {
    points: 'League points each player earned on every match day. Gold marks the top score of the day.',
    rank: 'Where each player finished on each match day (1 is the top score).',
    position: 'Each player’s position in the league table after every match day.'
  }[formMode];
  const t = $('#formGrid');
  if (!ps.length || !ms.length) { t.innerHTML = '<tbody><tr><td class="empty">Form appears once there are players and match days.</td></tr></tbody>'; return; }
  const order = computeStandings(L, ps, ms);
  const days = ms.map(m => matchdayPoints(L, m, ps));
  const after = formMode === 'position' ? ms.map((m, i) => Object.fromEntries(computeStandings(L, ps, ms.slice(0, i + 1)).map(r => [r.p.id, r]))) : null;
  const lastCol = { points: 'Total', rank: 'Avg rank', position: 'Now' }[formMode];
  t.innerHTML = `<thead><tr><th class="sticky">Player</th>${ms.map(m => `<th>${esc(m.label)}<small>${shortDate(m.date)}</small></th>`).join('')}<th>${lastCol}</th></tr></thead><tbody>` +
    order.map(r => {
      const id = r.p.id; let sum = 0, cnt = 0;
      const cells = ms.map((m, i) => {
        const d = days[i];
        if (formMode === 'position') {
          const row = after[i][id];
          if (!row.played) return '<td><span class="chip dnp">–</span></td>';
          const prev = i > 0 && after[i - 1][id].played ? after[i - 1][id].pos : null;
          return `<td><span class="chip${row.pos === 1 ? ' top' : ''}">${row.pos}</span>${moveBadge(prev, row.pos)}</td>`;
        }
        if (d.pts[id] === undefined) return '<td><span class="chip dnp" title="Did not play">–</span></td>';
        const v = formMode === 'points' ? d.pts[id] : d.ranks[id];
        sum += v; cnt++;
        return `<td><span class="chip${d.winners.has(id) ? ' top' : ''}" title="Score ${fmt(scoreOf(L, m.id, id))}">${fmt(v)}</span></td>`;
      }).join('');
      const last = formMode === 'points' ? fmt(r.pts) : formMode === 'rank' ? (cnt ? fmt(Math.round(sum / cnt * 10) / 10) : '–') : (r.played ? r.pos : '–');
      return `<tr><th class="sticky">${esc(r.p.name)}</th>${cells}<td class="tot">${last}</td></tr>`;
    }).join('') + '</tbody>';
}

function renderSheet() {
  const L = cur(), ps = playersOf(L), ms = matchdaysOf(L), ed = canEdit(L);
  $('#sheetActions').hidden = !ed;
  $('#sheetHint').hidden = !ed;
  const key = [currentId, ed, ps.map(p => p.id).join(','), ms.map(m => m.id).join(',')].join('|');
  if (key !== gridKey) { gridKey = key; buildGrid(L, ps, ms, ed); }
  else syncGrid(L, ps, ms);
  updateGrid(L, ps, ms);
}
function buildGrid(L, ps, ms, ed) {
  const g = $('#grid');
  if (!ps.length && !ms.length) {
    g.innerHTML = `<tbody><tr><td class="empty">${ed ? 'No players yet. Add players and a match day, or paste your sheet from Excel.' : 'No scores yet.'}</td></tr></tbody>`; return;
  }
  const ro = ed ? '' : ' readonly', dis = ed ? '' : ' disabled';
  g.innerHTML = `<thead><tr><th class="sticky">Player</th>` + ms.map(m => `<th><div class="mdhead"><div class="row">
      <span class="mdlabel" id="ml-${m.id}">${esc(m.label)}</span>
      ${ed ? `<button class="x" type="button" data-edit-md="${m.id}" aria-label="Edit ${esc(m.label)}" title="Edit match day">✎</button>
      <button class="x del" type="button" data-del-md="${m.id}" aria-label="Delete ${esc(m.label)}" title="Delete match day">×</button>` : ''}
      </div><span class="mddate" id="mdt-${m.id}">${m.date ? shortDate(m.date) : ''}</span></div></th>`).join('') +
    `<th class="tot">Points</th></tr></thead><tbody>` +
    ps.map((p, ri) => `<tr><th class="sticky"><div class="prow">
        <input class="pinput" data-pname="${p.id}" value="${esc(p.name)}" aria-label="Player name"${ro}>
        ${ed ? `<button class="x del" type="button" data-del-player="${p.id}" aria-label="Delete ${esc(p.name)}" title="Delete player">×</button>` : ''}
      </div></th>` + ms.map((m, ci) => {
        const v = scoreOf(L, m.id, p.id);
        return `<td id="c-${m.id}-${p.id}"><div class="cell"><input type="number" step="any" inputmode="decimal"
          data-cell="${m.id}|${p.id}" data-r="${ri}" data-c="${ci}" value="${isNum(v) ? v : ''}" class="${isNum(v) && v < 0 ? 'neg' : ''}"
          aria-label="${esc(p.name)} score, ${esc(m.label)}"${dis}><span class="chip" id="p-${m.id}-${p.id}"></span></div></td>`;
      }).join('') + `<td class="tot" id="t-${p.id}">0</td></tr>`).join('') + '</tbody>';
}
function syncGrid(L, ps, ms) {
  const a = document.activeElement;
  $$('#grid input[data-cell]').forEach(el => {
    if (el === a) return;
    const [mid, pid] = el.dataset.cell.split('|'), v = scoreOf(L, mid, pid);
    const s = isNum(v) ? String(v) : '';
    if (el.value !== s) el.value = s;
    el.classList.toggle('neg', isNum(v) && v < 0);
  });
  $$('#grid input[data-pname]').forEach(el => { if (el !== a) el.value = (L.players[el.dataset.pname] || {}).name || ''; });
  ms.forEach(m => {
    const l = document.getElementById('ml-' + m.id), d = document.getElementById('mdt-' + m.id);
    if (l) l.textContent = m.label; if (d) d.textContent = m.date ? shortDate(m.date) : '';
  });
}
function updateGrid(L, ps, ms) {
  const totals = Object.fromEntries(ps.map(p => [p.id, 0]));
  ms.forEach(m => {
    const { pts, winners } = matchdayPoints(L, m, ps);
    ps.forEach(p => {
      const chip = document.getElementById(`p-${m.id}-${p.id}`), td = document.getElementById(`c-${m.id}-${p.id}`);
      if (!chip) return;
      const v = pts[p.id];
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
  const eds = L.editors || [];
  $('#people').innerHTML = `<li><span>${esc(L.ownerName || '')} <span class="muted">${esc(L.ownerEmail || '')}</span></span><span class="muted">Owner</span></li>` +
    eds.map(e => `<li><span>${esc(e)}</span>${own ? `<button class="btn small danger" type="button" data-rm-editor="${esc(e)}">Remove</button>` : '<span class="muted">Editor</span>'}</li>`).join('');
  $('#addEditorRow').hidden = !own;
  $('#dangerBox').hidden = !own;
  $('#importLocal').hidden = !localLeagues().length;
}

/* ---------- Actions ---------- */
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
    ownerEmail: (user.email || '').toLowerCase(), editors: [],
    settings: Object.assign(defaults(), data.settings || {}),
    players: data.players || {}, matchdays: data.matchdays || {}, scores: data.scores || {},
    createdAt: serverTimestamp(), updatedAt: serverTimestamp()
  });
  return ref.id;
}
async function newLeague() {
  const name = prompt('Name of the new league:', 'New league'); if (name === null) return;
  try { const id = await createLeague({ name: name.trim() || 'New league' }); selectLeague(id); tab = 'sheet'; renderAll(); toast('League created'); }
  catch (e) { toast('Couldn’t create the league: ' + e.message); }
}

function deleteMatchday(mid) {
  const L = cur(), md = L.matchdays[mid]; if (!md) return;
  if (!confirm(`Delete ${md.label || 'this match day'} and all its scores?`)) return;
  queue(`matchdays.${mid}`, DEL); queue(`scores.${mid}`, DEL); flushNow();
  gridKey = ''; renderAll(); toast('Match day deleted');
}
function deletePlayer(pid) {
  const L = cur(), p = L.players[pid]; if (!p) return;
  if (!confirm(`Delete ${p.name || 'this player'} and all their scores?`)) return;
  queue(`players.${pid}`, DEL);
  Object.keys(L.scores || {}).forEach(mid => { if (pid in L.scores[mid]) queue(`scores.${mid}.${pid}`, DEL); });
  flushNow(); renderAll(); toast('Player deleted');
}
function addPlayer() {
  const L = cur(), name = prompt('Player name:', 'Player ' + (playersOf(L).length + 1)); if (name === null) return;
  const order = Math.max(0, ...playersOf(L).map(p => (p.order ?? 0) + 1));
  queue(`players.${uid()}`, { name: name.trim() || 'Player', order }); flushNow(); renderAll();
}

function openMdDialog(mid) {
  const L = cur(), ps = playersOf(L); editingMd = mid || null;
  const md = mid ? L.matchdays[mid] : { label: 'M' + (matchdaysOf(L).length + 1), date: new Date().toISOString().slice(0, 10) };
  $('#mdDialogTitle').textContent = mid ? 'Edit match day' : 'Add match day';
  $('#mdName').value = md.label || ''; $('#mdDate').value = md.date || '';
  $('#mdScores').innerHTML = ps.length ? ps.map(p => {
    const v = mid ? scoreOf(L, mid, p.id) : undefined;
    return `<label><span>${esc(p.name)}</span><input type="number" step="any" inputmode="decimal" data-pid="${p.id}" value="${isNum(v) ? v : ''}"></label>`;
  }).join('') : '<p class="muted">Add players first to enter scores here.</p>';
  $('#mdDialog').showModal();
}
function saveMdDialog() {
  const L = cur(), label = $('#mdName').value.trim() || 'Match day', date = $('#mdDate').value || '';
  const scores = {};
  $$('#mdScores input[data-pid]').forEach(i => { const v = i.value.trim(); if (v !== '' && isFinite(Number(v))) scores[i.dataset.pid] = Number(v); });
  if (editingMd) {
    queue(`matchdays.${editingMd}.label`, label); queue(`matchdays.${editingMd}.date`, date);
    queue(`scores.${editingMd}`, scores);
  } else {
    const id = uid(), order = Math.max(0, ...matchdaysOf(L).map(m => (m.order ?? 0) + 1));
    queue(`matchdays.${id}`, { label, date, order }); queue(`scores.${id}`, scores);
    selectedMd = id;
  }
  flushNow(); $('#mdDialog').close(); renderAll(); toast(editingMd ? 'Match day updated' : 'Match day added');
}

function parsePaste(text) {
  const sep = text.includes('\t') ? '\t' : ',';
  const rows = text.replace(/\r/g, '').trim().split('\n').map(l => l.split(sep).map(c => c.trim()));
  const numeric = c => c !== '' && c !== undefined && isFinite(Number(c));
  const header = rows.find(r => r.slice(1).some(c => c && !numeric(c)) && !r.slice(1).some(numeric));
  const dataRows = rows.filter(r => r[0] && !/^date$/i.test(r[0]) && r.slice(1).some(numeric));
  if (!dataRows.length) return null;
  const width = Math.max(...dataRows.map(r => r.length)), cols = [];
  for (let c = 1; c < width; c++) if (dataRows.some(r => numeric(r[c]))) cols.push(c);
  const players = {}, matchdays = {}, scores = {}, pids = dataRows.map(() => uid());
  dataRows.forEach((r, i) => players[pids[i]] = { name: r[0], order: i });
  cols.forEach((c, i) => {
    const id = uid(); matchdays[id] = { label: (header && header[c]) || 'M' + (i + 1), date: '', order: i }; scores[id] = {};
    dataRows.forEach((r, j) => { if (numeric(r[c])) scores[id][pids[j]] = Number(r[c]); });
  });
  return { players, matchdays, scores };
}

function toOnline(L) {
  const players = {}, matchdays = {}, scores = {}, pmap = {}, mmap = {};
  const pl = Array.isArray(L.players) ? L.players : Object.entries(L.players || {}).map(([id, p]) => ({ id, ...p }));
  const md = Array.isArray(L.matchdays) ? L.matchdays : Object.entries(L.matchdays || {}).map(([id, m]) => ({ id, ...m }));
  pl.forEach((p, i) => { const id = uid(); pmap[p.id] = id; players[id] = { name: String(p.name || 'Player'), order: p.order ?? i }; });
  md.forEach((m, i) => {
    const id = uid(); mmap[m.id] = id; matchdays[id] = { label: String(m.label || 'M' + (i + 1)), date: m.date || '', order: m.order ?? i }; scores[id] = {};
    Object.entries((L.scores || {})[m.id] || {}).forEach(([pid, v]) => { if (pmap[pid] && isNum(v)) scores[id][pmap[pid]] = v; });
  });
  return { name: L.name || 'Imported league', settings: L.settings, players, matchdays, scores };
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
    if (b.dataset.md) { selectedMd = b.dataset.md; renderMatchdays(); }
    else if (b.dataset.editMd) openMdDialog(b.dataset.editMd);
    else if (b.dataset.delMd) deleteMatchday(b.dataset.delMd);
    else if (b.dataset.delPlayer) deletePlayer(b.dataset.delPlayer);
    else if (b.dataset.rmEditor) {
      const L = cur(); queue('editors', (L.editors || []).filter(x => x !== b.dataset.rmEditor)); flushNow(); renderSettings();
    }
  });

  const grid = $('#grid');
  grid.addEventListener('input', e => {
    const el = e.target, L = cur(); if (!canEdit(L)) return;
    if (el.dataset.cell) {
      const [mid, pid] = el.dataset.cell.split('|'), raw = el.value.trim();
      if (raw === '') queue(`scores.${mid}.${pid}`, DEL);
      else { const n = Number(raw); if (!isFinite(n)) return; queue(`scores.${mid}.${pid}`, n); }
      el.classList.toggle('neg', raw !== '' && Number(raw) < 0);
      renderAll();
    } else if (el.dataset.pname) { queue(`players.${el.dataset.pname}.name`, el.value); renderAll(); }
  });
  grid.addEventListener('keydown', e => {
    const el = e.target;
    if (e.key === 'Enter' && el.dataset.cell) {
      e.preventDefault();
      const next = grid.querySelector(`input[data-r="${+el.dataset.r + (e.shiftKey ? -1 : 1)}"][data-c="${el.dataset.c}"]`);
      if (next) { next.focus(); next.select(); } else el.blur();
    }
  });
  grid.addEventListener('wheel', e => { if (e.target.type === 'number' && document.activeElement === e.target) e.target.blur(); }, { passive: true });

  $('#addPlayer').onclick = addPlayer;
  $('#addMdBtn').onclick = () => openMdDialog(null);
  $('#addMdBtn2').onclick = () => openMdDialog(null);
  $('#mdCancel').onclick = () => $('#mdDialog').close();
  $('#mdSave').onclick = saveMdDialog;
  $('#mdScores').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.dataset.pid) {
      e.preventDefault();
      const all = $$('#mdScores input'), i = all.indexOf(e.target);
      if (all[i + 1]) all[i + 1].focus(); else $('#mdSave').focus();
    }
  });

  $$('input[name=basis],input[name=ties]').forEach(r => r.addEventListener('change', () => {
    queue(`settings.${r.name}`, r.value); flushNow(); renderAll();
  }));

  $('#addEditor').onclick = () => {
    const L = cur(), email = $('#editorEmail').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Enter a valid email address'); return; }
    const eds = L.editors || [];
    if (eds.includes(email) || email === L.ownerEmail) { toast('That person can already edit'); return; }
    queue('editors', [...eds, email]); flushNow(); $('#editorEmail').value = ''; renderSettings(); toast('Editor added');
  };

  $('#deleteLeague').onclick = async () => {
    const L = cur();
    if (!confirm(`Delete “${L.name}” with all its players and scores, for everyone? This can’t be undone.`)) return;
    pending.clear(); pendingLeague = null;
    const gone = currentId;
    try {
      await deleteDoc(doc(db, 'leagues', gone)); leagues.delete(gone);
      const next = [...leagues.entries()].find(([, l]) => l.ownerUid === user.uid) || [...leagues.entries()][0];
      history.replaceState(null, '', location.pathname); selectLeague(next ? next[0] : null); toast('League deleted');
    }
    catch (e) { toast('Couldn’t delete: ' + e.message); }
  };

  $('#exportCsv').onclick = () => {
    const L = cur(), ps = playersOf(L), ms = matchdaysOf(L);
    const upto = asOf === 'latest' ? ms : ms.slice(0, ms.findIndex(m => m.id === asOf) + 1);
    const rows = computeStandings(L, ps, upto), q = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v;
    const days = upto.map(m => matchdayPoints(L, m, ps).pts);
    const lines = [['Pos', 'Player', 'Played', 'Wins', 'Score', 'Points', ...upto.map(m => m.label + ' pts')].map(q).join(',')];
    rows.forEach(r => lines.push([r.pos, r.p.name, r.played, r.wins, r.score, r.pts, ...days.map(d => d[r.p.id] ?? '')].map(q).join(',')));
    download(slug(L.name) + '-table.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv');
  };
  $('#exportJson').onclick = () => {
    const L = cur();
    download(slug(L.name) + '-backup.json', JSON.stringify({ format: 'league-table-v2', league: {
      name: L.name, settings: settingsOf(L), players: L.players || {}, matchdays: L.matchdays || {}, scores: L.scores || {} } }, null, 2), 'application/json');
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
    if ((playersOf(L).length || matchdaysOf(L).length) && !confirm(`Replace the players and scores in “${L.name}” with the pasted data?`)) return;
    queue('players', parsed.players); queue('matchdays', parsed.matchdays); queue('scores', parsed.scores);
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
    let first = true;
    unsubLeagues = onSnapshot(collection(db, 'leagues'), snap => {
      $('#loadError').hidden = true;
      leagues.clear(); snap.forEach(d => leagues.set(d.id, d.data()));
      if (!currentId || !leagues.has(currentId)) {
        const h = location.hash.slice(1);
        const mine = [...leagues.entries()].filter(([, l]) => l.ownerUid === u.uid);
        currentId = leagues.has(h) ? h : (mine[0] || [...leagues.entries()][0] || [null])[0];
        gridKey = ''; if (currentId && !first) history.replaceState(null, '', '#' + currentId);
      }
      first = false;
      reapplyPending(); renderAll();
    }, err => {
      const box = $('#loadError'); box.hidden = false;
      box.textContent = err.code === 'permission-denied'
        ? 'Leagues couldn’t load because the database rules block it. Publish the rules from firestore.rules (see README).'
        : 'Leagues couldn’t load: ' + err.message;
    });
  });
}

const configured = firebaseConfig && firebaseConfig.apiKey && !/^YOUR/i.test(firebaseConfig.apiKey);
if (configured) start(); else show('setup');
