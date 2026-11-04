You are auditing work package WP3: terminal.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/terminal.rs
- diri: diri/diri/crates/diri-term, diri/diri/crates/diri-terminal-state, diri/diri/crates/diri-pty, diri/diri/crates/diri-app/src/terminal_pane.rs, diri/diri/crates/diri-app/src/terminal_pane/, diri/diri/crates/diri-app/src/launch_recipe.rs, diri/diri/crates/diri-app/src/code_intelligence.rs (command-click source references), diri/diri/crates/diri-app/src/external_drop.rs, diri/diri/crates/diri-engine/src/completed_terminal.rs, diri/diri/crates/diri-engine/src/attach.rs, diri/diri/crates/diri-engine/src/inject.rs, diri/diri/crates/diri-engine/src/holder/, diri/diri/WINDOWS.md
- zeron: zeron/crates/ui/src/terminal/, zeron/crates/engine/src/terminals.rs, zeron/crates/engine/src/terminals/

Cover rendering (damage tracking, glyph cache, per-frame cost), scrollback bounds, PTY and process lifecycle (including Windows ConPTY), launch at measured geometry, links and source references, search, selection, clipboard and image paste, session persistence and reattach.
