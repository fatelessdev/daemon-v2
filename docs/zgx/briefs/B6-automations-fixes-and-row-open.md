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

## Part c: the filters as Factory has them (added by session 14, 2026-11-15; the user's yes: "yes do build it but again remember that you need to stick to design zeron langauge")

Luau only (`apps/zgx/plugins-builtin/droid/auto_list.luau`, `auto_pane.luau`, `locales/en.json`, `locales/zh-Hans.json`, and `page_tests.rs` if a walk test covers it), so it doesn't meet part b's Rust files. Notes `b6c-notes.md`, keep-file `b6c-keep.md`. Compile only, nothing launched, nothing committed.

**What Factory does (read by session 14 in `factory-re/extracted/pretty/renderer-index.js`):**

1. **The Automations page's trigger filter, `Fec` R:547245-547414.** A filter button with a count (`aY`, count 1 unless the value is All); its popover (`Sh`, align start, min width 200) holds the label "Trigger type", a single-choice list (All, then each trigger with its glyph), and, **only while the count is over 0**, a rule (`as`) and a text button "Clear filters" that sets All (R:547368-547381). Ours (`auto_list.luau` 73-94) has the list and no clear.
2. **The workstream tab's status filter, `Zac` R:562869-563126.** `statusFilters` is a list, empty by default. The menu (`lh`, align end, R:563094) has two checkable rows, Active and Paused, in that order (`d3t`, R:562797), **no "All" row**. Pressing a row toggles it (R:562923-562931: taken out if in; otherwise added, kept in `d3t`'s order). The count on the button is the number checked (`C = l.length`, R:562894), said as "Filter by status" or "Filter by status, {n} applied" (R:563078-563080). A row is shown when nothing is checked or its status is checked (R:562897). There is no "Clear filters" inside this menu; it is the no-match state's action, clearing the search and the statuses (R:562939-562941, 563002-563011), which ours already has (`auto_pane.luau` 430-433, 536). Ours (`auto_pane.luau` 414-457) is one choice of All, Active, Paused.

**Build, in Zeron's design language (Zeron's own components, nothing drawn to look like Factory):**

1. **Clear filters on the page's filter:** `ds/dropdown.luau`'s `actions` (below a rule, each with `shown`, lines 92, 1564-1580) is Zeron's shape for exactly this: one action "Clear filters", `shown` while the trigger isn't All, setting All and page 0. Its icon from Zeron's set, the one Zeron's own screens use to clear something (find one in use; don't invent). The string: Factory's "Clear filters" (`automations.pane.clear` holds it for the pane; add or share a key as the locale files are laid out, both languages).
2. **The pane's filter, multi-select:** state becomes a list of statuses (`droid.automation.filter` already takes `statuses` as a list, `droid.luau` 117). No "All" row. Zeron's Dropdown is one-choice, so use Zeron's checkable menu rows: `ds/menu.luau` `Menu.Row { checked = … }` (lines 12-18, 44) the way Zeron's own menus hold several ticked rows (`ui/screens/shell/sidebar.luau` 1086, `ui/screens/panel/home.luau` 633 and 944: read how each hangs its panel from its trigger and do the same; if Dropdown's `trigger`/`head`/`extra` props carry it, that is fine too). The trigger stays the chip it is now (icon `tuning`, tone chip, hanging from its end), its label Factory's two strings with the real count. The menu stays open on a toggle if Zeron's ticked menus do, and closes if they do: follow Zeron. `clear()` empties the list.
3. Where a `ds` component needs a change to carry this, stop and report instead of editing `apps/zgx/ui/ds/` (upstream's file).

**Not in part c:** the detail's Events filter (ours offers Runs alone, B5's choice; Factory's `Vec` R:547441 has All, Runs, Alerts and a clear). Leave it as it is.

Add the rows you decode to `references/re/factory-map.md`. No new deviation row is expected; if you end up differing from the above, say so in the report and add nothing.

## Part d: what the user's answers on rows 125 and 127 need (added by session 14; after part c's builder reports, since it edits `auto_list.luau`)

The user (2026-11-15) left rows 67, 126 and 127 to the session's judgement and gave the reason for 125. The rows are rewritten in the worktree's `references/factory-deviations.md`. 67 is closed (zgx already matches Factory). To build:

1. **Row 127, the Title sort (the Automations page only, not the pane).** Factory: `uLi` R:169449-169472, the Title header cycles None → ascending → descending → None (`rCr`, R:169884), comparing names with `localeCompare`; None is the list's own order; the sort is applied before paging; the pane's compact table has a plain header (R:169506-169512). Zeron's `ui/ds/data_table.luau` has no sorting header. First look for a sortable column header anywhere in zgx's own screens and use that shape; if there is none, add the smallest hook to `data_table.luau` (a column's `sort` state and `on_sort`, drawn with Zeron's own header text and a small arrow from Zeron's icon set) and say so in the report, since it is upstream's file. Sorting itself in `droid.automation.filter`'s caller or `auto_list.luau`, wherever paging is done now. No Esc key: Factory has none.
2. **Row 125, Create with Droid's chat (`auto_dialogs.luau` `continue_in_chat`, 157-183).** It must always be a Droid chat. (a) Pick Droid's own default model when the list from `zeron.models(P.HARNESS)` says which it is (read the list's shape and how zgx's model picker marks Droid's default; if nothing marks one, keep the first and say so). (b) When Droid lists no model, or setting the model fails, do not open the draft in a chat on another harness, as lines 166-168 and 171-173 do now: keep the dialog open and say why, with the wording Daemon already uses for "Droid has no model" if there is one (grep the plugin's locales and the GPUI harness); if there is none, stop and report the place, and the session asks the user for the words.

**Added by session 15 (2026-11-15) before handing part d out:**

- The wording for row 125 (b) was looked for and Daemon has none: the plugin's locales, the GPUI harness and zgx's own screens hold only the model picker's empty notes ("No models", "No models found"). Factory's app has "No models available." (`factory-re/extracted/pretty/i18n-en.js`; find its key and where the renderer shows it, and cite both). Use that string for "Droid lists no model", shown in the dialog, which stays open. When setting the model fails, show the failure the way the plugin's other dialogs show theirs (`P.fail` / `P.reason` in `auto_parts.luau`), the dialog open. No new wording of our own.
- Tests are run now, not only compiled (the user, session 14): after the build, `cargo test --locked --bin zeron-zgx plugins::droid` in `apps/zgx` (35 passed before part d). Add a headless page test for the sort (the header cycles the three states; the rows' order in each) and one for Create with Droid with no model listed (the dialog stays, the string shows, no chat is opened), if `page_tests.rs`'s fixture can carry them; say so if it can't.
- `apps/zgx/ui/ds/data_table.luau` already carries one Daemon hook (`on_row` / `row_label`, uncommitted, B5's). A sort hook goes beside it in the same small shape.
- Notes `b6d-notes.md`, keep-file `b6d-keep.md`, in session 15's scratchpad `C:\Users\dashi\AppData\Local\Temp\claude\feafe1a0f609692e\6059b6e9-2f93-4724-a077-97c6e07c5181\scratchpad\`. Read `docs/zgx/reference/zgx-plugin-ui.md` first (FRESH as of session 15).

**Not in part d, waits:** row 126, the Listener card on the pane's detail (`Ncc` R:566276, shown from R:883554). It needs a workstream's listeners in the proxy (Rust, part b's files) and the R8 worklist's listener row ticked first.

## Result

### Part c (session 14's builder, Opus 5.5; reported about 14:00 UTC; written up by session 15 from `status-log.md`)

**Built, uncommitted, Luau only:**

- **The page's filter:** `auto_list.luau` 95-111, the Dropdown's `actions` with one action "Clear filters" (`automations.clear`, icon `close`, Zeron's own clear glyph), shown only while the trigger isn't All; it sets All and page 0.
- **The pane's status filter:** `auto_pane.luau` 29-33 and 420-525. `wanted` is a list of statuses; `toggle` as Factory's (out if in, otherwise added, kept in Active, Paused order); no "All" row. Drawn as a `ContextMenu` with two ticked rows that stay open on a toggle, hung from the trigger's end, after Zeron's own `ds/panel_home.luau` 906-1031 and `ui/screens/panel/home.luau` 942-951. `ui.menu` with `Menu.Row { checked }` was not used: zgx's menu keys skip a `checkbox` row (`reference/zgx-plugin-ui.md`, "Several ticked rows").
- **The trigger** is a ghost xs `Button` with a count badge, not the page's Dropdown chip. Decided by session 14 on the user's leave (`HANDOFF.md`, "The subagent"): it is what Zeron's own panel controls are; the chip would need an edit to Zeron's `dropdown.luau`.
- Locales en and zh-Hans; a `factory-map.md` row ("Automations filters"); nothing under `ui/ds/` edited.

**Tests:** `page_tests.rs`'s walk test covers the clear. `cargo test --locked --bin zeron-zgx plugins::droid`: 35 passed, 0 failed (the first run of part a's tests too). **Not checked:** no test builds the pane's tab and there is no Luau checker on this machine, so the pane's filter is checked by reading only; nothing seen in the app.

Keep-file merged into `reference/zgx-plugin-ui.md` (session 15).

**Reviewed by session 16 (an Opus session, 2026-11-15), the diff read whole; nothing found, nothing changed:**

- Behaviour against Factory: the clear shows only off All and sets All and page 0 (R:547368-547381); `toggle` takes a status out if in, else adds it, the list kept in Active, Paused order (R:562923-562931); no "All" row; the button's label is "Filter by status" / "Filter by status, {n} applied" with `n` the number checked (R:562894, 563078-563080); none checked shows every row (the proxy's `filtered`: `statuses.is_empty()`); the no-match state's "Clear filters" empties the search and the statuses (`clear()`, R:562939-562941).
- Every property checked against zgx's own code: Dropdown `actions` (`ui/ds/dropdown.luau` type 80, `label` may be a function, drawn 1564-1580; Zeron's own use `plugins-builtin/git/view.luau` 129); `ContextMenu` `open`, `label`, `hook`, `items` (a function) and the entries' `label`, `icon`, `checked`, `keep_open`, `on_select` (`ui/ds/context_menu.luau` 41-74); `shrink` passes to the box (883-887, every prop but its own seven); Button `ref`, `id`, `tone`, `size`, `label` (function), `tooltip` (string) through to `ui.button` (`button.luau` 92-97); `Badge.Count { n = fn }` (`badge.luau` 276); `zeron.s(key, { n })` (`zeron.luau` 800); `trigger_ref:peek()` and `ui.theme.get("zeron.menu.width")` as `ds/panel_home.luau` 920-928 use them.
- Still unchecked: the pane's tab is built by no test, so it has not run; nothing seen in the app.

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

### Part d (session 15's builder, Opus 5.5; reviewed by session 15 on the diff of `data_table.luau` and `continue_in_chat`, and by session 16 on the rest)

**Built, uncommitted. `cargo test --locked --bin zeron-zgx plugins::droid`: 37 passed, 0 failed (the builder's run, and again by session 16 on 2026-11-15). Not seen in the app.**

- **The Title sort (row 127, now closed).** Rust: `automations/model.rs` ~293-350 `TitleSort { None, Asc, Desc }` and `locale_compare`; `automations.rs` `filtered` sorts before paging. `ui/ds/data_table.luau`: Daemon's second small hook, a Column's `sort` and `on_sort` (the header a button, an `alt-arrow-up`/`-down` in a 12 pt slot that keeps its room). `auto_list.luau`: `NEXT` (Factory's `rCr`), the state in a `Body` component. As Factory (`uLi` R:169424-169512, `ZD` R:168677-168702, `Co` R:154157-154212): None is the list's own order; a sort doesn't move the page; the sort is None again after a detail was opened; the pane's table stays plain.
- **Create with Droid (row 125, in place).** `auto_dialogs.luau` 155-300: the marked default model else the first; no model listed keeps the dialog open with "No models available." (Factory's `evaluations.evaluationRunPanel.noModelsAvailable`, R:190716), in secondary ink; a failed set or a failed list read toasts through `P.fail` and keeps the dialog; no chat on another harness. Locales en and zh-Hans.
- **Tests added:** `page_tests.rs` `the_automations_title_header_sorts_the_list`, `create_with_droid_with_no_model_keeps_the_dialog`; sort cases in `automations.rs`.

**Known gaps, none asked of the user yet:**

1. **Nothing marks Droid's default model**, so it is always the first listed: the SDK's model rows drop the proto's `default` (`crates/engine/src/plugins/agents.rs` `model_row` 542-555) and Droid's catalog sets `default: false` on every model (`crates/harness/src/droid/catalog.rs` ~107). Carrying it means a small change to each.
2. `locale_compare` approximates JS `localeCompare`: accents are not folded.
3. Pressing the header loses keyboard focus (the table redraws), and there is no spoken sort state (zgx nodes have no `aria-sort`).
4. The builder's own choices beyond the brief: a failed model-list read is treated as a failed set; an empty cached list is read again before deciding; the confirm shows the Dialog's `busy` spinner.
5. **Chosen by session 15, not asked of the user:** the string "No models available." (it is from Factory's evaluations panel, another screen), and accepting item 4's choices. Session 16 put both to the user: **answered 2026-11-15, both kept as built** ("No models available." stays; all three of item 4's choices stay; `decisions.md`).

**Session 16's review of the rest (2026-11-15), nothing found, nothing changed:**

- The sort: `model.rs` `TitleSort` (`named`, a stable `apply` by `locale_compare`, reversed for descending) and `automations.rs` `filtered`, which sorts what matched before it pages (`uLi` R:169449-169462). `locale_compare` gives case-blind order first, a small letter before its capital on a tie, punctuation < digits < letters, digits one by one; a character whose lowercase is two characters (`İ`) can misplace the tie-break, harmless for titles. The list's own order (none) is setups first, then by name (`model_rows`).
- `auto_list.luau`: `NEXT` cycles none, asc, desc, none (`rCr`); the state is `ui.use_state("none")` in the `Body` component, so it is none again whenever the list screen is built anew and kept across search, filter and paging; the presence key carries it; the page isn't reset by a sort. Props checked: the Column's `sort`/`on_sort` against `data_table.luau`'s hook; `ui.use_state`, `ui.component`, `:peek()` as Zeron's `plugins-builtin/git/changes.luau` 63-102 use them; Dialog `confirm.busy`/`disabled` as functions (`dialog.luau` 45); `Text` with a function child.
- The two tests in `page_tests.rs`: the sort test presses `role:button "Title"` three times and reads the three rows' order in the tree each time (setup row named "Setting up…", so it sorts last ascending); the no-model test fills the draft, presses Continue in chat, and checks the string shows, the dialog stays, no `zeron.open`/`compose` and no `set_default_model`.
- Locales: `automations.droid.no_models` and `automations.clear`/`automations.pane.clear` in en and zh-Hans; both files parse.

Keep-file merged into `reference/zgx-plugin-ui.md`. Row 126 now names the data flow too (session 15).

### Part b (session 16's builder, Opus 5.5 at high effort; stopped once by the 5-hour limit and resumed; reported 2026-11-15; reviewed by session 16)

**Built, uncommitted.** `plugins::droid`: 41 passed, 0 failed (the builder's run and session 16's). `cargo build --locked` exit 0. Not seen in the app.

- **A row pressed (`workstream_open`).** Plugin: `droid.luau` `droid.workstream.open(id)` sends the id alone; `init.luau` `open` and the row's `on_click` on `ListRow` (its own press, `role = "button"`, `label`); `auto_page.luau` hands out `parts = P`, so the row opens and fails as the Automations pages do (`P.open_chat`, `P.fail`, `P.reason`). Proxy: `droid.rs` `Asked::Workstream{id}` and `Proxy::opening(id)`, from the published row and the listing the proxy holds: a row with a chat is `Held(chat)`, no engine call (`workstreams_section.rs` `render_workstream_row`); otherwise `Resume{session, cwd, title}` from the listing (title trimmed, blank = none); an id with no row fails "not listed". `automations_bridge.rs` `resume`: `automations::session_calls(Bound::Lead, ..)`: `createChat` (a Droid chat, `modelOptions.missionMode = "v2"`, `spaceId` of the project on this device whose folder is `cwd`, any case, no trailing separator, else `deviceId`), then `ResumeMission {chatId, sessionId, cwd}`, then `renameChat` whose failure is only logged, as GPUI `shell.rs` `resume_mission` (12780-12885). A failure toasts "Couldn't resume the mission: {err}" (`workstreams.resume_failed`; GPUI's words, Factory has none; zh-Hans "无法恢复任务：{err}").
- **The workstreams' read bounded (session 13's addition).** `automations.rs` `Read` is shared by both reads; `bridge.rs` `droid_list` races `ListMissionsV2` against `READ_BOUND` (60 s) and `droid_listed` lands only the try on its way; a failed read keeps the listing (`workstreams_section.rs` 95-98); no retries, the next read is the 30 s re-read (40-52).
- **Rows:** deviation 129 (the automations' 60 s bound, part a's) and 130 (the same bound on the workstreams' read; Factory's sidebar rows come from a subscription, `utf` R:1058036 over `jsf` R:1071364); `factory-map.md` row "Sidebar workstream rows: where the data comes from".
- **Tests added:** `automations.rs` `a_lead_with_no_chat_resumes_as_the_gpui_shell_resumes_it`; `droid.rs` `a_read_on_its_way_never_holds_the_workstreams_back_for_good`, `a_pressed_row_opens_its_chat_else_resumes_its_lead_from_the_listing`; `page_tests.rs` `pressing_a_workstream_row_opens_the_chat_the_proxy_answers_with`.

**Not carried from GPUI's `resume_mission`, put to the user by session 16:** the fallback to the selected project on that device when no project's folder matches (12808-12812; the proxy has no selected project); the composer's model and access (12826-12836; zgx keeps them in `ui.persist("chat_new_defaults")`, which the proxy can't read): the model is left unset (Droid resumes the session on its own) and access is the default, full. Also asked: retries for the workstreams' read (none, as GPUI), and the builder's two edge-case words, "Which workstream?" and "not listed". **Answered (the user, 2026-11-15; `decisions.md`): all four as built** (the model and access left to session 16's judgement on "Daemon is Droid's only client": as built, Droid keeps the lead's own model).

**Session 16's review:** the diff read (`init.luau`, `droid.luau`, `auto_page.luau`, `droid.rs` `Opening`/`opening`/the read, `bridge.rs` `droid_list`/`droid_listed`, `automations_bridge.rs` `resume`/`space_at`, `automations.rs` `Bound`/`session_calls`) and set beside GPUI `shell.rs` 12800-12885: same calls in the same order, same mission option, same space rule, same failure words. The Luau props checked: `ListRow`'s `class`, `label`, `on_click` (`ui/ds/list_row.luau` 22-76). Nothing changed. Worth knowing: a row with no chat pressed twice quickly makes two chats (no guard, as GPUI). Keep-file merged into `reference/zgx-droid-proxy.md`.
