import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seriesOverModel, drawSeriesOver } from './series-over.js';

const live = {
  seats: [{ display_name: 'Playz' }, { display_name: 'Adam' }],
  games: [
    { game_seq: 1, sides: [{ seat: 1 }, { seat: 0 }], score: [8, 36], decided: { winner_side: 1, official: false } },
    { game_seq: 2, sides: [{ seat: 1 }, { seat: 0 }], score: [6, 36], decided: { winner_side: 1, official: false } },
    { game_seq: 3, sides: [{ seat: 1 }, { seat: 0 }], score: [6, 6], decided: null },
  ],
};
const match = (outcome, seat = 1, extra = {}) => ({ id: '644488b4-16f1-4b76-b207-20403fbaea90', mode: 'casual', seat, opponent: 'Playz',
  relay_state: 'complete', series_live: [2, 0], series: [0, 0], outcome, ...extra });

test('a win: who won, the series, each decided game from my side, Unofficial, the full-game link', () => {
  const m = seriesOverModel(match({ kind: 'win', winner_seat: 0, official: false, left_seat: null }), live);
  assert.equal(m.title, 'Series over');
  assert.equal(m.headline, 'Playz won 2-0');
  assert.deepEqual(m.games, [{ n: 1, mine: 8, theirs: 36 }, { n: 2, mine: 6, theirs: 36 }]);
  assert.equal(m.unofficial, true);
  assert.equal(m.fullUrl, 'https://online.nflstreetreborn.com/live/644488b4-16f1-4b76-b207-20403fbaea90');
  assert.equal(seriesOverModel(match({ kind: 'win', winner_seat: 0, official: true }, 0), live).headline, 'You won 2-0');
});

test('a split and a forfeit', () => {
  const s = seriesOverModel(match({ kind: 'split', winner_seat: null, official: true }, 1, { series_live: [1, 1] }), live);
  assert.equal(s.headline, 'Split 1-1');
  assert.equal(s.unofficial, false);
  const f = seriesOverModel(match({ kind: 'forfeit', winner_seat: 1, official: false, left_seat: 0 }, 1, { series_live: [1, 0] }), live);
  assert.equal(f.headline, 'You won by forfeit', 'a forfeit says so, with no game score in the headline');
  assert.equal(f.note, 'Playz left the series');
  assert.deepEqual(f.games, [{ n: 1, mine: 8, theirs: 36 }, { n: 2, mine: 6, theirs: 36 }], 'the per-game lines stay');
  const g = seriesOverModel(match({ kind: 'forfeit', winner_seat: 0, official: false, left_seat: 1 }, 1, { series_live: [0, 1] }), live);
  assert.equal(g.headline, 'Playz won by forfeit');
  assert.equal(g.note, 'You left the series');
});

test('no screen while the series is open, held or abandoned', () => {
  for (const kind of ['open', 'held', 'abandoned']) assert.equal(seriesOverModel(match({ kind }), live), null);
  assert.equal(seriesOverModel({ relay_state: 'running' }, null), null);
});

test('the screen: the VS card (faces, the series, a W/L row per game, the loser dimmed) and three actions', () => {
  const made = [];
  const el = (tag, attrs = {}, ...kids) => { const n = { tag, attrs, kids: kids.filter(Boolean), classList: { add: (c) => { n.attrs.class = `${n.attrs.class ?? ''} ${c}`.trim(); } } }; made.push(n); return n; };
  const faces = [];
  const face = (f) => { faces.push(f); return el('div', { class: 'on-p' }); };
  const calls = [];
  const model = seriesOverModel(match({ kind: 'win', winner_seat: 0, official: false }), live);
  const nodes = drawSeriesOver(model, { el, face, avatars: ['me.png', 'them.png'],
    onFind: () => calls.push('find'), onRematch: () => calls.push('rematch'), onFull: () => calls.push('full') });
  assert.equal(nodes.length, 2, 'the card, then the actions');
  assert.match(nodes[0].attrs.class, /on-vs on-over/);
  assert.deepEqual(faces.map((f) => [f.name, f.url]), [['Adam', 'me.png'], ['Playz', 'them.png']]);
  const dims = made.filter((n) => /on-dim/.test(n.attrs.class ?? ''));
  assert.equal(dims.length, 1, 'only the side that lost is dimmed');
  const score = made.find((n) => /on-over-score/.test(n.attrs.class ?? ''));
  assert.equal(score.attrs.text, '0-2');
  assert.match(score.attrs.class, /lost/);
  assert.equal(made.find((n) => n.attrs.class === 'on-over-verdict').attrs.text, 'Playz won the series');
  const rows = made.filter((n) => n.tag === 'li');
  assert.deepEqual(rows.map((r) => r.kids.map((k) => k.attrs.text)), [['G1', '8 - 36', 'L'], ['G2', '6 - 36', 'L']]);
  assert.ok(made.some((n) => /Unofficial/.test(n.attrs.text ?? '')));
  const buttons = made.filter((n) => n.tag === 'button');
  assert.deepEqual(buttons.map((b) => b.attrs.text), ['Find another game', 'Rematch', 'Full game ↗']);
  assert.match(buttons[0].attrs.class, /btn primary/);
  buttons.forEach((b) => b.attrs.onclick());
  assert.deepEqual(calls, ['find', 'rematch', 'full']);
});

test('the verdict: you won, a split, and a forfeit keeps its own headline', () => {
  assert.equal(seriesOverModel(match({ kind: 'win', winner_seat: 1, official: true }), live).verdict, 'You won the series');
  assert.equal(seriesOverModel(match({ kind: 'split', winner_seat: null, official: true }, 1, { series_live: [1, 1] }), live).result, 'split');
  assert.equal(seriesOverModel(match({ kind: 'win', winner_seat: 1 }, 1, { mode: 'ranked', best_of: 3 }), live).modeLine, 'Ranked · Best of 3');
});
