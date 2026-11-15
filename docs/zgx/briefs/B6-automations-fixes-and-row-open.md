# B6: fixes from the user's try of B5, and a Workstreams row that opens its lead

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 12 (2026-11-15, a Fable session). Built by one Opus 5.5 subagent at high effort, part a then part b (they touch the same Rust files, so one after the other). The user's word for this session: no testing, keep building. So the builder writes tests but only compiles them (`cargo build --locked`, `cargo test --locked --bin zeron-zgx --no-run` in `apps/zgx`); nothing is launched and no suite is run. **Every test written under B6 is unrun** until a later session runs `plugins::droid`.

Both parts follow `briefs/README.md`, "Every brief" (notes `b6a-notes.md`, keep-file `b6a-keep.md`, in session 12's scratchpad `C:\Users\dashi\AppData\Local\Temp\claude\24dc6cf87704d48e\ea830467-4c01-4c1f-bbf2-acf55d580e86\scratchpad\`). Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, on top of the uncommitted B4 and B5; commit nothing.

## Part a: the Automations list (from "Waiting on the user" in `HANDOFF.md`)

1. **The list stayed on its loading skeleton on the second visit.** Not diagnosed before this brief. Where to start reading: `auto_list.luau` `body` (the key is "loading" while `droid.automations()` reads nil); `droid.luau` `shown("droid_watch_automations")`; `automations_bridge.rs` `droid_watch_automations`, `droid_automations_list` (`call(automations::LIST)` awaited with no timeout in sight, guarded by `read_wanted()`), `droid_automations_refresh` (the `refreshing` flag); `automations.rs` `Reading`, `listed`, `published()`; `bridge.rs` `droid_publish`. Trace shown, gone (with a read on its way or the loop asleep), shown again; and a `LIST` that never answers or answers late. Fix at the root. The spec for stale data, failed reads and retries: the GPUI store `crates/ui/src/automations/store.rs` and Factory's query it cites. A flaw of Factory's (no timeout) is fixed and gets a deviation row (memory `factory-not-gospel`).
2. **The trigger filter:** "All" drew with a green highlight, and zgx logged `ds\dropdown.luau:339: column .dropdown-fold: content overflows its clip vertically by 66`. Use `@ds/dropdown` the way Zeron's own screens do (chip tone, heading, few items); fix every `auto_*.luau` caller with the same problem. If the green is ds's own selected mark used rightly, say so and leave it.

Not in this brief (they are checks, and this session runs none): tuning the two targets of `wider/zgx-automations.ts`.

## Part b: a Workstreams row opens its lead's chat

The user's try: a row on the Workstreams page can't be pressed (`plugins-builtin/droid/init.luau` `row` has no `on_click`), and a lead started straight on Droid has no chat in zgx, so the lead's chat and the Automations tab on it can't be reached.

**The rule (the GPUI section's, R8 row "Workstreams: section, creation, lead", ticked):** `crates/ui/src/shell/workstreams_section.rs:219-283` `render_workstream_row`:

- A row whose lead a chat holds (`row.chat`) is that chat's session row: pressing it opens the chat.
- A row no chat holds yet ("one started in Droid's own TUI has none yet") "resumes into a new chat": `shell.rs:12780-12885` `resume_mission`. That is: a new Droid chat, `createChat` with `cwd` = the listing's working directory, in the project space on that device whose path is that folder (same path, any case, no trailing separator), else on the device; `config.model_options[MISSION_MODE_OPTION] = MISSION_V2` ("a Missions 2.0 lead comes back as one"); then the engine's `RESUME_MISSION` with `{ chatId, sessionId, cwd }` (not `BIND_DROID_SESSION`, which is what a run's session uses); then `renameChat` to the listing's title if it has one; then the chat is opened. On failure: "Couldn't resume the mission: {err}".

Factory's own sidebar row is a session row for the lead (R:1000438, `utf`'s `missionV2Sessions`, R:1058106): pressing it selects that session. Factory has no "no chat yet" case because its sessions are Droid's; Daemon's GPUI app added the resume for a lead Daemon holds no chat for, and zgx keeps it.

**On zgx:**

- A new ask in the proxy, beside `Asked::Session` (`apps/zgx/src/plugins/droid.rs`, `automations_bridge.rs` `open_session`): `workstream_open { id }`. Answered with `{ chat }`: the row's chat if one holds the lead (the proxy already knows it: the row's `chat`), else the resume above, built as `automations::session_calls` builds a run's chat but with the mission option and `RESUME_MISSION`. The listing's working directory and title come from the listing the proxy holds, not from the plugin. Rules stay in Rust (5.4): the plugin sends the id and opens what comes back.
- The model and access `resume_mission` takes from the composer's pickers (`resolved.model` when the picker is on Droid, `resolved.access`): use what zgx gives a new Droid chat by default if the proxy can read it where it makes the chat; if it can't, leave the model unset as `session_calls` does (Droid resumes the session on its own model) and say so in the report.
- `droid.luau`: `droid.workstream.open(id)`, a promise. `init.luau` `row`: `on_click` asks it and opens the chat the way the Automations pages open one (`P.open_chat` in `auto_parts.luau`; share it, don't copy it), a failure shown as those pages show theirs (`P.fail`). The row is a button to the reader (`ListRow`'s own press and label).
- Words through `locales/`: "Couldn't resume the mission: {err}" is the GPUI app's; a workstream is not a mission (`GLOSSARY.md`), but keep Daemon's shipped wording unless the builder finds Factory's own for this, and report it.
- Tests (written, compiled, not run): the proxy's ask (`workstream_open` with a held chat answers it and makes no call; without one, the calls in order with the mission option, the space rule, the title), and a headless page test that pressing a row asks `workstream_open`.

No deviation row: this is the GPUI app's behaviour carried over. If the builder finds it differs from Factory in a way not already in `references/factory-deviations.md`, it reports that as a question instead of building around it.

## Result

(To be filled from the builder's reports.)
