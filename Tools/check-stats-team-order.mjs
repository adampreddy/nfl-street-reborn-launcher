// Check that the Stats page lists each team's OWN players.
//
// A capture's `players[].side` is the ENGINE side, which runs opposite to the `teams[]` order
// (side 0 belongs to teams[1]). The player view used to filter `player.side === <teams index>`,
// so every game showed each team's players under the other team. The fixtures are real captures;
// their `players[].team` names are the ground truth the tracker already settled.
//
//     node Tools/check-stats-team-order.mjs

import { readFileSync, readdirSync } from "fs";
import { playerTeamIndex } from "../crates/reborn-ui/ui/stats-teams.js";

const dir = new URL("../crates/reborn-core/tests/fixtures/captures/", import.meta.url);
let failures = 0, checked = 0;
const fail = (msg) => { failures++; console.error("FAIL", msg); };

for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const game = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
  for (const player of game.players || []) {
    const want = game.teams.findIndex((t) => t.name === player.team);
    if (want < 0) continue;
    checked++;
    const got = playerTeamIndex(game, player);
    if (got !== want) fail(`${file}: ${player.name} (${player.team}) listed under teams[${got}], belongs to teams[${want}]`);
  }
}

const base = { teams: [{ name: "Outlaws" }, { name: "Street Crusade" }] };
// An explicit team_index (tracker 1.3+) wins over everything else.
if (playerTeamIndex(base, { team_index: 0, team: "Street Crusade", side: 0 }) !== 0) fail("team_index is not authoritative");
// Old capture, team name not one of teams[] (renamed club): fall back to the measured side map.
if (playerTeamIndex(base, { team: "Somebody", side: 0 }) !== 1) fail("side 0 must fall back to teams[1]");
if (playerTeamIndex(base, { side: 1 }) !== 0) fail("side 1 must fall back to teams[0]");
// Nothing to go on: never guess.
if (playerTeamIndex(base, {}) !== null) fail("a player with no team, index or side must not be placed");

if (!checked) fail("no fixture players were checked");
console.log(failures ? `${failures} failure(s)` : `ok: ${checked} fixture players placed on their own team`);
process.exit(failures ? 1 : 0);
