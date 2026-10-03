// The series-over screen (series spec 2026-10-02 §3.3): both players, the series score, each game's score, an
// "Unofficial" tag until the server says the result is official, and Full game / Find another game / Rematch.
// PURE: no imports, so node --test can load it; the page hands in its own `el` and `face`. Drawn as the matchup
// card's VS layout (pages/online.css .on-vs) so the end of a series looks like the rest of the Online page (10-03,
// Adam: the plain list "needs UI polish").

const PAGE = 'https://online.nflstreetreborn.com';
const OVER = new Set(['win', 'forfeit', 'split']);

/** Everything the screen says, or null when there is no finished series to show. */
export function seriesOverModel(match, live) {
  const o = match?.outcome;
  if (!o || !OVER.has(o.kind)) return null;
  const me = match.seat === 1 ? 1 : 0;
  const wins = Array.isArray(match.series_live) && match.series_live.length === 2 ? match.series_live
    : Array.isArray(match.series) ? match.series : [0, 0];
  const names = [live?.seats?.[0]?.display_name, live?.seats?.[1]?.display_name];
  const you = names[me] || 'You';
  const them = names[1 - me] || match.opponent || 'Your opponent';
  const mine = wins[me] ?? 0, theirs = wins[1 - me] ?? 0;
  const winner = o.winner_seat === 0 || o.winner_seat === 1 ? o.winner_seat : null;
  const headline = o.kind === 'split' ? `Split ${mine}-${theirs}`
    : o.kind === 'forfeit' ? (winner === me ? 'You won by forfeit' : `${them} won by forfeit`)
    : winner === me ? `You won ${mine}-${theirs}` : `${them} won ${theirs}-${mine}`;
  const note = o.kind === 'forfeit' ? (o.left_seat === me ? 'You left the series' : `${them} left the series`) : null;
  const games = (live?.games ?? []).filter((g) => g.decided).map((g) => {
    const side = Array.isArray(g.sides) ? g.sides.findIndex((s) => s?.seat === me) : -1;
    const sc = Array.isArray(g.score) ? g.score : [0, 0];
    return side === -1 ? { n: g.game_seq, mine: sc[0], theirs: sc[1] } : { n: g.game_seq, mine: sc[side], theirs: sc[1 - side] };
  });
  const result = o.kind === 'split' ? 'split' : winner === null ? 'split' : winner === me ? 'won' : 'lost';
  const mode = match.mode === 'ranked' ? 'Ranked' : 'Casual';
  const bo = Number(match.best_of) > 1 ? ` · Best of ${Number(match.best_of)}` : '';
  return { kind: o.kind, title: 'Series over', headline, note, you, them, games, unofficial: o.official !== true,
    fullUrl: `${PAGE}/live/${match.id}`, score: [mine, theirs], result, modeLine: `${mode}${bo}`,
    verdict: result === 'won' ? 'You won the series' : result === 'lost' ? `${them} won the series` : 'Series split' };
}

/** One game's line: G1, the score from my side, and W / L (a tie decides nothing and shows no letter). */
function gameRow(el, g) {
  const r = g.mine > g.theirs ? 'W' : g.mine < g.theirs ? 'L' : '';
  return el('li', { class: `on-game${r ? ` ${r === 'W' ? 'win' : 'loss'}` : ''}` },
    el('span', { class: 'on-game-n', text: `G${g.n}` }),
    el('span', { class: 'on-game-sc num', text: `${g.mine} - ${g.theirs}` }),
    el('span', { class: 'on-game-r', text: r }));
}

/**
 * The screen's nodes: the VS card (my face, the series in the middle, theirs; the side that lost dimmed) and the
 * three actions under it. `face({ url, name, sub })` is the matchup card's own; `avatars` = [mine, theirs] urls.
 */
export function drawSeriesOver(m, { el, face, avatars = [null, null], onFind, onRematch, onFull }) {
  const side = (who, url, dim) => {
    const f = face({ url, name: who, sub: null });
    if (dim) f.classList?.add('on-dim');
    return f;
  };
  const mid = el('div', { class: 'on-mid on-over-mid' },
    el('span', { class: 'k-label on-found', text: m.unofficial ? `${m.title} · Unofficial` : m.title }),
    el('span', { class: `on-over-score num ${m.result}`, 'aria-label': `Series ${m.score[0]} to ${m.score[1]}`, text: `${m.score[0]}-${m.score[1]}` }),
    el('span', { class: 'on-over-verdict', text: m.kind === 'forfeit' ? m.headline : m.verdict }),
    m.note ? el('span', { class: 'on-mode-line', text: m.note }) : null,
    m.games.length ? el('ol', { class: 'on-games', 'aria-label': 'Games' }, ...m.games.map((g) => gameRow(el, g))) : null,
    el('span', { class: 'on-mode-line', text: m.modeLine }));
  const card = el('section', { class: 'on-vs on-over', 'aria-label': `${m.title}: ${m.headline}` },
    el('span', { class: 'on-art', 'aria-hidden': 'true' }),
    el('div', { class: 'on-vs-in' },
      side(m.you, avatars[0], m.result === 'lost'),
      mid,
      side(m.them, avatars[1], m.result === 'won')));
  const acts = el('div', { class: 'on-over-acts' },
    el('button', { type: 'button', class: 'btn primary', 'data-key': 'over-find', 'data-primary': 'true', text: 'Find another game', onclick: onFind }),
    el('button', { type: 'button', class: 'btn quiet', 'data-key': 'over-rematch', text: 'Rematch', onclick: onRematch }),
    el('button', { type: 'button', class: 'btn quiet', 'data-key': 'over-full', text: 'Full game ↗', onclick: onFull }));
  return [card, acts];
}
