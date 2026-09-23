# Play Tracker (Reborn Dolphin) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reborn Dolphin records every play of an NFL Street 2 game. For each play it captures the game's own events and its exact per-player and per-team stat changes, and appends one `nsr.play.v1` JSON line per play to `User\GameStats\Live\`. The final capture then embeds the plays.

**Architecture:**
- **Read-only hooks.** Three Dolphin HLE `Start` hooks (host code runs, then the guest function runs unchanged) are installed at fixed addresses:
  - `0x8017937C`: player stat add
  - `0x80179430`: team stat add
  - `0x8017C1F0`: play-stat commit
- **Per-frame reads.** Each frame the tracker reads the game's play-event pool and stat journal.
- **Pure core.** All logic lives in modules that include no Dolphin headers:
  - `NflsPlayModel.h`: plain structs
  - `NflsPlayJson`: record serialisation
  - `NflsPlayDecode`: turns a play record into a summary
  - `NflsPlayAssembler`: turns hook callbacks into finished plays

  These are covered by gtest.
- **Thin glue.** `NflsPlayTracker` reads guest memory, installs the hooks and writes files.
- **Never writes emulated memory**, so determinism and netplay sync are untouched.

**Tech Stack:** C++20 (Dolphin fork, MSVC / MSBuild), gtest (Dolphin `UnitTests` project), Python 3 for the local checker.

**Spec:** `docs/superpowers/specs/2026-09-22-play-by-play-and-live-feed-design.md` in the launcher repo. Read §3, §4, §7 and Appendix A.

**This is plan 1 of 4:**
1. Dolphin capture (this plan)
2. Backend storage, live endpoints and checks
3. Launcher streaming and "Live now"
4. Views: live page, overlay, Discord bot

Plans 2–4 are written after this one lands. This plan produces a working, testable capture on its own.

## Global Constraints

- **Read-only.** No `Memory::Write_*`, no `PowerPC::ppcState` writes, and no Gecko or patch writes from any new code.
- **Game IDs:** hooks install only when `SConfig::GetInstance().GetGameID()` is `GN7E69`, `FR4N31` or `CR4E12`.
- **Hook sites and their required first instruction words.** A hook is installed only when the word matches:
  - `0x8017937C` = `0x9421FFD8`
  - `0x80179430` = `0x9421FFE0`
  - `0x8017C1F0` = `0x9421FFE8`
- **Guest addresses** (spec Appendix A):

  | Address | Meaning |
  |---|---|
  | `0x803EAB18` | event-pool handle |
  | `0x803A3A1C` | pool table |
  | `0x80361F88` | stat journal, 96 × 16 B |
  | `0x803EB458` | journal count |
  | `0x803EA3F8` | entity root; entity stride `0x14D8`; DIGP at `u16 entity+0xB5C`; roster record at `entity+0x310 - 0xB0`, names at `+0x37` / `+0x4C` |
  | `0x803EB444` | POSS; offense side at `u8 +0x38` |
  | `0x803EAAD4` | substate pointer |

- **Output:** one JSON object per line, `"schema":"nsr.play.v1"`, written to `File::GetUserPath(D_USER_IDX) + "GameStats/Live/<session>.plays.jsonl"`, flushed per line.
- **Pure modules** (`NflsPlayModel.h`, `NflsPlayJson.*`, `NflsPlayDecode.*`, `NflsPlayAssembler.*`) include only the C++ standard library.
- **Every new `.cpp` is listed in both** `Source/Core/DolphinLib.props` and `Source/Core/Core/CMakeLists.txt`. `Tools/verify-reborn-windows-build.ps1` drift-checks this.
- **Work in a git worktree** of `dolphin-exgl` on a new branch `feat/play-tracker` from `reborn-main`. Never build or commit in the `dolphin-exgl` main checkout: it carries other sessions' uncommitted work.
- **Before any live test,** confirm that a string added in this plan is present in the built `NFL Street Reborn Dolphin.exe`. A build that "passed" has shipped without recompiling before.
- **Commit trailer:** `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

## Review Focus

1. **Tracker attached mid-game** (savestate load, or Dolphin opened mid-match): there are no running totals, so `before` must come from the journal. The first emitted play must be well-formed. Test: `Assembler_UsesJournalBeforeWhenNoRunningTotal` (Task 4).
2. **Restart / quit mid-play:** a commit that never happens must not emit a half play. A game that ends or resets drops pending state and starts a new session with `seq` back at 1. Tests: `Assembler_DiscardsPendingOnReset` and `Assembler_SeqRestartsAfterReset` (Task 4).
3. **"Longest" fields** (`Nlag`, `Nlug`, `Lrcg`, and any field starting `Nl` or `Lr`): the game passes the play length, not a delta, so `after = max(before, value)`, never `before + value`. Test: `Assembler_LongestFieldsTakeMax` (Task 4).
4. **Garbage memory** (pool count > 0x4A, element size ≠ 0x1C, journal count > 96, a pointer outside MEM1): the tracker disables itself for the session, logs once, and never crashes or writes. Test: `EventPool_RejectsBadHeader` (Task 5, a pure parse helper).
5. **A play with no stat adds** (e.g. an incompletion on a conversion try) must still emit exactly one play when the commit fires. Test: `Assembler_EmitsPlayWithOnlyEvents` (Task 4).

---

### Task 1: Worktree and a working unit-test runner

The `UnitTests` project has never been linked in this tree: only `.obj` files exist under `Build/x64/Release/UnitTests`. Prove it builds and runs before any real test depends on it.

**Files:**
- Create: `Source/UnitTests/Core/NflsPlaySmokeTest.cpp`
- Modify: `Source/UnitTests/UnitTests.vcxproj` (add the ClCompile)
- Modify: `Source/UnitTests/Core/CMakeLists.txt` (add the source)

**Interfaces:**
- Produces: the test command used by every later task. From the worktree root, in PowerShell:
  ```powershell
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  $msbuild = & $vswhere -latest -requires Microsoft.Component.MSBuild -find "MSBuild\**\Bin\MSBuild.exe" | Select-Object -First 1
  $env:GTEST_FILTER = "NflsPlay*"
  & $msbuild Source\dolphin-emu.sln /t:UnitTests /p:Configuration=Release /p:Platform=x64 /p:RunUnitTests=true /m /v:minimal
  ```
  This is referred to below as **RUN-TESTS**.

- [ ] **Step 1: Create the worktree.**
  ```bash
  cd "/c/Users/Adam/nflstreet2_clean/DOLPHIN ONLINE TEST/dolphin-exgl"
  git worktree add -b feat/play-tracker ../dolphin-playtracker reborn-main
  cd ../dolphin-playtracker && git log --oneline -1
  ```
  Expected: the `reborn-main` tip. Every later path is relative to `dolphin-playtracker`.

- [ ] **Step 2: Write the smoke test.** It fails, because `NflsPlayModel.h` doesn't exist yet.
  ```cpp
  // Source/UnitTests/Core/NflsPlaySmokeTest.cpp
  #include <gtest/gtest.h>
  #include "Core/NflsPlayModel.h"

  TEST(NflsPlaySmoke, DecoderVersionIsOne)
  {
    EXPECT_EQ(NflsPlay::kDecoderVersion, 1);
  }
  ```
  - Add `<ClCompile Include="Core\NflsPlaySmokeTest.cpp" />` next to the other `Core\` entries in `UnitTests.vcxproj`.
  - Add `NflsPlaySmokeTest.cpp` to the source list in `Source/UnitTests/Core/CMakeLists.txt`.

- [ ] **Step 3: Run RUN-TESTS.**
  - Expected: FAIL with `Cannot open include file: 'Core/NflsPlayModel.h'`.
  - If the failure is anything else (the gtest link, the whole solution not building), fix only that, and record the fix in the commit message. This is the baseline every later task needs.

- [ ] **Step 4: Create the model header,** with enough in it to compile.
  ```cpp
  // Source/Core/Core/NflsPlayModel.h
  // Plain data for the play tracker. Standard library only: no Dolphin includes, so the whole
  // play pipeline can be unit-tested without an emulator.
  #pragma once

  #include <cstdint>
  #include <map>
  #include <string>
  #include <vector>

  namespace NflsPlay
  {
  constexpr int kDecoderVersion = 1;
  }  // namespace NflsPlay
  ```
  Add `<ClInclude Include="Core\NflsPlayModel.h" />` to `Source/Core/DolphinLib.props` next to `Core\NflsStatTracker.h`, and add `NflsPlayModel.h` to `Source/Core/Core/CMakeLists.txt` next to `NflsStatTracker.h`.

- [ ] **Step 5: Run RUN-TESTS.** Expected: `[  PASSED  ] 1 test.`

- [ ] **Step 6: Commit.**
  ```bash
  git add Source/UnitTests Source/Core/Core/NflsPlayModel.h Source/Core/DolphinLib.props Source/Core/Core/CMakeLists.txt
  git commit -m "Play tracker: a unit-test runner that links, and the model header"
  ```

---

### Task 2: Play model and JSON line

**Files:**
- Modify: `Source/Core/Core/NflsPlayModel.h`
- Create: `Source/Core/Core/NflsPlayJson.h`, `Source/Core/Core/NflsPlayJson.cpp`
- Test: `Source/UnitTests/Core/NflsPlayJsonTest.cpp`
- Register: both `.cpp` files and the header in `DolphinLib.props` and `Core/CMakeLists.txt`; the test in `UnitTests.vcxproj` and `UnitTests/Core/CMakeLists.txt`.

**Interfaces:**
- Produces:
  - the types `NflsPlay::Event`, `StatChange`, `Situation`, `Summary`, `Play`, `Person`, `Roster`
  - `std::string NflsPlay::ToJsonLine(const Play&, const std::string& session)`, which has no trailing newline
  - `std::string NflsPlay::JsonEscape(const std::string&)`

- [ ] **Step 1: Write the failing test.**
  ```cpp
  // Source/UnitTests/Core/NflsPlayJsonTest.cpp
  #include <gtest/gtest.h>
  #include "Core/NflsPlayJson.h"

  using namespace NflsPlay;

  TEST(NflsPlayJson, WritesSchemaSituationEventsAndChanges)
  {
    Play p;
    p.seq = 7;
    p.t_ms = 1234;
    p.sit = {1, 3, false, -1.0f, -23.5f};
    p.events.push_back({0x05, 68, 48, -1, 1.5f, -30.0f, 900});
    p.changes.push_back({48, false, "ayag", 10, 29, true});
    p.changes.push_back({1, true, "d3st", 0, 1, true});
    p.summary.kind = "pass";
    p.summary.text = "Cooper \"CR\" Rush pass complete";
    const std::string j = ToJsonLine(p, "s1");
    EXPECT_NE(j.find("\"schema\":\"nsr.play.v1\""), std::string::npos);
    EXPECT_NE(j.find("\"session\":\"s1\""), std::string::npos);
    EXPECT_NE(j.find("\"seq\":7"), std::string::npos);
    EXPECT_NE(j.find("\"offense_side\":1"), std::string::npos);
    EXPECT_NE(j.find("\"down\":3"), std::string::npos);
    EXPECT_NE(j.find("{\"code\":5,\"sub\":68,\"actor\":48,\"other\":-1,\"x\":1.5,\"z\":-30,\"t\":900}"), std::string::npos);
    EXPECT_NE(j.find("{\"who\":48,\"team\":false,\"field\":\"ayag\",\"before\":10,\"after\":29,\"before_known\":true}"), std::string::npos);
    EXPECT_NE(j.find("Cooper \\\"CR\\\" Rush"), std::string::npos);
    EXPECT_NE(j.find("\"decoder_version\":1"), std::string::npos);
    EXPECT_EQ(j.find('\n'), std::string::npos);
  }

  TEST(NflsPlayJson, EscapesControlCharacters)
  {
    EXPECT_EQ(JsonEscape(std::string("a\nb\\c\x01", 6)), "a\\nb\\\\c\\u0001");
  }
  ```
  Register the test file.

- [ ] **Step 2: Run RUN-TESTS.** Expected: FAIL, because `NflsPlayJson.h` does not exist.

- [ ] **Step 3: Add the types to `NflsPlayModel.h`,** inside `namespace NflsPlay`, after `kDecoderVersion`.
  ```cpp
  // One entry of the game's per-play event pool (spec Appendix A). actor/other are DIGPs, -1 = none.
  struct Event
  {
    uint16_t code = 0;
    int16_t sub = 0;
    int actor = -1;
    int other = -1;
    float x = 0.0f;
    float z = 0.0f;
    uint32_t t = 0;
  };

  // One stat the game changed on this play. who = DIGP, or the team key (0/1) when team == true.
  struct StatChange
  {
    int who = -1;
    bool team = false;
    std::string field;  // the game's 4CC as text, e.g. "ayag"
    int before = 0;
    int after = 0;
    bool before_known = false;  // false: no journal entry and no running total (attached mid-game)
  };

  struct Situation
  {
    int offense_side = -1;  // entity side holding the ball (POSS+0x38); teams[] index = 1 - side
    int down = 0;           // 1..4, 0 = unknown
    bool conversion = false;
    float snap_x = 0.0f;
    float snap_z = 0.0f;
  };

  struct Summary
  {
    std::string kind;  // pass | run | sack | interception | conversion | other
    int passer = -1, receiver = -1, rusher = -1, interceptor = -1;
    int fumbler = -1, forcer = -1, recoverer = -1;
    std::vector<int> laterals;  // DIGPs receiving each lateral, in order
    std::vector<int> tacklers;
    int yards = 0;
    bool yards_known = false;
    bool first_down = false, touchdown = false, turnover = false, conversion_good = false;
    int points = 0;
    std::string text;
  };

  struct Play
  {
    int seq = 0;
    uint32_t t_ms = 0;
    Situation sit;
    std::vector<Event> events;
    std::vector<StatChange> changes;
    Summary summary;
  };

  struct Person
  {
    int digp = -1;
    std::string name;
    int side = -1;
  };
  using Roster = std::map<int, Person>;
  ```

- [ ] **Step 4: Write `NflsPlayJson.h` / `.cpp`.**
  ```cpp
  // Source/Core/Core/NflsPlayJson.h
  #pragma once
  #include <string>
  #include "Core/NflsPlayModel.h"

  namespace NflsPlay
  {
  std::string JsonEscape(const std::string& s);
  // One nsr.play.v1 object on a single line (no trailing newline).
  std::string ToJsonLine(const Play& p, const std::string& session);
  }  // namespace NflsPlay
  ```
  ```cpp
  // Source/Core/Core/NflsPlayJson.cpp
  #include "Core/NflsPlayJson.h"

  #include <cstdio>
  #include <sstream>

  namespace NflsPlay
  {
  std::string JsonEscape(const std::string& s)
  {
    std::string o;
    for (unsigned char c : s)
    {
      switch (c)
      {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if (c < 0x20)
        {
          char b[8];
          std::snprintf(b, sizeof(b), "\\u%04x", c);
          o += b;
        }
        else
        {
          o += static_cast<char>(c);
        }
      }
    }
    return o;
  }

  static std::string Num(float f)
  {
    char b[32];
    std::snprintf(b, sizeof(b), "%g", static_cast<double>(f));
    return b;
  }

  static std::string Ints(const std::vector<int>& v)
  {
    std::string o = "[";
    for (size_t i = 0; i < v.size(); ++i)
      o += (i ? "," : "") + std::to_string(v[i]);
    return o + "]";
  }

  std::string ToJsonLine(const Play& p, const std::string& session)
  {
    std::ostringstream j;
    j << "{\"schema\":\"nsr.play.v1\",\"session\":\"" << JsonEscape(session) << "\",\"seq\":" << p.seq
      << ",\"t_ms\":" << p.t_ms << ",\"offense_side\":" << p.sit.offense_side
      << ",\"down\":" << p.sit.down << ",\"conversion\":" << (p.sit.conversion ? "true" : "false")
      << ",\"snap\":{\"x\":" << Num(p.sit.snap_x) << ",\"z\":" << Num(p.sit.snap_z) << "}";
    j << ",\"events\":[";
    for (size_t i = 0; i < p.events.size(); ++i)
    {
      const Event& e = p.events[i];
      j << (i ? "," : "") << "{\"code\":" << e.code << ",\"sub\":" << e.sub << ",\"actor\":" << e.actor
        << ",\"other\":" << e.other << ",\"x\":" << Num(e.x) << ",\"z\":" << Num(e.z) << ",\"t\":" << e.t << "}";
    }
    j << "],\"stat_changes\":[";
    for (size_t i = 0; i < p.changes.size(); ++i)
    {
      const StatChange& c = p.changes[i];
      j << (i ? "," : "") << "{\"who\":" << c.who << ",\"team\":" << (c.team ? "true" : "false")
        << ",\"field\":\"" << JsonEscape(c.field) << "\",\"before\":" << c.before << ",\"after\":" << c.after
        << ",\"before_known\":" << (c.before_known ? "true" : "false") << "}";
    }
    const Summary& s = p.summary;
    j << "],\"summary\":{\"kind\":\"" << JsonEscape(s.kind) << "\",\"passer\":" << s.passer
      << ",\"receiver\":" << s.receiver << ",\"rusher\":" << s.rusher << ",\"interceptor\":" << s.interceptor
      << ",\"fumbler\":" << s.fumbler << ",\"forcer\":" << s.forcer << ",\"recoverer\":" << s.recoverer
      << ",\"laterals\":" << Ints(s.laterals) << ",\"tacklers\":" << Ints(s.tacklers)
      << ",\"yards\":" << s.yards << ",\"yards_known\":" << (s.yards_known ? "true" : "false")
      << ",\"first_down\":" << (s.first_down ? "true" : "false")
      << ",\"touchdown\":" << (s.touchdown ? "true" : "false")
      << ",\"turnover\":" << (s.turnover ? "true" : "false")
      << ",\"conversion_good\":" << (s.conversion_good ? "true" : "false") << ",\"points\":" << s.points
      << ",\"text\":\"" << JsonEscape(s.text) << "\",\"decoder_version\":" << kDecoderVersion << "}}";
    return j.str();
  }
  }  // namespace NflsPlay
  ```
  Register `Core\NflsPlayJson.h` (ClInclude) and `Core\NflsPlayJson.cpp` (ClCompile) in `DolphinLib.props`, and both names in `Core/CMakeLists.txt`.

- [ ] **Step 5: Run RUN-TESTS.** Expected: all `NflsPlay*` tests PASS.

- [ ] **Step 6: Commit.**
  ```bash
  git add -A Source/Core/Core/NflsPlay* Source/Core/DolphinLib.props Source/Core/Core/CMakeLists.txt Source/UnitTests
  git commit -m "Play tracker: play model and the nsr.play.v1 JSON line"
  ```

---

### Task 3: Decoder (play → summary)

The rules are the ones confirmed on Adam's 42-play game (spec Appendix A).
- **Event codes:**
  - `0x05` pass (actor = passer)
  - `0x06` catch (actor = receiver)
  - `0x07` lateral (other = the player receiving it)
  - `0x14` interception (actor = interceptor)
  - `0x1C` tackle (other = tackler)
- **Player stat fields:**
  - `asag` sacked, `kslg` sack credit
  - `taug` carry, `ayug` rush yards, `ayag` pass yards
  - `atdg` tackle
  - `ufug` fumble, `fflg` forced fumble, `rflg` recovery
  - TD fields: `dtag`, `dtug`, `dtcg`, `tisg`, `tflg`
- **Team fields:** `a2st` / `c2st` (2-pt try / good), `d1st` (first down), and down digits `^[lprd]([1-4])st$`.

**Files:**
- Create: `Source/Core/Core/NflsPlayDecode.h`, `Source/Core/Core/NflsPlayDecode.cpp`
- Test: `Source/UnitTests/Core/NflsPlayDecodeTest.cpp`
- Register: as in Task 2.

**Interfaces:**
- Consumes: the Task 2 types.
- Produces: `NflsPlay::Summary NflsPlay::Decode(const Play& p, const Roster& roster)` and `int NflsPlay::DownFromTeamFields(const std::vector<StatChange>&)`.

- [ ] **Step 1: Write the failing tests.** Each case is a real play from `G1.report.txt`.
  ```cpp
  // Source/UnitTests/Core/NflsPlayDecodeTest.cpp
  #include <gtest/gtest.h>
  #include "Core/NflsPlayDecode.h"

  using namespace NflsPlay;

  namespace
  {
  constexpr int RUSH = 48, BIJAN = 50, LONDON = 43, HOLLAND = 17, DART = 16, BATES = 44, NEWSOME = 20,
                ELUEMUNOR = 22, SKATTEBO = 12, THOMAS = 24, DEABLO = 45;
  Roster R()
  {
    Roster r;
    auto add = [&](int d, const char* n, int side) { r[d] = {d, n, side}; };
    add(RUSH, "Cooper Rush", 1); add(BIJAN, "Bijan Robinson", 1); add(LONDON, "Drake London", 1);
    add(BATES, "Jessie Bates III", 1); add(DEABLO, "Divine Deablo", 1);
    add(HOLLAND, "Jevon Holland", 0); add(DART, "Jaxson Dart", 0); add(NEWSOME, "Greg Newsome II", 0);
    add(ELUEMUNOR, "Jermaine Eluemunor", 0); add(SKATTEBO, "Cam Skattebo", 0); add(THOMAS, "Andrew Thomas", 0);
    return r;
  }
  StatChange P(int who, const char* f, int before, int after) { return {who, false, f, before, after, true}; }
  StatChange T(int team, const char* f) { return {team, true, f, 0, 1, true}; }
  }  // namespace

  TEST(NflsPlayDecode, CompletionWithExactYardsAndFirstDown)  // play 11
  {
    Play p;
    p.sit.offense_side = 1;
    p.events = {{0x05, 0, RUSH}, {0x06, 0, LONDON}, {0x1C, 0, LONDON, HOLLAND}};
    p.changes = {P(RUSH, "taag", 3, 4), P(RUSH, "mcag", 2, 3), P(RUSH, "ayag", 44, 80),
                 P(LONDON, "accg", 0, 1), P(LONDON, "aycg", 0, 36), P(LONDON, "cycg", 0, 4),
                 P(HOLLAND, "atdg", 0, 1), T(1, "p2st"), T(1, "d1st")};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.kind, "pass");
    EXPECT_EQ(s.passer, RUSH);
    EXPECT_EQ(s.receiver, LONDON);
    EXPECT_TRUE(s.yards_known);
    EXPECT_EQ(s.yards, 36);
    EXPECT_TRUE(s.first_down);
    EXPECT_EQ(s.tacklers, std::vector<int>{HOLLAND});
    EXPECT_EQ(s.text, "Cooper Rush pass complete to Drake London for 36 yds (4 after catch), tackled by Jevon Holland. 1st down.");
  }

  TEST(NflsPlayDecode, IncompletePass)  // play 1
  {
    Play p;
    p.events = {{0x05, 0, RUSH}, {0x15, 0, SKATTEBO}};
    p.changes = {P(RUSH, "taag", 0, 1), T(1, "l1st")};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.kind, "pass");
    EXPECT_EQ(s.receiver, -1);
    EXPECT_EQ(s.text, "Cooper Rush pass incomplete.");
  }

  TEST(NflsPlayDecode, SackUsesStatsNotEvents)  // play 10: a sack has no 0x05 event
  {
    Play p;
    p.events = {{0x1C, 0, RUSH, NEWSOME}};
    p.changes = {P(RUSH, "asag", 0, 1), P(NEWSOME, "kslg", 0, 1), P(NEWSOME, "atdg", 0, 1)};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.kind, "sack");
    EXPECT_EQ(s.passer, RUSH);
    EXPECT_EQ(s.tacklers, std::vector<int>{NEWSOME});
    EXPECT_EQ(s.text, "Cooper Rush sacked by Greg Newsome II.");
  }

  TEST(NflsPlayDecode, RunWithFumbleForcedAndRecoveredIsTurnover)  // play 2
  {
    Play p;
    p.sit.offense_side = 1;
    p.events = {{0x08, 0, BIJAN}, {0x12, 0, SKATTEBO}, {0x13, 0, THOMAS}, {0x1C, 0, THOMAS, DEABLO}};
    p.changes = {P(BIJAN, "taug", 0, 1), P(BIJAN, "ayug", 0, 3), P(BIJAN, "ufug", 0, 1),
                 P(SKATTEBO, "fflg", 0, 1), P(THOMAS, "rflg", 0, 1), P(DEABLO, "atdg", 0, 1)};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.kind, "run");
    EXPECT_EQ(s.rusher, BIJAN);
    EXPECT_EQ(s.yards, 3);
    EXPECT_EQ(s.fumbler, BIJAN);
    EXPECT_EQ(s.forcer, SKATTEBO);
    EXPECT_EQ(s.recoverer, THOMAS);
    EXPECT_TRUE(s.turnover);  // recoverer is on side 0, offense is side 1
    EXPECT_EQ(s.text, "Bijan Robinson run for 3 yds. FUMBLE by Bijan Robinson, forced by Cam Skattebo, recovered by Andrew Thomas, tackled by Divine Deablo.");
  }

  TEST(NflsPlayDecode, InterceptionIsTurnover)  // play 30
  {
    Play p;
    p.sit.offense_side = 0;
    p.events = {{0x05, 0, DART}, {0x14, 0, BATES, DART}};
    p.changes = {P(DART, "taag", 8, 9), P(DART, "niag", 0, 1), P(BATES, "nisg", 0, 1)};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.kind, "interception");
    EXPECT_EQ(s.interceptor, BATES);
    EXPECT_TRUE(s.turnover);
    EXPECT_EQ(s.text, "Jaxson Dart pass INTERCEPTED by Jessie Bates III.");
  }

  TEST(NflsPlayDecode, TouchdownPassScoresSix)  // play 14
  {
    Play p;
    p.events = {{0x05, 0, RUSH}, {0x06, 0, LONDON}, {0x16, 0, LONDON}};
    p.changes = {P(RUSH, "ayag", 80, 89), P(RUSH, "dtag", 0, 1), P(LONDON, "dtcg", 0, 1), T(1, "d3st"), T(1, "c3st")};
    const Summary s = Decode(p, R());
    EXPECT_TRUE(s.touchdown);
    EXPECT_EQ(s.points, 6);
    EXPECT_EQ(s.text, "Cooper Rush pass complete to Drake London for 9 yds. TOUCHDOWN.");
  }

  TEST(NflsPlayDecode, ConversionGoodScoresTwo)  // play 26
  {
    Play p;
    p.sit.conversion = true;
    p.events = {{0x05, 0, RUSH}, {0x06, 0, LONDON}};
    p.changes = {P(RUSH, "ayag", 150, 160), T(1, "a2st"), T(1, "c2st")};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.kind, "conversion");
    EXPECT_TRUE(s.conversion_good);
    EXPECT_EQ(s.points, 2);
    EXPECT_EQ(s.text, "2-point try: Cooper Rush pass complete to Drake London. GOOD.");
  }

  TEST(NflsPlayDecode, LateralChainOnCompletion)  // play 41
  {
    Play p;
    p.events = {{0x05, 0, RUSH}, {0x06, 0, BATES}, {0x07, 0, BATES, DEABLO}, {0x1C, 0, DEABLO, HOLLAND}};
    p.changes = {P(RUSH, "ayag", 190, 193), P(HOLLAND, "atdg", 3, 4)};
    const Summary s = Decode(p, R());
    EXPECT_EQ(s.laterals, std::vector<int>{DEABLO});
    EXPECT_EQ(s.text, "Cooper Rush pass complete to Jessie Bates III, lateral to Divine Deablo, for 3 yds, tackled by Jevon Holland.");
  }

  TEST(NflsPlayDecode, DownFromTeamFields)
  {
    EXPECT_EQ(DownFromTeamFields({T(1, "nsst"), T(1, "r2st")}), 2);
    EXPECT_EQ(DownFromTeamFields({T(1, "d3st"), T(1, "p3st")}), 3);
    EXPECT_EQ(DownFromTeamFields({T(1, "nsst")}), 0);
  }

  TEST(NflsPlayDecode, UnknownYardsWhenBeforeUnknown)
  {
    Play p;
    p.events = {{0x05, 0, RUSH}, {0x06, 0, LONDON}};
    p.changes = {{RUSH, false, "ayag", 0, 17, false}};
    const Summary s = Decode(p, R());
    EXPECT_FALSE(s.yards_known);
    EXPECT_EQ(s.text, "Cooper Rush pass complete to Drake London.");
  }
  ```
  Register the test.

- [ ] **Step 2: Run RUN-TESTS.** Expected: FAIL, because `NflsPlayDecode.h` does not exist.

- [ ] **Step 3: Implement.**
  ```cpp
  // Source/Core/Core/NflsPlayDecode.h
  #pragma once
  #include <vector>
  #include "Core/NflsPlayModel.h"

  namespace NflsPlay
  {
  // 1..4 from the game's per-down team stats (l1st, r2st, p3st, d4st, ...); 0 when none present.
  int DownFromTeamFields(const std::vector<StatChange>& changes);
  // Summary of a play from the game's own events and stat changes. Pure; rebuildable any time.
  Summary Decode(const Play& p, const Roster& roster);
  }  // namespace NflsPlay
  ```
  ```cpp
  // Source/Core/Core/NflsPlayDecode.cpp
  #include "Core/NflsPlayDecode.h"

  #include <string>

  namespace NflsPlay
  {
  namespace
  {
  const StatChange* Find(const Play& p, const char* field, bool team = false)
  {
    for (const auto& c : p.changes)
      if (c.team == team && c.field == field)
        return &c;
    return nullptr;
  }
  int Who(const Play& p, const char* field)
  {
    const StatChange* c = Find(p, field);
    return c ? c->who : -1;
  }
  std::vector<int> AllWho(const Play& p, const char* field)
  {
    std::vector<int> v;
    for (const auto& c : p.changes)
      if (!c.team && c.field == field)
        v.push_back(c.who);
    return v;
  }
  const Event* Ev(const Play& p, uint16_t code)
  {
    for (const auto& e : p.events)
      if (e.code == code)
        return &e;
    return nullptr;
  }
  std::string Name(const Roster& r, int digp)
  {
    const auto it = r.find(digp);
    return it != r.end() ? it->second.name : "player #" + std::to_string(digp);
  }
  std::string Yds(int y)
  {
    if (y < 0)
      return "loss of " + std::to_string(-y) + (y == -1 ? " yd" : " yds");
    return std::to_string(y) + (y == 1 ? " yd" : " yds");
  }
  bool Delta(const Play& p, const char* field, int who, int* out)
  {
    for (const auto& c : p.changes)
      if (!c.team && c.who == who && c.field == field)
      {
        if (!c.before_known)
          return false;
        *out = c.after - c.before;
        return true;
      }
    return false;
  }
  int SideOf(const Roster& r, int digp)
  {
    const auto it = r.find(digp);
    return it != r.end() ? it->second.side : -1;
  }
  }  // namespace

  int DownFromTeamFields(const std::vector<StatChange>& changes)
  {
    for (const auto& c : changes)
    {
      if (!c.team || c.field.size() != 4 || c.field[2] != 's' || c.field[3] != 't')
        continue;
      const char k = c.field[0], d = c.field[1];
      if ((k == 'l' || k == 'p' || k == 'r' || k == 'd') && d >= '1' && d <= '4')
        return d - '0';
    }
    return 0;
  }

  Summary Decode(const Play& p, const Roster& roster)
  {
    Summary s;
    const Event* pass = Ev(p, 0x05);
    const Event* catch_ = Ev(p, 0x06);
    const Event* pick = Ev(p, 0x14);
    const int sacked = Who(p, "asag");
    for (const auto& e : p.events)
      if (e.code == 0x07 && e.other >= 0)
        s.laterals.push_back(e.other);
    s.tacklers = AllWho(p, "atdg");

    std::string text;
    auto lat = [&]() {
      std::string o;
      for (int l : s.laterals)
        o += ", lateral to " + Name(roster, l);
      return o;
    };
    if (sacked >= 0 && !catch_)
    {
      s.kind = "sack";
      s.passer = sacked;
      s.tacklers = AllWho(p, "kslg");
      std::string by;
      for (size_t i = 0; i < s.tacklers.size(); ++i)
        by += (i ? " and " : "") + Name(roster, s.tacklers[i]);
      text = Name(roster, sacked) + " sacked by " + (by.empty() ? std::string("?") : by);
    }
    else if (pass)
    {
      s.passer = pass->actor;
      s.kind = pick ? "interception" : "pass";
      if (pick)
      {
        s.interceptor = pick->actor;
        s.turnover = true;
        text = Name(roster, s.passer) + " pass INTERCEPTED by " + Name(roster, s.interceptor);
      }
      else if (catch_)
      {
        s.receiver = catch_->actor;
        text = Name(roster, s.passer) + " pass complete to " + Name(roster, s.receiver);
        int y = 0;
        s.yards_known = Delta(p, "ayag", s.passer, &y);
        s.yards = y;
        int yac = 0;
        const bool has_yac = Delta(p, "cycg", s.receiver, &yac) && yac > 0;
        if (!s.laterals.empty())
          text += lat() + ",";
        if (s.yards_known)
          text += " for " + Yds(y) + (has_yac ? " (" + std::to_string(yac) + " after catch)" : "");
      }
      else
      {
        text = Name(roster, s.passer) + " pass incomplete";
      }
    }
    else
    {
      s.kind = "run";
      s.rusher = Who(p, "taug");
      if (s.rusher < 0)
      {
        const Event* carrier = Ev(p, 0x08);
        s.rusher = carrier ? carrier->actor : -1;
      }
      int y = 0;
      s.yards_known = s.rusher >= 0 && Delta(p, "ayug", s.rusher, &y);
      s.yards = y;
      text = Name(roster, s.rusher) + " run" + lat() + (s.laterals.empty() ? "" : ",");
      if (s.yards_known)
        text += " for " + Yds(y);
    }

    s.fumbler = Who(p, "ufug");
    s.forcer = Who(p, "fflg");
    s.recoverer = Who(p, "rflg");
    const bool td = Find(p, "dtag") || Find(p, "dtug") || Find(p, "dtcg") || Find(p, "tisg") || Find(p, "tflg");
    const bool conv = p.sit.conversion || Find(p, "a2st", true);
    s.first_down = Find(p, "d1st", true) != nullptr;

    std::string tail;
    if (s.fumbler >= 0)
    {
      tail += ". FUMBLE by " + Name(roster, s.fumbler);
      if (s.forcer >= 0)
        tail += ", forced by " + Name(roster, s.forcer);
      if (s.recoverer >= 0)
      {
        tail += ", recovered by " + Name(roster, s.recoverer);
        const int rs = SideOf(roster, s.recoverer);
        if (rs >= 0 && p.sit.offense_side >= 0 && rs != p.sit.offense_side)
          s.turnover = true;
      }
    }
    if (!td && s.kind != "sack" && !s.tacklers.empty())
    {
      const Event* tk = nullptr;
      for (const auto& e : p.events)
        if (e.code == 0x1C && e.other >= 0)
          tk = &e;
      if (tk)
        tail += ", tackled by " + Name(roster, tk->other);
    }

    if (conv)
    {
      if (const auto at = text.find(" for "); at != std::string::npos)
        text = text.substr(0, at);  // a conversion line never carries yardage
      s.kind = "conversion";
      s.conversion_good = Find(p, "c2st", true) != nullptr;
      s.points = s.conversion_good ? 2 : 0;
      s.text = "2-point try: " + text + tail + (s.conversion_good ? ". GOOD." : ". No good.");
      return s;
    }
    if (td)
    {
      s.touchdown = true;
      s.points = 6;
      tail += ". TOUCHDOWN";
    }
    s.text = text + tail + "." + (s.first_down && !td ? " 1st down." : "");
    return s;
  }
  }  // namespace NflsPlay
  ```

- [ ] **Step 4: Run RUN-TESTS.** Expected: every `NflsPlayDecode` test PASSES. When a text assertion fails, fix the builder to produce exactly the asserted string. The test strings are the contract.

- [ ] **Step 5: Commit.**
  ```bash
  git add -A Source/Core/Core/NflsPlayDecode.* Source/Core/DolphinLib.props Source/Core/Core/CMakeLists.txt Source/UnitTests
  git commit -m "Play tracker: decode a play into who did what from the game's own events and stats"
  ```

---

### Task 4: Assembler (hook callbacks → finished plays)

**Files:**
- Create: `Source/Core/Core/NflsPlayAssembler.h`, `Source/Core/Core/NflsPlayAssembler.cpp`
- Test: `Source/UnitTests/Core/NflsPlayAssemblerTest.cpp`
- Register: as in Task 2.

**Interfaces:**
- Consumes: the Task 2 types and Task 3's `Decode`, `DownFromTeamFields`.
- Produces:
  ```cpp
  namespace NflsPlay {
  struct JournalEntry { std::string field; int who; int before; };  // one stat-journal row
  class Assembler {
  public:
    static constexpr int kSettleFrames = 20;   // ~1/3 s of no new stat adds after a commit
    void Reset();                              // new session: seq back to 1, pending dropped
    void SetRoster(const Roster& r);
    void OnCommitStart(const Situation& sit, const std::vector<Event>& pool, uint32_t t_ms);
    void OnStatAdd(int digp, const std::string& field, int value);
    void OnTeamStatAdd(int team, const std::string& field, int value);
    // Called every frame with the current journal. Returns a finished play once settled.
    std::optional<Play> OnFrame(const std::vector<JournalEntry>& journal);
    int NextSeq() const;
  };
  bool IsMaxField(const std::string& field);   // "longest" fields: Nl.. / Lr..
  }
  ```

- [ ] **Step 1: Write the failing tests.** These include the Review Focus items.
  ```cpp
  // Source/UnitTests/Core/NflsPlayAssemblerTest.cpp
  #include <gtest/gtest.h>
  #include "Core/NflsPlayAssembler.h"

  using namespace NflsPlay;

  namespace
  {
  std::optional<Play> Settle(Assembler& a, const std::vector<JournalEntry>& j)
  {
    std::optional<Play> out;
    for (int i = 0; i <= Assembler::kSettleFrames + 1 && !out; ++i)
      out = a.OnFrame(j);
    return out;
  }
  }  // namespace

  TEST(NflsPlayAssembler, BeforeFromJournalAfterFromDelta)
  {
    Assembler a;
    a.OnCommitStart({1, 0, false, 0, -23}, {{0x05, 0, 48}, {0x06, 0, 43}}, 1000);
    a.OnStatAdd(48, "ayag", 19);
    a.OnStatAdd(48, "ayag", 0);  // repeated adds on one field are summed
    a.OnTeamStatAdd(1, "p1st", 1);
    const auto p = Settle(a, {{"ayag", 48, 25}, {"p1st", 1, 3}});
    ASSERT_TRUE(p);
    EXPECT_EQ(p->seq, 1);
    ASSERT_EQ(p->changes.size(), 2u);
    EXPECT_EQ(p->changes[0].field, "ayag");
    EXPECT_EQ(p->changes[0].before, 25);
    EXPECT_EQ(p->changes[0].after, 44);
    EXPECT_TRUE(p->changes[0].before_known);
    EXPECT_TRUE(p->changes[1].team);
    EXPECT_EQ(p->sit.down, 1);  // from p1st
    EXPECT_EQ(p->summary.kind, "pass");
  }

  TEST(NflsPlayAssembler, UsesJournalBeforeWhenNoRunningTotal)  // Review Focus 1
  {
    Assembler a;  // attached mid-game: no running totals exist yet
    a.OnCommitStart({0, 0, false, 0, 0}, {}, 0);
    a.OnStatAdd(16, "taag", 1);
    const auto p = Settle(a, {{"taag", 16, 9}});
    ASSERT_TRUE(p);
    EXPECT_EQ(p->changes[0].before, 9);
    EXPECT_EQ(p->changes[0].after, 10);
  }

  TEST(NflsPlayAssembler, RunningTotalWhenJournalLacksEntry)
  {
    Assembler a;
    a.OnCommitStart({}, {}, 0);
    a.OnStatAdd(16, "taag", 1);
    ASSERT_TRUE(Settle(a, {{"taag", 16, 0}}));
    a.OnCommitStart({}, {}, 0);
    a.OnStatAdd(16, "taag", 1);
    const auto p = Settle(a, {});  // journal read failed this time
    ASSERT_TRUE(p);
    EXPECT_EQ(p->changes[0].before, 1);
    EXPECT_EQ(p->changes[0].after, 2);
    EXPECT_TRUE(p->changes[0].before_known);
  }

  TEST(NflsPlayAssembler, UnknownBeforeIsMarked)
  {
    Assembler a;
    a.OnCommitStart({}, {}, 0);
    a.OnStatAdd(16, "ayag", 17);
    const auto p = Settle(a, {});
    ASSERT_TRUE(p);
    EXPECT_FALSE(p->changes[0].before_known);
    EXPECT_FALSE(p->summary.yards_known);
  }

  TEST(NflsPlayAssembler, LongestFieldsTakeMax)  // Review Focus 3
  {
    Assembler a;
    a.OnCommitStart({}, {}, 0);
    a.OnStatAdd(48, "Nlag", 12);
    const auto p = Settle(a, {{"Nlag", 48, 36}});
    ASSERT_TRUE(p);
    EXPECT_EQ(p->changes[0].after, 36);
    EXPECT_TRUE(IsMaxField("Nlug"));
    EXPECT_TRUE(IsMaxField("Lrcg"));
    EXPECT_FALSE(IsMaxField("ayag"));
  }

  TEST(NflsPlayAssembler, EmitsPlayWithOnlyEvents)  // Review Focus 5
  {
    Assembler a;
    a.OnCommitStart({}, {{0x05, 0, 48}, {0x15, 0, 12}}, 0);
    const auto p = Settle(a, {});
    ASSERT_TRUE(p);
    EXPECT_TRUE(p->changes.empty());
    EXPECT_EQ(p->events.size(), 2u);
  }

  TEST(NflsPlayAssembler, NoPlayWithoutCommit)
  {
    Assembler a;
    a.OnStatAdd(48, "taag", 1);  // an add outside a commit belongs to no play
    EXPECT_FALSE(Settle(a, {}));
  }

  TEST(NflsPlayAssembler, DiscardsPendingOnReset)  // Review Focus 2
  {
    Assembler a;
    a.OnCommitStart({}, {{0x05, 0, 48}}, 0);
    a.OnStatAdd(48, "taag", 1);
    a.Reset();
    EXPECT_FALSE(Settle(a, {}));
  }

  TEST(NflsPlayAssembler, SeqRestartsAfterReset)  // Review Focus 2
  {
    Assembler a;
    a.OnCommitStart({}, {}, 0);
    ASSERT_TRUE(Settle(a, {}));
    EXPECT_EQ(a.NextSeq(), 2);
    a.Reset();
    EXPECT_EQ(a.NextSeq(), 1);
  }

  TEST(NflsPlayAssembler, SettleWaitsForQuiet)
  {
    Assembler a;
    a.OnCommitStart({}, {}, 0);
    for (int i = 0; i < Assembler::kSettleFrames - 1; ++i)
      EXPECT_FALSE(a.OnFrame({}));
    a.OnStatAdd(48, "taag", 1);  // a late add restarts the quiet window
    for (int i = 0; i < Assembler::kSettleFrames - 1; ++i)
      EXPECT_FALSE(a.OnFrame({}));
    std::optional<Play> p;
    for (int i = 0; i < 3 && !p; ++i)
      p = a.OnFrame({});
    EXPECT_TRUE(p);
  }
  ```
  Register the test.

- [ ] **Step 2: Run RUN-TESTS.** Expected: FAIL, because `NflsPlayAssembler.h` does not exist.

- [ ] **Step 3: Implement.**
  ```cpp
  // Source/Core/Core/NflsPlayAssembler.h
  #pragma once
  #include <cstdint>
  #include <map>
  #include <optional>
  #include <string>
  #include <utility>
  #include <vector>
  #include "Core/NflsPlayModel.h"

  namespace NflsPlay
  {
  struct JournalEntry
  {
    std::string field;
    int who = -1;
    int before = 0;
  };

  bool IsMaxField(const std::string& field);

  // Turns the play tracker's hook callbacks into finished plays. Pure: no emulator access.
  class Assembler
  {
  public:
    static constexpr int kSettleFrames = 20;

    void Reset();
    void SetRoster(const Roster& r) { m_roster = r; }
    void OnCommitStart(const Situation& sit, const std::vector<Event>& pool, uint32_t t_ms);
    void OnStatAdd(int digp, const std::string& field, int value) { Add(digp, false, field, value); }
    void OnTeamStatAdd(int team, const std::string& field, int value) { Add(team, true, field, value); }
    std::optional<Play> OnFrame(const std::vector<JournalEntry>& journal);
    int NextSeq() const { return m_seq; }

  private:
    using Key = std::pair<std::pair<int, bool>, std::string>;  // ((who, team), field)
    void Add(int who, bool team, const std::string& field, int value);

    Roster m_roster;
    int m_seq = 1;
    bool m_pending = false;
    int m_quiet = 0;
    Play m_play;
    std::vector<Key> m_order;               // first-add order, for stable output
    std::map<Key, int> m_values;            // summed deltas (or max value for "longest" fields)
    std::map<Key, int> m_totals;            // running totals learned this session
  };
  }  // namespace NflsPlay
  ```
  ```cpp
  // Source/Core/Core/NflsPlayAssembler.cpp
  #include "Core/NflsPlayAssembler.h"

  #include <algorithm>
  #include "Core/NflsPlayDecode.h"

  namespace NflsPlay
  {
  bool IsMaxField(const std::string& f)
  {
    return f.size() == 4 && ((f[0] == 'N' && f[1] == 'l') || (f[0] == 'L' && f[1] == 'r'));
  }

  void Assembler::Reset()
  {
    m_seq = 1;
    m_pending = false;
    m_quiet = 0;
    m_play = {};
    m_order.clear();
    m_values.clear();
    m_totals.clear();
  }

  void Assembler::OnCommitStart(const Situation& sit, const std::vector<Event>& pool, uint32_t t_ms)
  {
    m_pending = true;
    m_quiet = 0;
    m_play = {};
    m_play.sit = sit;
    m_play.events = pool;
    m_play.t_ms = t_ms;
    m_order.clear();
    m_values.clear();
  }

  void Assembler::Add(int who, bool team, const std::string& field, int value)
  {
    if (!m_pending)
      return;
    m_quiet = 0;
    const Key k{{who, team}, field};
    if (!m_values.count(k))
    {
      m_order.push_back(k);
      m_values[k] = IsMaxField(field) ? value : 0;
    }
    if (IsMaxField(field))
      m_values[k] = std::max(m_values[k], value);
    else
      m_values[k] += value;
  }

  std::optional<Play> Assembler::OnFrame(const std::vector<JournalEntry>& journal)
  {
    if (!m_pending || ++m_quiet <= kSettleFrames)
      return std::nullopt;
    m_pending = false;
    for (const Key& k : m_order)
    {
      StatChange c;
      c.who = k.first.first;
      c.team = k.first.second;
      c.field = k.second;
      const auto j = std::find_if(journal.begin(), journal.end(), [&](const JournalEntry& e) {
        return e.field == c.field && e.who == c.who;
      });
      if (j != journal.end())
      {
        c.before = j->before;
        c.before_known = true;
      }
      else if (m_totals.count(k))
      {
        c.before = m_totals[k];
        c.before_known = true;
      }
      const int v = m_values[k];
      c.after = IsMaxField(c.field) ? std::max(c.before, v) : c.before + v;
      m_totals[k] = c.after;
      m_play.changes.push_back(c);
    }
    m_play.seq = m_seq++;
    if (m_play.sit.down == 0)
      m_play.sit.down = DownFromTeamFields(m_play.changes);
    m_play.summary = Decode(m_play, m_roster);
    return m_play;
  }
  }  // namespace NflsPlay
  ```

- [ ] **Step 4: Run RUN-TESTS.** Expected: all `NflsPlay*` tests PASS.

- [ ] **Step 5: Commit.**
  ```bash
  git add -A Source/Core/Core/NflsPlayAssembler.* Source/Core/DolphinLib.props Source/Core/Core/CMakeLists.txt Source/UnitTests
  git commit -m "Play tracker: assemble hook callbacks into settled plays with exact before/after values"
  ```

---

### Task 5: Tracker glue — guest reads, hooks, live file

**Files:**
- Create: `Source/Core/Core/NflsPlayTracker.h`, `Source/Core/Core/NflsPlayTracker.cpp`
- Create: `Source/Core/Core/NflsPlayPool.h`: a pure parse helper, unit-tested
- Test: `Source/UnitTests/Core/NflsPlayPoolTest.cpp`
- Modify: `Source/Core/Core/HLE/HLE.cpp` (three `os_patches` entries; array size 23 → 26)
- Modify: `Source/Core/Core/PatchEngine.cpp:312` (call `NflsPlayTracker::Update()` after `NflsStatTracker::Update()`)
- Register: the new files in `DolphinLib.props`, `Core/CMakeLists.txt`, `UnitTests.vcxproj`, `UnitTests/Core/CMakeLists.txt`.

**Interfaces:**
- Consumes: `Assembler`, `ToJsonLine`, the model types.
- Produces:
  ```cpp
  namespace NflsPlayTracker {
  void Update();              // per frame, CPU thread (PatchEngine)
  void HookStatAdd();         // HLE Start hook at 0x8017937C
  void HookTeamStatAdd();     // HLE Start hook at 0x80179430
  void HookCommit();          // HLE Start hook at 0x8017C1F0
  std::vector<std::string> FinishedPlayLines();  // this session's JSON lines (for the final capture)
  const NflsPlay::Roster& CurrentRoster();
  }
  ```
  and, in `NflsPlayPool.h`:
  ```cpp
  namespace NflsPlay {
  struct PoolHeader { uint32_t count, elem_size, listeners; };
  bool PoolHeaderValid(const PoolHeader& h);   // count <= 0x4A, elem_size == 0x1C, listeners <= 16
  bool JournalCountValid(uint32_t n);          // n <= 96
  std::string FourCC(uint32_t v);              // "ayag"; "" if any byte is not printable ASCII
  }
  ```

- [ ] **Step 1: Write the failing test** for the pure helper (Review Focus 4).
  ```cpp
  // Source/UnitTests/Core/NflsPlayPoolTest.cpp
  #include <gtest/gtest.h>
  #include "Core/NflsPlayPool.h"

  using namespace NflsPlay;

  TEST(NflsPlayPool, RejectsBadHeader)
  {
    EXPECT_TRUE(PoolHeaderValid({6, 0x1C, 1}));
    EXPECT_TRUE(PoolHeaderValid({0, 0x1C, 0}));
    EXPECT_FALSE(PoolHeaderValid({0x4B, 0x1C, 1}));
    EXPECT_FALSE(PoolHeaderValid({6, 0x20, 1}));
    EXPECT_FALSE(PoolHeaderValid({6, 0x1C, 17}));
    EXPECT_TRUE(JournalCountValid(96));
    EXPECT_FALSE(JournalCountValid(97));
  }

  TEST(NflsPlayPool, FourCC)
  {
    EXPECT_EQ(FourCC(0x61796167), "ayag");
    EXPECT_EQ(FourCC(0x00000001), "");
  }
  ```

- [ ] **Step 2: Run RUN-TESTS.** Expected: FAIL (the header is missing).

- [ ] **Step 3: Write `NflsPlayPool.h`** (header-only, pure).
  ```cpp
  // Source/Core/Core/NflsPlayPool.h
  #pragma once
  #include <cstdint>
  #include <string>

  namespace NflsPlay
  {
  struct PoolHeader
  {
    uint32_t count = 0, elem_size = 0, listeners = 0;
  };
  inline bool PoolHeaderValid(const PoolHeader& h)
  {
    return h.count <= 0x4A && h.elem_size == 0x1C && h.listeners <= 16;
  }
  inline bool JournalCountValid(uint32_t n)
  {
    return n <= 96;
  }
  inline std::string FourCC(uint32_t v)
  {
    std::string s(4, ' ');
    for (int i = 0; i < 4; ++i)
    {
      const auto c = static_cast<unsigned char>((v >> (24 - 8 * i)) & 0xFF);
      if (c < 0x20 || c > 0x7E)
        return "";
      s[i] = static_cast<char>(c);
    }
    return s;
  }
  }  // namespace NflsPlay
  ```
  Register it and the test. Run RUN-TESTS; expected PASS.

- [ ] **Step 4: Write the tracker.**
  ```cpp
  // Source/Core/Core/NflsPlayTracker.h
  // Per-play capture for NFL Street 2 (spec 2026-09-22). READ-ONLY: never writes emulated memory.
  #pragma once
  #include <string>
  #include <vector>
  #include "Core/NflsPlayModel.h"

  namespace NflsPlayTracker
  {
  void Update();
  void HookStatAdd();
  void HookTeamStatAdd();
  void HookCommit();
  std::vector<std::string> FinishedPlayLines();
  const NflsPlay::Roster& CurrentRoster();
  }  // namespace NflsPlayTracker
  ```
  ```cpp
  // Source/Core/Core/NflsPlayTracker.cpp
  #include "Core/NflsPlayTracker.h"

  #include <array>
  #include <cstring>
  #include <ctime>
  #include <string_view>

  #include <fmt/format.h>

  #include "Common/CommonPaths.h"
  #include "Common/FileUtil.h"
  #include "Common/Logging/Log.h"
  #include "Core/ConfigManager.h"
  #include "Core/HLE/HLE.h"
  #include "Core/HW/Memmap.h"
  #include "Core/NflsPlayAssembler.h"
  #include "Core/NflsPlayJson.h"
  #include "Core/NflsPlayPool.h"
  #include "Core/PowerPC/PowerPC.h"

  namespace NflsPlayTracker
  {
  namespace
  {
  constexpr u32 ENTITY_ROOT = 0x803EA3F8;
  constexpr u32 ENTITY_STRIDE = 0x14D8;
  constexpr u32 POSS = 0x803EB444;
  constexpr u32 POOL_HANDLE = 0x803EAB18;
  constexpr u32 POOL_TABLE = 0x803A3A1C;
  constexpr u32 JOURNAL = 0x80361F88;
  constexpr u32 JOURNAL_COUNT = 0x803EB458;

  struct Site
  {
    u32 addr;
    u32 word;
    const char* hle_name;
  };
  constexpr std::array<Site, 3> SITES{{
      {0x8017937C, 0x9421FFD8, "NflsPlayStatAdd"},
      {0x80179430, 0x9421FFE0, "NflsPlayTeamStatAdd"},
      {0x8017C1F0, 0x9421FFE8, "NflsPlayCommit"},
  }};

  bool s_disabled = false;
  u32 s_root_seen = 0;  // entity array pointer of the current session; change = new game
  std::string s_session;
  std::string s_path;
  NflsPlay::Assembler s_asm;
  NflsPlay::Roster s_roster;
  std::vector<std::string> s_lines;
  u64 s_frames = 0;

  bool InMem1(u32 p)
  {
    return p >= 0x80000000 && p < 0x81800000;
  }

  void Disable(std::string_view why)
  {
    if (!s_disabled)
      ERROR_LOG_FMT(CORE, "NflsPlayTracker disabled: {}", why);
    s_disabled = true;
  }

  bool OurGame()
  {
    const std::string id = SConfig::GetInstance().GetGameID();
    return id == "GN7E69" || id == "FR4N31" || id == "CR4E12";
  }

  // (team, slot) handle -> DIGP, exactly as the game does (0x80039F5C + 0xB5C). -1 if unreadable.
  int HandleToDigp(u32 handle)
  {
    if (handle == 0 || handle == 0xFFFFFFFF)
      return -1;
    const u32 team = (handle >> 8) & 0xFF, slot = (handle >> 16) & 0xFF;
    const u32 root = Memory::Read_U32(ENTITY_ROOT);
    if (team > 1 || slot > 7 || !InMem1(root))
      return -1;
    const u32 base = Memory::Read_U32(root);
    const u32 per_team = Memory::Read_U16(root + 8);
    if (!InMem1(base) || per_team == 0 || per_team > 8)
      return -1;
    return Memory::Read_U16(base + (team * per_team + slot) * ENTITY_STRIDE + 0xB5C);
  }

  std::string ReadName(u32 addr, u32 max_len)
  {
    std::string s;
    for (u32 i = 0; i < max_len; ++i)
    {
      const char c = static_cast<char>(Memory::Read_U8(addr + i));
      if (c == 0)
        break;
      s += c;
    }
    return s;
  }

  NflsPlay::Roster ReadRoster()
  {
    NflsPlay::Roster r;
    const u32 root = Memory::Read_U32(ENTITY_ROOT);
    if (!InMem1(root))
      return r;
    const u32 base = Memory::Read_U32(root);
    if (!InMem1(base))
      return r;
    for (u32 i = 0; i < 14; ++i)
    {
      const u32 ent = base + i * ENTITY_STRIDE;
      const u32 rec = Memory::Read_U32(ent + 0x310) - 0xB0;
      if (!InMem1(rec))
        continue;
      const int digp = Memory::Read_U16(ent + 0xB5C);
      const std::string first = ReadName(rec + 0x37, 14), last = ReadName(rec + 0x4C, 16);
      r[digp] = {digp, first.empty() ? last : last.empty() ? first : first + " " + last, int(i / 7)};
    }
    return r;
  }

  std::vector<NflsPlay::Event> ReadPool()
  {
    std::vector<NflsPlay::Event> out;
    const u32 h = Memory::Read_U32(POOL_HANDLE);
    const u32 table = Memory::Read_U32(POOL_TABLE);
    if (h > 64 || !InMem1(table))
      return out;
    const u32 pool = Memory::Read_U32(table + 4 * h);
    if (!InMem1(pool))
      return out;
    const NflsPlay::PoolHeader hdr{Memory::Read_U32(pool + 4), Memory::Read_U32(pool + 8),
                                   Memory::Read_U32(pool + 0xC)};
    if (!NflsPlay::PoolHeaderValid(hdr))
    {
      Disable("event pool header out of range");
      return out;
    }
    const u32 base = pool + 0x10 + 4 * hdr.listeners;
    for (u32 i = 0; i < hdr.count; ++i)
    {
      const u32 e = base + i * hdr.elem_size;
      NflsPlay::Event ev;
      ev.actor = HandleToDigp(Memory::Read_U32(e + 0));
      ev.other = HandleToDigp(Memory::Read_U32(e + 4));
      const u32 xb = Memory::Read_U32(e + 0xC), zb = Memory::Read_U32(e + 0x10);
      std::memcpy(&ev.x, &xb, 4);
      std::memcpy(&ev.z, &zb, 4);
      ev.code = Memory::Read_U16(e + 0x14);
      ev.sub = static_cast<s16>(Memory::Read_U16(e + 0x16));
      ev.t = Memory::Read_U32(e + 0x18);
      out.push_back(ev);
    }
    return out;
  }

  std::vector<NflsPlay::JournalEntry> ReadJournal()
  {
    std::vector<NflsPlay::JournalEntry> out;
    const u32 n = Memory::Read_U32(JOURNAL_COUNT);
    if (!NflsPlay::JournalCountValid(n))
      return out;  // mid-rewrite; the assembler falls back to running totals
    for (u32 i = 0; i < n; ++i)
    {
      const u32 e = JOURNAL + i * 16;
      out.push_back({NflsPlay::FourCC(Memory::Read_U32(e)), static_cast<int>(Memory::Read_U32(e + 4)),
                     static_cast<int>(Memory::Read_U32(e + 8))});
    }
    return out;
  }

  NflsPlay::Situation ReadSituation(const std::vector<NflsPlay::Event>& pool)
  {
    NflsPlay::Situation s;
    const u32 poss = Memory::Read_U32(POSS);
    if (InMem1(poss))
      s.offense_side = Memory::Read_U8(poss + 0x38);
    for (const auto& e : pool)
      if (e.code == 0x03)
      {
        s.snap_x = e.x;
        s.snap_z = e.z;
        break;
      }
    return s;  // down: filled from the game's per-down team stats by the assembler
  }

  void InstallHooksOnce()
  {
    for (const Site& s : SITES)
    {
      if (HLE::GetHookByAddress(s.addr) != 0)
        continue;
      if (Memory::Read_U32(s.addr) != s.word)
      {
        Disable(fmt::format("hook site {:08X} does not hold {:08X}", s.addr, s.word));
        return;
      }
      HLE::Patch(s.addr, s.hle_name);
    }
  }

  void StartSession(u32 root)
  {
    s_root_seen = root;
    s_asm.Reset();
    s_lines.clear();
    s_roster = ReadRoster();
    s_asm.SetRoster(s_roster);
    const std::time_t now = std::time(nullptr);
    char stamp[32];
    std::strftime(stamp, sizeof(stamp), "%Y%m%d-%H%M%S", std::localtime(&now));
    s_session = stamp;
    const std::string dir = File::GetUserPath(D_USER_IDX) + "GameStats" DIR_SEP "Live" DIR_SEP;
    File::CreateFullPath(dir);
    s_path = dir + s_session + ".plays.jsonl";
  }
  }  // namespace

  void HookStatAdd()
  {
    if (s_disabled)
      return;
    const auto& g = PowerPC::ppcState.gpr;
    const std::string f = NflsPlay::FourCC(g[4]);
    const int digp = HandleToDigp(g[3]);
    if (!f.empty() && digp >= 0)
      s_asm.OnStatAdd(digp, f, static_cast<s32>(g[5]));
  }

  void HookTeamStatAdd()
  {
    if (s_disabled)
      return;
    const auto& g = PowerPC::ppcState.gpr;
    const std::string f = NflsPlay::FourCC(g[4]);
    if (!f.empty() && g[3] <= 1)
      s_asm.OnTeamStatAdd(static_cast<int>(g[3]), f, static_cast<s32>(g[5]));
  }

  void HookCommit()
  {
    if (s_disabled)
      return;
    const auto pool = ReadPool();
    s_roster = ReadRoster();  // refresh: the entity array reorders on a change of possession
    s_asm.SetRoster(s_roster);
    s_asm.OnCommitStart(ReadSituation(pool), pool, static_cast<u32>(s_frames * 1000 / 60));
  }

  void Update()
  {
    if (s_disabled || !OurGame())
      return;
    ++s_frames;
    const u32 root = Memory::Read_U32(ENTITY_ROOT);
    if (!InMem1(root) || !InMem1(Memory::Read_U32(root)))
    {
      s_root_seen = 0;  // no match loaded: the next match starts a new session
      return;
    }
    InstallHooksOnce();  // only now: before the game is running, the hook sites do not hold its code
    if (root != s_root_seen)
      StartSession(root);
    if (auto play = s_asm.OnFrame(ReadJournal()))
    {
      const std::string line = NflsPlay::ToJsonLine(*play, s_session);
      s_lines.push_back(line);
      File::IOFile f(s_path, "ab");
      if (f.IsOpen())
      {
        const std::string l = line + "\n";
        f.WriteBytes(l.data(), l.size());
        f.Flush();
      }
    }
  }

  std::vector<std::string> FinishedPlayLines()
  {
    return s_lines;
  }

  const NflsPlay::Roster& CurrentRoster()
  {
    return s_roster;
  }
  }  // namespace NflsPlayTracker
  ```
  **Session boundary rule:** a match unloading (entity array pointer 0) ends the session, and the next match starts a new one. A Rematch that keeps the match loaded is handled in Task 6 Step 3.

- [ ] **Step 5: Register the HLE hooks.** In `Source/Core/Core/HLE/HLE.cpp`:
  - add `#include "Core/NflsPlayTracker.h"`
  - change `std::array<Hook, 23>` to `std::array<Hook, 26>`
  - append these three entries after `AppLoaderReport`:
    ```cpp
        // NFL Street play tracker (read-only Start hooks; installed by NflsPlayTracker::Update)
        {"NflsPlayStatAdd",              NflsPlayTracker::HookStatAdd,          HookType::Start,   HookFlag::Fixed},
        {"NflsPlayTeamStatAdd",          NflsPlayTracker::HookTeamStatAdd,      HookType::Start,   HookFlag::Fixed},
        {"NflsPlayCommit",               NflsPlayTracker::HookCommit,           HookType::Start,   HookFlag::Fixed},
    ```
  In `Source/Core/Core/PatchEngine.cpp`, directly after `NflsStatTracker::Update();`:
  ```cpp
    // NFL Street per-play capture (read-only; HLE Start hooks + per-frame reads).
    NflsPlayTracker::Update();
  ```
  and add `#include "Core/NflsPlayTracker.h"` there.

- [ ] **Step 6: Build the emulator and verify the binary.**
  ```powershell
  & $msbuild Source\dolphin-emu.sln /t:Dolphin /p:Configuration=Release /p:Platform=x64 /m /v:minimal
  pwsh -File Tools\verify-reborn-windows-build.ps1
  Select-String -Path "Binary\x64\*.exe" -Pattern "NflsPlayTracker disabled" -SimpleMatch -List | Select-Object Path
  ```
  - Expected: the build succeeds and the verify script passes, including its CMake drift check.
  - The string search must return the Dolphin exe. If it doesn't, the exe was not rebuilt; do not continue to Step 7.

- [ ] **Step 7: Live harness check (RE-1).** This proves the hooks fire and match the game's own journal.
  - Copy the built exe folder over the harness exe folder used by the spike, keeping a backup: `...\d93d5e95-...\scratchpad\harness\dolphin_cur\` (see spec Appendix A, "Spike artifacts").
  - Run `bash run.sh PT1` from `nflstreet2_clean\Stat Tracking\play-by-play-spike\` after copying `run.sh`, `ev_live5.py`, `pku_*.py` and `User_ctl` there from the spike scratch folder. The run gets to live downs with the `cS` press script plus A presses on both pads.
  - Expected: `User_ctl\GameStats\Live\*.plays.jsonl` gains one line per play, and for each play:
    - (a) `summary.kind` matches the pbpwatch log for the same play
    - (b) every player `stat_changes` entry's `before` equals the journal `old` in `PT1.pbp.log`
    - (c) the team entries have `who` 0 or 1
  - Record the result in the memory note `project_nflstreet2_play_by_play_spike`.
  - **If the hooks never fire** (no lines, while the pbpwatch log shows plays): stop and report. The fallback, polling-only capture, needs its own design change.

- [ ] **Step 8: Commit.**
  ```bash
  git add -A Source/Core/Core/NflsPlay* Source/Core/Core/HLE/HLE.cpp Source/Core/Core/PatchEngine.cpp Source/Core/DolphinLib.props Source/Core/Core/CMakeLists.txt Source/UnitTests
  git commit -m "Play tracker: read-only HLE hooks on the game's stat adds and play commit, one JSON line per play"
  ```

---

### Task 6: Final capture carries the plays and team_index

**Files:**
- Modify: `Source/Core/Core/NflsStatTracker.cpp`, as it is on `reborn-main`:
  - `struct PlayerLine` (around line 162)
  - the end of `ResolveSides` (around line 670)
  - the players writer in `WriteJson` (around lines 786–797)
  - the Rematch branch in `Update` (`have_teams && substate == 5`, commit `f209bdbab3`)
- Modify: `Source/Core/Core/NflsPlayTracker.h` / `.cpp` (add `NewSession()`)

**Interfaces:**
- Consumes: `NflsPlayTracker::FinishedPlayLines()`, and the `map0` / `map1` locals that `ResolveSides` already computes (entity side → `teams[]` index). There is no `side_to_team` on `reborn-main`; that exists only in the uncommitted 09-19 edits, which this plan does not use.
- Produces: the final capture gains `"players[].team_index"` (0/1, `teams[]` order) and `"plays": [ ...nsr.play.v1 objects... ]`. Existing fields are unchanged.

- [ ] **Step 1: Add `team_index` to each player.**
  - In `struct PlayerLine`, add `int team_index = -1;  // teams[] index, set by ResolveSides`.
  - At the end of `ResolveSides`, replace
    ```cpp
      for (auto& p : cap->players)
        p.team = cap->team_name[p.side == 0 ? map0 : map1];
    ```
    with
    ```cpp
      for (auto& p : cap->players)
      {
        p.team_index = p.side == 0 ? map0 : map1;
        p.team = cap->team_name[p.team_index];
      }
    ```
  - In `WriteJson`, change the player line to:
    ```cpp
        body += fmt::format("    {{\"name\": \"{}\", \"team\": \"{}\", \"side\": {}, \"team_index\": {}, \"slot\": {}, "
                            "\"digp\": {}, \"stats\": {{",
                            JsonEscape(p.name), JsonEscape(p.team), p.side, p.team_index, p.slot, p.digp);
    ```

- [ ] **Step 2: Embed the plays.** Replace `body += "  ]\n}\n";` at the end of the players array with:
  ```cpp
    body += "  ],\n  \"plays\": [\n";
    const auto lines = NflsPlayTracker::FinishedPlayLines();
    for (size_t i = 0; i < lines.size(); ++i)
      body += "    " + lines[i] + (i + 1 < lines.size() ? ",\n" : "\n");
    body += "  ]\n}\n";
  ```
  Add `#include "Core/NflsPlayTracker.h"` at the top of the file.

- [ ] **Step 3: A Rematch starts a new play session.**
  - In `NflsPlayTracker.h`, declare `void NewSession();`.
  - In `NflsPlayTracker.cpp`, implement it as `void NewSession() { s_root_seen = 0; }`. The next `Update` then calls `StartSession`: `seq` restarts at 1 and a new `.plays.jsonl` begins.
  - In `NflsStatTracker::Update`, in the branch that starts a new capture on Rematch, call `NflsPlayTracker::NewSession();` directly after the capture is reset.

- [ ] **Step 3b: Check the launcher still parses the capture.** From the launcher repo root:
  ```bash
  cargo test -p reborn-core stats
  ```
  - Expected: PASS.
  - The wire hash covers teams / style / team_totals / players {digp, name, side, stats}, so neither `team_index` nor `plays` changes it; plan 3 changes the hash deliberately.
  - Then run `node Tools/check-stats-team-order.mjs`. Expected: `ok`, and `team_index` is now authoritative.

- [ ] **Step 4: Build, verify, and run the harness again** as in Task 5 Steps 6–7, through the end of a game (Game Stats screen and Player of the Game).
  - Expected: `User_ctl\GameStats\Offline\*.json` contains a `plays` array with the same count as the `.plays.jsonl`, and every player has `team_index`.

- [ ] **Step 5: Commit.**
  ```bash
  git add Source/Core/Core/NflsStatTracker.cpp
  git commit -m "Tracker: final capture carries every play and an explicit team_index per player"
  ```

---

### Task 7: Local self-check tool (spec §7 R1–R3)

A Python checker that runs the spec's rules against one finished game. Plan 2 ports the same rules to the backend; this one proves them now, on real games.

**Files:**
- Create: `Tools/nfls_play_check.py`
- Test: `Tools/tests/test_nfls_play_check.py`
- Fixtures: `Tools/tests/fixtures/play_check_ok.json`, `Tools/tests/fixtures/play_check_bad.json`

**Interfaces:**
- Produces: `python Tools/nfls_play_check.py <final_capture.json>`. It prints one line per rule, `PASS R1 ...` or `FAIL R1 <details>`, and exits 0 only if every rule passes.

  | Rule | Check |
  |---|---|
  | R1 | For each player, the last `after` per count field (`dtag`, `dtug`, `dtcg`, `tisg`, `tflg`, `nisg`, `fflg`, `rflg`, `atdg`, `kslg`, `niag`, `ufug`) equals the capture's `players[].stats` (`pass_td`, `rush_td`, …) |
  | R2 | The running score from `summary.points`, credited to the scoring side's team, equals `teams[].score` |
  | R3 | Downs run 1→2→3→4 and reset only after `first_down`, `turnover`, `touchdown`, or a `conversion` play |

- [ ] **Step 1: Write the failing test.**
  ```python
  # Tools/tests/test_nfls_play_check.py
  import json, subprocess, sys, pathlib
  HERE = pathlib.Path(__file__).parent
  TOOL = HERE.parent / "nfls_play_check.py"

  def run(fx):
      return subprocess.run([sys.executable, str(TOOL), str(HERE / "fixtures" / fx)], capture_output=True, text=True)

  def test_ok_game_passes_every_rule():
      r = run("play_check_ok.json")
      assert r.returncode == 0, r.stdout
      assert "PASS R1" in r.stdout and "PASS R2" in r.stdout and "PASS R3" in r.stdout

  def test_bad_game_names_the_failing_rule():
      r = run("play_check_bad.json")
      assert r.returncode == 1
      assert "FAIL R1" in r.stdout and "Drake London pass_td" not in r.stdout and "rec_td" in r.stdout
  ```

- [ ] **Step 2: Write the fixtures.**
  - `play_check_ok.json`: a 2-play game with:
    - teams `[{"name":"Falcons","score":6},{"name":"Giants","score":0}]`
    - player Drake London: `{"name":"Drake London","side":1,"team_index":0,"digp":43,"stats":{"rec_td":1}}`
    - play 1, a 1st-down incompletion: `"down":1`, `"summary":{"points":0,"first_down":false,"turnover":false,"touchdown":false,"kind":"pass"}`
    - play 2, a 2nd-down TD catch: `"down":2`, `"offense_side":1`, `"stat_changes":[{"who":43,"team":false,"field":"dtcg","before":0,"after":1}]`, `"summary":{"points":6,"touchdown":true,"kind":"pass"}`
  - `play_check_bad.json`: identical, except `players[0].stats.rec_td` is `2`.

- [ ] **Step 3: Run the tests.**
  ```bash
  python -m pytest Tools/tests/test_nfls_play_check.py -q
  ```
  Expected: FAIL (the tool is missing).

- [ ] **Step 4: Implement.**
  ```python
  #!/usr/bin/env python3
  """nfls_play_check.py CAPTURE.json -- the spec's self-check rules (R1-R3) on one finished game."""
  import json, sys

  COUNT = {"dtag": "pass_td", "dtug": "rush_td", "dtcg": "rec_td", "tisg": "pick_six", "tflg": "fum_td",
           "nisg": "interceptions", "fflg": "forced_fumbles", "rflg": "fumble_rec", "atdg": "tackles",
           "kslg": "sacks", "niag": "thrown_int", "ufug": "fumbles"}

  def main(path):
      cap = json.load(open(path, encoding="utf-8"))
      plays = cap.get("plays", [])
      ok = True
      # R1: per-player stat changes end where the game's own box score ends
      last = {}
      for p in plays:
          for c in p.get("stat_changes", []):
              if not c["team"] and c["field"] in COUNT:
                  last[(c["who"], COUNT[c["field"]])] = c["after"]
      bad = []
      for pl in cap.get("players", []):
          for field in COUNT.values():
              want = pl.get("stats", {}).get(field, 0)
              got = last.get((pl.get("digp"), field), 0)
              if want != got:
                  bad.append("%s %s game=%d plays=%d" % (pl.get("name"), field, want, got))
      print(("FAIL R1 " + "; ".join(bad)) if bad else "PASS R1 player stat lines add up")
      ok &= not bad
      # R2: points from plays equal the final score (offense_side s -> teams[1 - s])
      score = [0, 0]
      for p in plays:
          pts = p.get("summary", {}).get("points", 0)
          if pts and p.get("offense_side") in (0, 1):
              score[1 - p["offense_side"]] += pts
      want = [t.get("score", 0) for t in cap.get("teams", [])]
      r2 = score == want
      print(("PASS R2 score %s" % score) if r2 else "FAIL R2 plays %s game %s" % (score, want))
      ok &= r2
      # R3: downs advance by one unless the previous play reset them
      prev, errs = None, []
      for p in plays:
          d, s = p.get("down", 0), p.get("summary", {})
          if prev and d and prev["down"]:
              reset = any(prev["summary"].get(k) for k in ("first_down", "turnover", "touchdown")) or \
                      prev["summary"].get("kind") == "conversion"
              if not reset and d != prev["down"] + 1:
                  errs.append("play %d down %d after %d" % (p["seq"], d, prev["down"]))
          prev = p
      print(("FAIL R3 " + "; ".join(errs)) if errs else "PASS R3 downs follow football logic")
      ok &= not errs
      return 0 if ok else 1

  if __name__ == "__main__":
      sys.exit(main(sys.argv[1]))
  ```
  The ok fixture's play 2 must carry `"seq":2` and play 1 `"seq":1`.

- [ ] **Step 5: Run the tests.** Expected: 2 passed.

- [ ] **Step 6: Commit.**
  ```bash
  git add Tools/nfls_play_check.py Tools/tests
  git commit -m "Tools: play-by-play self-check (box score adds up, score, downs) for one finished game"
  ```

---

### Task 8: End-to-end on a human game

Needs Adam at the controller. His Dolphin runs from the launcher's runtime folder.

- [ ] **Step 1:** Build the branch (Task 5 Step 6), then stage the exe for Adam's session.
  - Back up the launcher runtime's `NFL Street Reborn Dolphin.exe`, and copy the new one over it.
  - Record both SHA-256 hashes in the memory note.
  - **Restore the original after the test.** The runtime must not be left modified.
- [ ] **Step 2:** Adam plays one full offline game with many passes, then reaches the Game Stats and Player-of-the-Game screens.
- [ ] **Step 3:** Run the checker on the capture:
  ```bash
  python Tools/nfls_play_check.py "%APPDATA%\NFL Street Reborn\<user dir>\GameStats\Offline\<newest>.json"
  ```
  Expected: `PASS R1`, `PASS R2`, `PASS R3`.
- [ ] **Step 4:** Put the capture into the corpus.
  - Copy it to `Tools/tests/fixtures/corpus/<date>-<matchup>.json`.
  - Add a test to `test_nfls_play_check.py` that asserts exit code 0 for every file in `fixtures/corpus`.
- [ ] **Step 5:** Restore the runtime exe and verify its hash matches the backup.
- [ ] **Step 6:** Update the memory note (hooks proven live, the R1–R3 result, the corpus path), then commit:
  ```bash
  git add Tools/tests
  git commit -m "Tools: first human game in the play-by-play corpus, all self-checks pass"
  ```

---

## Out of this plan

Recorded so they aren't lost; each is in the spec and has its own plan or RE task.

| Item | Where it goes |
|---|---|
| Live POST, launcher file watching, the wire hash gaining plays | plan 3 |
| Backend tables, SSE, R4 (both clients agree) | plan 2 |
| Down & distance and yard line (RE-2, RE-3); team names and roster person-ID at kickoff (RE-4); probable codes (RE-5) | RE tasks, run on the harness in parallel with plans 2–3; they only add fields to `Situation` / `Person`, and the decoder version then goes to 2 |
| Full per-player stat lines for every field at game end (spec §3) | R1 here checks the 12 fields the end-of-game ring provides; reading every field needs the TDB record layout (a follow-up RE task) |
