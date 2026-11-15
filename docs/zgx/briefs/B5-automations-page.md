# B5: the Automations page and the workstream's Automations tab

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

## The brief (session 11, 2026-11-15)

Phase 4 of `plan.md`: Daemon's Automations area as screens in zgx, drawn by the built-in Droid plugin (`apps/zgx/plugins-builtin/droid`) on the data B4 put in the proxy. Research: `findings/5.14-automations-and-software-factory.md` (ticked). Layout: **the user approved the mockup** https://claude.ai/artifact/SdZHYbqrPGmUbAcNikY8LY ("the automations on zgx pages look good"; the local file is `C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\mockups\automations-zgx.html`; read it for each screen's content and its notes).

**Work in** the worktree `.claude\worktrees\zgx-upstream-merge-349f10`. B4 (the proxy) is built there and **uncommitted on purpose**: build on it, change it where the page needs, and don't commit anything. The planning session commits B4 and B5 after seeing the page in zgx.

### The look: Zeron v3's, through zgx's own primitives (the user's emphasis)

The user: "make sure they're heavily inspired / use the same design language as the overall zeron v3 app on zgx and use the same primitives where possible". So:

- **Use `ui/ds/` components, never look-alikes.** Before drawing anything, read the `ds` files for what you need (`data_table`, `search_field`, `dropdown`, `select`, `menu`, `context_menu`, `button`, `icon_button`, `badge`, `status`, `tabs`, `tab_strip`, `tile`, `surface`, `card_actions`, `dialog`, `empty_state`, `steps`/`stepper`, `text_field`, `text_area`, `field`, `section_title`, `stat`, `chart`, `skeleton`, `toast`, `tooltip`, `list_row`, `model_picker`, `hint`, `kbd`). If a plugin can't reach a `ds` component, find how the shipped plugins do it (next point) before writing your own; write your own only for what `ds` lacks, from `ds`'s tokens, and list each one in the report.
- **Copy the shape of Zeron's own screens.** Read how zgx draws its pages and lists: `plugins-builtin/github/{init,board,card_row}.luau` (a plugin page with its own panel, a list of cards, its `···` menus), the Droid plugin's own Workstreams page (`plugins-builtin/droid/init.luau`), and one of zgx's own screens of the same kind (`ui/screens/settings/` for forms and sections, `ui/screens/shell/sidebar.luau` for rows and menus, `ui/screens/panel/` for a panel tab). Match their spacing, headings, row heights, empty and loading states, menus, dialogs and motion. Theme tokens only (`$zeron.*`, `$space.*`, `$font.*`): no raw colours or sizes.
- **Words through zgx's locale system** (the plugin's `locales/` folder, as the GitHub plugin keeps its own), in Factory's English.
- The mockup fixes **what** each screen holds and where things sit; where the mockup and a `ds` component disagree on a detail of look (a radius, a row height, a chip's shape), **the `ds` component wins**.

### What to build (each screen as in the mockup)

1. **Where it opens:** a sidebar row "Automations" under Workstreams in the sidebar's actions block, opening a plugin page (`zeron.page`), exactly as the Workstreams page opens (deviation 116 says how that row was added; reuse it).
2. **The list:** heading with refresh and **+ New automation** (to Templates); search (Factory's fields: name, description, stage, id, uuid, setup session); the trigger filter (All, Scheduled: deviation 62); the table Title · Trigger type · Runs on · `···`, the status dot or spinner with its tooltip, pending setups first with their progress line; the row menu (Run now, Edit with session, Pause / Resume, Delete; disabled with Factory's tooltip while a setup is pending); a pending row opens its setup chat; the Attention dialog for a setup that needs you; "{visible} of {total}". B4 left search and the trigger filter unexposed: add them to the proxy as rules (copy `model::matches_search` and `TriggerFilter`, already copied in B4).
3. **Empty:** Factory's empty state; the welcome cards on first visit (seen-mark in `zeron.store`) and from "How automations work".
4. **An automation:** breadcrumb, Edit, `···`, title, chip; **Overview** (Triggers, Configuration, Prompt, Events with Factory's paging and the Runs filter); **Dashboard** (the run page in a zgx web view: `ui.web` with the HTML, permission `web`, theme by `factory:set-theme` through the handle's `:run(js)`, **with Factory's Fullscreen** (the user's decision 2026-11-15), its empty and invalid-HTML texts; Recent runs).
5. **Edit:** Factory's form and order, Save off with "No changes have been made" until a field changes (add the "changed" rule to the proxy if it belongs in Rust), model and reasoning from `zeron.models("acp.daemon-droid")`, the schedule's preview line from `droid.automation.schedule()` as you type, Working directory with zgx's folder dialog (permission `files`), Delete with Factory's confirm.
6. **Templates and the wizard:** the hero, search, Popular use cases, Start from scratch; the five steps with Factory's step errors; Create with session opens the setup chat (`zeron.open` on the answer's chat).
7. **Create with Droid** and **Review & Improve:** Factory's dialogs. Create with Droid opens a new Droid chat with the composer filled, not sent (find the SDK path: `zeron.compose`, or a new chat with a draft); **its draft drops "with Factory"**: 'Create an automation named "<name>".' / "Create an automation." (the user's decision 2026-11-15, airgap).
8. **A workstream's Automations tab:** a plugin panel tab (`zeron.tab`, permission `panel.tabs`) on a workstream lead's chat, as `crates/ui/src/automations/pane.rs` and Factory's `automationsPane*` (list with search and the Active / Paused filter, the pane's detail with Back to automations, Overview with Run now / Pause / Resume / Delete and its edit form, the 14-day Dashboard with `ds/chart`). The filter needs the lead's agents' session ids: publish them from the proxy (`droid.workstreams()` rows, or a field the tab reads).

Factory's wording and rules for every screen: `references/ui-map/automations-factory.md`; GPUI's drawing for reference: `crates/ui/src/automations/{list,detail,gallery,dialogs,pane,visual,welcome}.rs` (frozen, read only). Dialog, form, empty and loading words are in those GPUI files (B4's report, `briefs/B4-proxy-automations.md`, "For the page builder").

### Deviations

Add rows to `references/factory-deviations.md` (the worktree's copy, next free number) in this change: Software Factory left out (it needs Factory's servers; 5.14); row 66 now a `zeron.store` key; row 68 now on every platform, Fullscreen built; Create with Droid's draft without "with Factory" (**user** 2026-11-15); the page's entry as a sidebar row (if not already covered by 116); anything else that differs.

### Checks

- `cargo test --locked --bin zeron-zgx plugins::droid` and any new tests; `cargo build --locked` in `apps/zgx` (from PowerShell with vcvars64 loaded). The engine needs no rebuild unless you touch `crates/`.
- **In zgx, on a test Droid, following `.claude/skills/verify-droid-harness/features/zgx-app.md` exactly** (serve.ts first; zgx with `ZERON_DROID_DAEMON_PORT` = its port, `ZERON_ZGX_ENGINE_DATA` = `%USERPROFILE%\.daemon-zgx-test`, `FACTORY_HOME_OVERRIDE` = its home; never 37643; stop only what you start). Seed automations straight on Droid's daemon (`daemon.create_automation`, the way `wider/zgx-workstreams.ts` drives the daemon client), then through the inspector: open the page from the sidebar row; see the rows and dots; open one; Overview and Dashboard; Pause and Resume from the row menu and see the dot follow; Edit a schedule and see the preview line, Save, see the change; Run now opens its chat; Delete with its confirm; the empty state; Create with Droid fills a new chat's composer without sending; the workstream tab on a lead (start a workstream as `zgx-workstreams.ts` does). Screenshot each screen with the inspector's `snapshot` and keep the PNGs in the evidence folder.
- **Leave a repeatable check** in the skill, `.claude/skills/verify-droid-harness/wider/zgx-automations.ts`, shaped like `zgx-workstreams.ts` (refuses without a test port, PASS/FAIL per check, evidence folder), and a section for it in `features/zgx-app.md` (memory `verification-skills-broad`). Copy the two files to the main checkout's `.claude/skills/verify-droid-harness/` as well (the folder is ignored by git).

### Report

Files and lines; the `ds` components used and any piece you had to draw yourself (with why); each check's result and the snapshot paths; the deviations rows; where you differed from the mockup or this brief and why; what's left.

## The in-app check (to a Sonnet subagent, after the builder reports)

The user's decision (2026-11-15): the builder (Opus) stops after its code, its tests and a clean build; a Sonnet subagent runs the in-app check. **It takes over where the builder stopped; it does not start again.** So the checker:

- **Starts from the builder's notes, not the sources:** `scratchpad\b5-api-notes.md` (what each screen shows and does, how to reach it, how to seed automations, what's shaky) and `b5-keep.md`, both in the planning session's scratchpad (`C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\`). It reads a source file only for something the notes don't answer.
- **Doesn't redo what's done:** no re-reading the brief's reference list, no re-surveying `ds`, no rewriting screens, no re-running the builder's unit and page tests. It uses the zgx the builder already built (`apps/zgx/target/...` in the worktree) and rebuilds only if the binary is missing or older than the worktree's last change.
- **Does only what's left:** the brief's "Checks" in zgx, step by step (serve.ts first, the test port, data folder and Droid home, never 37643), a snapshot of each screen in the evidence folder, and the repeatable check `.claude/skills/verify-droid-harness/wider/zgx-automations.ts` with its section in `features/zgx-app.md` (copied to the main checkout too).
- **Doesn't fix the page.** It reports each failure with the step, what it saw, the snapshot and the inspector output; the builder is resumed to fix, and the checker re-runs only the failed steps.
- Follows `briefs/README.md`, "Every brief", for its own notes (`b5-check-notes.md`).

## Result (session 11): built, not yet committed

Built by an Opus 5.5 subagent in the worktree, reviewed by the planning session. Hooks in Zeron's files: `ui/ds/data_table.luau` +12 (an optional `on_row` / `row_label`); `src/sessions.rs` +3 (`with_spaces`, where a Droid session opens). The manifest gains `ui.add`, `panel.tabs`, `navigate`, `compose`, `models.read`, `models.set`, `web`, `files`.

- **New:** `plugins-builtin/droid/auto_{page,parts,nav,list,detail,visual,edit,gallery,dialogs,pane}.luau` (3,299 lines); `ui/droid_automations_fixture.luau`. **Edited:** the plugin's `init.luau` (+75: the page, `zeron.tab("droid-automations")`, the panel-home choice "Automations", key A, on a lead's chat), its locales (+242), `page_tests.rs` (+319, two tests).
- **Checks:** `plugins::droid` 34 pass, including a headless walk of every screen (list, row menu, Overview, Dashboard and Fullscreen, Edit's Save-when-changed, Templates and the wizard's step errors, Create with Droid filling a composer without sending). The walk found and fixed four bugs (`border_b` isn't a property, which crashed the wizard in the app; a function tooltip; component `id` props; a duplicate node id). `cargo build --locked` clean. In zgx on a `serve.ts` Droid: the list with 18 seeded automations, the welcome and Templates (`01-welcome.png`, `03-templates.png`).
- **ds used** for nearly everything; drawn by hand where ds has none: the wizard's numbered stepper, the Templates hero and card grid, the run page's note states, the calendar tile.
- **Deviations:** 121 Software Factory left out; 122 Create with Droid's draft without "with Factory" (user); 123 the page from a sidebar row; 124 the tab from the panel home's choice; 125 Create with Droid's chat on Droid's first model (open); 126 the pane's Listener card left out (open); 127 no Title sort or Esc back (open, Factory unread); 66 the seen mark a `zeron.store` key; 67 the pane's Delete uses the page's dialog (open); 68 the visual on every platform, Fullscreen built, fixed heights (560, 640) for Factory's viewport units.
- **Left:** the in-app check of what the headless walk can't reach (Droid accepting each action, live refresh, the run page's web view and theme, Fullscreen, the folder dialog, Run now opening a chat, Create with Droid's chat, the workstream tab, Droid's real data, the look against the mockup) and `wider/zgx-automations.ts`, by the Sonnet checker; a headless test for the workstream tab; one 30 s timeout on `daemon.get_automation_history` from a slow test Droid; once, after the welcome, the page landed on Templates (not reproduced). The snapshots show a "zgx lint: 22 findings" toast from `repo.luau` (not B5's file; check whether it predates B5).

### The Sonnet check (session 11, about 08:03 to 08:55 UTC, 78% to 84% of the 5-hour window)

- **PASS in zgx on a `serve.ts` Droid:** Pause and Resume reach Droid (read back with `daemon.list_automations`), the dot follows and survives a refresh; Edit's preview follows the typing and Save puts `0 17 * * 1-5` on Droid ("Weekdays at 5pm UTC"); Run now opens a chat; Delete shows Factory's confirm and the record is gone; the refresh button re-reads (Droid pushes nothing, so new automations show after Refresh or the 30 s read); the run page draws in the web view, the theme reaches it ("dark"), Fullscreen opens and Esc closes it; Create with Droid opens a new chat with the draft in the composer, nothing sent; real data showed nothing odd.
- **Not done:** the workstream tab (no lead row appeared on the Workstreams page for the seeded lead, so no lead chat to open); the folder button (no folder window within 6 s; maybe the inspector's click isn't a user gesture); the look against the mockup; the empty and invalid run-page texts.
- **Lint toast:** not B5's: its 22 findings are in Zeron's files (`repo`, `activity`, `material`, and others), none in `auto_*.luau`.
- **A trap for later checks:** a covered or unfocused zgx window draws no frames and looks frozen (`frames` says "the window isn't presenting"); bring it forward first.
- **Repeatable check:** `.claude/skills/verify-droid-harness/wider/zgx-automations.ts` (both checkouts, git-ignored), 7 of 9 PASS; "Run now opens a chat" (the `#chat-session` wait) and "Create with Droid fills the composer" (`role:textbox "Message"`) need their targets tuned; its cleanup leaves the `zga-*` automations on the throwaway Droid.
- Snapshots `04` to `13` in the evidence folder. Notes: `b5-check-keep.md` in the scratchpad.

