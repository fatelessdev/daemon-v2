# B11: a workstream's listeners in the proxy, and the Automations pane's Listener card and data flow

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 16 (2026-11-15) from `findings/5.17-listeners-on-zgx.md` (worklist row "Workstreams: listeners, Ledger, PRs, settings", listeners part ticked) and 5.20's "One shared-folder reader". Read 5.17 whole, and 5.20's "How it lands on zgx" and point 3. For one Opus 5.5 subagent at high effort, following `briefs/README.md`, "Every brief". Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, on top of what is committed there (B7 lands before this starts); commit nothing. B12 (the Ledger's Migration tab) comes after you and builds on your shared-folder reader, so keep it general.

**Launch no zgx, no engine and no Droid daemon, and touch no running process.** Ordinary tests only.

## What to build

1. **The shared-folder reader in the proxy**, one for every reader of a workstream's folder (the listeners' configs now; the Ledger's report and documents in B12):
   - Per workstream a plugin is showing: `LIST_SHARED_FILES { spaceId }`, then `READ_SHARED_FILE { spaceId, documentId }` only for a document whose `(id, version)` hasn't been read.
   - Its rhythm is a parameter: the Files listing's 15 s while shown and 60 s while not (`crates/ui/src/harness/shared_files_view.rs:88-89`, Factory's `bgn`/`E8e`). A failed read is tried again with the next listing.
   - Reads are bounded the way B6 part b bounded the proxy's other reads (`automations::Read`, deviations 129 and 130). A call that never answers must not block later reads.
   - Pure state and rules in a file of their own beside `automations.rs` (`shared_folder.rs`), unit-tested; the bridge only spawns and publishes, as `automations_bridge.rs` does.
   - The `space_id` comes from the workstream listing the proxy already reads (`ListMissionsV2`).
2. **The listeners' rules in Rust** (5.4), beside the proxy: `apps/zgx/src/plugins/droid/listeners.rs` carrying from `crates/ui/src/harness/listeners.rs` the rules and their tests:
   - `config_slug`, `parse_config`, `badges`, `automations_by_session`, `mark`, `distinct_sources`, `next_run_label`, `schedule_line`, `short_title`, `Stage`.
   - It leans on `roster::Source` and the automations' `Row` and `schedule::label`. Use B4's copies where they exist; carry over what's missing.
   - The GPUI file stays as it is (frozen).
3. **Published**, per workstream:
   - `listeners = { [listener session] = { name, description?, sources = [{ key, label, glyph }], folder? } }`, the sources already distinct.
   - On each automation row of that workstream, the listener's session when it has a badge.
   - A workstream with no `space_id` still gets badges from agents and automations (name only).
4. **The Listener card** in `auto_pane.luau`'s detail, shown when the automation's target session has a badge (Factory `Ncc`, R:566276; R:883551-883563):
   - Title, name, description, data sources (or "no data sources").
   - "Open listener agent", which opens the session through the existing `Asked::Session` path.
   - Zeron's card and ghost buttons.
   - Strings are Factory's `automations.automationListenerSetup.*` (`i18n-en.js`, object `gMu`), through `locales/`.
5. **The data flow** above the pane's dashboard, on the same condition (`Occ`, R:883707):
   - Its geometry is `crates/ui/src/harness/listener_flow.rs` (pure numbers, Factory's lengths, with tests), carried into Rust beside the proxy. The proxy publishes the laid-out shapes (5.4: rules stay in Rust).
   - The plugin draws them on `ui.canvas` with `ui.path` (zgx-script `node.rs` ~5449; `ds/chart.luau` 255, 425 for how).
   - Deviation 85 (fixed fit, no pan or zoom) carries over; read it and `automations/data_flow.rs` in the GPUI tree for what the frozen app drew.
   - Its Triage click opens the listener agent like the card.
6. **What isn't drawn yet.** "Open skills" (the Files tab), the flow's Agents click (the roster tab) and its PRs click (the PRs tab) have nothing to open on zgx yet. A button that does nothing is not drawn, so leave each out. Rewrite deviation row 126 in `references/factory-deviations.md`:
   - The card and the flow are now drawn.
   - "Open skills" and the flow's Agents and PRs clicks are left out until their tabs exist (5.17, "What the card and the flow can do").
   - Keep its who-decided cell and add "session 16 build, B11".
7. **Check `Fru`'s next run** (5.17, "Found on the way"): Factory falls back to the next time worked out from the schedule when `nextRunAt` is missing and the automation isn't paused. If the GPUI rule (`listeners.rs:127`) differs from `Fru`, follow Factory (`jru`, R:896520-896536); the GPUI app is not the spec. Say which you did.
8. **Connector glyphs:** deviation 82 carries over. Look up whether zgx's icon set has connector logos and say so; don't add icons.

## Tests

- The reader's state: reads only new versions, retries a failed read on the next listing, its rhythm switches with shown/not shown, a hung call doesn't block the next read.
- `listeners.rs` and the flow geometry: the GPUI tests carried over.
- A page test (`page_tests.rs`): with a badge published for an automation's target session, the pane draws the card and the flow, and "Open listener agent" asks to open that session; without one, neither draws.
- `cargo test --locked --bin zeron-zgx plugins::droid` in `apps/zgx`. Paste the counts.

## Report

What changed, file by file. Tests and counts. What items 7 and 8 found. The new text of row 126. Any difference from Factory with no row: stop and ask through your report; don't build around it. The keep-file (`B11-keep.md`) per "Every brief" step 6, including the reader's interface for B12.

## Result

(To be filled from the builder's report.)
