// Which `teams[]` entry a captured player belongs to.
//
// `player.side` is the ENGINE side, NOT a teams[] index: it runs opposite to the rendered order
// (side 0 belongs to teams[1], measured on every capture). Filtering players by `side === index`
// is what showed every game's box score under the wrong team.
//
// Order of trust: the tracker's explicit `team_index`, then the team NAME the tracker resolved
// (it is checked against the totals/score), then the measured side map. Null when none apply.
export function playerTeamIndex(game, player) {
  if (player?.team_index === 0 || player?.team_index === 1) return player.team_index;
  const teams = Array.isArray(game?.teams) ? game.teams : [];
  if (typeof player?.team === "string" && player.team) {
    const hits = [0, 1].filter((i) => teams[i]?.name === player.team);
    if (hits.length === 1) return hits[0];
  }
  if (player?.side === 0 || player?.side === 1) return 1 - player.side;
  return null;
}
