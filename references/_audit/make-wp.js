// Writes _audit/wp/WP1..WP9.md. Run from the references/ directory.
const fs = require("fs");
const D = "diri/diri/crates/diri-app/src";
const E = "diri/diri/crates/diri-engine/src";
const Z = "zeron/crates";

const wps = [
  ["WP1", "transcript, streaming and markdown rendering",
    "waku/src/app/streaming.rs, waku/src/app/transcript.rs, waku/src/app/transcript_view.rs, waku/src/app/transcript_search.rs, waku/src/app/render.rs, waku/src/app/activity_diff.rs, waku/src/md/ (all), waku/src/ui/scrollbar.rs",
    `${D}/markdown.rs, ${D}/history.rs, ${D}/session_links.rs (diri is terminal-first: find how it shows agent output and history)`,
    `${Z}/ui/src/transcript.rs, ${Z}/ui/src/markdown/, ${Z}/ui/src/rail.rs, ${Z}/ui/src/history.rs, ${Z}/ui/src/overscroll.rs, ${Z}/ui/src/edge_fade.rs, ${Z}/ui/src/syntax_cache.rs, ${Z}/markdown, ${Z}/text, ${Z}/veil, ${Z}/zatex, ${Z}/syntax`,
    "Architecture matters most here. The user's example: waku drives transcript streaming with per-frame budgets. Explain exactly how, and exactly what zeron does instead: scheduling, reveal pacing, virtualization, measurement, anchoring, caches and their bounds, search, selection."],
  ["WP2", "state, persistence and performance architecture",
    "waku/src/query.rs, waku/src/app/drafts.rs, waku/src/app/sessions.rs, waku/src/daemon.rs, waku/src/platform.rs, waku/crates/waku-core, waku/crates/waku-daemon, waku/crates/waku-protocol, waku/db, waku/AGENTS.md (performance rules). Locate waku's persistence and blob store: the old audit cites src/persistence.rs and src/blob_store.rs, which may have moved.",
    `${D}/store/, ${D}/perf_overlay.rs, diri/diri/PERF.md, diri/diri/PERF-AUDIT.md, ${E}/governor.rs, ${E}/registry.rs, ${E}/migrate.rs, ${E}/log.rs, ${E}/events.rs, diri/diri/crates/diri-proto`,
    `${Z}/engine/src/doc_host.rs, ${Z}/engine/src/chat_persistence.rs, ${Z}/engine/src/transcript_history.rs, ${Z}/engine/src/run_journal.rs, ${Z}/engine/src/home_index.rs, ${Z}/engine/src/uploads.rs, ${Z}/doc, ${Z}/sync, ${Z}/ui/src/state.rs`,
    "Cover generation-safe background queries, caches and their bounds, lazy loading, crash recovery, migrations, memory discipline, frame-path rules, and performance tooling (overlays, benches, budgets)."],
  ["WP3", "terminal",
    "waku/src/terminal.rs",
    `diri/diri/crates/diri-term, diri/diri/crates/diri-terminal-state, diri/diri/crates/diri-pty, ${D}/terminal_pane.rs, ${D}/terminal_pane/, ${D}/launch_recipe.rs, ${D}/code_intelligence.rs (command-click source references), ${D}/external_drop.rs, ${E}/completed_terminal.rs, ${E}/attach.rs, ${E}/inject.rs, ${E}/holder/, diri/diri/WINDOWS.md`,
    `${Z}/ui/src/terminal/, ${Z}/engine/src/terminals.rs, ${Z}/engine/src/terminals/`,
    "Cover rendering (damage tracking, glyph cache, per-frame cost), scrollback bounds, PTY and process lifecycle (including Windows ConPTY), launch at measured geometry, links and source references, search, selection, clipboard and image paste, session persistence and reattach."],
  ["WP4", "Git, review, checkpoints and pull requests",
    "waku/src/review_diff.rs, waku/src/app/commit_dialog.rs, waku/src/app/branches.rs, waku/src/app/activity_diff.rs, waku/src/app/runtime.rs (rewind/fork). Locate waku's per-turn Git checkpoints: the old audit cites src/checkpoint.rs.",
    `${D}/git_review.rs, ${D}/git_ui/, ${D}/diff.rs, ${D}/pr_card.rs, ${D}/inspector.rs, ${E}/pr_monitor.rs, ${E}/git.rs`,
    `${Z}/engine/src/source_control.rs, ${Z}/engine/src/diff_sync.rs, ${Z}/engine/src/diff_sync/, ${Z}/engine/src/change_requests.rs, ${Z}/engine/src/change_request_store.rs, ${Z}/engine/src/source_control_review_threads.rs, ${Z}/engine/src/repos.rs, ${Z}/ui/src/changes.rs, ${Z}/ui/src/pull_request*.rs, ${Z}/ui/src/change_requests.rs, ${Z}/ui/src/comments.rs`,
    "Cover checkpoints and rewinding code together with the conversation, forking, hunk-level stage/unstage/discard, the commit flow, branch and worktree handling, PR status and review threads, diff rendering and virtualization."],
  ["WP5", "agent harness, sessions, background work and supervision",
    "waku/src/app/runtime.rs, waku/src/app/background_work.rs, waku/src/app/goal_dialog.rs, waku/src/js_repl.rs, waku/src/daemon.rs, waku/crates/waku-daemon, waku/crates/waku-core",
    `${E}/session.rs, ${E}/control.rs, ${E}/control/, ${E}/holder/, ${E}/registry.rs, ${E}/detect/, ${E}/agent.rs, ${E}/attention.rs, ${E}/status/, ${E}/governor.rs, ${E}/history.rs, ${E}/workspace.rs, ${D}/daemon_launch.rs, ${D}/launcher.rs, ${D}/schedules_page.rs`,
    `${Z}/harness/src/ (acp, claude, codex, opencode, pi, cursor, process, skills, catalog, lib.rs), ${Z}/engine/src/sessions.rs, ${Z}/engine/src/run_journal.rs, ${Z}/engine/src/registry.rs, ${Z}/engine/src/harness_updates.rs, ${Z}/engine/src/titles.rs, ${Z}/engine/src/model_catalogs.rs, ${Z}/ui/src/queue.rs, ${Z}/ui/src/todo_panel.rs, ${Z}/ui/src/running_pill.rs`,
    "Cover provider detection and capability manifests, session lifecycle and recovery, steering, queueing and interrupts, attention and status inference, goals, scheduled tasks, background work, resource governors, run history."],
  ["WP6", "navigation, sidebar, palette and workspace layout",
    "waku/src/app/sidebar.rs, waku/src/app/command_palette.rs, waku/src/app/task_switcher.rs, waku/src/app/project_picker.rs, waku/src/app/sessions.rs, waku/src/app/right_panel.rs, waku/src/app/file_search.rs, waku/src/app/window_chrome.rs, waku/src/app.rs",
    `${D}/sidebar/, ${D}/navigation.rs, ${D}/navigation/, ${D}/switcher.rs, ${D}/palette.rs, ${D}/quick_open.rs, ${D}/overview_zoom.rs, ${D}/overview_zoom_surface.rs, ${D}/overview_calm.rs, ${D}/tab_peek.rs, ${D}/tab_peek_surface.rs, ${D}/held_hints.rs, ${D}/floating.rs, ${D}/surface_shell.rs, ${D}/surface_shell/, ${D}/session_surfaces.rs, ${D}/workspace_workbench.rs, ${D}/workspace_follow.rs, ${D}/file_tree.rs, ${D}/root.rs, ${D}/root/, ${D}/commands.rs`,
    `${Z}/ui/src/shell/ (including command_palette.rs and tabs.rs), ${Z}/ui/src/shell.rs, ${Z}/ui/src/files/, ${Z}/ui/src/workspace_links.rs, ${Z}/ui/src/project_actions.rs, ${Z}/ui/src/app_menus.rs, ${Z}/ui/src/rail.rs`,
    "Cover sidebar organization, session switching (Ctrl-Tab, peek, overview and zoom), palettes and quick open, panes and surfaces, keyboard navigation and hints, the file tree, layout persistence."],
  ["WP7", "composer, text input, editor and code intelligence",
    "waku/src/input.rs, waku/src/app/composer.rs, waku/src/app/autocomplete.rs, waku/src/app/drafts.rs, waku/src/app/image_preview.rs",
    `${D}/code_editor/, ${D}/code_viewer.rs, ${D}/code_intelligence.rs, ${D}/external_drop.rs, ${D}/open_handler.rs; also find diri's prompt or composer input, if it has one`,
    `${Z}/ui/src/composer.rs, ${Z}/ui/src/composer/, ${Z}/ui/src/composer_markdown.rs, ${Z}/ui/src/composer_dock.rs, ${Z}/ui/src/attachments.rs, ${Z}/ui/src/pickers.rs, ${Z}/ui/src/pickers/, ${Z}/ui/src/files/editor.rs, ${Z}/ui/src/files/editor_adapter.rs, ${Z}/ui/src/files/preview.rs, ${Z}/ui/src/image_viewer.rs, ${Z}/text`,
    "Cover the text buffer (rope, IME, undo), mentions and autocomplete, drafts, attachments and images, find and replace, editor features, go-to-definition and source navigation."],
  ["WP8", "settings, usage, notifications, updater, browser, MCP, voice and notes",
    "waku/src/app/settings.rs, waku/src/app/usage_page.rs, waku/src/app/usage_meter.rs, waku/src/app/skills_page.rs, waku/src/updater.rs, waku/src/updater/, waku/src/browser.rs, waku/src/computer_use.rs (list only), waku/src/analytics.rs, waku/locales",
    `${D}/usage/, ${D}/usage_page.rs, ${D}/usage_share.rs, ${D}/usage_activity.rs, ${D}/notifications.rs, ${D}/notification_panel.rs, ${D}/notification_feed.rs, ${D}/toast.rs, ${D}/updates.rs, ${D}/schedules_page.rs, ${D}/voice.rs, ${D}/notes/, ${D}/telemetry.rs, ${D}/herdr_import.rs, diri/diri/crates/diri-usage, diri/diri/crates/diri-updater, diri/diri/crates/diri-notes, diri/diri/crates/dirijor-mcp, diri/diri/crates/diri-web, diri/diri/crates/diri-i18n`,
    `${Z}/ui/src/settings/, ${Z}/ui/src/settings.rs, ${Z}/ui/src/account_usage.rs, ${Z}/ui/src/context_usage.rs, ${Z}/ui/src/notify.rs, ${Z}/ui/src/toast.rs, ${Z}/ui/src/app_update.rs, ${Z}/ui/src/browser/, ${Z}/ui/src/voice.rs, ${Z}/ui/src/dictation.rs, ${Z}/update, ${Z}/mcp, ${Z}/engine/src/agent_accounts.rs, ${Z}/engine/src/agent_accounts/, ${Z}/harness/src/skills.rs`,
    ""],
  ["WP9", "theme, motion, UI components and accessibility",
    "waku/src/ui/ (all), waku/src/theme.rs, waku/src/app/components.rs, waku/src/app/window_chrome.rs, waku/AGENTS.md (performance and accessibility rules)",
    `diri/diri/crates/diri-ui, ${D}/toast.rs, ${D}/floating.rs, ${D}/held_hints.rs, diri/AGENTS.md, diri/diri/docs`,
    `${Z}/ui/src/theme.rs, ${Z}/ui/src/motion.rs, ${Z}/ui/src/motion/, ${Z}/ui/src/popover.rs, ${Z}/ui/src/visuals.rs, ${Z}/ui/src/typography.rs, ${Z}/ui/src/frost.rs, ${Z}/ui/src/glass.rs, ${Z}/ui/src/loaders.rs, ${Z}/ui/src/icons.rs, ${Z}/ui/src/badges.rs, ${Z}/ui/src/surface_chrome.rs, ${Z}/ui/src/roll_text.rs, ${Z}/theme`,
    "Cover theming and tokens, motion and reduce-motion, focus rings and keyboard operability, screen-reader roles, status encoded beyond color, menus and scrollbars, i18n."],
];

for (const [id, area, waku, diri, zeron, focus] of wps) {
  const lines = [
    `You are auditing work package ${id}: ${area}.`,
    "",
    "First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.",
    "",
    "Starting modules (follow the code beyond them wherever the behavior lives):",
    "",
    `- waku: ${waku}`,
    `- diri: ${diri}`,
    `- zeron: ${zeron}`,
  ];
  if (focus) lines.push("", focus);
  fs.writeFileSync(`_audit/wp/${id}.md`, lines.join("\n") + "\n");
}
console.log("wrote", wps.length);
