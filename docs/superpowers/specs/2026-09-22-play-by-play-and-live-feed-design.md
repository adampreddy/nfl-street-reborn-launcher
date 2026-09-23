# Play-by-play stats and live feed — design

Date: 2026-09-22. Status: approved in conversation section by section; this document awaits Adam's review.
Builds on `2026-09-08-reborn-dolphin-and-stats-pipeline-design.md` (Reborn Dolphin captures, the launcher sends,
the Railway backend owns identity and results). Nothing here reverses a decision recorded there.

## 1. Goal

Record every play of every NFL Street Reborn game at ESPN level, verify it against the game's own numbers,
broadcast online matches live, and build per-user career stats from the same records.

- **Primary audience:** online matchmaking. Always 1v1, so each team belongs to exactly one Discord user.
- **Main view:** the game page, a play-by-play grouped by drive plus the box score.
- **Stats over time:** career and season stats per user, broken down by the NFL players they used, built from the same plays.
- **Live:** the play-by-play and score update during the match. People watch it three ways:
  - a web page, which doubles as an OBS overlay
  - the same page inside the launcher
  - a Discord bot that posts to a channel

What was established before this spec:

- **Box score flip (fixed).** The "stats reversed" bug was the launcher's Stats page filtering players by `side` as if it were a `teams[]` index. Fixed on launcher `main` as `aa42669`; the capture data was correct all along.
- **Feasibility spike (2026-09-22) and its results.**
  - **Method:** a probe that only reads memory captured a full human game (Falcons 38 – Giants 12, 42 plays).
  - **Result:** its per-play stat changes add up to the game's own final per-player stats on **43/43** lines.
  - **Where to look:** evidence, addresses and decoders are in Appendix A. The memory note `project_nflstreet2_play_by_play_spike` has the full notes.

## 2. Scope and milestones

**Milestone 1: live capture, transport, storage, verification**
1. `NflsPlayTracker` in Reborn Dolphin (read-only).
2. Launcher: streams plays live; the final capture carries the plays.
3. Backend: `play` and `player_game_stat` storage, the live ingest and stream endpoints, the self-check rules, and attribution to users.

**Milestone 2: live viewing**

4. Live / game web page, with an overlay mode.
5. Launcher "Live now" list, which opens the same page inside the launcher.
6. Discord bot: match start, big plays, final score, and one thread per match carrying every play.

**Milestone 3: stats over time**

7. Career and season stats per user, per NFL player used, plus leaderboards. Shown in the launcher and on the web.

**Reverse-engineering workstream (runs alongside M1–M2, mostly on the automated test harness)**
- RE-1: confirm that a Dolphin HLE hook of type Start (call host code, then run the guest function unchanged) works in the Reborn Dolphin build. This is the plan's first task.
- RE-2: the first-down marker, giving down & distance.
- RE-3: yard-line mapping on all 20 fields, including the imported S1 fields.
- RE-4: team names and each player's stable roster person-ID, readable at kickoff.
- RE-5: confirm the probable codes: target on an incompletion (`0x15` actor, `0x24`, `rdcg`), passes defended (`dpdg`), assisted tackles (`aslg`), yards after contact (`hyug`), broken tackles (`tbug`), `asog`, `0x21`, and style / GameBreaker per play.

**Out of scope**
- The league-site rebuild. It will read from the backend later.
- Live broadcast of offline games. They are still recorded and sent at game end.
- Anything that writes game memory.

## 3. The play record

The rule: **store the raw data and derive everything else from it.** Summaries are rebuilt on the backend by a versioned decoder, so decoding improvements apply to old games without replaying them.

A play record (one JSON line locally, one row on the backend) has these parts.

**Identity**
- `schema` = `nsr.play.v1`
- `match_id`: the matchmaking match, or a local session ID for offline games
- `seq`, starting at 1
- `t_ms`, measured from kickoff

**Situation**
- `offense`: 0 or 1, in `teams[]` order
- `down`: 1–4, or null on a conversion try
- `conversion`: bool
- `snap`: the raw `{x, z}` spot
- `field_id`
- `yard_line` and `distance`: null until RE-2 and RE-3 land
- `score_before`: `[a, b]`

**Raw events** (`events[]`), in game order: `{code, sub, actor, other, x, z, t}`.
- Players are stored by **DIGP**, the game's per-game player key. Handles are resolved at the moment the event arrives, because the entity array reorders on a change of possession.
- Unknown codes are kept as they are.

**Raw stat changes** (`stat_changes[]`): `{who: DIGP | team 0/1, field: "ayag", before, after}`.
- These are exact values read from the game: no estimated yards and no derived increments.

**Summary** (`summary`), derived by the decoder:
- Play kind: pass / run / sack / interception / fumble / conversion / other.
- Roles: passer, target, receiver, rusher, laterals, tacklers, defenders, fumble forced / recovered.
- `yards` and `result`: first down / TD / turnover / safety / conversion good.
- `score_after`, a one-line `text`, and `decoder_version`.

**Game end**, added to the final capture:
- Full stat lines for every player and both teams, read from the game.
- The Game Stats screen totals and score, captured as today.
- `plays[]`.
- An explicit `team_index` on every player. This is the item deferred from the flip fix.

Existing capture fields keep their meaning, so current consumers don't break. Top-level `style[]` stays in side order and is documented as such.

**Identity map**, read once at kickoff:
- DIGP → name, team, and roster person-ID (RE-4).
- The existing seat → team link gives each team's Discord user.

**Size:** about 1–2 KB per play, so 50–100 KB per game.

## 4. Capture: `NflsPlayTracker` (Reborn Dolphin)

- **Read-only, like `NflsPlayHide` and `NflsStatTracker`.** It never writes emulated memory. Determinism and netplay sync are untouched.
- **Primary mechanism: HLE Start hooks.** Each one runs host code at the guest function's entry and then lets it run unchanged.

  | Guest function | Registers at entry | Yields |
  |---|---|---|
  | `0x800B1508` event commit (or its dispatch `0x800D6F3C`, r3 = event) | event in the per-play pool | live events |
  | `0x8017C1F0` play-stat commit (entry and return) | r3 = play result | play boundaries |
  | `0x8017937C` player stat add | r3 handle, r4 field 4CC, r5 **delta** | exact per-player changes |
  | `0x80179430` team stat add | r3 team, r4 field, r5 delta | down, conversions, first downs, possession |

- **Backup mechanism: polling** of the event pool and the stat journal (Appendix A), sampled once a play has settled.
  - It runs alongside the hooks as a cross-check. A disagreement flags the play.
  - If RE-1 fails, polling becomes the primary mechanism, and a play is read only once its journal count is stable and the event list has cleared. The spike showed that pairing a journal to a play by timing alone is fragile.
- **At kickoff:** the identity map (§3).
- **At game end:** full stat lines for players and teams, plus today's Game Stats and Player-of-the-Game reads.
- **Output:**
  - `User\GameStats\Live\<match>.plays.jsonl`: one line appended and flushed per play.
  - The final capture in `User\GameStats\Online|Offline`, as today, extended as described in §3.
- **Safety:**
  - Every pointer and count is range-checked.
  - Any anomaly disables the play tracker for the session and logs why. The game is never affected.
- **Cost:** a few hundred small reads per play.
- **Tests:** the decoder is plain C++ with no Dolphin dependencies. It is unit-tested against the recorded-game corpus (§7).

## 5. Transport and backend

**Launcher**
- While Dolphin runs, watch `Live\*.plays.jsonl` and POST each new play immediately with the device token.
- On failure, queue on disk and resend in order. Never drop plays.
- Online matches carry the matchmaking `match_id` the launcher already holds. Offline games are not streamed; their plays travel in the final capture.
- **Capture hash:** the canonical hash gains the plays, with timestamps excluded, so both clients' copies of an online game must be identical. The launcher (`wire_hash_of`) and the backend (`canonical.js`) change together. The league-site PHP recipe is left alone; its rebuild will adopt the new recipe.

**Backend (Node / Postgres on Railway)**

New tables:
- `play`
  - Keys and situation: `match_id`, `game_id` (null while live), `seq`, `offense`, `down`, `conversion`
  - Raw data: `snap` jsonb, `events` jsonb, `stat_changes` jsonb
  - Derived: `summary` jsonb, `decoder_version`
  - Provenance and state: `submitted_by[]`, `status` (`live`, `confirmed`, `disputed`, `final`)
  - Unique on (`match_id`, `seq`)
- `player_game_stat`: `game_id`, `digp`, `person_id`, `name`, `team_index`, `player_id` (the Discord user, via the seat), `stats` jsonb.

Endpoints:
- `POST /v1/live/plays`
  - The first copy of a play is stored and published.
  - The second must match field for field (`events`, `stat_changes`); otherwise the play becomes `disputed`.
- `GET /v1/live/<match>/stream`: Server-Sent Events carrying the plays and a score/situation snapshot. Works in a browser, in an OBS browser source and in the launcher.
- `GET /v1/games/<id>` and `/v1/live/<match>`: the JSON behind the pages.

**At game end**, when the final captures arrive, the §7 rules run:
- **Pass:** the game is `accepted` and its plays become `final`.
- **Fail:** the game is `held`, the failed rules are listed, and it stays out of career stats until resolved.

**Attribution**
- Each `play.offense` and each defender maps through the seat → team link to a Discord user.
- Career keys are (user, roster person-ID), never the per-game DIGP.

## 6. Views

**Live / game page** (`/live/<match>`, served by the backend)
- **Header:** teams, the users playing them (Discord names and avatars), score, and situation, e.g. "3rd down, Falcons ball". It gains "& 7 at NYG 35" once RE-2 and RE-3 land.
- **Play-by-play:** newest first while live, grouped by possession. Scoring plays and turnovers are highlighted; disputed plays carry a marker.
- **Box score tab:** updates live.
- **Overlay mode** (`?overlay=1`): a transparent scorebug plus the last play, for OBS.
- **After the game** the same URL is the permanent game page: drive summaries (plays, yards, result), the full log and the final box score.

**Launcher**
- The Stats page gets a "Live now" list of online matches in progress. Opening one shows the same page inside the launcher.
- Game details link to the permanent page.

**Discord bot**
- In a configured channel it posts:
  - match start: users, teams, and a link to the live page
  - touchdowns, turnovers, and plays of 20+ yards
  - the final score, with a note if the game was held
- It opens one thread per match, where every play is posted.

**Career** (M3): per-user and per-player totals and leaderboards, from `player_game_stat` rows of accepted games only.

## 6a. Conversion tries never count toward stats (Adam, 2026-09-23)

A conversion try (1-point from 5 yards, 2-point from 10) counts for the SCORE only. Every stat aggregate — box score,
game page, career and season totals, leaderboards — excludes all player and team stat changes from conversion plays
(`summary.kind == "conversion"`). The play record still stores them raw and they still appear in the play-by-play, so
R1 (which compares against the game's own totals, which DO include them) keeps checking the capture itself. Our box
score can therefore differ from NFL Street's own end-of-game screen by exactly the conversion stats; that is intended.

## 6b. Stat catalogue requested by Adam (2026-09-23)

Computed in the backend/views from recorded plays (conversion plays excluded per §6a):
- **Exact now:** yards after catch (`cycg` per catch), QB pass-YAC (sum over his completions), air yards (pass yds − YAC),
  yards per carry, longest rush/catch/pass (`Nlug`/`Lrcg`/`Nlag`; season = max), completion %, YPA, TD%, INT%,
  **RTG** (NFL passer rating: four components each clamped to [0, 2.375], ((a+b+c+d)/6)·100; a=(Cmp/Att−0.3)·5,
  b=(Yds/Att−3)·0.25, c=TD/Att·20, d=2.375−INT/Att·25).
- **Pending one video-verified session:** broken tackles (`tbug`), yards after contact (`hyug`), pass
  breakups/deflections (actor of the incompletion event 0x15 when on defence), targets (completions + INTs + 0x15 actor
  when on offence; the pass event carries no intended receiver, so untouched incompletions have no target).
- **Street QBR (staged):** EPA per play from a Street-specific expected-points model (down, distance, yard line from the
  per-field first-down lines — RE-2b) fitted on recorded games; credit split QB/receiver by air yards vs YAC and
  pressure; garbage-time down-weighting by score margin; opponent adjustment by league defensive strength; logistic
  scaling to 0–100 (50 = average). Meaningful after ~100+ recorded games; RTG is exact from day one.
- **Public "How yards work" page** (published once the pending stats are verified): yards are the game's own numbers,
  from line of scrimmage to where the carrier is stopped; passing = receiving yards on the catch incl. YAC; air yards =
  pass yds − YAC; returns from the change of possession; conversion tries never count; pitches credit the game's rusher.

## 6c. Views, revised (Adam, 2026-09-23) — supersedes §6's live page, overlay and Discord bullets

**Dropped:** the OBS overlay mode (`?overlay=1`).

**Broadcast scope:** every running online matchmaking match, ranked and casual.

**Backend (plan 4a)**
- A public list of matches in progress. It includes each player's Discord name and avatar URL, the teams, the score and the game number. It never includes `host_code`.
- The live snapshot and stream carry player names, team names, a running score and, once a game is recorded, its `game_id`.
- Drive summaries: plays, yards and result per possession. Final values come only from `verified` games; live drives are provisional.
- A web game page at `/live/<match>`, served by the backend as plain HTML/JS with a strict CSP.
  - During the match: a scoreboard, down & distance, play-by-play (newest first, disputed plays marked), and box score and drives tabs.
  - After the game, the same URL is the permanent game page.

**Discord (plan 4b): a new, separate bot**, with its own app, token and repo, not the bug bot and not the backend.
- One embed per match in a configured channel. It is edited as plays land, at most about once every 2 s.
- Buttons: Back, Next, Live, Box score, Drives, Full game (the web page). A button press answers with a private (ephemeral) view for the presser, so the shared message never changes because of one viewer.
- At the final whistle the embed becomes the final score, with a note if the game is held.

**Launcher (plan 4c)**
- A "Live now" list on the Online page.
- A native match view (plays, box score, drives) drawn like the Stats page, with its data fetched through Rust commands, so the launcher CSP stays closed.
- "Watch on web" opens the web page in the browser. `open_website` must allow the API origin's `/live/` path.

## 6d. What the build settled differently from §5 (2026-09-23)
- **Plays stay outside the capture wire hash.** The backend compares plays with its own `playsHash` (R4), which leaves out `t_ms`, `session`, `game_no` and `attempt`. It keeps `summary`.
- **Live transport:** any 2xx answer is final, `dropped` included. Transport failures, 429 and 5xx are resent in order. Any other 4xx drops that one play. A 401 stops the feed only when the body is the server's own `ok:false`.
- **Game numbering:** each play line carries `game_no` and `attempt`. A session with no human play uses up neither. The launcher maps `game_no` to the match's `game_seq` per Dolphin process, and a restarted attempt is not streamed.
- **Result size:** the `/v1/results` body limit is 4 MB, so a capture can carry a long game's plays.
- **Deliberately not built:** a failed check does not hold the game (it withdraws only the box score), and `play.status` never becomes `final`.

## 7. Correctness

Every rule runs in the backend on every game and in the plan's tests.

- **R1 — add up.** For every player and team stat, the sum of the play-level changes equals the final stat line read from the game.
- **R2 — score.** The score after each play (TD 6, conversion as recorded, safety 2) matches the game's scoreboard, and the final score matches the Game Stats screen.
- **R3 — football logic.** Checks are:
  - The down goes 1 → 2 → 3 → 4 and resets only on a first down, turnover or score.
  - Possession changes only on an INT, a fumble lost, a turnover on downs, or after a score.
  - On a completion the passer's yards equal the receiver's yards.
  - Once RE-2 and RE-3 land: snap spot + yards gained = the next snap spot, barring a turnover or score.
- **R4 — two copies agree.** On online games, both clients' plays are identical.
- **Every code gets a status** (confirmed / probable / unknown) in a code table. Unknown codes are counted and reported, never silently dropped. A code becomes confirmed after it has been observed in several plays and checked against video.
- **Recorded-game corpus.** Each verified game (log plus expected output) becomes a test. The first entry is the Falcons–Giants spike game. Every decoder change must reproduce the whole corpus.
- **Test sessions for Adam, later:** 2–3 OBS-recorded situation games, plus one online game with a second player. Situations to cover:
  - safety, pick-six, fumble-return TD, a lateral TD, a strip-sack
  - a dropped pass and a pass broken up
  - a 4th-down turnover
  - 2-point conversions by run and by pass
  - a GameBreaker TD
  - a kick or punt, if Street 2 has one

## 8. Risks

- **The HLE Start hook may be unavailable or unreliable under the JIT (RE-1).**
  - Mitigation: settled-state polling, already proven by the spike.
- **Absolute addresses differ by build.**
  - All primary addresses are code addresses or SDA-relative (r13 = 0x803F22A0). They are identical in retail `main.dol` and the shipped `Start.dol`.
  - The heap addresses from older notes (the down byte `0x804AA3CF`, the carrier `0x811A1D3C`) are not used. The down byte read 0 on the current build.
- **Team names and person-IDs at kickoff are unknown (RE-4).**
  - Mitigation: the live page shows player names and "Team One / Team Two" until RE-4 lands; the final capture supplies team names.
- **The first-down marker may not exist in memory.**
  - Mitigation: derive the distance from the snap spot of the last first down plus the game's distance rule. Validate it with R3.

## Appendix A — measured facts (2026-09-22)

**SDA and event pool**
- r13 = `0x803F22A0`.
- Event pool:
  - `h = u32 0x803EAB18`
  - `pool = *(*(0x803A3A1C) + 4h)`
  - `pool+4` count (≤ 0x4A), `+8` element size (0x1C), `+0xC` listener count; events start at `pool + 0x10 + 4 * listeners`
- Event layout: `+0` actor handle, `+4` other handle, `+0xC/+0x10` f32 x/z (z = long axis, about 1 unit per yard), `+0x14` u16 code, `+0x16` sub, `+0x18` time.
- The pool is cleared about 0.8 s after the play ends.

**Handles and player identity**
- Handle = `flags | team<<8 | slot<<16`.
- Entity = `*(*0x803EA3F8) + (team * u16(root+8) + slot) * 0x14D8`.
- DIGP = `u16 entity+0xB5C`.
- Roster record = `entity+0x310 - 0xB0`, with names at `+0x37` / `+0x4C`.

**Stat journal**
- Location: `0x80361F88`, 96 entries × 16 bytes: `{u32 field, u32 DIGP-or-team, i32 before, u8 flag}`.
- Count at `0x803EB458`.
- Written at play commit (`0x8017C1F0`), and holds each stat once per play.

**Event codes**

| Status | Code | Meaning |
|---|---|---|
| Confirmed live | 0x03 | snap |
| Confirmed live | 0x04 | QB has ball |
| Confirmed live | 0x05 | pass |
| Confirmed live | 0x06 | catch (actor = receiver) |
| Confirmed live | 0x07 | lateral / pitch (actor → other) |
| Confirmed live | 0x08 | new ball carrier |
| Confirmed live | 0x12 | fumble forced (actor = forcer) |
| Confirmed live | 0x13 | fumble recovered |
| Confirmed live | 0x14 | interception (actor = interceptor, other = passer) |
| Confirmed live | 0x15 | incompletion (actor = the defender or intended receiver involved) |
| Confirmed live | 0x16 | ball in end zone / TD area |
| Confirmed live | 0x18 | ball crosses the line of scrimmage |
| Confirmed live | 0x1C | tackle / down (actor = carrier, other = tackler) |
| Confirmed live | 0x1E | loose ball |
| Confirmed live | 0x20 | contact |
| Confirmed live | 0x02 | play over |
| Unknown | 0x21 | fires on completions, not sacks |
| Unknown | 0x24, 0x26, 0x38–0x3D | not yet identified |

**Stat fields**

- **Seen live:**
  - Passing: `taag` att, `mcag` cmp, `ayag` yds, `dtag` TD, `niag` INT thrown, `asag` sacked, `Nlag` long
  - Rushing: `taug` car, `ayug` yds, `dtug` TD, `Nlug` long, `ufug` fumbles
  - Receiving: `accg` rec, `aycg` yds, `dtcg` TD, `Lrcg` long, `cycg` yards after catch, `p2cg` 2-pt catch
  - Defense: `atdg` tkl, `ltdg` TFL, `kslg` sacks, `nisg` INT, `fflg` FF, `rflg` FR, `yflg` fumble-return yds, `yisg` INT-return yds
- **Probable, need confirming:** `hyug`, `tbug`, `rdcg`, `asog`, `Rlsg`.
- **Team fields** (`..st`):
  - Plays by down: `l1st`/`p1st`/`r1st`/`y1st` (1st-down plays / passes / rushes / yards); `p2st`/`r2st`; `d3st`/`c3st`/`d4st`/`c4st`
  - First downs: `d1st`
  - 2-point tries: `a2st`/`c2st`
  - Team sacks and turnovers: `ksst`; `tsst`/`agst`/`atst`/`ipst`/`iDst`/`ufst`/`ffst`/`rfst`/`lfst`
  - Others seen but not named: `zbst`, `tust`, `tPst`, `hqst`, `pdst`, `iust`, `lbst`

**Game functions** (static RE)

| Address | What it is |
|---|---|
| `0x8017937C` | player stat add (r3 handle, r4 4CC, r5 delta) |
| `0x8022B580` | TDB add |
| `0x8022B414` | TDB get |
| `0x80179430` / `0x801794F0` | team stat add |
| `0x80179F2C` | per-play recorder (switches on event code) |
| `0x8017B83C` | kick-play recorder |
| `0x8017BD70` | team / down recorder |
| `0x800B15FC` | event allocator |
| `0x800B1508` | event commit |

**Spike artifacts** (preserved in `nflstreet2_clean\Stat Tracking\play-by-play-spike\`)
- `re/`: disassembly and notes
- `pbpwatch.py`: the probe
- `decode.py`, `report.py`: the decoders
- `G1.pbp.log`, `G1.capture.json`: the corpus game (human play)
- `P1.pbp.log`: the harness runs
- The human-readable report is on Adam's Desktop: `Falcons vs Giants - Play-by-Play (2026-09-22).txt`
