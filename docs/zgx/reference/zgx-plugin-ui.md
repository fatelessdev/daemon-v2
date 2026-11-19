---
title: zgx plugin UI reference
kind: builder's notes (not a finding)
checked: a393ad77c65c1d53269758614fddf174bca66236
sources:
  - apps/zgx/ui/ds/
  - apps/zgx/plugins-builtin/github/
  - apps/zgx/plugins-builtin/git/init.luau
  - apps/zgx/plugins-builtin/git/repo.luau
  - apps/zgx/plugins-builtin/git/view.luau
  - apps/zgx/plugins-builtin/droid/
  - apps/zgx/ui/screens/settings/devices.luau
  - apps/zgx/ui/screens/shell/sidebar.luau
  - apps/zgx/ui/screens/panel/home.luau
  - apps/zgx/ui/screens/panel/browser.luau
  - apps/zgx/ui/screens/plugins/init.luau
  - apps/zgx/src/plugins/examples_tests.rs
  - crates/engine/src/plugins/agents.rs
  - apps/zgx/ui/droid_automations_pane_window_fixture.luau
  - apps/zgx/src/plugins/droid/page_tests_b19g.rs
  - apps/zgx/ui/chat_fixture.luau
  - apps/zgx/plugins-builtin/droid/session_commands.luau
  - apps/zgx/plugins-builtin/droid/plan_bar.luau
  - apps/zgx/ui/droid_status_line_fixture.luau
---

# zgx plugin UI reference

Where things are when a built-in plugin draws a page, a panel tab, a menu or a dialog on zgx in Zeron's own design language, and how to test it headless. Read this before reading `apps/zgx/ui/ds/` again. Line numbers as checked.

Merged by session 14 (2026-11-15) from the keep-files of B5's builder and B6 part a's builder, plus what session 14 read for B6 part c; B6 part c's keep-file merged by session 15; part d's was appended nearly as its builder wrote it ("From B6 part d", at the end) and still wants merging into the sections above.

Checked again at B12's commit (session 19): the droid plugin's files B4 to B12 added (`auto_*.luau`, `status_line.luau`, `ledger_pane.luau`) are covered by the `plugins-builtin/droid/` source; the `{plugin,page}` route hook moved to `ui/screens/plugins/init.luau` 190-191; `data_table.luau`'s hooks are at 24 (`on_sort`), 36-37 (`on_row`, `row_label`), 88 and 135. Also described here and outside the repository: zgx-script in `~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx-script/src/` (`node.rs`, `testing.rs`, `driver.rs`) and `crates/zgx/src/inspect.rs` beside it.

## Plugin SDK (`plugins-builtin/<plugin>/zeron.luau`; the droid copy's lines)

- `zeron.page{id,title,icon}` 528; `zeron.tab(kind, build)` 501; `zeron.place{at="hook:panel.empty", ...}` 387 (built inside a component of its own; what fails there draws nothing); `zeron.context("session"|"panel")` 226; `zeron.live(name)` 311 (e.g. `"panel_key"`).
- `zeron.store(key, default)` 756 (persisted per plugin; host action `<prefix>.store_set`); `zeron.s(key)` 800 (a string) and `zeron.t(key)` 817 (reactive text) read `locales/<lang>.json`.
- `zeron.models(harness)` 1240 answers `{ {id,label,description,efforts={strings},options} }` (engine shape: `crates/engine/src/plugins/agents.rs` 542-555); `zeron.set_default_model{harness,model,effort?}` 1256 (agents.rs 751-771 checks the model is the harness's). Both go through `ui.call("<prefix>.agents", {op,args,device})` (1190). On zgx's side `set_default_model` also sets the shared `plugins.new_chat_model`, which is what a new chat starts on (`apps/zgx/src/plugins/mod.rs` ~2152-2165).
- `zeron.open(route)` 1333 invokes `zeron.open` (`"home"`, `{session=...}`, `{plugin=,page=}`; the `{plugin,page}` route hook is in `ui/screens/plugins/init.luau` 190-191); `zeron.compose(text, {replace?, session?})` fills, never sends (Zeron 0.3.7's form: see "Composer drafts from a plugin" below); `zeron.toast` 1380.
- Every place's build cost is reported with `ui.invoke("<prefix>.cost", ...)` (zeron.luau 355-366): a test host must hear it.
- Manifest permissions (`zeron-plugin.json`): each SDK call names its own (`pages.add`, `panel.tabs`, `navigate`, `compose`, `models.read`, `models.set`, `web` for `ui.webview`, `files` for the folder dialog).
- Panel-home entries and their key letters: `plugins-builtin/git/init.luau` 44-96; opening a panel tab: `git/repo.luau` 597-608 (`panel.open_tab{kind,title,icon,data}`).

## Composer drafts from a plugin (Zeron 0.3.5-0.3.7; merged from the 0.3.7 merge's keep-file, checked at b5f41110)

- `zeron.compose(text, { replace?, session? })` (`plugins-sdk/zeron.luau` `M.compose`): the plain string form appends on a line of its own to the shown chat's draft and gives the composer the keys (row 137 holds). Host: `apps/zgx/src/plugins/mod.rs` `compose()` (~486). **It drops `session = ""`** (~498, `.filter(|s| !s.is_empty())`; test `compose_takes_words_alone_or_with_replace_and_a_chat`), though upstream's SDK comments say `""` means a new chat's draft. Until upstream settles it no plugin can name a new chat's draft, so the Droid plugin's Continue in chat keeps its 0.15 s timer (`auto_dialogs.luau` `continue_in_chat`: `zeron.open("home")`, then `ui.after(0.15, zeron.compose(draft))`).
- Window side: `ui/screens/plugins/init.luau` `run`, `r.kind == "compose"`, through `ChatShared.peek_text_of` / `set_draft_of`. A chat not shown keeps the words in `kept`; `ChatShared.show(key)` restores them when it opens.
- `zeron.focus_composer()` (Daemon, row 142): its own request `compose_focus` (`ChatShared.focus:add(1)`). Keep it: `compose("")` would add a newline.
- Reading drafts needs the "draft" permission: `zeron.draft()`, `draft_of(session)`, `drafts()`, and `take_draft` / `put_draft` / `swap_draft` / `drop_draft`. Host `mod.rs` `draft_of` (~527) and the "draft" request (~2509); window `shared.luau` `lift`, `lay`; grants in `grants.rs` OWN_ACTIONS / OWN_SHARED. The Droid plugin doesn't ask for it.
- Focus on arrival: `ui/screens/chat/composer.luau` ~851-875 (`chat_composer_arrived`) gives the composer the keys a tick after the route moves to a session or home, so write a chat's draft then open it; no focus step needed. Rewind does exactly that (`session_commands.luau` `rewound`: `compose(words, {session = chat})`, then `open({session = chat})`).
- Message hover actions: `ui/ds/transcript.luau` `strip` shows when `at or copy`; plugins add buttons through the `chat.message.actions` hook beside Copy (Rewind: `rewind.luau` `M.AT`).
- Preview's blocked actions: `src/plugins/preview.rs` `BLOCKED` must name every action the code refuses to a preview (`refuse("…")`), or the refusal never fires (test `every_action_the_code_refuses_is_blocked`). A Droid action refused to a preview needs its row there.

## A menu draws its anchor (from B18b)

`ui.menu(Menu.panel { anchor = node, … })` and `ui.popover(…)` draw `node` in place (`ui/demos/menu.luau:77`, `ui/ds/file_viewer.luau:1472`). Never put the anchor in the tree as well, or it draws twice (R26 item 4's two stacked "Approve Spec"; `plan_bar.luau`, tested by counting `#droid-plan-approve` in `the_plan_tab_shows_a_review_and_answers_it_as_factorys_panel_does`).

## A tooltip on a disabled node (from B18c)

zgx's hit test returns no node over a disabled one (zgx crate `input.rs` ~3000, `hover_event` ~1874), so a `tooltip` on a `disabled` node never shows. Put the tooltip on a wrapper and give the disabled child `pointer_events = "none"` (`ledger_pane.luau` `agent_row`, the form of Factory's `Gn` span around a disabled button).

## Raw elements (zgx-script `node.rs`)

- An unknown property is a runtime error, and the host withdraws the whole plugin ("plugin X failed and is withdrawn"). There is no `border_b`/`border_t`: `border = 1, border_sides = {top,right,bottom,left}`.
- `tooltip` (node.rs ~4217) takes a string or a node, never a function. To make it follow state, rebuild the element in a `ui.presence` keyed on the state. Many ds components (Badge, PanelHome Row, Button labels) do take functions; raw `ui.div` doesn't.
- A component's `id` prop becomes its root node's id: don't pass data under `id` to your own `ui.component`s.
- A Node has one parent: anything drawn twice must be built by a function.
- A field inside a `ui.presence` that redraws loses focus: keep search fields outside it.
- `ui.web({})` / `ui.webview{web, html, base_url, on_load, on_message, ...}`: install_web and the props at node.rs ~6400-6460 (`:html(html, base)`, `:run(js)`, `:exit_full_screen()`).

## ds components (`apps/zgx/ui/ds/`, `require("@ds/<name>")`)

- `data_table.luau` Props 16-30: `{columns={{label,align,w}}, rows=n, cell(r,c)->Node, label}`, plus Daemon's hook `on_row(r)` / `row_label(r)` (rows become focusable buttons) at 36-37 and ~135. Zeron's has no sorting header; Daemon's second hook adds one (a Column's `sort` and `on_sort`, see "From B6 part d").
- `dialog.luau` Dialog 309, its props 45-70: `{open=state, title, tone, icon, size sm|md|lg, confirm={label,on_click,keep_open,busy,disabled}, cancel, hold, ...}`; `ui.rich` spans 228-234.
- `menu.luau`: one design for every menu (header 1-22). `Menu.Panel`, `Menu.Group { heading }`, `Menu.Rule`, `Menu.Row` 176-275 (passes `tooltip`/`disabled` through), `panel` 424. **A ticked row:** `Menu.Row { checked = state or function }` (RowProps 44; the check drawn at 262-263). Zeron's own menus with several ticked rows: `ui/screens/shell/sidebar.luau` ~1086, `ui/screens/panel/home.luau` 633 and ~944. The row-menu pattern (IconButton plus `ui.menu(Menu.panel{open, anchor, ...})`): `ui/screens/settings/devices.luau` 241-300.
- `settings.luau` Section 175, Group 225 (a card of rows), Row 389-430; `panel_home.luau` Row 68, Choice 148 (`{id,icon,label,key,on_click}`); `badge.luau` Badge 31-88, Dot 295; `status.luau` Spinner 218; `icon_button.luau` 73-117 (`tooltip=false` to drop its own); `chart.luau` header 1-25 (`{type="bar", x, series={{name,color={token=...},values}}, stacked, legend}`); `tabs.luau` (`value` state, `options`, `look`, `trail`, `on_change`; picks on click and on focus, 57-66 and 115-130).
- Also used by B5, props in each file's head: SearchField, Select, TextField, TextArea, Steps, Stat, Surface, EmptyState, skeleton, banner.

## ds Dropdown (`ui/ds/dropdown.luau`), one choice out of a few

- Item 35-70, Props 87-178 (`value`, `items`, `tone filled|ghost|chip`, `heading`, `on_choose`, `width`, `placement`, `search`, `trigger` 160-162 for the caller's own trigger, `head` and `extra` for the caller's own content at the panel's top and foot). It holds one value; it has no multi-select.
- **Actions below a rule:** `actions = { { label, icon, on_click, shown } }` (type at 75-80, prop 92, drawn 1564-1580; the rule and the inset show only while an action is `shown`; the keys run through the items and on into the actions, 586-625). This is Zeron's shape for "Clear filters" under a list of choices.
- `tone = "chip"` trigger 303-322; the trigger is a `ui.button` labelled `props.label` (1044-1046); the panel with `search = false` is a focusable `role = "listbox"` labelled `props.label` (1624-1642), so tests reach `role:listbox "<label>" >> "<item>"` (as `examples_tests.rs` ~3035 does for the Git scope chip).
- An item with no `icon`/`mark`/`svg`/`hue`/`src`/`emoji` draws a letter tile, its first letter in `$accent` (`tile` 228-269): that was the "green highlight" on B5's filter. Zeron's own few-choice chips give every item an `icon` (and often a `description`): `plugins-builtin/git/view.luau` 175-196 (scope chip, `placement = { side = "bottom", align = "start", offset = 4 }`), `ui/ds/composer.luau` 374-386 and 1418-1450 (access chip, `heading`, offset 6). Other uses: `ui/screens/shell/sidebar.luau` 602, `settings/appearance.luau` 83.
- The chosen item's row: `bg = "$zeron.menu.selected"` (1259-1261), text ink at 9 % / 6 % (`palettes.luau` 353); its `selected` prop is for assistive technology only (zgx-script node.rs ~4612).
- `heading` (155-157) draws `Menu.Heading` over the items only with `search = false` (1461-1480).
- `.dropdown-fold` (`folding` 338-354) exists only for a Dropdown given `expanded` (1203-1208): of Zeron's own, only `ds/model_picker.luau` 885 (the composer's model chip). Folded, it is 0 tall with its head and search clipped inside; zgx's inspector lint (`inspect.rs` ~1057-1100) reports that as "content overflows its clip vertically". The line is Zeron's, not a plugin's.
- Icon names checked in `ui/ds/icon_svgs.luau`: `list` 108, `calendar` 49, `action-play` 27, `moon` 118, `tuning` (the filter chips').
- Running an action closes the panel first (`run`, 623-629). Zeron's own uses of `actions`: `screens/shell/sidebar.luau` 609, `plugins-builtin/git/view.luau` 129. `keep_open` (148, 649) stops a pick from closing the panel; it was written for the folding model picker.
- The chip trigger's look (`TRIGGER.chip`, 303-322) is private to the file: no ds component draws it apart from a Dropdown.

## Several ticked rows: `@ds/context_menu` hung from a trigger (from B6 part c)

- Zeron's own way: `ds/panel_home.luau` 906-1031. A trigger inside `ContextMenu { open, hook, items }`; `hook` hands over `at(x, y)`, and the trigger's `on_click` calls `at(x + w - menu_w, y + h + 4)` (window points from a `ui.ref()`), which hangs the menu from the trigger's end. A secondary click on the trigger opens the same menu.
- Entries (type 41-54): `{ label, icon, checked = fn, keep_open = true, on_select }`. `keep_open` runs `on_select` and leaves the menu open (369-373). Checked rows are `role = "menuitem"` with `checked` and a check at the end (684-689). The menu has its own arrow keys and type-ahead. Zeron's toggle that stays open: `screens/panel/home.luau` 942-951 (`lanes_options`).
- With `open` set by the caller (no hook), the menu opens under the box from its start, first item lit (860-868); `screens/panel/browser.luau` 802-862 does this.
- **Why not `ui.menu(Menu.panel{...})` with `Menu.Row { checked }`:** zgx's native menu moves the arrow keys over `Role::MenuItem` nodes only (zgx's `crates/zgx/src/compose_menu.rs` 83-103, 219-310; the roles `menuitem`, `menuitemcheckbox`, `menuitemradio` map to it, zgx-script `node.rs` 3528). `Menu.Row { checked }` sets `role = "checkbox"` unless given one (`menu.luau` 214), so the keys skip it; no Zeron screen passes `menuitemcheckbox` today.
- Small pieces: Zeron's "clear" glyph is `close` (`ds/text_field.luau` 232-240, `ds/file_tree.luau` 2849-2860). A count in a pill: `Badge.Count { n = fn }` (`badge.luau` 276-291). `Button { tone = "ghost", size = "xs" }` is 24 tall with `$zeron.space.tight` sides, the size of the panel's controls (`button.luau` 59); its colours differ from the Dropdown chip (`$text.secondary` against `$text.tertiary`, a `$zeron.secondary.bg` hover against `$hover`). A ds `Button`'s `label` may be a function.
- Plugin locales fall back from the shown language to its parents, then to English (`plugins-builtin/droid/zeron.luau` around 800-815); the droid plugin's `zh-Hans.json` holds few keys.
- Used in: `plugins-builtin/droid/auto_list.luau` `filters()` (Dropdown `actions` "Clear filters", `automations.clear`, shown off All) and `auto_pane.luau` `Pane.View` (`wanted` a list of statuses, `toggle`, `status_filter()`: ContextMenu + hook + Button xs + Badge.Count). Factory's lines: `references/re/factory-map.md`, row "Automations filters".

## Page layout

- A plugin page as Zeron lays one out: `plugins-builtin/github/board.luau` 600-665 (scroll, column max 960, gutters `$space.6`, `$space.4` under 640), registered in `github/init.luau` 99-110.
- A full example of a multi-screen page: `plugins-builtin/droid/auto_page.luau` (screen state + `ui.presence` per screen) and its modules `auto_*.luau` (header comment of auto_page lists each).
- A panel tab drawn from a published report: `plugins-builtin/droid/ledger_pane.luau` (B12: `@ds/markdown` small for prose, `@ds/progress` for the meter, chips with a path tooltip; `zgx-droid-ledger.md` maps it), registered in `init.luau` beside the Automations tab, its empty-page entry a `PanelHome.Choice` shown only on a Ledger lead.

## Headless tests

- Page in its place: a fixture like `apps/zgx/ui/droid_automations_fixture.luau` (`provide = { page = {...} }`), driven by `TestApp` as in `src/plugins/droid/page_tests.rs` (`page_in`: host functions, heard actions, `async_action` stubs for `ui.call`) and `src/plugins/examples_tests.rs` (238, 2806: `host.async_action(name, |asked| async move { Ok(json_value(&v)) })`).
- `TestApp` (testing.rs): `click/fill/type_text/hover/key/keys/find/target/bounds/tree/wait_until/frames/error`, `pick_folder`. Targets (driver.rs head): `#id`, `role:button "Text"`, `"Text"`, `[n]` for the nth match, `>>` to narrow.
- A node fading in (a presence's `enter` opacity) takes no clicks: give it frames first. `app.error()` shows a script error; the plugin's withdrawal is reported to `<prefix>.problem`.
- Windows: the inspector's `snapshot` takes no picture (macOS only); use a PrintWindow capture for evidence.

## Checking a page in the running test zgx (from B5's Sonnet check)

- A covered zgx window draws no frames (the inspector says it "isn't presenting"), so the page looks frozen: bring the window to the front first.
- The sidebar's "Automations" row returns to the page's last screen; the crumb link "Automations" goes to the list. The list pages by 15: find a row with Search (clear it with the "Clear" button; ctrl+a doesn't select).
- Ids to reach: `#droid-automation-delete` (the Delete dialog), `#droid-automation-fullscreen` (the Dashboard's full screen; Esc closes), `#droid-open-automations` (the tab's entry on a lead's panel home), `#droid-automations-pane`, `#droid-automation-events`; Create with Droid's composer is `role:textbox "Message"`.
- The inspector's lint toast names Zeron's and the Git plugin's files; none of the droid plugin's `auto_*.luau` were in it at B5.

## Build commands (compile only)

- `cargo test --locked --bin zeron-zgx --no-run` and `cargo build --locked` in `apps/zgx`, from PowerShell with `vcvars64.bat`'s environment imported (set every `NAME=value` line of `cmd /c '"C:\Program\VC\Auxiliary\Build\vcvars64.bat" >nul && set'`, `RUST_MIN_STACK=8388608`, then `cargo`).

## From B6 part d: a sorting header, sorting in the plugin, models, a dialog that stays open (merged by session 15)

### A sortable column header (`ds/data_table.luau`)

- Zeron's screens have no sortable header. zgx itself has a library widget `ui.data_grid` with a `sort` state (zgx-script `library.rs` ~321-350), but no Zeron screen uses it and it doesn't draw in Zeron's look.
- Daemon's second hook in `data_table.luau` (beside `on_row`/`row_label`): a Column's `sort` ("none" | "asc" | "desc", a plain value: the caller redraws the table when it changes) and `on_sort()`. With `on_sort` the header cell is a `ui.row` button (`role = "button"`, focusable, labelled with the column's label) holding the label and a 12 pt slot (`ui.div`, `$text.tertiary`) with `alt-arrow-up`/`alt-arrow-down`; the slot stays empty for "none" so the label doesn't move; the arrow sits before the label when the column is `align = "end"`.
- No accessible sort state: zgx's nodes have no `aria-sort` (props `selected`, `checked`, `expanded`, `description`, `value_text` exist, zgx-script `node.rs` ~4600-4660).
- A slot holding a glyph, Zeron's way: `ui.div { w, h, shrink = 0, items = "center", justify = "center", color = "$text.tertiary", Icon { ... } }` (`ds/code_editor.luau` 3227, `ds/command_palette.luau` 1772).

### Sorting in the droid plugin

- Paging and filtering are in Rust: `automations.rs` `filtered` (the `automation_filter` rule, `droid.automation.filter`), so the sort is there too: `asked.sort` → `model::TitleSort::named(..).apply(&mut matched)` before the paging. `model::locale_compare` approximates JS `localeCompare` (ICU root order: case ignored first, small before capital on a tie, punctuation < digits < letters, digits one by one; accents not folded).
- The sort state lives in `auto_list.luau`'s `Body` component (`ui.use_state("none")`), so it is none again whenever the list screen is built anew; the body's presence key includes it.

### Models and a new Droid chat

- `zeron.models(harness)` rows (engine `agents.rs` `model_row` ~542-555) carry `id, label, description, efforts, options`, **not** the proto's `Model.default` (`crates/proto/src/agent.rs`: "clients pick the marked row and fall back to the first row"). Droid's catalog (`crates/harness/src/droid/catalog.rs` ~107) sets `default: false` for every model. zgx's composer picks marked-else-first (`ui/screens/chat/composer.luau` `default_of`, ~89-102). The plugin's `auto_dialogs.luau` `default_model` does the same, so it starts working if the SDK row ever carries `default`.
- `auto_parts.luau` `P.models()` keeps the list in one state, `{}` after a failed read; `continue_in_chat` asks `zeron.models` again when it holds none.
- A dialog that stays open while its work runs and says why it didn't finish: `confirm = { keep_open = true, busy = fn, ... }` and a `ui.show(fn, Text { fn, ... })` child (Zeron's `ui.show` with a function: `ui/screens/chat/home.luau` 51, `settings/profile.luau` ~966).

### Headless tests

- `page_tests.rs` `automations_page(models)`: the Automations page with a three-row list read (a setup, Broken, Nightly), the welcome skipped, rules answered by `Automations::filtered`, `zeron.open`/`zeron.compose.insert` and every `plugin.droid.agents` op heard in the third return (`("agents", op)`). Used by `the_automations_title_header_sorts_the_list` and `create_with_droid_with_no_model_keeps_the_dialog`.
- Row order in a tree: the first index of each `"<name>"` in `app.tree()`.

## Hover, focus and tooltips from a plugin (B19b, B19f; zgx d391ea7)

No Zeron or zgx change was needed for any of this. Paths under `~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/`.

- **Hover is an ancestor chain.** zgx keeps the hovered node and its ancestors; a node hears `PointerEnter`/`PointerLeave` only when it joins or leaves that chain (`zgx/src/input.rs` ~1820-1864). Moving between a node and its children tells the node nothing.
- **`on_hover = function(inside)`** on any node (`zgx-script/src/lower.rs` 5683-5693). Keep it in `ui.use_state`, which errors outside a component's scope (`node.rs` 6265): wrap the piece in `ui.component`. Zeron's own use: `ui/ds/checkbox.luau` 113/167.
- **No group-hover style:** `hover`/`active`/`focus`/`disabled` style only the node itself (`node.rs` 4507-4533). To change a child on its parent's hover, read the state in a reactive prop (`opacity = function() ... end`).
- **No focus-visible flag for scripts:** `on_focus`/`on_blur` get nothing (`lower.rs` 5725-5734). A tooltip shows on keyboard focus only (`compose_tooltip.rs` `focus_visible_now`).
- **Cursors:** `cursor = "help"` and the rest (`lower.rs` 9440-9476); `scene.cursor_for(id)` / `cursor_at(x, y)` read them in a test.
- **A tooltip opens and closes with its anchor's own enter and leave** (`zgx/src/compose_tooltip.rs` ~395-450), so a child of the anchor, wherever drawn, keeps it open; it is placed against the anchor's own layout box. It shows 300 ms after the pointer rests (Windows: the system hover time), goes on leave, press or any key, and has no timeout.
- **Placement:** above, centred, 6 points off by default (`compose_tooltip.rs` 59-63); `tooltip_placement = { side = "bottom", offset = 4 }` changes it (`node.rs` 4233). A text tip is a panel, max width 320, padding 9 / 6 above / 8 below (`compose_tooltip.rs` 209-225).
- **Reading a tooltip's place:** in the inspector's tree and in `app.bounds("\"<tip text>\"")` the box is the tip's *text*, not its panel or its anchor. Compare the text's middle with the anchor's middle before calling a tip misplaced (R27 item 24 was such a misread).
- **A child outside its parent's box is still hit** unless clipped (`zgx/src/scene.rs` `hit_test_walk` 6706-6830); opacity 0 and `pointer_events = "none"` are not hit. So a hit target widens without moving the tooltip by giving the anchor a clear absolute child over the extra area (Factory's `::before` trick; `auto_flow.luau` `Stage`).
- **Popups are windows of their own on Windows** (menus, popovers, tooltips): see `zgx-in-app-capture.md`.
- **Testing a pane where a real window puts it:** `ui/droid_automations_pane_window_fixture.luau` lays the Automations tab in a 480-point side panel at x 760, content from y 88, in a 1240 x 820 window (R27's, 1.25 DPI).

## Reading a canvas, a glyph's tint and a cursor in a page test; holding a call open (B19g)

- **A canvas's commands:** `app.find("\"<its label>\"")` finds the canvas's label holder, a `Container(Overlay)`. Walk `scene.children(id)` down to `NodeKind::Canvas(arc)`, then `arc.commands()` (`&[zgx::canvas::Draw]`: `Clip`, `Fill { path, brush, rule }`, `Stroke { path, brush, style }`, `Restore`; `Brush::Solid(zgx::scene::Color(r, g, b, a))`, `style.width`). Commands that move between states are matched by `path` (`Path: PartialEq`). Example: `page_tests_b19b.rs` `drawn()`, `stage_now()`.
- **A glyph's colour:** the svg node's `NodeKind::Svg(data)`; `SvgData`'s `tint` is private, but `{:?}` prints `tint: Some(Color(..))`.
- **A reactive colour from a computed hex:** `color = function() return ui.raw("#rrggbbaa", "why") end` (a bare `#hex` is refused; `visual_ink.paint` does the same).
- **A cursor:** `scene.cursor_for(id)` (own, else the nearest ancestor's) and `scene.cursor_at(x, y)` (the topmost hit; `pointer_events = "none"` skipped).
- **A plugin call held pending:** in `host.async_action("plugin.droid.droid_call", ...)`, make a `tokio::sync::oneshot`, keep the sender in an `Rc<RefCell<Option<_>>>`, return `async move { rx.await.map(...).map_err(|e| e.to_string()) }`; the call waits until the test sends (`page_tests_b19g.rs`).
- A disabled ds `Button` shows `disabled` on its tree line; ds `Button` passes a `disabled = function` through to `ui.button`.

## The chat page with Droid's plugin, headless (B19e)

- `ui/chat_fixture.luau` mounts with the Droid plugin the way `page_tests.rs` `page_in` mounts its fixtures (`lend_design_system`, `expose_surface`, `expose_own`, `locales::publish`, the `plugin.droid.*` actions, `set_plugins`); `run_command("go_s2")` opens chat s2. The proxy's events go in through `plugin.droid.droid` = `{ sessions = { s2 = { rewind = { idle = true }, events = [...] } } }`. A `/` pick is sent as a reference: the fixture's `calls` state reads `send:s2:[/review](zeron-invoke:…)`.
- The editor's text menu (`src/editor_menu.rs`, `editor_menu.at`) is not installed there: neither `Key::ContextMenu` nor `driver::right_click_at` opens it, so anything about it needs a running zgx.

## A dialog held in shared state outlives the node that draws it (B20b, `06165ca2`)

- `ui.after` / `ui.every` timers live only as long as their owner (zgx-script `node.rs` ~6306, the comment over `"every"`/`"after"`). A dialog whose shared state (`ui.state(...)`) is cleared by a timer in the drawing component is never cleared when that component unmounts first. That happens when the dialog's own action opens another chat or page: the next time the place is shown, the dialog is drawn again, fresh and empty.
- The fix is an `ui.on_cleanup` in the same `opened()` helper that clears the shared state when the dialog was shut (`not open:peek()`) and is still the same dialog. It is in `auto_dialogs.luau` `opened()` (R26 bug A) and `session_commands.luau` `opened(n)` (R28 B4, `/create-skill`'s Start). Any new plugin dialog kept in shared state needs it too.
- Session-command events are not replayed: `session_commands.luau` `heard()` acts on each event id once (`seen`, `floor`). A dialog that comes back comes from the stale dialog state, not from an event.

## A tooltip on a disabled ds Button (B20b)

- The pattern of "A tooltip on a disabled node" above, now also in `plan_bar.luau` `reject()`: a `ui.row { shrink = 0, tooltip = ... }` wrapper around a `Button { pointer_events = "none", disabled = ... }`. ds `Button` passes `pointer_events` through to `ui.button` (`ui/ds/button.luau` ~104-110). A `tooltip` on the disabled Button itself never shows.
- Factory: `HJl` (renderer R:539849-539897) wraps the reject button in `Gn { content, show = isMissingComment }`; the words are `chat.specReviewApprovalBar.addInlineCommentToRequestChanges`, in Daemon `plan.needs_comment`.

## Headless test notes (B20b)

- `ui.show(cond, node)` keeps its node mounted (it takes a Node, not a builder: zgx-script `node.rs` ~5766). To unmount and remount a subtree in a fixture, use `ui.presence(key, build)`.
- `droid_status_line_fixture.luau`'s state `droid_status_line_fixture.away = "1"` takes chat-a's transcript down, as the window does when another chat is opened; `"0"` brings it back.
- `TestApp::hover` hovers the target's centre by position, so it shows what a real pointer would (a disabled node's own tooltip does not show).
- Builtin plugin Luau is read from disk at test time: a red check can set a Luau fix aside and rerun without rebuilding.

## Timers inside an effect, testing a burst, the design lint (R41 parts A and B; checked at `26417de4`)

- **A timer made inside a running effect is dropped before that effect's next run** (zgx `crates/zgx/src/reactive.rs` `Runtime::own`). An effect that sets a guard and then `ui.after(0, act)` loses the act when a second change reaches it before the next frame (a launch's burst of publishes, two claims in one frame). Rule: keep the act pending and mark it done inside the timer, so each run of the effect arms it again (the act must be idempotent). Used in `mission_tab.luau`'s opener (`2e454282`), `plan_pane.luau` and `lead_cards.luau` (`d33cc56f`), and `droid.luau` `per_team`'s tell to the host (`d498ed9f`: `asking[team]` stays set until a timer tells). `droid.luau` `M.session`'s `soon_chat` has the same shape but is called from builders, not effects.
- `ScriptHost`'s `Shared::set` ignores a value equal to the one held, so an effect runs again only on a real change. `files_link.luau`'s effect reads only `chat.droid_link`, and every claim (`ui/screens/chat/droid_links.luau` ~101) bumps its `n`.
- **Testing a burst:** a shared's `set` from the host runs the plugin's effects at once, so set twice before `app.frames(..)`: `app.host.shared("plugin.droid.droid", Value::Nil).set(..)` twice (a `publish()` helper that runs frames after each set hides the bug). Examples: `page_tests_b24` (the mission tab's ready-then-moved frames; the header test's two publishes), `page_tests.rs` (the Plan tab), `page_tests_b17b`'s Agents test, last section (the spawn, then the spawn renamed).
- **The design lint in a page test:** `host.design_lint(zgx_script::DesignLint::Warn)` before the scripts build (zgx-script `lib.rs` ~3182); read findings with `app.host.warnings()` (each line holds "design lint"). A fixture calling `ui.theme.strict("warn")` does the same from Luau. `page_tests_b17b`'s `page()` turns it on and its `ok()` asserts none. Its scale: `$space.1`..`$space.8` (4, 8, 12, 16, 24, 32, 48, 64); half-steps for controls only, `$zeron.space.hair` (2), `tight` (6), `snug` (10) (`ui/ds/tokens.luau:34`, `apps/zgx/README.md` "The design system's rules").
- **A relaunch in a page test:** `ScriptHost::new(..).storage(dir)`, then `app.host.save()`, drop the app and mount again on the same dir; `ui.persist` values come back. Read a component's persisted state with `app.host.states()` (`page_tests_b24` `a_new_chat_never_starts_in_mission_mode_after_one_did`, on Zeron's `chat_fixture.luau`).
