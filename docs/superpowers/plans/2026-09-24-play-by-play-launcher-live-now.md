# Launcher "Live now" and native match view (plan 4c of 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The launcher's Online page gets a "Live now" list of running online matches. Opening one shows a native match view: team logos and colours, both players, score, situation, plays, box score with portraits, and drives. A "Watch on web" button opens the web game page in the browser.

**Architecture:**
- All backend data goes through Rust commands. `reborn-core` gets a small typed client for `GET /v1/live` and `GET /v1/live/:id`, and `reborn-ui` exposes it as `live_matches` and `live_match`.
- The page polls:
  - the list every 5 s while the Online page is visible;
  - the match every 3 s while the match view is open.

  The backend caches both, so polling is cheap. No SSE in the launcher.
- Images (logos, portraits, Discord avatars) load directly from the backend origin and `cdn.discordapp.com`, which needs one narrow CSP `img-src` addition. `connect-src` stays closed.
- Rendering uses DOM building only (the existing `el()` helper), never `innerHTML`.

**Tech Stack:** Rust (reborn-core, reborn-ui/Tauri 2), plain JS pages in `crates/reborn-ui/ui/`, `net::Http` with `FakeHttp` for tests, the `Tools/check-*.mjs` scripts.

**Spec:** `docs/superpowers/specs/2026-09-22-play-by-play-and-live-feed-design.md` §6c (Launcher: "Live now" on the Online page; a native match view fed through Rust commands; "Watch on web"; `open_website` must allow the API origin's `/live/` path). The backend contract is the README section "Play-by-play and live" in `C:\Users\Adam\Desktop\Reborn Installer\reborn-backend-pbp` (branch `feat/play-by-play`). Read it: it describes the exact list and snapshot JSON.

**Repo:** launcher worktree `C:\Users\Adam\Desktop\Reborn Installer\NFL Street Reborn Launcher pbp`, branch `feat/play-by-play-launcher`, which already has plan 3's live poster. Never touch the main checkout or the mm-beta worktree.

## Global Constraints

- The CSP changes only in `img-src`, which becomes `'self' data: <backend origin> https://cdn.discordapp.com`.
  - The backend origin is `https://api.nflstreetreborn.com`, which is `identity::DEFAULT_ORIGIN`.
  - A custom `backend_origin` setting cannot change a static CSP. Document that its images fall back to badges.
  - `connect-src`, `script-src` and `frame-src` are unchanged. The page never fetches the backend itself.
- `open_website` allows exactly the existing `https://nflstreetreborn.com/` prefix, plus `https://api.nflstreetreborn.com/live/<uuid>`, where the uuid is validated as lowercase canonical. Nothing else.
- Everything the backend returns is rendered with `textContent`, and image `src` is set only from URLs whose prefix is the backend origin's `/live-assets/` or `https://cdn.discordapp.com/avatars/`.
- Nothing polls unless the Online page is visible. The list polls every 5 s and the match view every 3 s. Polling stops on `visibilitychange` (hidden) and on navigation away.
- Rust files stay LF, because the source-scanning tests break on CRLF. New commands are registered in `generate_handler!`, and `Tools/check-page-call-args.mjs` must pass.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Nothing is pushed, released or built as an installer.

## Review Focus

1. **The backend is unreachable or returns garbage.** The list shows "Couldn't load live games" once, then keeps retrying quietly. It never shows an error loop, and never shows a Rust error string (Task 1 test `bad_json_is_an_error_not_a_panic`, Task 3 check).
2. **No matches running.** Show a calm empty state ("No live games right now"), not an empty box.
3. **A match ends while its view is open.** The view flips to Final and keeps its data (Task 4 check).
4. **An old runtime's match** (no teams, no sides): the view shows seat names and "Side 1 x – y Side 2", with no broken images (Task 4 check).
5. **A long name or an HTML/script name** renders literally and doesn't break the layout (Task 4 check).

---

### Task 1: reborn-core — typed live client

**Files:**
- Create: `crates/reborn-core/src/live_view.rs`
- Modify: `crates/reborn-core/src/lib.rs` (`pub mod live_view;`)
- Test: in-file `mod tests`, using `net::fake::FakeHttp`

**Interfaces:**
- `pub fn list(http: &dyn Http, origin: &str) -> Result<serde_json::Value, LiveError>`: `GET {origin}/v1/live`. Returns the parsed body's `matches` array as a JSON value; the UI renders it.
- `pub fn snapshot(http: &dyn Http, origin: &str, match_id: &str) -> Result<Option<serde_json::Value>, LiveError>`: `GET {origin}/v1/live/{id}`. `404` → `Ok(None)`.
  - The id must match the canonical UUID pattern before any request, otherwise `LiveError::BadId`.
- `LiveError` has variants `{ BadId, Unreachable, Server(u16), BadReply }`, with `player_message()` returning short player wording such as "Live games couldn't be loaded right now." It never contains a URL, body text or token.
- Values pass through as JSON. The UI reads the fields documented in the backend README; Rust does not retype them. That keeps the backend free to add fields.

- [ ] **Step 1: Write the failing tests** with `FakeHttp`:
  - list 200 → the array
  - list 500 → `Server(500)`
  - list with an unknown URL → `Unreachable`
  - list with invalid JSON → `BadReply` (`bad_json_is_an_error_not_a_panic`)
  - snapshot 404 → `None`
  - snapshot with the id `../x` → `BadId`, and no request made
  - an uppercase UUID is refused (canonical lowercase only)
  - `player_message` contains none of the URL, body or status digits
- [ ] **Step 2: Run** `cargo test -p reborn-core live_view`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use `http.get_text(url)`: public endpoints need no bearer.
- [ ] **Step 4: Run** `cargo test -p reborn-core`. Expected: all PASS. **Commit** "Live view: typed client for live games". Include the trailer.

---

### Task 2: reborn-ui — commands, CSP and `open_website`

**Files:**
- Modify: `crates/reborn-ui/src/online_mm.rs`, or a new `crates/reborn-ui/src/live_view.rs` registered in `main.rs`. Add commands:
  - `live_matches() -> Result<serde_json::Value, String>`
  - `live_match(match_id: String) -> Result<Option<serde_json::Value>, String>`

  Both run on `spawn_blocking`, use `http_client()` and `identity::origin(&Platform::detect())`, and map errors to `player_message()`.
- Modify: `crates/reborn-ui/src/main.rs`: register both in `generate_handler!`.
- Modify: `crates/reborn-ui/tauri.conf.json`: the CSP `img-src` per Global Constraints.
- Modify: `crates/reborn-ui/src/shell_tools.rs` `open_website`: also allow `https://api.nflstreetreborn.com/live/<canonical-uuid>`, matched with a strict check. Split on the prefix, then the remainder must be exactly 36 characters of canonical UUID with no query and no fragment.
- Test: unit tests next to `open_website`, plus the existing source-scan tests in `main.rs`.

- [ ] **Step 1: Write the failing tests:**
  - `open_website` accepts `https://nflstreetreborn.com/x` (unchanged) and `https://api.nflstreetreborn.com/live/3f1c0f3e-0000-4000-8000-000000000001`.
  - It refuses `https://api.nflstreetreborn.com/live/../admin`, `.../live/<uuid>?x=1`, `.../live/<UPPERCASE-UUID>`, `https://api.nflstreetreborn.com/v1/live`, and `https://evil.com/live/<uuid>`.
  - Structure `open_website` so the check is a pure `fn allowed(url: &str) -> bool` that the tests call.
  - A test reads `tauri.conf.json` and asserts that the CSP contains exactly the planned `img-src` and that `connect-src` is absent or unchanged.
- [ ] **Step 2: Run** `cargo test -p reborn-ui`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cargo test --workspace` and `cargo build -p reborn-ui`, then `node Tools/check-page-call-args.mjs`. Expected: all pass. If a source-scan pin needs an update for the new registration, change only that pin and say so in the commit. **Commit** "Live view: commands, image CSP and the live page link". Include the trailer.

---

### Task 3: UI — "Live now" on the Online page

**Files:**
- Create: `crates/reborn-ui/ui/live-now.js`: a module that inserts a "Live now" section into `online.html`, the same way `online-mm.js` inserts itself (read it first).
- Create: `crates/reborn-ui/ui/live-view.css`, a small file reusing the existing tokens from `app.css`/`stats.css`.
- Modify: `crates/reborn-ui/ui/online.html`: add the script and stylesheet tags. Follow the page's existing script order.
- Test:
  - `Tools/check-live-now.mjs` (new). A Node check that imports `live-now.js` with a fake `call()` and a minimal fake DOM, like the existing checks do; read `Tools/check-stats-team-order.mjs` for the pattern. It asserts the rendering from a fixture list JSON.
  - Save a real `GET /v1/live` answer as `Tools/fixtures/live-list.json`, taken from the backend running locally against its TEST DB, as in plan 4a's reports.

**Behaviour:**
- Each row shows both teams' logos (128 px) and abbreviations in team colour, the score, "Game N of M", Ranked/Casual, both players' names with avatars, and a **Watch** button.
- Watch opens `live.html?match=<id>` (Task 4).
- The list refreshes every 5 s while the page is visible and stops when it is hidden.
- If there are no matches: "No live games right now." On an error: one line, "Live games couldn't be loaded right now.", then quiet retries.
- Rows are keyed by match id so a refresh doesn't flicker.

- [ ] **Step 1: Write** `Tools/check-live-now.mjs` (it FAILS first) to cover:
  - 2 rows rendered from the fixture, with team names, score and Watch.
  - The empty state.
  - The error state.
  - A name `<img src=x onerror=alert(1)>` lands as text.
  - Only allowed image prefixes are set as `src`.
  - The polling timer stops when `document.visibilityState` becomes hidden.
- [ ] **Step 2: Run** `node Tools/check-live-now.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and the other `Tools/check-*.mjs`. Expected: PASS, except checks that need Playwright if it isn't installed; say which. **Commit** "Online page: Live now". Include the trailer.

---

### Task 4: UI — the native match view

**Files:**
- Create: `crates/reborn-ui/ui/live.html` (the same shell and nav as the other pages) and `crates/reborn-ui/ui/live.js`.
- Test: `Tools/check-live-view.mjs` (new), with a fixture snapshot. Save a real two-game `GET /v1/live/:id` answer as `Tools/fixtures/live-snapshot.json`: game 1 recorded and verified, game 2 live with one disputed play. The backend's `test/live_views.test.js` shows how to create that locally.

**Behaviour:**
- It reads `match` from the query string and validates it as a UUID; an invalid id shows "That game couldn't be found."
- Header: each side's team logo (256 px), name in team colour (text contrast of 4.5:1 or better, black or white by luminance), the seat's Discord name and avatar, the big score, Live/Final, Game N of M, the series, and the situation of the newest non-disputed play.
- A game picker appears when there is more than one game. The header follows the picked game.
- Tabs:
  - **Plays:** newest first, with a disputed badge. Scoring plays and turnovers are highlighted. A portrait sits next to big plays.
  - **Box score:** passing, rushing, receiving and defense tables with small portraits. It says "Final box score" for a recorded game and "(provisional)" for a live one.
  - **Drives.**
- Refreshes every 3 s while visible and stops when the match is final and the page has rendered the final state.
- **Watch on web** calls `open_website('https://api.nflstreetreborn.com/live/<id>')`. **Back** returns to Online.

- [ ] **Step 1: Write** `Tools/check-live-view.mjs` (it FAILS first) to cover:
  - The header from the fixture: teams, score, Live, situation.
  - Picking game 1 shows its Final score and final box score.
  - A disputed play has its badge and no score highlight.
  - A snapshot with no teams or sides shows seat names and "Side 1 x – y Side 2", with no `<img>` pointing at missing URLs.
  - A long or HTML name stays literal.
  - A match whose status became `complete` shows Final and stops polling.
  - An invalid `?match=` shows the not-found line and makes no call.
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Real run.** `cargo build -p reborn-ui`, then start the launcher against a local backend:
  - Set `backend_origin` to `http://127.0.0.1:<port>`. That is a settings change in a TEST user profile only, never Adam's real settings. If the launcher can't be pointed at a local backend without touching real settings, say so and skip this step.
  - Take screenshots of the Live now list and the match view (header, box score, drives).
  - Note that with a local origin the CSP blocks images, so badges show. That is expected and documented.
  - If the real run isn't possible, state why and rely on the checks.
- [ ] **Step 5: Run** `cargo test --workspace` and every `Tools/check-*.mjs`. Expected: all pass. **Commit** "Live view: native match page". Include the trailer.

---

### Task 5: Docs

- [ ] Update the launcher's user-facing docs, if the repo has a features or changelog file. Read `docs/` and the CHANGELOG, if any, and add the Live now entry in the existing style. Also update the Tools README, if one exists, for the two new checks. Commit "Docs: Live now". Include the trailer.

---

## Out of this plan

| Item | Where |
|---|---|
| Rebasing this branch onto `release/3.0.24` and shipping a beta | release step, needs Adam |
| Images for a custom `backend_origin` | not supported by a static CSP; badges shown (documented) |
| Career/leaderboard pages | milestone 3 (spec §2) |
