# Reborn Live Bot: one live, interactive embed per match (plan 4b of 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new, separate Discord bot. For every running online matchmaking match, it posts ONE embed in a configured channel and edits it as plays land. Buttons under the embed open private views: step back and forward through plays, jump to live, see the box score, see the drives, or open the full game page.

**Architecture:**
- A standalone Node 24 service, modelled on the Reborn Bug Bot (`C:\Users\Adam\Desktop\Reborn Bug Bot`): discord.js 14, node:sqlite and node:test, with the same fakes-first test style and the same Railway config shape.
- It reads everything from the backend (plan 4a):
  - It polls `GET /v1/live` to discover running matches.
  - It holds one SSE stream per running match (`GET /v1/live/:id/stream`) and refetches the snapshot (`GET /v1/live/:id`) when it needs names, teams, the box score or drives.
  - It sends `Authorization: Bearer <LIVE_BOT_TOKEN>` on every call, so it is exempt from the per-IP caps.
- All message edits are serialized per match and throttled.
- Discord messages are built by pure functions.

**Tech Stack:** Node 24 (ESM), discord.js ^14.16.3, node:sqlite, node:test, built-in `fetch`, no other dependencies.

**Spec:** `docs/superpowers/specs/2026-09-22-play-by-play-and-live-feed-design.md` §6c (Discord: a new, separate bot; one embed per match; Back/Next/Live/Box score/Drives/Full game; private views; the final score at the end). Backend contract: README "Play-by-play and live" in `C:\Users\Adam\Desktop\Reborn Installer\reborn-backend-pbp` (branch `feat/play-by-play`). Read it; it is the API.

**Repo:** NEW, `C:\Users\Adam\Desktop\Reborn Installer\Reborn Live Bot`. `git init`, branch `main`, local only. There is no remote, and none is created without asking Adam.

## Global Constraints

- It is a separate bot: its own Discord application and token. It is never the bug bot and never code inside the backend (Adam, 2026-09-23).
- It broadcasts every `running` match from `GET /v1/live` (ranked and casual). Players who hide their presence are still named (Adam, 2026-09-23).
- There is ONE message per match. Its embed is edited at most once every 2 s, and newer states are coalesced so the latest one wins. It never posts a second message for the same match unless the first was deleted.
- A button press never changes the shared message. It answers with an ephemeral message for the presser, and navigation inside that private view uses `interaction.update`.
- Discord limits are enforced by the builders, with tests:
  - embed title ≤ 256, description ≤ 4096, ≤ 25 fields, field value ≤ 1024, ≤ 6000 characters in total
  - `custom_id` ≤ 100 characters
  - ≤ 5 buttons per row, ≤ 5 rows
- Player-supplied text (names, `summary.text`) is shown literally. Escape Discord markdown and mentions: `@everyone`, `<@…>` and `*_~|`>` are neutralised, and `allowedMentions: { parse: [] }` is set on every send and edit.
- Images use absolute URLs: `PUBLIC_ORIGIN` + the snapshot's same-origin `/live-assets/…` paths.
- The bot token and `LIVE_BOT_TOKEN` are never logged. Config refuses to start without them.
- Load on the backend:
  - one list poll every 5 s
  - one stream per running match
  - a snapshot refetch only when a new `game_seq` appears, the match leaves the list, or a Box score / Drives / Back view is opened, cached per match for 5 s
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Nothing is deployed, no Discord application is created, and nothing posts to a real Discord server without Adam's explicit go-ahead. Every test uses fakes. The end-to-end check (Task 6) uses a local backend and a fake Discord client.

## Review Focus

1. **The bot restarts mid-match.** It finds its existing message from the store and edits it, rather than posting a duplicate. The stream resumes from the snapshot (Task 4 test `restart_resumes_the_same_message`).
2. **Plays arrive faster than 1 per 2 s** (a backlog after a reconnect). One edit carries the latest state, and nothing is lost from the private views (Task 4 test `bursts_coalesce_into_one_edit`).
3. **The embed message was deleted by a moderator.** It is reposted once, and the new id is stored (Task 4 test `deleted_message_is_reposted_once`).
4. **A player name with `@everyone` or markdown.** It shows literally and pings nobody (Task 3 test `names_never_ping_or_format`).
5. **The backend is unreachable for a minute.** The bot backs off, keeps its messages, and resumes streams with `Last-Event-ID` (Task 1 test `stream_reconnects_with_last_event_id`).

---

### Task 1: Scaffold, config, backend client and SSE reader

**Files:**
- Create: `package.json` (copy the bug bot's shape: `"type":"module"`, `"engines":{"node":">=24"}`, scripts `start`/`test`/`dryrun`, dependency `discord.js ^14.16.3`), `.nvmrc` (`24`), `.gitignore` (`node_modules`, `data/*.db`, `.env`), `.env.example`
- Create: `src/config.js`, `src/backend.js`, `src/sse.js`
- Test: `tests/config.test.js`, `tests/backend.test.js`, `tests/sse.test.js`

**Interfaces:**
- `loadConfig(env) → { discordToken, guildId, liveChannelId, backendOrigin, publicOrigin, liveBotToken, dbPath, listPollMs=5000, editMinMs=2000 }`.
  - It throws with the variable's NAME (never its value) when `DISCORD_TOKEN`, `GUILD_ID`, `LIVE_CHANNEL_ID`, `BACKEND_ORIGIN` or `LIVE_BOT_TOKEN` is missing.
  - `publicOrigin` defaults to `backendOrigin`, and `dbPath` defaults to `./data/live.db`.
- `createBackend({ origin, token, fetch = globalThis.fetch }) → { list(): Promise<LiveMatch[]>, snapshot(id): Promise<Snapshot|null> }`.
  - Both send `authorization: Bearer <token>`.
  - A 404 snapshot is `null`. Any other non-2xx throws `BackendError(status)`.
  - `snapshot` keeps each match's last ETag and body. It sends `If-None-Match`, and on a 304 returns the cached body.
- `openStream({ origin, token, matchId, since, fetch, onPlay, onEnd, onError, backoff = [1000, 2000, 5000, 10000, 30000] }) → { close() }`.
  - It parses `text/event-stream`: `id:`, `event:`, `data:`, blank-line dispatch, and ignores `:` comments.
  - It calls `onPlay(frameJson, id)` for `event: play`.
  - It reconnects with `Last-Event-ID` after an error, using the backoff list and staying on the last value.
  - A `204` or a clean end after the match is over calls `onEnd()` and does not reconnect.
  - `close()` aborts the fetch and cancels any pending retry.

- [ ] **Step 1: Write the failing tests.** Use a real `node:http` server on port 0 as the fake backend. It serves `/v1/live`, `/v1/live/<id>` (with ETag/304) and `/v1/live/<id>/stream` (writes two frames, drops the connection, then on reconnect asserts the `Last-Event-ID` header and sends a third frame, then answers 204). Tests:
  - `config` refuses each missing variable, and the error message contains the name but not the value.
  - `list()` sends the bearer header.
  - `snapshot()` returns the cached body on a 304, and `null` on a 404.
  - `stream_reconnects_with_last_event_id`: three plays delivered in order, `Last-Event-ID` = the second frame's id on reconnect, `onEnd` after the 204, no further requests.
  - `close()` during a backoff wait: no more requests.
  - Comment lines and multi-line `data:` are parsed correctly.
- [ ] **Step 2: Run** `node --test`. Expected: FAIL (the modules are missing).
- [ ] **Step 3: Implement** the three modules. `sse.js` reads `response.body` with a `TextDecoder` stream and splits on `\n`, handling `\r\n`. There is no EventSource dependency.
- [ ] **Step 4: Run** `node --test`. Expected: all PASS. **Commit:** `git init`, then commit "Live bot: config, backend client and SSE reader". Include the trailer.

---

### Task 2: The match model — snapshot plus frames, as one pure state

**Files:**
- Create: `src/model.js`
- Create: `tests/fixtures/snapshot-giants-colts.json`. Build it by running the backend locally against its TEST database with the `test/fixtures/pbp/live-giants-colts.jsonl` lines (see the backend's `test/live_views.test.js` for how a match and its plays are set up), then save the real `GET /v1/live/:id` JSON.
- Test: `tests/model.test.js`

**Interfaces:**
- `fromSnapshot(snap) → Model`, where Model is `{ match, seats, games: Map<game_seq, { game_id, sides, teams, score, drives, box, plays: Map<seq, {status, body, situation, score_after}> }> }`.
- `applyFrame(model, frame) → Model` (a new object). It upserts by `(game_seq, seq)`. A frame for an unknown `game_seq` marks `model.needsSnapshot = true`.
- `current(model) → { game_seq, score, situation, last: [up to 3 plays newest first], sidesSeats, teams }`. It uses the highest `game_seq`, and in it the highest seq. The score and situation come from the newest NON-disputed play (backend rule).
- `playAt(model, game_seq, seq)`, `prevSeq(model, g, s)` and `nextSeq(model, g, s)` walk through plays, with game boundaries included.
- `isFinal(model)`: `match.status` is `complete`, `void` or `abandoned`.

- [ ] **Step 1: Write the failing tests** against the fixture:
  - `current()` gives the header data (teams names "Giants" and "Colts", score, situation).
  - A disputed frame changes neither the score nor the situation.
  - An out-of-order frame (seq 5 before 4) still leaves `current()` correct.
  - Navigation stops at the first and last play, and crosses from game 1 to game 2.
  - A frame with a new `game_seq` sets `needsSnapshot`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Keep it pure: no I/O and no clocks.
- [ ] **Step 4: Run.** Expected: PASS. **Commit** "Live bot: the match model". Include the trailer.

---

### Task 3: Message builders — the shared embed and the private views

**Files:**
- Create: `src/format.js` (escaping and truncation), `src/embeds.js`
- Test: `tests/embeds.test.js`

**Interfaces:**
- `safe(text, max)`:
  - escapes Discord markdown (`\ * _ ~ | > \``);
  - breaks mentions by inserting a zero-width space after `@` in `@everyone`/`@here` and turning `<@` into `<\u200b@`;
  - truncates to `max` with `…`.
- `customId(kind, matchId, game, seq)` → `lv:<kind>:<uuid>:<g>:<s>`, at most 100 characters. `parseCustomId(id)` returns `null` for anything malformed, and requires a UUID and small integers.
- `sharedMessage(model, { publicOrigin }) → { embeds: [embed], components: [row], allowedMentions: { parse: [] } }`:
  - Title: `"<Team A> <a> – <b> <Team B>"`, falling back to seat display names when teams are unknown.
  - Author: `LIVE · Game N of M · Series x–y · Ranked|Casual`, or `FINAL` when final.
  - Description: the situation line, then the last 3 plays, with the newest in bold and disputed plays tagged "(disputed)".
  - Field lines under the title: each seat's Discord name with the side's team.
  - Colour: the leading side's team primary colour, or grey when tied or unknown.
  - Thumbnail: the leading team's logo at 256 px (absolute URL).
  - Footer: "NFL Street Reborn · updates live".
  - Buttons in one row: `◀ Back` (lv:back), `Next ▶` (lv:next, disabled on the shared message), `● Live` (lv:live), `📊 Box score` (lv:box), and `🏈 Drives` (lv:drv). A second row holds a link button, `Full game`, pointing to `<publicOrigin>/live/<id>`.
- `playView(model, g, s)`: an ephemeral payload with that play's card: situation, text, score after, and a portrait thumbnail when the play is a big play and a portrait exists. Back/Next/Live buttons carry `(g, s)`.
- `boxView(model, g)`: per team, compact monospace tables in fields for passing, rushing, receiving and defense (top 5 rows each, sorted by the key stat), marked "(provisional)" while live. The game picker buttons appear when there is more than one game.
- `drivesView(model, g)`: one line per drive (`side team, plays, yards, result`), up to 20, with the game picker.
- `finalMessage(model, { publicOrigin })`: the shared embed in its FINAL form. It says "Held for review" if the match is `held`, and has no Back/Next, but keeps Box score, Drives and Full game.

- [ ] **Step 1: Write the failing tests:**
  - For every builder, over the Giants–Colts fixture and over a synthetic 3-game match with 400 plays and 32-character names, the size limits hold.
  - `names_never_ping_or_format`: names `@everyone`, `<@123>` and `**bold**` render inert, and `allowedMentions.parse` is `[]`.
  - `customId` round-trips, and malformed or oversize ids parse to `null`.
  - Colours and thumbnails follow the leading team, and are grey or absent when tied.
  - The final form swaps to FINAL and keeps the right buttons.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with discord.js builders (`EmbedBuilder`, `ActionRowBuilder`, `ButtonBuilder`), as the bug bot does in `src/embed.js`.
- [ ] **Step 4: Run.** Expected: PASS. **Commit** "Live bot: embeds and private views". Include the trailer.

---

### Task 4: Store and publisher — one message per match, throttled, serialized

**Files:**
- Create: `src/store.js` (node:sqlite, modelled on the bug bot's `store.js`), `src/publisher.js`
- Test: `tests/publisher.test.js`

**Interfaces:**
- `openStore(dbPath)` provides:
  - a table `live_message(match_id TEXT PRIMARY KEY, channel_id TEXT, message_id TEXT, final INTEGER DEFAULT 0, updated_at INTEGER)`;
  - `get(matchId)`, `set(matchId, channelId, messageId)` and `markFinal(matchId)`.
- `createPublisher({ client, store, config, clock = Date, log })` provides `publish(matchId, payloadFn)`, which queues the latest payload, and `finalize(matchId, payloadFn)`:
  - It serializes per match with the bug bot's `serialized()` promise-chain pattern (`notify.js`).
  - It throttles: at most one Discord call per match per `editMinMs`. Calls in between replace the queued payload, so the latest one wins.
  - On the first publish, or when there is no stored message, it sends and stores.
  - When a stored message exists, it fetches and edits it. If the fetch throws (message deleted), it sends a new one once and stores the new id.
  - `finalize` flushes immediately, bypassing the throttle, then marks the match final. After that, publishes for the match are ignored.

- [ ] **Step 1: Write the failing tests** with a fake client (channel with `send`, `messages.fetch` → message with `edit`) and a fake clock:
  - `bursts_coalesce_into_one_edit`: 10 publishes within 2 s cause at most 2 Discord calls, and the last one carries the 10th payload.
  - `restart_resumes_the_same_message`: a new publisher with the same store edits the stored message instead of sending.
  - `deleted_message_is_reposted_once`.
  - `finalize` flushes at once and later publishes are ignored.
  - Concurrent publishes for two matches don't block each other.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. **Commit** "Live bot: store and throttled publisher". Include the trailer.

---

### Task 5: Watcher, interactions and the bot process

**Files:**
- Create: `src/watcher.js`, `src/interactions.js`, `src/bot.js`, `src/index.js`
- Test: `tests/watcher.test.js`, `tests/interactions.test.js`, `tests/bot.test.js`

**Interfaces:**
- `createWatcher({ backend, openStream, publisher, config, clock, log })` provides `start()` and `stop()`:
  - It polls `backend.list()` every `listPollMs`.
  - For a match that appears, it takes a snapshot, then `fromSnapshot`, then publishes `sharedMessage`, then opens the stream `since` the snapshot's highest rev.
  - Each frame goes through `applyFrame` and then `publish`. If `needsSnapshot`, it refetches the snapshot first.
  - For a match that leaves the list, it takes a final snapshot, then `finalize(finalMessage)`, then closes the stream.
  - When the list fails, it keeps everything and retries on the next poll.
  - Models are kept in memory keyed by match and dropped 10 min after finalization.
- `handleInteraction(interaction, { models, backend, config })`:
  - It only handles buttons whose `custom_id` parses.
  - It gets the model from memory, or through `backend.snapshot` if it isn't there (cached 5 s).
  - On the shared message it answers with `interaction.reply({ ...view, ephemeral: true })`. That is `flags: MessageFlags.Ephemeral`; the bug bot's `commands.js` shows the pattern.
  - Inside a private view it answers with `interaction.update(view)`.
  - `back`/`next` walk one play. `live` jumps to the newest. `box` and `drv` open those views. The game picker switches games.
  - An unknown match or an expired model gets an ephemeral "That match isn't available any more."
  - It always answers within 3 s: call `deferUpdate` first if a snapshot fetch is needed.
- `createBot(config, deps)`, as in the bug bot's `bot.js`:
  - intent `Guilds` only
  - on ready, verify the channel is text-based and the bot can send and embed
  - start the watcher and route interactions
  - on shutdown, stop the watcher, close the streams and drain in-flight edits
- `index.js`: SIGINT/SIGTERM → shutdown → exit.

- [ ] **Step 1: Write the failing tests** with fake backend and stream functions and a fake Discord client, as the bug bot tests do (`EventEmitter` client):
  - A match that appears gets exactly one message.
  - Frames lead to throttled edits.
  - A match that leaves gets its final message.
  - A list failure keeps the messages.
  - A new `game_seq` triggers a snapshot refetch.
  - A Back press on the shared message gives an ephemeral reply whose play is the one before the newest.
  - Back → Back → Next inside the private view uses `update` and lands on the right plays.
  - A Box score press gives an ephemeral box view.
  - A malformed `custom_id` is ignored.
  - An interaction for an unknown match gets the ephemeral "not available" message.
  - Shutdown closes the streams.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test`. Expected: all PASS. **Commit** "Live bot: watcher, interactions and process". Include the trailer.

---

### Task 6: Dry run, end-to-end against a local backend, deploy config and README

**Files:**
- Create: `src/dryrun.js`. It runs the watcher against a real backend URL with a console "Discord" that prints each send/edit/finalize as JSON and prints private views for scripted presses. `npm run dryrun -- --backend http://127.0.0.1:<port> --token <LIVE_BOT_TOKEN>`.
- Create: `railway.toml` (copied from the bug bot: NIXPACKS, `NIXPACKS_NODE_VERSION = "24"`, `startCommand = "npm start"`, restart ON_FAILURE, 10 retries; a volume at `/data` with `DB_PATH=/data/live.db`, documented in the README) and `tests/deploy.test.js` (pins Node 24 in `.nvmrc` and `railway.toml`, like the bug bot's).
- Create: `README.md` covering:
  - what it does
  - creating the Discord application (bot scope, permissions: View Channel, Send Messages, Embed Links, Read Message History; no privileged intents)
  - every env var
  - running the tests and the dry run
  - deploying (a separate, approved step)

- [ ] **Step 1: End-to-end check** (it must be run; no fakes for the backend):
  - Start the backend locally against its TEST database, the way plan 4a's reports did, with `LIVE_BOT_TOKEN` set.
  - Create a running best-of-3 match and feed the Giants–Colts lines into `live_play` over about 20 s. Mark one play disputed. Then record game 1 and start game 2.
  - Run the dry run. Confirm all of the following in the report:
    - exactly one send, then throttled edits no closer than 2 s apart
    - the header/score/situation correct at the end
    - the disputed play not counted
    - scripted presses (Back ×2, Next, Box, Drives, game picker) produce correct private views
    - leaving the list produces the FINAL edit
  - Save the printed payloads to `docs/e2e-dryrun.json`.
  - Stop everything and drop the test data.
- [ ] **Step 2: Run** `node --test`. Expected: all PASS. **Commit** "Live bot: dry run, e2e, deploy config and README". Include the trailer.

---

## Out of this plan

| Item | Where |
|---|---|
| Creating the Discord application and token, inviting it, choosing the channel, deploying to Railway | Adam's explicit go-ahead, a release step |
| Setting `LIVE_BOT_TOKEN` on the backend | release step, with the backend deploy |
| Per-play threads, TD/turnover pings | not requested; the interactive embed replaces them (spec §6c) |
