---
title: B19g handoff: Factory's hover look on the listener flow; create-skill's examples locked while starting
kind: builder's handoff (stopped at the user's decision, session 28; no code changed)
checked: 9a7e0ee8 (worktree claude/zgx-upstream-merge-349f10, B19f on top)
sources:
  - references/re/factory-re/extracted/pretty/renderer-index.js (R:564900-565110, R:565760-565990, R:566070-566090)
  - apps/zgx/plugins-builtin/droid/auto_flow.luau
  - apps/zgx/src/plugins/droid/listener_flow.rs
  - apps/zgx/src/plugins/droid/page_tests_b19b.rs
  - apps/zgx/ui/ds/visual_ink.luau
  - apps/zgx/ui/ds/palettes.luau
  - apps/zgx/ui/ds/themes/zeron-dark.json, zeron-light.json
  - ~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx/src/{cursor.rs,compose.rs,canvas.rs,scene.rs}
  - ~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/zgx-script/src/{lower.rs,canvas.rs,testing.rs}
---

The brief is `B19-r27-fixes.md`, part B19g. Read it and `keep/B19f-keep.md` (the `Stage` component, how hover reaches a plugin) first. The work stopped after reading, and nothing in the worktree was changed for B19g.

Estimate when work stopped: about 20% done (all reading). A fresh builder needs roughly 1.5 to 2.5 hours, builds and red checks included, once the brightness question below is settled.

## 1. Factory's flow-node hover rules, in full

These rules are from the prettified `renderer-index.js`.

**The node wrapper (R:~564900-564911).** The wrapper is absolute at `$x/$y` with `z-index: 2`. On `&:hover, &:focus-within` it gets `z-index: 8`, so a hovered node paints over its neighbours.

**`vcc`, the trigger button (R:564912-565033):**
- **Cursor:** `cursor: $interactive ? "pointer" : "help"` (R:564925). `$interactive` is `Lt`, meaning the stage has a handler (R:565778-565800).
- **`::before`:** the hit-area extension (B19f has already built it).
- **Resting colours, keyed by stage state:**
  - With `data-stage-state`: `--flow-node-outline: var(--border-2)`, top `--surface-3`, left `--surface-2`, right `--surface-1`.
  - When active, running or approved: primary mixes (not used by Daemon's listener flow).
- **Hover look (R:564991-565033).** It applies on `&:hover, &:focus-visible, &[data-state='delayed-open'], &[data-state='instant-open']`. The Radix tooltip-open states are included, so the look lasts exactly as long as the tip shows:
  - `[data-node-face], [data-node-edge], [data-node-source-marks]`: `transition: none`, so hovering in is instant.
  - `[data-node-face]`: `filter: brightness(1.18)`.
  - `[data-node-edge]`: `stroke: color-mix(in srgb, var(--flow-node-outline) 58%, var(--text-heading)); stroke-width: 1.5px`.
  - `[data-cabinet-rim]`: `stroke: var(--border-4); stroke-width: 1px`. This is the rim's resting stroke, so the rim does not change. The CSS comment says "Paper nodes have no stage state … Keep it matching the tray walls, which only brighten on hover".
  - `[data-node-source-marks]`: `filter: brightness(1.18) saturate(1.12)`.
  - `[data-node-label-group]`: `opacity: 0; visibility: hidden`. B19f has already built this.

**`ycc`, the node's svg (R:565035-565110). These are the resting styles and the leave transitions:**
- `[data-node-face]`: `stroke: none; transition: filter 100ms ease-out`.
- `[data-node-edge]`:
  - `fill: none; stroke: var(--flow-node-outline)`, round caps and joins, `stroke-width: 1px`.
  - `transition: stroke 100ms ease-out, stroke-width 100ms ease-out`.
  - `vector-effect: non-scaling-stroke`.
- `[data-node-level]`: `opacity: 0.72`. Tower rings are edges at 72%. **Daemon draws the rings at full outline today.** That is a resting-look gap; it was not asked, so report it rather than fix it.
- `[data-cabinet-floor], [data-cabinet-wall]`: `fill: var(--surface-1); stroke: var(--border-4)`, 1px. The right wall is filled `--surface-2`. A face's own stroke brightens with it, because the filter acts on the whole element.
- `[data-cabinet-rim], [data-cabinet-slot]`: `fill: none; stroke: var(--border-4)`, 1px.
- `[data-node-label-group]`: `transition: opacity 100ms ease-out`.
- `[data-node-source-marks]`: `color: var(--text-muted); transition: filter 100ms ease-out`.

On leave, the look eases back over 100 ms. On enter there is no transition. Daemon's canvas can only switch the look instantly; say so in the report.

**Which drawn part is which (markup R:565815-565990, `_cc` R:566079-566082).** Here is how each piece Factory draws maps to Daemon's draw ops (`listener_flow.rs` `shapes`, ~376-404):

| Shape | Factory part | Factory marking | Daemon draw op |
|---|---|---|---|
| Tower / source | top, left and right polygons | `data-node-face` | `fill` top/left/right |
| Tower / source | `edgePath` | `data-node-edge` | `stroke` outline (`edges()`) |
| Tower / source | level polylines | `data-node-edge data-node-level` | `stroke` outline (`levels()`) |
| Cabinet | rim path | `data-cabinet-rim` + `data-node-edge`, but the rim rule wins, so it does not change | `stroke` outline (`rim()`), drawn first |
| Cabinet | floor polygon | `data-cabinet-floor data-node-face data-node-top` | `fill` top |
| Cabinet | 5 slot paths | `data-cabinet-slot`, not a face, so unchanged | `stroke` slot |
| Cabinet | 2 wall polygons | `data-cabinet-wall` + `data-node-face`, brighten with their stroke | `fill` wall + `stroke` slot outline |
| Source slab (`kind === "accent"`) | marks group | `data-node-source-marks` | the `ui.div` marks in `Flow.View` (`flow.marks`) |

The source slab is drawn as a tower. Its marks are a separate group, and Daemon draws them as `ui.div` marks in `Flow.View` from `flow.marks`.

**The tooltip.** It is `zf`/`Ge` with `delayDuration: 0`, `disableHoverableContent`, and `sideOffset: 2*T` (R:565764-565770). The delay stays zgx's, per row 164 (the brief).

## 2. What zgx offers (d391ea7)

- **The help cursor.** It exists: `cursor = "help"` (zgx-script `lower.rs:9440-9476` `cursor()`, 9459 `"help" => Help`). It reaches Windows through `zgx-desktop/src/application.rs:8990` (`CursorIcon::Help`) and `popup_window/win32.rs:110` (`IDC_HELP`). It needs no Zeron change.
- **Canvas redraws track state.** `compose.rs:2108` `canvas()` says "The callback tracks reactive reads", so a `draw` that reads a `ui.use_state` repaints when the state changes. `visual_ink.hex` reads `ui.theme.current:get()`, so a theme change repaints too.
- **The canvas API** (`zgx-script/src/canvas.rs` ~330-425):
  - `fill(path, paint, rule?)`
  - `stroke(path, paint, width?, { dash, draw, … }?)`
  - `line(...)`, `rect`, `circle`, `clip`, `restore`

  There is **no filter or blend on a canvas command.** Node styles do have `blend` (`scene.rs:976` `BlendMode`, including `ColorDodge`), but see the open point below.
- **Reading the drawing in a test.**
  - Find the canvas node. Its label is `listener.flow.label` = "Data flow for {name}", so the dashboard fixture's is `"Data flow for Sentry triage"`; check which selector form finds a label.
  - Call `app.ui.scene.borrow().kind(id)` (`scene.rs:6019`), which gives `zgx::scene::NodeKind::Canvas(arc)`.
  - `arc.commands()` gives `&[zgx::canvas::Draw]` (`canvas.rs` ~495-524: `Clip`, `Restore`, `Fill { path, brush, rule }`, `Stroke { path, brush, style }`). `Brush::Solid(Color)` uses `Color(pub u8, u8, u8, u8)` (`scene.rs:567`), and the stroke width is `style.width`.
  - Command order: 1 `Clip`, then the grid lines, then the connectors, then each node's `draw` ops in order, then `Restore`. Triage's index range follows from `listener_flow::shapes(&sources)`: the `grid` and `connectors` lengths, plus each earlier node's `draw` length.
- **Reading the cursor in a test.** Use `scene.cursor_for(id)` (`scene.rs:5887`, which walks up to ancestors) or `scene.cursor_at(x, y)` (5912).
- **Other test helpers.** `page_tests_b19b.rs` already has `dashboard()`, `tip_showing`, `rest_away` and the selectors `TRIAGE`, `TRIAGE_LABEL`. Signals' footprint is `.droid-flow-signals`; check the stage key in `listener_flow.rs` `Stage::key`.

## 3. The plan

1. **Lift the lit state to the flow.** Turn `Flow.View`'s body into a `ui.component` holding `lit = ui.use_state({})`, a map from stage key to boolean.
   - `Stage` keeps its own `hovered`/`keyed` (B19f) and calls `props.light(node.stage, hovered or keyed)` from `on_hover`, `on_focus` and `on_blur`.
   - The canvas `draw` reads `lit:get()`.
   - Factory also counts the tooltip's open state. In zgx the tip opens on hover or keyboard focus, so hover-or-keyed covers it. The look comes on at once, though, while the tip waits zgx's delay.
2. **Tag each draw op by part in the proxy.** In `listener_flow.rs` `shapes`, add `part` (`face`, `edge`, `level`, `rim`, `slot`, `wall_edge`) to each `{op, tone, points}`. Luau can't tell a cabinet's rim from a tower's edge, or a wall outline from a slot. `listener_flow.rs` is Daemon's own file. Update its unit test (`the_published_shapes_are_the_gpui_painters_at_the_fixed_fit`) and the doc comment at ~334.
3. **Draw a lit stage in the hover look.**
   - Faces and wall outlines brightened.
   - Edges and levels: mixed `$border.strong` 58% toward `$text.primary` (Factory's `--text-heading`) at 1.5 px. Use CSS color-mix, premultiplied. `ink.hex`'s `mix` is not premultiplied, and it only resolves colour words or `#` strings, so pass `ui.theme.get("border.strong")` and `ui.theme.get("text.primary")` values.
   - Rim and slots unchanged.
   - Draw the lit stage **last**, as the wrapper's `z-index: 8`.
4. **Brighten the source marks** (the `flow.marks` divs) while the source stage is lit. Use a reactive `color` with the same brightness rule (`saturate(1.12)` does nothing on Daemon's grey marks).
5. **Help cursor.** In `Stage`, set `cursor = if node.opens then "pointer" else "help"`, on the stage div and its clear hit box.
6. **Create-skill dialog.** In `apps/zgx/plugins-builtin/droid/create_skill.luau`, disable the example "Use" buttons while Start runs.
   - **Factory's `Cdc` (R:568256-568321) is still unread.** Read it for everything it disables while `starting`; B19a's keep-file only saw the Use buttons and Start.
   - Cancel stays as row 152 says.
   - Reference: `docs/zgx/reference/zgx-droid-session-actions.md`.
7. **Tests.** Make each one fail on today's code, and red-check it.
   - In `page_tests_b19b.rs`:
     - Hovering Triage changes Triage's face fills to brighter colours and its edge strokes to width 1.5, and leaves the rim and slots alone.
     - The fills come back after `rest_away`.
     - Signals' footprint has `Cursor::Help`; Triage keeps `Pointer`.
   - Add a create-skill page test that holds Start's call pending and finds the Use buttons disabled. Put it in a new `page_tests_b19g.rs`, registered beside `page_tests` with one line, or extend B19a's own tests if they sit in a page-test file.
   - Run from `apps/zgx`: `cargo test --locked --bin zeron-zgx -- plugins::droid i18n_tests listener_flow`. Use the build env from `MEMORY.md` build-env-windows (vcvars64, mbx, `RUST_MIN_STACK=8388608`).

## 4. The open design point: brightness(1.18) on translucent faces

**This needs a decision before building**, by the planning session or the user, since it is about how Factory's rule maps onto Daemon's look.

Factory's faces are opaque (`--surface-1/2/3`), so `brightness(1.18)` makes the face as seen 18% brighter. Daemon's faces are translucent text ink over the pane (`auto_flow.luau` `TONES`: text at 0.16, 0.11 and 0.07, a session-27 decision). The window is glass (`zeron-dark.json`: `background #0b0b0dcc`, `surface.raised #ffffff0f`, `text.primary #ededef`; light: `#f5f5f7b8`, `#ffffffc7`, `#1b1b1d`).

The options:

**A. Apply the filter literally to Daemon's ink** (rgb × 1.18, alpha kept). This is CSS's exact meaning for a translucent element. Dark: `#ededef` clamps to white, which lifts the seen face by about 1 to 3 levels of 255. Light: under 1 level. **Invisible: the hover look would not show.**

**B. Brighten the face as seen, against the theme's backdrop.**
- Take the backdrop B as the theme's `background` made opaque, with `surface.raised` over it: dark about 26/255, light about 253/255.
- The face as seen is C = B + a(T − B), and the target is D = min(1, 1.18·C).
- Draw the lit face as ink over B that gives D: white at α = (D − B)/(1 − B) when D ≥ B, else black or text at α = (B − D)/(B − X). Use the same rule for the marks, against the lit face.
- Dark, top face: C ≈ 59 gives D ≈ 70, white at about 0.19. That is about +11 levels, like Factory's about +8 on `--surface-3`.
- Light: every face goes about white, as Factory's light `--surface-3` × 1.18 clamps to white.
- The cost: the result is wrong by whatever the glass shows through the 20% scrim and by any panel surface between. The faces stay translucent, so the grid still shows through, as it does at rest.
- **This is the builder's recommended reading.**

**C. A `blend = "color-dodge"` overlay node.**
- An overlay drawing the lit faces in grey `1 − 1/1.18 ≈ #272727` gives exactly `brightness(1.18)` of whatever is beneath (dodge: B/(1 − S)).
- The edges would then have to go on a third canvas above it.
- **Rejected:** the flow sits in a `scroll_x` with `fade_x`, which likely renders into an offscreen layer. Over that layer's mostly transparent backdrop, dodge draws the grey itself (W3C: (1 − αb)·Cs + αb·B). This can't be checked headless.

## 5. Files a builder will touch

| File | Change |
|---|---|
| `apps/zgx/plugins-builtin/droid/auto_flow.luau` | `Flow.View` → component; lit state; the hover drawing; marks; help cursor |
| `apps/zgx/src/plugins/droid/listener_flow.rs` | `part` on each draw op, and its unit test |
| `apps/zgx/plugins-builtin/droid/create_skill.luau` | Use buttons disabled while starting |
| `apps/zgx/src/plugins/droid/page_tests_b19b.rs` | the flow tests |
| new `page_tests_b19g.rs` | the create-skill test, if it doesn't fit elsewhere, plus its one-line registration |

None of these files has a v2 copy that needs re-blessing; they are plugin files, not Zeron UI files. There are no deviation rows, since all of this is Factory's way, but **say in the report**:
- The look comes on and goes off instantly, with no 100 ms ease-out.
- It comes on at hover while the tip waits zgx's delay.
- The tower rings are drawn without Factory's 0.72 opacity.

## 6. Deleted

Nothing: B19g wrote no scratch scripts and no notes file beyond this handoff.
