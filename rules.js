// Game rules shared by the league app and the chalkboard.
export const GAME_TYPES = {
  '19': {
    key: '19', name: '19 game',
    sequence: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 1, 2],
    value: n => (n >= 3 && n <= 6) ? 6 : n >= 7 ? n : n === 1 ? 16 : 17,
    whitePenalty: on => on == null ? 0 : -GAME_TYPES['19'].value(on),
    note: 'Starts on 3. Balls 3 to 6 are 6 points, 7 to 15 score their number, 1 is 16 and 2 is 17. Potting the white loses the points of the ball on.'
  },
  '21': {
    key: '21', name: '21 game',
    sequence: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 1, 2, 3, 4],
    value: n => n === 5 ? 10 : n >= 6 ? n : 15 + n,
    whitePenalty: () => -6,
    note: 'Starts on 5, worth 10. Balls 6 to 15 score their number, 1 is 16, 2 is 17, 3 is 18 and 4 is 19. Potting the white loses 6.'
  }
};

export const ballValue = (type, n) => GAME_TYPES[type] ? GAME_TYPES[type].value(n) : n;

// Rebuild a live game from its shot log.
// Log entries: {kind:'pot'|'wrong'|'white'|'off'|'miss', pid, ball, pts}
export function replay(type, order, log) {
  const T = GAME_TYPES[type];
  const scores = Object.fromEntries(order.map(p => [p, 0]));
  const shots = Object.fromEntries(order.map(p => [p, []]));
  const potted = new Set();
  let turn = 0;
  const next = () => { turn = (turn + 1) % order.length; };
  for (const e of log || []) {
    if (e.kind === 'pot') { scores[e.pid] += e.pts; potted.add(e.ball); shots[e.pid].push(e.pts); }
    else if (e.kind === 'off') { potted.add(e.ball); }
    else if (e.kind === 'wrong' || e.kind === 'white') { scores[e.pid] += e.pts; shots[e.pid].push(e.pts); next(); }
    else if (e.kind === 'miss') { next(); }
  }
  const onTable = T.sequence.filter(b => !potted.has(b));
  const on = onTable.length ? onTable[0] : null;
  const remaining = onTable.reduce((a, b) => a + T.value(b), 0);
  const top = Math.max(...order.map(p => scores[p]));
  const leaders = order.filter(p => scores[p] === top);
  const out = new Set(order.filter(p => top - scores[p] > remaining));
  const over = order.length > 1 && (remaining === 0 || (leaders.length === 1 && out.size === order.length - 1));
  return { scores, shots, potted, onTable, on, remaining, top, leaders, out, over, turn, shooter: order[turn] };
}
