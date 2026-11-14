# Moving Daemon to zgx: findings and plan

## Handoff prompt (paste this, or just point a new session at this file)

> You are continuing Daemon's move from GPUI to zgx, Zeron's Luau interface in `apps/zgx`. Read `AGENTS.md`, the index of `MEMORY.md`, then this file: "Status" (its last entry is the newest), then in section 6a "Session 4" (the newest), with "Session 3" and "Shortfall 1 design" behind it, then whatever other section your step needs. It holds everything earlier sessions found, so don't re-derive it.
>
> **Where it stands (2026-11-14, session 4).** Upstream Zeron v0.3.4 is merged on branch `claude/zgx-upstream-merge-349f10`, in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`. All implementation happens there; this file lives on `daemon/workstream-parity` in the main checkout and is edited there. zgx builds and runs on Windows on Daemon's engine, signed in to the user's Zeron account, and a Droid chat works in zgx's stock chat and from the phone. Brief B1 is done: its shortfalls 1, 3 and 4 are fixed, tried by the user in zgx and on the phone, and committed (`962b2be3`, `126449b2`, `a38c73e3`), and the `delegable` filter is gone (`5864c9ed`). Nothing is pushed. **The user's standing decisions from session 4: Daemon is Droid's only client (no design for Factory's app or the CLI touching a session); research runs in parallel with builds and subagents (5.6 and 5.7 are its first two batches); the pinned message is skipped on zgx.** **Session 4 added, uncommitted in the worktree (round 1: 6 files plus `crates/engine/tests/droid_return.rs`; round 2 partly, see Status):** the mirror now loads a chat's session only while there is something to copy and lets it go 5 s after catching up, and a chat returning to Droid is no longer handed Droid's own last reply. Both are read by the planning model and pass their targeted tests, but the user has not tried them and three questions are open ("Session 4" in 6a). Droid's wire id is now `acp.daemon-droid` (`zeron_proto::DROID_SLUG`), and a Droid chat's messages are mirrored into its synced doc (`crates/engine/src/droid_mirror.rs`, deviation 114).
>
> **The subagent, as of 2026-11-14 about 17:05 UTC (this paragraph is rewritten each time it reports):** an Opus 5.5 subagent at high effort is RUNNING in the worktree on rounds 2 and 3 of the mirror work. It was stopped once at 87% usage, reported, and was resumed by the user's choice. At that report the worktree held round 1 only; anything beyond the files listed here is round 2 or 3 in progress and has NOT been reviewed or tested.
> - **Round 1, done, reviewed, tests pass, uncommitted:** `crates/engine/src/droid_mirror.rs`, `crates/engine/src/sessions.rs` (one line, ~3517), `crates/harness/src/droid/store.rs`, `crates/harness/src/droid/mod.rs` (`sessions_moved_since`), `crates/engine/tests/droid_return.rs` (new), `references/factory-deviations.md` (row 114), `references/re/factory-map.md`.
> - **Round 2, files it will edit:** `crates/harness/src/droid/store.rs` (the 20-session idle cache: first, its design is in the Status entry "the subagent's report at the stop"); `crates/engine/src/droid_mirror.rs` (caught-up stamps saved to a file in the engine's data dir; a `nudge` entry point); `crates/engine/src/droid_session.rs` (calling the nudge after Daemon's own silent changes: compress and whichever of change-directory, queue and loop actions turn out silent); `references/factory-deviations.md` (row 114 updated, a new row for the skipped pinned message).
> - **Round 3, files it will add:** `.claude/skills/verify-droid-routing-formal/confirm/wider/mirror_on_real_droid.rs` (seven journeys, real engine against the isolated Droid of `verify-droid-harness/wider/serve.ts`), one or two lines in a skill doc, possibly a small test-visible read in `droid_mirror.rs` (a count of keepers). Then one engine build, after renaming the locked `target\debug\zeron-engine.exe` aside.
> - **If you are a new session and this paragraph still says RUNNING:** the subagent died with the old session. Run `git status` and `git diff --stat` in the worktree, compare with the lists above to see how far it got, run the targeted tests (`cargo test --locked -p zeron-harness --lib droid::store`, `-p zeron-engine --lib droid_mirror`, `-p zeron-engine --test droid_return`, with `RUST_MIN_STACK=8388608`), fix or revert anything that doesn't compile, and hand the rest to a new Opus 5.5 subagent with "Session 4, rounds 2 and 3" in 6a as its brief. Processes it may have left: a `bun` running `serve.ts` and the `droid.exe` that started (never the one on port 37643, which is the user's).
>
> **Do next, in this order** (details under "Session 4" and "Session 3" in 6a):
> 1. **Finish rounds 2 and 3 of the mirror work** ("Session 4, rounds 2 and 3" in 6a, and the last Status entry for how far it got): stamps saved to disk, Factory's 20-session idle cache, nudges for Daemon's own silent changes, the pinned-message deviation row, then the real-engine, real-Droid test `mirror_on_real_droid.rs` that stands in for the user's hand checks (the user will not test by hand what can be tested here, memory `test-it-yourself`). The worktree's changes are uncommitted; if it is somehow clean with no commit after `a38c73e3`, the work was lost: redo it from "Session 4". Then ask the user once whether that test run stands in for their in-app try before the commit.
> 1b. **Ask the user the queue question as reframed in 5.6** (keep Zeron's queue for Droid chats, or add Factory's two headings and Clear all).
> 2. Run `verify-droid-routing-formal` (the store's load and eviction changed) and the `verify-droid-harness` journeys.
> 3. **Mirror, if a small hook does it, else leave and say so:** a message queued mid-turn should sit on the phone where the desktop shows it; mirrored replies should carry the turn's duration.
> 4. Brief B2 (the plugin plumbing; write the brief in full first), then research R8 and R13. Shortfall 2 (no way to reopen a closed window) waits for packaging.
>
> **How the user wants the work done:**
> - **Implementation goes to an Opus 5.5 subagent at high effort; the planning model reviews the result** and does not write the code itself. Session 2 did not follow this and was told so.
> - **Update this file after every finished step**, before starting the next: what was done, what was found, what is half-done and how far. Sessions end without warning and the user moves between accounts.
> - **Stop at 90% of the 5-hour usage limit.** Check after each step (`mcp__ccd_session_mgmt__get_usage` in the Claude desktop app). At 90%, start nothing new: bring "Status" and the newest session's section in 6a up to date, **rewrite this prompt's "Where it stands" and "Do next" so they are true as of now** (a Status line saying "this supersedes the prompt" is not enough; session 3 did only that and the user had to ask), commit this file, tell the user. Do the same whenever a session ends for any other reason.
> - Factory is the spec for Droid's behaviour, and anything that departs from it or from a recorded decision is asked first (AGENTS.md). Harness work is committed only after the user has tried it in the running app (memory `commit-after-in-app-test`); this plan file is committed freely.
> - Builds: one at a time, long ones in the background, never a whole test suite again after a small fix (memory `build-env-windows`, the `rust-build-cache` skill). A cold build is about 27 minutes, an engine rebuild after one crate changes about 3. Use zgx's dev profile for everyday work.
> - While both apps exist, run only one of zgx and the installed Daemon: their engines share Droid's daemon on port 37643 and each restarts the one it didn't start. The test data folder is `%USERPROFILE%\.daemon-zgx-test`, port 27871; the installed Daemon's data and engine are never touched.
> - Say things in plain words. Explain terms like "lead" (a workstream's main session, the one chat the user talks to; `GLOSSARY.md`) the first time. The user says "plugin" and "template" interchangeably; they are different (2.1, 2.2), so work out which is meant and say so.
>
> Upstream is fetched; read it with `git show upstream/main:<path>` without checking it out. Keep tool output short (grep and line ranges, never whole large files).

Living document. Each session appends what it found and ticks what it finished, so a fresh session can continue from this file alone. If a fact here looks stale, check it against `upstream/main` and correct it in place.

## Status

- 2026-11-14, session 1: upstream fetched (not merged). Sections 1 to 4 written from a first pass. Sections 5 to 7 have a first cut. R1 and R3 done. The user answered Q1 to Q4 (section 8); their Q1 answer changes section 4's recommendation from "a Daemon template" to "plugins plus a host module if R11 allows", so **do R10 and R11 next**, then R2.
- 2026-11-14, session 1 (later): vehicle decided (4.1), R11's first half done, Q4 to Q6 answered. **Next: R11b, then R2, then R10.**
- 2026-11-14, session 1 (last): R11b and R2 done (4.2, 4.3). **Next: R10, the consent grep in 4.2, R5 (shell and sidebar against Factory's), then R8 (fill the ledger file by file) and R13 (mockups).**
- 2026-11-14, session 1 (B0 stopped): B0 is merged and resolved in its worktree but uncommitted and not fully tested; see "B0 state at handoff" in 6a for the exact state and the four steps to finish. Research since: 5.2 to 5.5 (Workstreams, roster, decision layer stays in Rust, listeners/Ledger/PRs/lead cards). **Next: finish B0 (6a); research continues with the three checks at the end of 5.4.**
- 2026-11-14, session 1 (while B0 runs): Workstreams group checked (5.2). B0 is running in its own worktree on branch `claude/zgx-upstream-merge-349f10`; it was told to batch its tests. **Research next: the three checks at the end of 5.4 (they shape B2), then shared folder, missions, automations.** Listeners/Ledger/PRs and the lead's transcript pieces done (5.5). Roster/agents done (5.3).
- 2026-11-14, session 1 (close): ADR 0005 written and AGENTS.md updated (Q9); Q8 answered (one sidebar, no Droid filter); implementation briefs B0 to B2 added (6a). Planning files committed. **Two tracks from here: B0 then B1 (implementation), and R8 then R13 (research), in parallel if wanted.**
- 2026-11-14, session 1 (final): R5 done (4.9), R8 worklist written (5.1), Q8 and Q9 added. **Next: R8, one group of 5.1 at a time, starting with Workstreams (the user's mockup already exists for it); then R13.**
- 2026-11-14, session 1 (end): placement rule approved (4.4); built-in consent settled (4.5); R10 done (4.6); chat survey (4.7). **Next: the two to-dos in 4.8, then R8 using 4.4 and 4.7 as the starting table, then R13.** The user said to proceed without asking on placement; still ask before anything that departs from Factory's behaviour (AGENTS.md).
- 2026-11-14, session 2: B0 finished up to the commit (see "B0 result" in 6a): fixes staged, Droid harness journeys all pass, engine tests 1,401 pass and 31 fail for Windows-only reasons in upstream's own tests. **Next: the user tries the GPUI app on the merge branch, then the merge is committed, then B1.**
- 2026-11-14, session 2 (stopped at 90%): the merge is committed (`eca9a70f` on `claude/zgx-upstream-merge-349f10`). B1 ran: zgx builds and runs on Windows on Daemon's engine, signed in; a Droid chat, tools, permissions, queue, questions, interrupt, restart and a subagent all work in the stock chat. Four shortfalls found, one fix half-done. **Read "B1 progress" and "State at handoff" in 6a; next is finishing shortfall 4.**
- 2026-11-14, session 3: shortfall 3 diagnosed (the stock phone app can't name Droid; two ways out), the `delegable` filter removed (uncommitted), a design for shortfall 1 written. **Read "Session 3" and "Shortfall 1 design" in 6a. Waiting on the user: the in-app check of shortfall 4 and of delegation to Droid, the choice for shortfall 3, and the five questions under the shortfall 1 design. Then B2.** Uncommitted in the worktree: `crates/engine/src/doc_host.rs`, `crates/mcp/src/tools.rs`.
- 2026-11-14, session 3 (later): the user chose the registry-shaped id for shortfall 3 and accepted the mirror for shortfall 1 with all five answers; **both are built, uncommitted, untested in the app** (see "Session 3"). **Everything now waits on one in-app pass by the user on a rebuilt engine and zgx: shortfalls 4, 3 and 1 and delegation to Droid; then commit the worktree, then B2.** Uncommitted in the worktree: 13 modified files plus `crates/engine/src/droid_mirror.rs` (new) and deviation row 114.
- 2026-11-14, session 3 (end): **the user ran all five in-app checks in zgx and on the phone: "all works"** (no 404s, phone sends to and switches to Droid, Droid's replies show on the phone, interrupt and restart, delegation to Droid). The engine log of that run has no "404 Not Found" and no mirror warning. Committed in the worktree on `claude/zgx-upstream-merge-349f10`: `962b2be3` (shortfall 4), `5864c9ed` (`delegable` filter), `126449b2` (registry-shaped id), `a38c73e3` (the mirror, deviation 114). The worktree is clean. **This supersedes the handoff prompt's "Do next" list. Next, in order: the mirror follow-ups under "Session 3" ((a) 7-day cutoff and letting idle sessions go, (b) the switch-back case, then (c) queued-message order and (d) duration if a small hook does it), then brief B2, then R8 and R13.** B1's shortfalls 1, 3 and 4 are closed; shortfall 2 (no way to reopen the window) waits for packaging.
- 2026-11-14, session 4 (started): the "read first" for the mirror's memory follow-up is done (see "Session 4" in 6a: the daemon-wide working-state broadcast is the wake signal). An Opus 5.5 subagent built follow-ups (a) and (b); brief B2 is written in full.
- 2026-11-14, session 4 (later): **(a) and (b) are built and read by the planning model, uncommitted in the worktree, waiting on the user: the five in-app checks and three questions under "Session 4" in 6a.** Then commit the worktree, then (c) and (d), then B2.
- 2026-11-14, session 4 (research, done while builds ran): the planning model re-ran the subagent's targeted tests (engine `droid_mirror` 13, `droid_return` 1, harness `droid::store` 20, all pass). R8 first pass on queue, pinned message, PRs tab, shared folder, branch choice, spec review and shared Luau is in 5.6. **One new question for the user from it: a Droid chat's queue in zgx is Zeron's, not Droid's (5.6).** The user asked (session 4) that research keep going in parallel with builds and subagents, with this file updated as it goes.
- 2026-11-14, session 4 (the user's answers): build all three (stamps saved to disk; Factory's 20-session idle cache; Daemon's own silent changes nudge the mirror), skip the pinned message on zgx, yes to the shared `droid` Luau package and to 5.6's plugin pieces. **Daemon is Droid's only client now: no design for Factory's app or the CLI touching a session** (memory `daemon-only-droid-client`). **The user will not test by hand what can be tested here** (memory `test-it-yourself`): the subagent is building rounds 2 and 3, round 3 being a real-engine, real-Droid mirror test ("Session 4, rounds 2 and 3" in 6a). Open with the user: the queue question as reframed in 5.6.
- 2026-11-14, session 4 (research while rounds 2 and 3 run): R8 first pass on session actions is in 5.7. A plugin can't add a `/` command, a palette source, a key, or (unchecked) a dialog; 5.7 says where each Droid action can go instead.
- 2026-11-14, session 4 (STOPPED at 87% of the 5-hour limit, 16:53 UTC; the window resets 20:50 UTC): the subagent was told to stop cleanly mid-way through rounds 2 and 3. **The worktree holds uncommitted work in an unknown stage: round 1 (reviewed, tests pass) plus whatever of round 2 landed.** Next session: run `git status` and `git diff --stat` in the worktree, read "Session 4, rounds 2 and 3" in 6a and the line under it saying how far the subagent got (added below if its report arrived before this session ended; if no such line exists, treat round 2 as half-done and check each of its four items against the code), run the targeted tests, then continue the rounds through a new Opus 5.5 subagent.
- 2026-11-14, session 4 (right after): the user chose to pause the planning model's research and let the subagent finish, so its stop was withdrawn; it is carrying on with rounds 2 and 3. The entry above still describes what to do if no report from it is recorded below.
- 2026-11-14, session 4 (the subagent's report at the stop): **the worktree is round 1 only (reviewed, compiles, tests passed); no round 2 or 3 edit exists yet, nothing of them was built or run.** It had finished reading for the 20-session cache and left this design for `crates/harness/src/droid/store.rs`: a `touched` counter on `Watched` bumped on each `watch()` and after a load; `CACHED = 20` and `evict_if_needed(port)` removing the least-touched entry that has no receivers, keeps nothing for the person, has no load in flight and isn't working; called where `watch()` inserts, after a load, in `Drop for ThreadWatch` (replacing `release`) and at the end of `follow_child`; the `forgettable` removal in `apply` deleted; on `session_inactivity`, `session_process_exited`, `session_closed`, `session_unsubscribed` mark the entry stale so the next watch reloads (Factory's NotLoaded, `daemon-sdk` `SessionStateManager.ts:1760-1809`); on lag, reload only watched entries and mark cached ones stale. Silent-call candidates for the nudge, all in `crates/engine/src/droid_session.rs`, not yet classified: `Compact` (83), `ChangeDirectory` (59, 163), `Rewind` (99) and `Fork` (104) (new session id), the queue actions (111-122), the loop actions (87-94). The stop was then withdrawn and it was resumed to do rounds 2 and 3; whether it got further is in the next entry, if there is one.
- The line below is history: `daemon/workstream-parity` is still at the merge base `3a6c7aa3` (Zeron 0.2.138) plus Daemon's commits.

## 1. What changed upstream

Checked on `upstream/main` at v0.3.4, 881 commits and 779 files (+124,588 / −6,552) past our merge base `3a6c7aa3`.

- **v0.3.0 is "the zgx app's first stable release"** (`8f75cc28`). Stable releases now ship the zgx app (`6bf63430`); the beta channel carries every zgx release.
- **zgx has shipped for Windows.** 0.3.4: "Windows terminal tabs work" (`82502ace`), plus a Windows template watcher, Windows installer and updater fixes, `apps/zgx/src/windows_install.rs`, `plugins/file_events_windows.rs`. This lifts the `zgx-wait-for-windows` memory entry (2026-11-10), whose condition was "until Zeron officially ships it for Windows".
- **The GPUI app is frozen, not deleted.** `crates/ui` and `apps/zeron` still exist upstream. Of the files Daemon modified, upstream barely touched the GPUI ones since the merge base (`shell.rs`: 0 lines, `pickers.rs`: 41, `composer.rs`: 63, `transcript.rs`: 164, `state.rs`: 516). The churn is in the engine and docs crates (see 3.3).
- **The engine, harness, proto and doc crates are shared by both apps** and keep moving: `crates/engine` and `crates/harness` are 12% of upstream's changed files.

## 2. What zgx is

Source: `apps/zgx/README.md`, `apps/zgx/Cargo.toml`, `apps/zgx/docs/plugins.md` on `upstream/main`.

- **A different UI technology, not a GPUI upgrade.** zgx is Zeron's own framework (`github.com/zeronsh/zgx`, pinned by commit in `apps/zgx/Cargo.toml`). The interface is **Luau scripts** in `apps/zgx/ui/`, hot-reloaded on save with state kept. A Rust host (`apps/zgx/src/`) makes windows, registers fonts, answers the scripts' calls and talks to the engine over its local IPC (`src/engine/`).
- **Its own cargo workspace**, not a member of the root one (patched winit, wgpu-hal, accesskit that must not reach GPUI's renderer).
- **Layout of `apps/zgx/ui/`:**
  - `ds/` (162 files): the design system. Tokens, themes as JSON (`ds/themes/zeron-dark.json`, `zeron-light.json`), Text, Button, Surface, Sidebar, ContextMenu and so on. "The only place values live."
  - `screens/`: `shell/` (frame, router, sidebar, title bar, palette, split, session tabs, settings shell), `chat/` (composer, session, lanes, asks, turn state, store), `panel/` (terminal, browser, previews, home), `files/`, `settings/`, `onboarding/`, `plugins/`, `templates/`, `themes/`.
  - `gallery.luau`: every component in both themes; `*_fixture.luau`: headless fixtures; `tests/` (176 files).
- **Rust host modules** (`apps/zgx/src/`): `chat.rs`, `sessions.rs`, `projects.rs`, `agents.rs`, `settings.rs`, `files.rs`, `terminal.rs`, `themes.rs`, `updates.rs`, `engine/{manager,rpc,lists}.rs`, `plugins/` (32 files).
- **New things zgx brings that GPUI Zeron did not have:**
  - **Plugins** (section 2.1).
  - **Templates** (`docs/templates.md`) and **themes as plugins/JSON** (`docs/themes.md`).
  - **i18n** (`docs/i18n.md`, `ui/locales`).
  - `ui.router`, `ui.terminal`, `ui.webview`, `ui.scene3d`, `ui.fetch`, an inspector (`--inspect`, with an MCP server), virtualized lists, layer shaders.
  - Session tabs, split view and "lanes" in the shell; an Activity page; a command palette.
- **`apps/zgx/zgx-asks/`**: about 60 folders of open requests to the zgx framework (focus, popups, Windows transparency, Windows caption buttons, plugin window size, …). Read as a list of known framework gaps before relying on a primitive.

### 2.1 Plugins

A plugin is a folder: `zeron-plugin.json` (manifest), `init.luau`, `zeron.luau` (the SDK, `apps/zgx/plugins-sdk/zeron.luau`). It runs sandboxed in Zeron's window with only the permissions its manifest asks for.

What a plugin can do (from `docs/plugins.md`):

| Capability | Permission | Notes |
|---|---|---|
| Add nodes before/after Zeron's elements by selector | `ui.add` | Stable selectors: `#sidebar`, `.session-row`, `#session-header`, `.message`, `#chat-composer`, `.panel-tab`, `.md-code`, … |
| Replace listed elements | `ui.change` | |
| Replace whole screens (`@app/screens/…`) | `ui.replace` | "Runs as Zeron's own code". Never the plugins screen or settings shell. |
| Add pages to the sidebar | `pages.add` | |
| Add tabs to a chat's side panel | `panel.tabs` | |
| Menu items, slots other plugins fill | `ui.add` | `zeron.menu`, `zeron.slot` |
| Read sessions, messages, files, models, usage, accounts | `sessions.read`, `messages.read`, `files.read`, `models.read`, `usage.read`, `accounts.read` | Open chat's messages are role + text only. |
| Send messages, start chats, answer asks, set models | `messages.send`, `models.set` | Always asks the person. |
| Run named programs as the user | `commands` | No shell; `zeron.run("gh", {...})`. |
| Own SQLite database, small JSON store | none | `zeron.db`, `zeron.store` |
| **Service**: a headless Luau half run by the engine on each device | `service` | `zeron.serve(name, fn)`; windows and agent tools call it. |
| Tools agents can call | `tools` | |
| Its own MCP server program | `native` | Named `plugin-<id>`. |
| Settings page rows, translations, notifications, network | various | |

Built-in plugins ship in `apps/zgx/plugins-builtin/` (`git`, `github`, `parallax-scenes`). They are ordinary sandboxed plugins: Git's manifest asks for `ui.add`, `sessions.read`, `files.read`, `panel.tabs`, `service`, `commands`, `clipboard`, `compose` and nothing special. Examples in `plugins-dev/`.

### 2.2 Templates (the important one)

Source: `apps/zgx/docs/templates.md`, `apps/zgx/src/plugins/official.rs`, `apps/zgx/ui/templates/zeron-v2/`.

- **A template is a whole interface laid over Zeron's own**, "like a WordPress theme": a folder holding any part of `ui/` (`app.luau`, `screens/`, `ds/`, `assets/`). Any file left out is Zeron's own, so a small template stays current as Zeron updates. One template is in use at a time; colour themes are separate and worn over any template.
- **It runs as Zeron's own code** with the app's powers (once kept), not in the plugin sandbox.
- **Per-file fallback:** a file that fails to load or build is replaced by Zeron's copy of that file alone.
- **Staleness guard:** `.base.json` records the hash of each default file the template replaces; `template_status` lists replaced files whose Zeron original has changed since. This is a built-in "upstream changed a file we forked" detector.
- **Official templates** ship in `ui/templates/<id>/` and are registered in one constant, `OFFICIAL` in `src/plugins/official.rs`. Zeron ships two: **Zeron v3** (default: chats as rounded cards, up to 6 side by side) and **Zeron v2** (single page, 8 files laid over the default). An official one is installed and updated with the app and "run with the app's powers without asking".
- Never a template's: `screens/plugins/`, `screens/templates/`, `account/`, `.luaurc`.
- A template should keep Zeron's stable element names so plugins keep working on it.

### 2.3 How the host exposes engine data to scripts (R1)

Each host module has `pub fn install(host: &ScriptHost)` and registers named actions, e.g. `apps/zgx/src/projects.rs`:

```rust
host.async_action("projects.folders", |arg| async move {
    let found = call("ListFolders", params, &arg).await?;   // engine RPC by method name, JSON in and out
    Ok(value(&json!({ ... })))
});
```

The engine client (`src/engine/rpc.rs`) is one WebSocket to `ws://127.0.0.1:{port}` with `{id, method, params}` requests and streamed watches, the same RPC `crates/rpc` defines, authenticated by `{data_dir}/ipc-token`. So Daemon's existing mission, workstream, automation and Droid-session RPC methods are reachable from a new host module with no engine change: one new file plus one `mod` line and one `install` call in `main.rs`.

zgx's own references to `HarnessId` are few (`updates.rs` display names, `completion.rs`); harness lists come from the engine. The engine links Luau itself (`crates/engine/Cargo.toml`) to run plugin services (R9: what else, still open).

## 3. What Daemon is today (on GPUI)

Measured as `git diff 3a6c7aa3 HEAD` on `daemon/workstream-parity`.

### 3.1 Shape of the fork

3,705 files changed: **3,631 added, 74 modified**. 86% of the added files are `droid/` (Factory Droid rebuilt). The fork is thin where it touches upstream.

### 3.2 Daemon's code by layer

| Layer | Where | Size | Fate under zgx |
|---|---|---|---|
| Droid itself | `droid/` | ~3,200 files | **Unchanged.** UI-independent. |
| Droid driver | `crates/harness/src/droid/` (26 files) | 12,925 lines | **Unchanged.** The engine is shared by zgx. |
| Engine glue | `crates/engine/src/droid_{transcript,session,child,sync}.rs`, `opencode_go.rs`, hooks in `rpc.rs` (+483), `sessions.rs` (+400), `titles.rs`, `repos.rs`, `doc_host.rs` | ~1,800 new + hooks | **Kept, re-merged** against heavy upstream churn (3.3). |
| Wire types | `crates/proto/src/{mission.rs,mission/,droid_session.rs,automation.rs}`, `crates/rpc` (+131), `crates/doc` (`mission.rs`, `schema.rs` +135, `parts.rs` +117) | ~4,000 lines | **Kept.** zgx's host reaches these through the same RPC. |
| **Harness-mode UI** | `crates/ui/src/harness/` (49 files, 19,069), `shell/` additions (31 files, 8,685), `automations/` (15 files, 6,745), `mission_control/` (6 files, 4,794), `harness_mode.rs`, `pickers/autonomy.rs`, `transcript/pinned_message.rs` | **~40,000 lines of Rust/GPUI** | **Rebuilt in Luau** on zgx, plus a Rust host module. This is the migration. |
| Hooks into Zeron's GPUI | `shell.rs` (+1018), `pickers.rs` (+470), `transcript.rs` (+335), `composer.rs` (+256), `pickers/compact.rs` (+190), `state.rs` (+172), `session_info.rs`, `command_palette.rs`, `settings.rs`, … | ~3,300 lines in 40 files | **Dropped with GPUI**; each needs its zgx equivalent found (section 5). |
| Non-harness Daemon extras | `crates/scene` (lagoon), `ui/theme_scene.rs`, `ui/chat_wallpaper.rs`, `theme/builtins`, `browser/inline_page.rs`, Windows packaging (`dist/windows/daemon.iss`, `scripts/package-daemon-windows.ps1`, uncommitted) | ~2,000 lines | See question Q6. zgx has its own themes, wallpapers and parallax plugin. |

### 3.3 Merge forecast for the shared crates

Upstream churn since the merge base on files Daemon also modified (insertions, deletions):

| File | Upstream | Daemon |
|---|---|---|
| `crates/engine/src/doc_host.rs` | +1370 −116 | +19 −2 |
| `crates/doc/src/schema.rs` | +1077 −20 | +135 −8 |
| `crates/engine/src/sessions.rs` | +810 −75 | +400 −11 |
| `crates/engine/src/rpc.rs` | +730 −48 | +483 −26 |
| `crates/doc/src/transcript_delta.rs` | +617 −14 | +1 |
| `crates/mcp/src/tools.rs` | +430 −109 | +9 −2 |
| `crates/engine/src/managed.rs` | +396 −11 | +4 |
| `crates/rpc/src/lib.rs` | +150 −23 | +131 |
| `crates/proto/src/agent.rs` | +35 | +85 −1 |

None of the 74 files Daemon modified was deleted upstream. `sessions.rs`, `rpc.rs` and `schema.rs` are where the merge will need care.

## 4. Can harness mode be a plugin instead of a second mode?

First read, to be confirmed by the research steps below.

**What a plugin could carry:** the pages (Missions, Mission Control, Automations, Software Factory, Worktrees, Custom models) through `pages.add`; panel tabs (shared files, Ledger, roster) through `panel.tabs`; composer and header additions through selectors; settings pages; the Droid-only slash commands; background work through a service.

**What a sandboxed plugin cannot carry, as documented:**

- Plugin context gives a chat's messages as `{ role, text }` only. Droid's transcript parts (spec review, agent groups, lead cards, pinned messages, branch choice) need the full part stream.
- There is no documented plugin call to register a **harness** or to read mission/workstream state from the engine. A service runs Luau and named programs; it is not a Rust driver.
- Replacing the chat screen needs `ui.replace`, which "runs as Zeron's own code" and replaces the screen for every harness.

Built-in plugins get no extra reach (2.1), so a plugin alone cannot be harness mode.

**Recommended shape (pending Q1): an official "Daemon" template plus a host module.**

1. The Droid driver, engine glue and wire types stay in Rust in the shared crates, as now.
2. A Rust host module, a new file `apps/zgx/src/droid.rs`, exposes missions, workstreams, automations and Droid session state to scripts (2.3). Upstream edits: two lines in `main.rs`.
3. The UI is an **official template** in `apps/zgx/ui/templates/daemon/`: new screens for Droid's pages, and Daemon's versions of only the default files that must differ (shell frame, sidebar, chat session, composer). Upstream edits: one entry in `OFFICIAL`. Everything not overridden is Zeron's and updates with each merge; `.base.json` names the overridden files upstream has since changed.
4. Small, self-contained extras that fit the sandbox (a usage ring, a status badge) can be plugins.

Why this over patching `ui/screens/` in place: it is AGENTS.md's "new files over rewrites" taken to its end. Merges never conflict in the UI, because Daemon's files are never Zeron's files, and the staleness guard replaces hand-diffing. Why over a plugin: full transcript parts, a harness of its own and whole-screen layout are outside the sandbox.

**On "no two modes":** with a template, the mode switch and `harness_mode.rs` go away. Daemon's template is the interface, and Zeron v3 and v2 remain as the stock templates a user can switch to from the View menu, at no cost to Daemon. Inside Daemon's template, every other harness (Claude Code, Codex, …) still works, since their chat code is inherited. Whether Daemon's template is Droid-first with its own layout, or Zeron's layout with Droid pages added, is Q1.

### 4.1 Decided shape (user, 2026-11-14) and what R11 found

**Order of preference for every Droid feature:**

1. **A Daemon plugin**, with the plugin system extended where it falls short. Pages, panel tabs, sidebar additions, settings.
2. **A template file** for what is layout or chat rendering and can't be a plugin (Droid's transcript parts, composer additions).
3. **An in-place edit to Zeron's file**, only as a small hook when 1 and 2 can't do it.

**R11: extending plugins is small hooks, and upstream already shows the pattern.**

- `apps/zgx/src/plugins/github.rs` is the model: "A plugin's GitHub, lent by proxy". The host keeps the engine watch (`WatchCheckoutChangeRequest`), checks the plugin's permission on each ask (`may("github.write")`), and writes what it hears to shared state `plugin.<id>.github` that only that plugin reads. Agents' usage, accounts and models work the same way (`plugin.<id>.agents`, engine side in `crates/engine/src/plugins/agents.rs`).
- A Droid API for plugins is the same thing again: a new file `apps/zgx/src/plugins/droid.rs` that watches Daemon's mission, workstream and automation RPC and writes `plugin.<id>.droid`, plus calls for the actions.
- **Upstream lines to touch for one new permission** (say `"droid"`):
  - `apps/zgx/src/plugins/grants.rs:248`: one name in a match arm.
  - `crates/engine/src/plugins/manifest.rs:50` (`KNOWN_PERMISSIONS`) and `capability.rs:53` (`OUTSIDE_SANDBOX`): one line each.
  - `apps/zgx/ui/screens/plugins/words.luau`: the consent sheet's sentence for it.
  - `apps/zgx/plugins-sdk/zeron.luau` (1,383 lines): the `zeron.droid.*` helpers, or a separate `droid.luau` the plugin requires, to leave the SDK untouched.
  - `apps/zgx/src/plugins/mod.rs`: `pub mod droid;` and its install call.
- **Pages and tabs:** `zeron.page { id, title, icon?, build }` (`zeron.luau:92`). Zeron draws a placeholder for each page or tab that only its plugin may fill (`grants.rs:251-252`, `page_selector`, `tab_selector`), so a page is the plugin's whole area. The design system is "lent to plugins" (`grants.rs` SHARED_READ comments), so a plugin's components look like the app's.
- **Sidebar additions** (a Workstreams section with lead rows): `ui.add` before or after `#sidebar` parts.
- **Not plugin work:** how a Droid chat's own parts draw inside the transcript (spec review, agent groups, lead cards, pinned message, branch choice). That is R2, and lands in tier 2 or 3.
- **Still unread:** how a plugin page gets a sidebar entry and where it sits; whether a built-in plugin can be allowed without the consent sheet (Daemon's own plugins should be on from first launch); whether a plugin can be heavy (Mission Control's views are 2,295 lines of GPUI) without cost, see `zeron.luau:359` (per-place build cost is measured).

### 4.2 R11b: plugin pages, proven by upstream's GitHub plugin

- `plugins-builtin/github` is a data-heavy built-in plugin with a full page: `zeron.page { id = "pulls", title, icon = "pull-request", build }` (`init.luau:99`) draws a pull-request board (`board.luau`, `pulls.luau`, `viewer.luau`, `card_row.luau`), "listed in the sidebar", with **the page's own side panel** where a pull request opens as a tab (`zeron.context("panel")`, `open_tab`). It also badges sidebar rows (`badge.luau`), adds panel rows (`panel_row.luau`) and fills Git's slots. This is the worked example for Mission Control, Automations and Workstreams pages: read it before designing them.
- A plugin is many files (`init.luau` is 109 lines; the rest are modules it requires), so a large page is fine structurally.
- The design system is granted to every plugin as a package: `host.package("ds", ds).grant_all_plugins(Capability::Package("ds"))` (`src/plugins/mod.rs:836`). Plugins use Zeron's real components.
- Built-ins live in `apps/zgx/plugins-builtin/` (`builtin_dir`, `mod.rs:858`). Daemon's go there as new folders.
- **Consent, still open:** `crates/engine/src/plugins/capability.rs:138` `inside_sandbox`: an install "of your own" is granted without asking only for in-sandbox permissions; anything in `OUTSIDE_SANDBOX` (commands, service, mcp, `ui.replace`, the account and send permissions) asks. Whether Zeron's built-ins skip the sheet was not found; grep `builtin` in `crates/engine/src/plugins/` (store, install). If they don't, Daemon adds a pre-grant for its own ids (one small engine hook).
- **Dev loop for free:** `ZERON_ZGX_DEV_PLUGINS=<folders>` loads plugin folders into a fixture window with everything granted and no engine (`mod.rs` `dev_plugins`). Useful for building Daemon's pages against stub data.

### 4.3 R2: how zgx draws a chat, and what that means for a Droid chat

- `apps/zgx/src/chat.rs` (8,176 lines) watches the engine's `WatchDocMessages` (the same doc the GPUI app reads) and republishes it to scripts as `chat.messages` in `ds/transcript`'s message shape, plus `chat.session` (`harness`, `model`, `effort`, `access`, `plan`, `running`, `context`, `ask`, `queue`, `todos`, `tasks`) and `chat.draft`.
- Part kinds the host emits: `text`, `reasoning`, `tool` (whose call kind is `exec`, `mcp`, `search`, `todo`, `visual`, `run`, `image`, or **`unknown`** with the tool's `name`), `interrupt`.
- Daemon added almost no new part kinds to the doc (`crates/doc/src/parts.rs` diff is id bookkeeping and a `MissionWorker` no-op). So **a Droid chat's transcript is standard parts and should draw in zgx's stock chat as it is.** Droid's tools arrive as `unknown` calls drawn by name.
- What is Droid-only therefore comes from elsewhere, not the transcript stream: the mission doc (`crates/doc/src/mission.rs`), the Droid session store (`crates/engine/src/droid_session.rs`, `proto/droid_session.rs`) and RPC watches. Those are exactly what the plugin proxy (4.1) carries. The GPUI cards built on them (spec review, lead cards, agent groups, branch choice, pinned message) need, per card, one of: a plugin node placed at `.message` or `#chat-composer`; a tool-name mapping in `chat.rs` (`:5433`-`:5591` is where `unknown` calls are titled); or a template file. Decide per card in the ledger.
- Subagents and side chats already have a zgx home: `screens/chat/lanes.luau` ("production's session_lanes.rs"), with `chat.open_lane` watching a second chat beside the open one, and spawn chips opening subagent tabs. The details card is off for now upstream (`chat_lanes_enabled` false). ADR 0004 (a Droid child session is a Zeron child chat) means Droid children should appear there with no extra work; verify in phase 1.

### 4.4 The placement rule (user-approved 2026-11-14: "go with this definition", no need to ask per piece)

This replaces 4.1's order of preference. For each Droid piece:

- **It adds something beside Zeron's UI → a Daemon plugin.** A card after a message, a banner over the composer, a chip in the header, a panel tab, a page.
- **It changes how one of Zeron's own pieces behaves or draws → not a plugin.** A plugin sees a message only as id, role and text, places one node per match, and can be switched off by the user: the wrong home for something the chat depends on. Then, in this order:
  1. **A small hook in Zeron's file**: add a named slot or element, or pass one more field through the host, and fill it from a Daemon plugin. A few lines in an upstream file.
  2. **A template file** (Daemon's own copy of the whole file), only when most of the file would differ anyway. The chat files (`screens/chat/session.luau`, `composer.luau`, `ds/transcript`) are the ones upstream changes most, so a copy goes stale on nearly every merge.
- Before either: **if Zeron v3 already does it, use Zeron's** (Q2).

Expected sorting, to be confirmed piece by piece in section 5 (expectation, not yet checked against zgx's code):

| Piece | Likely home | Why |
|---|---|---|
| Missions, Mission Control, Automations, Software Factory, Workstreams pages; worktrees, custom models, defaults settings | Plugin (pages, settings) | Same shape as the GitHub plugin's page |
| Roster, shared files, Ledger, listeners, PRs | Plugin (panel tabs) | Same shape as GitHub's panel tabs |
| Pinned message, workstream and composer banners, branch choice | Plugin | Additions around the composer or transcript |
| Lead cards, an agent's report drawn as that agent's message | Hook + plugin | Changes how a message draws; needs per-message data plugins don't get |
| Agent groups | Hook in `src/chat.rs` (corrected, see 5.5) | zgx folds transcript entries in the Rust host; no agent-group fold exists |
| Spec review | Check Zeron's first | zgx has review comments on files and the composer (`chat/comments.luau`, `files/comments.luau`, `zeron.compose_comment`) |
| Autonomy picker, mode defaults | Hook | Inside Zeron's composer pickers, which already carry `access` and `plan` |
| Queue and steer | Zeron's own | zgx has its own queue (`chat.queue`, `chat/held.luau`) |
| Rewind, compress, handoff note, create skill, loops, search | Unknown | Not looked at yet |

### 4.5 Built-in plugin consent (answers 4.2's open item)

Zeron's own plugins need no consent sheet. `crates/engine/src/plugins/scan.rs:312` `builtin_entry`: "allowed exactly what its manifest asks (a new version's asks come with it), on unless you turned it off, its author Zeron". The app tells the engine its folder with `SetBuiltinPlugins` (`crates/engine/src/plugins/mod.rs:1742`); a built-in's id is reserved (`lifecycle.rs:257`) and it updates only with the app. So **a folder in `apps/zgx/plugins-builtin/` is on from first launch with every permission it asks, out-of-sandbox ones included (service, commands, a new `droid` permission).** No engine hook needed. The user can still turn one off on the Plugins page; whether Daemon's should be un-turn-off-able is a later, small question.

### 4.6 R10: upstream's ACP path against Daemon's Droid driver

- Upstream's `crates/harness/src/acp/mod.rs` (8,317 lines) is a generic Agent Client Protocol client: `initialize`, `session/new` or `session/load`, `session/prompt` per turn, `session/update` mapped to `AgentEvent`s, permission requests, steering, `session/cancel`. Chat only: nothing for missions, workstreams, child sessions, automations or Droid's daemon.
- Its own header says it is "KEPT ONLY for agents built ground-up on ACP" (Grok, Devin, Hermes, fx, Antigravity), and that Pi, Claude, Codex and Cursor moved to **native drivers** "after adapter-mediated ACP kept manufacturing done-status bugs the native wires don't have". Droid appears only as a registry agent with sign-in workarounds.
- **Recommendation: keep Daemon's native driver whole; take nothing from the ACP path.** Upstream's own direction is native drivers, and Daemon's is the only one that speaks to `droid daemon`. "Best of both" reduces to one merge-time check: that Daemon's driver implements whatever the `Harness` and `TurnControl` traits gained upstream since `3a6c7aa3` (`stop_turn`, steering mailbox, background waits), so a Droid chat behaves like the other native harnesses in zgx's stock chat.

### 4.7 What zgx's chat already has (keyword and host-action survey)

Host calls scripts can make: `chat.{open, open_lane, send, interrupt, respond, configure, queue, queue_edit, queue_finish, retry, stop_task, stop_waiting, remove_held, question_back, refs, catalog}` and `sessions.{create, fork, rename, delete, link, seen, sleep, collapse, places, …}`.

| Daemon piece (GPUI file) | In zgx | Consequence |
|---|---|---|
| Queue, steer (`harness/droid_queue.rs`, `queue.rs`) | Yes: `chat.queue*`, steer in `composer.luau` and `asks.luau`, held sends | Use Zeron's; check Droid's driver feeds it |
| Fork (`shell/droid_rewind.rs` does rewind and fork) | Fork yes (`sessions.fork`, lanes); **rewind: nothing** | Rewind is Droid-only: plugin menu item + host call |
| Compress (`shell/droid_compress.rs`) | Compaction is drawn in `session.luau` and `chat.rs` | Check whether a manual compact action exists; else a plugin command |
| Children, subagents (`shell/droid_children.rs`, `droid_subagents.rs`) | Yes: lanes, side chats, subagent tabs | Use Zeron's |
| Todos, background tasks (`harness/background_tasks.rs`, `progress_view.rs`) | Yes: `chat.session.todos`, `.tasks`, `chat.stop_task` | Use Zeron's |
| Skills, slash commands (`harness/commands.rs`, `create_skill.rs`) | Yes: `completions.luau`, `invocations.luau`, `zeron_commands.luau` | Re-check each Droid command against deviation 33 |
| Pin, rename, archive | Yes | Use Zeron's |
| Context usage, cache row | Usage in composer and lane tab | Compare with Daemon's cache-% row |
| Worktrees (`harness/worktrees_page.rs`, `worktree_rules.rs`, `shell/workstream_branch.rs`) | Worktree shown in composer and lanes; no worktrees page seen | Page is a plugin; branch choice per 4.4 |
| Folder trust (`harness/folder_trust.rs`) | `trust` appears in `chat.rs`, `sessions.rs`, `chat/init.luau` | Read before porting |
| Automations, schedules | **Nothing** | Plugin page, whole feature |
| Custom models, OpenCode Go/Zen (`custom_models_page.rs`, `custom_model_form.rs`, `go_usage_ring.rs`) | **Nothing**; Providers settings page exists | Plugin settings page; ring is a plugin node at `#chat-composer` |
| Handoff note, loops/goal, session search (`droid_handoff_note.rs`, `droid_loops.rs`, `droid_search.rs`) | **Nothing** by these names; chat has `find.luau` (in-chat find) | Plugin pieces; check search against the command palette |

"Yes" means the name appears in zgx's chat code; behaviour has not been compared with Daemon's yet. That comparison is R8.

### 4.8 R6: engine and sign-in (first pass)

- `apps/zgx/src/engine/manager.rs` is "the one place that starts, restarts and refuses engines". Two modes:
  - **`beta` feature** (how Zeron ships zgx as the app): manages the app's own engine as the GPUI app does (`crates/engine/src/managed.rs`, `crates/launch`), data in `ZERON_DATA_DIR` or `~/.zeron` (`%LOCALAPPDATA%\Zeron` on Windows), port `ZERON_IPC_PORT` or 27654 (27655 is "Zeron v3's on Windows"). Production sign-in only.
  - **Development builds**: a staging engine on port 27871 with data in `~/.zeron-staging`, started from `target/debug/zeron-engine`; the production port and data dir are refused unless `ZERON_ZGX_ENGINE_PRODUCTION=1`.
  - Overrides: `ZERON_ZGX_ENGINE_PORT`, `_DATA`, `_BIN`, `_HOME`, `_SPAWN=0`, `ZERON_ZGX_ENV=production`, `ZERON_ZGX_EDGE`.
- **For Daemon:** build with `beta` (or a Daemon feature beside it) so the app manages Daemon's own engine and data dir. To do: find where Daemon's GPUI build names its data dir and port today (crates/cli paths, `crates/launch`) and where `manager.rs` hard-codes Zeron's, so the two agree. For a first run in phase 1, the env overrides are enough: point `ZERON_ZGX_ENGINE_BIN` at Daemon's engine and `_DATA`/`_PORT` at Daemon's.
- **No account works upstream already.** `main.rs:612`: a launch "without an account opens the main window too: it works without one"; `main.rs:1411`: "Setup finished without an account opens the main window". ARCHITECTURE.md's `WorkspaceScope::Local` is the store for it. So Q6 (skip intro and sign-in, local profile) is choosing an existing path at launch, not building one. To do: read `main.rs:600-640` for what decides intro vs setup vs main, and make Daemon's launch go straight to main.
- Debug-build caveat from memory entry `zgx-wait-for-windows`: zgx needed one line for `HarnessId::Droid` in `apps/zgx/src/updates.rs` (already in Daemon's tree); upstream changed that file by 5 lines since, so expect a trivial conflict.

### 4.9 R5: zgx's shell against Daemon's harness-mode layout

**zgx's shell** (`ui/screens/shell/init.luau`, 715 lines):

- Sidebar to the window's top (`ds/sidebar.luau`, 5,283 lines): New chat and search, pinned sessions, each project's sessions under it, your own sections, drag and drop, two densities, the user at the foot. A row's leading slot says which agent; its corner says its state (working ring, question, approval, failure, unseen) or its age; under the pointer the corner is the archive button.
- Page beside it by route (`route.luau`): only `home`, `session/:id`, `settings/:page`, plus plugin pages. One composer travels between a new chat and a session.
- Top bar: session tabs (`session_tabs.luau`), one per chat or per split of up to 6 chats.
- Right panel per session (`panel/init.luau`): tabs of files, terminals, browser, previews, and plugin tabs; an empty page offering what can open; "+".
- **Declared plugin hooks:** `shell.sidebar`, `sidebar.actions`, `rail.actions`, `titlebar.actions`, `shell.page`, `shell.files`, `settings.nav`, `settings.page`, and the slots `shell.page` and `settings.nav`. Each shell part is its own module "so a trusted plugin can replace one whole".
- Keys already taken: ⌘N, ⌘K, ⌘, , ⇧⌘P, ⌘B, ⌘R, ⌘1–9, ⌃Tab, ⌘⇧A, ⌘E, ⌘J, ⌘/, ⌘U, ⌘W, ⌘[ ⌘].

**Daemon's harness mode** (`docs/design/harness-mode.md`, then ADR 0003):

- A second mode with its own toggle. "The split is the harness": Droid chats show only in harness mode, every other harness only in Zeron mode; sidebar, archive, palette, model picker and MCP spawn targets are all filtered by mode.
- Sidebar: Zeron's, plus footer/nav entries for Missions, Mission Control, Automations, Workstreams; a Workstreams section of lead rows.
- Right pane: Zeron's, plus Mission, Agents (roster), PRs, Automations, shared files, Ledger tabs.

**History worth knowing:** the 2026-11-01 design said "Zeron's design language first: where Zeron already has a pattern, it wins". ADR 0003 (2026-11-03) reversed it: Factory's app decides layout. The user's Q2 answer (2026-11-14) moves back toward the first: Zeron's where it already does the job, mockup and decide where it doesn't. **ADR 0003 and AGENTS.md's "Native, not a wrapper" section need a superseding ADR** when the plan is approved; draft it, don't edit them silently.

**What follows for zgx:**

| Harness-mode piece | zgx | Placement (4.4) |
|---|---|---|
| Mode toggle, per-mode selection memory, `Mode::admits` filters | No modes | Dropped. **Consequence: Droid chats sit in the same sidebar as other harnesses' chats.** This follows from the user's "Droid as an ordinary harness" (Q1); confirm once, since it reverses the old "full decoupling" principle. The sidebar's own filter (`zeron.sidebar.filter`, statuses and by) could offer "Droid only" if wanted. |
| Sidebar nav entries (Missions, Mission Control, Automations) | `zeron.page` lists a page in the sidebar | Plugin |
| Workstreams section with lead rows, flag mark, corner state, hover roster | Hook `shell.sidebar`; rows are `ds/session_row`; corner states already exist for question, approval, working | Plugin at `shell.sidebar`; reuse `ds/session_row`. Whether leads then leave the plain list needs a filter hook: check |
| Right-pane tabs (Agents, PRs, Automations, Mission, shared files, Ledger) | `panel.tabs` | Plugin |
| Lead's ··· menu items (Workstream settings…) | `zeron.menu`, `titlebar.actions` | Plugin |
| New Workstream dialog, setting-up steps in the composer's place | Dialogs are ds components; composer replacement is a change to Zeron's piece | Dialog: plugin. Setting-up state: hook at `#chat-composer` |
| Pages (Missions list, Mission Control, Automations, Software Factory) | `shell.page` slot, plugin page with its own panel | Plugin |
| Droid-only model picker tab | `chat.catalog` gives harnesses and models from the engine | Zeron's; Droid is one more harness tab |
| Split view of up to 6 chats | New in zgx, nothing like it in GPUI harness mode | Free gain: a lead beside its agents. Consider for workstreams in the mockups |

## 5. Divergence ledger: GPUI way, zgx way, recommendation

To be filled per feature. Columns: what Daemon does today on GPUI and why it left Zeron's way; what zgx offers now; recommendation. First rows from what is already known:

| # | Area | Daemon today (GPUI) | zgx | Recommendation |
|---|---|---|---|---|
| 1 | Mode | Separate harness mode with a mode switch (`harness_mode.rs`, `shell/mode_switch.rs`), its own layout | Templates: whole interfaces laid over the default, switched from the View menu; official ones ship with the app | Pending Q1. Harness mode becomes an official "Daemon" template; the mode switch and its code are dropped. |
| 1b | Hooks into Zeron's UI | ~3,300 lines patched into 40 upstream GPUI files (`shell.rs` +1018, …), conflict-prone | Template overlay: Daemon's files replace Zeron's per file, with a staleness record | Zero in-place edits to `ui/`; override whole files in the template. |
| 2 | Themes | Custom theme families and scenes in Rust (`crates/scene`, `theme_scene.rs`, ADR 0001/0002) | Themes are JSON, shareable as plugins; wallpapers by plugin (`parallax-scenes`) | Pending Q6. Leaning: re-express Daemon's themes as zgx themes; drop the Rust scene code. |
| 3 | Slash commands | Rule: a command only for an action with no click path (deviation 33) | `chat/zeron_commands.luau`, `chat/invocations.luau`, palette | Keep the rule; re-check each Droid command against zgx's palette and menus. |
| 4 | Queue and steer | `harness/droid_queue.rs`, `queue.rs` over Zeron's queue | `chat/held.luau`, waiting toast | To research. |
| 5 | Child sessions | A Droid child session is a Zeron child chat (ADR 0004), `shell/droid_children.rs` | `chat/lanes.luau`, `lane_tab.luau` | To research: lanes may be the native fit for subagents and workstream agents. |
| 6 | Session store | Droid session state in a harness in-memory store fed only by `droid daemon` (seam 2) | `chat/store.luau`, host `chat.rs` | To research: where a second store attaches. |
| 7 | Settings pages | Custom pages in Rust (custom models, defaults, worktrees, workstream defaults) | `settings.add` pages in Luau, settings search indexes rows | Rebuild as zgx settings pages. |
| 8 | Pickers | Patched `pickers.rs`, `pickers/compact.rs`, new `pickers/autonomy.rs` | `chat/composer.luau`, `models.read`/`models.set` | To research. |
| 9 | Windows packaging | `dist/windows/daemon.iss`, `scripts/package-daemon-windows.ps1` (uncommitted) | `windows_install.rs`, `scripts/package-windows.ps1`, beta scripts | To research: rename points for Daemon branding. |

### 5.1 R8 worklist: every GPUI harness-mode file, grouped by where it is expected to land

Rows 1 and 1b of the table above predate 4.4 (they say "template"); 4.4 and 4.9 win. This worklist is the checklist for R8: for each group, read the GPUI files and Factory's source for them (`references/re/factory-map.md`, `references/factory-deviations.md`), find zgx's equivalent, and replace "expected" with a checked row in the table above. Paths are under `crates/ui/src/`. Line counts are today's GPUI Rust, a rough size of the behaviour to carry, not of the Luau to write.

| Group | GPUI files (lines) | Expected home | Checked |
|---|---|---|---|
| Workstreams: section, creation, lead | `harness/workstreams.rs` (313), `shell/workstreams_section.rs` (284), `shell/new_workstream.rs` (649), `shell/workstream_banners.rs` (171), `shell/workstream_progress.rs` (79), `harness/workstream_symbol.rs` + `shell/workstream_symbol.rs` (257), `shell/session_identity.rs` (140) | Plugin: placed before `#sidebar`, dialog, banners at `#chat-composer` (5.2) | [x] first pass |
| Workstreams: roster and agents | `harness/roster.rs` (1129), `agent_group.rs` (302), `lead_cards.rs` (196), `children.rs` (232), `subagents.rs` (188), `shell/droid_children.rs`, `droid_subagents.rs` (435), `harness/tabs.rs` (144), `shell/harness_tab_launcher.rs` (100) | Roster: plugin panel tab. Children and subagents: Zeron's lanes. Lead cards and agent groups: hook + plugin, or nothing (4.4) | [ ] |
| Workstreams: listeners, Ledger, PRs, settings | `harness/listeners.rs` (520), `listener_flow.rs` (398), `listener_mark.rs` (273), `shell/workstream_listeners.rs` (196), `harness/ledger.rs` (452), `harness/workstream_prs.rs` + `shell/workstream_prs.rs` (398), `harness/workstream_settings.rs` + `shell/workstream_settings.rs` (613), `workstream_defaults_page.rs` (233) | Plugin panel tabs and a settings page. PRs: compare with the GitHub plugin's pull-request tab first | [ ] |
| Shared folder | `harness/shared_files.rs` (514), `shared_files_keys.rs` (255), `shared_files_view.rs` (1653), `shared_transfers.rs` (665), `shared_upload.rs` (567), `photo_metadata.rs` (537) | Plugin panel tab; compare with zgx's files pane (`screens/files`) and image preview | [ ] |
| Missions and Mission Control | `mission_control/` (4,794), `harness/mission_sidebar.rs` (223), `progress_view.rs` (665), `shell/mission_view.rs` (898), `mission_v2_view.rs` (1080), `mission_header.rs` (60), `missions_page.rs` (209) | Plugin: pages and a panel tab | [ ] |
| Automations and Software Factory | `automations/` (6,745), `harness/automation_run.rs` (182), `shell/automations_page.rs` (167) | Plugin: page with its own panel; the schedule editor (1,490) is the largest custom primitive | [ ] |
| Models and defaults | `harness/custom_model_form.rs` (1050), `custom_models_page.rs` (1345), `go_usage_ring.rs` (223), `defaults_page.rs` (608), `mode_defaults.rs` (453), `subagent_defaults.rs` (159), `pickers/autonomy.rs` (138), patches to `pickers.rs` and `pickers/compact.rs` | Settings pages: plugin (`settings.nav`, `settings.page` hooks). Autonomy in the composer: hook. Ring: plugin node. Compare with zgx's Providers page and `settings/add_agent.luau` | [ ] |
| Worktrees and branches | `harness/worktrees_page.rs` (1249), `worktree_rules.rs` (415), `branch_choice.rs` (324), `shell/workstream_branch.rs` (738) | Page: plugin. Branch choice: compare with zgx's composer worktree picker and the Git plugin's branch switch first | [ ] |
| Spec review | `harness/spec_review.rs` (283), `spec_review_view.rs` (1288), `spec_comment_rail.rs` (90), `shell/spec_review.rs` (251) | Check zgx's comments (`chat/comments.luau`, `files/comments.luau`) first; else plugin panel tab + hook | [ ] |
| Session actions | `shell/droid_rewind.rs` (302), `droid_compress.rs` + `harness/compress.rs` (107), `droid_handoff_note.rs` (48), `droid_loops.rs` + `harness/loops.rs` (563), `droid_search.rs` (144), `droid_stop.rs` (134), `droid_create_skill.rs` + `harness/create_skill*` (652), `harness/commands.rs` (145), `session_markdown.rs` (94), `status_line.rs` (62), `folder_trust.rs` (24), `harness_archive.rs`, `harness_refocus.rs` | Plugin menu items and commands where zgx has no equivalent (4.7); Zeron's where it has | [ ] |
| Queue, tasks, pinned | `harness/droid_queue.rs` (344), `queue.rs` (62), `background_tasks.rs` (98), `transcript/pinned_message.rs` (216), `shell/composer_banners.rs` (30) | Zeron's queue and tasks; pinned message: plugin | [ ] |
| Session store and driver glue in the UI | `shell/droid_session.rs` (817), `harness/mod.rs`, patches to `state.rs` (+172) | Becomes the host proxy `apps/zgx/src/plugins/droid.rs` (Rust), not Luau | [ ] |
| Mode | `harness_mode.rs` (129), `shell/mode_switch.rs` (110) | Dropped (4.9) | [x] |
| Extras | `crates/scene/` , `theme_scene.rs` (500): dropped (Q4). `chat_wallpaper.rs` (221): compare with zgx's wallpaper. `browser/inline_page.rs` (207), `markdown/marks.rs` (71), `theme/builtins`: R12 | — | [ ] |

**Open design point for whoever starts R8:** one Daemon plugin or several. Upstream splits Git and GitHub and joins them with slots and menus (2.1). Leaning: a few, by feature (workstreams with missions, since they share the roster and session store; automations; models and settings), all asking the one `droid` permission. Each plugin carries its own copy of the SDK file, so shared helpers need a home: check whether a plugin may `require` a package the host grants (as `ds` is granted, 4.2), which would let Daemon grant a `droid` package of shared Luau modules.

### 5.2 R8 checked: Workstreams (section, creation, lead, children), first pass 2026-11-14

Read on `upstream/main`: `ui/screens/shell/sidebar.luau:1685`, `src/sessions.rs:17-45,419-424`, `plugins-sdk/zeron.luau:40-83`, `plugins-builtin/github/badge.luau`, `src/plugins/mod.rs:836`. Factory's side is not re-read here: Daemon's GPUI files and `references/workstream-parity.md` already trace it; re-check them when building.

| Piece | zgx fact | Placement | Open |
|---|---|---|---|
| Agents, subagents, workers have no sidebar rows | Already so: `sessions.rs:419` hides any chat with `parentChatId`, and files it under `children[parent]` with its `child_kind`. Same rule as Factory's `sYt` and ADR 0004 | Zeron's, nothing to build | Does `lanes.luau` list children whose `child_kind` is Daemon's `agent` or `worker`, or only `subagent` and side chats? If not: one hook |
| Workstreams section of lead rows | The `shell.sidebar` hook is on the wrapper around the whole sidebar (`sidebar.luau:1685`), so before/after it lands outside the list. Inside the list a plugin places by selector: before `#sidebar` (the list, a stable name) | Plugin, `zeron.place { at = "#sidebar", before = … }`, rows drawn with `@ds/session_row` | Where exactly "before `#sidebar`" lands relative to New chat, search and Pinned: look in the inspector during B2 |
| Lead rows leave the plain Sessions list | No plugin call hides a session from the list. The sidebar filter a plugin may set is `{ statuses, by }` only (`grants.rs`, `zeron.sidebar.filter`) | **Decided by the user 2026-11-14: (a).** A hook in `apps/zgx/src/sessions.rs` near `:419` files a workstream's lead under its own place, so it is listed only in the Workstreams section, never also in Sessions. A few Rust lines; matches the user's mockup and Factory | Build in B2 or the Workstreams plugin's first step |
| Row corner state (question, approval, working ring, age) | Built into `ds/sidebar` rows from the session's status | Zeron's, if a lead's status rolls up its agents' most pressing state. That roll-up is engine-side (Daemon's driver), not UI | Check what status Daemon's engine reports for a lead today |
| Hover card with the roster | Sidebar has a session hover card (`on_card`, `M.card`); GitHub adds a row to it (`card_row.luau`) | Plugin: rows added to Zeron's card, as GitHub does | Read `github/card_row.luau` for the selector |
| "Show N more" after five | Not a Zeron sidebar pattern seen | Plugin's own section draws it | — |
| New Workstream dialog | ds dialogs are available to plugins (`ds` package) | Plugin; `sessions.create({ project, config, branch, cwd, title, … })` exists for plain chats, but creating a workstream is Droid's call | Goes through the `droid` proxy, not `sessions.create` |
| Lead's ··· menu: Workstream settings… | `zeron.menu { kind = "session", … }` adds to a session row's menu; the title bar's menu is `titlebar.actions` | Plugin | Whether an item can be shown only for leads (a `when` on the menu item): check `plugin_menus.rs` |
| Setting-up steps in the composer's place; locked composer | Replaces Zeron's piece | Hook at `#chat-composer` (a slot or a `locked` field through `chat.session`), filled by the plugin | — |
| An agent's report shown as a message from that agent | Message drawing is Zeron's | Hook + plugin (4.4) | Read `ds/transcript` for how a user message's sender is drawn |

**Shared Luau modules across Daemon's plugins (answers 5.1's open design point):** the host grants packages: `host.package("ds", dir).grant_all_plugins(Capability::Package("ds"))` (`src/plugins/mod.rs:836`). Daemon can register a `droid` package of shared modules the same way and grant it to plugins that hold the `droid` permission: one more line beside that one. So several plugins by feature is workable; decide the split when B2 starts.

### 5.3 R8 checked: roster, agents, children (first pass 2026-11-14)

Read on `upstream/main`: `ui/screens/chat/lanes.luau:134-172`, `src/sessions.rs:651`, `plugins-builtin/github/init.luau:30-92`, `src/plugins/plugin_menus.rs:1-30`. Daemon's `ChildKind` is `side`, `subagent`, `agent`, … (`crates/proto/src/entities.rs:372`).

- **Daemon's agent and worker children show up in zgx with no work.** `sessions.rs:651` passes the engine's `childKind` through as it is, and `lanes.tasks` (`lanes.luau:160`) lists every child whose `child_kind` is set as a task of the parent chat, in the composer dock: running first (status working, waiting or input), finished after. So a lead's agents appear in Zeron's own task list, and opening one opens its child chat (ADR 0004). This settles 5.2's first open item.
- **Factory's roster is more than that list** (search, the groups Waiting on you / Working / Idle, each agent's live activity line, no Lead row; `harness/roster.rs`, 1,129 lines). It stays a **plugin panel tab** ("Agents"), fed by the `droid` proxy. Zeron's dock list and the plugin's roster will both show agents: check in the mockup whether that reads as duplication, and if so whether the dock list can be told to leave a lead's agents to the roster (a hook) or the roster folds into the dock (a departure from Factory: ask).
- **Hover-card roster rows:** GitHub places its row with `zeron.place { at = ".session-card-end", after = … }` (`init.luau:65`); the roster's one-line-per-agent rows go there the same way. Settles 5.2's hover-card item.
- **Sidebar row additions:** `at = ".session-title", after = …` is how GitHub puts its badge on a row (`init.luau:32`); the same place serves a workstream's question or approval mark if the row's own corner state doesn't carry it.
- **Panel details rows:** core offers the slot `zeron.panel.details` (`init.luau:89`), for a line under a session's branch in the panel home: a place for a workstream's PR count or mission state.
- **Menu items limited to leads:** `zeron.menu { kind = "session", id, label, run }` shows no condition field in the SDK's call list or `plugin_menus.rs`'s header. Still open: read `zeron.luau`'s `menu` function for a `when`/`shown`; if there is none, the item's `run` checks and the label stays for all rows (bad), or a one-line hook adds a filter.
- **Agent groups and lead cards in the transcript** (`agent_group.rs`, `lead_cards.rs`): not read against `ds/transcript` yet; zgx's transcript already has `group` and `subagent` kinds (4.4).

### 5.4 A third of the harness-mode code is Factory's decisions with no GPUI in it: keep it in Rust (2026-11-14)

Daemon's GPUI code was written in two layers: modules that decide, "as the Factory desktop app decides it", with Factory's renderer lines cited in their headers and "No drawing here"; and views that draw. Counting files under `crates/ui/src/{harness,automations,mission_control}` and Daemon's `shell/` additions:

- **No mention of `gpui`: 45 files, 12,564 lines.** Largest: `automations/schedule.rs` (1,490), `harness/roster.rs` (1,129), `custom_model_form.rs` (1,050), `automations/model.rs` (644), `shared_upload.rs` (567), `photo_metadata.rs` (537), `listeners.rs` (520), `shared_files.rs` (514), `ledger.rs` (452), `worktree_rules.rs` (415), `listener_flow.rs` (398), `branch_choice.rs` (324), `workstreams.rs` (313), `loops.rs` (294), `spec_review.rs` (283), `lead_cards.rs` (196), `workstream_prs.rs` (153).
- **Uses `gpui`: 25,373 lines** (the views).

**Recommendation: don't port the decision layer to Luau. Move it to a UI-free Rust crate and call it from the zgx host proxy** (`apps/zgx/src/plugins/droid.rs`), which hands plugins data that is already decided: the roster already grouped and ordered, the PRs already in Open / Draft / Closed / Merged, the lead's attention card already chosen, a schedule already validated. Luau then only draws.

- Why: these modules are where "Factory is the spec" lives, each line traced to Factory's code and (check) covered by Rust tests. Rewriting them in Luau would re-derive 12,500 lines of parity and lose the tests. It also shrinks the plugins to views, and shrinks the Luau to write from ~38,000 lines' worth of behaviour to ~25,000 lines' worth of drawing.
- How: a new crate (say `crates/droid-view`, new files only), the modules moved with `git mv`, `crates/ui` re-exporting them so the frozen GPUI app still compiles. `apps/zgx` is its own workspace but can depend on root crates by path (check how it already depends on `zeron-proto` or the engine's types, if it does; if it depends on none, the proxy's logic can instead run **in the engine** behind new RPC methods, which also serves other devices).
- To check before committing to it: (1) which of the 45 files lean on `crates/ui` internals (`crate::state`, theme types) and need untangling; `grep -n "use crate::" <file>`; (2) whether they have tests today; (3) whether `apps/zgx/Cargo.toml` can take a path dependency on a root crate without pulling GPUI.

**How Zeron itself splits it (asked by the user 2026-11-14).** Zeron's core keeps data shaping in Rust and drawing in Luau: `apps/zgx/src/chat.rs` (8,176 lines) builds transcript rows, folds them and titles tool calls; `sessions.rs` (3,093) sorts and places sessions; Luau draws and holds view state. Zeron's *plugins* (Git, GitHub) do their logic in Luau (`gh.luau`, `pulls.luau`, `service.luau`) only because a plugin cannot add Rust. Daemon is a fork and can, so keeping decisions in Rust is Zeron's core pattern, not a departure.

Keeping it in Rust changes neither behaviour nor look: it is the same code that decides today, and the drawing is Luau either way. Trade-offs: a rule change needs a Rust rebuild (Luau hot-reloads); Daemon's plugins then need Daemon's host, so they are not installable on stock Zeron (already true once they ask the `droid` permission). **Per file, not all 45:** rules over data (roster grouping, PR grouping, lead cards, listeners, Ledger, worktree rules) stay in Rust; logic that is really the live state of a form being typed into (`custom_model_form.rs`, parts of `automations/schedule.rs`) may be better in Luau beside its inputs, with validation still callable in Rust. Sort the 45 on that line during the 5.4 checks.

**Decided 2026-11-14 (the user leaned to keeping it and asked for the long-run call): rules stay in Rust.** The "one language, one folder" cost is answered by layout, not by a rewrite: one Rust module per feature in the UI-free crate, one plugin folder per feature, the same names on both sides (`roster.rs` ↔ `roster.luau`), and the proxy between them thin (no rules in it). Long-run reasons: Factory changes its rules and Daemon must re-sync them, which is safest where each rule cites Factory's line and has a test; Rust rules can run off the UI thread and can later serve the engine, other devices and the mobile apps, which share the Rust crates; and it matches how upstream's own core is split, so upstream's future changes to the host keep fitting.

### 5.5 R8 checked: listeners, Ledger, PRs, and the lead's transcript pieces (first pass 2026-11-14)

What each is, from Daemon's module headers (Factory's renderer lines are cited there):

| Piece | What it is | Decision layer (Rust, keep, 5.4) | Drawing on zgx |
|---|---|---|---|
| Listeners | A workstream's listeners, each configured in the shared folder at `listeners/<slug>/listener.json`; a badge shown on the roster's filter chip, the PRs tab and the automation pane | `listeners.rs`, `listener_flow.rs` | Plugin: badge component reused in the roster tab, PRs tab, automations page; hover card; the line above an agent's composer saying what started it (a node before `#chat-composer`) |
| Ledger | The lead publishes `ledger/progress.json` to the shared folder; a "Migration" tab draws it | `ledger.rs` | Plugin panel tab |
| PRs tab | Every pull request the lead and its agents recorded, grouped Open, Draft, Closed, Merged, the last two folded, newest first; state from the provider once read (Zeron's change request), else from what the sessions last did | `workstream_prs.rs` | Plugin panel tab. **Overlap to resolve (AGENTS.md "Overlaps: best of both"):** upstream's GitHub plugin already has a pull-request board page, a viewer tab and badges, fed by `gh` and cached in its database. Read `plugins-builtin/github/{board,pulls,viewer}.luau` beside Factory's PRs tab before building: the workstream's tab may be the GitHub plugin's rows filtered to the workstream's sessions, added through a slot or menu the GitHub plugin offers, with Daemon's grouping |
| Agent group | The lead's agent tool calls (SpawnAgent, SendMessage, InterruptAgent, RenameAgent, ArchiveAgent) folded into one transcript line with a count in Factory's words | `agent_group.rs` | **Not already in zgx** (4.4's "maybe nothing" was wrong: the `group` kinds found are the sidebar's and Git's, not the transcript's). zgx folds transcript entries in the host, in Rust (`src/chat.rs:277-386`, `Folding`, `fold_off`). So this is a **hook in `chat.rs`** where runs of tool calls are folded, calling Daemon's `agent_group` rule for a Droid lead's chat; the folded row then draws with Zeron's own fold component |
| Lead cards | Above the lead's composer: the attention card (the agent that has waited on you longest, "{count} waiting", View Agent) and the activity line ("{count} agents working", View agents) | `lead_cards.rs` | Plugin: nodes before `#chat-composer`, reading the decided card from the proxy. Zeron's composer dock already shows a chat's tasks and asks (`ds/composer_dock`, `lanes.tasks`): compare in the mockup, since both sit above the composer |

### 5.6 R8 checked: queue, pinned message, PRs, shared folder, branch choice, spec review, shared Luau (first pass 2026-11-14, session 4)

Read in the worktree (upstream v0.3.4 merged): `apps/zgx/src/chat.rs:1636,1998,3033-3070`, `ui/ds/composer_dock.luau`, `ui/screens/chat/{asks,comments,where,held}.luau`, `plugins-builtin/github/{board,panel_row}.luau`, `ui/ds/file_tree.luau`, `src/plugins/mod.rs:826-838`, and the headers of the GPUI files named. Factory's side is what those GPUI headers cite; not re-read.

- **Shared Luau for Daemon's plugins (answers 5.1's open point and B2's "shared-package check"): yes, one line.** `lend_design_system` (`src/plugins/mod.rs:833`) is `host.package("ds", dir).grant_all_plugins(Capability::Package("ds"))`, and Git requires it as `@ds/panel_home`. A `droid` package of Daemon's own Luau modules (roster rows, state marks, the `zeron.droid` helpers) can be lent the same way from a Daemon folder, so several Daemon plugins share code without copies. It lends code only; data still needs the `droid` permission. So B2's `droid.luau` goes in that package, not in each plugin's folder. Not checked: whether a package can be granted to named plugins only (`grant_all_plugins` is the only call seen).
- **Queue: zgx shows Zeron's queue, not Droid's. A difference from Factory to decide.** zgx's deck (`ds/composer_dock.luau`) lists the engine's waiting messages (`WatchWaitingMessages`, `chat.rs:1998`): one list, rows with Edit, Remove, drag to reorder and one action, "Steer" while the agent runs and the harness steers (Droid says it does, `droid/mod.rs:896`), else "Send next" (`queue_op`, `chat.rs:3033`). Daemon's GPUI panel (`harness/droid_queue.rs`, Factory's `J0a`, R:345793-346050) shows Droid's own queue from the session store: two groups ("Steering messages" for this turn's next boundary, "Queued messages" for after it), "Clear all", Send now, and what a stop paused, kept under "Queued messages"; it goes through `DroidSessionAction` (`engine/src/droid_session.rs:112-122`). In zgx today a message sent mid-turn waits in Zeron's queue, so: no two groups, a message queued from Factory's app or the CLI is not shown, and the stop-paused state has no home. B1 found the stock queue "works"; it was not compared with Factory then. Ways: (1) a hook in `chat.rs` that, for a Droid chat, fills `chat.session.queue` from `WatchDroidSession`'s queued messages and sends the row actions to `DroidSessionAction`, plus a `group` on a row so the deck can head the two groups (hook in `composer_dock.luau`); zgx's reorder has no Droid call and would be off for Droid; (2) keep Zeron's queue and record the deviation. **Superseded the same day:** the user said to forget Factory's app and the CLI as other clients and to reframe. With Daemon the only client, both queues hold only the person's own messages, and Zeron's also freezes on a stop (`doc_host.rs:687`, `interrupt_and_pause_queue` `:5126`), so what is left is: Zeron's is one list with a Steer button and drag to reorder; Factory's is two headed lists (steering now, queued for after) with Clear all and no reorder. **Asked of the user as: keep Zeron's queue for Droid chats as it is (lean, per "where Zeron already does it, use Zeron's", with a deviation row), or add the two headings and Clear all.** Not compared: what a mid-turn Enter does by default in each (Zeron queues; Factory's default not re-read).
- **Pinned message: nothing like it in zgx** (no sticky user message in `ds/` or `screens/chat`). It changes how the transcript draws while scrolling (it measures a bubble against the top edge), so by 4.4 it is a small hook in zgx's transcript that exposes "the last user message scrolled above the top" and a plugin node that draws the line, not a plugin alone. Read `screens/chat/session.luau`'s scroll state before sizing it.
- **A workstream's PRs tab: Daemon's plugin, built from the GitHub plugin's parts.** The GitHub plugin has a project board (Authored, Reviewing, All; `board.luau`), a viewer that opens a pull request in the panel (`viewer.luau`), a sidebar badge and a panel-home row for the session's one pull request (`panel_row.luau`, in core's slot `zeron.panel.details`). None lists "every pull request the lead and its agents recorded, grouped Open, Draft, Closed, Merged" (Factory's `jcu`, R:902396). So the tab is a Daemon panel tab whose rows come from the Droid proxy and whose state comes from `zeron.github` (`github` permission), reusing `@ds/badge` `PullRequest`; opening a row should hand off to the GitHub plugin's viewer if it offers a slot or menu for that (not checked), else `links.open`.
- **Shared folder: Daemon's panel tab over `@ds/file_tree`.** zgx's files pane is a project checkout's tree with git status (`screens/files`, `ds/file_tree.luau`, virtualized). A workstream's shared folder is Droid's document store (tree from document paths, kinds, sort, search, uploads and transfers; R:552740-553130), not a checkout, so the files pane itself doesn't fit, but its tree component is lent through `@ds`. A plugin reads files only as tokens under `files.read`, so the folder's listing and transfers go through the Droid proxy. To check when building: whether `ds/file_tree` takes rows that aren't a project's (its header says "a project's files"), and what a plugin tab can use to preview an image or a document.
- **Branch choice: New Workstream keeps its own field.** zgx's `screens/chat/where.luau` is the new-chat location picker (device, project, local checkout or worktree, ref from `ListRefs`). Factory's New Workstream has its own rules (where the orchestrator starts `nKd` R:860892, what a worktree may not do, how a failed switch reads; `harness/branch_choice.rs` keeps them in Rust per 5.4), so the dialog is the plugin's, drawing the same chip look, with the decisions asked of the host. Whether `where.luau`'s ref list can be reused as a component by a plugin: not checked.
- **Spec review: Zeron's comments are a different thing; the Plan tab stays Daemon's.** zgx's review comments (`chat/comments.luau`, `files/comments.luau`) attach file-and-line comments to the next message as a text block. Factory's spec review (`ZJl`, R:539898-540570) comments on selected text of a rendered spec, keeps cards in a margin rail, and answers Droid's pending question with "Approve Spec" or "Keep iterating". Shared: nothing but the idea. So: a Daemon panel tab ("Plan") fed by the proxy, answering through `chat.respond`. To check when building: whether a plugin tab can render Markdown with text selection (`ds` Markdown) and place a floating bar over a selection; if not, that is a hook or a zgx ask. zgx's own plan mode (`chat.session.plan`, the deck's Todo tab) is the todo list, not a spec.

Worklist rows this touches: "Queue, tasks, pinned", "Spec review", parts of "Workstreams: listeners, Ledger, PRs", "Shared folder", "Worktrees and branches". All stay unticked: this pass read zgx's side and Daemon's headers, not Factory's code again, and none is designed.

### 5.7 R8 checked: session actions (first pass 2026-11-14, session 4)

Read: the plugin SDK's own list of what a plugin can do (`plugins-sdk/zeron.luau:20-140`), `ui/screens/chat/zeron_commands.luau`, `invocations.luau`, `ui/screens/shell/palette.luau`, the slots core offers, `crates/harness/src/droid/commands.rs`, and the headers of the GPUI files. zgx's side only; Factory's is what the GPUI headers cite.

**What a plugin cannot add today (each is a hook or a framework ask, so each needs a decision before the session actions are built):**
- **A `/` command.** The composer's list is the agent's commands and skills from the engine (`chat.invocations`) plus Zeron's own fixed list (`zeron_commands.luau`); the SDK has no command call. Daemon's kept commands (`/compress`, `/handoff`, `/context`, `/create-skill`, `/readiness-report`, `/readiness-fix`, `/migrate`; deviation 33) were run by the GPUI shell. On zgx the natural home is below the UI: the Droid driver already supplies a Droid chat's `/` list (`harness/src/droid/commands.rs`), so it can list these too, and the engine can run the ones that need no screen when the message arrives (`/compress` is one call, `compact_session`). No upstream UI file changes. The ones that open something (`/create-skill`'s dialog, `/handoff`'s new chat, `/context`'s card) still need a way to tell the window, which the Droid proxy can carry as an event the plugin reacts to.
- **A palette entry or search source.** `palette.luau` has no plugin hook (sessions, actions, settings pages, toggles). Droid's session search (`daemon.search_sessions`, content matches with a snippet; `shell/droid_search.rs`) therefore needs a small hook in the palette (a slot for extra result groups) or lives on a Daemon page. zgx's palette already finds every session by title, archived too; what Droid's adds is matching on content.
- **A dialog over the window.** `ds/dialog.luau` exists and `@ds` is lent, but a plugin places nodes only at selectors or in its own tabs and pages; **checked: a plugin can raise one.** The built-in Git plugin uses `Dialog` in `changes.luau`, `history.luau` and `view.luau`, so Rewind's picker, Create skill and New Workstream can be dialogs raised from the plugin's own nodes. Not read: how Git opens it (from a node it placed, so a dialog raised from a session-row menu item with no node of the plugin's on screen is still unchecked).
- **A menu on a message.** `zeron.menu` kinds are a session's row, a file's row and other plugins' menus; nothing on a message. Rewind picks one of the person's messages from its own list (Factory's modal does too, `fWd` R:858840), so it needs none: a session-row menu item "Rewind" opening the picker is enough.
- **A key.** No plugin call takes a key, so Escape's "Stop agent?" confirmation (`shell/droid_stop.rs`, R:876840-876900) is a hook where zgx handles Escape in a chat, or is left as Zeron's stop (immediate). Zeron's Stop button already stops at once, as Factory's button does; only the Escape confirmation differs.

**What fits a plugin as it is:**
- Loops: a pill placed at `#chat-composer` with its list (Pause, Resume, Stop), fed by the proxy (`harness/loops.rs`, R:451440-451960).
- The handoff note on an empty continued chat: a node placed in the empty session, text and link from the proxy.
- The status line above the composer (compacting, a model retry): a node at `#chat-composer`; compare first with what zgx's own working line says for compaction (`session.luau` draws a compaction), so the two don't both speak.
- Rewind, compress, handoff as items in a session row's menu (`zeron.menu { kind = "session" }`), each a proxy action. Rewind opens a new chat on the fork and archives the old one: `zeron.open { session }` exists ("navigate"); archiving and putting the message back in the composer (`zeron.compose`, "compose") exist as calls.

**Not looked at in this pass:** `session_markdown.rs`, `folder_trust.rs` (zgx has its own trust; read it), `harness_archive.rs`, `harness_refocus.rs`, and how Factory words each of the above (the GPUI headers cite the lines).

## 6. Draft plan (phases)

Order chosen so each phase ends in something that runs.

- **Phase 0: merge upstream.** Merge `upstream/main` (v0.3.4) into a new branch. Resolve the shared-crate conflicts (3.3). GPUI harness mode keeps compiling for now. Run `verify-droid-harness`.
- **Phase 1: zgx runs Daemon's engine on Windows.** Build `apps/zgx` here, pointed at Daemon's engine and data instead of staging (`ZERON_ZGX_ENV`, `beta` feature, `src/engine/manager.rs`). A Droid chat opens and streams in zgx's stock chat screen.
- **Phase 2: the host module.** Expose Droid session state, missions, workstreams and automations to scripts.
- **Phase 3: Droid chat parity.** Transcript parts, composer additions, pickers, queue, rewind, spec review, children.
- **Phase 4: pages.** Workstreams, Mission Control, Software Factory, Automations, shared files, Ledger, listeners, worktrees, custom models, defaults.
- **Phase 5: retire.** Remove Daemon's GPUI harness-mode code and hooks; update AGENTS.md, ADR 0003, GLOSSARY, `factory-deviations.md`, packaging.

Each phase gets its feature checklist from section 3.2's file list, one row per file, when its turn comes.

## 6a. Implementation briefs (ready to hand to an implementing session)

Research is **not** finished: R8 (5.1, group by group) and R13 (mockups) decide phases 3 and 4. Phases 0 and 1 depend on neither and can start now. The user's wish (2026-11-14): implementation by Opus 5.5 at high effort, with the planning model reviewing the result.

To start one, tell a fresh session: "Read `AGENTS.md`, `MEMORY.md`'s index and `docs/zgx-migration.md`, then do brief B0" (or B1). Each brief ends by writing what happened into this file under "Status".

### B0: merge upstream v0.3.4

- **Do:** on a new branch from `daemon/workstream-parity` (e.g. `daemon/zgx`), merge `upstream/main`. Use the `resolving-merge-conflicts` skill. Expect real conflicts in `crates/engine/src/{sessions,rpc,doc_host}.rs`, `crates/doc/src/schema.rs`, `crates/rpc/src/lib.rs`, `crates/proto/src/agent.rs`, and a trivial one in `apps/zgx/src/updates.rs` (3.3, 4.8). Upstream wins on its own code; Daemon's additions are re-applied on top. Judge by diffs, never discard upstream behaviour (memory: `daemon-philosophy`).
- **Then:** make Daemon's Droid driver satisfy whatever `Harness` / `TurnControl` gained upstream (4.6). The frozen GPUI harness mode must still compile (ADR 0005).
- **Build:** see memory `build-env-windows` and the `rust-build-cache` skill; long builds in the background.
- **Done when:** the root workspace builds; `crates/harness` and `crates/engine` tests pass; the `verify-droid-harness` skill passes; the conflict resolutions are listed in the commit message. Don't push, don't open a PR; the user tries the GPUI app before the merge is called good (memory: `commit-after-in-app-test`, `install-new-builds`).

### B0 state at handoff (2026-11-14, checked by the planning session from the worktree and the session's transcript)

**Merged and resolved, not committed, not fully tested. The implementing session was stopped by the user mid-run.**

- **Where:** worktree `C:\Users\dashi\Documents\daemon-v2\.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, HEAD still `d20d3aa1`. The merge of `upstream/main` (`ae99dcfc`) is **in progress** there (`MERGE_HEAD` exists): 0 unmerged paths, about 780 files staged, and **8 files with unstaged fixes on top**: `Cargo.lock`, `crates/engine/src/droid_transcript.rs`, `crates/harness/src/droid/{catalog,normalize,subagent,thread}.rs`, `crates/ui/src/harness/{roster,workstream_settings}.rs`. Don't `git merge --abort` or reset there: that throws the resolutions away.
- **Reported by that session, not re-verified:** 4 conflicts resolved; upstream's new fields added at Droid's three construction sites (`normalize.rs`, `subagent.rs`, `catalog.rs`); `cargo check --workspace` clean except upstream's Unix-only `delete_ends_run` test; harness tests 674 passed, 3 failed (`codex_availability` npm shim, `pi_mcp` ESM URL). The three failing tests and the non-Droid code they exercise are byte-identical to `upstream/main`, so they are taken as Windows environment failures, not built on upstream to confirm.
- **Not done:** engine tests (never ran to completion), `verify-droid-harness`, the commit, the "B0 result" write-up. A commit message was drafted inside that session's conversation only.
- **Why it stopped:** C: filled up (0 bytes) and six engine test binaries failed to link. The user freed space (84 GB free afterwards). The next engine test run then failed at link: the linker could not find the `windows.0.5x.lib` import libraries. That session's reading: the disk cleanup removed files from the cargo registry. Unconfirmed.
- **To finish B0** (in that worktree, by that session if it can be resumed, else a fresh one told to read this entry):
  1. Repair the build inputs first: check the `windows_x86_64_msvc-0.5x.*` crate folders under `%USERPROFILE%\.cargo\registry\src\` for their `lib\windows.0.5x.0.lib`; if missing, delete those crate folders (cargo re-extracts them from its `.crate` cache) or run `cargo fetch`. If the `mbx` cache was also hit, see the `rust-build-cache` skill. `mbx gc` was **not** approved by the user.
  2. `git add` the 8 unstaged files after reading their diffs.
  3. Run the engine tests once in the background; re-run only failures. Then `verify-droid-harness` once.
  4. Commit the merge with the resolutions listed file by file, replace this entry with the "B0 result", and report. The planning session then reviews the merge commit; the user tries the GPUI app on that branch before it is called good.
- The user finds the test runs slow: batch them, never re-run a whole suite after a small fix.

### B0 result (2026-11-14, session 2): tested, staged, waiting on the user's GPUI try before the commit

Everything above under "To finish B0" is done except the commit itself (memory `commit-after-in-app-test`). The worktree and branch are the same; `MERGE_HEAD` is still there, 786 files staged, nothing unstaged, no conflict markers.

- **Build inputs were fine.** `windows_x86_64_msvc-0.52.6` and `-0.53.1` both have their `.lib`; the engine test binaries linked with no repair. The earlier link failure did not come back.
- **The 8 fix files** were read and staged. They only add upstream's new fields at Daemon's construction sites (`preview_paths`, `image_payloads`, `provider`, `default`), and `droid_transcript.rs` clones entries out of upstream's new shared pointers.
- **The 4 conflicts** (`crates/doc/src/parts.rs`, `crates/engine/src/lib.rs`, `crates/engine/src/rpc.rs`, `crates/ui/src/transcript.rs`, re-found with `git merge-tree`) are unions: in each, the result differs from upstream by exactly Daemon's change and from Daemon by exactly upstream's (`rpc.rs` is one line off, 484/27 against 483/26).
- **`verify-droid-harness`: all journeys passed** (run from the worktree with `DROID_EXECUTABLE` set to the main checkout's `droid/dist/droid.exe`, built 2026-11-11, newer than the last `droid/` commit).
- **Engine tests: 1,401 passed, 31 failed, 24 ignored** (`cargo test --locked -p zeron-engine --no-fail-fast --lib --bins --test <each file but delete_ends_run>`; the build takes about 25 minutes cold, the run about 6). `delete_ends_run.rs` is left out because it does not compile on Windows (`libc::kill`); it is upstream's file unchanged. Every failing test file is byte-identical to upstream's. The failures, by cause read from the panic text:
  - Fake agents that are Unix scripts (`fake-codex.sh`, `fake-claude.sh`, `acp-lifecycle.py`, Cursor's shim): `codex_login_resolution` (4), `m5c_accounts_uploads_titles` (2), `session_publication` (1), `side_chats` (1), `acp_lifecycle` (1).
  - A Windows terminal the test cannot open ("Access is denied", no `sh`, terminal event timed out): `terminals::windows_tests` (6), `m5_repos_diffs_terminals` (4), `worktree_on_run` (1), `device_routing` (3, seen once the stack is raised).
  - `HOME` unset on Windows: `projectless` (2), `rich_composer_delivery` (1).
  - Line endings, file names, a file still open, a Windows path compared after `{:?}` doubled its backslashes: `diff_sync_churn` (2), `m5_repos_diffs_terminals` (2), `workspace_files` (1), `device_routing` (1).
  - Load only, pass with `--test-threads=1`: `local_first` (2), `runtime_survival` (1 to 3), `doc_host::sync_lifecycle_tests::cold_jobs…` (1).
  - `device_routing`'s `mcp_standalone_session_executes_on_the_selected_device` overflows the default 2 MB test stack and takes the binary down; with `RUST_MIN_STACK=16777216` it passes (18 of 22 pass, the 4 above fail).
- **Not proven:** that plain upstream fails the same tests on this machine. No upstream baseline was built (a second 25-minute build); the attribution rests on the panic text and on the test files being upstream's. The stack overflow is the one worth a baseline if anything misbehaves: Daemon's only change on that path is the `delegable` filter in `crates/mcp/src/tools.rs`, which adds no depth.
- **For the plan, found in passing:** that `delegable` filter keeps Droid out of delegation targets "because Droid lives in its own app mode". ADR 0005 ends the modes, so whether Droid becomes a delegation target on zgx is a question for the user (add to section 8 when B1 starts).
- **Commit message, ready:** "Merge upstream Zeron v0.3.4+81 (`ae99dcfc`)"; body lists the 4 conflicts as unions, the 8 follow-up files and why, and the test numbers above.
- **Next:** the user tries the GPUI app on `claude/zgx-upstream-merge-349f10`; on their yes, commit the merge, then B1.

### B1: zgx runs on Daemon's engine, and a Droid chat works in the stock chat

Needs B0.

- **Do:** build `apps/zgx` (its own workspace) on Windows. Point it at Daemon's engine, data dir and port, first with the env overrides, then properly through the `beta` feature or a Daemon feature beside it (4.8; do the two to-dos there). Make launch go straight to the main window with no intro, sign-in or setup (`main.rs` `opening`, 4.8), on the local profile.
- **Check, in the running app:** Droid appears in the model picker; a new Droid chat sends, streams, runs a tool, asks a permission, queues a message, interrupts, and survives an app restart; a subagent or child session shows where Zeron puts children (4.3). Other harnesses still work.
- **Write down, don't fix yet:** every place the stock chat falls short for Droid (a tool drawn as "unknown" that deserves a card, missing usage numbers, a control Droid needs). These become ledger rows in section 5.
- **No plugins yet, no Droid UI.** No edits to `ui/` beyond what launch needs.
- **Done when:** the checks above are observed in the app (say which were and which weren't), and the shortfalls are listed in this file.

### B1 progress (2026-11-14, session 2)

- **B0 is committed:** `eca9a70f` on `claude/zgx-upstream-merge-349f10` (the user chose to skip the GPUI try). B1 continues on that branch in the same worktree.
- **Both build on Windows with no source change.** Engine: `cargo build --locked -p zeron --bin zeron-engine` at the root, 27 min cold, `target\debug\zeron-engine.exe`. zgx: `cargo build --locked --release` in `apps/zgx`, 26 min cold, `apps\zgx\target\release\zeron-zgx.exe`. Run one build at a time, and use zgx's dev profile for everyday work (its dependencies are already at opt-level 3 there; release is thin LTO in one codegen unit and is for a build to install).
- **First launch works.** From `apps/zgx`, with `ZERON_ZGX_ENV=production`, `ZERON_ZGX_ENGINE_BIN=<the engine exe>` (needed: the default path has no `.exe`) and `ZERON_ZGX_ENGINE_DATA=%USERPROFILE%\.daemon-zgx-test` (a fresh folder, so the installed Daemon's data in `%LOCALAPPDATA%\Zeron` and its engine on 27654 are untouched; an older `~/.zeron-staging` from an earlier try was left alone). zgx printed: engine started on port 27871, "engine: connected", account "production (https://edge.zeron.sh, callback port 27641), kept by the engine". One warning: "claude-code's models didn't list: … model discovery context changed; retry".
- **Seen by the user in the running app (2026-11-14):** sign-in to a real Zeron account works; a chat driven from another device works ("remote chat works"); the model picker shows its models. zgx's log agrees: "signed in on a local workspace; starting it again to sync", "account: signed in", the engine restarted once and reconnected, "github: setting up Cloud for the account".
- **A Droid chat works in zgx's stock chat** (the user, 2026-11-14: sent a message, the reply streamed). Engine log: Droid's model discovery lists 3 models from `C:\Users\dashi\bin\droid.exe` 1.0.0 (the installed copy of 2026-11-07, not `droid/dist`).
- **Side effect to design for:** the test engine took over Droid's daemon. Log: "stopping what holds the droid daemon's port pid=14584 health=Daemon identity=Factory", then "droid daemon started on 37643". Two Daemon engines (the installed GPUI app's and zgx's) share the one port 37643 and each restarts the daemon it did not start. While both apps exist side by side, either give the test engine its own Droid daemon port and home, or run only one engine at a time.
- **Noise seen in zgx's log:** the GitHub plugin's pull-request watch retries on a chat with no folder ("Git repository context is unavailable"), and `git: turn_start … no_checkout`. Upstream's, for a projectless chat; not Droid's.
- **Also seen by the user, locally, in a Droid chat:** a tool call, a permission prompt, a queued message, the question tool. All work in the stock chat.
- **Shortfall 1, remote Droid transcript (Q12's condition, not met yet):** on the phone, a Droid chat shows the user's own messages and the live states (thinking, working, the question card) but **not Droid's replies or tool calls**. This is seam 2 showing: the synced doc keeps only what Zeron alone knows, and Droid's messages live in Droid's daemon, joined in by the host engine for `WatchDocMessages` (`crates/engine/src/droid_transcript.rs`). So the phone reads the synced doc, not the host's joined stream. Fix to design, the user's to choose: (a) write Droid's messages into the doc after all (reverses seam 2 for synced chats; one more copy to keep in step with Droid's daemon), or (b) have a remote viewer's transcript watch forwarded to the host device, as control calls already are (`rpc.rs:53`), which needs the host online and may need the phone app's side changed. First read (2026-11-14): the phone's core is `crates/mobile` over `crates/client`. A chat's own transcript comes from its synced doc (`SessionHandle`), but `crates/client/src/subagents.rs:206` already watches `WATCH_DOC_MESSAGES` **on the host over the relay** for a subagent's transcript ("a host stream", `client.rs:512`). So (b) has upstream's own pattern to follow, but the change is in the client crate the phone apps are built from: Zeron's store apps won't have it, so (b) means Daemon ships its own Android build (and no iPhone). (a) works with Zeron's stock phone apps unchanged.
- **Shortfall 2:** closing the window leaves no way to reopen it by hand: the test build has no Start-menu entry or tray icon. Packaging's job (`apps/zgx/src/windows_install.rs`), not a Droid matter.
- **A Droid subagent works** in the stock chat (the user, 2026-11-14), and **its transcript does show on the phone**, unlike the parent chat's. That fits shortfall 1's reading: the phone watches a subagent's transcript on the host over the relay, and the host's engine joins Droid's messages in.
- **Shortfall 3, sending from the phone:** the user cannot send a message to Droid from the phone. Not diagnosed: the engine log shows no refused send, so it may be stopped in the phone app (which is built without `HarnessId::Droid`). Ask what the phone shows, then read `crates/client`'s send path.
- **Shortfall 4, the engine keeps knocking on Zeron's servers for a chat they don't have:** once the subagent ran, `zeron_sync::chat_client` logged "chat2 … 404 Not Found" for dial, push and pull, 95 times in four minutes and still backing off. The line before the first one: `chat2 client admitted (catch-up pending) chat=droid-session:39ad7819-…`. A `droid-session:` id is Daemon's own name for a bare Droid session's transcript (`droid_transcript::SESSION_PREFIX`), never a chat registered with the account, so the server has nothing at that address. Signed out this never ran. Fix before a signed-in Daemon is used daily: don't open a sync client for `droid-session:` docs (find where `doc_host` admits the chat2 client and skip that prefix).
- **Interrupt and restart work** (the user): stopping a reply mid-generation, and closing and reopening the app mid-reply with the response kept.
- **Shortfall 3, more detail from the user:** on the phone, with a Droid model picked the send button does nothing, and an existing chat cannot be switched to a Droid model.
- **Shortfall 3, diagnosed (2026-11-14, session 3; read from code, not yet tried on the phone).** The stock phone app cannot name Droid at all, so nothing reaches the host. Zeron's phone apps are built from upstream's `crates/proto`, whose `HarnessId` has no `droid`: its decoder refuses any slug that is not a built-in or `acp.<registry id>` (`crates/proto/src/agent.rs:112`, `from_slug` `:179`).
  - Picking a Droid model for a new chat, or switching an existing chat to one: the app hands the core a config with the harness as a string, and `crates/mobile/src/client_ffi/types.rs:849` (`from_wire(&c.harness, "harness")`) turns it into the typed enum before `set_session_config` (`client_ffi/mod.rs:256`, `crates/client/src/client.rs:1118`). On a stock app that conversion fails for `droid`, so the change is never written. The picker still lists Droid because catalogs are plain strings there on purpose (`crates/client/src/catalog.rs:1-5`).
  - A Droid chat made on the desktop: its row's config holds `"harness": "droid"`, which the phone decodes leniently to **no config** (`crates/doc/src/workspace.rs:781`, "showing the row without it"). A send would then go out with no harness (`crates/client/src/session/mod.rs:1489`); why the button does nothing in that case was not traced (the app's own Kotlin/Swift may refuse a chat with no config). Inferred, not read.
  - **Nothing on the host can fix a typed enum in someone else's app. Two ways out, the user's to choose:**
    - **(a) Droid wears a registry-shaped id on the wire.** Any `acp.<id>` decodes on a stock client as `HarnessId::Registry` (`agent.rs:33`, ids are lowercase letters, digits, `-`, `_`, `.`). If Daemon's `HarnessId::Droid` were written as, say, `acp.daemon-droid` (one line in `as_str`, one in `from_slug`), stock phones could hold it in a config, send with it and switch to it, with no Daemon phone app. To check before building: that the id does not collide with upstream's own registry entry for Factory Droid (4.6); what the phone and the edge do with a registry agent they have never heard of (label falls back to the raw id, `catalog.rs:164`; login rules, capabilities by harness string, `client_ffi/providers.rs:120`); every place Daemon matches the string `"droid"` (`harness_label`, zgx's `updates.rs`, Luau); and existing chats, which store `droid` (no data worth keeping, AGENTS.md, so they can simply be remade).
    - **(b) Daemon ships its own Android app** built from `apps/android` with Droid in the enum. Works for everything, but it is a second app to build and keep merged, and there is no iPhone.
  - **Decided by the user 2026-11-14: (a), the registry-shaped id** ("own Android app: pure headache for lilliput gains"). Being built by an Opus 5.5 subagent as `acp.daemon-droid`, uncommitted in the worktree; see "Session 3" for its result once reviewed.
  - Not Factory behaviour either way (Factory has no phone client for a local Droid), so no deviation row.
- **Still not seen:** whether the account asked for payment.

### State at handoff (2026-11-14, session 2, stopped at 90% of the 5-hour limit)

- **Decided by the user:** shortfall 1 gets fix (a): Droid's messages go into the synced doc ("option A seems the standard fix"). This reverses seam 2 (memory `droid-seam2-daemon-store`) for what the doc holds; not designed or started. Shortfall 4: fix it. Shortfall 2: later, with packaging.
- **Update, same day, later:** shortfall 4's fix now has its test (`a_droid_session_transcript_id_never_asks_for_sync`, passes with its two neighbours) and the engine is rebuilt with it (`target\debug\zeron-engine.exe`, 18:44, a 2.5-minute incremental build). Steps (1) and (2) below are done; (3)'s in-app check and (4)'s commit are left. The test engine and the zgx window were stopped at the user's request, so nothing of the test setup is running; Droid's daemon on 37643 was left as it was.
- **Shortfall 4's fix, as first written (not built, not tested, not committed at that point).** In the worktree, `crates/engine/src/doc_host.rs` (the only uncommitted file): a new `has_room(chat_id)` above `impl DocHost` (false for `droid-session:` ids), checked at the top of `activate_sync`, `prepare_sync_admission` and `prepare_stored_sync_admission`. To finish: (1) `cargo check -p zeron-engine`; (2) add a test beside `local_open_journals_without_starting_sync_and_reuses_the_document` (`doc_host.rs`, tests module): `host.open("droid-session:x")` leaves `sync_requested` false; (3) rebuild the engine, stop the test engine (the `zeron-engine.exe` listening on 27871; the user ends it, memory `install-new-builds`), relaunch zgx as in "First launch works", run a Droid subagent, and confirm `%USERPROFILE%\.daemon-zgx-test\logs\zeron-engine.log` has no new "404 Not Found" and the scheduler isn't spinning on the leftover `droid-session:` doc already in that data folder; (4) commit after the user has seen it.
- **The user's reminder for whoever continues:** implementation goes to an Opus 5.5 subagent at high effort and the planning model reviews (6a's first paragraph); this session did the B0 finish, the B1 run and shortfall 4's edit itself, which was not what the handoff asks. Update this file after every step.
- **Left running:** the test engine on port 27871 (signed in to the user's Zeron account, still retrying the 404s with backoff until it is restarted on a fixed build) and Droid's daemon on 37643, which that engine started. Use one of zgx and the installed Daemon at a time.
- **Next, in order:** finish shortfall 4 (above); diagnose shortfall 3 in `crates/client`'s send path and model list; design fix (a) for shortfall 1 and show the user the design before building, since it reverses a recorded decision; remove the `delegable` filter (Q10); then B2.
- **Decisions since the brief was written:** Q10 (Droid is a delegation target), Q11 and Q12 (sign-in wanted, on three conditions still to verify), so "no intro, sign-in or setup" in the brief no longer holds.

### Session 3 (2026-11-14): what was done, in order

- **Shortfall 4:** the uncommitted fix in `crates/engine/src/doc_host.rs` was read by the planning model and looks right (three early returns behind `has_room`, one test). Still waiting on the user's in-app check (a Droid subagent in zgx on the rebuilt engine, no new "404 Not Found" in the engine log), then the commit.
- **Shortfall 3:** diagnosed, see its entry under "B1 progress". Waiting on the user's choice between (a) a registry-shaped wire id for Droid and (b) Daemon's own Android app.
- **The `delegable` filter is removed (Q10), uncommitted** in the worktree, done by an Opus 5.5 subagent and checked by the planning model: `git diff upstream/main -- crates/mcp` is now empty, so the whole `crates/mcp` crate is upstream's. `cargo check --locked -p zeron-mcp` passes. `cargo test --locked -p zeron-mcp --lib` passes 70 of 70 only with `RUST_MIN_STACK=8388608`; with the default stack upstream's own test `discovery_and_creation_use_the_selected_hosts_catalogs` overflows on Windows, with or without Daemon's change (the agent put the filter back to confirm). This is the same overflow "B0 result" saw in `device_routing`, so that one is upstream's too. No other place outside the frozen GPUI app (`crates/ui`, `harness_mode::Mode`) keeps Droid out of a list. Not seen in the app yet: another agent listing or delegating to Droid. `docs/design/harness-mode.md:106` still names the filter (history, the mode is frozen); section 3.3's "+9 −2" for `tools.rs` is now 0.
- **Shortfall 1:** design for fix (a) written by an Opus 5.5 subagent (read-only), spot-checked by the planning model, below. **Not approved, nothing built.**

- **Shortfall 3's fix is built, uncommitted** (Opus 5.5 subagent, diff read by the planning model). Droid's wire id is now `acp.daemon-droid` (`zeron_proto::DROID_SLUG`, `crates/proto/src/agent.rs`); `from_slug` claims it before the registry branch, `RegistryAgent::new` refuses `daemon-droid`, and the old `droid` no longer decodes (test `droid_wears_a_registry_shaped_slug_but_stays_droid`). Upstream's registry id for Factory's Droid is `factory-droid` (`apps/zgx/ui/demos/providers_parts.luau:131`), so no collision. Also changed: `harness_label` and `fallback_models` in `crates/client/src/catalog.rs`, `ZERON_HARNESS` in `apps/zeron/src/lib.rs`, three one-line guards in `apps/zgx/src/agents.rs` (`:775`, `:978`, `:1363`) so the Providers page does not treat Droid as a registry agent, and test configs in four files. Store, program and display names stay `droid`. Checks: proto tests 130 of 130; `cargo check` of proto, client, engine, harness, ui, zeron and of `apps/zgx` pass. Full suites and Luau tests not run.
  - **What a stock phone should then do (read from upstream's code, not tried):** decode the chat, send (`session/mod.rs:1400-1520` has no harness check), switch a chat to Droid (`client.rs:1119`), list the host's Droid models (`LIST_MODELS` carries the id as a string) and show no sign-in gate. Known blemishes: a session row's agent label reads the raw `acp.daemon-droid` (`catalog.rs:164` on a stock app); if the model list can't be fetched and nothing is cached, the phone falls back to Claude Code's model list; in zgx a Droid chat now gets the registry fallback glyph (`agents.rs:560`, `ds/mark.luau:73`) because Zeron has no Droid mark, a small thing for the Droid plugin work.
  - **To try, by the user:** rebuild the engine and zgx, make a new Droid chat (old ones stored `droid` and lose their config), then from the phone send to it, switch another chat to a Droid model, and start a new Droid chat.

- **Shortfall 1's mirror is built, uncommitted** (Opus 5.5 subagent; the planning model read the keeper and the outline, not every line of `plan`). New `crates/engine/src/droid_mirror.rs` (1,059 lines with tests): `plan(view, doc, run_live, device)` (pure), `apply(doc, op)` (the writer, finds entries by id each call), `spawn(workspace, doc_host, sessions)` (a supervisor over `watch_chats`, one task per hosted, non-archived Droid chat, at most 4 session loads at once, retry 2 s to 60 s, one look per 120 ms). Upstream edits: 2 lines in `crates/engine/src/lib.rs`. `droid_transcript.rs`: `join_view` drops `droid-msg:` entries; `doc_keeps`, `session_of`, `watch_again` now `pub(crate)`. Deviation row 114 added in the worktree. Tests: engine `droid_mirror` + `droid_transcript` 24 of 24, client `session::transcript` 3 of 3. **The keeper has no test and nothing was run in the app or on a phone.**
  - **Where it differs from the design, to know when testing:** an image sent from Factory's app shows on the phone as text only; mirrored turns show no duration; a question no run took and a subagent chip no run wrote are not openable on the phone; while a run is live, copies are appended at the end, so a message queued mid-turn shows on the phone before Droid's later messages of that turn (the host shows it after).
  - **Risks the agent named, unverified:** (1) every mirrored chat keeps its whole session loaded in the harness store while the engine runs, all loaded at boot; (2) each 120 ms look clones the view and reads the doc's entries, even for a chat nobody views; (3) `note_provider_session` (`sessions.rs` ~3131) records the last entry at `Done`, and the final reply's copy can land up to 120 ms later, so a chat that switched provider and later returns to the same Droid session may be handed Droid's own last reply as history; (4) `mark_abandoned_streams` (`doc_host.rs` ~1138) stamps a streaming copy aborted at boot before the mirror corrects it; (5) whether a Droid rewind or fork keeps message ids was read (`SessionService.forkSession` copies the event lines), not run: if ids changed, copies would repeat; (6) `write_provider_switch` counts trailing user entries, so a trailing mirrored user message would put the seam before it.
  - **The user's two asks on this (2026-11-14), not built yet, do before the mirror is committed:** (a) don't hold a watch and a loaded session for every old chat ("there should be a way to not watch over 2000 sessions which are months old"; RAM): mirror only chats that are running or recently active, and let an idle chat's session go after its copy is caught up; to design against the code first: what tells the engine that Droid did something in a chat it is not watching (an automation, a lead woken by its agent), so the watch can be taken again; **"recent" = active in the last 7 days (the user, 2026-11-14)**; (b) fix risk (3), the returned-to-Droid chat being handed Droid's own last reply ("watch over this edge case"), with a test.
  - **Also asked by the user, "if fixable", low priority, look at both in the same pass:** (c) a message queued mid-turn should sit on the phone where the desktop shows it (after Droid's later messages of that turn). Today copies are appended at the end while a run is live because the run's `SegmentWriter` holds its entry by index; check whether inserting before the queued user entry (`insert_message_before_last`) is safe when the run's writer has no entry begun, or whether the index can be re-found by id. (d) the turn's duration on mirrored replies: no doc call stamps `duration_ms` after an entry is written; a history fill could write it at insert, a live turn needs a small setter in `crates/doc/src/schema.rs` (an upstream file). If either needs more than a small hook, leave it and say so. The "image from Factory's app" case needs nothing: it only arises if the user attaches a picture to the same session in Factory's own app.
  - **Both are rebuilt with everything above (2026-11-14, 20:01 and 20:08):** `target\debug\zeron-engine.exe` and, in the dev profile, `apps\zgx\target\debug\zeron-zgx.exe` (6 m 43 s; the release exe beside it is the old build). Not launched.
  - **To try, by the user**: a Droid chat on the phone shows replies and tool calls as they stream; an old chat fills in; nothing shows twice in zgx; a workstream lead's chat shows what its agents made it say; stop a reply mid-way and restart the app mid-reply.

### Shortfall 1 design: mirror Droid's messages into the doc (proposed 2026-11-14, waiting on the user)

**Shape: a one-way mirror, not a plain write.** Droid's daemon stays the store on the host (seam 2 holds there). A new engine task copies each Droid message into the chat doc as its own entry for remote readers; the host's viewer keeps reading the join and skips the copies. So seam 2 is reversed only in "the doc now also holds a copy", not in who is the source of truth.

Why not simply stop filtering in `doc_parts` and serve the doc: the doc is written only from a run this engine drives (`sessions.rs:5904-5928`), so an automation firing, a lead receiving its agents' messages, a turn from the `droid` CLI and anything said while the app was closed would never reach it; and a rewind or a side-chat fork starts a new chat with an empty doc (`rpc.rs:3639-3643`, `ui/src/shell/droid_rewind.rs:116-145`) that would stay empty. The mirror reads the harness store (`ThreadView`), which Droid's daemon fills, so all of those arrive. The host would also lose what only the join gives (questions no run took, session images, subagent status, the stopped state; `droid_transcript.rs:176-204`, `422-439`).

What the doc allows (read from code): entry ids are free-form, so a copy is marked by its id, `droid-msg:<Droid's message id>`, with no schema change; stock clients ignore unknown fields and salvage bad entries (`schema.rs:1670-1702`). There is no call to remove an entry, only parts (retraction already does, `schema.rs:2031-2048`). A turn's entries group on stock readers through `continuationOf` (`schema.rs:1849-1879`). Other harnesses commit streamed text every 120 ms (`doc/src/constants.rs:15`) by appending; the mirror does the same, never the join's 33 ms frames, never a rewrite (docs keep their history, `schema.rs:1499`). `MessagePart` and `ToolCall` are unchanged against upstream and Droid builds only stock tool kinds, so nothing found that a stock phone fails to decode. The typed message's doc id is the id Droid is given (`sessions.rs:1229`), so "skip what the doc already has" is exact.

Changes, in order, all Daemon's own files but two small touches:
1. New `crates/engine/src/droid_mirror.rs`: a pure `plan(view, doc) -> ops` (one entry per Droid message; skip ids already in the doc; drop parts a non-mirror entry holds, i.e. chips, questions, errors; `continuationOf` the turn's root; status from working/stopped; delete parts only from the live entry, never an entry), the writer (settled messages pushed whole, the live one through `SegmentWriter`, finding its index by id each tick since `insert_message_before_last` shifts indices, coalesced to 120 ms), and the keeper (per hosted Droid chat, holds the thread watch and follows session changes).
2. `crates/engine/src/lib.rs`: one line to spawn the keeper (near `:317`).
3. `droid_transcript.rs:417`: filter `droid-msg:` entries out before `join_view` (else after a compaction they come back as `Item::Whole`, `:140`). `doc_parts` stays, so a run never writes Droid's content a second time.
4. Tests: `plan` (no duplicate typed message, outside-a-run messages written, retraction, compaction keeps what was written, stand-in to saved reply, no duplicate chips or questions, idempotent), the join ignoring copies after a compaction, the client tracker rig showing a mirrored turn as one entry, then `verify-droid-harness`.

What changes for the user: Droid transcripts are stored twice and travel through Zeron's sync (Factory keeps them only in its daemon: a deviation row when built). What happened while the host app was closed reaches the phone once the host is back. On the phone, chips, errors and questions may sit as separate entries between messages. A chat that later leaves Droid carries Droid's replies in its doc.

**Answered by the user 2026-11-14: the mirror shape is accepted; 1, 2, 3 and 5 go with the lean below ("sounds good", "okay then", "i have no problem", "ig"). 4, re-asked in plain words: yes, an agent a chat switches to gets Droid's replies with the rest of the conversation ("yes yes ofc"). All five are settled.** To be built by an Opus 5.5 subagent once the registry-id work is back (one build at a time).

**The questions as asked, with the planning model's lean:**
1. Which chats are mirrored. Every hosted Droid chat loads its whole session into memory (`store.rs:878`). Lean: non-archived chats only, each filled from its history the first time.
2. After a compaction, the phone keeps the older history the host hides, or loses it. Lean: keep (entries can't be removed anyway, and other harnesses keep it).
3. Confirm that Droid transcripts going into Zeron's synced rooms is acceptable (it is what option (a) means).
4. After a switch away from Droid, whether Droid's replies are part of the history handed to the next provider (`sessions.rs:3485`, inferred). Lean: yes, as for every other harness.
5. Bare subagent and workstream-agent sessions stay unmirrored (the phone already reads them from the host over the relay). Lean: yes.

### Session 4 (2026-11-14): the mirror follow-ups

**What tells the engine that Droid did something in a chat it is not watching (read from code, not run):**

- Droid's daemon sends `droid_working_state_changed` and `session_title_updated` for every session to every authenticated connection, loaded by the client or not: `droid/packages/daemon-core/src/droid/droid-registry.ts:1422` (`shouldBroadcastDaemonWide`), used at `:1475-1487`. Daemon already has this as a stream, `zeron_harness::droid::working_states()` (`crates/harness/src/droid/working_states.rs`), read today only by the roster RPC (`rpc.rs:4160`). It ends when the connection drops or the reader lags, and is then followed afresh. So an automation firing, a lead woken by its agent or a turn from the `droid` CLI all announce themselves by the session leaving `idle`.
- For what happened while the engine was off or the connection was down: `daemon.list_available_sessions` (already called in `droid/mod.rs:94`, `:421`, `mission_v2.rs:144`) gives each session's `updatedAt`, which the daemon moves on `create_message` and `agent_turn_completed` (`droid-registry.ts` ~1462-1472).
- Dropping a `ThreadWatch` does not free the session's store entry: `store.rs` removes an entry only when a later frame for that session arrives with no receivers left (`apply`, ~1341, unless something is paused or asked) or when the connection closes (~1199). An idle session gets no frames, so "letting it go" needs an explicit release.
- Not read yet (in the subagent's brief): whether Factory's app tells the daemon anything when it evicts a session (`findEvictionTarget`, R:105466-105481), and what a loaded but idle session costs on the daemon's side until its inactivity timeout (`droid-registry.ts` ~1715-1820).

**Design handed to the subagent (follow-up (a)):** the supervisor keeps a cheap map of every mirrored chat to its session id, with no watch. A keeper (watch plus loaded session) exists only while there is something to copy. It starts when the chat counts as active in the last 7 days at boot or at a re-follow of the broadcast stream (by the daemon's `updatedAt`, else the chat's `last_message_at`/`created_at`), when a broadcast says its session left `idle`, when it has a run, or when its session id changes. It ends itself once the copy is caught up, the session is idle, no run holds the chat, nothing is asked or paused, and that has held for a short settle time; ending frees the store entry. The 4-loads-at-once cap and the retry backoff stay. **Follow-up (b):** fix the switch-back case in `sessions.rs` with a small hook and a test that fails before the fix; stop and report if it needs more than a hook.

**Built by the subagent, read by the planning model, UNCOMMITTED in the worktree, not run against a real `droid daemon` or in the app.** Changed: `crates/engine/src/droid_mirror.rs` (+590), `crates/harness/src/droid/store.rs` (+120), `crates/harness/src/droid/mod.rs` (+37, `sessions_moved_since`), `crates/engine/src/sessions.rs` (+1), new `crates/engine/tests/droid_return.rs`, deviation row 114, `references/re/factory-map.md`.

- **(a) as built.** `Supervisor` keeps every mirrored chat's session id and row time with nothing loaded, and follows `working_states()` (retry 2 s to 60 s). On each fresh follow it lists sessions once (`sessions_moved_since`, newest first, stops at the first one older than needed) and starts a keeper for a chat whose session moved in the last 7 days, or since that chat was last caught up (`to_catch_up`, pure, tested). A non-idle broadcast starts a keeper for a chat of any age; a session-id change starts or retargets one. A keeper ends once `caught_up` has held for 5 s (`SETTLE`): view loaded, nothing to write or waiting, Droid idle, no run, nothing asked or paused. A broadcast that lands between a keeper's last look and its end starts a new one (the "pokes" counter). `ThreadWatch` now frees its store entry on drop when nobody else watches and nothing is kept for the person (`store.rs` `release`, `Watched::forgettable`); `follow_child` frees a settled subagent's entry the same way (new, beyond the brief).
- **Departures from the design, accepted on review:** "the chat has a run" is not a start trigger (a run here makes the daemon broadcast non-idle, and a first run's new session arrives as a session-id change); the caught-up stamp is in memory only.
- **(b) as built.** One line in `fork_history_prompt` (`sessions.rs:3517`), inside the watermark branch: entries for which `droid_mirror::held_by_provider_session(harness, id)` is true (Droid, `droid-msg:` id) are not handed back to the Droid session they were copied from. Other harnesses and a fresh Droid session still get them. Test `droid_return.rs` (Droid, Codex, Droid, late copy, Codex, Droid) fails without the line. The seam in `write_provider_switch` was left alone: a trailing mirrored user message is one Droid never answered, so it rightly reads as the next provider's question.
- **Factory, decoded (now in `factory-map.md`):** the desktop app's eviction (`findEvictionTarget`, R:105465-105481) runs only above 20 cached sessions (`KHs`, R:105219), skips the active, loading, non-idle and client-queued ones, and tells the daemon nothing (`evictCachedSession`, R:105968). `daemon.close_session` is sent only for an abandoned new session, a cancelled automation setup and a `/btw` fork. **A `load_session` of a session with no live client starts a Droid process** (`droid-request-handler.ts:7217`, `:7329`) that only the 30-minute inactivity timer reaps (`droid-registry.ts:107`). `list_available_sessions`' `updatedAt` is the session file's last write, in seconds.
- **Open, for the user (asked at the end of session 4's turn):**
  1. Every engine start loads every chat active in the last 7 days once, and each load is a Droid process for 30 minutes. Keeping the caught-up stamps on disk would make a restart load only chats that moved while the engine was off. Planning model's lean: build it.
  2. Daemon now keeps no idle sessions cached; Factory keeps up to 20. Reopening an idle Droid chat reloads it from Droid's daemon. Before this change an idle session stayed loaded by accident, for good. Mirror Factory's 20, or leave it.
  3. Changes that make no working-state broadcast are copied only when Droid next works in the chat or the stream is followed afresh: a manual compress (Daemon's own `/compress` too), an `llm_only` message, a rewind or handoff done from Factory's app or the CLI.
- **To try, by the user, before the commit:** (1) start with many old Droid chats: few `droid` processes, and they go about 30 minutes later; (2) run an old chat from the `droid` CLI or let an automation fire in one: its reply reaches the phone; (3) a turn in a recent chat shows whole on the phone, last message included; (4) an unanswered question stays answerable from the phone; (5) Droid, another provider, back to Droid: Droid is not handed its own last reply.
- **Not run:** the supervisor and keeper against a real daemon, `verify-droid-harness`, the TLA+ routing models (store load and eviction changed, so `verify-droid-routing-formal` is due).

### Session 4, rounds 2 and 3 (handed to the same subagent 2026-11-14; nothing reported back yet)

- **Round 2:** (1) the caught-up stamps saved to one small file in the engine's data dir, so a restart loads only chats whose session moved while the engine was off; (2) Factory's idle cache in `store.rs`: an unwatched entry stays until more than 20 are cached for the port, then the least recently touched forgettable one goes (`KHs`, `findEvictionTarget`), and a cached entry the daemon let go must load again on the next watch; (3) a `droid_mirror` nudge called from Daemon's own code after each call that changes a session without a working-state broadcast (manual compress, `add_user_message` with `skipAgentLoop`, whatever else it finds); (4) a deviation row for the skipped pinned message.
- **Round 3, the test that replaces the user's hand checks:** `mirror_on_real_droid.rs` beside `.claude/skills/verify-droid-routing-formal/confirm/wider/engine_on_real_droid.rs`: the real engine and driver against the isolated Droid and scripted model of `verify-droid-harness/wider/serve.ts` (own port and home, never 37643; `DROID_EXECUTABLE` = the main checkout's `droid/dist/droid.exe`). Seven journeys: a turn's copies; the keeper going and coming back; a lead made to speak by its agent after its turn; a restart that does not reload, and one that does after a change; a waiting question keeps its keeper; compress nudges; one load per changed chat, not per chat.
- **What nothing here can check:** the phone showing the copies (the doc holding them is checked instead; the phone read the same doc in session 3's hand test), and the 30-minute reaping of Droid's per-session processes (Droid's own timer, read not run).
- **The old test engine is still running** (`zeron-engine.exe` from the worktree's `target\debug`, started 2026-11-14 for the session 3 hand test, with Droid's daemon on 37643). It locks its exe, so a rebuild fails at the link with "Access is denied" (one 8-minute build lost to this). Stopping it from a tool call was refused; the subagent renames the exe aside before building. The user can end it in Task Manager whenever convenient.

### B2 (after R11b's shared-package check): the plugin plumbing

The `droid` permission (the six touches in 4.1), `apps/zgx/src/plugins/droid.rs` as the proxy for Droid's session, mission, workstream and automation state, and one empty built-in plugin in `apps/zgx/plugins-builtin/` that shows a page listing workstreams from live data. Proves the path end to end before any real screen is built.

**The brief in full (written 2026-11-14, session 4, from the GitHub proxy's code; not started).** Hand it to an Opus 5.5 subagent once the mirror follow-ups are in.

*Goal.* One built-in plugin, `apps/zgx/plugins-builtin/droid/`, whose page "Workstreams" lists the device's workstreams (Missions 2.0: a lead session and its agents, `GLOSSARY.md`) from live engine data, each row showing the lead's title, its agent count and whether anything in it is working. No real screen design yet: plain design-system rows. Done when the page shows the same workstreams as the GPUI app's sidebar section, and a workstream that starts working changes its row without a reload.

*The model to copy.* Upstream's GitHub proxy, read it first: `apps/zgx/src/plugins/github.rs` (pure part: what a plugin may ask, `call(asked, may)` at `:299`, and the watch bookkeeping), and its wiring in `apps/zgx/src/plugins/mod.rs`: the per-plugin shared value `plugin.<id>.github` (`:2213`), the action `plugin.<id>.github_call` (`:2283`, checks `item.may(...)` on every ask, then one engine call by method name) and `plugin.<id>.github_watch` (`:2329`, `github_watch` at `:2551`, `github_heard` at `:2716`). The SDK side is `apps/zgx/plugins-sdk/zeron.luau:558-720`.

*What to build, Daemon's own files:*
1. `apps/zgx/src/plugins/droid.rs`: the pure part. `call(asked, may) -> (method, params)` mapping a plugin's ask (`{ op = "workstreams" }`, later `missions`, `automations`, `session`, the actions) to Daemon's RPC method names (`crates/rpc/src/lib.rs:505-580`: `ListMissionsV2`, `ListMissions`, `ListAutomations`, `WatchDroidSession`, `WatchDroidWorkingStates`, `DroidSessionAction`, `AutomationAction`, …), refusing without the `droid` permission. For B2 only `workstreams` and the working-states watch are wired; the rest are named in a comment as what comes next, not stubbed.
2. `apps/zgx/plugins-builtin/droid/`: `zeron-plugin.json` (permissions `pages.add`, `sessions.read`, `droid`), `init.luau` with one `zeron.page`, and `droid.luau`, a small module the plugin requires that wraps `plugin.<id>.droid` and `plugin.<id>.droid_call` the way `zeron.luau` wraps GitHub's. Keeping these helpers out of `zeron.luau` leaves upstream's SDK file untouched; check first that a plugin's own module can reach `ui.shared`/`ui.call` under its prefix, and if it can't, add the helpers to `zeron.luau` in one block and say so.

*Upstream lines to touch (keep each to the one line or arm named):* `apps/zgx/src/plugins/grants.rs:238` (a `"droid" => {}` arm beside GitHub's, "lent by proxy"), `grants.rs:80` and `:82` (`droid_call`, `droid_watch` in `OWN_ACTIONS`, `droid` in `OWN_SHARED`; these two were missed in 4.1's list), `crates/engine/src/plugins/manifest.rs:25` (`KNOWN_PERMISSIONS`) and `capability.rs:53` (`OUTSIDE_SANDBOX`, so a plugin that isn't built in must ask), `apps/zgx/ui/screens/plugins/words.luau:272` (the consent line and its locale strings), `apps/zgx/src/plugins/mod.rs` (`pub mod droid;` at `:42`, the shared value beside `:2213`, the two actions beside `:2283` and `:2329`, and a `droid_wake` beside `github_wake` at `:530` if the watch needs re-taking when the engine reconnects).

*Questions the implementer answers from code before building, and reports:* which device the asks go to (`targetDeviceId`: the GitHub proxy takes it from the session; workstreams are per device, so start with this device and say what a second device would need); whether `WatchDroidWorkingStates` can be held once per window and shared by every plugin that has `droid`, not once per plugin; how the page gets its sidebar entry and where it sits (4.1's "still unread"); what the page looks like in the dev fixture (`ZERON_ZGX_DEV_PLUGINS`, 4.2) with stub data, since the fixture has no engine.

*Rules.* Factory decides behaviour: the row's grouping and states come from what the GPUI section already mirrors (5.2; `crates/harness/src/droid/mission_v2.rs`, whose listing is already shaped as Factory's roster groups it), so the plugin draws what the RPC gives and decides nothing. No Droid data reaches a plugin without the `droid` permission. Tests: the pure `call` (each op, refused without the permission), the Luau tests the GitHub plugin has an equivalent of (`apps/zgx/ui/tests`), then one run in zgx. Uncommitted until the user has seen the page.

*Not in B2:* any real Workstreams design (R13 mockups first), actions (New Workstream, archive), the roster, transcript pieces.

## 7. Next research steps

- [x] R1. Host-to-script interface (2.3). Still to read: how `chat.rs` (8,176 lines) streams a transcript to scripts, under R2.
- [x] R2 first pass done (4.3). Left: per-card decisions go in the ledger (R8). Original text:  How zgx's chat screen renders transcript parts and tool cards (`screens/chat/session.luau`, `turn_state.luau`, `src/tool_details.rs`), and where harness-specific rendering can attach.
- [x] R3. Built-in plugins have no powers beyond the sandbox; `official.rs` is about official **templates** (2.1, 2.2).
- [ ] R3b. Read `ui/templates/zeron-v2/` and `src/plugins/live.rs` (`compose`, `not_the_app`): how an overlay adds brand-new screens and routes, and whether a template can be the default on first launch.
- [ ] R4. `ds/` inventory against the custom GPUI primitives Daemon built (roster, progress view, schedule editor, spec review rail, usage ring).
- [x] R5 done (4.9). Original text:  Shell: router, sidebar sections, session tabs, split, lanes, against harness mode's layout and Factory's (`references/ui-map/`).
- [x] R6 first pass (4.8); two to-dos named there. Original text:  Engine start and data paths in `src/engine/manager.rs`, `src/auth.rs`: what Daemon must change to run its own engine with no Zeron account.
- [ ] R7. `apps/zgx/zgx-asks/`: which open framework gaps hit Windows or harness-mode needs.
- [ ] R8. Fill section 5 for every file in section 3.2's harness-mode UI row, reading `references/factory-deviations.md` beside it.
- [ ] R9. Does the engine now run Luau itself (`3adca332` "Release engines run Luau without its asserts")? What for, and does it matter to the Droid driver?

- [x] R10 done (4.6). Original text:  Upstream's Droid path against Daemon's. Upstream has **no native Droid harness**: Factory Droid is reachable only as an ACP registry agent through the generic adapter (`crates/harness/src/acp/mod.rs`, comments at 1378, 2066, 2097, 2172 handle Droid's `/login` and `FACTORY_API_KEY`). Daemon has `HarnessId::Droid` (`crates/proto/src/agent.rs:99`) with its own driver, a client of `droid daemon`. Set the two side by side: what ACP carries (chat, tools, permissions, sign-in) and what only Daemon's driver carries (missions, workstreams, child sessions, automations, usage split, model-written titles). Recommend what to take from each.
- [x] R11 (first half, see 4.1): yes, by a proxy module like `plugins/github.rs` and about six small upstream touches.
- [x] R11b done (4.2) except built-in consent: grep `builtin` in `crates/engine/src/plugins/`. Original text:  The three "still unread" items at the end of 4.1; read `plugins-builtin/github/init.luau` as the worked example of a data-heavy built-in plugin. Original R11 text: Read `src/plugins/{surfaces,grants,elements,records}.rs` and `plugins-sdk/zeron.luau`: how the host hands data to a plugin, and what it takes to add a `droid.*` API with its own permission (so Missions, Workstreams, Automations can be plugin pages fed by Daemon's host module). Also `pages.add` and `panel.tabs`: what a plugin page can draw and how big it can be.
- [ ] R12. Inventory Daemon's non-harness extras (`crates/scene/lagoon.rs`, `ui/theme_scene.rs`, `ui/chat_wallpaper.rs`, `theme/builtins`, `browser/inline_page.rs`, Windows packaging) each against zgx's equivalent, for the user to decide per item (Q4).
- [ ] R13. Per-screen mockups (Q2). For each Droid screen, one artifact in the format of the user's existing ones (`https://claude.ai/artifact/R7acRKRgDCWM7eGtQqzscr`: a screen switcher over one 1440×900 Zeron Dark frame, each state with a note naming the Factory behaviour and the Zeron primitive used). The user wants these made by Sonnet 5.5 at high effort, one screen at a time, and decides from them. Order: workstreams, missions and Mission Control, automations, Software Factory, settings pages.

## 8. Questions and answers

### Answered 2026-11-14

- **Q1 Vehicle.** Not settled; the user proposed a third shape instead of a template: **Droid as an ordinary harness in Zeron's own interface**, the way Claude Code and Codex are, taking the best of upstream's Factory client and Daemon's, with **missions, automations and workstreams as plugins if that is possible**. Facts bearing on it:
  - Droid already *is* an ordinary harness at the engine level (`HarnessId::Droid`); "harness mode" is only the GPUI interface. In zgx a Droid chat should open in the stock chat screen with little work (phase 1 tests this).
  - Upstream's "Factory client" is the generic ACP adapter, not a Droid driver (R10).
  - Plugins as documented cannot read mission or workstream state or full transcript parts. Making them able needs a small host API for plugins (R11). If R11 says yes, the shape is: stock Zeron v3 + Droid harness + a host module + Daemon's built-in plugins, and a template only if some screen cannot be done otherwise.
  - Correction recorded for the user: a template is not a plugin. A plugin is a sandboxed add-on; a template is Zeron's own interface files replaced one by one, with full powers.
- **Q2 Layout.** AGENTS.md's "Factory layout" rule is treated as possibly stale. New rule from the user: **where Zeron v3 already does what Daemon/Factory does, use Zeron's. Where it doesn't but the feature can be expressed with Zeron's primitives, make a mockup artifact and the user decides.** Per screen, to save cost (R13). AGENTS.md is not yet edited for this; ask before changing it.
- **Q3 GPUI code.** Freeze it now, keep it compiling as the reference and daily app, delete at parity.
- **Q4 Extras.** List them first; the user decides per item (R12).

### Answered 2026-11-14 (second round)

- **Q5 Vehicle: decided.** Plugins first, extended where needed; template for layout and chat rendering; in-place edits last (4.1). This supersedes section 4's "official Daemon template" recommendation and ledger row 1.
- **Q4 Extras: decided.** Drop the lagoon scene (`crates/scene/lagoon.rs`, `ui/theme_scene.rs`). Keep the chat wallpaper option: zgx has its own (`settings/wallpaper.luau`, `#new-chat-background`, the `wallpaper` plugin setting), so check whether zgx's already covers Daemon's before porting anything. Extra themes: the user isn't sure Daemon added any; R12 shrinks to checking `crates/theme/src/builtins` and `browser/inline_page.rs`.
- **Q6 Sign-in: confirmed.** No Zeron account; Daemon goes straight to the local profile, no intro or sign-in screen.

### Still open

- Q8. Answered 2026-11-14: one sidebar for every harness, no Droid-only filter ("nah im cool").
- Q9. Answered 2026-11-14: "due to lacking zeron primitives reverse that". Done: `docs/adr/0005-droid-lives-in-zerons-zgx-interface.md` supersedes ADR 0003; AGENTS.md's "Native, not a wrapper" section now states the zgx direction, the layout rule and the placement rule; the GPUI harness mode is marked frozen there. Uncommitted, for the user to read.
- Q10. Answered 2026-11-14: **Droid is a delegation target** ("keep it as a delegation target"). The `delegable` filter in `crates/mcp/src/tools.rs`, which hides Droid from other agents' delegation lists because of the old app mode, comes out when the modes do (B1, not inside the B0 merge). Add the row to `references/factory-deviations.md` in that change if Factory differs.
- Q11. 2026-11-14, reverses Q6: **the user wants to sign in to a Zeron account** ("no i want to sign in now"), after learning what the account is for (sync, other devices, Cloud). So Daemon keeps Zeron's sign-in instead of skipping to the local profile. A development build signs in to staging unless `ZERON_ZGX_ENV=production` (`apps/zgx/src/auth.rs:33`: edge.zeron.sh, callback port 27641). Open, to settle before a signed-in Daemon is the daily app: what a fork's engine sends to Zeron's servers (Daemon's extra doc fields, the Droid harness id their other clients don't know, mission docs), and whether Droid chats should sync at all (seam 2 keeps Droid transcripts out of the doc).
- Q12. 2026-11-14, the user's condition on Q11: sign-in is wanted **only if** it costs nothing, needs no self-hosting, and lets the phone drive this machine with **Droid transcripts working remotely too**, "like t3code" (host runs the agents, phone is a client). Known: zeron.sh says "every device you own can pilot them", iOS and Android apps exist (`apps/ios`, `apps/android`, both on `crates/mobile`), no price is published anywhere found. A Droid chat's transcript is served by the engine through the same `WatchDocMessages` as any chat (`crates/engine/src/droid_transcript.rs`, `rpc.rs:3936`), and control calls forward to the host over the relay (`rpc.rs:53`), so a remote viewer that asks the host gets Droid's messages; one that reads only the synced doc does not (seam 2 keeps them out of the doc). **To verify before promising it:** which of the two the phone does; whether the stock phone apps, built without `HarnessId::Droid`, show or choke on a Droid chat (else Daemon builds its own Android app from `apps/android`); whether an account and relay use are free.
- Q7. When to merge upstream (phase 0): before more planning, or after the plan is approved?
