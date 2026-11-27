import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, collection, doc, onSnapshot, updateDoc, deleteField, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { GAME_TYPES, replay } from "./rules.js";

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isNum = v => typeof v === 'number' && isFinite(v);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3);
const today = () => new Date().toISOString().slice(0, 10);
const signed = n => n > 0 ? '+' + n : n < 0 ? '−' + (-n) : '0';
const BALL = ['#F2B705', '#1F4FB0', '#C8231E', '#5B2C83', '#E8731A', '#1E7A3C', '#7A1F1F', '#111111'];
const ball = (n, size = '') => {
  const k = n <= 8 ? 'solid' : n <= 15 ? 'stripe' : 'cue';
  const c = n <= 8 ? BALL[n - 1] : n <= 15 ? BALL[n - 9] : '#F4F1EA';
  return `<span class="ball ${k} ${size}" style="--c:${c}" aria-hidden="true"><span>${n}</span></span>`;
};
const shuffle = a => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); }

const params = new URLSearchParams(location.search);
let leagueId = params.get('league'), mdId = params.get('md');
let auth, db, user = null;
const leagues = new Map();
let mode = 'pot', setup = null, setupKey = '', lastSaved = null, busy = false;
try { const t = localStorage.getItem('chalk-type'); if (t && GAME_TYPES[t]) var savedType = t; } catch (e) {}

const L = () => leagues.get(leagueId);
const canEdit = l => !!l && !!user && (l.ownerUid === user.uid || (l.editors || []).includes((user.email || '').toLowerCase()));
const playersOf = l => Object.entries(l.players || {}).map(([id, p]) => ({ id, ...p })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
const matchdaysOf = l => Object.entries(l.matchdays || {}).map(([id, m]) => ({ id, ...m }))
  .sort((a, b) => (a.date && b.date && a.date !== b.date) ? (a.date < b.date ? -1 : 1) : (a.order ?? 0) - (b.order ?? 0));
const gamesOf = md => Object.values(md.games || {}).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
const nameOf = pid => esc(((L().players || {})[pid] || {}).name || 'Player');

function setUrl() {
  const q = new URLSearchParams(); if (leagueId) q.set('league', leagueId); if (mdId) q.set('md', mdId);
  history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : ''));
  $('#backLink').href = 'index.html' + (leagueId ? '#' + leagueId : '');
}
async function write(upd) {
  try { await updateDoc(doc(db, 'leagues', leagueId), { ...upd, updatedAt: serverTimestamp() }); }
  catch (e) { toast(e.code === 'permission-denied' ? 'You can’t edit this league' : 'Not saved: ' + e.message); }
}

/* ---------- Setup ---------- */
function defaultOrder(md, sel) {
  const games = gamesOf(md), prev = games[games.length - 1];
  if (!prev) return { order: shuffle(sel), how: 'random' };
  const sc = prev.scores || {};
  const fresh = shuffle(sel.filter(p => !isNum(sc[p])));
  const played = sel.filter(p => isNum(sc[p])).sort((a, b) => sc[a] - sc[b]);
  return { order: [...fresh, ...played], how: 'lowest' };
}
function ensureSetup(l, md) {
  const key = `${leagueId}|${mdId}|${gamesOf(md).length}`;
  if (key === setupKey && setup) return;
  setupKey = key;
  const valid = playersOf(l).map(p => p.id);
  const sel = (md.present && md.present.length ? md.present : valid).filter(id => valid.includes(id));
  const prevType = (gamesOf(md).slice(-1)[0] || {}).type;
  const d = defaultOrder(md, sel);
  setup = { type: GAME_TYPES[prevType] ? prevType : (savedType || '19'), sel, order: d.order, how: d.how };
}

function renderSetup(l, md) {
  ensureSetup(l, md);
  const ed = canEdit(l), ps = playersOf(l), games = gamesOf(md);
  const editable = [...leagues.entries()].filter(([, x]) => canEdit(x));
  const leagueOpts = editable.map(([id, x]) => `<option value="${id}"${id === leagueId ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
  const mdOpts = matchdaysOf(l).map(m => `<option value="${m.id}"${m.id === mdId ? ' selected' : ''}>${esc(m.label)}${m.date ? ' (' + m.date + ')' : ''}</option>`).join('') +
    `<option value="__new">+ New match day today</option>`;
  const prev = games[games.length - 1];
  const prevSc = prev ? prev.scores || {} : {};
  const last = lastSaved ? `<div class="lastgame"><h3>Last game: ${esc(lastSaved.winner)} won</h3>
      <span class="muted">${lastSaved.line}</span></div>` : '';
  if (!ed) {
    $('#view').innerHTML = `<p class="center">No game on the board right now for ${esc(md.label)}.<br><span class="muted">The league’s editors can start one.</span></p>`; return;
  }
  $('#view').innerHTML = `${last}<div class="setup"><div>
      <div class="block"><span class="lbl">League and match day</span>
        <div class="row"><label class="sr" for="lgSel">League</label><select id="lgSel" class="chalk">${leagueOpts}</select>
        <label class="sr" for="mdSel">Match day</label><select id="mdSel" class="chalk">${mdOpts}</select></div>
        <p class="muted" style="margin:6px 0 0">${games.length ? `Game ${games.length + 1} of the night.` : 'First game of the night.'}</p></div>
      <div class="block"><span class="lbl">Which game?</span>
        <div class="types">${Object.values(GAME_TYPES).map(t => `<button type="button" class="type" data-type="${t.key}" aria-pressed="${setup.type === t.key}">
          <strong>${t.key}</strong><span>${t.key === '19' ? 'Starts on 3' : 'Starts on 5'}</span></button>`).join('')}</div>
        <p class="note" style="margin-top:10px">${GAME_TYPES[setup.type].note} Hitting the wrong ball first loses that ball’s points.</p></div>
      <div class="block"><span class="lbl">Who’s playing</span>
        <div class="chips">${ps.map(p => `<button type="button" class="chip" data-pick="${p.id}" aria-pressed="${setup.sel.includes(p.id)}">${esc(p.name)}</button>`).join('')}</div></div>
    </div><div>
      <div class="block"><span class="lbl">Playing order</span>
        <p class="muted" style="margin:0 0 8px">${setup.how === 'random' ? 'Random order for the first game.' : setup.how === 'lowest' ? 'Lowest score in the last game breaks first.' : 'Your own order.'}</p>
        <ol class="order">${setup.order.map((pid, i) => `<li><span class="nm">${nameOf(pid)}${isNum(prevSc[pid]) ? ` <small>(${prevSc[pid]} last game)</small>` : ''}</span>
          <button type="button" class="mv" data-up="${i}" aria-label="Move up"${i === 0 ? ' disabled' : ''}>▲</button>
          <button type="button" class="mv" data-down="${i}" aria-label="Move down"${i === setup.order.length - 1 ? ' disabled' : ''}>▼</button></li>`).join('')}</ol>
        <div class="row"><button type="button" class="cbtn" id="shuffleBtn">Shuffle</button>
          ${prev ? '<button type="button" class="cbtn" id="lowestBtn">Lowest first</button>' : ''}</div></div>
      <div class="block"><button type="button" class="cbtn big go" id="startBtn"${setup.order.length < 2 ? ' disabled' : ''}>Rack them up</button>
        ${setup.order.length < 2 ? '<p class="muted">Pick at least two players.</p>' : ''}</div>
    </div></div>`;
}

/* ---------- Play ---------- */
function renderPlay(l, md) {
  const live = md.live, T = GAME_TYPES[live.type], r = replay(live.type, live.order, live.log), ed = canEdit(l);
  const gameNo = gamesOf(md).length + 1;
  const shooter = r.shooter;
  let prompt;
  if (r.over) prompt = 'Game over.';
  else if (mode === 'wrong') prompt = `Foul: tap the ball <b>${nameOf(shooter)}</b> hit first.`;
  else if (mode === 'off') prompt = 'Tap the ball that fell. It comes off the table with no points.';
  else prompt = `<b>${nameOf(shooter)}</b> to shoot. Tap every ball that drops.`;
  const lead = r.leaders.length === 1 ? nameOf(r.leaders[0]) : r.leaders.map(nameOf).join(' & ');
  const logLines = (live.log || []).slice(-6).reverse().map(e => {
    const n = nameOf(e.pid);
    if (e.kind === 'pot') return `${n} potted ${e.ball} (${signed(e.pts)})`;
    if (e.kind === 'wrong') return `${n} hit the wrong ball, ${e.ball} (${signed(e.pts)})`;
    if (e.kind === 'white') return `${n} potted the white (${signed(e.pts)})`;
    if (e.kind === 'off') return `${e.ball} came off on a foul`;
    return `${n} missed`;
  });
  $('#view').innerHTML = `<div class="play"><section>
      <div class="head2"><h2>${T.name}</h2><span class="muted">Game ${gameNo}, ${esc(md.label)}</span></div>
      <ol class="players">${live.order.map(pid => {
        const sc = r.scores[pid], sh = r.shots[pid].slice(-4).map(signed).join(' ');
        const cls = [pid === shooter && !r.over ? 'turn' : '', r.leaders.includes(pid) && sc !== 0 ? 'lead' : '', r.out.has(pid) ? 'out' : ''].join(' ');
        return `<li class="pl ${cls}"><span class="arrow">➜</span><span class="nm">${nameOf(pid)}<small>${sh || '&nbsp;'}</small></span>
          <span class="sc${sc < 0 ? ' neg' : ''}">${sc}</span></li>`;
      }).join('')}</ol>
      <ul class="log">${logLines.map(x => `<li>${x}</li>`).join('')}</ul>
    </section><section>
      <div class="onball">${r.on != null ? ball(r.on, 'lg') : ''}<div>
        <span class="muted">On ball</span><br><span class="v">${r.on != null ? `${r.on} is worth ${T.value(r.on)}` : 'Table cleared'}</span></div></div>
      <div class="stat"><span>Left on table <b>${r.remaining}</b></span><span>Leading <b>${lead} ${r.top}</b></span></div>
      <div class="rack">${T.sequence.map(b => {
        const gone = r.potted.has(b);
        return `<button type="button" class="rb${gone ? ' gone' : ''}${b === r.on ? ' on' : ''}" data-ball="${b}" ${gone || r.over || !ed ? 'disabled' : ''} aria-label="Ball ${b}, ${T.value(b)} points${gone ? ', potted' : ''}">
          ${ball(b)}<small>${T.value(b)}</small></button>`;
      }).join('')}</div>
      ${ed ? `<p class="prompt">${prompt}</p>
      <div class="acts">
        <button type="button" class="cbtn hi" id="missBtn"${r.over ? ' disabled' : ''}>Miss, next player</button>
        <button type="button" class="cbtn warn" id="wrongBtn" aria-pressed="${mode === 'wrong'}"${r.over ? ' disabled' : ''}>Wrong ball</button>
        <button type="button" class="cbtn warn" id="whiteBtn"${r.over ? ' disabled' : ''}>White potted (${signed(T.whitePenalty(r.on))})</button>
        <button type="button" class="cbtn" id="offBtn" aria-pressed="${mode === 'off'}"${r.over ? ' disabled' : ''}>Ball fell on a foul</button>
        <button type="button" class="cbtn" id="undoBtn"${(live.log || []).length ? '' : ' disabled'}>Undo</button>
      </div>
      <div class="row" style="margin-top:18px"><button type="button" class="cbtn" id="abandonBtn">Abandon game</button></div>`
      : `<p class="muted">Watching live. Only the league’s editors can mark shots.</p>`}
    </section></div>
    ${r.over ? `<div class="over" role="dialog" aria-modal="true" aria-labelledby="ovTitle"><div class="card">
      <h2 id="ovTitle">${r.leaders.length === 1 ? `${lead} wins!` : `Tie: ${lead}`}</h2>
      <p class="muted">${r.remaining ? `${r.remaining} left on the table can’t change the winner.` : 'Table cleared.'}</p>
      <table>${[...live.order].sort((a, b) => r.scores[b] - r.scores[a]).map(pid => `<tr><td>${nameOf(pid)}</td><td class="${r.scores[pid] < 0 ? 'neg' : ''}">${r.scores[pid]}</td></tr>`).join('')}</table>
      ${ed ? `<div class="row" style="justify-content:center"><button type="button" class="cbtn" id="undoBtn2">Undo last shot</button>
        <button type="button" class="cbtn big go" id="saveBtn">Save to ${esc(md.label)}</button></div>` : '<p class="muted">Waiting for the score to be saved.</p>'}
    </div></div>` : ''}`;
}

/* ---------- Render ---------- */
let lastSig = '';
const sigOf = () => JSON.stringify([leagueId, mdId, mode, leagues.size, L() || null], (k, v) => (k === 'updatedAt' || k === 'createdAt') ? undefined : v);
function render() {
  if (!user) return;
  lastSig = sigOf();
  const l = L();
  if (!l) {
    const editable = [...leagues.entries()].filter(([, x]) => canEdit(x));
    if (editable.length && !leagueId) { leagueId = editable[0][0]; setUrl(); return render(); }
    $('#view').innerHTML = `<p class="center">${leagueId ? 'That league wasn’t found.' : 'No leagues you can edit yet.'}<br><a href="index.html" style="color:var(--blue)">Go to the league table</a></p>`; return;
  }
  const mds = matchdaysOf(l);
  if (!mdId || !l.matchdays || !l.matchdays[mdId]) { mdId = mds.length ? mds[mds.length - 1].id : null; setUrl(); }
  $('#title').textContent = l.name || 'Chalkboard';
  document.title = 'Chalkboard: ' + (l.name || 'League');
  if (!mdId) {
    $('#view').innerHTML = canEdit(l) ? `<p class="center">No match days yet.<br><button type="button" class="cbtn big go" id="newMdBtn" style="margin-top:14px">Start tonight’s match day</button></p>`
      : '<p class="center">No match days yet.</p>'; return;
  }
  const md = { id: mdId, ...l.matchdays[mdId] };
  if (md.live && GAME_TYPES[md.live.type]) renderPlay(l, md); else { mode = 'pot'; renderSetup(l, md); }
}

/* ---------- Actions ---------- */
function curMd() { return L().matchdays[mdId]; }
async function act(entry) {
  const md = curMd(), live = structuredClone(md.live);
  live.log = [...(live.log || []), entry];
  md.live = live; mode = 'pot'; render();
  await write({ [`matchdays.${mdId}.live`]: live });
}
async function undo() {
  const md = curMd(), live = structuredClone(md.live);
  if (!live.log || !live.log.length) return;
  live.log.pop(); md.live = live; mode = 'pot'; render();
  await write({ [`matchdays.${mdId}.live`]: live });
}
async function newMatchday() {
  const l = L(), mds = matchdaysOf(l), last = mds[mds.length - 1], valid = playersOf(l).map(p => p.id);
  const present = last && last.present ? last.present.filter(id => valid.includes(id)) : valid;
  const id = uid(), order = Math.max(0, ...mds.map(m => (m.order ?? 0) + 1));
  const md = { label: 'GW' + (mds.length + 1), date: today(), order, present, games: {} };
  l.matchdays = { ...(l.matchdays || {}), [id]: md }; mdId = id; setUrl(); setupKey = ''; render();
  await write({ [`matchdays.${id}`]: md });
}
async function start() {
  if (setup.order.length < 2) return;
  try { localStorage.setItem('chalk-type', setup.type); } catch (e) {}
  const live = { type: setup.type, order: setup.order, log: [], gid: uid(), started: Date.now(), by: user.uid };
  const md = curMd(); md.live = live; lastSaved = null; render();
  const upd = { [`matchdays.${mdId}.live`]: live };
  if (md.present) { const add = setup.order.filter(p => !md.present.includes(p)); if (add.length) upd[`matchdays.${mdId}.present`] = [...md.present, ...add]; }
  await write(upd);
}
async function saveGame() {
  if (busy) return; busy = true;
  const md = curMd(), live = md.live, r = replay(live.type, live.order, live.log);
  const order = Math.max(-1, ...gamesOf(md).map(g => g.order ?? 0)) + 1;
  const game = { order, type: live.type, scores: r.scores, log: live.log, playOrder: live.order };
  const winner = r.leaders.map(nameOf).join(' & ');
  lastSaved = { winner, line: [...live.order].sort((a, b) => r.scores[b] - r.scores[a]).map(p => `${nameOf(p)} ${r.scores[p]}`).join(', ') };
  md.games = { ...(md.games || {}), [live.gid]: game }; delete md.live; setupKey = ''; render();
  await write({ [`matchdays.${mdId}.games.${live.gid}`]: game, [`matchdays.${mdId}.live`]: deleteField() });
  busy = false; toast('Game saved to ' + md.label);
}
async function abandon() {
  if (!confirm('Abandon this game? Its shots will be wiped and nothing is saved.')) return;
  const md = curMd(); delete md.live; render();
  await write({ [`matchdays.${mdId}.live`]: deleteField() });
}

document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  const l = L(), md = l && mdId ? curMd() : null;
  if (b.id === 'signIn') return signIn();
  if (b.id === 'newMdBtn') return newMatchday();
  if (!md) return;
  if (md.live) {
    const live = md.live, T = GAME_TYPES[live.type], r = replay(live.type, live.order, live.log);
    if (b.dataset.ball) {
      const n = +b.dataset.ball;
      if (mode === 'wrong') return act({ kind: 'wrong', pid: r.shooter, ball: n, pts: -T.value(n) });
      if (mode === 'off') return act({ kind: 'off', pid: r.shooter, ball: n, pts: 0 });
      return act({ kind: 'pot', pid: r.shooter, ball: n, pts: T.value(n) });
    }
    if (b.id === 'missBtn') return act({ kind: 'miss', pid: r.shooter });
    if (b.id === 'whiteBtn') return act({ kind: 'white', pid: r.shooter, pts: T.whitePenalty(r.on) });
    if (b.id === 'wrongBtn') { mode = mode === 'wrong' ? 'pot' : 'wrong'; return render(); }
    if (b.id === 'offBtn') { mode = mode === 'off' ? 'pot' : 'off'; return render(); }
    if (b.id === 'undoBtn' || b.id === 'undoBtn2') return undo();
    if (b.id === 'saveBtn') return saveGame();
    if (b.id === 'abandonBtn') return abandon();
    return;
  }
  if (b.dataset.type) { setup.type = b.dataset.type; return render(); }
  if (b.dataset.pick) {
    const p = b.dataset.pick;
    if (setup.sel.includes(p)) { setup.sel = setup.sel.filter(x => x !== p); setup.order = setup.order.filter(x => x !== p); }
    else { setup.sel.push(p); setup.order.push(p); }
    setup.how = 'custom'; return render();
  }
  if (b.dataset.up) { const i = +b.dataset.up; [setup.order[i - 1], setup.order[i]] = [setup.order[i], setup.order[i - 1]]; setup.how = 'custom'; return render(); }
  if (b.dataset.down) { const i = +b.dataset.down; [setup.order[i + 1], setup.order[i]] = [setup.order[i], setup.order[i + 1]]; setup.how = 'custom'; return render(); }
  if (b.id === 'shuffleBtn') { setup.order = shuffle(setup.order); setup.how = 'random'; return render(); }
  if (b.id === 'lowestBtn') { const d = defaultOrder(md, setup.sel); setup.order = d.order; setup.how = d.how; return render(); }
  if (b.id === 'startBtn') return start();
});
document.addEventListener('change', e => {
  if (e.target.id === 'lgSel') { leagueId = e.target.value; mdId = null; setupKey = ''; lastSaved = null; setUrl(); render(); }
  if (e.target.id === 'mdSel') {
    if (e.target.value === '__new') return newMatchday();
    mdId = e.target.value; setupKey = ''; lastSaved = null; setUrl(); render();
  }
});

/* ---------- Start ---------- */
async function signIn() {
  const provider = new GoogleAuthProvider(); provider.setCustomParameters({ prompt: 'select_account' });
  try { await signInWithPopup(auth, provider); }
  catch (e) { if (e.code === 'auth/popup-blocked') await signInWithRedirect(auth, provider); else if (e.code !== 'auth/popup-closed-by-user') toast('Sign-in failed: ' + e.message); }
}
const configured = firebaseConfig && firebaseConfig.apiKey && !/^YOUR/i.test(firebaseConfig.apiKey);
if (!configured) $('#view').innerHTML = '<p class="center">Add your Firebase settings to firebase-config.js first.</p>';
else {
  const fb = initializeApp(firebaseConfig); auth = getAuth(fb); db = getFirestore(fb);
  setUrl();
  let unsub = null;
  onAuthStateChanged(auth, u => {
    user = u; if (unsub) { unsub(); unsub = null; }
    if (!u) {
      $('#who').textContent = '';
      $('#view').innerHTML = `<p class="center">Sign in to keep score.<br><button type="button" class="gbtn" id="signIn">Sign in with Google</button></p>`; return;
    }
    $('#who').textContent = u.displayName || u.email || '';
    unsub = onSnapshot(collection(db, 'leagues'), snap => {
      leagues.clear(); snap.forEach(d => leagues.set(d.id, d.data()));
      if (sigOf() !== lastSig) render();
    }, err => { $('#view').innerHTML = `<p class="center">Couldn’t load leagues: ${esc(err.message)}</p>`; });
  });
}
window.addEventListener('keydown', e => {
  if (e.target.closest && e.target.closest('select')) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); const md = L() && mdId && curMd(); if (md && md.live) undo(); }
});
