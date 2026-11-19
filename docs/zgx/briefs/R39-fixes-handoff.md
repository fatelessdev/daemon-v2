# R39 fixes: handoff (session 42, stopped early)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. The brief was to fix R39's bugs A-D (`R39-in-app-check.md`, Result). The planning session stopped the work after bug A's diagnosis and an untested fix. Nothing is committed but this file and the patch below. `daemon/droid` is clean.

## Where each bug stands

| Bug | State |
|---|---|
| A "Interrupted" on a waiting agent | **Diagnosed** (cause confirmed in the code and in shot 13). Fix written, **not built or tested**, saved as `docs/zgx/briefs/r39fix-wip.patch`. Its test isn't written yet |
| B agent fold inside Zeron's work group | Not started |
| C Mission details tab not reopened after relaunch | Not started |
| D no mission header right after acceptance | Not started |

## A: a waiting agent's chat reads "Interrupted"

**Evidence.** Shot 13 (`evidence/20261119T124224Z-r39-in-app/13-asker-open.png`) shows two chat **panes side by side**: the lead "Release train" on the left and Asker on the right ("Message from orchestrator / ASKER ask the person", then "Interrupted" over the COLOUR question card). That is a split, not the chat page. `checks.md` 3b: the node `text "Interrupted"` comes from `ds\transcript.luau:627` (`turn_line`).

**Cause (confirmed by reading the code).**

1. View Agent → `plugins-builtin/droid/agents_tab.luau:93-101` `M.open_agent` → `zeron.open { session, beside = lead }` → `ui/screens/shell/agent_split.luau` `M.open`, which puts the agent in a **split** beside its lead (deviation row 174).
2. In a split the chat page isn't made at all: `ui/screens/shell/page.luau` ~303-307, `ui.show(function() return not grouped() end, view)` with the comment "In a split, the panes show the chats: the chat page isn't made." Every pane, focused or not, is a `LaneTab.Tab { tab = { kind = "side_chat", chat = id, data = { split = true, focused } } }` (`page.luau` ~1612-1626), inside `#split-pane-<id>`, which provides `session = id` (`page.luau` ~1676-1680).
3. The only elements carrying `hook = "chat.transcript"` and `hook = "chat.transcript.head"` are in `ui/screens/chat/session.luau` ~261-272, the chat page. `ui/screens/chat/lane_tab.luau` has neither (its body column at ~1278-1284 mirrors session.luau's hook column but without the hooks).
4. The Droid plugin's status line (`apps/zgx/plugins-builtin/droid/status_line.luau`, `zeron.place { at = "hook:chat.transcript" }`) is what watches the chat's Droid session and tells `droid.turn_word(chat, { live, text })`. With no hook in a split it is never placed, so nothing is said, `turn_glue.luau:88` gets `live = s.running == true` = false (Asker has no run on this device, finding 5.31 (a)), and `turn_state.luau:171-177` reads "Interrupted" after the 15 s grace.
5. R35's headless test (`src/plugins/droid/page_tests.rs` `the_status_line_stands_in_its_own_chats_working_word`, fixture `ui/droid_status_line_fixture.luau`) lays each chat out by hand with the `chat.transcript` hook, as session.luau does. So it passes, but it never goes through a split, which is the path View Agent takes.

**Same loss for every plugin place in a split** (not seen yet, same cause): `files_link.luau:70` (Shared files link opener), `plan_pane.luau:423` (opens the Plan tab as a review comes: a lead in a split would not get its Plan tab), `session_commands.luau:269, 291` (typed command results, the handoff note), `mission_header.luau:210`, `mission_handoff.luau:64`, `new_workstream.luau:554` (all `hook:chat.transcript.head`). Missions open workers beside their orchestrator on Ctrl+click too (`agent_split.luau` `agent_of`, "worker").

**Ruled out.** A different chat state (Asker's Droid session is waiting, the roster shows "Waiting on you"); a reload (none happened between View Agent and shot 13); the turn foot read from another source (it is `turn_glue` through LaneTab's `turn_state`, `lane_tab.luau` ~1189, the same `TurnGlue.of`).

**The fix (in `r39fix-wip.patch`, not built or tested).** In `lane_tab.luau`'s body column (~1278), `hook = if split then "chat.transcript" else nil`, and a first child `ui.div { hook = if split then "chat.transcript.head" else nil, w_full = true }`, as session.luau has them. The `session` is already provided by the lane column (`lane_tab.luau` ~1260) and by `#split-pane-<id>`. A panel's side chat (not a split) gets no hook: it isn't a page. In a split the chat page isn't made, so no chat gets two places. This is a small hook in a Zeron file; no Factory behaviour changes (the words stay Factory's `Svl`/`xla`, R:446657, R:317070, I:13096), so no deviation row. Apply with `git apply docs/zgx/briefs/r39fix-wip.patch`.

Check before relying on it: `zeron.place`'s `before` placements (session_commands' column of dialogs) land as a sibling before the hooked column inside the lane's body; make sure they take no height in the pane (they return dialogs or empty divs).

**The test to write (red first).** Extend `apps/zgx/src/agent_split_tests.rs` `a_roster_click_opens_the_agent_beside_its_lead_with_the_leads_panel` (real shell, real `page.luau` split, fixture `ui/shell_fixture.luau`, commands `droid_agents` and `open_agent_g1` at ~1415-1436). Add a fixture command (for example `fixture.transcript_places`) that does `ui.contribute { target = "hook:chat.transcript", after = <node reading ui.use_context("session") and drawing text id "beside-<id>"> }` and the same for `hook:chat.transcript.head` ("head-<id>"); `zeron.place` is `ui.contribute { target = p.at, after = Guard }` (`plugins-builtin/droid/zeron.luau` ~500-512), and `zeron.context("session")` reads `ui.use_context("session")` (`zeron.luau` ~207-217; the provided value may be a computed, unwrap it with `:get()` if so). Run it before the split, then after `open_agent_g1` assert both `beside-a3` and `beside-g1` (and the head ones) exist, once each. It should fail on today's code (no hook in a split) and pass with the patch. Then run the existing `page_tests` status line test and the wide run.

## B, C, D: not started

The brief's instructions stand (`R39-in-app-check.md` Result; the fixer's brief in the planning session). Pointers gathered, unread:

- **B:** shots 12/13 (lead shows only "Worked for 1s"), 16 (opened: "Started 1 agent · New agent Asker"). Read Factory's renderer first (`references/re/factory-re/extracted/pretty/renderer-index.js`, `references/re/factory-map.md`), then `apps/zgx/src/droid_agent_group.rs` and `chat.rs` `blocks_of`, and `docs/zgx/findings/5.32-unticked-rows.md` in-app item 1. Decide whether Zeron's compact transcript folds every tool row this way (then not a bug, keep it).
- **C:** shots 36-38; `plugins-builtin/droid/mission_tab.luau` opener (~359-391), `ui/screens/panel/state.luau`, `docs/zgx/briefs/R38-fixes-handoff.md` bug 3. The R39 stderr had no `open_tab` line (`checks.md` "Stderr of this run"). One thing to check given A: whether the mission chat was shown in a split or on the page after the relaunch (if a split, A's cause also hides the mission tab's opener if it sits at a `chat.transcript` hook).
- **D:** shot 35 (no header after Approve), 36 (header after reload). The header is `mission_header.luau:210` at `hook:chat.transcript.head`. Check whether it waits on something only a reload brings (`mission_watch`, `hydrate_droid_mission`, the mission core). Also check, as for C, whether the chat was in a split at the time (shot 35).

## Builds and tests run

None. No binary was rebuilt.
