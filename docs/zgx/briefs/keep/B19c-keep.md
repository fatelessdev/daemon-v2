---
title: B19c keep: capturing a test zgx's popups (tooltips, menus, popovers) on Windows
kind: builder's notes (not a finding)
checked: 28a0aba9520c4d82e7b0d90d9be538c5ed4e452e
sources:
  - apps/zgx/Cargo.toml
---

Merge into the in-app check briefs (R26's Paths, R28) and `zgx-plugin-ui.md` (popups). `sources` lists only `apps/zgx/Cargo.toml` (it pins zgx at `d391ea72`; when the pin moves, recheck the zgx lines below). The helpers themselves are git-ignored, so `fresh.ts` can't watch them.

## The helpers' home

`.claude/skills/verify-droid-harness/zgx/` in the worktree (git-ignored like the rest of the skill's scripts), with `README.md`: `zi.ts`, `front.ps1`, `shot-screen.ps1`, `shot.ps1`. The skill's `SKILL.md` points there. Launch stays `scripts/zgx-test.ps1`. The old scratchpad copies (`...\f749b0e42f62f65d\91c5b8db-...\scratchpad\`) are superseded. R26's Paths line `S = ...scratchpad` must point to the new folder in R28.

## How zgx shows a popup on Windows (zgx d391ea7, `~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/`)

- `zgx-desktop/src/popup_window.rs` 1-33: an anchored popup (popover, menu, submenu, context menu, tooltip) stays a popup root of the window's scene, but the window's renderer leaves it out. A window of its own draws it.
- `zgx-desktop/src/popup_window/win32.rs` 1-25: `WS_POPUP`, `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP`, DirectComposition, owned by the main window. Its window is larger than the popup (clear margins).
  - 1155-1336 `PopupHost::update`: the show and hide after each flush.
  - 592-616 `show`: placed after `above_owner`.
  - 653-673 `above_owner`: when the window above the owner is topmost, it returns `HWND_TOP`, the top of the *normal* band.
  - 1043-1044: closes on `WM_ACTIVATEAPP` (app deactivated) and on a non-client press.
- `zgx/src/compose_tooltip.rs` 1-7: a tooltip shows 300 ms after the pointer rests on its view (Windows: the system hover time). It goes when the pointer leaves or presses, or a key is pressed anywhere. It has no timeout.
- The inspector (`zgx-script/src/inspect.rs` 839) `hover` is `driver::hover_at`, a `PointerMove` into the scene only (`zgx-script/src/driver.rs` 707). The real cursor doesn't move.
- Inspector commands worth knowing here: `windows` lists open popups with their box in window points (`popup @n x,y wxh`); `right-click {target}` exists (R26 said there was none).
- Real pointer events: `zgx-desktop/src/application.rs` ~5290-5365. `CursorMoved` becomes `PointerMove`, `CursorLeft` becomes `PointerLeave`; `deactivate` (~4908) also sends `PointerLeave`.

## Why R26/R27's captures showed no popup (seen 2026-11-17, test zgx at 1.25 DPI)

1. **Topmost window.** The old `front.ps1` left zgx `HWND_TOPMOST`. Its popups were placed by `above_owner` at the top of the normal band, which is *under* their topmost owner. A popup window listed visible, owned, at the tooltip's place, sat in z-order below the main window, and the capture showed the button hovered but no tooltip. Fix: raise the window, then drop topmost at once.
2. **The real cursor over the window.** With the cursor resting on the window (and the user moving it), the tree showed the tooltip open from ~0.8 s to ~3.5 s after `hover`, then `hidden`. With the cursor parked off the window, it stayed open 8 s and more. A real pointer move puts zgx's pointer back under the cursor and ends the synthetic hover. Fix: `front.ps1` parks the cursor beside the window.
3. Not the cause: DPI (`SetProcessDPIAware` and physical rects are right) or `CopyFromScreen` itself. It copies DirectComposition popup windows fine once they are in front.

## Proof

`.claude/skills/verify-droid-harness/evidence/20261117T073219Z-b19c-capture/`:

- `00-before-topmost-tooltip-hidden.png`: old `front.ps1`, tooltip open in the tree, missing from the capture.
- `01-tooltip-hovered.png`: "Sidebar view options" tooltip.
- `02-menu-open.png`: the sidebar view options menu.

`shot-screen.ps1` also warns `popup ... lies under its window` when it is run after the old `front.ps1` (checked).
