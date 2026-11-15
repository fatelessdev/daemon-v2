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

## Added by session 13 (handed to part b's builder with it)

- The workstreams' own read (`droid.rs` `Reading`, `bridge.rs` `droid_list`) gets the bound part a gave the automations' read: part a's builder found it has the same flaw (a call that never answers holds every later read back). Retry and kept data as Factory's app and the GPUI section do for that list.
- Deviation rows: part a's `READ_BOUND` (60 s where Factory has only each request's 30 s), and the same for the workstreams' read if it differs the same way.

## Result

### Part a (session 12's builder, Opus 5.5; reported 09:15 UTC as session 12 hit its limit; taken from its transcript by session 13)

**The stuck skeleton had three causes:**

1. Showing the page again didn't hand it what the window already held: `bridge.rs` `droid_publish` writes only to plugins that are showing, and a first listing that landed after the page had gone was never published to it again.
2. A read that never answers held every later read back: the engine call has no timeout on zgx's side, and the read stayed busy.
3. A failed read threw the last good listing away, where Factory's query keeps its data.

**Built:** `automations.rs` keeps the last good listing (`listed`) beside why the last read failed (`failed`); `Read { last, on_way, again, failures }` gives each try a ticket, so a late answer can't land over a newer one; `READ_BOUND` 60 s; three retries on Factory's backoff (`min(1 s * 2^n, 30 s)`, R:116366, R:116430), only while a page shows the list. `automations_bridge.rs`: a page showing is published what the window holds, then a read starts; `droid_automations_try(ticket)` races the call against the bound. Sources: the GPUI `store.rs`, Factory's `kun` query (R:729148), the pane's messages (R:562963-562995), the 30 s request timeout (R:97422). Two rows added to `references/re/factory-map.md`.

**The filter:** the overflow line is not our filter's. It comes from ds's fold (`dropdown.luau` 338-354), which exists only for a Dropdown given `expanded`: the composer's model chip (`ds/model_picker.luau` 885), folded to 0 tall with its content clipped, which the inspector reports. The green was most likely ds's letter tile: an item with no icon draws its first letter in the accent. So every item got an icon, as Zeron's own chips have (`list`, `calendar`, `action-play` and others in `auto_list.luau`, `auto_pane.luau`, `auto_detail.luau`); `dropdown.luau` untouched. Not seen in the app.

**Tests (written, unrun):** in `automations.rs`, the end of `the_list_publishes_rows_ready_to_draw` and `a_read_on_its_way_never_holds_the_list_back_for_good`; `page_tests.rs`'s walk test opens the filter. **Compile:** the builder reported `cargo build --locked` and `cargo test --locked --bin zeron-zgx --no-run` both exit 0 (the summary saw one exit 0 directly).

**Session 13's review (reading only):** the read logic is sound. Worth knowing: with nothing listed yet and an engine that never answers, the skeleton stays for four tries of 60 s plus the waits (about four minutes) before "Couldn't load automations" shows.

**Left open by the builder:** no deviation row for the 60 s bound (now with part b's builder); the workstreams' read has the same flaw (now with part b's builder); "Clear filters" and the multi-select status filter (the user's call, in `HANDOFF.md` "Waiting on the user").

### Part b

(To be filled from the builder's report.)
