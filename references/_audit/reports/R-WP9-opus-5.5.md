## Review of WP9 — Opus 5.5

> **Superseded** by `R2-WP9-gpt-6.1-sol.md` (full review). This spot check was incomplete and got F5 and F12 wrong.

Explorer: Gemini 3.8 Flash. Its zeron-side claims were the least reliable of
any explorer: three refuted (F2, F7, F9), three corrected (F4, F5, F11). Checked in zeron 911ec56e.

| # | Title | Mark | Evidence | Decision | Size |
| --- | --- | --- | --- | --- | --- |
| F1 | No i18n | CONFIRMED | no catalog crate or `tr!` in `zeron/crates` | skip unless the user wants a non-English UI | L |
| F2 | Windows 11 snap layouts via `WindowControlArea` | **REFUTED** | `ui/src/shell.rs:7183` (`WindowControlArea::Drag`), `:7407` maps caption buttons to `HTMINBUTTON`… | — | — |
| F3 | No draggable transcript scrollbar | CONFIRMED (no scrollbar element in `transcript.rs`; zeron offers the message rail instead, `rail.rs`) | adapt: overlay scrollbar for the transcript, as an option | S–M |
| F4 | No unseen-completion tracking / destructive-approval tone | **CORRECTED** | zeron tracks unseen completions (`ui/src/state.rs:2927-2950`, `:4630`); the destructive-vs-safe approval distinction is unverified | follow-up only | — |
| F5 | No nested submenus | CORRECTED | zeron's pickers have paged submenus (`ui/src/pickers.rs:3112`); general popover menus are single-level | skip | — |
| F6 | Panel slide without autorepeat debounce; terminals resized every frame | unverified | — | follow-up if panel toggling feels janky | — |
| F7 | No held-modifier hints | **REFUTED** | zeron has them, without a delay (WP6 F11, `ui/src/shell.rs:6293-6322`) | see WP6 F11 | — |
| F8 | Asymmetric hover trail | CONFIRMED as a taste difference | `ui/src/motion.rs` symmetric `HOVER_FADE` | skip (zeron's taste) | — |
| F9 | Contained scrollers trap wheel events | **REFUTED** as framed | `ui/src/popover/contained.rs:46` stops propagation on popover menus, which is correct for an overlay | — | — |
| F10 | Toasts: no progress tone, no inline actions | CONFIRMED | `ui/src/toast.rs:42-46` `ToastKind { Error, Success, Info }` | adapt: `Progress` tone + one action button | S |
| F11 | Chrome does not scale with UI font size | CORRECTED | zeron sets rem size from the UI font size (`ui/src/lib.rs:449`); px-sized controls do not scale | skip | — |
| F12 | Concentric radius helper | CONFIRMED, cosmetic | — | skip | — |

Net: WP9 adds little; F10 and F3 are the only small adopts.
