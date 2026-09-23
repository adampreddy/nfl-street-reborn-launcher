# Play-by-Play Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the Reborn backend so that it:
- stores every play of every game,
- checks each game's plays against the game's own totals,
- builds per-player box scores and career stats from the plays, and
- streams online matches live to viewers.

**Architecture:** The backend is the existing Node 22+/Express 5/`pg` service on Railway. The new logic lives in three places:
- Pure, unit-tested modules under `src/pbp/`: box score, checks and down-and-distance.
- One ingest hook in the results flow for final captures.
- A `src/live.js` router for live plays and Server-Sent Events.

Live wake-ups go through the existing hub, with Postgres `LISTEN/NOTIFY` so wake-ups reach across Railway instances. All state lives in Postgres.

**Tech Stack:** Node ≥22.9 (ESM), Express 5, `pg` 8, `node:test` + `node:assert/strict`, a real Postgres for tests (`DATABASE_URL_TEST`, the portable PG16 on port 54329).

**Spec:** `docs/superpowers/specs/2026-09-22-play-by-play-and-live-feed-design.md` (launcher repo). The binding sections are:
- §3 play record
- §5 transport and backend
- §6a conversions never count
- §6b stat catalogue
- §7 correctness

**This is plan 2 of 4.** Plan 1 (Dolphin capture) is done on `reborn-dolphin` branch `feat/play-tracker` (not merged). Plan 3 is the launcher: file watching, live POST, `game_seq`. Plan 4 is the views: live page, overlay, Discord bot, game page.

## Global Constraints

**Repo and conventions**
- Repo: `C:\Users\Adam\Desktop\Reborn Installer\Reborn Backend`, branch `main` at `d26c8d7`, clean tree. Work in a git worktree on a new branch `feat/play-by-play` (`git worktree add ../reborn-backend-pbp -b feat/play-by-play`).
- ESM with named exports. Routers are factories: `xxxRouter({ pool, clock, hub })` returns an `express.Router()`.
- Time comes only from the injected `clock.now()`.
- Errors: `throw Object.assign(new Error(msg), { status })`. Handlers are `try { … } catch (e) { next(e) }`. Responses are `{ ok:false, error }` with player-facing wording. A 500 never leaks a DB message.
- Body parsers are per route, never global. Use `express.json({ limit })` on the new routes.

**Database**
- `db.js` provides `pool.query`, `client.query` and `withTx(pool, fn)`.
- Migrations are additive `migrations/NNN_snake.sql` files that open with a long "why" comment.
- The next migration is **`007_play_by_play.sql`**.
- `test/db.test.js` pins the migration file list (about line 10) and the table list (about line 18). Both must be updated.

**Tests**
- Flat files `test/*.test.js`. A test in a subfolder is silently never run.
- Command: `npm test`, which runs `node --env-file-if-exists=.env --test "test/*.test.js"`.
- Before running tests, start Postgres: `C:\Users\Adam\pgsql16\bin\pg_ctl.exe -D C:\Users\Adam\pgsql16\data -o "-p 54329" -l C:\Users\Adam\pgsql16\log.txt start`. The data dir is per README; check `README.md` §Tests if that path differs.
- **RUN-TESTS** for a single file: `node --env-file-if-exists=.env --test test/<file>.test.js`.

**Capture hash**
- `canonical.js` (`wireHash`) is byte-for-byte parity with the league PHP hash, and it must **not** change.
- The plays are outside it. Play integrity uses a separate `plays_hash` (Task 3).

**Play record (from the Dolphin tracker)**
- One JSON object per play, `schema: "nsr.play.v1"`.
- Fields: `seq`, `t_ms`, `session`, `offense_side`, `end_side`, `down`, `conversion`, `snap{x,z}`, `goal_z`, `line_z`, `line_step`, `human_sides`, `events[]`, `stat_changes[{who, team, field, before, after, before_known}]`, `summary{kind, passer, receiver, rusher, interceptor, fumbler, forcer, recoverer, laterals, pitches[{from,to}], tacklers, yards, yards_known, first_down, touchdown, turnover, conversion_good, points, text, decoder_version}`.
- Final captures (`nsr.game.v1`) carry `plays[]` and `players[].team_index`.
- **Absent from older runtimes:** `plays`, `goal_z`, `line_z`, `line_step`, `human_sides`, `end_side`, `pitches`. Every consumer must accept their absence.

**Semantics**
- `offense_side` is the entity side at the snap.
- The mapping from side to `teams[]` index is per game: take it from `players[].side` and `team_index`; fall back to `1 - side`.
- The first-down line is known only when `line_step > 0`. `line_z` can legitimately be 0, which is midfield.
- `human_sides` is a bitmask: bit s set means side s had a human pad. `0` means no human. `-1` or absent means unknown.

**Stats**
- Conversion plays (`summary.kind === "conversion"`) never count toward any stat (§6a).
- Player stats are the **sum of the game's own per-play stat changes (`after - before`)**, not re-derived from events. Only changes with `before_known === true` count.
- Only `accepted` games with `plays_status = 'verified'` feed career stats.

**Commits**
- Trailer on every commit: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A capture from an older runtime (no `plays`)** must be ingested exactly as today: `plays_status` stays `absent`, and the W/L and holds are unchanged. → Task 5 test `legacy capture without plays is untouched`.
2. **A garbage play in a live POST** (missing seq, seq 0, 50 KB body, wrong schema) → a 400 with player wording, and nothing is stored. A POST for a match the player isn't seated in → 403. → Task 6 tests.
3. **A demo/CPU-only game** (every play has `human_sides === 0`) is never streamed and never counted. → Task 5 (`no-human`) and Task 6 (`ignored`) tests.
4. **Two clients sending different plays for the same game.** R4 marks the game's plays `failed` and no stats are counted. The game's W/L is still decided by the existing results rules (the play checks never change `game.status`). → Task 5 test.
5. **A viewer's SSE connection** gets every play exactly once, in order, across a reconnect (`Last-Event-ID` / `since`). Past the stream cap it gets a clean 503. → Task 7 tests.

---

### Task 1: Migration 007 — play tables

**Files:**
- Create: `migrations/007_play_by_play.sql`
- Modify: `test/db.test.js` (the pinned migration list and table list)

**Interfaces:**
- Produces the following tables and columns, used by every later task:
  - `game.plays_status` (`absent|verified|failed|no-human`), `game.plays_hash`, `game.plays_checks`
  - `play(game_id, seq, body)`
  - `player_game_stat(game_id, digp, name, team_index, stats)`
  - `live_play(match_id, game_seq, seq, body, body_hash, first_by, second_by, status, rev, received_at)`
  - sequence `live_play_rev`

- [ ] **Step 1: Write the failing test.** In `test/db.test.js`:
  - Add `"007_play_by_play.sql"` to the pinned migration list, after `"006_matchmaking_runtime.sql"`.
  - Add `"live_play"`, `"play"` and `"player_game_stat"` to the pinned table list, keeping whatever order the list already uses.
  - Add this test:
  ```js
  test("007: play tables and game play columns exist", async () => {
    const t = await testPool();
    try {
      const cols = (await t.pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'game'`)).rows.map((r) => r.column_name);
      for (const c of ["plays_status", "plays_hash", "plays_checks"]) assert.ok(cols.includes(c), c);
      const g = (await t.pool.query(
        `INSERT INTO game (capture_hash, mode, teams, style, players, target_reached, status)
         VALUES (repeat('a',64),'offline','[]','[]','[]',true,'accepted') RETURNING plays_status`)).rows[0];
      assert.equal(g.plays_status, "absent");
      await assert.rejects(t.pool.query(`UPDATE game SET plays_status = 'bogus'`));
    } finally { await t.close(); }
  });
  ```
  Use the file's existing imports (`test`, `assert`, `testPool`).

- [ ] **Step 2: Run** `node --env-file-if-exists=.env --test test/db.test.js`. Expected: FAIL (the migration is missing and the lists differ).

- [ ] **Step 3: Write the migration.**
  ```sql
  -- 007: play-by-play.
  --
  -- WHY: the Dolphin play tracker (reborn-dolphin feat/play-tracker) now records every play of every game as the
  -- game itself scored it: events in order plus the game's exact per-play stat changes. Final captures carry them
  -- in `plays[]`; online matches also stream them live, one POST per play. This migration stores both.
  --
  -- The play checks (spec §7 R1-R4) grade the PLAY DATA, never the game result: `game.status` and W/L keep coming
  -- from the existing results rules. A game whose plays fail a check keeps its result; only its box score and
  -- career stats are withheld (plays_status = 'failed'). Older runtimes send no plays: plays_status stays 'absent'.
  ALTER TABLE game ADD COLUMN plays_status text NOT NULL DEFAULT 'absent'
    CHECK (plays_status IN ('absent', 'verified', 'failed', 'no-human'));
  ALTER TABLE game ADD COLUMN plays_hash char(64);
  ALTER TABLE game ADD COLUMN plays_checks jsonb;

  -- One row per play of a final capture, the FIRST submission's copy (the second is compared by hash, R4).
  CREATE TABLE play (
    game_id uuid NOT NULL REFERENCES game(id) ON DELETE CASCADE,
    seq integer NOT NULL CHECK (seq >= 1),
    body jsonb NOT NULL,
    PRIMARY KEY (game_id, seq)
  );

  -- Per NFL player per game: the sum of the game's own stat changes over non-conversion plays (spec §6a/§6b).
  -- Which Discord user played that team is NOT stored here: it is joined through participation(team_index) at
  -- read time, because linked online games only learn team_index once both seats corroborate.
  CREATE TABLE player_game_stat (
    game_id uuid NOT NULL REFERENCES game(id) ON DELETE CASCADE,
    digp integer NOT NULL,
    name text NOT NULL,
    team_index smallint CHECK (team_index IN (0, 1)),
    stats jsonb NOT NULL,
    PRIMARY KEY (game_id, digp)
  );

  -- Live plays of an online match, keyed by the series game (1..3) and the play seq. The first copy is published at
  -- once; the second client's copy confirms or disputes it. `rev` is the stream cursor: it moves on insert AND on
  -- every status change, so a viewer resuming from a rev sees the confirmation too.
  CREATE SEQUENCE live_play_rev;
  CREATE TABLE live_play (
    match_id uuid NOT NULL REFERENCES match(id) ON DELETE CASCADE,
    game_seq smallint NOT NULL CHECK (game_seq BETWEEN 1 AND 3),
    seq integer NOT NULL CHECK (seq >= 1),
    body jsonb NOT NULL,
    body_hash char(64) NOT NULL,
    first_by uuid NOT NULL REFERENCES player(id),
    second_by uuid REFERENCES player(id),
    status text NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'confirmed', 'disputed')),
    rev bigint NOT NULL DEFAULT nextval('live_play_rev'),
    received_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (match_id, game_seq, seq)
  );
  CREATE INDEX live_play_stream ON live_play (match_id, rev);
  ```

- [ ] **Step 4: Run** the db test again. Expected: PASS. Then run `npm test`. Expected: every existing test still passes.

- [ ] **Step 5: Commit.**
  ```bash
  git add migrations/007_play_by_play.sql test/db.test.js
  git commit -m "Play-by-play: tables for plays, per-player game stats and live plays"
  ```

---

### Task 2: `src/pbp/boxscore.js` — per-player lines from the game's own stat changes

**Files:**
- Create: `src/pbp/boxscore.js`
- Create: `test/pbp_boxscore.test.js`
- Create: `test/fixtures/pbp/g4-vikings-bengals.json`, copied from `C:\Users\Adam\nflstreet2_clean\Stat Tracking\play-by-play-spike\G4.capture.json`
- Create: `test/fixtures/pbp/g3-falcons-steelers.json`, copied from `…\play-by-play-spike\G3.capture.json`

**Interfaces:**
- Produces:
  - `playerLines(capture) → Array<{ digp, name, side, team_index, stats }>`
  - `rtg({ att, cmp, yds, td, int }) → number|null`
  - `STAT_FIELDS`
- `stats` has these keys, all integers. Derived numbers are rounded to 1 decimal, and a derived value is null when its denominator is 0.
  - **Passing:** `pass_att pass_cmp pass_yds pass_td pass_int sacked pass_long pass_yac pass_air pass_ypa pass_rtg`
  - **Rushing:** `rush_att rush_yds rush_td rush_long rush_ypc`
  - **Receiving:** `rec rec_yds rec_td rec_long rec_yac rec_avg`
  - **Defense:** `tackles tfl sacks def_int ff fr`
  - **Pitches:** `pitches_thrown pitches_caught`
  - **Unverified (see below):** `broken_tackles yds_after_contact`
  - **Raw:** `raw` (field → summed delta, every player field, for future stats)

- [ ] **Step 1: Copy the fixtures.**
  ```bash
  mkdir -p test/fixtures/pbp
  cp "/c/Users/Adam/nflstreet2_clean/Stat Tracking/play-by-play-spike/G4.capture.json" test/fixtures/pbp/g4-vikings-bengals.json
  cp "/c/Users/Adam/nflstreet2_clean/Stat Tracking/play-by-play-spike/G3.capture.json" test/fixtures/pbp/g3-falcons-steelers.json
  ```

- [ ] **Step 2: Write the failing test.** The expected numbers were computed from the G4 capture's own stat changes and match the published RTG formula. The spec §6b cross-check: Rodgers 93.5 and Cousins 91.7 are published passer ratings.
  ```js
  import test from "node:test";
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { playerLines, rtg } from "../src/pbp/boxscore.js";

  const g4 = JSON.parse(readFileSync(new URL("./fixtures/pbp/g4-vikings-bengals.json", import.meta.url), "utf8"));
  const line = (lines, name) => lines.find((l) => l.name === name);

  test("rtg matches published passer ratings", () => {
    assert.equal(rtg({ att: 20, cmp: 20, yds: 500, td: 10, int: 0 }), 158.3);
    assert.equal(rtg({ att: 46, cmp: 29, yds: 329, td: 1, int: 0 }), 91.7); // Cousins, 2015 wild card
    assert.equal(rtg({ att: 36, cmp: 21, yds: 210, td: 2, int: 0 }), 93.5); // Rodgers, same game
    assert.equal(rtg({ att: 0, cmp: 0, yds: 0, td: 0, int: 0 }), null);
  });

  test("G4: Kyler Murray passing and rushing from the game's own stat changes", () => {
    const s = line(playerLines(g4), "Kyler Murray").stats;
    assert.deepEqual(
      [s.pass_cmp, s.pass_att, s.pass_yds, s.pass_td, s.pass_int, s.sacked, s.pass_long, s.pass_yac, s.pass_air],
      [10, 14, 257, 4, 0, 3, 44, 14, 243]);
    assert.equal(s.pass_rtg, 153.3);
    assert.equal(s.pass_ypa, 18.4);
    assert.deepEqual([s.rush_att, s.rush_yds, s.rush_long], [6, 45, 15]);
    assert.equal(s.rush_ypc, 7.5);
  });

  test("G4: receivers", () => {
    const L = playerLines(g4);
    const j = line(L, "Justin Jefferson").stats, r = line(L, "Isaiah Rodgers Sr.").stats;
    assert.deepEqual([j.rec, j.rec_yds, j.rec_td, j.rec_long, j.rec_yac], [6, 179, 3, 44, 14]);
    assert.deepEqual([j.rush_att, j.rush_yds, j.rush_td], [1, 4, 1]);
    assert.deepEqual([r.rec, r.rec_yds, r.rec_td, r.rec_long, r.rec_yac], [4, 78, 1, 32, 0]);
    assert.equal(j.rec_avg, 29.8);
  });

  test("conversion plays never count (spec 6a)", () => {
    const one = structuredClone(g4);
    const conv = one.plays.find((p) => p.summary.kind === "conversion" && p.stat_changes.some((c) => !c.team));
    assert.ok(conv, "fixture has a conversion with player stat changes");
    const withConv = playerLines(one);
    one.plays = one.plays.filter((p) => p !== conv);
    assert.deepEqual(playerLines(one), withConv);
  });

  test("unknown-before changes are skipped, and a capture without plays gives no lines", () => {
    const one = structuredClone(g4);
    for (const p of one.plays) for (const c of p.stat_changes) c.before_known = false;
    assert.equal(line(playerLines(one), "Kyler Murray").stats.pass_yds, 0);
    assert.deepEqual(playerLines({ ...g4, plays: undefined }), []);
  });

  test("team_index comes from the capture's players", () => {
    const m = line(playerLines(g4), "Kyler Murray");
    const src = g4.players.find((p) => p.name === "Kyler Murray");
    assert.equal(m.team_index, src.team_index);
  });
  ```

- [ ] **Step 3: Run** `node --env-file-if-exists=.env --test test/pbp_boxscore.test.js`. Expected: FAIL (the module is missing).

- [ ] **Step 4: Implement.**
  ```js
  // src/pbp/boxscore.js
  //
  // Per-player box score lines built from the GAME'S OWN per-play stat changes (spec §6b). Every number is the sum
  // of `after - before` the game itself recorded, over non-conversion plays (spec §6a: conversion tries count for the
  // score only). Only changes with a known `before` count: a guessed baseline must never become a stat.
  //
  // `broken_tackles` (tbug) and `yds_after_contact` (hyug) are exposed but UNVERIFIED until a video-checked session
  // confirms their meaning (spec §6b); `raw` keeps every field so later stats need no re-ingest.

  export const STAT_FIELDS = Object.freeze({
    taag: "pass_att", mcag: "pass_cmp", ayag: "pass_yds", dtag: "pass_td", niag: "pass_int", asag: "sacked",
    taug: "rush_att", ayug: "rush_yds", dtug: "rush_td",
    accg: "rec", aycg: "rec_yds", dtcg: "rec_td", cycg: "rec_yac",
    atdg: "tackles", ltdg: "tfl", kslg: "sacks", nisg: "def_int", fflg: "ff", rflg: "fr",
    tbug: "broken_tackles", hyug: "yds_after_contact",
  });
  const LONGEST = Object.freeze({ ayag: "pass_long", ayug: "rush_long", aycg: "rec_long" });
  const MAX_FIELDS = new Set(["Nlag", "Nlug", "Lrcg"]); // the game's running "longest", not a per-play delta

  const round1 = (x) => Math.round(x * 10) / 10;
  const clamp = (v) => Math.max(0, Math.min(2.375, v));

  export function rtg({ att, cmp, yds, td, int }) {
    if (!att) return null;
    const a = clamp((cmp / att - 0.3) * 5), b = clamp((yds / att - 3) * 0.25);
    const c = clamp((td / att) * 20), d = clamp(2.375 - (int / att) * 25);
    return round1(((a + b + c + d) / 6) * 100);
  }

  function emptyStats() {
    const s = { raw: {}, pitches_thrown: 0, pitches_caught: 0, pass_yac: 0 };
    for (const k of Object.values(STAT_FIELDS)) s[k] = 0;
    for (const k of Object.values(LONGEST)) s[k] = 0;
    return s;
  }

  export function playerLines(capture) {
    const plays = Array.isArray(capture?.plays) ? capture.plays : [];
    if (plays.length === 0) return [];
    const players = Array.isArray(capture.players) ? capture.players : [];
    const byDigp = new Map();
    const get = (digp) => {
      if (!byDigp.has(digp)) {
        const src = players.find((p) => p.digp === digp);
        byDigp.set(digp, {
          digp, name: src?.name ?? `player #${digp}`, side: src?.side ?? null,
          team_index: src?.team_index === 0 || src?.team_index === 1 ? src.team_index : null, stats: emptyStats(),
        });
      }
      return byDigp.get(digp);
    };
    for (const p of players) if (Number.isInteger(p.digp)) get(p.digp);

    for (const play of plays) {
      if (play?.summary?.kind === "conversion") continue;
      const perPlay = new Map(); // digp -> field -> delta, for the longest fields and pass YAC
      for (const c of play.stat_changes ?? []) {
        if (c.team || !c.before_known || MAX_FIELDS.has(c.field) || !Number.isInteger(c.who)) continue;
        const delta = (c.after ?? 0) - (c.before ?? 0);
        const s = get(c.who).stats;
        s.raw[c.field] = (s.raw[c.field] ?? 0) + delta;
        const key = STAT_FIELDS[c.field];
        if (key) s[key] += delta;
        if (!perPlay.has(c.who)) perPlay.set(c.who, {});
        perPlay.get(c.who)[c.field] = (perPlay.get(c.who)[c.field] ?? 0) + delta;
      }
      for (const [digp, f] of perPlay) {
        const s = get(digp).stats;
        for (const [field, key] of Object.entries(LONGEST)) if (f[field] !== undefined) s[key] = Math.max(s[key], f[field]);
      }
      // Pass YAC: the receiver's cycg on this play is credited to the passer of this play.
      const passer = play.events?.find((e) => e.code === 5)?.actor;
      const catcher = play.events?.find((e) => e.code === 6)?.actor;
      if (Number.isInteger(passer) && Number.isInteger(catcher) && perPlay.get(catcher)?.cycg !== undefined)
        get(passer).stats.pass_yac += perPlay.get(catcher).cycg;
      for (const pt of play.summary?.pitches ?? []) {
        if (Number.isInteger(pt.from) && pt.from >= 0) get(pt.from).stats.pitches_thrown += 1;
        if (Number.isInteger(pt.to) && pt.to >= 0) get(pt.to).stats.pitches_caught += 1;
      }
    }
    for (const l of byDigp.values()) {
      const s = l.stats;
      s.pass_air = s.pass_yds - s.pass_yac;
      s.pass_ypa = s.pass_att ? round1(s.pass_yds / s.pass_att) : null;
      s.pass_rtg = rtg({ att: s.pass_att, cmp: s.pass_cmp, yds: s.pass_yds, td: s.pass_td, int: s.pass_int });
      s.rush_ypc = s.rush_att ? round1(s.rush_yds / s.rush_att) : null;
      s.rec_avg = s.rec ? round1(s.rec_yds / s.rec) : null;
    }
    return [...byDigp.values()].sort((a, b) => a.digp - b.digp);
  }
  ```

- [ ] **Step 5: Run** the test. Expected: PASS. If a G4 number differs, re-derive it from the fixture's stat changes (non-conversion plays, `before_known` only) and **stop and report** rather than editing the expectation. The expectations were computed from the fixture by the controller.

- [ ] **Step 6: Commit.**
  ```bash
  git add src/pbp/boxscore.js test/pbp_boxscore.test.js test/fixtures/pbp
  git commit -m "Play-by-play: per-player box score from the game's own stat changes, RTG, conversions excluded"
  ```

---

### Task 3: `src/pbp/checks.js` — R1–R4 and the plays hash

**Files:**
- Create: `src/pbp/checks.js`
- Create: `test/pbp_checks.test.js`

**Interfaces:**
- Produces:
  - `checkCapture(capture) → { r1: 'pass'|'fail'|'skip', r2: 'pass'|'fail', r3: 'pass'|'fail', details: string[] }`
  - `playsHash(plays) → string` (64-char sha256 hex)
  - `playHash(play) → string`
  - `canonicalPlay(play) → object`
  - `sideToTeam(capture) → [number, number]`

- [ ] **Step 1: Write the failing test.**
  ```js
  import test from "node:test";
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { checkCapture, playsHash, playHash, sideToTeam } from "../src/pbp/checks.js";

  const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/pbp/${f}`, import.meta.url), "utf8"));

  test("G4 (Task 9 build, real game) passes R1-R3", () => {
    const r = checkCapture(load("g4-vikings-bengals.json"));
    assert.deepEqual([r.r1, r.r2, r.r3], ["pass", "pass", "pass"], r.details.join("; "));
  });

  test("G3 (pre-Task 9 build: offense_side read after the flip) fails R2 and R3 as recorded", () => {
    const r = checkCapture(load("g3-falcons-steelers.json"));
    assert.equal(r.r1, "pass");
    assert.equal(r.r2, "fail");
    assert.equal(r.r3, "fail");
  });

  test("R1 is skipped (not failed) when the tracker attached mid-game", () => {
    const g = load("g4-vikings-bengals.json");
    const c = g.plays.flatMap((p) => p.stat_changes).find((x) => !x.team && x.field === "dtcg");
    c.before += 1; c.after += 1;
    assert.equal(checkCapture(g).r1, "skip");
  });

  test("sideToTeam uses players[].team_index and falls back to 1 - side", () => {
    assert.deepEqual(sideToTeam({ players: [{ side: 1, team_index: 1 }, { side: 0, team_index: 0 }] }), [0, 1]);
    assert.deepEqual(sideToTeam({ players: [] }), [1, 0]);
  });

  test("plays hash ignores t_ms, session and the summary, but not the game's data", () => {
    const g = load("g4-vikings-bengals.json");
    const a = playsHash(g.plays);
    const b = structuredClone(g.plays);
    for (const p of b) { p.t_ms += 999; p.session = "other"; p.summary.text = "reworded"; }
    assert.equal(playsHash(b), a);
    b[3].stat_changes[0].after += 1;
    assert.notEqual(playsHash(b), a);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(playHash(g.plays[0]), playHash(structuredClone(g.plays[0])));
  });
  ```

- [ ] **Step 2: Run.** Expected: FAIL (the module is missing).

- [ ] **Step 3: Implement.** This ports the verified Python checker, `reborn-dolphin/Tools/nfls_play_check.py`.
  ```js
  // src/pbp/checks.js
  //
  // The spec §7 checks, run on every final capture that carries plays:
  //   R1  the plays add up to the game's own per-player totals. Skipped when the tracker attached mid-game.
  //   R2  points from the plays equal the final score. A turnover's points go to the defence.
  //   R3  downs follow football logic.
  //   R4  both clients' plays are identical, via playsHash; results.js compares the two.
  // The checks grade the PLAY DATA only. They never change game.status.
  import { createHash } from "node:crypto";

  const COUNT = { dtag: "pass_td", dtug: "rush_td", dtcg: "rec_td", tisg: "pick_six", tflg: "fum_td", nisg: "interceptions",
    fflg: "forced_fumbles", rflg: "fumble_rec", atdg: "tackles", kslg: "sacks", niag: "thrown_int", ufug: "fumbles" };

  export function sideToTeam(capture) {
    const map = [1, 0];
    const seen = [false, false];
    for (const p of capture?.players ?? []) {
      if ((p.side === 0 || p.side === 1) && (p.team_index === 0 || p.team_index === 1) && !seen[p.side]) {
        map[p.side] = p.team_index; seen[p.side] = true;
      }
    }
    return map;
  }

  function stable(v) {
    if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
    if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
    return JSON.stringify(v ?? null);
  }

  // What two honest clients of the same lockstep game must agree on: the game's data, not the machine's clock
  // (t_ms), its session id, or the decoder's wording (summary, rebuilt server-side by version).
  export function canonicalPlay(p) {
    const { t_ms, session, summary, ...rest } = p ?? {};
    return rest;
  }
  export const playHash = (p) => createHash("sha256").update(stable(canonicalPlay(p))).digest("hex");
  export function playsHash(plays) {
    const sorted = [...(plays ?? [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).map(canonicalPlay);
    return createHash("sha256").update(stable(sorted)).digest("hex");
  }

  export function checkCapture(capture) {
    const plays = [...(capture?.plays ?? [])].sort((a, b) => a.seq - b.seq);
    const details = [];
    // R1
    const first = new Map(), last = new Map();
    for (const p of plays) for (const c of p.stat_changes ?? []) {
      if (c.team || !COUNT[c.field]) continue;
      const k = `${c.who}:${COUNT[c.field]}`;
      if (!first.has(k)) first.set(k, c);
      last.set(k, c.after);
    }
    let r1 = "pass";
    const mid = [...first.values()].find((c) => c.before > 0);
    if (mid) { r1 = "skip"; details.push(`R1 skipped: attached mid-game (${mid.field} started at ${mid.before})`); }
    else {
      for (const pl of capture?.players ?? []) for (const key of Object.values(COUNT)) {
        const want = pl.stats?.[key] ?? 0, got = last.get(`${pl.digp}:${key}`) ?? 0;
        if (want !== got) { r1 = "fail"; details.push(`R1 ${pl.name} ${key}: game ${want}, plays ${got}`); }
      }
    }
    // R2
    const map = sideToTeam(capture), score = [0, 0];
    for (const p of plays) {
      const pts = p.summary?.points ?? 0;
      if (!pts || !(p.offense_side === 0 || p.offense_side === 1)) continue;
      const side = p.summary?.turnover ? 1 - p.offense_side : p.offense_side;
      score[map[side]] += pts;
    }
    const want = (capture?.teams ?? []).map((t) => t.score ?? 0);
    const r2 = score[0] === want[0] && score[1] === want[1] ? "pass" : "fail";
    if (r2 === "fail") details.push(`R2 plays ${score.join("-")}, game ${want.join("-")}`);
    // R3
    let r3 = "pass";
    for (let i = 1; i < plays.length; i++) {
      const a = plays[i - 1], b = plays[i];
      if (!a.down || !b.down) continue;
      const reset = a.summary?.first_down || a.summary?.turnover || a.summary?.touchdown ||
        a.summary?.kind === "conversion" || a.offense_side !== b.offense_side;
      if (!reset && b.down !== a.down + 1) { r3 = "fail"; details.push(`R3 play ${b.seq}: down ${b.down} after ${a.down}`); }
    }
    return { r1, r2, r3, details };
  }
  ```

- [ ] **Step 4: Run.** Expected: PASS. If the G3 or G4 expectations fail, stop and report; they were verified with the Python checker.

- [ ] **Step 5: Commit.**
  ```bash
  git add src/pbp/checks.js test/pbp_checks.test.js
  git commit -m "Play-by-play: R1-R3 checks and the plays hash (R4 input)"
  ```

---

### Task 4: `src/pbp/situation.js` — down, distance and yard line

**Files:**
- Create: `src/pbp/situation.js`
- Create: `test/pbp_situation.test.js`

**Interfaces:**
- Produces: `situations(plays) → Map<seq, { down, to_go: number|'goal'|null, spot: string, text: string, line_source: 'game'|'grid'|null }>`

- [ ] **Step 1: Write the failing test.**
  ```js
  import test from "node:test";
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { situations } from "../src/pbp/situation.js";

  const g4 = JSON.parse(readFileSync(new URL("./fixtures/pbp/g4-vikings-bengals.json", import.meta.url), "utf8"));

  test("uses the game's own line when line_step > 0 (line_z 0 is a real midfield line)", () => {
    const s = situations([{ seq: 1, down: 2, conversion: false, snap: { z: -5 }, goal_z: 40, line_z: 0, line_step: 20, summary: {} }]).get(1);
    assert.equal(s.to_go, 5);
    assert.equal(s.line_source, "game");
    assert.equal(s.text, "2nd & 5 at own 35");
  });

  test("goal to go when the line reaches the goal", () => {
    const s = situations([{ seq: 1, down: 1, snap: { z: 30 }, goal_z: 40, line_z: 40, line_step: 20, summary: {} }]).get(1);
    assert.equal(s.to_go, "goal");
    assert.equal(s.text, "1st & goal at opp 10");
  });

  test("falls back to the game's grid rule (every 20 from own goal) when the line is unknown", () => {
    const m = situations(g4.plays);
    // G4 plays 7 and 8, verified against the game's own first downs (goal 34.89)
    assert.equal(m.get(7).text, "2nd & 2 at own 18");
    assert.equal(m.get(8).text, "1st & 11 at own 29");
    assert.equal(m.get(7).line_source, "grid");
  });

  test("conversion plays have no down and read as conversions", () => {
    const conv = g4.plays.find((p) => p.summary.kind === "conversion");
    assert.equal(situations(g4.plays).get(conv.seq).text, "conversion");
  });
  ```

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement.**
  ```js
  // src/pbp/situation.js
  //
  // Down & distance and the yard line for every play. NFL Street has no moving first-down marker: lines sit on a
  // fixed grid every `step` yards from your own goal line, and a new series targets the first grid point beyond the
  // ball (reborn-dolphin RE: 0x801782B0; verified on every first down of four recorded sessions). The tracker records
  // the game's own line at the snap (line_z, line_step). A line is KNOWN only when line_step > 0, because line_z = 0
  // is a real midfield line on 40-yard fields. Older captures fall back to the grid rule with step 20.
  const DOWN = { 1: "1st", 2: "2nd", 3: "3rd", 4: "4th" };

  function spotText(z, goal) {
    if (z < -0.5) return `own ${Math.round(z + goal)}`;
    if (z > 0.5) return `opp ${Math.round(goal - z)}`;
    return "midfield";
  }

  export function situations(plays) {
    const out = new Map();
    let gridLine = null;
    const sorted = [...(plays ?? [])].sort((a, b) => a.seq - b.seq);
    for (const p of sorted) {
      if (p.summary?.kind === "conversion" || p.conversion) {
        out.set(p.seq, { down: null, to_go: null, spot: null, text: "conversion", line_source: null });
        gridLine = null;
        continue;
      }
      const goal = p.goal_z > 0 ? p.goal_z : 40;
      const z = p.snap?.z ?? 0;
      let line, source;
      if (p.line_step > 0 && Number.isFinite(p.line_z)) { line = p.line_z; source = "game"; }
      else {
        if (gridLine === null || p.down === 1) { let g = -goal; while (g <= z + 1e-6) g += 20; gridLine = g; }
        line = gridLine; source = "grid";
      }
      const toGo = line >= goal - 1e-6 ? "goal" : Math.max(1, Math.round(line - z));
      const spot = spotText(z, goal);
      const down = DOWN[p.down] ?? null;
      out.set(p.seq, { down: p.down ?? null, to_go: toGo, spot, text: down ? `${down} & ${toGo} at ${spot}` : `at ${spot}`, line_source: source });
      if (p.summary?.first_down || p.summary?.turnover || p.summary?.touchdown) gridLine = null;
    }
    return out;
  }
  ```

- [ ] **Step 4: Run.** Expected: PASS. G4 plays 7 and 8 are the verified values.

- [ ] **Step 5: Commit.**
  ```bash
  git add src/pbp/situation.js test/pbp_situation.test.js
  git commit -m "Play-by-play: down, distance and yard line from the game's own first-down line"
  ```

---

### Task 5: Final-capture ingest in the results flow

**Files:**
- Create: `src/pbp/ingest.js`
- Modify: `src/results.js`. Call `ingestPlays` inside the submission transaction, right after a NEW submission row is inserted (the non-duplicate path), before the status UPDATE.
- Create: `test/pbp_ingest.test.js`

**Interfaces:**
- Consumes: `checkCapture`, `playsHash` (Task 3); `playerLines` (Task 2); `withTx` / tx `client` from `results.js`.
- Produces: `ingestPlays(client, { gameId, capture }) → Promise<{ plays_status, stored: boolean }>`.
- Behaviour:
  1. **Validation.** `capture.plays` must be an array of 1..400 plays. Each play must be an object with `schema === "nsr.play.v1"`, an integer `seq >= 1` unique within the array, and a JSON size ≤ 16 KB. Otherwise return `{ plays_status: 'failed' }`, set `plays_checks = {error}`, and store nothing. No plays at all returns `absent` and touches nothing.
  2. **First copy** (`game.plays_hash IS NULL`):
     - Insert every play into `play`, set `plays_hash`, and run `checkCapture`.
     - If every play has `human_sides === 0`, `plays_status = 'no-human'`.
     - Otherwise, if any of r1, r2, r3 is `fail`, `failed`.
     - Otherwise `verified`, and insert the `player_game_stat` rows from `playerLines(capture)`.
     - Store `plays_checks = { r1, r2, r3, r4: null, details }`.
  3. **Second copy** (hash present): compare `playsHash(capture.plays)` with the stored hash.
     - Set `plays_checks.r4 = 'pass' | 'fail'`.
     - On fail, set `plays_status = 'failed'` and delete that game's `player_game_stat` rows.
  4. **Never** touch `game.status`, holds or participation.

- [ ] **Step 1: Write the failing test.**
  - Mirror `test/results.test.js`: its `fixture()`, `player()`, `envelope()` and `complete()` builders, and the `testPool()` pattern. Read that file first and reuse its helpers by copying the ones you need; don't import across test files.
  - Drive everything through `processSubmission`, so the ingest is proven wired in.
  - Six tests:
  ```js
  // Pseudostructure — use the exact builder names from test/results.test.js:
  test("legacy capture without plays is untouched", /* submit a test/fixtures/captures/*.json envelope; expect
       game.plays_status 'absent', no rows in play/player_game_stat, same status as before this plan */);
  test("G4 capture: plays stored, checks pass, verified, player lines written", /* submit envelope built from
       test/fixtures/pbp/g4-vikings-bengals.json as an offline capture; expect plays_status 'verified',
       count(play) = 44, player_game_stat row for 'Kyler Murray' with stats->>'pass_yds' = '257',
       plays_checks->>'r2' = 'pass' */);
  test("G3 capture: plays stored, checks fail, no player lines", /* expect 'failed', count(player_game_stat)=0,
       plays_checks->>'r2' = 'fail'; game.status unchanged by the checks */);
  test("no-human capture", /* G4 with every play.human_sides = 0: expect 'no-human', no player lines */);
  test("second client's identical plays -> r4 pass; different plays -> r4 fail, stats withdrawn", /* two players
       submit the same capture (online, same capture_hash); second with one stat_change altered in plays only
       (capture_hash unchanged since plays are outside the wire hash) -> 'failed', player_game_stat emptied */);
  test("malformed plays are rejected without storing", /* plays: [{seq:0}] -> 'failed', count(play)=0 */);
  ```
  - Write these as real tests. The comments above say exactly what each one must assert.
  - Size limit: the G4 capture is about 110 KB and fits the existing 512 KB route limit. Don't change the limit.

- [ ] **Step 2: Run** `node --env-file-if-exists=.env --test test/pbp_ingest.test.js`. Expected: FAIL.

- [ ] **Step 3: Implement `src/pbp/ingest.js`.**
  ```js
  // src/pbp/ingest.js
  //
  // Stores a final capture's plays and grades them (spec §5, §7). Called inside the results transaction for each
  // NEW submission. It changes ONLY the play columns and tables: the game's result, holds and participation stay
  // entirely under results.js rules, so an older runtime (no plays) or a failed check never alters a W/L.
  import { checkCapture, playsHash } from "./checks.js";
  import { playerLines } from "./boxscore.js";

  const MAX_PLAYS = 400, MAX_PLAY_BYTES = 16 * 1024;

  function validPlays(plays) {
    if (!Array.isArray(plays) || plays.length === 0) return "absent";
    if (plays.length > MAX_PLAYS) return "too many plays";
    const seen = new Set();
    for (const p of plays) {
      if (!p || typeof p !== "object" || p.schema !== "nsr.play.v1") return "bad play schema";
      if (!Number.isInteger(p.seq) || p.seq < 1 || seen.has(p.seq)) return "bad play seq";
      if (JSON.stringify(p).length > MAX_PLAY_BYTES) return "play too large";
      seen.add(p.seq);
    }
    return null;
  }

  export async function ingestPlays(client, { gameId, capture }) {
    const problem = validPlays(capture?.plays);
    if (problem === "absent") return { plays_status: "absent", stored: false };
    const game = (await client.query(`SELECT plays_hash, plays_checks FROM game WHERE id = $1 FOR UPDATE`, [gameId])).rows[0];
    if (problem) {
      if (!game.plays_hash) await client.query(`UPDATE game SET plays_status = 'failed', plays_checks = $2 WHERE id = $1`, [gameId, { error: problem }]);
      return { plays_status: "failed", stored: false };
    }
    const hash = playsHash(capture.plays);
    if (game.plays_hash) {
      const r4 = game.plays_hash === hash ? "pass" : "fail";
      const checks = { ...(game.plays_checks ?? {}), r4 };
      if (r4 === "fail") {
        await client.query(`UPDATE game SET plays_status = 'failed', plays_checks = $2 WHERE id = $1`, [gameId, checks]);
        await client.query(`DELETE FROM player_game_stat WHERE game_id = $1`, [gameId]);
        return { plays_status: "failed", stored: false };
      }
      await client.query(`UPDATE game SET plays_checks = $2 WHERE id = $1`, [gameId, checks]);
      return { plays_status: null, stored: false };
    }
    for (const p of capture.plays)
      await client.query(`INSERT INTO play (game_id, seq, body) VALUES ($1, $2, $3)`, [gameId, p.seq, p]);
    const r = checkCapture(capture);
    const noHuman = capture.plays.every((p) => p.human_sides === 0);
    const status = noHuman ? "no-human" : [r.r1, r.r2, r.r3].includes("fail") ? "failed" : "verified";
    await client.query(`UPDATE game SET plays_status = $2, plays_hash = $3, plays_checks = $4 WHERE id = $1`,
      [gameId, status, hash, { r1: r.r1, r2: r.r2, r3: r.r3, r4: null, details: r.details }]);
    if (status === "verified")
      for (const l of playerLines(capture))
        await client.query(`INSERT INTO player_game_stat (game_id, digp, name, team_index, stats) VALUES ($1,$2,$3,$4,$5)`,
          [gameId, l.digp, l.name, l.team_index, l.stats]);
    return { plays_status: status, stored: true };
  }
  ```

- [ ] **Step 4: Wire it into `src/results.js`.**
  - Import `ingestPlays` from `./pbp/ingest.js`.
  - In `processSubmission`, on the path where the submission INSERT returned a new row (not the `duplicate` early return), call `await ingestPlays(client, { gameId, capture: env.capture });` with the tx client and the game id variable already in scope.
  - Add a comment above the call explaining that it changes only play data.
  - Read the function first and name the exact variables you used in your report.

- [ ] **Step 5: Run** the new test file, then `npm test`. Expected: all pass, and every existing results test is unchanged.

- [ ] **Step 6: Commit.**
  ```bash
  git add src/pbp/ingest.js src/results.js test/pbp_ingest.test.js
  git commit -m "Play-by-play: store final-capture plays, grade them (R1-R4), write per-player lines"
  ```

---

### Task 6: Live ingest — `POST /v1/live/plays`

**Files:**
- Create: `src/live.js` (router factory `liveRouter({ pool, clock, hub })`)
- Modify: `src/app.js`. Mount `liveRouter` AFTER the `/v1` rate limiter, next to `resultsRouter`, passing `hub: mm?.hub ?? null`.
- Create: `test/live_ingest.test.js`

**Interfaces:**
- Consumes: `requirePlayer` (from `auth.js`, used the same way `results.js` uses it); `playHash` (Task 3).
- Produces:
  - `POST /v1/live/plays`, body `{ match_id: uuid, game_seq: 1..3, play: nsr.play.v1 }` with a 16 KB limit. Responses:
    - `{ ok:true, status:'live'|'confirmed'|'disputed'|'ignored'|'duplicate' }`
    - 400 for a bad body, 403 when not seated, 404 for an unknown match, 409 for a void or abandoned match.
  - Postgres `NOTIFY nsr_live, '<match_id>'` and `hub.notify('live:<match_id>')` on every insert or status change.

- [ ] **Step 1: Write the failing test.**
  - Mount `liveRouter` on a bare express app, the way `results.test.js` tests its router over HTTP.
  - Create two players plus device tokens and a `match` row with them in `seat0_player` / `seat1_player` and `status 'running'`. Copy the insert pattern from `test/mm_*.test.js` (look at one that creates a match), and use a fake hub `{ notify(ch){ calls.push(ch) } }`.
  - Tests:
  ```js
  // 1) seat 0 posts play seq 1 -> 200 {status:'live'}; row exists with first_by=seat0; hub notified 'live:<id>'
  // 2) seat 1 posts the identical play -> {status:'confirmed'}; rev increased
  // 3) seat 1 posts a different play for seq 2 after seat 0's -> {status:'disputed'}
  // 4) same player re-posts the same seq -> {status:'duplicate'}, no rev change
  // 5) outsider -> 403; unknown match -> 404; match status 'void' -> 409
  // 6) bad bodies -> 400: missing play, schema != 'nsr.play.v1', seq 0, game_seq 4, a 20 KB play (413 or 400)
  // 7) play.human_sides === 0 -> {status:'ignored'}, nothing stored, no notify
  ```

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement the POST in `src/live.js`.**
  ```js
  // src/live.js
  //
  // Live plays of online matches (spec §5). Each client's launcher POSTs every play the moment its Dolphin commits
  // it. The FIRST copy is stored and published at once; the second client's copy of the same (game_seq, seq) confirms
  // it (identical data) or marks it disputed. The final capture at game end is the authority (Task 5); these rows
  // are what viewers see while the game is on. Plays with no human at either pad (demo/CPU, human_sides === 0) are
  // never stored: a live feed must never broadcast a game nobody is playing.
  import express from "express";
  import { requirePlayer } from "./auth.js";
  import { playHash } from "./pbp/checks.js";

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

  export function liveRouter({ pool, clock, hub = null }) {
    const r = express.Router();
    const wake = async (client, matchId) => {
      await client.query(`SELECT pg_notify('nsr_live', $1)`, [matchId]);
      hub?.notify?.(`live:${matchId}`);
    };

    r.post("/v1/live/plays", express.json({ limit: "16kb" }), requirePlayer(pool, clock), async (req, res, next) => {
      try {
        const { match_id: matchId, game_seq: gameSeq, play } = req.body ?? {};
        if (typeof matchId !== "string" || !UUID_RE.test(matchId)) throw bad("That live play has no valid match.");
        if (!Number.isInteger(gameSeq) || gameSeq < 1 || gameSeq > 3) throw bad("That live play has no valid game number.");
        if (!play || typeof play !== "object" || play.schema !== "nsr.play.v1" || !Number.isInteger(play.seq) || play.seq < 1)
          throw bad("That live play could not be read.");
        if (play.human_sides === 0) return res.json({ ok: true, status: "ignored" });
        const mid = matchId.toLowerCase(), me = String(req.player.id).toLowerCase();
        const match = (await pool.query(`SELECT status, seat0_player, seat1_player FROM match WHERE id = $1`, [mid])).rows[0];
        if (!match) throw bad("That match does not exist.", 404);
        if (![String(match.seat0_player), String(match.seat1_player)].map((s) => s.toLowerCase()).includes(me))
          throw bad("You are not playing in that match.", 403);
        if (["void", "abandoned"].includes(match.status)) throw bad("That match is closed.", 409);
        const hash = playHash(play);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const ins = await client.query(
            `INSERT INTO live_play (match_id, game_seq, seq, body, body_hash, first_by, received_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (match_id, game_seq, seq) DO NOTHING RETURNING status`,
            [mid, gameSeq, play.seq, play, hash, me, clock.now()]);
          let status;
          if (ins.rowCount === 1) status = "live";
          else {
            const row = (await client.query(
              `SELECT first_by, second_by, body_hash, status FROM live_play WHERE match_id=$1 AND game_seq=$2 AND seq=$3 FOR UPDATE`,
              [mid, gameSeq, play.seq])).rows[0];
            if (String(row.first_by).toLowerCase() === me || row.second_by) status = "duplicate";
            else {
              status = row.body_hash === hash ? "confirmed" : "disputed";
              await client.query(
                `UPDATE live_play SET second_by=$4, status=$5, rev=nextval('live_play_rev') WHERE match_id=$1 AND game_seq=$2 AND seq=$3`,
                [mid, gameSeq, play.seq, me, status]);
            }
          }
          if (status !== "duplicate") await wake(client, mid);
          await client.query("COMMIT");
          res.json({ ok: true, status });
        } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
        finally { client.release(); }
      } catch (e) { next(e); }
    });

    r.use((err, req, res, next) => {
      if (err?.type === "entity.too.large") return res.status(413).json({ ok: false, error: "That live play is too large." });
      if (err?.type === "entity.parse.failed") return res.status(400).json({ ok: false, error: "That live play could not be read." });
      if (err?.status) return res.status(err.status).json({ ok: false, error: err.message });
      next(err);
    });
    return r;
  }
  ```
  - Check the real export name and signature of the device-token middleware in `src/auth.js` (the brief called it `requirePlayer`, which sets `req.player`). Use whatever `results.js` uses.
  - Mount in `src/app.js`: `app.use(liveRouter({ pool, clock, hub: mm?.hub ?? null }));` next to `resultsRouter`.

- [ ] **Step 4: Run** the test, then `npm test`. Expected: all pass.

- [ ] **Step 5: Commit.**
  ```bash
  git add src/live.js src/app.js test/live_ingest.test.js
  git commit -m "Live: POST each play; first copy publishes, second confirms or disputes; no-human plays ignored"
  ```

---

### Task 7: Live reading — snapshot, Server-Sent Events, cross-instance wake

**Files:**
- Modify: `src/live.js`. Add a second factory, `liveStreamRouter({ pool, clock, hub, env })`, mounted BEFORE the rate limiter.
- Create: `src/liveListen.js`, exporting `startLiveListener({ connect, hub })`.
- Modify:
  - `src/app.js`: mount `liveStreamRouter` before the `/v1` limiter, next to the matchmaking pre-limiter routers.
  - `src/server.js`: start the listener after `buildApp`; stop it on SIGTERM.
  - `.env.example`: `LIVE_MAX_STREAMS=200`.
- Create: `test/live_stream.test.js`.

**Interfaces:**
- Produces:
  - `GET /v1/live/:matchId` returns `{ ok, match: { id, best_of, status }, games: [{ game_seq, plays: [ { rev, status, body, situation } ] }] }`. Plays are ordered by `(game_seq, seq)`. `situation` comes from `situations(plays of that game)`, which is `.text`.
  - `GET /v1/live/:matchId/stream?since=<rev>` is `text/event-stream`. Each play row is sent as `id: <rev>\nevent: play\ndata: <json {game_seq, seq, status, body, situation}>\n\n`. A `: ping` comment goes out every 15 s. It honours the `Last-Event-ID` header as `since`. Once `LIVE_MAX_STREAMS` open streams exist it returns 503 `{ ok:false, error:"Too many viewers right now. Try again shortly." }`.
  - `startLiveListener({ connect, hub }) → { stop() }`. `connect` returns a connected `pg.Client`. It runs `LISTEN nsr_live` and calls `hub.notify('live:'+payload)` on each notification.

- [ ] **Step 1: Write the failing tests.**
  - Put the match and players setup in a local helper at the top of the test file, copied from Task 6's test.
  ```js
  // 1) snapshot: after two POSTs (Task 6 router) GET /v1/live/:id returns both plays in seq order with situation text
  // 2) stream: open GET .../stream with Node fetch (app.listen(0) on a real port), read chunks until one 'event: play'
  //    arrives for a play posted AFTER the stream opened (drive the wake with the real hub: createHub({clock}) from
  //    src/mm/hub.js) -> the data JSON has seq 1; then POST seq 2 -> second event arrives; ids increase
  // 3) resume: open with header Last-Event-ID = first event's id -> only seq 2 arrives
  // 4) cap: LIVE_MAX_STREAMS=1 in env -> second concurrent stream gets 503
  // 5) startLiveListener with a fake client {query(sql){...}, on(evt,fn){...}} -> emitting
  //    {channel:'nsr_live', payload:'abc'} calls hub.notify('live:abc'); stop() ends the client
  ```

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement.**
  ```js
  // add to src/live.js
  import { situations } from "./pbp/situation.js";

  async function snapshot(pool, matchId, since = 0) {
    const rows = (await pool.query(
      `SELECT game_seq, seq, status, body, rev FROM live_play WHERE match_id = $1 AND rev > $2 ORDER BY rev`,
      [matchId, since])).rows;
    return rows;
  }

  function situationFor(allOfGame, seq) {
    return situations(allOfGame).get(seq)?.text ?? null;
  }

  export function liveStreamRouter({ pool, clock, hub = null, env = process.env }) {
    const r = express.Router();
    const max = Number(env.LIVE_MAX_STREAMS ?? 200);
    let open = 0;

    r.get("/v1/live/:matchId", async (req, res, next) => {
      try {
        const mid = String(req.params.matchId).toLowerCase();
        if (!UUID_RE.test(mid)) throw bad("That match does not exist.", 404);
        const match = (await pool.query(`SELECT id, best_of, status FROM match WHERE id = $1`, [mid])).rows[0];
        if (!match) throw bad("That match does not exist.", 404);
        const rows = (await pool.query(
          `SELECT game_seq, seq, status, body, rev FROM live_play WHERE match_id = $1 ORDER BY game_seq, seq`, [mid])).rows;
        const games = [];
        for (const gs of [...new Set(rows.map((x) => x.game_seq))]) {
          const plays = rows.filter((x) => x.game_seq === gs);
          const sit = situations(plays.map((x) => x.body));
          games.push({ game_seq: gs, plays: plays.map((x) => ({ rev: Number(x.rev), status: x.status, body: x.body, situation: sit.get(x.seq)?.text ?? null })) });
        }
        res.json({ ok: true, match: { id: match.id, best_of: match.best_of, status: match.status }, games });
      } catch (e) { next(e); }
    });

    r.get("/v1/live/:matchId/stream", async (req, res, next) => {
      const mid = String(req.params.matchId).toLowerCase();
      try {
        if (!UUID_RE.test(mid)) throw bad("That match does not exist.", 404);
        const match = (await pool.query(`SELECT id FROM match WHERE id = $1`, [mid])).rows[0];
        if (!match) throw bad("That match does not exist.", 404);
        if (open >= max) throw bad("Too many viewers right now. Try again shortly.", 503);
      } catch (e) { return next(e); }
      open += 1;
      let closed = false;
      req.on("close", () => { closed = true; });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      let cursor = Number(req.get("last-event-id") ?? req.query.since ?? 0) || 0;
      const ping = setInterval(() => { if (!closed) res.write(": ping\n\n"); }, 15000);
      try {
        while (!closed) {
          const rows = await snapshot(pool, mid, cursor);
          if (rows.length) {
            const byGame = new Map();
            for (const row of rows) {
              if (!byGame.has(row.game_seq)) {
                const all = (await pool.query(`SELECT body FROM live_play WHERE match_id=$1 AND game_seq=$2`, [mid, row.game_seq])).rows.map((x) => x.body);
                byGame.set(row.game_seq, all);
              }
              const data = { game_seq: row.game_seq, seq: row.seq, status: row.status, body: row.body,
                situation: situationFor(byGame.get(row.game_seq), row.seq) };
              res.write(`id: ${row.rev}\nevent: play\ndata: ${JSON.stringify(data)}\n\n`);
              cursor = Math.max(cursor, Number(row.rev));
            }
          }
          if (hub?.wait) await hub.wait(`live:${mid}`, 15000);
          else await new Promise((ok) => setTimeout(ok, 2000));
        }
      } catch (e) { console.error("live stream", e); }
      finally { clearInterval(ping); open -= 1; res.end(); }
    });

    r.use((err, req, res, next) => {
      if (err?.status) return res.status(err.status).json({ ok: false, error: err.message });
      next(err);
    });
    return r;
  }
  ```
  ```js
  // src/liveListen.js
  //
  // Cross-instance wake for live streams. During a Railway redeploy two instances run; a live play POSTed to one must
  // wake a viewer's stream parked on the other. live.js does `pg_notify('nsr_live', match_id)` on every write; this
  // dedicated client LISTENs and forwards each one into this instance's hub, so every wake still goes through the hub.
  export async function startLiveListener({ connect, hub }) {
    const client = await connect();
    client.on("notification", (msg) => {
      if (msg?.channel === "nsr_live" && typeof msg.payload === "string") hub.notify(`live:${msg.payload.toLowerCase()}`);
    });
    await client.query("LISTEN nsr_live");
    return { async stop() { try { await client.query("UNLISTEN nsr_live"); } finally { await client.end(); } } };
  }
  ```
  - In `src/server.js`, after `buildApp`, when the matchmaking hub exists: `const live = await startLiveListener({ connect: async () => { const c = new pg.Client({ connectionString: env.DATABASE_URL }); await c.connect(); return c; }, hub })`. Match whatever connection options `createPool` uses, including the schema `options`.
  - Call `live.stop()` in the SIGTERM handler before `server.close`.
  - Wrap the start in `try/catch` and log on failure. The stream still works without it: it falls back to waking on the same instance only.

- [ ] **Step 4: Run** the test, then `npm test`. Expected: all pass. No stream may be left open after a test; close streams with `AbortController`.

- [ ] **Step 5: Commit.**
  ```bash
  git add src/live.js src/liveListen.js src/app.js src/server.js .env.example test/live_stream.test.js
  git commit -m "Live: snapshot and Server-Sent Events per match, resumable, capped, woken across instances"
  ```

---

### Task 8: Read endpoints — game plays, box score, career stats

**Files:**
- Modify: `src/players.js`. Add the three routes to the existing `playersRouter`, and reuse its visibility rule (`VISIBLE`) and privacy 404 exactly as `GET /v1/games/:id` does.
- Create: `test/pbp_read.test.js`

**Interfaces:**
- Produces:
  - `GET /v1/games/:id/plays` returns `{ ok, plays_status, checks, plays: [{ body, situation }] }`. Plays are ordered by seq, and `situation` is text from `situations`. Uses the same visibility and 404 as the game view.
  - `GET /v1/games/:id/boxscore` returns `{ ok, plays_status, teams, lines: [{ digp, name, team_index, stats }] }`. `lines` is empty unless `plays_status = 'verified'`.
  - `GET /v1/players/:id/stats` returns `{ ok, totals: stats, by_player: [{ name, games, stats }] }`:
    - Only **accepted** games with `plays_status='verified'` count.
    - Only lines whose `team_index` equals that player's `participation.team_index` (`kind='human'`) in that game count.
    - The player-view visibility rule applies.
    - Sums use integer stats; the derived stats (`pass_rtg`, `pass_ypa`, `rush_ypc`, `rec_avg`, `pass_air`) are recomputed from the sums with `rtg` and the same formulas.
    - The `_long` fields take the max, not the sum.

- [ ] **Step 1: Write the failing test.**
  - Ingest G4 through `processSubmission`, the way Task 5 does. Then set `participation.team_index` for the submitting human to the Vikings' `team_index`: read it from the fixture's players, the one whose name is "Kyler Murray".
  - Assert:
    - `/plays` returns 44 plays; play 7's situation is `"2nd & 2 at own 18"`.
    - `/boxscore` has a Kyler Murray line with pass_yds 257.
    - `/v1/players/:id/stats` has `totals.pass_yds === 257`, and `by_player` has "Kyler Murray" with `stats.pass_rtg === 153.3`.
    - For a **held** game (set `status='held'`), `/stats` totals are all 0.
    - For a `failed` G3 game, `/boxscore.lines` is empty.

- [ ] **Step 2: Run.** Expected: FAIL.

- [ ] **Step 3: Implement** in `src/players.js`:
  - Add a helper `sumStats(list)` that sums every integer key except the `_long` keys (max for those) and `raw` (summed per field). It then recomputes `pass_air`, `pass_ypa`, `pass_rtg` (via `rtg` from `./pbp/boxscore.js`), `rush_ypc` and `rec_avg` with the same formulas as `boxscore.js`.
  - Career query:
    ```sql
    SELECT s.name, s.stats FROM player_game_stat s
    JOIN game g ON g.id = s.game_id AND g.status = 'accepted' AND g.plays_status = 'verified'
    JOIN participation pa ON pa.game_id = s.game_id AND pa.kind = 'human' AND pa.player_id = $1
                         AND pa.team_index = s.team_index
    WHERE <VISIBLE clause as in playerSummary>
    ```
  - Group by `name` in JS: count games per name, and `sumStats` each group.
  - `totals` is `sumStats` over every line.

- [ ] **Step 4: Run** the test, then `npm test`. Expected: all pass.

- [ ] **Step 5: Commit.**
  ```bash
  git add src/players.js test/pbp_read.test.js
  git commit -m "Play-by-play reads: game plays with down & distance, verified box score, career stats per NFL player"
  ```

---

### Task 9: Docs

**Files:**
- Modify: `README.md`. Add a "Play-by-play and live" section:
  - the tables
  - that play checks never change a result
  - the live endpoints
  - `LIVE_MAX_STREAMS`
  - that `LISTEN nsr_live` provides the cross-instance wake
  - that conversions never count
  - that tbug/hyug are unverified
- Modify: `.env.example`, if it wasn't already updated in Task 7.

- [ ] **Step 1:** Write the section, 30 to 60 lines, in the README's existing voice: why first, then what.
- [ ] **Step 2:** Run `npm test` one final time. Expected: all pass.
- [ ] **Step 3: Commit.**
  ```bash
  git add README.md .env.example
  git commit -m "Docs: play-by-play storage, checks and the live feed"
  ```

---

## Out of this plan

| Item | Where it goes |
|---|---|
| Launcher streaming, its `game_seq` counter, the human-in-control gate on the client side | plan 3 |
| Live page, OBS overlay, Discord bot, game page, series view | plan 4 |
| Street QBR/EPA | needs an expected-points model fitted on stored `play` rows; its own plan once ~100 verified games exist (spec §6b) |
| Stable NFL player identity across games (roster person-ID) | RE-4; until then career `by_player` groups by name |
| Deploying to Railway | a separate, explicitly approved step (production) |
