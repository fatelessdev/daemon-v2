---
title: B19b keep: where a zgx tooltip lands, and testing a pane in a real window's layout
kind: builder's notes (not a finding)
checked: 28a0aba9520c4d82e7b0d90d9be538c5ed4e452e
sources:
  - apps/zgx/plugins-builtin/droid/auto_flow.luau
  - apps/zgx/ui/droid_automations_pane_window_fixture.luau
  - apps/zgx/src/plugins/droid/page_tests_b19b.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
---

Merge into `zgx-plugin-ui.md` (tooltips) and `zgx-droid-listeners.md` (the flow).

## A tooltip's place (zgx d391ea7)

- Default placement: above the node, centred, 6 points off (`~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx/src/compose_tooltip.rs` 59-63, `Tooltip::placement`). Change it with `tooltip_placement = { side = "bottom", offset = 4 }` (zgx-script `node.rs` 4233; example `crates/zgx-script/tests/ui.rs` 1965).
- A text tip is a panel, max width 320, Zeron's padding (9, 6 above, 8 below) (`compose_tooltip.rs` 209-225; Zeron's look `crates/zgx/src/compose.rs` 2208, zgx's default 2183). So the text node's top left is ~140 points left of a 72-point anchor's left edge for a ~280-point tip.
- **Reading the inspector's tree:** a tooltip's `(x, y)` there is its text's top-left corner, not its anchor. Check the text's middle against the anchor's middle before calling a tooltip misplaced (R27 item 24 was such a misread: text at (761, 252), Triage's footprint at (866, 283), 72 wide: centred, just above).
- In a page test, `app.bounds("\"<tip text>\"")` is the text node, not the panel: the panel adds the padding around it.

## Testing a pane where a real window puts it

- `apps/zgx/ui/droid_automations_pane_window_fixture.luau`: the Automations tab in a 480-point side panel at x 760, content from y 88, for a 1240 x 820 window (R27's window, 1.25 DPI: captures 1550 x 1025). The flow lands at (772, 250) against R27's measured (774, 247).
- `page_tests_b19b.rs` `dashboard(w, h)`: that fixture with "Sentry sweep" aimed at a listener with a badge, its Dashboard open (the setup of `page_tests.rs` `the_automations_tab_draws_a_listeners_card_and_flow`, self-contained). Reuse it for any Dashboard-flow test that measures positions.
- The flow's selectors: the stage's footprint is `role:button "Triage"` (the `hit` div, auto_flow.luau 141-158); its label box is `droid-pane-flow >> "TRIAGE"` (166-188). B18c's test hovers the label; B19b's hovers the footprint (what a person and R27's checker hover).

## Factory's flow tooltip (for a later question, not built)

- `zf` (R:72526-72552): side "top", align "center", sideOffset 5, collisionPadding 10 by default. The flow passes align "center" in the diagonal layout and sideOffset `2 * scale` (R:565654-565765).
- Anchor: the node's own box (`vcc`, R:564928-564929: "Extends the hit target over labels and badges without moving the tooltip anchor"). Hovering a label in Factory anchors to the node, not the label.
- While the tooltip shows, Factory hides the node's label group (R:564991-565033, `[data-node-label-group] { opacity: 0; visibility: hidden }`), since the tip covers it.
- Daemon today: the label box has its own tooltip, anchored to the label (above it); the label stays drawn under the footprint's tip. Both differ from Factory; reported to the planning session, not changed.
