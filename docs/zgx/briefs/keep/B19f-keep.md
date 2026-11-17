---
title: B19f keep: a flow stage's label is part of its stage (one hover, one tooltip)
kind: builder's notes (not a finding)
checked: 28a0aba9520c4d82e7b0d90d9be538c5ed4e452e (plus B19b 9aa0d31a, B19d b58e084e; the B19f change uncommitted)
sources:
  - apps/zgx/plugins-builtin/droid/auto_flow.luau
  - apps/zgx/src/plugins/droid/page_tests_b19b.rs
  - apps/zgx/src/plugins/droid/page_tests.rs
  - ~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx/src/compose_tooltip.rs
  - ~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx/src/input.rs
  - ~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx/src/scene.rs
  - ~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx-script/src/lower.rs
  - references/re/factory-re/extracted/pretty/renderer-index.js
---

Merge into `zgx-plugin-ui.md` (hover, tooltips) and `zgx-droid-listeners.md` (the flow).

## How a plugin knows a node is hovered, and widens what counts as it (zgx d391ea7)

No Zeron or zgx change is needed for any of this.

- **Hover is an ancestor chain.** zgx keeps the hovered node and its ancestors; a node hears `PointerEnter` when it joins that chain and `PointerLeave` when it leaves (`input.rs` ~1820-1860, `hover_event` ~1864). Moving between a node and its children tells the node nothing.
- **`on_hover = function(inside: boolean)`** on any node: true on enter, false on leave (`lower.rs` 5683-5693). Keep it in a `ui.use_state` (component state: `ui.use_state` errors outside a component's scope, `node.rs` 6265; wrap the piece in `ui.component`). `ui/ds/checkbox.luau` 113/167 is Zeron's own use.
- **No group-hover style.** `hover`/`active`/`focus`/`disabled` style only the node itself (`node.rs` 4507-4533); to change a child on its parent's hover, read the state in a reactive prop (`opacity = function() ... end`).
- **No focus-visible flag for scripts.** `on_focus`/`on_blur` get nothing (`lower.rs` 5725-5734); `focus = {...}` is plain focus. A tooltip shows on keyboard focus only (`compose_tooltip.rs` `InputEvent::Focus`, `focus_visible_now`). The flow approximates `:focus-visible` as "focus that came while the pointer was off the node".
- **A tooltip opens and closes with its anchor's enter and leave** (`compose_tooltip.rs` ~395-450, `cx.target == cx.current_target`, the anchor's own hover). So a child of the anchor, wherever it is drawn, keeps the tooltip open, and the tooltip is placed against the anchor's own box (its layout rect, not its children's).
- **A child outside its parent's box is still hit** unless something clips it (`scene.rs` `hit_test_walk` 6706-6830: each node is tested against its own bounds and the inherited clip). Opacity 0 is not hit (same walk), nor is `pointer_events = "none"`.
- **Widening a hit target without moving the tooltip** (Factory's `::before` trick): give the anchor a clear absolute child covering the extra area. `auto_flow.luau` `Stage` does this.

## The flow's stages now (B19f)

- `auto_flow.luau` `Stage` (a `ui.component`): one `droid-flow-stage droid-flow-<stage>` div at the footprint (`hit`), carrying the tooltip, the role/label/focus/click for Triage, and `on_hover`/`on_focus`/`on_blur`. Inside it: a clear box over the union of the label box and the footprint (Factory's `$hitX`, `$hitY`, `$hitWidth`, `$hitHeight`, R:565640-565792), then the label row (`.droid-flow-label`, `pointer_events = "none"`), opacity 0 while hovered or keyboard-focused (R:564991-565033).
- The label has no tooltip, click or hover look of its own any more; clicking it reaches the stage's `on_click` through the clear box.
- Selectors: the stage `role:button "Triage"` (others have no role: `.droid-flow-intake` etc.); the label `droid-pane-flow >> "TRIAGE"` or `.droid-flow-label`.
- Tests: `page_tests_b19b.rs` `resting_on_the_triage_label_shows_the_stages_tip_where_the_footprint_does`, `the_triage_label_hides_while_its_tip_shows`, `moving_from_the_triage_label_to_its_tower_keeps_the_one_tip` (helpers `tip_showing`, `rest_away`; `dashboard()` now records `droid_call`). `page_tests.rs` `the_automations_tab_draws_a_listeners_card_and_flow` measures the tip against the footprint, not the label.

## Factory's flow node: what Daemon still does differently (found, not built)

- Factory's flow tooltip opens at once: `zf` with `delayDuration: 0` (R:565764). Daemon's waits zgx's default (300 ms; Windows: twice the hover time). zgx-script has a tooltip delay knob (`Tooltip::delay`; check its Luau name before using).
- On hover Factory brightens the node: faces `brightness(1.18)`, edges a 1.5 px stroke mixed toward the heading colour, source marks brighter (R:564991-565025). Daemon's canvas draws no hover look.
- Factory's cursor on a stage without a handler is `help` (`vcc` `$interactive`, R:564925); Daemon's is the default.
