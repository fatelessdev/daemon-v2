//! A plugin's Droid, lent by proxy ("droid"), as its GitHub is (github.rs):
//! Daemon's engine asks this device's Droid daemon, and the plugin hears only
//! what comes back, shaped here. Nothing of Droid reaches a plugin without
//! the "droid" permission.
//!
//! Wired so far: the device's workstreams (`ListMissionsV2`, a lead and its
//! agents), kept live by the working states Droid's daemon broadcasts to
//! every connection (`WatchDroidWorkingStates`), and listed as the GPUI
//! sidebar's Workstreams section lists them (crates/ui/src/harness/
//! workstreams.rs `rows`, `name`; its reading loop in
//! crates/ui/src/shell/workstreams_section.rs). The window holds one watch,
//! whichever plugins want it (bridge.rs), and writes each plugin's
//! `plugin.<id>.droid`: `{ workstreams = [{ id, chat?, title?, agents,
//! team, symbol?, sessions }] }`, most recently active first (the sidebar's
//! Workstreams section, plugins-builtin/droid/workstreams_section.luau).
//!
//! And the device's automations (automations.rs): the list, read every
//! `REFRESH` while a page shows it, as the window comes to the front and after
//! each action, published beside the workstreams as `automations = { rows,
//! failed }`; one automation's history and run page on ask; the actions; and
//! the rules a form asks as it types, answered with no engine call.
//!
//! And a chat's live session state (session_watch.rs, `WatchDroidSession`),
//! one watch a chat while any plugin shows it, published as `sessions = {
//! [chat] = { status? } }`: Droid's status line, which the plugin words and
//! says in the chat's turn's working word's place (deviation 43).
//!
//! And a workstream's listeners while a plugin shows it (listeners.rs, read
//! from its shared folder by shared_folder.rs), published as `listeners = {
//! [workstream] = { [listener session] = { name, description?, sources,
//! folder?, title?, flow } } }`, and on each automation row aimed at one,
//! `listener`: the automation pane's Listener card and data flow.
//!
//! And a Ledger workstream's progress report while a plugin shows its
//! Migration tab (progress.rs, its rules in ledger.rs, read from the shared
//! folder by shared_folder.rs), published as `progress = { [workstream] = {
//! state, key, working, documents, file?, report? } }` and again every 30 s
//! while shown (progress_bridge.rs); each row says whether its workstream is
//! on the Ledger (`ledger`).
//!
//! And a chat's session actions (session_actions.rs): `session_act`, the
//! context breakdown, `/create-skill`'s fork, and each app command the Droid
//! driver ran (`/compress`, `/handoff`, `/create-skill`) taken once from the
//! chat's session state and told to the plugin as `sessions[chat].events`,
//! with a handoff's new chat's `continues`.
//!
//! And a workstream's Shared files tab while a plugin draws it (files.rs,
//! its rules in shared_files.rs, read from the shared folder by
//! shared_folder.rs), published as `files = { [workstream] = { key, space?,
//! state, truncated, can_add, explorer, open? } }` (files_bridge.rs says
//! what each holds), and asked of through `droid_call`'s `files_*`.
//!
//! And a workstream's roster while a plugin shows it (roster.rs, its
//! proxy side roster_proxy.rs, lead_cards.rs), published as `roster = {
//! [workstream] = { state, chat?, rows, waiting, card?, line? } }`, an
//! agent opened from it through `droid_call`'s `roster_open`.
//!
//! And a mission (Droid 1.0) while a plugin shows a piece of it (mission.rs,
//! mission_watch.rs, mission_bridge.rs), published as `mission = { [chat] =
//! { state, header, models, features, feature, log, sessions, lock, workers
//! } }` by orchestrator chat, its pause, resume and settings asked through
//! `droid_call`'s `mission_*`.
//!
//! And the Missions page while a plugin shows it (missions_page.rs,
//! missions_page_bridge.rs, `ListMissions`), published as `missions = {
//! state, rows?, error? }`, a row opened through `droid_call`'s
//! `mission_open`.
//!
//! Next, not wired yet: the session state's loops and returned draft, and
//! `LaunchDroidWorkstream`.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use serde_json::{Value as Json, json};

use super::github::Retry;

mod automations;
mod branch_choice;
mod branch_switch;
mod automations_bridge;
mod bridge;
mod context_breakdown;
mod copy_markdown;
mod create_skill;
mod files;
mod files_bridge;
mod files_transfers;
mod files_transfers_bridge;
mod lead_cards;
mod mission;
mod mission_bridge;
mod mission_watch;
mod missions_page;
mod missions_page_bridge;
mod ledger;
mod listener_flow;
mod listeners;
mod listeners_bridge;
mod loops;
mod new_chat;
mod new_workstream;
mod new_workstream_bridge;
mod workstream_settings;
mod worktree_rules;
mod worktrees;
mod worktrees_bridge;
mod workstream_settings_bridge;
mod session_defaults;
mod session_defaults_bridge;
mod claude_plan;
mod custom_model_editor;
mod custom_model_form;
mod custom_models;
mod custom_models_bridge;
mod go_usage;
mod mode_defaults;
mod mode_defaults_bridge;
#[cfg(test)]
mod page_tests;
#[cfg(test)]
mod page_tests_b16b;
#[cfg(test)]
mod page_tests_b17b;
#[cfg(test)]
mod page_tests_b19b;
#[cfg(test)]
mod page_tests_b19d;
#[cfg(test)]
mod page_tests_b19e;
#[cfg(test)]
mod page_tests_b19g;
#[cfg(test)]
mod page_tests_b22;
#[cfg(test)]
mod page_tests_b24;
mod photo_metadata;
mod progress;
mod progress_bridge;
mod rewind;
mod roster;
mod roster_bridge;
mod roster_proxy;
mod session_actions;
mod session_actions_bridge;
mod session_search;
mod session_watch;
mod session_watch_bridge;
mod shared_files;
mod shared_folder;
mod shared_upload;
mod spec;
mod spec_bridge;

/// The window's Droid, as the bridge holds it.
pub type Window = Proxy<zgx_script::Shared, crate::engine::rpc::Watch, zgx::reactive::Effect>;

/// What a plugin asked of Droid (`droid_call`), as what answers it, or why
/// it may not. Everything is this device's (no `targetDeviceId`: the engine
/// serves it here).
pub fn call(asked: &Json, may: impl Fn(&str) -> bool) -> Result<Asked, String> {
    if !may("droid") {
        return Err("This plugin wasn't allowed to see your workstreams, missions and automations".into());
    }
    match asked["op"].as_str() {
        Some("workstreams") => Ok(Asked::Engine { method: WORKSTREAMS, params: json!({}), answer: Answer::Workstreams }),
        // A Workstreams row pressed: its lead's chat (`Proxy::opening`).
        Some("workstream_open") => match asked["id"].as_str().map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => Ok(Asked::Workstream { id: id.to_string() }),
            None => Err("Which workstream?".into()),
        },
        // Daemon: a mission's settings, pause and resume (mission_bridge.rs).
        Some(op) if mission_bridge::OPS.contains(&op) => mission_bridge::ask(op, asked),
        // The Missions page's row pressed (missions_page.rs).
        Some(op) if missions_page::OPS.contains(&op) => missions_page::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::MissionsPage),
        // A roster's agent opened (`Proxy::roster_opening`).
        Some("roster_open") => {
            let field = |k: &str| asked[k].as_str().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
            match (field("workstream"), field("session")) {
                (Some(workstream), Some(session)) => Ok(Asked::RosterOpen { workstream, session }),
                _ => Err("Which workstream's agent?".into()),
            }
        }
        // A folder for a form's Working directory: the window's own dialog,
        // for a plugin that may also see your files.
        Some("folder") if !may("files") => Err("This plugin wasn't allowed to choose a folder".into()),
        Some("folder") => Ok(Asked::Folder { title: asked["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Choose a Folder").to_string() }),
        // Daemon: Droid's sessions searched for the palette, and a hit opened
        // (session_search.rs).
        Some(op) if session_search::OPS.contains(&op) => session_search::call(op, asked),
        // Daemon: New Workstream (new_workstream.rs).
        Some(op) if new_workstream::OPS.contains(&op) => new_workstream::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::NewWorkstream),
        // Daemon: Workstream settings (workstream_settings.rs).
        Some(op) if workstream_settings::OPS.contains(&op) => workstream_settings::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::WorkstreamSettings),
        // Daemon: Settings › Session Defaults (session_defaults.rs).
        Some(op) if session_defaults::OPS.contains(&op) => session_defaults::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::SessionDefaults),
        // Daemon: Settings › Custom Models (custom_models.rs).
        // Daemon: the model picker's "Set defaults for {mode} Mode" (B26h).
        Some(op) if mode_defaults::OPS.contains(&op) => mode_defaults::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::ModeDefaults),
        Some(op) if custom_models::OPS.contains(&op) => custom_models::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::CustomModels),
        Some(op) if worktrees::OPS.contains(&op) => worktrees::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::Worktrees),
        // A workstream's Shared files tab (files.rs).
        Some(op) if files::OPS.contains(&op) => files::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::Files),
        // Its additions and downloads (files_transfers.rs).
        Some(op) if files_transfers::OPS.contains(&op) => files_transfers::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())).map(Asked::Transfer),
        // Daemon: a spec's or mission's review (spec.rs), a chat's session
        // actions (session_actions.rs).
        Some(op) => match (spec::call(op, asked), session_actions::call(op, asked)) {
            (Some(review), _) => review.map(Asked::Review),
            (None, Some(session)) => session.map(Asked::SessionOp),
            (None, None) => automations::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())),
        },
        None => Err(UNKNOWN.into()),
    }
}

const UNKNOWN: &str = "Droid: workstreams, or an automation's";

/// What answers an ask.
#[derive(Debug, PartialEq)]
pub enum Asked {
    /// One call to the engine, its answer shaped as `answer` says.
    Engine { method: &'static str, params: Json, answer: Answer },
    /// A Droid chat opened from the run the engine prepares (`method`), as
    /// the GPUI app's harness/automation_run.rs opens one, answered with the
    /// chat; `failed`, the words before the engine's when it isn't.
    Open { method: &'static str, params: Json, failed: &'static str },
    /// Answered here, with no engine call: a rule a form asks as it types.
    Local(Json),
    /// Answered here from the automations as last read: which of them a
    /// list shows under these filters (automations.rs `filtered`).
    Listed(Json),
    /// A Droid session opened in its chat on this device, made (and bound
    /// to the session) when there's none, as the GPUI shell's
    /// `open_droid_search_hit` opens a run's session: answered with the chat.
    Session { session: String, title: Option<String> },
    /// Workstream row `id`'s lead opened in its chat, answered with the
    /// chat: the one that holds it, else a new one resumed on it, as the
    /// GPUI section's row (`render_workstream_row`, `Proxy::opening`).
    Workstream { id: String },
    /// Agent `session` of workstream `workstream` opened from its roster
    /// in its chat under the lead's, answered with the chat
    /// (roster_bridge.rs `droid_roster_open`).
    RosterOpen { workstream: String, session: String },
    /// The automations read again now, for every page (the list's Refresh).
    Refresh,
    /// A folder chosen in the window's folder dialog (`title` its title),
    /// answered with its path, or null when none was (the edit form's and
    /// the wizard's Working directory; "files" too).
    Folder { title: String },
    /// A spec's or mission proposal's review answered, saved or its file
    /// opened (spec.rs, spec_bridge.rs).
    Review(spec::Op),
    /// Daemon: one of a chat's session actions (session_actions.rs,
    /// session_actions_bridge.rs).
    SessionOp(session_actions::Op),
    /// What a workstream's Shared files tab asks (files.rs,
    /// files_bridge.rs).
    Files(files::Op),
    /// An addition to or a download from a Shared files tab
    /// (files_transfers.rs, files_transfers_bridge.rs).
    Transfer(files_transfers::Ask),
    /// Daemon: New Workstream's folders, check, Start and Discard
    /// (new_workstream.rs, new_workstream_bridge.rs).
    NewWorkstream(new_workstream::Op),
    /// Daemon: Workstream settings (workstream_settings.rs).
    WorkstreamSettings(workstream_settings::Op),
    /// Daemon: Settings › Session Defaults (session_defaults.rs).
    SessionDefaults(session_defaults::Op),
    /// Daemon: Settings › Custom Models (custom_models.rs).
    CustomModels(custom_models::Op),
    /// Daemon: Settings › Daemon › Worktrees (worktrees.rs, worktrees_bridge.rs).
    Worktrees(worktrees::Op),
    /// Daemon: "Set defaults for {mode} Mode" (mode_defaults.rs).
    ModeDefaults(mode_defaults::Op),
    /// Daemon: a mission's settings, pause or resume (mission_bridge.rs).
    Mission(mission_bridge::Op),
    /// The Missions page's row pressed (missions_page.rs).
    MissionsPage(missions_page::Op),
}

/// How an engine call's answer reaches the plugin.
#[derive(Debug, PartialEq)]
pub enum Answer {
    /// The workstreams' rows.
    Workstreams,
    /// Automation `id`'s history, as its Overview and Dashboard show it.
    History(String),
    /// A page of an automation's Events.
    Events(u64),
    /// An automation's run page, Droid's untouched placeholder told as no
    /// page yet (`automations::visual`, deviation 131).
    Visual,
    /// Done, and the automations read again for everyone; `failed`, the
    /// words before the engine's when it isn't.
    Done { failed: Option<&'static str> },
    /// Daemon: Droid's search's hits as the palette's rows
    /// (session_search.rs).
    Search,
}

impl Asked {
    /// Whether the automations are read again after it, for every page
    /// that shows them, as Factory's `ZY` refetches after each action
    /// (R:729815): every action, either way it went.
    pub fn acts(&self) -> bool {
        matches!(self, Asked::Open { .. } | Asked::Refresh | Asked::Engine { answer: Answer::Done { .. }, .. })
    }
}

/// A session's live status from the state Droid's daemon broadcast, as the
/// desktop roster reads it (`wcu`; crates/ui/src/harness/roster.rs): waiting
/// for a tool's confirmation waits on you, idle is idle, anything else works.
pub fn live_status(state: &str) -> &'static str {
    match state {
        "waiting_for_tool_confirmation" => "waiting_on_you",
        "idle" => "idle",
        _ => "working",
    }
}

/// What a broadcast told.
#[derive(Debug, PartialEq, Eq)]
pub enum Heard {
    /// Nothing a row shows moved.
    Same,
    /// A listed session's status moved: the rows again.
    Moved,
    /// A session the listing doesn't have (a new lead or agent): read the
    /// listing again, as the GPUI roster does for an agent not listed yet.
    Unlisted,
}

/// A chat as the workstreams read it: the few fields of the engine's chat
/// (`zeron_proto::Chat`, camelCase on the wire) the rows look at.
#[derive(Debug, Clone, PartialEq)]
pub struct Chat {
    pub id: String,
    pub device: String,
    pub title: Option<String>,
    pub archived: bool,
    /// Its harness's session (`harnessSessionId`): a lead's, once started.
    pub session: Option<String>,
    /// A top-level chat whose config says Missions 2.0 (`mission_v2` of its
    /// `modelOptions`): a lead, started or not.
    pub lead: bool,
    /// When it last moved: its last message, else its creation (Unix ms).
    pub at: Option<i64>,
    /// The chat it is a child of (`parentChatId`), and whether it is a
    /// mission's worker (`childKind` "worker").
    pub parent: Option<String>,
    pub worker: bool,
    /// A top-level chat in Mission mode (`missionMode` "on", `mission_mode`
    /// of its `modelOptions`): a mission's orchestrator, started or not.
    pub mission: bool,
    /// Daemon (Hackbot HQ): where it runs and on what, for a Hackbot HQ
    /// lead's Profile tab.
    pub cwd: Option<String>,
    pub branch: Option<String>,
}

/// The chats a workstream row can be: a lead, or one with a session on this
/// device `here` (a listing's lead is matched among those). The rest of the
/// window's chats are left out.
pub fn chats_of(chats: &Json, here: &str) -> Vec<Chat> {
    chats
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let device = c["deviceId"].as_str().unwrap_or_default();
            let session = c["harnessSessionId"].as_str().filter(|s| !s.is_empty());
            let lead = c["parentChatId"].is_null()
                && c["config"]["modelOptions"].as_object().is_some_and(zeron_proto::mission::mission_v2);
            let mission = c["parentChatId"].is_null()
                && c["config"]["modelOptions"].as_object().is_some_and(zeron_proto::mission::mission_mode);
            if !lead && !(device == here && (session.is_some() || mission)) {
                return None;
            }
            let at = c["lastMessageAt"].as_str().or(c["createdAt"].as_str()).and_then(millis);
            Some(Chat {
                id: c["id"].as_str()?.to_string(),
                device: device.to_string(),
                title: c["title"].as_str().map(str::to_string),
                archived: c["archived"].as_bool().unwrap_or(false),
                session: session.map(str::to_string),
                lead,
                at,
                parent: c["parentChatId"].as_str().map(str::to_string),
                worker: c["childKind"].as_str() == Some("worker"),
                mission,
                cwd: c["cwd"].as_str().map(str::to_string),
                branch: c["branch"].as_str().map(str::to_string),
            })
        })
        .collect()
}

/// An RFC 3339 time as Unix milliseconds.
fn millis(stamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(stamp).ok().map(|t| t.timestamp_millis())
}

/// What a pressed Workstreams row opens (`Proxy::opening`).
#[derive(Debug, PartialEq, Eq)]
pub enum Opening {
    /// The chat that holds its lead.
    Held(String),
    /// No chat holds it yet (one started in Droid's own TUI): a new chat
    /// resumed on lead `session`, in the listing's working directory `cwd`,
    /// named the listing's `title`.
    Resume { session: String, cwd: String, title: Option<String> },
}

/// A window's Droid for its plugins: the workstreams as last listed, the
/// chats they're matched to, the live statuses heard since the broadcast
/// stream last opened, the plugins that show them (each with its
/// `plugin.<id>.droid`, `S`), the one watch behind them (`W`) and what the
/// window keeps following while any page shows them (`E`).
pub struct Proxy<S, W, E> {
    listing: Option<Json>,
    /// Every session the listing has, leads and agents.
    listed: HashSet<String>,
    /// A read has answered, either way: until then the page waits.
    answered: bool,
    /// The read on its way, by ticket, as the automations' (a try that
    /// gave up at `READ_BOUND` can't land over a newer one).
    reading: automations::Read,
    /// This device, once known, and the chats as last read.
    here: Option<String>,
    chats: Vec<Chat>,
    live: HashMap<String, &'static str>,
    /// Every plugin's `plugin.<id>.droid`, made as it's exposed.
    pub shared: HashMap<String, S>,
    /// The plugins that want the workstreams kept up to date.
    pub watching: BTreeSet<String>,
    pub watch: Option<W>,
    /// The watch is on its way (waiting for the engine).
    pub starting: bool,
    pub retry: Retry,
    /// The 30-second re-read is running.
    pub refreshing: bool,
    /// What's followed while a page shows them: the chat list, the window
    /// coming to the front.
    pub following: Vec<E>,
    /// The automations, and the plugins that show them (automations.rs).
    pub automations: automations::Automations<E>,
    /// The chats plugins show, each one's session watched (session_watch.rs).
    pub sessions: session_watch::Sessions<W, E>,
    /// The workstreams whose listeners plugins show (by the workstream's
    /// lead session), and which plugins show each.
    pub listening: HashMap<String, BTreeSet<String>>,
    /// The shared folders read for them (shared_folder.rs).
    pub folders: shared_folder::Folders,
    /// The Ledger workstreams whose Migration tab plugins show, and their
    /// reports (progress.rs).
    pub reports: progress::Reports,
    /// The plugins that show the reviews the chats wait on (spec.rs).
    pub reviews: spec::Reviews,
    /// The workstreams whose Shared files tab plugins draw, and each
    /// workstream's explorer and open file (files.rs).
    pub files: files::Files,
    /// Each workstream's addition and download (files_transfers.rs).
    pub transfers: files_transfers::Transfers,
    /// The workstreams whose roster plugins show, and what every roster
    /// reads (roster.rs).
    pub roster: roster::Rosters<W>,
    /// Daemon: New Workstream's launches, by chat (new_workstream.rs).
    pub launches: new_workstream::Launches,
    /// The missions (Droid 1.0) plugins show, by orchestrator chat
    /// (mission_watch.rs).
    pub missions: mission_watch::Missions<W>,
    /// The Missions page (missions_page.rs).
    pub missions_page: missions_page::MissionsPage<E>,
    /// The window's chats followed while the Missions page or a mission
    /// shows (missions_page_bridge.rs).
    pub mission_follow: Vec<E>,
}

/// The engine's calls behind it.
pub const WORKSTREAMS: &str = "ListMissionsV2";
pub const WORKING_STATES: &str = "WatchDroidWorkingStates";

/// How often the workstreams are read again while a page shows them, as the
/// GPUI section reads them (`REFRESH`, workstreams_section.rs).
pub const REFRESH: Duration = Duration::from_secs(30);

impl<S, W, E> Default for Proxy<S, W, E> {
    fn default() -> Self {
        Self {
            listing: None,
            listed: HashSet::new(),
            answered: false,
            reading: Default::default(),
            here: None,
            chats: Vec::new(),
            live: HashMap::new(),
            shared: HashMap::new(),
            watching: BTreeSet::new(),
            watch: None,
            starting: false,
            retry: Retry::new(),
            refreshing: false,
            following: Vec::new(),
            automations: Default::default(),
            sessions: Default::default(),
            listening: HashMap::new(),
            folders: Default::default(),
            reports: Default::default(),
            reviews: Default::default(),
            files: Default::default(),
            transfers: Default::default(),
            roster: Default::default(),
            launches: Default::default(),
            missions: Default::default(),
            missions_page: Default::default(),
            mission_follow: Vec::new(),
        }
    }
}

impl<S, W, E> Proxy<S, W, E> {
    /// A read of the listing wanted: the try to start now, or none with one
    /// on its way. With one on its way, one more is wanted after it, and
    /// only one: a burst of new sessions heard (as after a reconnect) is two
    /// reads, not one each.
    pub fn read_wanted(&mut self) -> Option<u64> {
        self.reading.want()
    }

    /// Try `ticket` landed: the listing (`ListMissionsV2`'s), or none when
    /// it failed or `READ_BOUND` passed with no answer, which keeps what was
    /// last listed, as the GPUI section keeps a device that didn't answer
    /// (workstreams_section.rs 95-98). A failure isn't tried again here: the
    /// next read is the next `REFRESH`'s, as the section's loop reads
    /// (40-52). `Stale` for a try that isn't the one on its way; else
    /// `Done`, `again` when one more read is wanted now.
    pub fn read_answered(&mut self, ticket: u64, listing: Option<Json>) -> automations::Landed {
        if !self.reading.on_way(ticket) {
            return automations::Landed::Stale;
        }
        if let Some(listing) = listing {
            self.listed = sessions_of(&listing);
            self.listing = Some(listing);
        }
        self.answered = true;
        automations::Landed::Done { again: self.reading.finish() }
    }

    /// What pressing Workstreams row `id` opens, from the rows as published
    /// and the listing this window holds (never what a plugin says of it),
    /// as the GPUI section's row (workstreams_section.rs 219-283): a row a
    /// chat holds is that chat's; one no chat holds yet resumes into a new
    /// chat on its lead, in the listing's working directory, named its
    /// title (shell.rs `resume_mission`, 12780-12885).
    pub fn opening(&self, id: &str) -> Result<Opening, String> {
        let listing = self.listing.as_ref().unwrap_or(&Json::Null);
        let rows = self.rows_of(listing);
        let row = rows.as_array().into_iter().flatten().find(|r| r["id"].as_str() == Some(id)).ok_or("not listed")?;
        if let Some(chat) = row["chat"].as_str() {
            return Ok(Opening::Held(chat.to_string()));
        }
        let lead = listing.as_array().into_iter().flatten().find(|w| w["sessionId"].as_str() == Some(id)).ok_or("not listed")?;
        Ok(Opening::Resume {
            session: id.to_string(),
            // (`MissionV2Listing.cwd`, the section's `working_directory`.)
            cwd: lead["cwd"].as_str().unwrap_or_default().to_string(),
            title: lead["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string),
        })
    }

    /// The window's chats as they are now (`sessions.rs` `with_chats`:
    /// every chat, archived ones too) and this device: whether a row may
    /// have moved. Until this device is known no chat is matched.
    pub fn chats_read(&mut self, here: Option<&str>, chats: &Json) -> bool {
        let now = here.map(|here| chats_of(chats, here)).unwrap_or_default();
        let moved = self.here.as_deref() != here || self.chats != now;
        self.here = here.map(str::to_string);
        self.chats = now;
        moved
    }

    /// A broadcast (`WorkingStateBroadcast`: `{ sessionId, state, changedAtMs }`).
    pub fn heard(&mut self, broadcast: &Json) -> Heard {
        let (Some(session), Some(state)) = (broadcast["sessionId"].as_str(), broadcast["state"].as_str()) else {
            return Heard::Same;
        };
        let status = live_status(state);
        let was = self.live.insert(session.to_string(), status);
        // (A roster reads the state itself and when it changed.)
        let raw = self.roster.heard_state(session, state, broadcast["changedAtMs"].as_i64().unwrap_or_default());
        // (Every session on the device is broadcast; a bound on what's kept.
        // A listed one's status is always kept, or its row would go back to
        // what its transcript said; an unlisted one is only remembered so it
        // reads the listing once.)
        if self.live.len() > MAX_LIVE {
            let listed = &self.listed;
            self.live.retain(|s, _| listed.contains(s));
        }
        if self.roster.broadcast.len() > MAX_LIVE {
            let listed = &self.listed;
            self.roster.broadcast.retain(|s, _| listed.contains(s));
        }
        if !self.listed.contains(session) {
            return if was.is_none() { Heard::Unlisted } else { Heard::Same };
        }
        if was != Some(status) || (raw && self.rostered(session)) { Heard::Moved } else { Heard::Same }
    }

    /// The stream ended: what it said is stale (the desktop app's
    /// `markBroadcastWorkingStatesStale`). Whether anything was dropped.
    pub fn stale(&mut self) -> bool {
        let had = !self.live.is_empty() || !self.roster.broadcast.is_empty();
        self.live.clear();
        self.roster.broadcast.clear();
        had
    }

    /// What each plugin's `plugin.<id>.droid` holds: `workstreams` null
    /// until a read has answered; after one that failed with nothing ever
    /// listed, the rows the chats alone give. `automations` null until read
    /// (automations.rs `published`). `sessions` the shown Droid chats'
    /// (session_watch.rs `published`).
    /// `listeners` the shown workstreams' (`listeners`), and each
    /// automation row aimed at one of their listeners says which.
    pub fn published(&self) -> Json {
        let rows = self.answered.then(|| self.rows_of(self.listing.as_ref().unwrap_or(&Json::Null)));
        let listeners = self.listeners(chrono::Utc::now());
        let mut automations = self.automations.published();
        for row in automations.get_mut("rows").and_then(Json::as_array_mut).into_iter().flatten() {
            let target = row["target_session_id"].as_str().map(str::to_string);
            if let Some(target) = target.filter(|t| listeners.values().any(|l| l.get(t).is_some())) {
                row["listener"] = json!(target);
            }
        }
        let progress = self.reports.published(self.listing.as_ref(), &self.folders, &self.live, &chrono::Local::now());
        json!({
            "workstreams": rows,
            "automations": automations,
            "sessions": self.sessions.published(),
            "listeners": listeners,
            "progress": progress,
            "reviews": self.reviews.published(&crate::droid_spec::reviews()),
            "files": self.files_published(),
            "roster": self.roster_published(chrono::Utc::now().timestamp_millis()),
            "launches": self.launches.published(),
            "mission": self.missions_published(chrono::Utc::now().timestamp_millis()),
            "missions": (!self.missions_page.watching.is_empty()).then(|| self.missions_page.published(&self.chats, self.here.as_deref())),
            "mission_chats": self.mission_chats(),
            "mission_workers": self.chats.iter().filter(|c| c.worker).filter_map(|c| Some((c.id.clone(), json!(c.session.clone()?)))).collect::<serde_json::Map<_, _>>(),
            "hackbot_chats": self.hackbot_chats(),
        })
    }

    /// Daemon (Hackbot HQ): `hackbot_chats = { [chat] = { role, cwd?,
    /// branch? } }`: each Hackbot HQ lead's chat (role "lead": its listing's
    /// profile, or its launch's form while it starts; where it runs and on
    /// what) and each of its agents' child chats (role "agent"), which the
    /// composer's status and the Profile tab follow.
    fn hackbot_chats(&self) -> serde_json::Map<String, Json> {
        let listed: HashMap<&str, Option<&str>> = self
            .listing
            .as_ref()
            .and_then(Json::as_array)
            .into_iter()
            .flatten()
            .filter(|w| w["workstreamProfile"] == "hackbot-hq")
            .filter_map(|w| Some((w["sessionId"].as_str()?, w["cwd"].as_str())))
            .collect();
        let mut out = serde_json::Map::new();
        for chat in self.launches.hackbot() {
            out.insert(chat.to_string(), json!({ "role": "lead" }));
        }
        for c in self.chats.iter().filter(|c| c.lead) {
            if let Some(cwd) = c.session.as_deref().and_then(|s| listed.get(s)) {
                out.insert(c.id.clone(), json!({ "role": "lead", "cwd": cwd.or(c.cwd.as_deref()), "branch": c.branch }));
            }
        }
        for c in &self.chats {
            if c.parent.as_ref().is_some_and(|p| out.get(p).is_some_and(|e| e["role"] == "lead")) {
                out.insert(c.id.clone(), json!({ "role": "agent" }));
            }
        }
        out
    }

    /// `mission_chats = { [chat] = orchestrator chat }`: each mission's
    /// orchestrator chat (itself) and each of its workers' chats (B24c: what
    /// a chat's Mission tab, header and lock follow).
    fn mission_chats(&self) -> serde_json::Map<String, Json> {
        let missions: BTreeSet<&str> = self.chats.iter().filter(|c| c.mission).map(|c| c.id.as_str()).collect();
        self.chats
            .iter()
            .filter_map(|c| match (&c.parent, c.mission) {
                (_, true) => Some((c.id.clone(), json!(c.id))),
                (Some(parent), _) if c.worker && missions.contains(parent.as_str()) => Some((c.id.clone(), json!(parent))),
                _ => None,
            })
            .collect()
    }

    /// Each drawn Shared files tab, its transfers with it (`transfer`;
    /// nothing more added while an addition runs: `Ye`).
    fn files_published(&self) -> serde_json::Map<String, Json> {
        let mut files = self.files.published(self.listing.as_ref(), &self.folders);
        for (workstream, tab) in files.iter_mut() {
            tab["transfer"] = self.transfers.view(workstream);
            if self.transfers.adding(workstream) {
                tab["can_add"] = json!(false);
            }
        }
        files
    }

    /// Every plugin to publish to: those showing the workstreams, the
    /// automations, a chat, a workstream's listeners, its Migration tab or
    /// its Shared files tab.
    pub fn showing(&self) -> BTreeSet<&String> {
        self.watching
            .iter()
            .chain(&self.automations.watching)
            .chain(self.sessions.showing())
            .chain(self.listening.values().flatten())
            .chain(self.reports.showing.values().flatten())
            .chain(&self.reviews.watching)
            .chain(self.files.showing.values().flatten())
            .chain(self.roster.showing())
            .chain(self.missions.showing())
            .chain(&self.missions_page.watching)
            .collect()
    }

    /// Plugin `plugin` showing workstream `workstream`'s Migration tab, or
    /// no longer; then the folders to read, as `read_progress` leaves them.
    pub fn show_progress(&mut self, plugin: &str, workstream: &str, on: bool) -> Vec<shared_folder::Start> {
        self.reports.show(plugin, workstream, on);
        self.read_progress()
    }

    /// The shared folders the Ledger's reports are read from, as the
    /// listing and what's shown now leave them: each shown Ledger
    /// workstream's, every 15 s (`Wau`'s `keepPolling`, R:899310), none
    /// once its tab is gone. What each folder newly read asks.
    pub fn read_progress(&mut self) -> Vec<shared_folder::Start> {
        let wanted = self.reports.wanted(self.listing.as_ref());
        self.folders.read_only(progress::READER, &wanted, progress::report)
    }

    /// The reports read since, parsed (once a version) before publishing.
    pub fn sync_progress(&mut self) {
        let wanted = self.reports.wanted(self.listing.as_ref());
        self.reports.sync(&self.folders, &wanted);
    }

    /// The shared folders the Shared files tabs read, as the listing and
    /// what's drawn leave them: each drawn tab's, every 15 s, none once it
    /// isn't drawn (files.rs, 5.25 Q8). What each folder newly read asks.
    pub fn read_files(&mut self) -> Vec<shared_folder::Start> {
        let wanted = self.files.wanted(self.listing.as_ref());
        self.folders.read_only(files::READER, &wanted, files::Files::picks())
    }

    /// Whether a drawn Shared files tab reads folder `space`.
    pub fn files_read(&self, space: &str) -> bool {
        self.files.wanted(self.listing.as_ref()).contains_key(space)
    }

    /// What the drawn tabs' open files ask now: the reads to start (by
    /// folder; `retry`, a failed one too) and the paths to look for
    /// (`listed`: after a listing, as files.rs `finds_due`).
    pub fn files_due(&mut self, retry: bool, listed: bool) -> (Vec<(String, shared_folder::ReadTry)>, Vec<files::FindTry>) {
        let mut reads = Vec::new();
        for (space, keys) in self.files.demands(self.listing.as_ref(), &self.folders) {
            reads.extend(self.folders.want(files::READER, &space, &keys, retry).into_iter().map(|r| (space.clone(), r)));
        }
        let finds = self.files.finds_due(self.listing.as_ref(), &self.folders, listed);
        (reads, finds)
    }

    /// What a plugin asked of a Shared files tab, done: the folder to list
    /// now, if it asks one.
    pub fn files_act(&mut self, op: files::Op) -> Option<String> {
        match op {
            files::Op::Languages(languages) => {
                self.files.set_languages(languages);
                None
            }
            files::Op::Tab { workstream, act } => {
                let space = files::space_of(self.listing.as_ref(), &workstream);
                // (Reload tries every failed read again, a mismatch too.)
                if let (files::Act::Reload, Some(space)) = (&act, &space) {
                    self.folders.unmark(space);
                }
                let list = self.files.act(&workstream, act, self.listing.as_ref(), &self.folders);
                space.filter(|_| list)
            }
        }
    }

    /// Plugin `plugin` showing workstream `workstream`'s listeners, or no
    /// longer; then the folders to read, as `read_listeners` leaves them.
    pub fn listen(&mut self, plugin: &str, workstream: &str, on: bool) -> Vec<shared_folder::Start> {
        if on {
            self.listening.entry(workstream.to_string()).or_default().insert(plugin.to_string());
        } else if let Some(plugins) = self.listening.get_mut(workstream) {
            plugins.remove(plugin);
            if plugins.is_empty() {
                self.listening.remove(workstream);
            }
        }
        self.read_listeners()
    }

    /// The shared folders the listeners are read from, as the listing and
    /// what's shown now leave them: a shown workstream's folder (its
    /// listing's `spaceId`) while one of its agents names a listener, in the
    /// background (Factory's `pcu`, R:901965-901990: `fk.Background` while
    /// `agents.some(gcu)`, else off). What each folder newly read asks.
    pub fn read_listeners(&mut self) -> Vec<shared_folder::Start> {
        let mut wanted = HashMap::new();
        for w in self.listing.as_ref().and_then(Json::as_array).into_iter().flatten() {
            let (Some(lead), Some(space)) = (w["sessionId"].as_str(), w["spaceId"].as_str().filter(|s| !s.is_empty())) else { continue };
            let named = w["agents"].as_array().into_iter().flatten().any(|a| a["listenerId"].as_str().is_some());
            if named && self.listening.contains_key(lead) {
                wanted.insert(space.to_string(), shared_folder::Pace::Background);
            }
        }
        self.folders.read_only(LISTENERS, &wanted, listener_config)
    }

    /// Each shown workstream's listeners, by the workstream's lead session:
    /// every listener an agent names, with its badge (`Nru`, listeners.rs
    /// `badges`) from the configs read from the workstream's shared folder
    /// (none without a `spaceId`: names alone), the automations aimed at
    /// each session and the agents' titles. Factory computes them only while
    /// the workstream's Agents, PRs or Automations tab shows (`pcu`'s
    /// `enabled`, R:904545-904561), so a workstream no plugin shows has none.
    /// Each: `{ name, description?, sources = [{ key, label, glyph, detail?
    /// }] (made distinct, `oOt`; `detail` the config's own label), folder?,
    /// title? (the listener agent's own, for a chat opened on it), flow
    /// (listener_flow.rs `shapes`) }`.
    pub fn listeners(&self, now: chrono::DateTime<chrono::Utc>) -> serde_json::Map<String, Json> {
        let mut out = serde_json::Map::new();
        if self.listening.is_empty() {
            return out;
        }
        let by_session = listeners::automations_by_session(&self.automations.rows(), now);
        for w in self.listing.as_ref().and_then(Json::as_array).into_iter().flatten() {
            let Some(lead) = w["sessionId"].as_str().filter(|l| self.listening.contains_key(*l)) else { continue };
            let agents: Vec<zeron_proto::mission::MissionV2Agent> =
                w["agents"].as_array().into_iter().flatten().filter_map(|a| serde_json::from_value(a.clone()).ok()).collect();
            let configs = w["spaceId"].as_str().map(|space| self.configs(space)).unwrap_or_default();
            let mut shown = serde_json::Map::new();
            for (session, badge) in listeners::badges(&agents, &configs, &by_session) {
                let sources: Vec<Json> = listeners::distinct_sources(&badge.sources)
                    .iter()
                    .map(|s| {
                        let source = listeners::Source::of(&s.kind);
                        json!({ "key": source.key, "label": source.label, "glyph": source.glyph(), "detail": s.label })
                    })
                    .collect();
                let title = agents.iter().find(|a| a.session_id == session).and_then(|a| a.title.as_deref()).map(str::trim).filter(|t| !t.is_empty());
                shown.insert(
                    session,
                    json!({
                        "name": badge.name,
                        "description": badge.description,
                        "sources": sources,
                        "folder": badge.folder_path,
                        "title": title,
                        "flow": listener_flow::shapes(&badge.sources),
                    }),
                );
            }
            out.insert(lead.to_string(), Json::Object(shown));
        }
        out
    }

    /// The listeners' configs read from shared folder `space`, with their
    /// slugs, in the listing's order (the GPUI view's `publish_configs`).
    fn configs(&self, space: &str) -> Vec<(String, listeners::Config)> {
        self.folders
            .documents(space)
            .iter()
            .filter(|d| listener_config(d))
            .filter_map(|d| Some((listeners::config_slug(&d.path)?.to_string(), listeners::parse_config(self.folders.text(space, d)?)?)))
            .collect()
    }

    /// The rows `listing` gives with the chats and live statuses known now.
    pub fn rows_of(&self, listing: &Json) -> Json {
        workstreams(listing, &self.chats, self.here.as_deref(), &self.live)
    }
}

/// The listeners' reader of a shared folder (shared_folder.rs).
const LISTENERS: &str = "listeners";

/// What the listeners read of a folder: each config file (`Pru`, `$7r`),
/// not a binary upload (the GPUI view's `read_configs`).
fn listener_config(d: &shared_folder::Document) -> bool {
    !d.file && listeners::config_slug(&d.path).is_some()
}

/// Every session a listing has, leads and agents.
fn sessions_of(listing: &Json) -> HashSet<String> {
    let mut out = HashSet::new();
    for w in listing.as_array().into_iter().flatten() {
        out.extend(w["sessionId"].as_str().map(str::to_string));
        for a in w["agents"].as_array().into_iter().flatten() {
            out.extend(a["sessionId"].as_str().map(str::to_string));
        }
    }
    out
}

/// At most this many sessions' live statuses kept; past it, the unlisted
/// ones go.
const MAX_LIVE: usize = 1000;

/// The rows a Workstreams page draws, as the GPUI section's `rows` makes
/// them: each lead in `ListMissionsV2`'s listing, matched to its chat on
/// this device (`harnessSessionId`), leaving with an archived lead (in Droid,
/// the desktop app's `utf`, or its chat archived here); then each lead chat
/// whose Droid session hasn't started (or isn't listed), by its chat; all
/// most recently active first. Each row: its lead's session (`id`, the
/// chat's when it has none yet), its chat, its name (`name`; none: the page
/// says it's untitled), its agents not archived, what its team is doing
/// (`team`, the sidebar's roll-up), its symbol (`symbol`, the listing's),
/// and every session of its team, the lead's first (`sessions`).
pub fn workstreams(listing: &Json, chats: &[Chat], here: Option<&str>, live: &HashMap<String, &'static str>) -> Json {
    let mut rows: Vec<(Option<i64>, Option<&str>, Json)> = Vec::new();
    for w in listing.as_array().into_iter().flatten() {
        let lead = w["sessionId"].as_str().unwrap_or_default();
        let chat = chats.iter().find(|c| Some(c.device.as_str()) == here && c.session.as_deref() == Some(lead));
        if w["archived"].as_bool() == Some(true) || chat.is_some_and(|c| c.archived) {
            continue;
        }
        let agents: Vec<&Json> =
            w["agents"].as_array().into_iter().flatten().filter(|a| a["status"].as_str() != Some("archived")).collect();
        // (Its lead's and every agent's session, archived ones too: the
        // workstream's Automations tab lists those aimed at any of them, as
        // the GPUI shell hands its pane the roster's sessions and the lead's,
        // `render_workstream_automations`.)
        let mut sessions: Vec<&str> = vec![lead];
        sessions.extend(w["agents"].as_array().into_iter().flatten().filter_map(|a| a["sessionId"].as_str()));
        let row = json!({
            "id": lead,
            "chat": chat.map(|c| c.id.as_str()),
            "title": name(chat.and_then(|c| c.title.as_deref()), w["title"].as_str()),
            "agents": agents.len(),
            "team": team(&agents, live),
            "symbol": w["symbol"].as_str(),
            "sessions": sessions,
            // (On the Ledger: its Migration tab is offered, `mi`, R:906816.)
            "ledger": w["ledger"].as_bool() == Some(true),
            // Daemon (Hackbot HQ): the profile mirrored on the lead's tag.
            "profile": w["workstreamProfile"].as_str(),
        });
        rows.push((w["updatedAt"].as_str().and_then(millis), chat.map(|c| c.id.as_str()), row));
    }
    for c in chats.iter().filter(|c| c.lead && !c.archived) {
        if rows.iter().any(|(_, chat, _)| *chat == Some(c.id.as_str())) {
            continue;
        }
        let row = json!({
            "id": c.session.as_deref().unwrap_or(&c.id),
            "chat": c.id,
            "title": name(c.title.as_deref(), None),
            "agents": 0,
            "team": "idle",
            "symbol": null,
            "sessions": c.session.as_slice(),
            "ledger": false,
            "profile": null,
        });
        rows.push((c.at, Some(c.id.as_str()), row));
    }
    // (Stable: rows as recent as each other keep the listing's order.)
    rows.sort_by(|a, b| b.0.cmp(&a.0));
    Json::Array(rows.into_iter().map(|(_, _, row)| row).collect())
}

/// A listed agent's status: its live one when heard, else its transcript's
/// (`MissionV2AgentStatus`, snake_case on the wire).
fn agent_status<'a>(a: &'a Json, live: &HashMap<String, &'static str>) -> &'a str {
    match a["sessionId"].as_str().and_then(|s| live.get(s)) {
        Some(heard) => heard,
        None => a["status"].as_str().unwrap_or("idle"),
    }
}

/// A listed agent's name, as the desktop roster names it (R:902237-902243):
/// its title, trimmed, else `missionV2Agents.fallbackAgentName` ("Agent
/// {{id}}", its session's first 8 characters).
fn agent_name(a: &Json) -> String {
    match a["title"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
        Some(title) => title.to_string(),
        None => format!("Agent {}", a["sessionId"].as_str().unwrap_or_default().chars().take(8).collect::<String>()),
    }
}

/// A row's name, as the section's `name`: its chat's title, else the
/// listing's, trimmed; none when that's empty (the page draws Zeron's
/// untitled "New session").
fn name(chat: Option<&str>, listing: Option<&str>) -> Option<String> {
    chat.or(listing).map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

/// What a lead's team is doing, for the lead's row in the sidebar's
/// Workstreams section: its agents' part of the desktop app's roll-up, which
/// gives a lead's row its team's state (`sGe` R:200016-200023, applied to
/// each lead in `utf` R:1058137-1058144, worded by `Vwt` R:1057957). Over
/// its agents not archived: one waiting on you (`WaitingForToolConfirmation`)
/// wins ("waiting"), else one at work ("working"), else "idle". The lead's
/// own state is the sidebar's to weigh (ui/screens/shell/droid_workstreams).
/// Each agent's status is its live one when heard, else its transcript's
/// (`MissionV2AgentStatus`, snake_case on the wire).
fn team(agents: &[&Json], live: &HashMap<String, &'static str>) -> &'static str {
    if agents.iter().any(|a| agent_status(a, live) == "waiting_on_you") {
        "waiting"
    } else if agents.iter().any(|a| agent_status(a, live) == "working") {
        "working"
    } else {
        "idle"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Plain = Proxy<(), (), ()>;

    #[test]
    fn workstreams_are_asked_of_this_device_and_only_when_allowed() {
        let ok = |p: &str| p == "droid";
        let asked = call(&json!({ "op": "workstreams" }), ok).unwrap();
        assert_eq!(asked, Asked::Engine { method: "ListMissionsV2", params: json!({}), answer: Answer::Workstreams });
        assert!(!asked.acts());
        // Every op, workstreams' and automations' alike, only with "droid".
        for op in ["workstreams", "automation_history", "automation_pause", "automation_run", "schedule", "automation_templates"] {
            let refused = call(&json!({ "op": op, "id": "x" }), |p| p == "github").unwrap_err();
            assert!(refused.contains("wasn't allowed"), "{op}: {refused}");
        }
        // Only what's wired.
        for op in ["missions", "automations", "session", "archive", ""] {
            assert!(call(&json!({ "op": op }), ok).is_err(), "{op}");
        }
        assert!(call(&json!({}), ok).is_err());
        // A folder for a form: "files" too.
        assert!(call(&json!({ "op": "folder" }), ok).unwrap_err().contains("choose a folder"));
        let both = |p: &str| p == "droid" || p == "files";
        assert_eq!(call(&json!({ "op": "folder", "title": " Working directory " }), both).unwrap(), Asked::Folder { title: "Working directory".into() });
        assert_eq!(call(&json!({ "op": "folder" }), both).unwrap(), Asked::Folder { title: "Choose a Folder".into() });
        // An action reads the automations again; a read or a rule doesn't.
        let acts = |op: &str, extra: Json| {
            let mut a = json!({ "op": op, "id": "n" });
            for (k, v) in extra.as_object().cloned().unwrap_or_default() {
                a[k] = v;
            }
            call(&a, ok).unwrap().acts()
        };
        for op in ["automation_pause", "automation_resume", "automation_delete", "automation_run", "automation_review"] {
            assert!(acts(op, json!({})), "{op}");
        }
        assert!(acts("automation_edit", json!({ "update": { "name": "N", "schedule": "daily", "prompt": "Go" } })));
        assert!(acts("automation_setup", json!({ "setup": { "name": "N", "schedule": "daily", "prompt": "Go" } })));
        for op in ["automation_history", "automation_events", "automation_visual", "schedule", "automation_welcome"] {
            assert!(!acts(op, json!({})), "{op}");
        }
    }

    #[test]
    fn a_broadcast_state_reads_as_the_roster_reads_it() {
        assert_eq!(live_status("idle"), "idle");
        assert_eq!(live_status("waiting_for_tool_confirmation"), "waiting_on_you");
        for state in ["thinking", "streaming_assistant_message", "executing_tool", "compacting_conversation", "something_new"] {
            assert_eq!(live_status(state), "working", "{state}");
        }
    }

    fn listing() -> Json {
        json!([
            { "sessionId": "lead-a", "title": "Ship the parser", "updatedAt": "2026-11-03T00:00:00Z", "agents": [
                { "sessionId": "a1", "status": "idle" },
                { "sessionId": "a2", "status": "working" },
                { "sessionId": "a3", "status": "archived", "pendingQuestions": 2 },
            ] },
            { "sessionId": "lead-b", "title": "  ", "updatedAt": "2026-11-04T00:00:00.500Z", "agents": [{ "sessionId": "b1", "status": "idle" }], "workstreamProfile": "hackbot-hq" },
            { "sessionId": "lead-c", "title": "Old", "updatedAt": "2026-11-05T00:00:00Z", "agents": [], "archived": true },
        ])
    }

    /// An engine chat, as `WatchChats` sends it.
    fn chat(id: &str, device: &str, session: Option<&str>, extra: Json) -> Json {
        let mut c = json!({
            "id": id, "deviceId": device, "title": null, "archived": false, "createdAt": "2026-11-01T00:00:00Z",
            "lastMessageAt": null, "harnessSessionId": session, "parentChatId": null, "config": null,
        });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            c[k] = v;
        }
        c
    }

    fn v2() -> Json {
        json!({ "harness": "droid", "modelOptions": { "missionMode": "v2" } })
    }

    fn rows(listing: &Json, chats: &Json) -> Json {
        workstreams(listing, &chats_of(chats, "d"), Some("d"), &HashMap::new())
    }

    fn ids(rows: &Json) -> Vec<&str> {
        rows.as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn rows_run_newest_first_and_leave_with_a_lead_archived_in_droid_or_here() {
        let none = json!([]);
        let rows = rows(&listing(), &none);
        assert_eq!(ids(&rows), ["lead-b", "lead-a"], "most recently active first; lead-c archived in Droid");
        // An archived agent isn't counted, and its question doesn't count.
        assert_eq!(rows[1], json!({ "id": "lead-a", "chat": null, "title": "Ship the parser", "agents": 2, "team": "working", "symbol": null, "sessions": ["lead-a", "a1", "a2", "a3"], "ledger": false, "profile": null }));
        // A blank title is no name: the page says it's untitled.
        assert_eq!(rows[0]["title"], Json::Null);
        assert_eq!(rows[0]["profile"], "hackbot-hq", "Hackbot HQ, from the lead's tag");
        // Its chat archived here: gone too. Matched by session on this device only.
        let chats = json!([
            chat("c-a", "d", Some("lead-a"), json!({ "archived": true })),
            chat("c-b", "elsewhere", Some("lead-b"), json!({ "archived": true })),
        ]);
        assert_eq!(ids(&super::tests::rows(&listing(), &chats)), ["lead-b"]);
    }

    #[test]
    fn a_row_is_named_by_its_chat_else_its_listing() {
        let chats = json!([chat("c-b", "d", Some("lead-b"), json!({ "title": "  Docs pass " }))]);
        let rows = rows(&listing(), &chats);
        assert_eq!((&rows[0]["chat"], &rows[0]["title"]), (&json!("c-b"), &json!("Docs pass")));
        assert_eq!(rows[1]["title"], "Ship the parser");
    }

    #[test]
    fn a_lead_whose_session_has_not_started_lists_by_its_chat() {
        let chats = json!([
            // A new lead: no session yet, the newest.
            chat("c-new", "d", None, json!({ "title": "Billing cleanup", "config": v2(), "lastMessageAt": "2026-11-06T00:00:00Z" })),
            // A lead on another device (not read): by its chat too, as the section does.
            chat("c-far", "far", Some("far-lead"), json!({ "config": v2(), "createdAt": "2026-11-02T00:00:00Z" })),
            // Listed already: no second row.
            chat("c-a", "d", Some("lead-a"), json!({ "config": v2() })),
            // Archived, a side chat, not Missions 2.0: none.
            chat("c-gone", "d", None, json!({ "config": v2(), "archived": true })),
            chat("c-side", "d", None, json!({ "config": v2(), "parentChatId": "c-a" })),
            chat("c-plain", "d", Some("plain"), json!({ "config": { "modelOptions": {} } })),
        ]);
        let rows = rows(&listing(), &chats);
        assert_eq!(ids(&rows), ["c-new", "lead-b", "lead-a", "far-lead"]);
        assert_eq!(rows[0], json!({ "id": "c-new", "chat": "c-new", "title": "Billing cleanup", "agents": 0, "team": "idle", "symbol": null, "sessions": [], "ledger": false, "profile": null }));
        assert_eq!(rows[2]["chat"], "c-a");
        // Nothing listed (the read failed): the chats alone.
        // (c-a by its session, which it has.)
        assert_eq!(ids(&super::tests::rows(&Json::Null, &chats)), ["c-new", "far-lead", "lead-a"]);
    }

    /// A lead's row gives its team's state as Factory's `sGe` rolls it up
    /// (findings 5.32 B.4): an agent waiting on you wins over one at work,
    /// whatever the order; archived agents don't count; a live status wins
    /// over the transcript's; the lead's own state is left to the sidebar.
    #[test]
    fn a_leads_team_waits_over_working_over_idle() {
        let team = |agents: Json, live: &[(&str, &'static str)]| {
            let listing = json!([{ "sessionId": "l", "symbol": "bug", "agents": agents }]);
            let live = live.iter().map(|(s, v)| (s.to_string(), *v)).collect();
            let row = workstreams(&listing, &[], None, &live)[0].clone();
            assert_eq!(row["symbol"], "bug", "the listing's symbol");
            row["team"].clone()
        };
        let a = |id: &str, status: &str| json!({ "sessionId": id, "status": status });
        assert_eq!(team(json!([a("x", "working"), a("y", "waiting_on_you")]), &[]), "waiting");
        assert_eq!(team(json!([a("y", "waiting_on_you"), a("x", "working")]), &[]), "waiting");
        assert_eq!(team(json!([a("x", "idle"), a("y", "working")]), &[]), "working");
        assert_eq!(team(json!([a("x", "idle"), a("y", "archived")]), &[]), "idle");
        assert_eq!(team(json!([a("x", "working")]), &[("x", "idle")]), "idle");
        assert_eq!(team(json!([a("x", "idle")]), &[("x", "waiting_on_you")]), "waiting");
        assert_eq!(team(json!([a("x", "idle")]), &[("l", "working")]), "idle");
    }

    /// A read of `listing` (none: it failed) that lands at once.
    fn list(proxy: &mut Plain, listing: Option<Json>) -> automations::Landed {
        let ticket = proxy.read_wanted().expect("no read on its way");
        proxy.read_answered(ticket, listing)
    }

    #[test]
    fn the_page_waits_for_a_read_and_a_failed_first_one_gives_the_chats_alone() {
        let mut proxy = Plain::default();
        let chats = json!([chat("c-new", "d", None, json!({ "title": "Fresh", "config": v2() }))]);
        assert!(proxy.chats_read(Some("d"), &chats));
        assert!(!proxy.chats_read(Some("d"), &chats), "nothing moved");
        assert_eq!(proxy.published(), json!({ "workstreams": null, "automations": null, "sessions": {}, "listeners": {}, "progress": {}, "reviews": {}, "files": {}, "roster": {}, "launches": {}, "mission": {}, "missions": null, "mission_chats": {}, "mission_workers": {}, "hackbot_chats": {} }), "no read answered yet");
        assert_eq!(list(&mut proxy, None), automations::Landed::Done { again: false });
        assert_eq!(ids(&proxy.published()["workstreams"]), ["c-new"]);
        // Listed, then a failed read: what was listed stays.
        list(&mut proxy, Some(listing()));
        list(&mut proxy, None);
        assert_eq!(ids(&proxy.published()["workstreams"]), ["lead-b", "lead-a", "c-new"]);
        // This device not known yet: no chat matched.
        assert!(proxy.chats_read(None, &chats));
        assert_eq!(ids(&proxy.published()["workstreams"]), ["lead-b", "lead-a"]);
        // Daemon (Hackbot HQ): a Hackbot HQ lead's chat (the listing's
        // profile) and its agents' child chats; no other team's.
        let team = json!([
            chat("c-b", "d", Some("lead-b"), json!({ "config": v2(), "cwd": "/srv/arc", "branch": "main" })),
            chat("c-b1", "d", Some("b1"), json!({ "parentChatId": "c-b" })),
            chat("c-a", "d", Some("lead-a"), json!({ "config": v2() })),
            chat("c-a1", "d", Some("a1"), json!({ "parentChatId": "c-a" })),
        ]);
        assert!(proxy.chats_read(Some("d"), &team));
        assert_eq!(
            proxy.published()["hackbot_chats"],
            json!({ "c-b": { "role": "lead", "cwd": "/srv/arc", "branch": "main" }, "c-b1": { "role": "agent" } })
        );
    }

    #[test]
    fn reads_coalesce_one_on_its_way_and_one_after() {
        let mut proxy = Plain::default();
        let first = proxy.read_wanted().unwrap();
        for _ in 0..50 {
            assert_eq!(proxy.read_wanted(), None, "a burst waits for the one on its way");
        }
        assert_eq!(proxy.read_answered(first, Some(json!([]))), automations::Landed::Done { again: true }, "and is one more read");
        assert_eq!(list(&mut proxy, Some(json!([]))), automations::Landed::Done { again: false }, "nothing new heard meanwhile");
        assert!(proxy.read_wanted().is_some());
    }

    #[test]
    fn a_read_on_its_way_never_holds_the_workstreams_back_for_good() {
        let mut proxy = Plain::default();
        list(&mut proxy, Some(listing()));
        let first = proxy.read_wanted().unwrap();
        // Wanted meanwhile (a session not listed heard): one more after it.
        assert_eq!(proxy.read_wanted(), None);
        // It never answers: `READ_BOUND` lands it as failed. What was
        // listed stays (the GPUI section keeps it); not tried again here,
        // but the read wanted meanwhile goes now.
        assert_eq!(proxy.read_answered(first, None), automations::Landed::Done { again: true });
        assert_eq!(ids(&proxy.published()["workstreams"]), ["lead-b", "lead-a"]);
        let second = proxy.read_wanted().expect("a later read isn't held back");
        // The first's answer coming after all, too late: dropped, even a listing.
        assert_eq!(proxy.read_answered(first, Some(json!([]))), automations::Landed::Stale);
        assert_eq!(ids(&proxy.published()["workstreams"]), ["lead-b", "lead-a"]);
        // The bound passing on a try that already answered: dropped too.
        assert_eq!(proxy.read_answered(second, Some(json!([]))), automations::Landed::Done { again: false });
        assert_eq!(proxy.read_answered(second, None), automations::Landed::Stale);
        assert_eq!(proxy.published()["workstreams"], json!([]));
        // Nothing listed and the first read never answering: the page leaves
        // its wait with what the chats alone give.
        let mut fresh = Plain::default();
        let ticket = fresh.read_wanted().unwrap();
        assert_eq!(fresh.published()["workstreams"], Json::Null);
        fresh.read_answered(ticket, None);
        assert_eq!(fresh.published()["workstreams"], json!([]));
    }

    #[test]
    fn a_pressed_row_opens_its_chat_else_resumes_its_lead_from_the_listing() {
        let mut proxy = Plain::default();
        let mut listed = listing();
        listed[0]["cwd"] = json!("C:/work/parser");
        listed[1]["cwd"] = json!("C:/work/docs");
        let chats = json!([
            chat("c-b", "d", Some("lead-b"), json!({ "title": "Docs pass" })),
            chat("c-new", "d", None, json!({ "title": "Fresh", "config": v2() })),
        ]);
        proxy.chats_read(Some("d"), &chats);
        assert_eq!(proxy.opening("lead-a"), Err("not listed".into()), "nothing listed yet");
        list(&mut proxy, Some(listed));
        // A chat holds it: that chat, whatever the plugin knows.
        assert_eq!(proxy.opening("lead-b"), Ok(Opening::Held("c-b".into())));
        // A lead's chat whose session hasn't started: its own row, its chat.
        assert_eq!(proxy.opening("c-new"), Ok(Opening::Held("c-new".into())));
        // No chat: resumed on the lead, in the listing's folder, under its title.
        assert_eq!(
            proxy.opening("lead-a"),
            Ok(Opening::Resume { session: "lead-a".into(), cwd: "C:/work/parser".into(), title: Some("Ship the parser".into()) })
        );
        // Archived (no row) or unknown: nothing to open.
        assert_eq!(proxy.opening("lead-c"), Err("not listed".into()));
        assert_eq!(proxy.opening("a1"), Err("not listed".into()), "an agent is no row");
        // A blank title: none, so no rename.
        let mut blank = Plain::default();
        list(&mut blank, Some(json!([{ "sessionId": "l", "title": "  ", "agents": [] }])));
        assert_eq!(blank.opening("l"), Ok(Opening::Resume { session: "l".into(), cwd: String::new(), title: None }));
        // Asked by id alone.
        assert_eq!(call(&json!({ "op": "workstream_open", "id": " lead-a " }), |p| p == "droid"), Ok(Asked::Workstream { id: "lead-a".into() }));
        assert!(call(&json!({ "op": "workstream_open" }), |p| p == "droid").is_err());
        assert!(call(&json!({ "op": "workstream_open", "id": "lead-a" }), |p| p == "github").unwrap_err().contains("wasn't allowed"));
        assert!(!Asked::Workstream { id: "x".into() }.acts());
    }

    #[test]
    fn a_broadcast_moves_a_row_only_when_a_listed_session_s_status_moves() {
        let mut proxy = Plain::default();
        list(&mut proxy, Some(listing()));
        let said = |session: &str, state: &str| json!({ "sessionId": session, "state": state, "changedAtMs": 1 });
        assert_eq!(proxy.heard(&said("b1", "thinking")), Heard::Moved);
        assert_eq!(proxy.published()["workstreams"][0]["team"], "working");
        // Another working state is still working.
        assert_eq!(proxy.heard(&said("b1", "executing_tool")), Heard::Same);
        assert_eq!(proxy.heard(&said("lead-b", "idle")), Heard::Moved);
        assert_eq!(proxy.heard(&said("someone-new", "thinking")), Heard::Unlisted);
        assert_eq!(proxy.heard(&said("someone-new", "idle")), Heard::Same, "listed again once, not on each change");
        assert_eq!(proxy.heard(&json!({ "nonsense": true })), Heard::Same);
        // The stream ended: back to what the transcripts say.
        assert!(proxy.stale());
        assert_eq!(proxy.published()["workstreams"][0]["team"], "idle");
        assert!(!proxy.stale(), "nothing left to drop");
    }

    #[test]
    fn a_drawn_shared_files_tab_reads_its_folder_and_its_open_file_on_demand() {
        let mut proxy = Plain::default();
        list(&mut proxy, Some(json!([{ "sessionId": "lead", "spaceId": "sp", "agents": [] }])));
        // Asked through `droid_call`, with "droid" only.
        let asked = json!({ "op": "files_open", "workstream": "lead", "id": "d1" });
        assert!(call(&asked, |p| p == "github").unwrap_err().contains("wasn't allowed"));
        let Asked::Files(open) = call(&asked, |p| p == "droid").unwrap() else { panic!() };
        // Not drawn: nothing read, nothing published.
        assert_eq!(proxy.read_files(), []);
        assert_eq!(proxy.published()["files"], json!({}));
        proxy.files.show("droid", "lead", true);
        assert!(proxy.showing().contains(&"droid".to_string()));
        assert_eq!(proxy.read_files(), [shared_folder::Start { space: "sp".into(), list_now: true, start_loop: true }]);
        assert!(proxy.files_read("sp") && !proxy.files_read("other"));
        let ticket = proxy.folders.list_wanted("sp").unwrap();
        proxy.folders.listed("sp", ticket, Some(&json!({ "documents": [{ "id": "d1", "path": "a.md", "version": "3" }], "truncated": false })));
        assert_eq!(proxy.files_act(open), None, "opening a row lists nothing");
        let (reads, finds) = proxy.files_due(false, false);
        assert_eq!((reads.len(), finds.len()), (1, 0));
        assert_eq!((reads[0].0.as_str(), reads[0].1.id.as_str(), reads[0].1.version.as_str()), ("sp", "d1", "3"));
        proxy.folders.read_landed("sp", "d1", "3", reads[0].1.ticket, Some(&json!({ "text": "hi" })));
        let shown = &proxy.published()["files"]["lead"];
        assert_eq!((shown["open"]["doc"]["text"].as_str(), shown["explorer"]["rows"][0]["name"].as_str()), (Some("hi"), Some("a.md")));
        // Reload lists the folder again.
        let reload = call(&json!({ "op": "files_reload", "workstream": "lead" }), |p| p == "droid").unwrap();
        let Asked::Files(reload) = reload else { panic!() };
        assert_eq!(proxy.files_act(reload), Some("sp".to_string()));
        // No longer drawn: let go.
        proxy.files.show("droid", "lead", false);
        assert_eq!(proxy.read_files(), []);
        assert!(!proxy.files_read("sp"));
    }

    #[test]
    fn a_shown_workstream_publishes_its_listeners_and_marks_their_automations() {
        let mut proxy = Plain::default();
        list(
            &mut proxy,
            Some(json!([
                { "sessionId": "lead", "spaceId": "sp", "agents": [
                    { "sessionId": "l1", "title": "Sentry watch", "status": "idle", "listenerId": "l1" },
                    { "sessionId": "w1", "status": "working", "listenerId": "l1" },
                    { "sessionId": "l2", "title": "Linear watch", "status": "idle", "listenerId": "l2" },
                ] },
                { "sessionId": "bare", "agents": [{ "sessionId": "l3", "title": "No folder", "status": "idle", "listenerId": "l3" }] },
                { "sessionId": "quiet", "spaceId": "sp-q", "agents": [{ "sessionId": "q1", "status": "idle" }] },
            ])),
        );
        let ticket = proxy.automations.read_wanted().unwrap();
        proxy.automations.read_answered(
            ticket,
            Ok(json!({ "automations": [
                { "id": "nightly", "name": "Nightly triage", "path": "/a/n", "schedule": "daily", "targetSessionId": "l2" },
                { "id": "other", "name": "Other", "path": "/a/o", "targetSessionId": "lead" },
            ], "pendingSetups": [] })),
        );
        // Nothing shown: nothing read, nothing published, no row marked.
        assert_eq!(proxy.published()["listeners"], json!({}));
        assert!(proxy.published()["automations"]["rows"][0].get("listener").is_none());
        // The workstream shown: its folder read in the background, while an
        // agent names a listener (a shown "quiet" one isn't read at all).
        let starts = proxy.listen("droid", "lead", true);
        assert_eq!(starts, [shared_folder::Start { space: "sp".into(), list_now: true, start_loop: true }]);
        assert_eq!(proxy.listen("droid", "quiet", true), []);
        assert_eq!(proxy.folders.tick("sp"), Some(Duration::from_secs(60)));
        // Before the configs are read: names from the automation, else the agent's title.
        let shown = &proxy.published()["listeners"]["lead"];
        assert_eq!(shown["l2"]["name"], "Nightly triage");
        assert_eq!(shown["l1"]["name"], "Sentry watch");
        assert_eq!(shown["l1"]["title"], "Sentry watch");
        assert_eq!(proxy.published()["listeners"]["quiet"], json!({}));
        // The config read: its name, description, sources made distinct, folder.
        let t = proxy.folders.list_wanted("sp").unwrap();
        let shared_folder::Listed::Done { reads, .. } = proxy.folders.listed(
            "sp",
            t,
            Some(&json!({ "documents": [
                { "id": "d1", "path": "listeners/sentry/listener.json", "version": "1" },
                { "id": "d2", "path": "listeners/sentry/SKILL.md", "version": "1" },
            ] })),
        ) else {
            panic!()
        };
        assert_eq!(reads.len(), 1, "the config alone");
        let config = r#"{"listenerId":"l1","name":"Sentry triage","description":"Watches errors","sources":[{"kind":"sentry"},{"kind":"Sentry"},{"kind":"github","label":"web"}]}"#;
        assert!(proxy.folders.read_landed("sp", "d1", "1", reads[0].ticket, Some(&json!({ "text": config }))));
        let published = proxy.published();
        let l1 = &published["listeners"]["lead"]["l1"];
        assert_eq!((&l1["name"], &l1["description"], &l1["folder"]), (&json!("Sentry triage"), &json!("Watches errors"), &json!("listeners/sentry")));
        assert_eq!(
            l1["sources"],
            json!([
                { "key": "sentry", "label": "Sentry", "glyph": "bell", "detail": null },
                { "key": "github", "label": "GitHub", "glyph": "github", "detail": "web" },
            ])
        );
        assert_eq!(l1["flow"]["nodes"].as_array().unwrap().len(), 5);
        // The automation aimed at a listener says which; the other doesn't.
        let rows = published["automations"]["rows"].as_array().unwrap();
        let by = |id: &str| rows.iter().find(|r| r["id"] == id).unwrap().clone();
        assert_eq!(by("nightly")["listener"], "l2");
        assert!(by("other").get("listener").is_none());
        // A workstream with no shared folder: badges from its agents alone.
        assert_eq!(proxy.listen("droid", "bare", true), []);
        let bare = &proxy.published()["listeners"]["bare"]["l3"];
        assert_eq!((&bare["name"], &bare["sources"], &bare["folder"]), (&json!("No folder"), &json!([]), &Json::Null));
        // No longer shown: its folder let go, its listeners gone.
        proxy.listen("droid", "lead", false);
        assert_eq!(proxy.folders.list_wanted("sp"), None);
        assert!(proxy.published()["listeners"].get("lead").is_none());
        assert!(proxy.showing().contains(&"droid".to_string()), "still shows bare");
    }

    #[test]
    fn past_the_bound_a_listed_agent_keeps_its_live_status() {
        let mut proxy = Plain::default();
        list(&mut proxy, Some(listing()));
        let said = |session: &str, state: &str| json!({ "sessionId": session, "state": state });
        // a2's transcript says working; it was heard idle.
        proxy.heard(&said("a2", "idle"));
        for n in 0..MAX_LIVE + 5 {
            proxy.heard(&said(&format!("chat-{n}"), "idle"));
        }
        assert_eq!(proxy.published()["workstreams"][1]["team"], "idle", "a2's live status kept");
        assert!(proxy.live.len() <= MAX_LIVE);
    }
}
