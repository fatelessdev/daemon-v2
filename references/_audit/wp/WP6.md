You are auditing work package WP6: navigation, sidebar, palette and workspace layout.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/app/sidebar.rs, waku/src/app/command_palette.rs, waku/src/app/task_switcher.rs, waku/src/app/project_picker.rs, waku/src/app/sessions.rs, waku/src/app/right_panel.rs, waku/src/app/file_search.rs, waku/src/app/window_chrome.rs, waku/src/app.rs
- diri: diri/diri/crates/diri-app/src/sidebar/, diri/diri/crates/diri-app/src/navigation.rs, diri/diri/crates/diri-app/src/navigation/, diri/diri/crates/diri-app/src/switcher.rs, diri/diri/crates/diri-app/src/palette.rs, diri/diri/crates/diri-app/src/quick_open.rs, diri/diri/crates/diri-app/src/overview_zoom.rs, diri/diri/crates/diri-app/src/overview_zoom_surface.rs, diri/diri/crates/diri-app/src/overview_calm.rs, diri/diri/crates/diri-app/src/tab_peek.rs, diri/diri/crates/diri-app/src/tab_peek_surface.rs, diri/diri/crates/diri-app/src/held_hints.rs, diri/diri/crates/diri-app/src/floating.rs, diri/diri/crates/diri-app/src/surface_shell.rs, diri/diri/crates/diri-app/src/surface_shell/, diri/diri/crates/diri-app/src/session_surfaces.rs, diri/diri/crates/diri-app/src/workspace_workbench.rs, diri/diri/crates/diri-app/src/workspace_follow.rs, diri/diri/crates/diri-app/src/file_tree.rs, diri/diri/crates/diri-app/src/root.rs, diri/diri/crates/diri-app/src/root/, diri/diri/crates/diri-app/src/commands.rs
- zeron: zeron/crates/ui/src/shell/ (including command_palette.rs and tabs.rs), zeron/crates/ui/src/shell.rs, zeron/crates/ui/src/files/, zeron/crates/ui/src/workspace_links.rs, zeron/crates/ui/src/project_actions.rs, zeron/crates/ui/src/app_menus.rs, zeron/crates/ui/src/rail.rs

Cover sidebar organization, session switching (Ctrl-Tab, peek, overview and zoom), palettes and quick open, panes and surfaces, keyboard navigation and hints, the file tree, layout persistence.
