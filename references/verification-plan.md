# Verification plan: done and left

How Daemon checks itself beyond unit tests, what is covered, and what to model next. Update it whenever a model, journey or GPUI test is added. The two skills hold the how-to (`.claude/skills/verify-droid-harness`, `.claude/skills/verify-droid-routing-formal`); `harness-findings.md` holds the bugs they found.

## The loop

1. **Model** a piece with real concurrency in TLA+, with a switch for the code as it is, and check the promises it should keep.
2. A broken promise gives a **trace**: the exact order of events that breaks it.
3. Turn the trace into a **test on the real code**: Rust, or a journey on a real Droid. The test failing confirms the bug is real, not a quirk of the model.
4. **Fix**, then flip the model's switch to the fixed design and recheck.
5. **Prove-break:** undo the fix and watch the test fail again, so it has teeth.

A model only proves the design. The test is what ties it to the code.

Tools: TLC v1.7.4 on Temurin JRE 21, in `C:\Users\dashi\tools\tla` (`jdk-21.0.13+9-jre\bin\java.exe`, `tla2tools.jar`). Pass them as `JAVA` and `TLA2TOOLS_JAR`.

## Done

| Check | What it covers | Limits |
|---|---|---|
| `DroidRouting.tla` | Runs sharing one connection: who hears a session, who takes a request, prompts and steers ending turns, the steer queue (`end_of_loop`, discards), a run ending, the engine's parked lead. With fairness, that every working chat ends (`ChatEnds`) | 2 runs, 1 agent, 1 prompt, 1 request |
| `DroidApprovals.tla` | An approval reaching the person: lead working, parked or gone; the agent's own chat; a subagent; the roster mark | 1 agent, 1 child |
| `DroidReconnect.tla` | The connection dying: waiting replies, listeners, frames for sessions nobody re-attached, stores going stale | 1 connection, one loss at a time |
| `DroidLoadRace.tla` | A load racing live frames: a request settled or a state moved between the snapshot and the reply | 1 session, 1 request |
| `DroidPrompts.tla` | One session's prompts shown in two places: either answering, a late second answer, Stop racing both, a session's own prompt beside a relayed one, what closes a card | 2 places, 2 prompts |
| `check-traces.ts` | Every journey's real `wire.jsonl` replayed against what the models assume Droid does, six guards. `check-traces-teeth.ts` doctors a real log per guard and each must go red | Only what the journeys made Droid do |
| Journeys on a real Droid | Agent loop, skills, pending permission, a question answered elsewhere, Stop while asking, two prompts in one reply, workstreams, launch, approvals, subagents, shared folder, listeners/Ledger/automations, automation runs (Run now and a schedule against pause), Mission 1.0 (run, Pause, Resume, worker done) | The scripted model, not a real one |
| `confirm/` on the real driver | Each model's counterexamples, on `DroidHarness`, `Runner` and `store` against a fake daemon. `prove-break.ps1` undoes each fix and its test must fail | A fake daemon copied from real frames |
| Unit tests on the launch | Launch steps refused at each point: no defaults, a refused initialize, a refused setup prompt | `createChat`, bind and rename are engine calls with no test |
| Factory's original 1.0.0 | agent-loop, skills and pending-permission match ours in checks and wire shapes (`compare.ts`). question-elsewhere, stop-while-asking and two-prompts pass with the same measurements | The original refuses workstreams offline, so workstream journeys can't be compared |

## The Droid harness items, 2026-11-06

Eight are done, and item 9 is done except for Mission Control. What each came to:

| # | Item | How it's checked | What it found |
|---|---|---|---|
| 1 | Connection loss and reconnect | `DroidReconnect.tla`, `confirm/` | A chat frozen after a reconnect; roster working states left stale |
| 2 | A load racing live frames | `DroidLoadRace.tla`, `check-traces.ts` | A stale card and a stale working state after a load; Factory's own permission replace drops a request (deviation 104) |
| 3 | Two answers to one request | `DroidPrompts.tla`, `question-elsewhere` | The first answer wins and a late one is harmless. A question answered elsewhere kept its card, because Droid 1.0.0 never names it |
| 4 | Stop and interrupt | `DroidPrompts.tla`, `stop-while-asking`, `DroidRouting.tla` | The same card problem on Stop. Fixed by Factory's `clearStalePromptsOnResume` (`droid/stale_prompts.rs`) |
| 5 | The steer queue | `DroidRouting.tla`, `agent-loop` | Nothing new. Finding #4 stays fixed |
| 6 | Several agents, several requests | `confirm/` (`an_agents_two_marks_stay…`, `a_relayed_subagent…`, `another_sessions_state…`), `two-prompts` | Droid asks a session's own prompts one at a time. Mission 1.0: a worker's card on its orchestrator never closed once settled elsewhere |
| 7 | Liveness | `check.ts` `ChatEnds` rows | The fixed code holds; each earlier design fails |
| 8 | Trace validation | `check-traces.ts`, `check-traces-teeth.ts` | Clean. The two daemon-wide frames needed an exemption, now written down |
| 9 | Smaller fits | `mission`, `automation-runs`, launch unit tests | Droid owns those states and the launch runs in sequence, so journeys and tests fit better than a model. Automations: a row action cancelled its neighbour (see `harness-findings.md`). **Left:** Mission Control's buttons, such as killing a worker, and its screens; the launch's create-chat, bind and rename |

`DroidPrompts.tla` also found where Daemon had stopped short of Factory (no concurrent mark on arrival; an answered permission stopped counting) and one place Factory itself slips (deviation 105).

## Left: the rest of the codebase

Picked from module names and their doc comments, not a deep read. Read the code before modelling.

| Where | Why it fits |
|---|---|
| `crates/sync` `ChatClient` | Checkpoint, row backfill, pushing local updates, reconnect with backoff: rows lost or doubled across a reconnect |
| `crates/sync` `DocsStore` command ledger | "Mark-before-execute": does each command run at most once across a crash? |
| `crates/update` `transaction.rs` | "Updates that can't strand a device": a crash at every step of an install |
| `crates/engine` `doc_host_delivery`, `diff_sync` | Delivering doc updates to several clients, in order, without gaps |
| `crates/rpc` `device_room`, `ws` | Devices joining and leaving a room mid-message |
| `crates/engine` `instance_lock` | Two app instances starting at once |
| The other harness drivers (`codex`, `claude`, `opencode`, `acp`, `pi`) | The same turn, steer and approval shape as Droid, where they have queues or shared connections |

**Where TLA+ doesn't fit:** drawing (`ui`, `scene`, `visual*`, `theme`), text and markdown, syntax highlighting, audio and voice signal code, parsers, model catalogs and request builders. Those want example tests, GPUI tests or fuzzing.

## Left: what no model reaches

- **GPUI screens.** Zeron's own tests build the real `Shell` with no window, click, type and read what was drawn (about 1,450 uses of `TestAppContext`/`VisualTestContext` in 82 files, for example `shell/panel_interaction_tests.rs`). Harness mode has almost none. Such tests, with the engine pointed at the fake daemon or at `serve.ts`'s Droid, would drive the whole Zeron → engine → driver → Droid path. How it looks still needs screenshots or a person.
- **The engine.** Thin: 16 unit tests, two against the fake daemon, two on a real Droid (`engine_on_real_droid`). Creating and binding chats, and the launch call, have no test. GPUI tests would close most of this.
- **Factory's own UI rules.** The roster and launch rules are checked against our reading of Factory, not against Factory's code. A differential test would run Factory's extracted functions (`rLo`, `ZGd`, `gko`, …) and Daemon's Rust on the same inputs and compare the answers. Try it first on small, self-contained functions.
