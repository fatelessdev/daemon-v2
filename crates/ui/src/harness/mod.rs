//! Harness mode's own pieces: the Factory desktop app's features rebuilt
//! for Daemon (`docs/adr/0003-harness-mode-rebuilds-the-factory-app.md`).
pub mod agent_group;
pub mod automation_run;
pub mod background_tasks;
pub mod children;
pub mod commands;
pub mod compress;
pub mod create_skill;
pub mod defaults_page;
pub mod droid_queue;
pub mod folder_trust;
pub mod lead_cards;
pub mod mission_sidebar;
pub mod mode_defaults;
pub mod loops;
pub mod queue;
pub mod session_markdown;
pub mod roster;
pub mod subagents;
pub mod tabs;
pub mod status_line;
pub use zeron_harness::droid::system_blocks;
pub mod workstream_prs;
pub mod workstream_settings;
pub mod workstreams;
