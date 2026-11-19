---
title: Capturing a test zgx's popups (tooltips, menus, popovers) on Windows
kind: builder's notes (not a finding)
checked: 6204792f1c49940db9f6deaec111424c245ce0f5
sources:
  - apps/zgx/Cargo.toml
---

Part of the zgx move's notes (`docs/zgx/HANDOFF.md`). From B19c's keep-file. `sources` lists only `apps/zgx/Cargo.toml`, which pins zgx at `d391ea72`: when the pin moves, recheck the zgx lines below. The helpers are git-ignored, so `fresh.ts` can't watch them.

## The helpers

`.claude/skills/verify-droid-harness/zgx/` in the zgx worktree, with its `README.md`: `zi.ts` (the inspector client), `front.ps1`, `shot-screen.ps1`, `shot.ps1`. The skill's `SKILL.md` points there. Launch stays `scripts/zgx-test.ps1`. An in-app check brief's Paths must point at this folder, not an old scratchpad.

## How zgx shows a popup on Windows (zgx d391ea7, `~/.cargo/git/checkouts/zgx-d8dd6e15d8b4009f/d391ea7/crates/`)

- `zgx-desktop/src/popup_window.rs` 1-33: an anchored popup (popover, menu, submenu, context menu, tooltip) stays a popup root of the window's scene, but a window of its own draws it.
- `zgx-desktop/src/popup_window/win32.rs`: `WS_POPUP`, `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP`, DirectComposition, owned by the main window, larger than the popup (clear margins). `PopupHost::update` 1155-1336 shows and hides after each flush; `show` 592-616 places it after `above_owner` (653-673), which returns `HWND_TOP` (the top of the *normal* band) when the window above the owner is topmost. It closes on `WM_ACTIVATEAPP` and on a non-client press (1043-1044).
- The inspector's `hover` (`zgx-script/src/inspect.rs` 839) is `driver::hover_at`, a `PointerMove` into the scene only (`driver.rs` 707); the real cursor doesn't move. Real pointer events (`zgx-desktop/src/application.rs` ~5290-5365): `CursorMoved` → `PointerMove`, `CursorLeft` → `PointerLeave`; deactivation (~4908) also sends `PointerLeave`.
- Inspector commands worth knowing: `windows` lists open popups with their box in window points (`popup @n x,y wxh`); `right-click {target}` exists.

## Why R26 and R27's captures showed no popup

1. **A topmost main window.** The old `front.ps1` left zgx `HWND_TOPMOST`, so `above_owner` put its popups *under* it: open in the tree, missing from the capture. `front.ps1` now raises the window and drops topmost at once; `shot-screen.ps1` warns `popup ... lies under its window` if not.
2. **The real cursor over the window.** A real pointer move puts zgx's pointer back under the cursor and ends the synthetic hover (a tip stayed ~3 s, then hid). `front.ps1` parks the real cursor beside the window on purpose.
3. Not the cause: DPI, or `CopyFromScreen` (it copies DirectComposition popups fine once they are in front).

Proof: `.claude/skills/verify-droid-harness/evidence/20261117T073219Z-b19c-capture/` (`00-before-topmost-tooltip-hidden.png`, `01-tooltip-hovered.png`, `02-menu-open.png`).
