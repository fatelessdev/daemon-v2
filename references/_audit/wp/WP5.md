You are auditing work package WP5: agent harness, sessions, background work and supervision.

First read `_audit/brief.md` and follow it exactly; it sets the steps, evidence rules and report format. Paths below are relative to your working directory.

Starting modules (follow the code beyond them wherever the behavior lives):

- waku: waku/src/app/runtime.rs, waku/src/app/background_work.rs, waku/src/app/goal_dialog.rs, waku/src/js_repl.rs, waku/src/daemon.rs, waku/crates/waku-daemon, waku/crates/waku-core
- diri: diri/diri/crates/diri-engine/src/session.rs, diri/diri/crates/diri-engine/src/control.rs, diri/diri/crates/diri-engine/src/control/, diri/diri/crates/diri-engine/src/holder/, diri/diri/crates/diri-engine/src/registry.rs, diri/diri/crates/diri-engine/src/detect/, diri/diri/crates/diri-engine/src/agent.rs, diri/diri/crates/diri-engine/src/attention.rs, diri/diri/crates/diri-engine/src/status/, diri/diri/crates/diri-engine/src/governor.rs, diri/diri/crates/diri-engine/src/history.rs, diri/diri/crates/diri-engine/src/workspace.rs, diri/diri/crates/diri-app/src/daemon_launch.rs, diri/diri/crates/diri-app/src/launcher.rs, diri/diri/crates/diri-app/src/schedules_page.rs
- zeron: zeron/crates/harness/src/ (acp, claude, codex, opencode, pi, cursor, process, skills, catalog, lib.rs), zeron/crates/engine/src/sessions.rs, zeron/crates/engine/src/run_journal.rs, zeron/crates/engine/src/registry.rs, zeron/crates/engine/src/harness_updates.rs, zeron/crates/engine/src/titles.rs, zeron/crates/engine/src/model_catalogs.rs, zeron/crates/ui/src/queue.rs, zeron/crates/ui/src/todo_panel.rs, zeron/crates/ui/src/running_pill.rs

Cover provider detection and capability manifests, session lifecycle and recovery, steering, queueing and interrupts, attention and status inference, goals, scheduled tasks, background work, resource governors, run history.
