## Review of WP6 — Opus 5.5

Explorer: MiniMax M3.1 Flash (ran 8 sub-explorers; every starting module
covered). Spot-checked in zeron 911ec56e: F1 (`ui/src/shell/tabs.rs:174-176`
"no MRU overlay"), F2 (no conversation-body search in ui, engine or doc), F3
(`shell/command_palette.rs:355-358` `text.contains(word)`), F4 (five-variant
`Command` enum at `:251-257`), F8 (`shell.rs` sidebar is
`overflow_y_scroll().track_scroll`, no `ListState`): all CONFIRMED.

| # | Title | Mark | Decision | Size | Thin-fork note |
| --- | --- | --- | --- | --- | --- |
| F2 | Search inside past conversations | CONFIRMED | adopt the idea: a background, read-only full-text index over persisted chats, surfaced as a palette source | M | Additive (new module + one palette source) |
| F4 | Command registry behind the palette | CONFIRMED | adapt: a registry our features append to, so fork features join the palette without editing zeron's enum | M | High leverage for the fork: shrinks every later merge |
| F8 | Sidebar rebuilds every row per frame | CONFIRMED | adapt: waku's fingerprint + splice over a `ListState` | M | Upstream PR candidate (performance) |
| F1 | Hold-to-preview MRU Ctrl+Tab switcher | CONFIRMED | adopt as an opt-in setting: zeron deliberately chose "one press, one session" | S–M | Keep zeron's default; ours behind a setting |
| F3 | Fuzzy ranking (nucleo) in palette and pickers | CONFIRMED | adopt | S | Upstream PR candidate |
| F9 | Keyboard-navigable session list | CONFIRMED (per report; not re-read) | adopt: identity-tracking cursor | S–M | Upstream PR candidate (accessibility) |
| F11 | 700 ms hold before jump hints | CONFIRMED (per report) | adopt | S | Upstream PR candidate |
| F13 | Group sidebar by date | CONFIRMED (per report) | adopt as a fourth `SidebarOrganization` | S | |
| F7 | Overview board with attention lanes, bulk actions | CONFIRMED (per report) | adapt, later | M | |
| F10 | Quick Open for folders on disk | CONFIRMED (per report) | adapt, later | M | |
| F14 | Per-session right-panel state | CONFIRMED (per report) | adapt | M | Touches `shell.rs` heavily: merge cost |
| F12 | Multi-page overlay with back stack | — | fold into F4 | — | |
| F6 | Split panes with durable layout | CONFIRMED | skip for now: large, and conflicts with zeron's column model | L | |
| F15, F16 | Layout persistence; hints vs keymap | different | no action; zeron's Shortcuts recorder is better than both donors | — | |

Zeron is ahead on: route history, custom sidebar sections and pins, file tree,
column-fit policy, shortcut recorder, workspace file/content search.
