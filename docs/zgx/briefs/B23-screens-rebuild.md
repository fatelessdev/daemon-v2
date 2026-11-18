# B23: New Workstream and Workstream settings rebuilt in Zeron's form, and every confirmed bug fixed (session 34, in progress)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. The user's words: "When i said i want factory features or 1:1 i wanted the options and features in zeron's form factor", angry that the two screens looked bad and that every change left bugs. Four models answered the same question blind; an Opus 5.5 judge at high checked them against the code. Its verdict, the spec for this brief, is `screens-rebuild-verdict.md` (read it whole: "Merged spec", the confirmed bugs, "What all four missed", "Verification method"). The user's answer to "Build the two screens from the judge's spec, deleting the Enter hint?" was **"yes fix all the bugs"**. That covers the rebuild, deleting the "↵ to start" hint (update deviation row 182 with this yes), every confirmed bug, `lead_cards` drawing nothing live (R33's bug c) and the handoff "continues" link (item e).

## Where it stands

**Session 35: steps 1 to 5 and 7 done, committed on zgx as `6d11809a`; step 6's in-app check is `R35-in-app-check.md`.** Found while running the tests: the settings page sat at the left even with `self = "center"` (the SDK's page fill and the page's own presence are one-cell grids), so the page is wrapped in a column with `items = "center"`, as Settings' shell centres its pages; the settings test said `role:option`, but Zeron's Select draws `menuitem`s. The draft folder `B23-drafts/` is deleted (applied). What follows is session 34's record.

## Session 34's record

Everything below is **uncommitted** in the zgx worktree (`.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, last commit `b118d0ed`). Run `git status` there first. Nothing is seen in the app yet.

### Done: the tests, written first and seen failing for the right reason on the old code

Run with `cargo test --locked --bin zeron-zgx -- <filters>` from `apps/zgx`. Use PowerShell with vcvars64 loaded and `RUST_MIN_STACK=8388608` (`B23-drafts/zt.ps1` does it; set `ZT_FILTERS`). Redirect the output to a file with `cmd /c "... > file 2>&1"`: piping cargo's output through PowerShell drops lines.

| Test | File | Failed on the old code with |
|---|---|---|
| `a_picked_model_keeps_only_an_effort_it_offers` (proptest) | `src/plugins/droid/workstream_settings.rs` | "medium kept on m0 offering [low]" |
| the settings test (now sets shared `plugin.droid.droid` with lead `c-lead`, asserts the "menus" call offers `workstream_settings` with no chat open, the "Port billing" row centred at x≈650, picks through `role:button "Agent model"` → `role:option "Haiku"`, one `ws_rename` after typing " now" + Enter, then opening another Select) | `src/plugins/droid/page_tests_b22.rs` | the menu not offered with no chat open (line ~200) |
| `new_workstream_lines_up_as_zerons_dialogs_and_starts_only_when_asked` (new) | `page_tests_b22.rs` | "the symbol button is a control's square: Rect { x: 395.0, y: 300.0, width: 78.8, height: 26.0 }" (line 153) |
| `new_workstream_opens_the_lead_at_once_and_its_chat_shows_the_launch` (line 96 now `starts_with(r"The orchestrator starts in C:\work\billing.")`: the path shown with this system's separators) | `page_tests_b22.rs` | the text read "C:/work/billing" |
| the B17b lead-card test (fixture now laid out as the real composer) | `page_tests_b17b.rs` (fixture `ui/droid_agents_fixture.luau`) | attention card missing (line ~194): the same as live |
| `session_commands_act_once_and_open_their_dialogs`: clicks `#droid-continues >> "Parser"`, expects `zeron.open {session:"chat-a"}` | `src/plugins/droid/page_tests.rs` | index out of bounds at ~1467: the click opened nothing (`#transcript` lies over the note, as in R34) |

The fixtures were changed to copy their hosts. Say so in the commit, since these are tests changed on purpose:
- `ui/droid_agents_fixture.luau`: `#chat-composer-dock` is now the parent of `#chat-composer` (`hook = "chat.composer"`, `provide = { session }`), as in `ui/screens/chat/composer.luau:1678-1693`. It had them inverted. That inversion is why the headless test passed while `lead_cards` drew nothing live: a node placed beside the dock gets no session.
- `ui/droid_status_line_fixture.luau`: `chat(id)` copies `ui/screens/chat/session.luau:261-300` (a boxed presence, the hooked column with `chat.transcript.head`, the list).
- `ui/droid_new_workstream_fixture.luau`: the page slot sits in a presence keyed by state `droid_new_workstream_fixture.page` ("0" takes the page down, "1" builds it again), for the reopen bug.
- `ui/droid_workstream_settings_fixture.luau`: mirrors Settings' shell (`shell/settings.luau:466-471`, `items = "center"`) around `plugin_pages.luau:19-26`'s columns, with no chat open.

### Done: code applied, not yet run

- `plugins-builtin/droid/new_workstream.luau` is rewritten to the merged spec:
  - **Layout:** `md` dialog. `field.label` over the name row; the symbol is a Dropdown with a custom 32×32 `field_button` trigger (Select's fill, edge and ring, from `ds/select.luau:103-197`) that carries its own `label`. The name `TextField` has no label and **no `on_commit`**. The working directory is a `field.wrap` with a full-width `field_button` trigger (folder icon, FadeText, a rotating chevron or the working ring); the items have `icon = "folder"`. An Edit-project alert row shows a failed start. The Kbd hint is gone.
  - **Fixes:**
    - UTF-16 `units`/`cut`.
    - `shown_path` (a drive path with backslashes) and `base_name`.
    - The check's failure is guarded by `path:peek() == p`.
    - A picker failure goes to `error`, not `folder_error`.
    - Reopen: the shared state `droid.new_workstream.taken` remembers the last open acted on, so a dialog mounted again opens nothing.
    - The presence is keyed on the form count, so the dialog's closing animation plays.
  - **Not compiled or run yet.** `field_button` is a `ui.component` that takes its children positionally (`table.unpack(props)`). Check that zgx accepts `w = nil` and `px = nil` props, and that `Text` is still used (the launch view uses it).
- Locales `plugins-builtin/droid/locales/en.json` and `zh-Hans.json`: `new_workstream.enter_to_start` and `ws_settings.all` removed, and `ws_settings.unavailable` added.
- `src/plugins/droid/workstream_settings_bridge.rs`: `Op::Pick` fetches the models (`ws::LIST_MODELS`, harness droid) and passes them to `picked`.
- `src/plugins/droid/workstream_settings.rs`: `picked(config, field, value, _models)` takes the models but **doesn't clamp yet**.

### To do, in order

1. **`picked`, Factory's `wdt`** (container R:1056258-1056510, `Lef`/`Nef`): on `OrchestratorModel`, if `config["reasoning"]` isn't among the new model's levels, set it to the model's first level. A model listing none keeps the effort. Droid's `Model` has no default effort. On `AgentModel` with a value, do the same to the agents' reasoning option (`WORKSTREAM_AGENT_REASONING_OPTION`); Inherit keeps it. Name the Factory source in the comment.
2. **Workstream settings:** replace `plugins-builtin/droid/workstream_settings.luau` with `B23-drafts/workstream_settings.luau`, then check it against the verdict's spec:
   - **Layout:** the list page, then a workstream's page through `add_agent.luau`'s `back()` and a column centred in-page with `self = "center"` (the fixture mirrors the shell). Name is stacked and `w_full` with `on_commit` only, the `saved` guard and Factory's `B` put-back. Four Selects at `w = 200`, each reverting with a toast on failure.
   - **Loading:** skeleton rows while it loads; an EmptyState when the list fails. The presence is keyed on loading, failed, empty, `detail\n<chat>`, or the list with its titles.
   - **Lifetime:** the page build holds `droid.workstreams()`. The "Settings" menu is registered at module scope, so it's offered before any chat opens.
3. **`lead_cards` (R33 c):** in `plugins-builtin/droid/lead_cards.luau` change `at = "#chat-composer-dock", before` to `at = "hook:chat.composer.head", after`. In Zeron's `ui/screens/chat/composer.luau` add `ui.div { hook = "chat.composer.head", w_full = true }` as the first child of `#chat-composer`, before `ui.show(... composer())`, with a `-- Daemon:` comment. Check whether a v2 copy of composer.luau exists and has a guard to re-bless (see session 32's H4). Live, check that the card doesn't cover the last transcript lines: `dock_h` comes from the composer's sizes.
4. **The handoff note (e):** in `plugins-builtin/droid/session_commands.luau`, move the note's presence to a new place at `hook:chat.transcript.head`, `after`. Its effect node stays `before` `hook:chat.transcript`.
5. **Green:** the six tests above, then `plugins:: chat:: i18n template` (545 passed at `b118d0ed`, apart from the known unrelated failures HANDOFF lists). A failure still there after three attempts goes to the user.
6. **Live check:** rebuild zgx (a Rust change; Luau needs none). Then a Haiku 5.5 in-app check briefed like `R34-in-app-check.md`, only through the worktree's `zgx-test.ps1` (`-DryRun`, launch, `-Check`). It needs:
   - screenshots of both screens next to Zeron's Edit project dialog and Settings › General;
   - the symbol and folder menus opened, using `front.ps1`/`shot-screen.ps1`, which must print `popups: ≥1`;
   - Tab out of the name field, which must not start anything;
   - Workstreams left and shown again, after which the dialog must not reopen;
   - the attention card over the lead's message box after `WS_SPAWN_ASKER`, and whether the Agents tab opens by itself (R33 c's real test);
   - a click on the handoff's "continues" link;
   - Settings' "Settings" menu on a lead before any chat is opened.

   The planning session checks the key screenshots itself.
7. **Records:**
   - Deviation row 182 in the zgx worktree's `references/factory-deviations.md`: the hint is deleted (the user, 2026-11-18, "yes fix all the bugs"); the symbol picker is a Dropdown with a 32×32 trigger, its shape still open (Factory's 24-symbol grid would be a new piece: mockup first). Add a row for anything else that differs.
   - `status-log.md` and HANDOFF (CRLF).
   - Delete `B23-drafts/` once the draft is applied.
8. **Commit** on the zgx branch: say how it was verified, name the changed tests and fixtures. Notes go on the main checkout. Push nothing.

### Deferred: tell the user

- **The orchestrator's model in a new workstream's settings:** Factory reads the lead session's live `modelId` (the container's `K`). Daemon has no read of a session's live model, and `config.model` is None at creation, so the field shows the first choice, or empty. Building it needs a live session-model read; ask before building.
- `zeron.context("session")` is always nil on the Workstreams page (verdict, low priority), so "start on the open chat's project" never applies.

## Pitfalls met this session

- A Python edit of Rust source: `\b` in a normal Python string became a backspace. Use `chr(92)` or raw strings, and keep line endings with `newline=''`.
- A blanket line filter on `locales/en.json` (dropping every `"all": ` line) also removed `trigger.all` and `windows.all`. Match the exact line.
- `python -I` ignores `PYTHONIOENCODING`; printing Chinese needs `sys.stdout.reconfigure(encoding='utf-8')`.
- `#droid-new-workstream-name` is the TextField's outer column (with its count). Compare geometry against `role:textbox "Workstream name"`.
