# The two screens' rebuild: four answers, one blind verdict (session 34, 2026-11-18)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. The user: rebuild the New Workstream dialog and Workstream settings in Zeron's form factor (Factory gives only the options), and find why every change leaves a bug. The same question (`agy-prompt`, kept in the session) went to Gemini 4 Hydrogen (A), Opus 5.5 (B), Gemini 4 Argon (C) and Gemini 4 Carbon (D), all at medium, each isolated (audited: none read another's answer). An Opus 5.5 judge at high, blind to who wrote which, checked every claim against the code. Its verdict, verbatim:

I checked the four answers against the worktree and changed nothing. Every line number below was opened and read. I also read zgx's own source in the Cargo checkout at rev d391ea7 (`testing.rs`, `driver.rs`, `inspect.rs`, `lower.rs`, `lint.rs`) to settle the test-API claims.

## Scores

| Answer | TRUE | FALSE | UNVERIFIABLE | Worst error |
|---|---|---|---|---|
| A | 22 | 3 | 1 | Bug C3, "cancelling the OS folder picker shows an error", is false: `automations_bridge.rs:42-46` returns Null on cancel, and `new_workstream.luau:239` ignores anything that isn't a string. A also keeps the Name field at `w = 260`, past Settings' 240 cap (`settings.luau:607`, `tokens.luau:551`). It missed the dialog reopen bug. |
| B | 31 | 2 | 2 | It puts the Enter hint inside the field as a quiet Kbd, against `dialog.luau:11-17` ("Its only marks are its words and its buttons"). It says `zi.ts contributions` would have caught `lead_cards`; it would not, because contributions only counts matches (`inspect.rs:951-970`) and that target did match. |
| C | 17 | 14 | 2 | Its spec code uses APIs that don't exist: Dropdown `on_change` (so the folder check never runs), `menu.open_at` (not in Menu, `dropdown.luau:75`), an Action `on_choose` (the field is `on_click`, `:80`), Dialog `description`/`on_close` (the prop is `body`), invented `workstream_settings.*` and `new_workstream.folder*` keys, and `$zeron.settings.pad_x`/`max_w` tokens. It keeps `on_commit = start`. It claims TestApp::click skips hit-testing. Most of its line numbers are wrong (Kbd "line 15", Button "line 8", trail "166-174"). The script `.claude/skills/zgx-script/...` doesn't exist. |
| D | 27 | 9 | 1 | It claims TestApp::click bypasses hit-testing; `testing.rs:697-705` and `driver.rs:684-689` send real pointer events at the node's coordinates. Its spec keeps `on_commit = start`. False repo claims: `page_tests_b22` finds `#droid-ws-*` ids (it matches text), Select doesn't forward `id` (`ui.component` gives the caller's id to the root, `lint.rs:1003-1005`), list rows have no chevron (`Row on_click` draws one, `settings.luau:530-539`), `zgx/scripts/zgx-test.ps1 <test>`, `drive.ts wider/zgx-workstreams`, `PAD.md = $space.3` (it is `snug`, `control.luau:14`). |

## Ranking

1. **B.** Its root cause is right (fixtures, `shown()` checks opacity only, click does hit-test). It found the most real bugs, prescribes Zeron's actual Settings form, and every verification tool it names exists.
2. **D.** It found the most real back-end bugs no one else found (UTF-16 count, reasoning not clamped on a model change, Factory's empty-name reset). But its root cause is false, its spec keeps the blur-start bug, and several repo claims are false.
3. **A.** Accurate but thin. Two of its bugs are false, it missed the reopen bug, and it keeps `w = 260`.
4. **C.** Its spec code would break at runtime, its line numbers are unreliable, its root cause is false and its tool path is invented.

## Disagreements, settled by Zeron's code

- **"Enter to start" hint: delete it.** `dialog.luau:11-17` says a dialog shows only its words and buttons, and Enter confirms (`:207-213`). No Zeron Dialog uses a Kbd; the only Kbd outside Settings › Shortcuts is a suggestion row (`browser_suggest.luau:700`). Caveat: deviation row 182 records the user's Q7 decision to keep the hint as a caption, so update row 182 and get the user's yes first.
- **Settings Name field: stacked and full width.** Zeron's free-text rows are all stacked with `w_full`: `profile.luau:759-771` (Name), `general.luau:323-338`, `browser.luau:133-144`. The small inline `sm`/220 field only appears in the generic plugin-setting renderer (`plugins/settings.luau:306-311`). The current 260 breaks the 240 control cap.
- **Errors.**
  - Validation errors sit inline, in the TextField's `error` (`profile.luau:767`).
  - A failed save is a toast: `projects.luau:296` (a rename) and `general.luau:90` (a setting).
  - A failed start in the dialog is an inline alert row (`project_editor.luau:739-758`, `home.luau:683-693`), not D's Callout, which is copied from Daemon's own `create_skill`, not Zeron.
- **Settings page centring.** `Settings.Page` only caps its width at 640 (`settings.luau:137`). Zeron's shell centres each page (`shell/settings.luau:463-470`), but Daemon's `plugin_pages.luau:19-26` wraps the page in columns that stretch, so it sits at the left.
  - Fix it once in `plugin_pages.luau`: `items = "center"` on the `.plugin-page` column.
  - The detail view uses `sub_page`'s `self = "center"` and `max_w = measure` (`add_agent.luau:56-66`).
- **Control widths.** Select `w = 200` (`general.luau:163-166`). Every control stays at or under 240.
- **Dialog size: `md`** (460 wide), as `project_editor.luau:700` and `home.luau:661` use. Widths are at `tokens.luau:534-536`.
- **Back link.** Copy `add_agent.luau:31-52` exactly: 14pt icon, small text, tertiary colour, primary on hover, no inset; its label is the parent page's title. C's 12pt icon and D's inset both depart from it.
- **Symbol picker shape.** Row 182 says the shape is still open. Use a Dropdown with a 32×32 custom trigger for now. D's 6×4 grid popover is a new piece, so it needs a mockup and the user's decision.

## Merged spec

### New Workstream (`new_workstream.luau`, `Form` 155-280)

1. `Dialog { id, open, size = "md", title, confirm (unchanged), cancel }`. Body: `ui.column { w_full, gap = "$space.4" }` (`project_editor.luau:712-714`). [all four]
2. `field.label(t "new_workstream.name")` (`field.luau:145-153`), then `ui.row { w_full, gap = "$space.2", items = "start" }` holding: [all four]
   - **Symbol button:** a Dropdown with `trigger = function(menu)` returning a `ui.button`:
     - 32×32 (`control.H.md`), `rounded = control.RADIUS.md`, `border = 1`; fill, edge and focus copied from `select.luau:120-140`.
     - `expanded = menu.open`, `on_click = menu.toggle`, the glyph `Icon` at 16.
     - Its **own `label`** (the `symbol_trigger` string): Dropdown applies `label` only to its default trigger (`dropdown.luau:1036-1046`). B's spec loses it.
   - **Name field:** `TextField { id, value = name, name = t(name) }` with no label, plus `placeholder`, `autofocus`, `grow = 1`, the count unchanged, and **no `on_commit`**. [A, B; C and D wrongly keep it]
3. `field.wrap { w_full, label = working_directory, hint = checking/location, error = folder_error, box = Dropdown{…} }` (`field.luau:156-177`). [B, D]
   - The Dropdown keeps `search`, the "Add new project" action (`on_click`) and `on_choose`; panel width about 420 (460 less the dialog's `p = $space.5` each side).
   - Its trigger is a full-width field button copied from `select.luau:103-198`: folder icon, the project name in FadeText, a 14pt chevron.
   - Give each item `icon = "folder"`: without one the menu draws letter tiles (`dropdown.luau:252-268`). [D, C]
4. `ui.show(error)`: the alert row from `project_editor.luau:741-757`, keeping `class = "droid-new-workstream-error"`. [A, B, C]
5. Delete:
   - the TextField `label` (line 200);
   - the symbol `label` function (187-195), whose string moves to the trigger button;
   - the `Text` label (221), the caption (250-266), the error `Text` (268-272) and the Kbd row (273-278);
   - the `Kbd` and `Text` requires and the `enter_to_start` key.
   - Update row 182.

**Confirmed bugs in the dialog:**
- `:213-215` `on_commit = start` also fires when the field is left changed (`dialog.luau:241-243`), so leaving the name field starts the workstream. Delete it; the dialog's own Enter starts it. [A, B]
- `:285-291` the dialog reopens by itself on every visit to Workstreams. It is mounted in the page's build (`init.luau:134`) and `opened` is never reset. Open only when the count rises past its value at mount. [B, C, D]
- `:292-299` the closing animation is cut. The presence turns "closed" at once and has no `exit` (`lower.rs:9547-9551`), so `dialog.luau:98-107` never plays. Key the presence on the open count only. [B]
- `:243-245` a real picker failure goes into `folder_error`, which keeps Start disabled (line 112) even though the chosen folder is valid. Put it in `error`. (Cancelling is fine.) [B]
- `:88-91` the check's failure handler has no `path:peek() == p` guard, so a stale failure can mark a newer folder wrong. [B, D]
- `:104/206` counts code points but `new_workstream.rs:76` counts UTF-16 units, so a name with emoji near 120 passes the dialog and fails the start. Count UTF-16 in Luau. [D]
- `:93` `zeron.context("session")` is always nil on the Workstreams page (`plugins/init.luau:13`), so "start on the open chat's project" never applies. Low priority. [D]

### Workstream settings (`workstream_settings.luau`)

1. **List:** `Settings.Page { title = ws_settings.title }`, then a `Group` of rows `{ label = title or untitled, truncate = true, on_click → chosen }`; the chevron is automatic. Show skeleton rows while loading instead of the blank `ui.column{}` at line 153 (B and D cite `projects.luau` for skeletons; I didn't open those lines). Keep the EmptyState. [A, B, C, D]
2. **Detail:** `sub_page(back(ws_settings.title → chosen = nil), Settings.Page { title = w.title })`, copying `add_agent.luau:31-66`. No `description`, no `trail`. [A, B, C, D]
   - **Section "General":** a Group with `Row { label = Name, description = name_description, stacked = true, control = TextField { id, value, name, w_full = true, on_commit = rename } }` (`profile.luau:759-771`). [B]
     - An empty or unchanged name puts the field back (Factory's `B`, quoted in `crates/ui/src/harness/workstream_settings.rs:5-6`). [D]
     - A failed rename is a toast. [B]
   - **Section "Models":** a Group of 4 rows, each `Select { value, name, w = 200, options = f.choices, on_change = pick }`. A failure is a toast and puts the old value back. [A, B, C, D]
3. Key the presence on loading / empty / list / `detail:<chat>` only. [all four]
4. Delete:
   - the requires at 16-18 and the trail Button (161-169);
   - `description = title` (160) and `on_focus_change` (103-107);
   - the error shown in place of the description (94-96) and the `models_error` Text (115-119);
   - `w = 260` and the `ws_settings.all` key.
5. Update `page_tests_b22.rs:151`: the target becomes `role:button "Agent model"` (`select.luau:105`). Say in the commit that the control changed. [B]

**Confirmed bugs in Workstream settings:**
- `:140-150` the presence key holds every value, so the page is rebuilt on every save and focus and typed text are lost. [all four]
- `:97-107` a rename goes out twice on blur: `on_commit` and `on_focus_change(false)` both call it, and `w.title` is stale until the reload. [all four]
- `:69-81` a pick made during a save is dropped, yet the picker shows it (`dropdown.luau:644-648` sets the value first); a failed pick leaves the unsaved value showing. [B, D]
- `:101` `w = 260` is past the 240 cap. [D]
- `:200-233` the leads' "Settings" menu item is registered only once a chat transcript has mounted. [A, B, D]
- `workstream_settings.rs` `fields()` gives `""` for a lead with no model or reasoning, which is how a new workstream starts (`new_workstream.rs:130-132`). The Select then shows its placeholder; the property test allows the empty value. GPUI shows the first choice (`harness/workstream_settings.rs:126-133`). [C, D]
- `picked()` doesn't clamp reasoning to the new model's levels when the orchestrator model changes; GPUI does (`pickers.rs:2927-2934`). [D]
- The page sits at the left (`plugin_pages.luau:19-26`). [B]
- A failed list leaves a blank page with only a toast. Minor. [A]

### Bugs only one answer found

- **Real:**
  - B: the cut closing animation, the picker failure blocking Start, the left-aligned page.
  - D: the UTF-16 count, the reasoning clamp, the empty-name reset, the session being nil on the Workstreams page.
  - A: the blank page on a list failure.
- **Plausible, needs the live app (C):** `Op::List` reads `lead_chats()` (`workstream_settings_bridge.rs:20`), which is filled only while something holds the watch (`bridge.rs:189-200, 330`). The Settings page never calls `droid.workstreams()`, so the list can come up empty after launch. Cheap fix: call `droid.workstreams()` in the page's build.
- **Not real:**
  - A's picker-cancel bug.
  - A's and D's unguarded `folders` call: a component body runs once, and the extra check is harmless.
  - C's subscription leak in `launches()`: `pcall(ui.on_cleanup)` balances inside a reactive scope. Unverified, likely false.

### What all four missed

- A custom Dropdown trigger gets neither the Dropdown's `label` nor its `trigger_ref` (`dropdown.luau:1029-1046`). The button needs its own label, and the close-when-hidden behaviour is lost.
- `#droid-new-workstream-name` lands on the TextField's outer column, which includes the count. A geometry test must compare the symbol button with `role:textbox "Workstream name"`; the same-height check C and D propose against the id would fail by construction.
- The centring fix belongs once in `plugin_pages.luau`, not in each page.
- Deviation row 182 records the user's decision on the hint, so deleting it needs the user's yes.

## Verification method (only what exists in the repo)

1. **Before placing a node,** read the real host in `ui/screens`: what it `provide`s, whether its parent is absolute with `pointer_events = "none"`, and whether it shares a presence cell. Examples: `composer.luau:1678/1692` (the dock is the parent of `#chat-composer`; the fixture at `droid_agents_fixture.luau:57` has it inverted) and `session.luau:262-272`.
2. **Headless tests,** run from `apps/zgx` with `cargo test --locked --bin zeron-zgx plugins::droid`:
   - `app.click` is a real hit-test, but `shown()` only checks opacity (`testing.rs:681-705`). Add `app.bounds(target)` checks (`:604`): width and height above 0; the symbol button level with the name textbox at h = 32; the page's left edge centred.
   - Fixtures must copy the host's containers. The Settings fixture lacks the shell's centring wrapper.
   - Reuse the `hit_sweep_tests.rs` pattern (move the pointer, dispatch) on `ui/hit_fixture.luau`.
3. **Live check:**
   - `bun .claude/skills/verify-droid-harness/wider/serve.ts`, then `scripts/zgx-test.ps1 -Port <port> -DroidHome <home> -DryRun`, then the launch, then `-Check`.
   - `zgx/zi.ts` with `node`, `click`, `snapshot` (`ZI_OUT=…png`), `errors` and `contributions` (match counts only), and `windows`.
   - `zgx/front.ps1 <pid>`, then `zgx/shot-screen.ps1 <pid> out.png` for every open menu: it must print `popups: ≥1` and no warning.
   - Snapshot Zeron's Edit project dialog and Settings › General next to Daemon's and compare them.
   - `%USERPROFILE%\.daemon-zgx-test\zgx-stderr.log` must gain no new lines.
   - Journey: `VERIFY_DAEMON_PORT=… VERIFY_WORK_DIR=… bun .claude/skills/verify-droid-harness/wider/zgx-workstreams.ts`.
4. **Process:** per HANDOFF lines 20-22, the in-app check runs as the round-end Haiku check through `zgx-test.ps1`. Until it has run, report any UI change as "not seen in the app".
