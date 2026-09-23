# Play-by-play in the launcher (plan 3 of 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** During an online matchmaking match, the launcher posts every play to `POST /v1/live/plays` as the game plays it. It also delivers the finished game's capture, with its plays, to `/v1/results`. Online matches only; offline games are not streamed.

**Architecture:**
- The Dolphin play tracker already appends each play to `User\GameStats\Live\<session>.plays.jsonl`. Task 1 adds two fields to every line, `game_no` and `attempt`, so both launchers in a match number the games of a best-of-3 the same way.
- A new pure module in `reborn-core` (`live_plays.rs`) tails those files and remembers how far it has posted in a small on-disk cursor. That cursor is the durable queue: a play that failed to send is simply the next one sent. The module decides whether each play is posted, maps it to the match's `game_seq`, and classifies the server's answer.
- `reborn-ui` runs it once a second on a new thread. It uses the matchmaking snapshot the launcher already long-polls and the NetPlay session the relay opened.

**Tech Stack:**
- Dolphin: C++20/MSVC, gtest.
- Launcher: Rust (reborn-core, reborn-ui/Tauri), `ureq` behind `net::Http`, `tempfile`, `serde_json`.
- Backend: Node/Express, node:test (one constant only).

**Spec:** `docs/superpowers/specs/2026-09-22-play-by-play-and-live-feed-design.md` (§4, §5). Backend contract: README "Play-by-play and live" on backend branch `feat/play-by-play` (worktree `C:\Users\Adam\Desktop\Reborn Installer\reborn-backend-pbp`).

**Repos and branches (three repos; each task names its own):**

| Repo | Worktree | Branch |
|---|---|---|
| Dolphin | `C:\Users\Adam\nflstreet2_clean\DOLPHIN ONLINE TEST\dolphin-playtracker` | `feat/play-tracker` (existing, pushed as a backup, not merged) |
| Backend | `C:\Users\Adam\Desktop\Reborn Installer\reborn-backend-pbp` | `feat/play-by-play` (existing, local only) |
| Launcher | NEW worktree `C:\Users\Adam\Desktop\Reborn Installer\NFL Street Reborn Launcher pbp` | NEW branch `feat/play-by-play-launcher`, created from `feat/matchmaking-beta-3.0.23` @ `890bb49` |

Why this launcher base: `main` has no matchmaking at all. `feat/matchmaking-beta-3.0.23` is the committed matchmaking code the current beta ships from.
- Create the worktree with `git -C "C:\Users\Adam\Desktop\Reborn Installer\NFL Street Reborn Launcher" worktree add "..\NFL Street Reborn Launcher pbp" -b feat/play-by-play-launcher 890bb49`.
- Never touch the `main` checkout (other sessions' uncommitted work) or the `mm-beta` worktree.

## Global Constraints

- Tracker is read-only: Dolphin changes may never write emulated memory; determinism and netplay sync are untouched (spec §4).
- Online only: "Offline games are not streamed; their plays travel in the final capture" (spec §5).
- Live body is `{ match_id: uuid, game_seq: 1..best_of, play: <the play line exactly as Dolphin wrote it> }`, ≤ 16 KB. It goes to `POST {origin}/v1/live/plays` with `Authorization: Bearer <device token>` (backend README).
- **Any 2xx answer is final.** That includes `ok:true` with `status` `live|confirmed|disputed|duplicate|ignored|dropped`. The launcher never retries `dropped` (backend ruling, Task 6).
- On transport failure, 429 or 5xx, keep the play and resend in order. Plays are never skipped because of a network failure (spec §5: "queue on disk and resend in order").
- 400/403/404/409/413 and other 4xx: the server has refused that play. Drop it, log one line, and move to the next. 401: stop streaming this match.
- Plays stay OUTSIDE the wire hash. `stats::wire_hash_of` is unchanged. The backend compares plays through its own `playsHash` (R4). This supersedes spec §5's "the canonical hash gains the plays" and the Dolphin plan's note at its line 1634.
- Never post a play with `human_sides == 0`. `-1` (unknown) is posted; the backend treats only 0 as "no human".
- Rust files stay LF (`.gitattributes` `* text=auto eol=lf`). Source-scanning tests break on CRLF.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Light during netplay (Adam, 2026-09-23: "make sure this isn't too resource demanding during netplay").** The live feed must never compete with Dolphin:
  - One tick per second at most.
  - A tick with no new plays does only a directory listing and one file-size check per session file: no file reads and no JSON parsing.
  - New bytes are read from the saved offset, at most 16 KB at a time, never the whole file.
  - At most 20 posts per tick.
  - No work while no matchmaking match is running.
  - Dolphin's per-frame path gains nothing beyond Task 1's integer bookkeeping once per session.
- Nothing in this plan pushes, merges, builds an installer, publishes, or deploys. Those are separate steps that need Adam's approval.

## Review Focus

1. **Launcher restarts mid-match.** The cursor on disk resumes exactly after the last play the server accepted. Nothing is posted twice and nothing is lost (Task 4 test `resumes_after_restart_from_the_saved_cursor`).
2. **The line Dolphin is still writing.** A last line with no `\n` is never posted until it is complete. Once a newer session file exists, an unfinished tail from a Dolphin crash is skipped rather than blocking forever (Task 4 tests `partial_last_line_waits` and `abandoned_partial_tail_is_skipped_once_a_newer_file_exists`).
3. **Session file names sort wrong as text:** `20260923-101500-10` must come after `-2` (Task 4 test `session_files_sort_by_stamp_then_numeric_counter`).
4. **The server is down for a minute.** Nothing is skipped, the backoff grows to at most 30 s, and order is kept when it comes back (Task 5 test `transport_failure_keeps_the_play_and_backs_off`).
5. **A restarted game or a Dolphin relaunch in a best-of-3.** The same game gets the same `game_seq` on both PCs, and a restarted attempt is not streamed over the first (Task 1 counter tests; Task 5 tests `restarted_attempt_is_not_posted` and `files_keep_the_game_base_they_were_first_seen_with`).
6. **Cost while a game is running.** A caught-up reader checked 1,000 times on a 500-play session file stays well under 100 ms (500 ms in a debug build), because it reads no file bytes when nothing is new (Task 4 test `caught_up_checks_are_cheap`).

---

### Task 1: Dolphin — stamp `game_no` and `attempt` on every play line

**Repo:** Dolphin worktree, branch `feat/play-tracker`.

**Files:**
- Create: `Source/Core/Core/NflsGameCounter.h` (header-only, no Dolphin dependencies)
- Modify:
  - `Source/Core/Core/NflsPlayJson.h` / `.cpp`: `ToJsonLine` gains the two fields
  - `Source/Core/Core/NflsPlayTracker.h` / `.cpp`: `NewSession(SessionReason)`; `StartSession` ticks the counter
  - `Source/Core/Core/NflsStatTracker.cpp:945` (Restart) and `:975` (Rematch)
  - `Source/Core/Core/State.cpp:248` (savestate load)
- Test:
  - Create: `Source/UnitTests/Core/NflsGameCounterTest.cpp`
  - Modify: `Source/UnitTests/Core/NflsPlayJsonTest.cpp`
  - Register the new test file wherever the other `NflsPlay*Test.cpp` files are listed (the UnitTests `CMakeLists.txt` and/or `.vcxproj`; follow how `NflsPlayJsonTest.cpp` is registered).

**Interfaces:**
- Produces:
  - Every play line carries `"game_no":<u32>,"attempt":<u32>` right after `"session"`.
  - `game_no` counts games in this Dolphin process: 1 for the first game, +1 on a Rematch or on any new match that starts without an explicit Restart or savestate load.
  - `attempt` is 1 for a game's first try and +1 on each Restart or savestate load of that same game.
  - Both netplay clients go through the same lockstep events, so both compute the same numbers.

- [ ] **Step 1: Write the failing counter test.** `Source/UnitTests/Core/NflsGameCounterTest.cpp`:

```cpp
#include <gtest/gtest.h>
#include "Core/NflsGameCounter.h"

using NflsPlay::GameCounter;
using NflsPlay::SessionReason;

TEST(NflsGameCounter, FirstKickoffIsGameOneAttemptOne)
{
  GameCounter c;
  c.OnStart();
  EXPECT_EQ(c.game_no, 1u);
  EXPECT_EQ(c.attempt, 1u);
}

TEST(NflsGameCounter, RematchStartsTheNextGame)
{
  GameCounter c;
  c.OnStart();
  c.OnNewSession(SessionReason::Rematch);
  c.OnStart();
  EXPECT_EQ(c.game_no, 2u);
  EXPECT_EQ(c.attempt, 1u);
}

TEST(NflsGameCounter, RestartAndStateLoadRetryTheSameGame)
{
  GameCounter c;
  c.OnStart();
  c.OnNewSession(SessionReason::Restart);
  c.OnStart();
  EXPECT_EQ(c.game_no, 1u);
  EXPECT_EQ(c.attempt, 2u);
  c.OnNewSession(SessionReason::StateLoad);
  c.OnStart();
  EXPECT_EQ(c.game_no, 1u);
  EXPECT_EQ(c.attempt, 3u);
}

TEST(NflsGameCounter, ANewMatchWithNoReasonIsANewGame)
{
  // Quitting to the menu and starting again changes the entity root without any NewSession call.
  GameCounter c;
  c.OnStart();
  c.OnStart();
  EXPECT_EQ(c.game_no, 2u);
  EXPECT_EQ(c.attempt, 1u);
}

TEST(NflsGameCounter, RestartBeforeAnyGameIsStillGameOne)
{
  GameCounter c;
  c.OnNewSession(SessionReason::StateLoad);
  c.OnStart();
  EXPECT_EQ(c.game_no, 1u);
  EXPECT_EQ(c.attempt, 1u);
}
```

- [ ] **Step 2: Add a failing JSON test.** Add this to `NflsPlayJsonTest.cpp`. `Play` is default-constructible, as in the file's existing tests (`Play p;` at :31, :61):

```cpp
TEST(NflsPlayJson, LineCarriesGameNoAndAttemptAfterSession)
{
  Play p;
  p.seq = 1;
  const std::string line = ToJsonLine(p, "20260923-101500-1", 2, 3);
  EXPECT_NE(line.find("\"session\":\"20260923-101500-1\",\"game_no\":2,\"attempt\":3,\"seq\":"), std::string::npos) << line;
}
```

Update every existing `ToJsonLine(p, session)` call in the test files to `ToJsonLine(p, session, 1, 1)`.

- [ ] **Step 3: Build the unit tests and run them.** Expected: FAIL to compile (`NflsGameCounter.h` is missing, and `ToJsonLine` has no 4-argument overload). Use the same build and run commands used for `NflsPlayJsonTest` on this branch; see the branch's commit `131e6ff6b2` report or `Source/UnitTests` README.

- [ ] **Step 4: Implement.** `Source/Core/Core/NflsGameCounter.h`:

```cpp
// Which game of this Dolphin process a play belongs to, and which try at it. Both netplay clients see the
// same Rematch/Restart/savestate events in lockstep, so both number games identically -- the launcher
// turns game_no into the match's game_seq for the live feed.
#pragma once
#include "Common/CommonTypes.h"

namespace NflsPlay
{
enum class SessionReason
{
  Rematch,
  Restart,
  StateLoad,
};

struct GameCounter
{
  u32 game_no = 0;
  u32 attempt = 0;
  // Only an explicit Restart or savestate load retries the same game; anything else that starts a
  // session (Rematch, a new match from the menu) is the next game.
  bool retry_pending = false;

  void OnNewSession(SessionReason why) { retry_pending = (why != SessionReason::Rematch); }

  void OnStart()
  {
    if (retry_pending && game_no > 0)
    {
      ++attempt;
    }
    else
    {
      ++game_no;
      attempt = 1;
    }
    retry_pending = false;
  }
};
}  // namespace NflsPlay
```

Make these changes:
- `NflsPlayJson.h/.cpp`: change the signature to `std::string ToJsonLine(const Play& p, const std::string& session, u32 game_no, u32 attempt)`. At `NflsPlayJson.cpp:73`, write the two fields right after `session`:
  ```cpp
  j << "{\"schema\":\"nsr.play.v1\",\"session\":\"" << JsonEscape(session) << "\",\"game_no\":" << game_no
    << ",\"attempt\":" << attempt << ",\"seq\":" << p.seq
  ```
  Keep the rest of that statement exactly as it is.
- `NflsPlayTracker.h`: `#include "Core/NflsGameCounter.h"` and replace `void NewSession();` with `void NewSession(NflsPlay::SessionReason why);`.
- `NflsPlayTracker.cpp`:
  - Add `NflsPlay::GameCounter s_games;` next to `s_session_counter` (:61).
  - In `StartSession` (:320), call `s_games.OnStart();` as its first statement.
  - `NewSession(NflsPlay::SessionReason why) { s_root_seen = 0; s_games.OnNewSession(why); }`.
  - Pass `s_games.game_no, s_games.attempt` to every `ToJsonLine` call.
- `NflsStatTracker.cpp:945` → `NflsPlayTracker::NewSession(NflsPlay::SessionReason::Restart);`; `:975` → `...::Rematch`.
- `State.cpp:248` → `NflsPlayTracker::NewSession(NflsPlay::SessionReason::StateLoad);`.

- [ ] **Step 5: Build and run all `NflsPlay*` and `NflsGameCounter` tests.** Expected: all PASS, and the existing 54 gtests still pass. Also build the full `Dolphin.sln` Release x64 target that produces `Binary\x64\NFL Street Reborn Dolphin.exe`. Expected: it builds with no new warnings in these files.

- [ ] **Step 6: Commit.**

```bash
git add Source/Core/Core/NflsGameCounter.h Source/Core/Core/NflsPlayJson.h Source/Core/Core/NflsPlayJson.cpp Source/Core/Core/NflsPlayTracker.h Source/Core/Core/NflsPlayTracker.cpp Source/Core/Core/NflsStatTracker.cpp Source/Core/Core/State.cpp Source/UnitTests/Core/NflsGameCounterTest.cpp Source/UnitTests/Core/NflsPlayJsonTest.cpp <the test registration file(s) you edited>
git commit -m "Play tracker: stamp game_no and attempt on every play line

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Do not push.

---

### Task 2: Backend — a capture with plays fits the results limit

**Repo:** backend worktree, branch `feat/play-by-play`.

A finished capture now carries `plays[]`. The G4 fixture is 190 KB for 44 plays, so a long game gets close to the 512 KB envelope limit on `/v1/results`. The backend already caps plays at 400 × 16 KB. The launcher's own cap moves in Task 3.

**Files:**
- Modify: `src/results.js:11` (`MAX_BODY_BYTES`)
- Test: `test/results.test.js` (add one test)

- [ ] **Step 1: Write the failing test.** In `test/results.test.js`, edit the existing test `"the router over HTTP: an oversized body is 413, a non-JSON body is 400"` (around line 133):
  - Change `"x".repeat(600 * 1024)` to `"x".repeat(4200 * 1024)`, so it is still over the new limit.
  - Directly after the `big` assertions, add:

```js
    // A long game's plays: 3 MB is under the limit, so the body is read and the request reaches auth
    // (no token here -> 401), instead of being refused as too large.
    const long = await fetch(`${base}/v1/results`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(3000 * 1024) }),
    });
    assert.notEqual(long.status, 413);
    assert.equal(long.status, 401);
```

- [ ] **Step 2: Run it.** `npm test`. Expected: this test FAILS with `413 !== 413` on the `long` assertion. (Under the 512 KB limit, the 4,200 KB case already passed.)

- [ ] **Step 3: Implement.** `src/results.js:11`:

```js
// A capture now carries its plays (up to 400 x 16 KB are accepted, ingest.js); 4 MB holds even a very long
// game's plays with room to spare (Adam: "make the size limit bigger"). The per-play and play-count caps,
// not this, bound what is stored.
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
```

- [ ] **Step 4: Run.** `npm test`. Expected: all pass (baseline 437, plus 1).

- [ ] **Step 5: Commit.**

```bash
git add src/results.js test/results.test.js
git commit -m "Results: 4 MB body limit, so a capture can carry a long game's plays

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Launcher — the finished capture carries its plays intact

**Repo:** launcher worktree `NFL Street Reborn Launcher pbp`, branch `feat/play-by-play-launcher`. Create it first (see the table at the top).

**Files:**
- Create: `crates/reborn-core/tests/fixtures/captures-pbp/g4-vikings-bengals.json`, a byte-for-byte copy of the backend's `test/fixtures/pbp/g4-vikings-bengals.json`.
- Modify:
  - `crates/reborn-core/src/stats.rs:86` (`MAX_PAYLOAD_BYTES`)
  - `crates/reborn-core/src/stats.rs` `capture_folders_on_disk()` (:158): skip the `Live` subfolder
- Test: `crates/reborn-core/tests/capture_plays.rs` (new integration test)

**Interfaces:**
- Consumes: `stats::Capture::parse`, `stats::wire_hash_of(&[u8]) -> Option<String>`, `StatsQueue::open_at(dir, FixedClock)`, `StatsQueue::ingest_all(user_dir, session_id)`, `backend::envelope(entry, bytes, facts, launcher_version, now)`. These are the current signatures on the base branch. Read them before writing the test, and adapt the calls if a signature differs.
- Produces: nothing new; a guarantee pinned by tests.

- [ ] **Step 1: Write the failing tests.** `crates/reborn-core/tests/capture_plays.rs`:

```rust
use reborn_core::stats::{wire_hash_of, MAX_PAYLOAD_BYTES};

const G4: &[u8] = include_bytes!("fixtures/captures-pbp/g4-vikings-bengals.json");

#[test]
fn plays_and_team_index_do_not_change_the_wire_hash() {
    let full: serde_json::Value = serde_json::from_slice(G4).unwrap();
    let mut bare = full.clone();
    bare.as_object_mut().unwrap().remove("plays");
    for p in bare["players"].as_array_mut().unwrap() {
        p.as_object_mut().unwrap().remove("team_index");
    }
    let a = wire_hash_of(&serde_json::to_vec(&full).unwrap()).unwrap();
    let b = wire_hash_of(&serde_json::to_vec(&bare).unwrap()).unwrap();
    assert_eq!(a, b, "plays and team_index must stay outside the wire hash (the backend compares plays with its own playsHash)");
}

#[test]
fn a_long_game_with_plays_fits_the_payload_cap() {
    // 400 plays at the G4 average size is the backend's own ceiling for one capture.
    let full: serde_json::Value = serde_json::from_slice(G4).unwrap();
    let per_play = serde_json::to_vec(&full["plays"]).unwrap().len() / full["plays"].as_array().unwrap().len();
    assert!(per_play * 400 + 64 * 1024 <= MAX_PAYLOAD_BYTES, "cap {MAX_PAYLOAD_BYTES} too small for 400 plays of {per_play} bytes");
}

#[test]
fn queued_capture_reaches_the_envelope_with_plays_and_team_index() {
    let dir = tempfile::tempdir().unwrap();
    let user = dir.path().join("User");
    let online = user.join("GameStats").join("Online");
    std::fs::create_dir_all(&online).unwrap();
    std::fs::write(online.join("Vikings_vs_Bengals_001.json"), G4).unwrap();
    // A Live folder of play lines sits beside it and must not be read as a capture.
    let live = user.join("GameStats").join("Live");
    std::fs::create_dir_all(&live).unwrap();
    std::fs::write(live.join("20260923-101500-1.plays.jsonl"), b"{\"schema\":\"nsr.play.v1\"}\n").unwrap();

    let q = reborn_core::stats::StatsQueue::open_at(&dir.path().join("queue"), reborn_core::supervisor::FixedClock::new(1_758_600_000_000)).unwrap();
    q.ingest_all(&user, Some("s1")).unwrap();
    let pending = q.pending().unwrap();
    assert_eq!(pending.len(), 1, "one capture; the Live folder yields none");
    assert!(live.join("20260923-101500-1.plays.jsonl").exists(), "nothing in Live is moved or deleted");

    let bytes = q.capture_bytes(&pending[0].key).unwrap().unwrap();
    let env = reborn_core::backend::envelope(&pending[0], &bytes, None, "3.1.0", "2026-09-23T12:00:00Z").unwrap();
    let fixture: serde_json::Value = serde_json::from_slice(G4).unwrap();
    assert_eq!(env["capture"]["plays"].as_array().unwrap().len(), 44);
    for (sent, orig) in env["capture"]["players"].as_array().unwrap().iter().zip(fixture["players"].as_array().unwrap()) {
        assert!(sent.get("team_index").is_some(), "team_index survives the queue");
        assert_eq!(sent["team_index"], orig["team_index"]);
    }
}
```

These calls match the base branch (`StatsQueue::open_at` stats.rs:1787, `ingest_all` :2028, `pending` :2139, `capture_bytes(&CaptureKey)` :2167, `backend::envelope` backend.rs:50, `supervisor::FixedClock::new` supervisor.rs:65). If an item is not reachable from an integration test because a module is private, move these three tests into `stats.rs`'s `mod tests` and keep the assertions.

- [ ] **Step 2: Run.** `cargo test -p reborn-core --test capture_plays`. Expected: `a_long_game_with_plays_fits_the_payload_cap` FAILS under the 512 KB cap. The Live-folder assertion fails if `capture_folders_on_disk` sweeps `Live` as an unknown folder. Record which tests pass as-is: they are guarantees, and they stay.

- [ ] **Step 3: Implement.**
  - `stats.rs:86`: `pub const MAX_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;` The comment should say this matches the backend's 4 MB `/v1/results` limit (backend Task 2), because a capture carries its plays.
  - `capture_folders_on_disk()`: skip a subfolder named `Live` (Dolphin's live play lines, which are never captures). Add a named constant, `pub const LIVE_PLAYS_DIR: &str = "Live";`, next to `DOLPHIN_CAPTURE_DIR`.

- [ ] **Step 4: Run.** `cargo test -p reborn-core`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add crates/reborn-core/src/stats.rs crates/reborn-core/tests/capture_plays.rs crates/reborn-core/tests/fixtures/captures-pbp/g4-vikings-bengals.json
git commit -m "Stats: a capture carries its plays (4 MB cap, plays outside the wire hash, Live folder is not a capture)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Launcher — `live_plays`: tail the session files with an on-disk cursor

**Repo:** launcher worktree, branch `feat/play-by-play-launcher`.

**Files:**
- Create: `crates/reborn-core/src/live_plays.rs`
- Modify: `crates/reborn-core/src/lib.rs` (`pub mod live_plays;`)
- Test: in-file `#[cfg(test)] mod tests`

**Interfaces:**
- Consumes: `stats::LIVE_PLAYS_DIR` (Task 3).
- Produces (Task 5 and Task 6 rely on these exact names):

```rust
pub const MAX_LINE_BYTES: usize = 16 * 1024;
pub fn live_dir(user_dir: &Path) -> PathBuf; // <user>/GameStats/Live
pub fn session_files(live_dir: &Path) -> Vec<String>; // *.plays.jsonl names, in session order
#[derive(Debug, Clone, PartialEq)]
pub struct LivePlay { pub file: String, pub end: u64, pub game_no: u32, pub attempt: u32, pub seq: u32, pub human_sides: i64, pub raw: serde_json::Value }
#[derive(Debug, Clone, PartialEq)]
pub enum Next { Play(LivePlay), Skip { file: String, end: u64, why: &'static str }, Nothing }
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Cursor { pub match_id: String, pub baseline: BTreeSet<String>, pub done: BTreeMap<String, u64>, pub game_base: BTreeMap<String, u32> }
impl Cursor {
    pub fn begin(match_id: &str, live_dir: &Path) -> Cursor;
    pub fn load(path: &Path) -> Option<Cursor>;
    pub fn save(&self, path: &Path) -> std::io::Result<()>;
    pub fn next(&self, live_dir: &Path) -> Next;
    pub fn advance(&mut self, file: &str, end: u64);
}
```

`end` is the byte offset just past the line's `\n`, so `advance(file, end)` marks that line as posted. `game_base` is filled in by Task 5; Task 4 only stores and loads it.

- [ ] **Step 1: Write the failing tests.** Create `live_plays.rs` with the public signatures above, each body `todo!()`, plus this test module:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn line(seq: u32, game_no: u32, attempt: u32, human_sides: i64) -> String {
        format!("{{\"schema\":\"nsr.play.v1\",\"session\":\"s\",\"game_no\":{game_no},\"attempt\":{attempt},\"seq\":{seq},\"human_sides\":{human_sides},\"summary\":{{\"text\":\"play {seq}\"}}}}\n")
    }
    fn append(dir: &Path, name: &str, s: &str) {
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(name)).unwrap();
        f.write_all(s.as_bytes()).unwrap();
    }
    fn play(n: Next) -> LivePlay {
        match n { Next::Play(p) => p, other => panic!("expected a play, got {other:?}") }
    }

    #[test]
    fn session_files_sort_by_stamp_then_numeric_counter() {
        let d = tempfile::tempdir().unwrap();
        for n in ["20260923-101500-10.plays.jsonl", "20260923-101500-2.plays.jsonl", "20260922-230000-7.plays.jsonl", "notes.txt"] {
            std::fs::write(d.path().join(n), "").unwrap();
        }
        assert_eq!(session_files(d.path()), vec!["20260922-230000-7.plays.jsonl", "20260923-101500-2.plays.jsonl", "20260923-101500-10.plays.jsonl"]);
    }

    #[test]
    fn files_present_at_begin_are_never_posted() {
        let d = tempfile::tempdir().unwrap();
        append(d.path(), "20260923-090000-1.plays.jsonl", &line(1, 1, 1, 3));
        let c = Cursor::begin("m1", d.path());
        assert_eq!(c.next(d.path()), Next::Nothing);
        append(d.path(), "20260923-100000-2.plays.jsonl", &line(1, 1, 1, 3));
        assert_eq!(play(c.next(d.path())).file, "20260923-100000-2.plays.jsonl");
    }

    #[test]
    fn lines_come_in_order_and_advance_moves_past_them() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Cursor::begin("m1", d.path());
        let f = "20260923-100000-1.plays.jsonl";
        append(d.path(), f, &(line(1, 1, 1, 3) + &line(2, 1, 1, 3)));
        let a = play(c.next(d.path()));
        assert_eq!((a.seq, a.game_no, a.attempt, a.human_sides), (1, 1, 1, 3));
        assert_eq!(c.next(d.path()), Next::Play(a.clone()), "next() never moves by itself");
        c.advance(f, a.end);
        let b = play(c.next(d.path()));
        assert_eq!(b.seq, 2);
        c.advance(f, b.end);
        assert_eq!(c.next(d.path()), Next::Nothing);
    }

    #[test]
    fn partial_last_line_waits() {
        let d = tempfile::tempdir().unwrap();
        let c = Cursor::begin("m1", d.path());
        let full = line(1, 1, 1, 3);
        append(d.path(), "20260923-100000-1.plays.jsonl", &full[..full.len() - 10]);
        assert_eq!(c.next(d.path()), Next::Nothing);
        append(d.path(), "20260923-100000-1.plays.jsonl", &full[full.len() - 10..]);
        assert_eq!(play(c.next(d.path())).seq, 1);
    }

    #[test]
    fn abandoned_partial_tail_is_skipped_once_a_newer_file_exists() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Cursor::begin("m1", d.path());
        append(d.path(), "20260923-100000-1.plays.jsonl", "{\"schema\":\"nsr.pl");
        append(d.path(), "20260923-101000-2.plays.jsonl", &line(1, 2, 1, 3));
        match c.next(d.path()) {
            Next::Skip { file, end, .. } => { assert_eq!(file, "20260923-100000-1.plays.jsonl"); c.advance(&file, end); }
            other => panic!("expected a skip, got {other:?}"),
        }
        assert_eq!(play(c.next(d.path())).game_no, 2);
    }

    #[test]
    fn a_bad_or_oversized_line_is_skipped_not_stuck() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Cursor::begin("m1", d.path());
        let f = "20260923-100000-1.plays.jsonl";
        let huge = format!("{{\"schema\":\"nsr.play.v1\",\"pad\":\"{}\"}}\n", "x".repeat(MAX_LINE_BYTES));
        append(d.path(), f, &("not json\n".to_string() + &huge + &line(3, 1, 1, 3)));
        for _ in 0..2 {
            match c.next(d.path()) { Next::Skip { file, end, .. } => c.advance(&file, end), other => panic!("expected a skip, got {other:?}") }
        }
        assert_eq!(play(c.next(d.path())).seq, 3);
    }

    #[test]
    fn a_line_without_game_no_counts_as_game_one_attempt_one() {
        // Lines from a tracker built before Task 1.
        let d = tempfile::tempdir().unwrap();
        let c = Cursor::begin("m1", d.path());
        append(d.path(), "20260923-100000-1.plays.jsonl", "{\"schema\":\"nsr.play.v1\",\"seq\":4,\"human_sides\":1}\n");
        let p = play(c.next(d.path()));
        assert_eq!((p.game_no, p.attempt, p.seq), (1, 1, 4));
    }

    #[test]
    fn resumes_after_restart_from_the_saved_cursor() {
        let d = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        let path = state.path().join("m1.cursor.json");
        let mut c = Cursor::begin("m1", d.path());
        let f = "20260923-100000-1.plays.jsonl";
        append(d.path(), f, &(line(1, 1, 1, 3) + &line(2, 1, 1, 3)));
        let a = play(c.next(d.path()));
        c.advance(f, a.end);
        c.game_base.insert(f.to_string(), 0);
        c.save(&path).unwrap();
        let back = Cursor::load(&path).unwrap();
        assert_eq!(back, c);
        assert_eq!(play(back.next(d.path())).seq, 2);
    }

    #[test]
    fn caught_up_checks_are_cheap() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Cursor::begin("m1", d.path());
        let f = "20260923-100000-1.plays.jsonl";
        let big: String = (1..=500).map(|i| line(i, 1, 1, 3)).collect();
        append(d.path(), f, &big);
        c.advance(f, big.len() as u64);
        let t = std::time::Instant::now();
        for _ in 0..1000 {
            assert_eq!(c.next(d.path()), Next::Nothing);
        }
        let limit = if cfg!(debug_assertions) { 500 } else { 100 };
        assert!(t.elapsed() < std::time::Duration::from_millis(limit), "{:?}", t.elapsed());
    }

    #[test]
    fn load_of_a_missing_or_corrupt_cursor_is_none() {
        let state = tempfile::tempdir().unwrap();
        assert!(Cursor::load(&state.path().join("nope.json")).is_none());
        std::fs::write(state.path().join("bad.json"), "{").unwrap();
        assert!(Cursor::load(&state.path().join("bad.json")).is_none());
    }
}
```

- [ ] **Step 2: Run.** `cargo test -p reborn-core live_plays`. Expected: FAIL (the functions panic with `todo!()`).

- [ ] **Step 3: Implement** `live_plays.rs` (module doc plus code):

```rust
//! The live feed's reader: Dolphin's play tracker appends each play to
//! `User\GameStats\Live\<session>.plays.jsonl` the moment it settles; this reads those lines in order and
//! remembers, in a small cursor file, how far the server has taken them. The cursor IS the durable queue:
//! a play that failed to send is simply the next one read. Pure file I/O -- no network, no clocks.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// The backend refuses a live play body over 16 KB; a longer line is skipped, never sent.
pub const MAX_LINE_BYTES: usize = 16 * 1024;
const SUFFIX: &str = ".plays.jsonl";

pub fn live_dir(user_dir: &Path) -> PathBuf {
    user_dir.join(crate::stats::DOLPHIN_CAPTURE_DIR).join(crate::stats::LIVE_PLAYS_DIR)
}

/// Up to `max` bytes of `path` starting at `from`.
fn read_from(path: &Path, from: u64, max: u64) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    f.seek(SeekFrom::Start(from)).ok()?;
    let mut buf = Vec::new();
    f.take(max).read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// Offset just past the first newline at or after `from`, reading 64 KB at a time (only for an over-long line).
fn newline_after(path: &Path, from: u64) -> Option<u64> {
    let mut at = from;
    loop {
        let chunk = read_from(path, at, 64 * 1024)?;
        if chunk.is_empty() {
            return None;
        }
        if let Some(nl) = chunk.iter().position(|b| *b == b'
') {
            return Some(at + nl as u64 + 1);
        }
        at += chunk.len() as u64;
    }
}

/// `<YYYYMMDD-HHMMSS>-<n>`: the stamp sorts as text, the per-process counter `n` must sort as a number
/// (`-10` after `-2`).
fn sort_key(name: &str) -> (String, u64) {
    let stem = name.trim_end_matches(SUFFIX);
    match stem.rsplit_once('-') {
        Some((stamp, n)) => (stamp.to_string(), n.parse().unwrap_or(u64::MAX)),
        None => (stem.to_string(), u64::MAX),
    }
}

pub fn session_files(live_dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(live_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(SUFFIX))
        .collect();
    names.sort_by_key(|n| sort_key(n));
    names
}

#[derive(Debug, Clone, PartialEq)]
pub struct LivePlay {
    pub file: String,
    /// Byte offset just past this line's newline.
    pub end: u64,
    pub game_no: u32,
    pub attempt: u32,
    pub seq: u32,
    pub human_sides: i64,
    /// The line exactly as Dolphin wrote it.
    pub raw: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Next {
    Play(LivePlay),
    Skip { file: String, end: u64, why: &'static str },
    Nothing,
}

#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Cursor {
    pub match_id: String,
    /// Session files that already existed when this match began: another game's, never posted.
    pub baseline: BTreeSet<String>,
    /// File -> byte offset the server has taken it through.
    pub done: BTreeMap<String, u64>,
    /// File -> games this match had finished when the file was first seen (Task 5 fills it).
    pub game_base: BTreeMap<String, u32>,
}

impl Cursor {
    pub fn begin(match_id: &str, live_dir: &Path) -> Cursor {
        Cursor { match_id: match_id.to_string(), baseline: session_files(live_dir).into_iter().collect(), ..Default::default() }
    }

    pub fn load(path: &Path) -> Option<Cursor> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }

    /// Write-then-rename, so a crash mid-save leaves the previous cursor, never half of one.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec(self).map_err(std::io::Error::other)?)?;
        std::fs::rename(&tmp, path)
    }

    pub fn advance(&mut self, file: &str, end: u64) {
        self.done.insert(file.to_string(), end);
    }

    pub fn next(&self, live_dir: &Path) -> Next {
        let files: Vec<String> = session_files(live_dir).into_iter().filter(|f| !self.baseline.contains(f)).collect();
        for (i, file) in files.iter().enumerate() {
            let path = live_dir.join(file);
            let from = self.done.get(file).copied().unwrap_or(0);
            // Cheap first: a caught-up file costs one size check and no read. This runs every second during netplay.
            let Ok(len) = std::fs::metadata(&path).map(|m| m.len()) else { continue };
            if from >= len {
                continue;
            }
            // Read only what is new, at most one maximum line plus its newline.
            let Some(rest) = read_from(&path, from, MAX_LINE_BYTES as u64 + 2) else { continue };
            let Some(nl) = rest.iter().position(|b| *b == b'\n') else {
                if rest.len() > MAX_LINE_BYTES {
                    // Over-long line: skip to just past its newline once it has one.
                    if let Some(end) = newline_after(&path, from) {
                        return Next::Skip { file: file.clone(), end, why: "play line over 16 KB" };
                    }
                }
                // Dolphin may still be writing this line. Once a newer session exists, it never will.
                if i + 1 < files.len() {
                    return Next::Skip { file: file.clone(), end: len, why: "unfinished line from an ended session" };
                }
                return Next::Nothing;
            };
            let end = from + nl as u64 + 1;
            let text = &rest[..nl];
            if text.len() > MAX_LINE_BYTES {
                return Next::Skip { file: file.clone(), end, why: "play line over 16 KB" };
            }
            let Ok(raw) = serde_json::from_slice::<serde_json::Value>(text) else {
                return Next::Skip { file: file.clone(), end, why: "unreadable play line" };
            };
            let num = |k: &str| raw.get(k).and_then(|v| v.as_u64());
            let (Some(seq), true) = (num("seq"), raw.get("schema").and_then(|v| v.as_str()) == Some("nsr.play.v1")) else {
                return Next::Skip { file: file.clone(), end, why: "not a play line" };
            };
            return Next::Play(LivePlay {
                file: file.clone(),
                end,
                game_no: num("game_no").unwrap_or(1) as u32,
                attempt: num("attempt").unwrap_or(1) as u32,
                seq: seq as u32,
                human_sides: raw.get("human_sides").and_then(|v| v.as_i64()).unwrap_or(-1),
                raw,
            });
        }
        Next::Nothing
    }
}
```

`std::io::Error::other` needs Rust 1.74 or later. If the workspace's toolchain is older, use `std::io::Error::new(std::io::ErrorKind::Other, e)`.

- [ ] **Step 4: Run.** `cargo test -p reborn-core live_plays`. Expected: 10 PASS. Then run `cargo test -p reborn-core`. Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add crates/reborn-core/src/live_plays.rs crates/reborn-core/src/lib.rs
git commit -m "Live plays: read Dolphin's session files in order behind a durable cursor

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Launcher — `live_plays`: decide, post, classify, back off

**Repo:** launcher worktree, branch `feat/play-by-play-launcher`.

**Files:**
- Modify: `crates/reborn-core/src/live_plays.rs` (add the poster to the Task 4 module)
- Test: the same in-file `mod tests`

**Interfaces:**
- Consumes: Task 4's `Cursor`, `Next`, `LivePlay`, `live_dir`. `net::Http` (`post_json(url, body, bearer) -> Result<HttpResponse>`; a transport failure is `Err`; an HTTP status is `Ok(HttpResponse { status, body })`).
- Produces (Task 6 relies on these):

```rust
#[derive(Debug, Clone, PartialEq)]
pub struct MatchCtx { pub match_id: String, pub best_of: u8, pub games_before: u32 }
#[derive(Debug, Clone, PartialEq)]
pub enum Decision { Post { game_seq: u32, body: Vec<u8> }, Skip(&'static str) }
pub fn decide(ctx: &MatchCtx, game_base: u32, play: &LivePlay) -> Decision;
#[derive(Debug, Clone, PartialEq)]
pub enum Sent { Done, Drop(String), Retry, Stop(String) }
pub fn classify(reply: &crate::platform::Result<crate::net::HttpResponse>) -> Sent;
#[derive(Debug, Default, Clone, PartialEq)]
pub struct TickReport { pub posted: u32, pub skipped: u32, pub dropped: u32, pub retrying: bool, pub stopped: Option<String> }
pub struct LivePoster { /* private */ }
impl LivePoster {
    pub fn start(ctx: MatchCtx, user_dir: &Path, state_dir: &Path) -> LivePoster;
    pub fn set_games_before(&mut self, games_before: u32);
    pub fn tick(&mut self, http: &dyn crate::net::Http, origin: &str, token: &str, now_ms: u64) -> TickReport;
    pub fn caught_up(&self) -> bool;
}
```

`game_seq = game_base + play.game_no`. Here `game_base` is the `MatchCtx.games_before` in force when that session file was first seen. It is stored in `Cursor.game_base`, so a Dolphin relaunch mid-series does not renumber an earlier process's file. `state_dir/<match_id>.cursor.json` holds the cursor.

Read the real path of `Result` and `HttpResponse` in `net.rs` and `platform/mod.rs`, and use those in the signatures. The rest stays as written.

- [ ] **Step 1: Write the failing tests.** Add them to `mod tests`. The fake below scripts replies in order. `net::fake::FakeHttp` gives only one fixed reply per URL, so it cannot test a failure followed by recovery.

```rust
    use crate::net::{Http, HttpResponse};
    use std::sync::Mutex;

    /// Replies in order; `None` is a transport failure. Records every POST body.
    struct Script { replies: Mutex<Vec<Option<(u16, &'static str)>>>, posts: Mutex<Vec<serde_json::Value>> }
    impl Script {
        fn new(r: Vec<Option<(u16, &'static str)>>) -> Self { Script { replies: Mutex::new(r), posts: Mutex::new(vec![]) } }
    }
    impl Http for Script {
        fn get_text(&self, url: &str) -> crate::platform::Result<HttpResponse> { panic!("no GET expected: {url}") }
        fn get_to_file(&self, url: &str, _: &Path) -> crate::platform::Result<u64> { panic!("no download expected: {url}") }
        fn post_json(&self, url: &str, body: &[u8], bearer: Option<&str>) -> crate::platform::Result<HttpResponse> {
            assert_eq!(url, "https://api.test/v1/live/plays");
            assert_eq!(bearer, Some("tok"));
            self.posts.lock().unwrap().push(serde_json::from_slice(body).unwrap());
            let mut r = self.replies.lock().unwrap();
            match if r.is_empty() { Some((200, "{\"ok\":true,\"status\":\"live\"}")) } else { r.remove(0) } {
                Some((status, body)) => Ok(HttpResponse { status, body: body.to_string() }),
                None => Err(crate::platform::Error::PlainIo(std::io::Error::new(std::io::ErrorKind::NotConnected, "down"))),
            }
        }
    }

    fn ctx(best_of: u8, games_before: u32) -> MatchCtx {
        MatchCtx { match_id: "3f1c0f3e-0000-4000-8000-000000000001".into(), best_of, games_before }
    }
    fn setup() -> (tempfile::TempDir, tempfile::TempDir) {
        let user = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(live_dir(user.path())).unwrap();
        (user, tempfile::tempdir().unwrap())
    }
    fn live_append(user: &Path, name: &str, s: &str) { append(&live_dir(user), name, s) }

    #[test]
    fn decide_maps_game_no_to_game_seq_and_wraps_the_raw_line() {
        let p = LivePlay { file: "f".into(), end: 1, game_no: 2, attempt: 1, seq: 7, human_sides: 3, raw: serde_json::json!({"schema":"nsr.play.v1","seq":7}) };
        match decide(&ctx(3, 0), 0, &p) {
            Decision::Post { game_seq, body } => {
                assert_eq!(game_seq, 2);
                let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(v, serde_json::json!({"match_id": ctx(3, 0).match_id, "game_seq": 2, "play": {"schema":"nsr.play.v1","seq":7}}));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn decide_skips_no_human_restarts_and_games_past_the_series() {
        let base = LivePlay { file: "f".into(), end: 1, game_no: 1, attempt: 1, seq: 1, human_sides: 0, raw: serde_json::json!({}) };
        assert_eq!(decide(&ctx(3, 0), 0, &base), Decision::Skip("no human in control"));
        let restarted = LivePlay { human_sides: 1, attempt: 2, ..base.clone() };
        assert_eq!(decide(&ctx(3, 0), 0, &restarted), Decision::Skip("restarted game"));
        let past = LivePlay { human_sides: 1, game_no: 2, ..base.clone() };
        assert_eq!(decide(&ctx(1, 0), 0, &past), Decision::Skip("past the last game of the series"));
        let unknown = LivePlay { human_sides: -1, ..base };
        assert!(matches!(decide(&ctx(1, 0), 0, &unknown), Decision::Post { game_seq: 1, .. }), "-1 (unknown) is posted");
    }

    #[test]
    fn classify_follows_the_backend_contract() {
        let ok = |s: u16, b: &str| -> crate::platform::Result<HttpResponse> { Ok(HttpResponse { status: s, body: b.into() }) };
        for status in ["live", "confirmed", "disputed", "duplicate", "ignored", "dropped"] {
            assert_eq!(classify(&ok(200, &format!("{{\"ok\":true,\"status\":\"{status}\"}}"))), Sent::Done, "{status} is final");
        }
        for s in [400, 403, 404, 409, 413] {
            assert!(matches!(classify(&ok(s, "{\"ok\":false,\"error\":\"x\"}")), Sent::Drop(_)), "{s}");
        }
        assert!(matches!(classify(&ok(401, "")), Sent::Stop(_)));
        for s in [429, 500, 502, 503] {
            assert_eq!(classify(&ok(s, "")), Sent::Retry, "{s}");
        }
        let down: crate::platform::Result<HttpResponse> = Err(crate::platform::Error::PlainIo(std::io::Error::new(std::io::ErrorKind::NotConnected, "x")));
        assert_eq!(classify(&down), Sent::Retry);
    }

    #[test]
    fn posts_new_plays_in_order_and_saves_the_cursor() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &(line(1, 1, 1, 3) + &line(2, 1, 1, 3)));
        let http = Script::new(vec![]);
        let r = poster.tick(&http, "https://api.test", "tok", 0);
        assert_eq!(r.posted, 2);
        let posts = http.posts.lock().unwrap();
        assert_eq!(posts.iter().map(|p| p["play"]["seq"].as_u64().unwrap()).collect::<Vec<_>>(), vec![1, 2]);
        assert!(poster.caught_up());
        let saved = Cursor::load(&state.path().join(format!("{}.cursor.json", ctx(3, 0).match_id))).unwrap();
        assert_eq!(saved.done.get("20260923-100000-1.plays.jsonl").copied(), Some((line(1, 1, 1, 3).len() + line(2, 1, 1, 3).len()) as u64));
    }

    #[test]
    fn transport_failure_keeps_the_play_and_backs_off() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &(line(1, 1, 1, 3) + &line(2, 1, 1, 3)));
        let http = Script::new(vec![None, Some((503, "")), None]);
        assert!(poster.tick(&http, "https://api.test", "tok", 0).retrying);
        assert_eq!(poster.tick(&http, "https://api.test", "tok", 500).posted, 0, "still backing off: nothing sent");
        assert_eq!(http.posts.lock().unwrap().len(), 1);
        assert!(poster.tick(&http, "https://api.test", "tok", 2_000).retrying);   // 503
        assert!(poster.tick(&http, "https://api.test", "tok", 10_000).retrying);  // down again
        let r = poster.tick(&http, "https://api.test", "tok", 60_000);            // recovers
        assert_eq!(r.posted, 2);
        let seqs: Vec<u64> = http.posts.lock().unwrap().iter().map(|p| p["play"]["seq"].as_u64().unwrap()).collect();
        assert_eq!(seqs, vec![1, 1, 1, 1, 2], "the same play is resent until it lands, then the next");
    }

    #[test]
    fn backoff_never_exceeds_thirty_seconds() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &line(1, 1, 1, 3));
        let http = Script::new(vec![None; 20]);
        let mut now = 0u64;
        for _ in 0..10 {
            poster.tick(&http, "https://api.test", "tok", now);
            now += 30_000;
        }
        assert_eq!(http.posts.lock().unwrap().len(), 10, "one attempt every 30 s at worst");
    }

    #[test]
    fn a_refused_play_is_dropped_and_the_next_one_sent() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &(line(1, 1, 1, 3) + &line(2, 1, 1, 3)));
        let http = Script::new(vec![Some((409, "{\"ok\":false,\"error\":\"over\"}"))]);
        let r = poster.tick(&http, "https://api.test", "tok", 0);
        assert_eq!((r.dropped, r.posted), (1, 1));
    }

    #[test]
    fn unauthorized_stops_the_poster() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &(line(1, 1, 1, 3) + &line(2, 1, 1, 3)));
        let http = Script::new(vec![Some((401, ""))]);
        assert!(poster.tick(&http, "https://api.test", "tok", 0).stopped.is_some());
        assert!(poster.tick(&http, "https://api.test", "tok", 60_000).stopped.is_some());
        assert_eq!(http.posts.lock().unwrap().len(), 1, "nothing more after a 401");
    }

    #[test]
    fn restarted_attempt_is_not_posted() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &line(1, 1, 1, 3));
        live_append(user.path(), "20260923-100500-2.plays.jsonl", &(line(1, 1, 2, 3) + &line(2, 1, 2, 3)));
        let http = Script::new(vec![]);
        let r = poster.tick(&http, "https://api.test", "tok", 0);
        assert_eq!((r.posted, r.skipped), (1, 2));
    }

    #[test]
    fn files_keep_the_game_base_they_were_first_seen_with() {
        let (user, state) = setup();
        let mut poster = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &line(1, 1, 1, 3));
        let http = Script::new(vec![None]);
        poster.tick(&http, "https://api.test", "tok", 0); // file seen with base 0, the post fails
        // Dolphin relaunched after game 1 was recorded; its new process numbers games from 1 again.
        poster.set_games_before(1);
        live_append(user.path(), "20260923-101000-1.plays.jsonl", &line(1, 1, 1, 3));
        poster.tick(&http, "https://api.test", "tok", 60_000);
        let seqs: Vec<u64> = http.posts.lock().unwrap().iter().map(|p| p["game_seq"].as_u64().unwrap()).collect();
        assert_eq!(seqs, vec![1, 1, 2], "the old file stays game 1; the relaunched process's game 1 is game 2");
    }

    #[test]
    fn start_resumes_a_saved_cursor_for_the_same_match_only() {
        let (user, state) = setup();
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &line(1, 1, 1, 3));
        {
            let mut p = LivePoster::start(ctx(3, 0), user.path(), state.path());
            p.tick(&Script::new(vec![]), "https://api.test", "tok", 0);
        }
        // The launcher restarts: the same match resumes where it was.
        let mut again = LivePoster::start(ctx(3, 0), user.path(), state.path());
        live_append(user.path(), "20260923-100000-1.plays.jsonl", &line(2, 1, 1, 3));
        let http = Script::new(vec![]);
        again.tick(&http, "https://api.test", "tok", 0);
        assert_eq!(http.posts.lock().unwrap().iter().map(|p| p["play"]["seq"].as_u64().unwrap()).collect::<Vec<_>>(), vec![2]);
    }
```

Note: `Cursor::begin` takes the baseline when the poster starts, which is before these tests write their session files. That is why the files count as this match's.

- [ ] **Step 2: Run.** `cargo test -p reborn-core live_plays`. Expected: the new tests FAIL (they don't compile yet).

- [ ] **Step 3: Implement.** Append to `live_plays.rs`:

```rust
#[derive(Debug, Clone, PartialEq)]
pub struct MatchCtx {
    pub match_id: String,
    pub best_of: u8,
    /// Games of this match already recorded by the server when the current Dolphin process started.
    pub games_before: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    Post { game_seq: u32, body: Vec<u8> },
    Skip(&'static str),
}

/// Whether a play goes out, and as which game of the series.
pub fn decide(ctx: &MatchCtx, game_base: u32, play: &LivePlay) -> Decision {
    if play.human_sides == 0 {
        return Decision::Skip("no human in control");
    }
    // Both PCs restart together, but the first try's plays are already on the feed under the same seqs;
    // the final capture is the record for a restarted game.
    if play.attempt > 1 {
        return Decision::Skip("restarted game");
    }
    let game_seq = game_base + play.game_no;
    if game_seq < 1 || game_seq > ctx.best_of as u32 {
        return Decision::Skip("past the last game of the series");
    }
    let body = serde_json::json!({ "match_id": ctx.match_id, "game_seq": game_seq, "play": play.raw });
    let body = serde_json::to_vec(&body).unwrap_or_default();
    if body.len() > MAX_LINE_BYTES {
        return Decision::Skip("play over 16 KB");
    }
    Decision::Post { game_seq, body }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Sent {
    Done,
    Drop(String),
    Retry,
    Stop(String),
}

/// Any 2xx is final -- `dropped` included: the server lost it and a resend cannot recover it (backend
/// README). 429 / 5xx / no connection: keep it and send it again. Any other 4xx: the server refused that
/// play; move on. 401: this device is signed out; stop.
pub fn classify(reply: &crate::platform::Result<crate::net::HttpResponse>) -> Sent {
    match reply {
        Err(_) => Sent::Retry,
        Ok(r) if (200..300).contains(&r.status) => Sent::Done,
        Ok(r) if r.status == 401 => Sent::Stop("signed out".into()),
        Ok(r) if r.status == 429 || r.status >= 500 => Sent::Retry,
        Ok(r) => Sent::Drop(format!("{} {}", r.status, r.body.chars().take(120).collect::<String>())),
    }
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct TickReport {
    pub posted: u32,
    pub skipped: u32,
    pub dropped: u32,
    pub retrying: bool,
    pub stopped: Option<String>,
}

pub struct LivePoster {
    ctx: MatchCtx,
    live: PathBuf,
    cursor_path: PathBuf,
    cursor: Cursor,
    fails: u32,
    not_before_ms: u64,
    stopped: Option<String>,
}

/// One tick sends at most this many plays, so a long backlog never holds the loop.
const PER_TICK: u32 = 20;

impl LivePoster {
    pub fn start(ctx: MatchCtx, user_dir: &Path, state_dir: &Path) -> LivePoster {
        let live = live_dir(user_dir);
        let cursor_path = state_dir.join(format!("{}.cursor.json", ctx.match_id));
        let cursor = Cursor::load(&cursor_path)
            .filter(|c| c.match_id == ctx.match_id)
            .unwrap_or_else(|| Cursor::begin(&ctx.match_id, &live));
        LivePoster { ctx, live, cursor_path, cursor, fails: 0, not_before_ms: 0, stopped: None }
    }

    pub fn set_games_before(&mut self, games_before: u32) {
        self.ctx.games_before = games_before;
    }

    pub fn caught_up(&self) -> bool {
        matches!(self.cursor.next(&self.live), Next::Nothing)
    }

    fn step_past(&mut self, file: &str, end: u64) {
        self.cursor.advance(file, end);
        let _ = self.cursor.save(&self.cursor_path);
    }

    pub fn tick(&mut self, http: &dyn crate::net::Http, origin: &str, token: &str, now_ms: u64) -> TickReport {
        let mut report = TickReport { stopped: self.stopped.clone(), ..Default::default() };
        if self.stopped.is_some() || now_ms < self.not_before_ms {
            report.retrying = self.fails > 0 && self.stopped.is_none();
            return report;
        }
        let url = format!("{}/v1/live/plays", origin.trim_end_matches('/'));
        for _ in 0..PER_TICK {
            let play = match self.cursor.next(&self.live) {
                Next::Nothing => break,
                Next::Skip { file, end, .. } => {
                    report.skipped += 1;
                    self.step_past(&file, end);
                    continue;
                }
                Next::Play(p) => p,
            };
            let base = *self.cursor.game_base.entry(play.file.clone()).or_insert(self.ctx.games_before);
            let body = match decide(&self.ctx, base, &play) {
                Decision::Skip(_) => {
                    report.skipped += 1;
                    self.step_past(&play.file, play.end);
                    continue;
                }
                Decision::Post { body, .. } => body,
            };
            match classify(&http.post_json(&url, &body, Some(token))) {
                Sent::Done => {
                    report.posted += 1;
                    self.fails = 0;
                    self.step_past(&play.file, play.end);
                }
                Sent::Drop(_) => {
                    report.dropped += 1;
                    self.fails = 0;
                    self.step_past(&play.file, play.end);
                }
                Sent::Retry => {
                    self.fails += 1;
                    // 1 s, 2 s, 4 s ... capped at 30 s.
                    self.not_before_ms = now_ms + (1000u64 << (self.fails - 1).min(5)).min(30_000);
                    let _ = self.cursor.save(&self.cursor_path); // keep the game_base just recorded
                    report.retrying = true;
                    break;
                }
                Sent::Stop(why) => {
                    self.stopped = Some(why.clone());
                    report.stopped = Some(why);
                    break;
                }
            }
        }
        report
    }
}
```

- [ ] **Step 4: Run.** `cargo test -p reborn-core live_plays`. Expected: all 21 PASS. Then run `cargo test -p reborn-core`. Expected: all pass. If `backoff_never_exceeds_thirty_seconds` counts differently because of the exact millisecond boundaries, adjust only the *timestamps* in the test, never the 30 s cap.

- [ ] **Step 5: Commit.**

```bash
git add crates/reborn-core/src/live_plays.rs
git commit -m "Live plays: post each play to the live feed, resend on failure, never retry a final answer

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Launcher — run the poster during a matchmaking match

**Repo:** launcher worktree, branch `feat/play-by-play-launcher`.

**Files:**
- Modify:
  - `crates/reborn-core/src/live_plays.rs`: add `match_ctx`, a pure helper
  - `crates/reborn-ui/src/dolphin_settings.rs`: the NetPlay session remembers its Dolphin user dir; add `netplay_user_dir()`
  - `crates/reborn-ui/src/online_mm.rs`: the `live_plays_loop` thread, started from `start()`
- Test:
  - `live_plays.rs` `mod tests` (for `match_ctx`)
  - The existing source-scan tests in `reborn-ui` must stay green

**Interfaces:**
- Consumes: `matchmaking::MatchView` (fields `id: String`, `status: String`, `best_of: u8`, `series: Vec<u8>`; read the struct at `crates/reborn-core/src/matchmaking.rs:136` and use its real field names). Task 5's `LivePoster`, `MatchCtx`.
- Produces:
  - `pub fn match_ctx(m: &MatchView) -> Option<MatchCtx>`: `Some` only while `m.status == "running"`, with `games_before = series.iter().map(|w| *w as u32).sum()`.
  - `dolphin_settings::netplay_user_dir() -> Option<PathBuf>`: the user dir of the NetPlay Dolphin that is running now, or `None`.

- [ ] **Step 1: Write the failing test.** Add to `live_plays.rs` `mod tests`. Build a `MatchView` the way `matchmaking.rs`'s own tests do (a `Default` or a fixture parse under `tests/fixtures/mm/`):

```rust
    #[test]
    fn match_ctx_only_while_running_and_counts_recorded_games() {
        let mut m = crate::matchmaking::MatchView::default(); // or the fixture parse matchmaking.rs's tests use
        m.id = "3f1c0f3e-0000-4000-8000-000000000001".into();
        m.best_of = 3;
        m.series = vec![1, 0];
        m.status = "running".into();
        assert_eq!(match_ctx(&m), Some(MatchCtx { match_id: m.id.clone(), best_of: 3, games_before: 1 }));
        for s in ["pairing", "lobby", "complete", "held", "void", "abandoned"] {
            m.status = s.into();
            assert_eq!(match_ctx(&m), None, "{s}");
        }
    }
```

- [ ] **Step 2: Run.** `cargo test -p reborn-core live_plays`. Expected: FAIL (`match_ctx` does not exist yet).

- [ ] **Step 3: Implement.**

In `live_plays.rs`:

```rust
/// The live feed runs only while the server says the match is being played.
pub fn match_ctx(m: &crate::matchmaking::MatchView) -> Option<MatchCtx> {
    (m.status == "running").then(|| MatchCtx {
        match_id: m.id.clone(),
        best_of: m.best_of,
        games_before: m.series.iter().map(|w| *w as u32).sum(),
    })
}
```

In `dolphin_settings.rs`:
- Add `user_dir: Option<std::path::PathBuf>` to the `NetplaySession` struct (next to `path`, `active`, `sequence`, …).
- Set it in `netplay_open` where `let user_dir=user.to_path_buf();` is computed (about line 399), in the same place the session is stored into `NETPLAY`.
- Add:

```rust
/// The Dolphin user folder of the NetPlay game running right now, so the live feed can read its play lines.
pub fn netplay_user_dir() -> Option<std::path::PathBuf> {
    let s = NETPLAY.lock().ok()?;
    let s = s.as_ref()?;
    if s.active { s.user_dir.clone() } else { None }
}
```

Keep the file's existing formatting style for the struct field. The file is written densely; don't reformat code you aren't changing.

In `online_mm.rs`, `start()` spawns a third thread after `reborn-mm-relay`:

```rust
    std::thread::Builder::new()
        .name("reborn-live-plays".into())
        .spawn(move || live_plays_loop(platform))
        .ok();
```

Clone `platform` for the earlier `run` thread if the move needs it. Then add:

```rust
// ------------------------------------------------------------------------------------------------
// The live feed: every play of a running match, posted as Dolphin writes it. `live_plays` decides; this
// only feeds it the match, the Dolphin folder and the token, once a second.
// ------------------------------------------------------------------------------------------------

/// After the match leaves "running", keep sending what is already written for this long, then stop.
const LIVE_FLUSH_MS: u64 = 120_000;

fn live_plays_loop(platform: Platform) {
    let state_dir = match platform.data_dir(reborn_core::platform::DataDir::Cache) {
        Ok(d) => d.join("live"),
        Err(_) => return,
    };
    let http = crate::http_client();
    let mut current: Option<(String, reborn_core::live_plays::LivePoster)> = None;
    let mut ended_at: Option<u64> = None;
    loop {
        std::thread::sleep(Duration::from_secs(1));
        let now = now_ms();
        let matched = lock(&STATE).snapshot.as_ref().and_then(|s| s.matched.clone());
        let ctx = matched.as_ref().and_then(reborn_core::live_plays::match_ctx);
        let user_dir = crate::dolphin_settings::netplay_user_dir();
        match (&ctx, &user_dir) {
            (Some(ctx), Some(user)) => {
                ended_at = None;
                if current.as_ref().map(|(id, _)| id != &ctx.match_id).unwrap_or(true) {
                    mm_log(&format!("live feed: streaming match {}", ctx.match_id));
                    current = Some((ctx.match_id.clone(), reborn_core::live_plays::LivePoster::start(ctx.clone(), user, &state_dir)));
                }
            }
            _ => {
                if current.is_none() {
                    continue;
                }
                let since = *ended_at.get_or_insert(now);
                if now.saturating_sub(since) > LIVE_FLUSH_MS || current.as_ref().is_some_and(|(_, p)| p.caught_up()) {
                    mm_log("live feed: match over, stopped");
                    current = None;
                    ended_at = None;
                    continue;
                }
            }
        }
        let Some((_, poster)) = current.as_mut() else { continue };
        // Most seconds of a game have no new play: stop at the cheap size check, before touching the
        // credential vault or the network.
        if poster.caught_up() {
            continue;
        }
        let (Ok(Some(token)), Ok(origin)) = (reborn_core::identity::token(&platform), reborn_core::identity::origin(&platform)) else { continue };
        let r = poster.tick(http.as_ref(), &origin, &token, now);
        if r.posted + r.dropped + r.skipped > 0 || r.stopped.is_some() {
            mm_log(&format!("live feed: posted {} dropped {} skipped {}{}", r.posted, r.dropped, r.skipped, r.stopped.map(|s| format!(" STOPPED ({s})")).unwrap_or_default()));
        }
    }
}
```

Adapt these to what exists on this branch:
- `platform.data_dir(DataDir::Cache)`: use whatever this crate uses to resolve a `DataDir` (grep `DataDir::StatsQueue` for a caller).
- `crate::http_client()`: its real return type (`Box<dyn Http>`, `Arc<…>`, or a concrete `UreqHttp`).
- `identity::token` / `identity::origin`: their real `Result` / `Option` shapes.
- `now_ms()`: add a two-line helper using `SystemTime::now().duration_since(UNIX_EPOCH)` if the file has none.

Keep the logic exactly as written:
- Start a poster when the match is running and a NetPlay Dolphin runs.
- One poster per match_id.
- Keep flushing up to 120 s after it ends, or stop once caught up.
- Tick once a second.
- Log a line only when something happened.
- Never log the token.

Relaunch mid-series: when `ctx.match_id` is unchanged but Dolphin relaunched, call `poster.set_games_before(ctx.games_before)` on every tick where `ctx` is `Some`. Files already seen keep their recorded base (Task 5 test `files_keep_the_game_base_they_were_first_seen_with`), and new files use the current value.

- [ ] **Step 4: Run.** `cargo test --workspace`. Expected: all pass, including the source-scanning tests in `reborn-ui/src/main.rs`. If one of them pins the list of threads or `netplay_open`'s body, update that pin to include the new code, and state which pin changed in the commit message. `cargo build -p reborn-ui`. Expected: it builds.

- [ ] **Step 5: Run the checks.**
  - `node Tools/check-page-call-args.mjs` and the rest of `Tools/check-*.mjs`, or `pwsh Tools/test-all.ps1` if that is the branch's way.
  - Expected: all pass. No UI file changed in this task.

- [ ] **Step 6: Commit.**

```bash
git add crates/reborn-core/src/live_plays.rs crates/reborn-ui/src/dolphin_settings.rs crates/reborn-ui/src/online_mm.rs
git commit -m "Matchmaking: stream every play of a running match to the live feed

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: End-to-end check on the harness, with no real match

**Repo:** launcher worktree. No commit unless a bug is found. If one is, fix it test-first in the task that owns it.

This checks the three repos together without two PCs. Use the Task 1 Dolphin build and the Task 2 backend, run locally against the test Postgres on 54329.

- [ ] **Step 1:** Start the backend locally from `reborn-backend-pbp`:
  - `DATABASE_URL` points at the test Postgres and `MM_ENABLED=1`.
  - Use the port from its README.
  - Create one player plus a device token, and one `match` row with `status='running'`, `best_of=3`, and that player in `seat0_player`. Copy the SQL from `test/live_ingest.test.js`'s setup.
- [ ] **Step 2:** Replay a real game into a Live folder:
  - Take the 44 plays of `g4-vikings-bengals.json` and add `"game_no":1,"attempt":1` to each.
  - Write them one line per 200 ms into `<tempdir>\User\GameStats\Live\20260923-120000-1.plays.jsonl`.
- [ ] **Step 3:** Run a throwaway `cargo test -- --ignored` test in `live_plays.rs`, or an example binary. It drives `LivePoster` with the real `UreqHttp` against `http://127.0.0.1:<port>`, using that token and match, ticking every 250 ms for 20 s.
- [ ] **Step 4:** Check the results:
  - `GET /v1/live/<match>` lists 44 plays for game 1, in seq order, each `status:"live"`, with situation texts.
  - Stop the backend for 5 s in the middle of the replay: nothing is lost and the order holds.
  - The cursor file under the temp state dir ends at the file's length.
- [ ] **Step 5:** Record the result (plays posted, retries seen, final snapshot count) in the task report. Delete the `--ignored` test or example unless it is worth keeping as `#[ignore]` with a comment explaining how to run it.

---

## Out of this plan

| Item | Where it goes |
|---|---|
| "Live now" list, the live page inside the launcher (CSP `connect-src`/`frame-src` for the backend origin), game/box-score view in the Stats page | Plan 4, with the live page it opens and a backend "matches in progress" endpoint |
| A Rematch game number from the server (instead of `games_before` + `game_no`) | Later, only if two-PC testing shows the two launchers disagree |
| Streaming a restarted attempt | Not planned: the final capture is the record for a restarted game |
| Releasing: new runtime with the Task 1 Dolphin, launcher beta built on `release/3.0.24` + matchmaking + this branch, backend deploy | Separate, explicitly approved steps |
