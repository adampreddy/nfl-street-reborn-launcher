# Play-by-play views — backend (plan 4a of 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The backend can say, for any running online match, who is playing each side, the score, each play and its situation, the live box score and the drives. It also serves the web game page at `/live/<match>`, which is live during the match and the permanent game page afterwards. Plans 4b (the Discord bot) and 4c (the launcher) read everything from here.

**Architecture:**
- Dolphin adds, to every play line, the controller port holding each side and the roster (DIGP → name, side). Both are read from emulated RAM, so both netplay peers write them identically.
- Two pure backend modules derive everything from stored plays:
  - `src/pbp/drives.js`: possessions.
  - `src/pbp/livegame.js`: side → seat, running score, and live box score through the existing `playerLines`.
- The live snapshot and stream routes gain those fields.
- A new public `GET /v1/live` lists running matches.
- A small static page, same-origin with the API, renders it all with `textContent` only.

**Tech Stack:**
- Dolphin: C++20, gtest.
- Backend: Node ESM, Express 5, pg, node:test (real Postgres on 54329).
- Page: vanilla ES module JS and CSS, no framework, no build step.

**Spec:** `docs/superpowers/specs/2026-09-22-play-by-play-and-live-feed-design.md`, §6c and §6d (revised views, 2026-09-23).

**Repos:**

| Repo | Worktree | Branch |
|---|---|---|
| Dolphin | `C:\Users\Adam\nflstreet2_clean\DOLPHIN ONLINE TEST\dolphin-runtime-next` if the runtime merge has landed, else `dolphin-playtracker` | `runtime/next-pbp` (else `feat/play-tracker`, merged later) |
| Backend | `C:\Users\Adam\Desktop\Reborn Installer\reborn-backend-pbp` | `feat/play-by-play` (local only; no remote exists) |

## Global Constraints

- Broadcast scope: every running online matchmaking match, ranked and casual (spec §6c).
- `host_code` never appears in any public response. Nothing public exposes tokens, `first_by`/`second_by`, IPs or `hold_reason` text beyond the fixed words already public.
- Avatar URLs are built server-side as `https://cdn.discordapp.com/avatars/<discord_user_id>/<avatar_hash>.png?size=64`, and `null` when there is no hash. A deleted player is `"Deleted player"` with a `null` avatar.
- Final box scores and drives come only from `plays_status = 'verified'` games. Live values are marked `provisional: true`.
- The page renders client-supplied text (`summary.text`, names) with `textContent` only, never `innerHTML`. The CSP forbids inline script.
- Page CSP is exactly `default-src 'self'; img-src 'self' https://cdn.discordapp.com; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.
- CORS: the page is same-origin, the bot reads server-side, and the launcher reads through Rust. So the `access-control-allow-origin: *` headers in `src/live.js` are REMOVED (spec §6c; the overlay that needed them was dropped).
- Dolphin stays read-only: it never writes emulated memory.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Nothing in this plan pushes, merges to main, deploys or builds a runtime package.

## Review Focus

1. **A play line from an older tracker** (no `ports`/`roster`) or a capture from before this plan must not crash anything. Sides show as unknown seats, the live box score falls back to DIGP labels, and drives still work (Task 3 test `older_lines_without_ports_or_roster`).
2. **A match whose players swapped sides between games**, i.e. the ports differ per game: the mapping is per game, never per match (Task 3 test `sides_are_mapped_per_game`).
3. **`GET /v1/live` with 200 running matches** stays one query plus one small read per match, cached 2 s, and never includes `host_code` (Task 4 test `live_list_never_contains_host_code`).
4. **A name containing `<script>` or HTML** shows as literal text on the page (Task 5 test `render_uses_text_only`).
5. **The web page for an unknown or void match** gets a clean 404 page, not a stack trace or a blank page (Task 5 test `unknown_match_page_is_404`).

---

### Task 1: Dolphin — each play line names the port holding each side, and the roster

**Files:**
- Modify: `Source/Core/Core/NflsPlayModel.h`:
  - `Situation` gains `std::array<int, 2> ports{-1, -1};`
  - `Play` gains `std::vector<Person> roster;`
  - (`#include <array>`)
- Modify: `Source/Core/Core/NflsPlayTracker.cpp`:
  - Add `ReadSidePorts()` next to `ReadHumanSides()` (about line 250).
  - Fill `s.ports` in `ReadSituation`.
  - Copy the current roster into the play before it is serialized.
- Modify: `Source/Core/Core/NflsPlayJson.cpp`: write both fields after `human_sides` (about line 80).
- Test: `Source/UnitTests/Core/NflsPlayJsonTest.cpp`

**Interfaces:**
- Produces, on every play line: `"ports":[<p0>,<p1>],"roster":[{"digp":<int>,"name":"<escaped>","side":<int>},...]`, right after `"human_sides":<n>`.
  - `ports[s]` is the controller port (0-based, as stored at `pctl+6+s`) holding side `s`, or `-1` for CPU or unreadable.
  - `roster` is sorted by `digp`.
- Backend Task 3 maps port 0 → seat 0 and port 1 → seat 1. The matchmaking relay always assigns seat 0 to pad 1 and seat 1 to pad 2 (`relay_driver.rs:15`), and pad N is port N-1.

- [ ] **Step 1: Write the failing test** (append to `NflsPlayJsonTest.cpp`):

```cpp
TEST(NflsPlayJson, LineCarriesPortsAndRosterAfterHumanSides)
{
  Play p;
  p.seq = 1;
  p.sit.human_sides = 3;
  p.sit.ports = {1, 0};
  p.roster = {{13, "Joe \"Cool\" Burrow", 0}, {48, "Kyler Murray", 1}};
  const std::string line = ToJsonLine(p, "s1", 1, 1);
  EXPECT_NE(line.find("\"human_sides\":3,\"ports\":[1,0],\"roster\":[{\"digp\":13,\"name\":\"Joe \\\"Cool\\\" Burrow\",\"side\":0},{\"digp\":48,\"name\":\"Kyler Murray\",\"side\":1}]"), std::string::npos) << line;
}

TEST(NflsPlayJson, UnknownPortsAndEmptyRoster)
{
  Play p;
  p.seq = 1;
  const std::string line = ToJsonLine(p, "s1", 1, 1);
  EXPECT_NE(line.find("\"ports\":[-1,-1],\"roster\":[]"), std::string::npos) << line;
}
```

- [ ] **Step 2: Build the unit tests and run them.** Expected: they FAIL to compile (`ports` and `roster` don't exist yet). Get msbuild with `$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"; $msbuild = & $vswhere -latest -requires Microsoft.Component.MSBuild -find 'MSBuild\**\Bin\MSBuild.exe'`, then run `& $msbuild Source\dolphin-emu.sln /t:UnitTests /p:Configuration=Release /p:Platform=x64 /p:RunUnitTests=true /m /v:minimal` (you can narrow it with `GTEST_FILTER=NflsPlay*:NflsGameCounter*`).

- [ ] **Step 3: Implement.**

`NflsPlayTracker.cpp`, next to `ReadHumanSides()`:

```cpp
// The controller port holding each side (the same pctl+6+side byte ReadHumanSides tests), -1 for a CPU
// side or an unreadable header. The backend maps port 0/1 to matchmaking seat 0/1 (the relay puts seat 0
// on pad 1 and seat 1 on pad 2), which is how a live viewer learns which Discord player has which side.
std::array<int, 2> ReadSidePorts()
{
  std::array<int, 2> ports{-1, -1};
  const u32 pctl = Memory::Read_U32(PAD_CTRL);
  if (!InMem1(pctl) || !InMem1(pctl + 8))
    return ports;
  for (int side = 0; side < 2; ++side)
  {
    const u8 port = Memory::Read_U8(pctl + 6 + side);
    if (port != PAD_CTRL_NO_PORT)
      ports[side] = port;
  }
  return ports;
}
```

Make these changes:
- In `ReadSituation`, after `s.human_sides = ReadHumanSides();`, add `s.ports = ReadSidePorts();`.
- Where `Update()` gets a finished play (`if (auto play = s_asm.OnFrame(...))`), before `ToJsonLine`, copy `s_roster`, the tracker's current `NflsPlay::Roster`, a `std::map<int, Person>` already refreshed per play at about :387, into `play->roster`. Iterate the map, which is already ordered by digp.
- In `NflsPlayJson.cpp`, right after the `human_sides` insertion, add:

```cpp
    << ",\"ports\":[" << p.sit.ports[0] << "," << p.sit.ports[1] << "],\"roster\":[";
  for (size_t i = 0; i < p.roster.size(); ++i)
    j << (i ? "," : "") << "{\"digp\":" << p.roster[i].digp << ",\"name\":\"" << JsonEscape(p.roster[i].name)
      << "\",\"side\":" << p.roster[i].side << "}";
  j << "]"
```

Splice it so the statement chain after it keeps its current order and output. The two tests pin the exact bytes.

- [ ] **Step 4: Build and run the full unit suite** (the baseline is whatever the branch has now: 714 on `feat/play-tracker`, or the merge report's count). Expected: all PASS. Also build the full exe (`/t:Dolphin`). Expected: it builds with no new warnings in the touched files.
- [ ] **Step 5: Commit.** Message: "Play tracker: each play names the port holding each side, and the roster". Include the trailer. Do not push.

---

### Task 2: Backend — `drives.js`, possessions from plays

**Files:**
- Create: `src/pbp/drives.js`
- Test: `test/pbp_drives.test.js`

**Interfaces:**
- Produces: `drives(plays) → Array<{ side: 0|1, first_seq: number, last_seq: number, plays: number, yards: number, result: 'touchdown'|'turnover'|'downs'|'end', conversion_seqs: number[] }>`.
- Input: play bodies (any order), with `seq`, `offense_side`, `conversion`, `summary`.
- Rules:
  - Sort by `seq`.
  - A conversion play (`summary.kind === 'conversion'` or `conversion === true`) belongs to the drive before it.
  - Otherwise, a play starts a new drive when there is no current drive or its `offense_side` differs from the current drive's side.
  - `yards` sums `summary.yards` where `summary.yards_known`.
  - Result: `touchdown` if a play in the drive has `summary.touchdown`, else `turnover` if one has `summary.turnover`, else `downs` when another drive follows, else `end`.

- [ ] **Step 1: Write the failing test.** `test/pbp_drives.test.js`:

```js
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { drives } from "../src/pbp/drives.js";

const g4 = JSON.parse(readFileSync(new URL("./fixtures/pbp/g4-vikings-bengals.json", import.meta.url), "utf8"));

test("G4: eleven drives, matching the game as played", () => {
  const d = drives(g4.plays);
  assert.deepEqual(d.map((x) => [x.side, x.first_seq, x.last_seq, x.plays, x.yards, x.result, x.conversion_seqs]), [
    [1, 1, 2, 2, 61, "touchdown", [3]],
    [0, 4, 4, 1, 62, "touchdown", [5]],
    [1, 6, 12, 7, 66, "touchdown", [13]],
    [0, 14, 15, 2, 62, "touchdown", [16]],
    [1, 17, 19, 3, 33, "turnover", []],
    [0, 20, 22, 3, 28, "touchdown", [23]],
    [1, 24, 28, 5, 66, "touchdown", [29]],
    [0, 30, 30, 1, 62, "touchdown", [31]],
    [1, 32, 34, 3, 64, "touchdown", [35]],
    [0, 36, 41, 6, 14, "downs", []],
    [1, 42, 44, 3, 21, "touchdown", []],
  ]);
});

test("order of input does not matter", () => {
  assert.deepEqual(drives([...g4.plays].reverse()), drives(g4.plays));
});

test("empty and garbage input", () => {
  assert.deepEqual(drives([]), []);
  assert.deepEqual(drives(null), []);
  assert.deepEqual(drives([{ seq: 1 }]), [{ side: null, first_seq: 1, last_seq: 1, plays: 1, yards: 0, result: "end", conversion_seqs: [] }]);
});

test("a leading conversion with no drive before it starts nothing", () => {
  assert.deepEqual(drives([{ seq: 1, offense_side: 0, summary: { kind: "conversion" } }]), []);
});
```

These expected values were computed independently from the fixture by the plan author, using the rules above.

- [ ] **Step 2: Run** `node --env-file-if-exists=.env --test test/pbp_drives.test.js`. Expected: FAIL (the module is missing).
- [ ] **Step 3: Implement.** `src/pbp/drives.js`:

```js
// Possessions ("drives") from a game's plays. NFL Street has no kickoffs or punts: a drive simply ends when
// the other side has the ball on the next real play, and a conversion try belongs to the drive that scored.
// Pure. Callers decide provisional (live plays) vs final (a verified game's plays).

function isConversion(p) {
  return p?.summary?.kind === "conversion" || p?.conversion === true;
}

export function drives(plays) {
  if (!Array.isArray(plays)) return [];
  const sorted = plays.filter((p) => p && Number.isInteger(p.seq)).sort((a, b) => a.seq - b.seq);
  const out = [];
  let cur = null;
  for (const p of sorted) {
    if (isConversion(p)) {
      if (cur) cur.conversion_seqs.push(p.seq);
      continue;
    }
    const side = p.offense_side === 0 || p.offense_side === 1 ? p.offense_side : null;
    if (!cur || side !== cur.side) {
      cur = { side, first_seq: p.seq, last_seq: p.seq, plays: 0, yards: 0, result: null, conversion_seqs: [] };
      out.push(cur);
    }
    cur.last_seq = p.seq;
    cur.plays += 1;
    const s = p.summary ?? {};
    if (s.yards_known && Number.isFinite(s.yards)) cur.yards += s.yards;
    if (s.touchdown) cur.result = "touchdown";
    else if (s.turnover && cur.result !== "touchdown") cur.result = "turnover";
  }
  out.forEach((d, i) => { if (!d.result) d.result = i + 1 < out.length ? "downs" : "end"; });
  return out;
}
```

- [ ] **Step 4: Run the test file and then `npm test`.** Expected: all pass (baseline 439 + 4).
- [ ] **Step 5: Commit.** Message: "Play-by-play: drives from plays". Include the trailer.

---

### Task 3: Backend — `livegame.js`: sides → seats, running score, live box score

**Files:**
- Create: `src/pbp/livegame.js`
- Test: `test/pbp_livegame.test.js`

**Interfaces:**
- Consumes: `playerLines(capture)` from `src/pbp/boxscore.js`. It takes `{ players: [{digp, name, side, team_index?}], plays: [...] }` and returns lines with stats; conversions are already excluded. Read its signature before use.
- Produces:
  - `sidePorts(plays) → [p0|null, p1|null]`: the ports from the newest play (highest seq) that carries a `ports` array, with `-1` → `null`.
  - `seatOfPort(port) → 0|1|null`: port 0 → 0, 1 → 1, anything else → null.
  - `scoreAfter(plays) → Map<seq, [s0, s1]>`: running points per side after each play (sorted by seq). A play's `summary.points` go to side `summary.turnover ? 1 - offense_side : offense_side` (the same rule as `checks.js` R2). Points on a play with an unknown side are ignored.
  - `rosterOf(plays) → Array<{digp, name, side}>`: the union of `roster` across plays, keyed by digp, with the newest play winning.
  - `liveBox(plays) → { provisional: true, lines }`: `lines = playerLines({ players: rosterOf(plays).map(p => ({ ...p, team_index: p.side })), plays })`. For a play line without a roster, the name falls back to `"#<digp>"`.

- [ ] **Step 1: Write the failing test.** `test/pbp_livegame.test.js`:

```js
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sidePorts, seatOfPort, scoreAfter, rosterOf, liveBox } from "../src/pbp/livegame.js";

const g4 = JSON.parse(readFileSync(new URL("./fixtures/pbp/g4-vikings-bengals.json", import.meta.url), "utf8"));
// G4 predates Task 1's fields: give it ports and a roster from its own players list.
const roster = g4.players.map((p) => ({ digp: p.digp, name: p.name, side: p.side }));
const withSides = g4.plays.map((p) => ({ ...p, ports: [1, 0], roster }));

test("the running score ends at the game's final score, conversions included", () => {
  const s = scoreAfter(withSides);
  const last = s.get(Math.max(...withSides.map((p) => p.seq)));
  // Final: side 1 (Vikings) 36, side 0 (Bengals) 26.
  assert.deepEqual(last, [26, 36]);
});

test("sides map to seats through their ports", () => {
  assert.deepEqual(sidePorts(withSides), [1, 0]);
  assert.deepEqual(sidePorts(withSides).map(seatOfPort), [1, 0]);
  assert.equal(seatOfPort(2), null);
  assert.equal(seatOfPort(null), null);
});

test("sides are mapped per game: a later play's ports win", () => {
  const plays = [{ seq: 1, ports: [0, 1] }, { seq: 2, ports: [1, 0] }];
  assert.deepEqual(sidePorts(plays), [1, 0]);
  assert.deepEqual(sidePorts([{ seq: 1, ports: [-1, 0] }]), [null, 0]);
});

test("older lines without ports or roster: unknown seats, DIGP labels, no crash", () => {
  assert.deepEqual(sidePorts(g4.plays), [null, null]);
  assert.deepEqual(rosterOf(g4.plays), []);
  const box = liveBox(g4.plays);
  assert.equal(box.provisional, true);
  assert.ok(box.lines.length > 0);
  assert.ok(box.lines.every((l) => /^#\d+$/.test(l.name)));
});

test("live box score from the roster matches the verified box score's numbers", () => {
  const box = liveBox(withSides);
  const murray = box.lines.find((l) => l.name === "Kyler Murray");
  assert.equal(murray.stats.pass_yds, 257);
});
```

Before relying on `[26, 36]`, check it with a one-off script from the fixture's `team_totals` or `teams` score, oriented by side. It is Vikings 36, Bengals 26, and Murray/Vikings are side 1 in this fixture. If the fixture's score orientation disagrees, stop and report NEEDS_CONTEXT with the numbers instead of changing the expectation.

- [ ] **Step 2: Run** `node --env-file-if-exists=.env --test test/pbp_livegame.test.js`. Expected: FAIL (the module is missing).
- [ ] **Step 3: Implement.** `src/pbp/livegame.js`:

```js
// What a live viewer needs that the game itself does not say in one place: which matchmaking seat has each
// side (from the controller port each side is on), the running score, and a provisional box score. Pure.
import { playerLines } from "./boxscore.js";

const bySeq = (plays) => (Array.isArray(plays) ? plays : []).filter((p) => p && Number.isInteger(p.seq)).sort((a, b) => a.seq - b.seq);

export function sidePorts(plays) {
  const withPorts = bySeq(plays).filter((p) => Array.isArray(p.ports) && p.ports.length === 2);
  const last = withPorts[withPorts.length - 1];
  if (!last) return [null, null];
  return last.ports.map((x) => (Number.isInteger(x) && x >= 0 ? x : null));
}

/** The relay seats seat 0 on pad 1 (port 0) and seat 1 on pad 2 (port 1). */
export function seatOfPort(port) {
  return port === 0 || port === 1 ? port : null;
}

export function scoreAfter(plays) {
  const out = new Map();
  const score = [0, 0];
  for (const p of bySeq(plays)) {
    const s = p.summary ?? {};
    const side = p.offense_side === 0 || p.offense_side === 1 ? p.offense_side : null;
    if (side !== null && Number.isFinite(s.points) && s.points > 0) score[s.turnover ? 1 - side : side] += s.points;
    out.set(p.seq, [score[0], score[1]]);
  }
  return out;
}

export function rosterOf(plays) {
  const m = new Map();
  for (const p of bySeq(plays)) for (const r of Array.isArray(p.roster) ? p.roster : [])
    if (r && Number.isInteger(r.digp)) m.set(r.digp, { digp: r.digp, name: String(r.name ?? ""), side: r.side });
  return [...m.values()].sort((a, b) => a.digp - b.digp);
}

export function liveBox(plays) {
  const known = rosterOf(plays);
  const players = known.map((p) => ({ ...p, team_index: p.side }));
  const lines = playerLines({ players, plays: bySeq(plays) }).map((l) => (l.name ? l : { ...l, name: `#${l.digp}` }));
  return { provisional: true, lines };
}
```

Check what `playerLines` does for a DIGP that isn't in `players`. If it skips such players, add them: collect every non-team `who` from `stat_changes` that isn't in `known`, and push `{digp: who, name: "#"+who, side: null, team_index: null}` before calling it. The "older lines" test pins this behavior.

- [ ] **Step 4: Run the test file and then `npm test`.** Expected: all pass.
- [ ] **Step 5: Commit.** Message: "Play-by-play: live sides, running score and provisional box score". Include the trailer.

---

### Task 4: Backend — the live snapshot, stream and match list carry who, score, drives and box

**Files:**
- Modify: `src/live.js` (`liveSnapshotRouter` about :279-333; `liveStreamRouter` row → frame; remove `access-control-allow-origin` at the three places it is set, about :324, :409 and :429)
- Create: `src/pbp/avatar.js`, which exports `avatarUrl(discordUserId, avatarHash)`
- Test: `test/live_views.test.js` (new); update `test/live_stream.test.js` only where it asserted the CORS header

**Interfaces:**
- `GET /v1/live/:matchId` now returns:

```js
{
  ok: true,
  match: { id, mode, best_of, status, series: [w0, w1] },
  seats: [ { display_name, avatar_url }, { display_name, avatar_url } ],
  games: [{
    game_seq, game_id,              // game_id: match_game.game_id, or null while live
    sides: [ { seat }, { seat } ],  // seat: 0|1|null, from sidePorts + seatOfPort
    score: [s0, s1],                // by side, after the newest play
    drives,                         // drives(plays), with provisional: true on each while live
    box,                            // liveBox(plays)
    plays: [ { rev, status, body, situation, score_after } ]
  }]
}
```

- Each stream frame's `data` gains `score_after: [s0, s1]`, computed over that game's rows up to and including the play (the stream already reads the game's slim rows for situations; reuse that read).
- NEW `GET /v1/live` (behind the /v1 limiter, cached 2 s) returns `{ ok: true, matches: [ { id, mode, best_of, series, started_at, seats: [...same shape as above], game_seq, score, sides } ] }`, for matches with `status = 'running'` only, newest `started_at` first, at most 50. `game_seq`, `score` and `sides` describe the newest game with live plays, or they are `null` / `[0,0]` when there are none yet.
- The snapshot cache key adds the count of `match_game` rows, so a newly recorded game invalidates it.
- `avatarUrl(id, hash)` returns `https://cdn.discordapp.com/avatars/${id}/${hash}.png?size=64` when both match `/^\d{5,25}$/` and `/^(a_)?[0-9a-f]{32}$/`; otherwise it returns `null`.

- [ ] **Step 1: Write the failing tests.** `test/live_views.test.js`:
  - Copy the match and player setup helpers from `test/live_stream.test.js`.
  - Give the two players `display_name`, `discord_user_id` (e.g. `'123456789012345678'`) and `avatar_hash` (32 hex).
  - Set the match's `host_code` to `'SECRET01'`.
  - POST plays through the Task 6 router, or insert `live_play` rows directly the way the stream tests do. Use bodies with `ports: [1,0]`, a two-person `roster`, `offense_side`, and `summary.points`.
  - Tests:

```js
test("snapshot names each seat, maps sides to seats, and keeps a running score", async () => { /*
  GET /v1/live/:id -> seats[0].display_name/avatar_url match the players (avatar_url ends with '.png?size=64');
  games[0].sides deep-equals [{seat:1},{seat:0}]; games[0].score equals the sum of the posted points by side;
  the last play's score_after equals games[0].score; games[0].drives.length >= 1 and every drive has provisional true;
  games[0].box.provisional === true; games[0].game_id === null */ });

test("a recorded game links its game_id and busts the cache", async () => { /*
  snapshot once; INSERT INTO match_game (match_id, game_number, game_id) for game_seq 1 with a real game row
  (create one the way test/results.test.js does, or insert a minimal game row); snapshot again ->
  games[0].game_id is that id */ });

test("live list shows running matches only, newest first, and never host_code", async () => { /*
  two running matches + one complete; GET /v1/live -> 2 matches, running only, newest started_at first;
  JSON.stringify(body) does not contain 'SECRET01' nor 'host_code' */ });

test("no response carries access-control-allow-origin any more", async () => { /*
  snapshot, list, and the stream's first bytes: header absent */ });

test("avatarUrl refuses anything that is not a Discord id and hash", () => { /*
  avatarUrl('123456789012345678','0123456789abcdef0123456789abcdef') -> the CDN URL;
  avatarUrl('123','x') -> null; avatarUrl(null, null) -> null; avatarUrl('1234567', '../../evil') -> null */ });

test("a stream frame carries score_after", async () => { /*
  open the stream (copy the helper from live_stream.test.js), post a scoring play,
  the frame's data.score_after equals the running score */ });
```

Write each body out in full with the file's real helpers. The comments state exactly what to assert.

- [ ] **Step 2: Run** `node --env-file-if-exists=.env --test test/live_views.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `src/pbp/avatar.js`, as specified.
  - In `liveSnapshotRouter`, extend the head query to fetch:
    - `m.mode`
    - the series: count `match_game` rows by `winner_seat`
    - both seats' `display_name`, `discord_user_id`, `avatar_hash` and `deleted_at`, via `LEFT JOIN player p0 ON p0.id = m.seat0_player` and the same for p1
    - `(SELECT count(*) FROM match_game WHERE match_id = m.id) AS recorded`

    Build `seats` with the deleted-player rule. Add `recorded` to the cache key. In `gamesOf`, look up `match_game` rows `(game_number, game_id)` for the match, then for each game compute `sides`, `score`, `drives` (with `provisional: true` on each), `box`, and a per-play `score_after`, using Tasks 2–3.
  - In `liveStreamRouter`, where a frame's `situation` is computed from the game's slim rows, compute `scoreAfter` over the same rows. Add `summary` to the slim select if it isn't already there: points and turnover live in `summary`, and `offense_side` in the body. Put the play's `score_after` in the frame.
  - Add the `GET /v1/live` route to the snapshot router (behind the limiter):
    - One query for running matches with the seat join above, `ORDER BY started_at DESC NULLS LAST LIMIT 50`.
    - One query for all their `live_play` rows' `(match_id, game_seq, seq, body->'ports', body->'summary', body->'offense_side')` for the newest `game_seq` per match.
    - Compute `score` and `sides`, and cache the whole answer for 2 s.
    - Never select `host_code`.
  - Delete the three `res.set("access-control-allow-origin", "*")` lines and their comments.

- [ ] **Step 4: Run** `npm test`. Expected: all pass, with the only test edits being the removed CORS assertions in `live_stream.test.js`, if any.
- [ ] **Step 5: Commit.** Message: "Live: who has each side, running score, drives, box score, match list; no cross-origin reads". Include the trailer.

---

### Task 5: Backend — the web game page at `/live/<match>`

**Files:**
- Create: `src/web/live.html`, `src/web/live.css`, `src/web/live-render.js` (pure render helpers, imported by the page and by tests), `src/web/live-page.js` (the page's controller)
- Create: `src/webRouter.js`, exporting `webRouter({ pool })`
- Modify: `src/app.js`: mount `webRouter` before the 404 handler and outside the `/v1` limiter. A small in-router limiter of 120/min per IP is fine: copy `rateLimit`'s shape.
- Test: `test/web_page.test.js`

**Interfaces:**
- `GET /live/:matchId` serves `live.html`:
  - Returns 404 with a small static "No such match" page when the id isn't a UUID, or the match doesn't exist or is void.
  - Headers: the exact CSP from Global Constraints, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, `cache-control: no-cache`.
  - The match id reaches the page through `<meta name="nsr-match" content="<uuid>">`. The server writes it only after UUID validation, lowercased.
- `GET /live-assets/:file` serves exactly `live.css`, `live-render.js` and `live-page.js`, with the right content types and `cache-control: public, max-age=300`. Anything else is a 404.
- The page:
  - Header: each seat's avatar and name with its side's score. It shows "Game N of best_of", the series, and the situation of the newest play.
  - Tabs: Plays (newest first; disputed plays get a "disputed" badge; scoring plays and turnovers get a highlight class), Box score (passing / rushing / receiving / defense tables from `box.lines` or, once `game_id` exists, `GET /v1/games/<id>/boxscore`), and Drives.
  - It fetches `/v1/live/<id>`, then opens `EventSource('/v1/live/<id>/stream?since=<max rev>')`. On each `play` event it upserts by `(game_seq, seq)` and re-renders.
  - On a 204 or stream end it stops. It refetches the snapshot every 30 s, and immediately when a new `game_seq` appears.
  - After the match: it shows "Final", and each recorded game uses its verified box score.
- `live-render.js` exports pure functions over plain data that return DOM nodes built only with `document.createElement` / `textContent`:
  - `renderHeader(snapshot, doc)`
  - `renderPlays(game, doc)`
  - `renderBox(lines, doc)`
  - `renderDrives(drives, seats, sides, doc)`

  They take a `doc` parameter, so tests can pass a minimal fake document.

- [ ] **Step 1: Write the failing tests.** `test/web_page.test.js`:
  - `unknown_match_page_is_404`: `/live/not-a-uuid` → 404 with the static page and the CSP header. An unknown valid UUID → 404.
  - `page_has_strict_csp_and_meta_match`: for a running match, 200, CSP exact string, `nosniff`, `no-referrer`, the body contains `<meta name="nsr-match" content="<id>">`, and it contains no inline `<script>` without `src`.
  - `assets_are_a_fixed_list`: the 3 assets are 200 with `text/css` / `text/javascript`, and `/live-assets/../app.js`, `/live-assets/live.html` and `/live-assets/x.js` → 404.
  - `render_uses_text_only`: import `src/web/live-render.js` with a tiny fake document (`createElement` returns objects with `children`, `textContent`, `className`, `appendChild`, `setAttribute`). Render plays whose `summary.text` is `<img src=x onerror=alert(1)>`. Assert the text lands in `textContent` verbatim. Assert no node has an `innerHTML` property set: the fake throws if `innerHTML` is assigned.
  - `render_marks_disputed_and_scoring`: a disputed play gets a node with class `disputed`, and a touchdown play gets class `score`.
  - `renderBox`: G4 lines produce a passing table row with "Kyler Murray" and "257".

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The files as specified.
  - Serve files by reading them once at startup into a `Map`. No `express.static`, so no path can escape.
  - Keep the CSS small and legible: dark background, the Reborn palette if one exists in the launcher's `ui/*.css` (reuse its colour tokens), and a responsive layout at 360 px.
  - `live-page.js` is an ES module (`<script type="module" src="/live-assets/live-page.js">`) that imports `./live-render.js`.
- [ ] **Step 4: Check it in a real browser.** Start the backend locally against the test DB (as plan 3 Task 7 did). Create a running match with a few `live_play` rows (Task 4's helper SQL). Open `http://127.0.0.1:<port>/live/<id>` in Chrome through Playwright if available: `npx playwright` in the backend is fine as a temporary dev tool, but don't add it to `package.json`.
  - Take a screenshot.
  - Post one more play and confirm it appears without a reload.
  - Check the console has no CSP violations.
  - Save the screenshots in the task report folder, and describe what you saw.
- [ ] **Step 5: Run** `npm test`. Expected: all pass. **Commit.** Message: "Web: the live game page". Include the trailer.

---

### Task 6: Backend — README

**Files:**
- Modify: `README.md`, the "Play-by-play and live" section.

- [ ] **Step 1:** Document the following, in the README's voice (why first, then what, about 25–40 lines):
  - `ports` and `roster` on play lines, and the port → seat rule
  - the new snapshot fields
  - `score_after`
  - `GET /v1/live`
  - drives and their rules
  - the web page and its CSP
  - that cross-origin reads were removed (no overlay)
  - what "provisional" means
- [ ] **Step 2:** Run `npm test`. Expected: all pass. **Commit.** Message: "Docs: live views". Include the trailer.

---

## Out of this plan

| Item | Where |
|---|---|
| The Discord bot (one live-updating interactive embed per match) | plan 4b; reads `GET /v1/live`, the snapshot and the stream |
| "Live now" and the native match view in the launcher; `open_website` allowing `/live/` | plan 4c |
| NFL team names during a live game | RE-4 (team names readable at kickoff); until then, live views show players' Discord names, and team names appear once the game is recorded |
| Deploying the backend, shipping the runtime | separate, explicitly approved release steps |
