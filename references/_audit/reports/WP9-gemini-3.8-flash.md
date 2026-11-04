## WP9 theme, motion, UI components and accessibility — Gemini 3.8 Flash

### Findings

#### F1. Complete lack of internationalization (i18n) and localized date/activity grammar
- **Donor:** both · **Kind:** architecture · **Verdict:** zeron-lacks
- **Donor does:** Both donors implement structured localization frameworks with runtime locale selection. Waku declares `rust_i18n::i18n!("locales", fallback = "en")` in `waku/src/lib.rs:3-11`, embeds YAML catalogs (`waku/locales/app.yml`, `ja.yml`, `zh-CN.yml`), and resolves strings via `tr!()`. It provides locale-aware date/time formatting with East Asian ordering (`waku/src/app/components.rs:69-100`) and localized singular/plural nouns for activities (`waku/src/ui/mod.rs:234-246`). Diri maintains a dedicated crate `diri/diri/crates/diri-i18n` with JSON domain catalogs (`commands.json`, `navigation.json`, `notifications.json`, `settings-*.json`, `workspace.json`) across English, Spanish, and Simplified Chinese (`locales/{en,es,zh-Hans}/`), exposing parameterized formatting through `t()` and `tf()` (`diri/diri/crates/diri-i18n/src/lib.rs:22-120`).
- **Zeron does:** absent — searched `i18n`, `locale`, `fluent`, `gettext`, `tr!`, `rust_i18n` in `zeron/crates/`. Every user-visible string across views, settings, dialogs, and tool headers is an un-annotated, hardcoded English literal (e.g., `zeron/crates/proto/src/view.rs:500-534`, `zeron/crates/ui/src/surface_chrome.rs:68-71`).
- **Value for an agent desktop app:** high — Internationalization is a foundational barrier for non-English users and international enterprise deployments; retrofitting hardcoded strings across an entire GUI and protocol layer later is painful and regression-prone.
- **Windows:** yes — Both `rust_i18n` and `diri-i18n` are pure Rust libraries with static asset embedding (`include_str!`), running identically on Windows.
- **New since the old audit:** no

#### F2. Windows 11 snap layouts and caption hit-testing via `WindowControlArea`
- **Donor:** waku · **Kind:** behavior · **Verdict:** zeron-lacks
- **Donor does:** When rendering client-side window chrome on Windows (`waku/src/app/window_chrome.rs:114-126`), Waku wraps minimize, maximize/restore, and close buttons and marks each with `.window_control_area(WindowControlArea::Min | Max | Close)` (`waku/src/app/window_chrome.rs:225-235`). This hooks directly into the Windows DWM caption hit-testing engine (`WM_NCHITTEST`), enabling the native Windows 11 Snap Layouts hover menu on the maximize button and standard caption gestures.
- **Zeron does:** absent — searched `window_control_area`, `WindowControlArea` in `zeron/crates/`. Zeron constructs custom window control and tab buttons (`zeron/crates/ui/src/surface_chrome.rs:1-100`, `zeron/crates/ui/src/lib.rs:230-310`) without declaring `WindowControlArea`. Maximizing or hovering window controls on Windows 11 fails to trigger the OS-native Snap Layouts flyout.
- **Value for an agent desktop app:** high — Windows users expect native Snap Layouts to tile the agent app beside code editors, terminals, or browsers; missing caption integration makes window management clumsy.
- **Windows:** yes — Specifically designed for Windows (`#[cfg(target_os = "windows")]` in `waku/src/app/window_chrome.rs:229-235`).
- **New since the old audit:** yes

#### F3. Universal overlay scrollbars for virtualized lists and scroll containers
- **Donor:** both · **Kind:** feature · **Verdict:** zeron-weaker
- **Donor does:** Waku provides an AppKit-style overlay scrollbar (`waku/src/ui/scrollbar.rs:1-554`) abstracting over `ListState` and `ScrollHandle` via the `Scrollable` trait (`waku/src/ui/scrollbar.rs:155-200`). It renders as a single quad with hover widening (5px to 8px), hold-then-fade transitions (900ms hold, 350ms fade), thumb dragging, track jumps, and an `engaged()` guard that prevents clicks on underlying rows while dragging (`waku/src/ui/scrollbar.rs:66-68`). Diri implements `ScrollArea` (`diri/diri/crates/diri-ui/src/scroller.rs:1-100, 71-99`), supporting both floating overlay scrollers and legacy 15px layout-reserved tracks based on system preferences (`ScrollerStyle::Overlay` vs `ScrollerStyle::Legacy`).
- **Zeron does:** Zeron implements `MenuScrollbarState` in `zeron/crates/ui/src/popover.rs:1481-2541` (used exclusively for popover menus, dictation, and the file tree). However, Zeron's primary transcript (`zeron/crates/ui/src/transcript.rs:10323-10330`) does not mount any vertical scrollbar element at all. It wraps `list()` only in `overscroll()` (which is disabled on Windows, `zeron/crates/ui/src/overscroll.rs:51`) and provides the left `MessageRail` tick minimap (`zeron/crates/ui/src/rail.rs:1-80`), leaving long transcripts on Windows without a draggable scrollbar thumb or track.
- **Value for an agent desktop app:** high — Multi-turn agent conversations generate tens of thousands of pixels of vertical output. A draggable, visual scrollbar thumb is vital for spatial orientation and rapid navigation, especially on Windows where precision trackpad overscroll is absent.
- **Windows:** yes — Waku's `Scrollable` implementation is pure GPUI quad painting and mouse drag listeners, fully functional on Windows.
- **New since the old audit:** no

#### F4. Granular status modeling: destructive vs safe permissions, seen/unseen completion, and hibernated state
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-weaker
- **Donor does:** Diri defines a rich status state machine in `diri/diri/crates/diri-ui/src/status.rs:10-42` and `diri/diri/crates/diri-proto/src/model.rs:297-390`. It distinguishes `Working`, `NeedsInput { destructive: bool }` (differentiating destructive bash/git actions from safe questions), `DoneUnseen` (completed off-screen, evaluated by comparing completion timestamp against last focus), `IdleSeen`, `Hibernated` (memory reclaimed), and `None`. Each variant has distinct semantic ink (`Ink::ATTENTION` amber vs `Ink::DANGER` red; `diri/diri/crates/diri-ui/src/status.rs:154-164`), distinct iconography, and textual labels (`StatusState::label()`). Diri also enforces a strict performance rule: status marks are static entities that never schedule repeating timer frames while mounted (`status.rs:80-94`).
- **Zeron does:** Zeron projects tools and turns through `ToolCall` and `ToolGroup` (`zeron/crates/proto/src/view.rs:490-540`), and drives loaders in `zeron/crates/ui/src/loaders.rs:1-100`. It encodes status through `RunningPill` and tool chips, but lacks differentiation between destructive and non-destructive approval requests, lacks `DoneUnseen` tracking, and has no representation for hibernated or backgrounded sessions.
- **Value for an agent desktop app:** high — Autonomous coding agents execute dangerous commands (e.g. `rm`, `git reset`, `git push --force`). Distinguishing destructive confirmation from benign prompts in status indicators and notification feeds prevents catastrophic user approval errors.
- **Windows:** yes — Pure Rust enum and view rendering.
- **New since the old audit:** no

#### F5. Nested submenus with keyboard hierarchy navigation
- **Donor:** waku · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** Waku implements hierarchical context and dropdown menus with full nested submenu support (`waku/src/ui/menu.rs:103-155, 981-1075`). Right arrow opens and enters a submenu, setting `submenu_focused = true` and highlighting the first item (`waku/src/ui/menu.rs:1357-1365, 1419-1426`); Left arrow exits the submenu and returns focus to the parent row (`waku/src/ui/menu.rs:1383-1388`). Pointer highlight tracking coordinates between parent and child menus (`waku/src/ui/menu.rs:1204-1234`). Crucially, focus is acquired two frames after opening to ensure deferred elements are linked into GPUI's dispatch tree (`waku/src/ui/menu.rs:21-25`).
- **Zeron does:** absent — searched `submenu`, `Submenu` in `zeron/crates/ui/src/popover.rs` and `zeron/crates/ui/`. Zeron's popovers (`zeron/crates/ui/src/popover.rs:1-100`, `contained.rs:1-60`) only support flat, single-level lists. Hierarchical navigation must be flattened into composite lists or handled via separate modal dialogs.
- **Value for an agent desktop app:** medium — Coding agent desktop interfaces require deep contextual menus (e.g., git branch actions, model variant selectors, MCP server tooling options, per-turn rewind/fork actions) that become unwieldy in flat lists.
- **Windows:** yes — Uses standard GPUI key dispatch and deferred rendering.
- **New since the old audit:** yes

#### F6. Settled-geometry seam slide animation and toggle debounce
- **Donor:** diri · **Kind:** behavior · **Verdict:** zeron-weaker
- **Donor does:** In `diri/diri/crates/diri-app/src/seam.rs:1-80` and `diri/diri/crates/diri-ui/src/motion.rs:19-65`, panel transitions (sidebar, inspector) use a dedicated `SeamSlide` state machine driven by a critically damped spring (`settle_with`, stiffness 7.0, normalised 0..1, zero overshoot). Toggles arriving mid-slide are dropped via `toggle_has_settled(since_last)` (`seam.rs:24-26`) to absorb keyboard autorepeat stutter (e.g. holding `Cmd+B`). Most importantly, during panel sliding, the terminal card flex sibling updates visually, but terminal PTY geometry is sent only once layout settles, preventing PTY resize storms and layout reflow during animation frames (`diri/diri/docs/verification/project-agent-navigation.md:60-62`).
- **Zeron does:** Zeron defines `PANEL_RESIZE` (200ms `DIALOG_IN`) in `zeron/crates/ui/src/motion.rs:443-447`, but panel sliding in `zeron/crates/ui/src/shell.rs` updates dimensions frame-by-frame without autorepeat suppression (`toggle_has_settled`), and resizes nested child terminals directly on animated frames, inducing layout and terminal parser thrashing.
- **Value for an agent desktop app:** medium — Frequent toggling of side panels while terminal sessions or complex transcripts are active causes noticeable dropped frames and terminal buffer re-wrapping unless geometry commits are deferred to settlement.
- **Windows:** yes — Pure math and timestamp-based state machine.
- **New since the old audit:** no

#### F7. Held-modifier shortcut hints overlay (`HeldHints`)
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** `diri/diri/crates/diri-app/src/held_hints.rs:1-100, 98-150` implements an iPadOS-style hold-to-reveal shortcut hint system. Holding the Command key alone for 700ms (`HOLD_DELAY`) triggers an overlay fade (`FADE_IN` 120ms) that displays small shortcut badge labels directly on the controls they operate (e.g., `⌘3`, `⌘B`). Releasing the key fades them out (`FADE_OUT` 80ms). Pressing any second key, modifier, or mouse button immediately treats the interaction as a chord, suppressing the hint. The state machine is completely quiescent at rest and requests zero frames when inactive (`held_hints.rs:12-14`).
- **Zeron does:** absent — searched `held_hint`, `held_modifier`, `shortcut_hint` across `zeron/crates/ui/`. Zeron relies strictly on static tooltips with delayed hover timers (`zeron/crates/ui/src/badges.rs:64`, `zeron/crates/ui/src/popover.rs:16-18`) or opening the command palette.
- **Value for an agent desktop app:** medium — Dramatically accelerates user onboarding and muscle memory for complex agent supervisory shortcuts without permanently cluttering the UI with shortcut text.
- **Windows:** yes — Works with Windows modifier keys (`Ctrl` or `Alt`).
- **New since the old audit:** no

#### F8. Asymmetric hover trail vs symmetrical color transition
- **Donor:** diri · **Kind:** behavior · **Verdict:** different
- **Donor does:** Diri's `HoverTrail` (`diri/diri/crates/diri-ui/src/hover_trail.rs:1-60, 45-75`) implements asymmetric hover states for list rows: hover-in is instantaneous (0ms) so controls respond with zero perceptible latency, whereas hover-out fades smoothly over 110ms (`HOVER_LINGER_TIME`) via `Motion::hover_linger`. Sweeping the cursor rapidly down a list leaves a soft residual trail instead of strobe-like on/off flickering. When `cx.reduce_motion()` is active, trailing is completely bypassed.
- **Zeron does:** Zeron's `motion.rs:706-754` uses `FadeEntry` with a symmetrical 150ms cubic-bezier curve (`HOVER_FADE`) on both mouse enter and mouse leave, emulating CSS `transition-colors`.
- **Value for an agent desktop app:** medium — Trade-off: Zeron's symmetrical fade feels smoother for isolated buttons, but Diri's asymmetric trail provides immediate feedback on entry while preventing strobe effects in dense lists (sessions, file trees).
- **Windows:** yes — Pure timer math and alpha interpolation.
- **New since the old audit:** no

#### F9. Nested scroll chaining (`contain_scroll`)
- **Donor:** waku · **Kind:** behavior · **Verdict:** zeron-lacks
- **Donor does:** Waku provides `contain_scroll(handle: &ScrollHandle, cx: &mut App)` in `waku/src/ui/mod.rs:52-68`. It checks `nested_scroll_consumed_delta(offset.y, max_offset.y)`. While a nested scrollable element (e.g., an embedded code snippet or search result box) can consume the mouse wheel delta, it consumes it and calls `cx.stop_propagation()`. Once it reaches either boundary, it allows the event to propagate upward to the ancestor container (the transcript), enabling seamless wheel scrolling past embedded code blocks without trapping the pointer.
- **Zeron does:** In `zeron/crates/ui/src/popover/contained.rs:46`, Zeron unconditionally stops wheel event propagation on contained scroll containers (`.on_scroll_wheel(|_, _, cx| cx.stop_propagation())`), creating scroll dead-zones when scrolling over embedded code blocks or menus.
- **Value for an agent desktop app:** medium — Coding agent transcripts contain numerous scrollable code blocks, diffs, and terminal outputs. Unconditional propagation stops trap the user's scroll gesture, requiring moving the pointer outside the block to resume scrolling.
- **Windows:** yes — Standard GPUI wheel event dispatching.
- **New since the old audit:** yes

#### F10. Multi-tone toasts with inline actions and text sanitization caps
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-weaker
- **Donor does:** In `diri/diri/crates/diri-app/src/toast.rs:18-100`, Diri implements `Toast` with five semantic tones: `Info` (4s), `Success` (3.5s), `Warning` (6s), `Error` (10s), and `Progress` (indefinite, sticks until cleared). It supports embedded action buttons (`ToastAction { label, command }`, e.g. `RetryConnection`, `CopyDetails`), hover-to-pause countdowns, and strictly bounds incoming strings via `sanitize(&message, 160)` and `sanitize(&detail, 240)` (`toast.rs:62-65, 90-93`) to prevent oversized error dumps from breaking toast geometry.
- **Zeron does:** Zeron has a Sonner-style stacked toast system (`zeron/crates/ui/src/toast.rs:1-100`) with hover fan-out, glide animation, and swipe dismissal. However, it only supports three tones (`Error`, `Success`, `Info`), lacks an indefinite `Progress` tone for long-running network operations, lacks inline clickable actions (`ToastAction`), and does not enforce defensive string length truncation on message bodies.
- **Value for an agent desktop app:** medium — Agent error toasts often contain long shell command failures or stack traces that need bounded truncation, and connection recovery benefits from an in-place "Retry" action or indefinite progress indicator.
- **Windows:** yes — Pure GPUI view construction.
- **New since the old audit:** no

#### F11. Scaled rem typography (`sp`) for accessibility UI font size scaling
- **Donor:** waku · **Kind:** architecture · **Verdict:** zeron-weaker
- **Donor does:** Waku enforces a strict separation between scalable chrome and fixed-content typography via `sp(value: f32) -> Rems` (`waku/src/theme.rs:14-16`, `waku/src/ui/mod.rs:20-27`). Chrome icons, labels, line heights, and button metrics are specified in `sp()`, resolving to `rems(value / DEFAULT_UI_FONT_SIZE)`. When the user adjusts the UI font size setting, the window's rem size scales chrome proportionally without causing content surfaces that already have dedicated font settings (editor, diff, terminal) to double-scale.
- **Zeron does:** In `zeron/crates/ui/src/typography.rs:1-100` and `zeron/crates/ui/src/surface_chrome.rs:8-12`, Zeron uses hardcoded `px()` values for UI controls (`CONTROL_SIZE = 24.0`, `text_size(px(11.5))`). While Zeron allows selecting the font family (Geist, System, etc.), changing interface scale does not proportionally adapt control geometry and padding across chrome elements.
- **Value for an agent desktop app:** medium — Essential for accessibility and high-DPI displays where users need larger interface text without distorting terminal and code editors.
- **Windows:** yes — Uses standard GPUI `Rems` units.
- **New since the old audit:** no

#### F12. Concentric corner radius math (`Radius::inner`)
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-lacks
- **Donor does:** `diri/diri/crates/diri-ui/src/tokens.rs:8-30` defines a semantic corner radius hierarchy (`CHIP` 5, `BADGE` 6, `ROW` 7, `CARD` 10, `PANEL` 12, `FLOATING_MENU` 16) and implements concentric inner radius calculation via `Radius::inner(outer: f32, inset: f32) -> f32` (`(outer - inset).max(2.0)`). This guarantees that nested borders, cards, and inset buttons share concentric arcs with their parent containers, avoiding mismatched corner curvature.
- **Zeron does:** absent — searched `Radius::inner` or concentric radius calculations in `zeron/crates/ui/`. Zeron hardcodes arbitrary corner radii across files (`CONTROL_RADIUS = 6.0` in `surface_chrome.rs:9`, `16.0` in `loaders.rs:63`, `8.0` in `badges.rs:60`), leading to visual dissonance when elements are nested within cards.
- **Value for an agent desktop app:** low — Visual polish refinement that ensures nested container aesthetics match macOS/Windows modern design guidelines.
- **Windows:** yes — Pure arithmetic.
- **New since the old audit:** no

---

### Checked, zeron equal or better

| Donor behavior | Zeron counterpart (`path:line`) | Note |
| --- | --- | --- |
| System reduce-motion settings integration | `zeron/crates/ui/src/motion.rs:17-32, 1136-1240`, `zeron/crates/ui/src/settings/appearance.rs:330-3959` | Zeron provides an explicit `ReduceMotion::System \| On \| Off` setting in Appearance preferences, synchronized with GPUI's `cx.reduce_motion()`. (Old audit noted this missing; now fully wired). |
| Windows high-resolution pulse timer | `zeron/crates/ui/src/motion/windows_pulse.rs:1-99` | Zeron implements a dedicated background thread with `CreateWaitableTimerExW(CREATE_WAITABLE_TIMER_HIGH_RESOLUTION)` to drive smooth 30fps animation ticks on Windows without process-wide `timeBeginPeriod` degradation. Neither donor has this. |
| Accessible screen-reader roles and ARIA semantics | `zeron/crates/ui/src/surface_chrome.rs:63-65`, `zeron/crates/ui/src/composer.rs:5251-5253, 10207-10499`, `zeron/crates/ui/src/change_requests.rs:219-220` | Zeron systematically applies `Role::Button`, `Role::Link`, `Role::Status`, `aria_label`, `aria_selected`, `aria_toggled`, and `aria_placeholder`. Waku only has a single `aria_label` call (`waku/src/app/composer.rs:766`). |
| Theme registry and VS Code theme import | `zeron/crates/theme/src/lib.rs:1-50`, `builtins.rs:1-100`, `library.rs:1-100`, `vscode.rs:1-100` | Zeron features a standalone `zeron-theme` crate supporting VS Code JSON theme import, custom theme libraries, and 7 OKLCH accent color presets verified with WCAG AA paired contrast tests (`zeron/crates/ui/src/theme.rs:88-105`). Donors only support hardcoded dark/light themes. |
| Focus ring discipline (`focus_visible`) | `zeron/crates/ui/src/surface_chrome.rs:72`, `zeron/crates/ui/src/composer.rs:7185, 10229`, `zeron/crates/ui/src/transcript.rs:6705` | Zeron systematically applies `.focus_visible()` rings in theme accent color on all actionable controls and tabs. Diri does not use `focus_visible` at all. |
| Dynamic inline Luau/shader visualizations | `zeron/crates/ui/src/visuals.rs:1-100`, `zeron_visual` | Zeron renders rich inline dynamic charts, simulation canvases, 3D orbits, and background-rendered GPU GLSL shaders inside transcripts. Neither donor has an equivalent visual execution subsystem. |
| Sonner-style stacked toast stack | `zeron/crates/ui/src/toast.rs:1-100` | Zeron implements a 3-deep stacked toast presentation with 5% width insets, hover fan-out, smooth glide retargeting, and swipe-to-dismiss gesture handling. |
| Transcript minimap navigation rail | `zeron/crates/ui/src/rail.rs:1-80`, `zeron/crates/ui/src/transcript.rs:3340-3670` | Zeron renders a prompt minimap on the left margin (`MessageRail`) with hover prompt/reply preview cards and smooth click-to-row navigation. |
| Rolling text transitions (`roll_text`) | `zeron/crates/ui/src/roll_text.rs:1-70` | Zeron ports `<scritto-text>` for chip label transitions with 0.1em blur, 2° tilt, staggered roll, and non-overshooting ease-out layout tween. Donors lack rolling typography. |
| Shader-based container edge fading | `zeron/crates/ui/src/edge_fade.rs:1-70` | Zeron implements true shader-level GPU alpha ramp edge fading (`gpui::EdgeFade`) with nested inheritance (`PaintFades`) for scroll containers over frosted backdrops. |

---

### Coverage

| Starting module | Read: full / partial / not | Note |
| --- | --- | --- |
| `waku/src/ui/` (all) | full | Read `menu.rs` (submenus, key context, focus timing), `mod.rs` (contain_scroll, activation, activities), `motion.rs` (PulseClock, WidthTween), `scrollbar.rs` (Scrollable, quad, engaged), `text_field.rs` (TextInput shell), `tooltip.rs`. |
| `waku/src/theme.rs` | full | Read dark/light palettes, theme preferences, `sp()` rem font scaling helper. |
| `waku/src/app/components.rs` | full | Read `pulse_dot`, `working_wave_dots`, localized date/time formatting, copy/fork buttons. |
| `waku/src/app/window_chrome.rs` | full | Read client window frame, resize handles, and Windows 11 `WindowControlArea` hit-testing. |
| `waku/AGENTS.md` | full | Read performance cadences (60Hz spinners, 30Hz pulses) and accessibility rules (focus_visible, tab_index, non-color status). |
| `waku/locales` | full | Read `app.yml`, `ja.yml`, `zh-CN.yml` and registration in `waku/src/lib.rs`. |
| `diri/diri/crates/diri-ui` | full | Read all modules: `tokens.rs` (metrics, radii, semantic colors, material), `status.rs` (StatusState, static glyph contract), `scroller.rs` (ScrollArea, overlay vs legacy), `motion.rs` (settle spring), `brand.rs`, `components.rs`, `agent_marks.rs`, `frame_loop.rs` (sprite atlas animation), `hover_trail.rs` (asymmetric linger), `icon.rs` (optical scale snapping), `title_fade.rs` (device pixel mask text fade), `svg.rs`. |
| `diri/diri/crates/diri-app/src/toast.rs` | full | Read `ToastTone`, `ToastAction`, `ToastSlot` state machine, hover-to-pause, string length sanitization. |
| `diri/diri/crates/diri-app/src/floating.rs` | full | Read floating glass panel host, WindowServer NSPanel integration, target registration, screen coordinate math. |
| `diri/diri/crates/diri-app/src/held_hints.rs` | full | Read `HeldHints` state machine, 700ms hold delay, chord cancellation, overlay fade timings. |
| `diri/AGENTS.md` | full | Read repository guidelines, architecture invariants, performance gates, and testing requirements. |
| `diri/diri/docs` | full | Read `verification/project-agent-navigation.md` (reduced motion, settled geometry sizing). |
| `diri/diri/crates/diri-i18n` | full | Read `src/lib.rs`, build script, and JSON locale domain catalogs (`en`, `es`, `zh-Hans`). |
| `diri/diri/crates/diri-app/src/seam.rs` | full | Read `SeamSlide`, `toggle_has_settled` autorepeat debounce, and settled-geometry terminal resize synchronization. |
| `zeron/crates/ui/src/theme.rs` | full | Read `Theme`, OKLCH neutral scale, paired contrast verification tests, accent color presets. |
| `zeron/crates/ui/src/motion.rs` | full | Read `PulseClock`, `FadeEntry` hover transitions, `ReduceMotion` settings wiring, `IndicatorSlide`, `DisclosureMotion`. |
| `zeron/crates/ui/src/motion/` (`windows_pulse.rs`) | full | Read Windows high-resolution waitable timer thread implementation (`CREATE_WAITABLE_TIMER_HIGH_RESOLUTION`). |
| `zeron/crates/ui/src/popover.rs` | full | Read `Popup` open/closing lifecycles, `contained_menu`, `MenuScrollbarState` and rail rendering. |
| `zeron/crates/ui/src/visuals.rs` | full | Read `VisualFrame`, Luau script and shader-based canvas rendering pipeline. |
| `zeron/crates/ui/src/typography.rs` | full | Read `UiFontFamily` catalog, font registration, and serialization. |
| `zeron/crates/ui/src/frost.rs` | full | Read `Frosted` single-scene layer backdrop blur element. |
| `zeron/crates/ui/src/glass.rs` | full | Read `Plate` vertical gradient glass surfaces, rims, and shadows. |
| `zeron/crates/ui/src/loaders.rs` | full | Read `zeron_mark_loader`, `zeron_loader`, and phase stagger math. |
| `zeron/crates/ui/src/icons.rs` | full | Read embedded Solar Icons SVG asset source. |
| `zeron/crates/ui/src/badges.rs` | full | Read `MessageBadge`, `split`, extractors, and hover card details. |
| `zeron/crates/ui/src/surface_chrome.rs` | full | Read tab and toolbar metrics, `tab_frame` ARIA and focus visible attributes. |
| `zeron/crates/ui/src/roll_text.rs` | full | Read Scritto `<scritto-text>` roll port, blur, tilt, and layout progress tween. |
| `zeron/crates/theme` | full | Read `zeron-theme` crate: `builtin_registry`, `library.rs`, and `vscode.rs` theme importer. |
