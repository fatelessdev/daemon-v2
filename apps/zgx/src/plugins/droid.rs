//! A plugin's Droid, lent by proxy ("droid"), as its GitHub is (github.rs):
//! Daemon's engine asks this device's Droid daemon, and the plugin hears only
//! what comes back, shaped here. Nothing of Droid reaches a plugin without
//! the "droid" permission.
//!
//! Wired so far: the device's workstreams (`ListMissionsV2`, a lead and its
//! agents), kept live by the working states Droid's daemon broadcasts to
//! every connection (`WatchDroidWorkingStates`), and listed as the GPUI
//! sidebar's Workstreams section lists them (crates/ui/src/harness/
//! workstreams.rs `rows`, `corner`, `name`; its reading loop in
//! crates/ui/src/shell/workstreams_section.rs). The window holds one watch,
//! whichever plugins want it (bridge.rs), and writes each plugin's
//! `plugin.<id>.droid`: `{ workstreams = [{ id, chat?, title?, agents,
//! state, sessions }] }`, most recently active first.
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
//! Next, not wired yet: `missions` (`ListMissions`), the session state's
//! loops and returned draft, and the session actions (`DroidSessionAction`,
//! `LaunchDroidWorkstream`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use serde_json::{Value as Json, json};

use super::github::Retry;

mod automations;
mod automations_bridge;
mod bridge;
#[cfg(test)]
mod page_tests;
mod session_watch;
mod session_watch_bridge;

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
        // A folder for a form's Working directory: the window's own dialog,
        // for a plugin that may also see your files.
        Some("folder") if !may("files") => Err("This plugin wasn't allowed to choose a folder".into()),
        Some("folder") => Ok(Asked::Folder { title: asked["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Choose a Folder").to_string() }),
        Some(op) => automations::call(op, asked).unwrap_or_else(|| Err(UNKNOWN.into())),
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
    /// The automations read again now, for every page (the list's Refresh).
    Refresh,
    /// A folder chosen in the window's folder dialog (`title` its title),
    /// answered with its path, or null when none was (the edit form's and
    /// the wizard's Working directory; "files" too).
    Folder { title: String },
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
            if !lead && !(device == here && session.is_some()) {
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
        // (Every session on the device is broadcast; a bound on what's kept.
        // A listed one's status is always kept, or its row would go back to
        // what its transcript said; an unlisted one is only remembered so it
        // reads the listing once.)
        if self.live.len() > MAX_LIVE {
            let listed = &self.listed;
            self.live.retain(|s, _| listed.contains(s));
        }
        if !self.listed.contains(session) {
            return if was.is_none() { Heard::Unlisted } else { Heard::Same };
        }
        if was == Some(status) { Heard::Same } else { Heard::Moved }
    }

    /// The stream ended: what it said is stale (the desktop app's
    /// `markBroadcastWorkingStatesStale`). Whether anything was dropped.
    pub fn stale(&mut self) -> bool {
        let had = !self.live.is_empty();
        self.live.clear();
        had
    }

    /// What each plugin's `plugin.<id>.droid` holds: `workstreams` null
    /// until a read has answered; after one that failed with nothing ever
    /// listed, the rows the chats alone give. `automations` null until read
    /// (automations.rs `published`). `sessions` the shown Droid chats'
    /// (session_watch.rs `published`).
    pub fn published(&self) -> Json {
        let rows = self.answered.then(|| self.rows_of(self.listing.as_ref().unwrap_or(&Json::Null)));
        json!({ "workstreams": rows, "automations": self.automations.published(), "sessions": self.sessions.published() })
    }

    /// Every plugin to publish to: those showing the workstreams, the
    /// automations or a chat.
    pub fn showing(&self) -> BTreeSet<&String> {
        self.watching.iter().chain(&self.automations.watching).chain(self.sessions.showing()).collect()
    }

    /// The rows `listing` gives with the chats and live statuses known now.
    pub fn rows_of(&self, listing: &Json) -> Json {
        workstreams(listing, &self.chats, self.here.as_deref(), &self.live)
    }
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
/// says it's untitled), its agents not archived, its corner (`state`), and
/// every session of its team, the lead's first (`sessions`).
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
            "state": corner(&agents, live),
            "sessions": sessions,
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
            "state": "idle",
            "sessions": c.session.as_slice(),
        });
        rows.push((c.at, Some(c.id.as_str()), row));
    }
    // (Stable: rows as recent as each other keep the listing's order.)
    rows.sort_by(|a, b| b.0.cmp(&a.0));
    Json::Array(rows.into_iter().map(|(_, _, row)| row).collect())
}

/// A row's name, as the section's `name`: its chat's title, else the
/// listing's, trimmed; none when that's empty (the page draws Zeron's
/// untitled "New session").
fn name(chat: Option<&str>, listing: Option<&str>) -> Option<String> {
    chat.or(listing).map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

/// What a row's corner says its team most needs, as the section's `corner`
/// (the roster's order, `rLo`), over its agents not archived: a question
/// waiting on you, else an approval (a permission request, or waiting on
/// you), else an agent at work, else nothing. The lead's own state is not
/// looked at. Each agent's status is its live one when heard, else its
/// transcript's (`MissionV2AgentStatus`, snake_case on the wire).
fn corner(agents: &[&Json], live: &HashMap<String, &'static str>) -> &'static str {
    fn status<'a>(a: &'a Json, live: &HashMap<String, &'static str>) -> &'a str {
        match a["sessionId"].as_str().and_then(|s| live.get(s)) {
            Some(heard) => heard,
            None => a["status"].as_str().unwrap_or("idle"),
        }
    }
    let count = |a: &Json, k: &str| a[k].as_u64().unwrap_or(0);
    if agents.iter().any(|a| count(a, "pendingQuestions") > 0) {
        "question"
    } else if agents.iter().any(|a| count(a, "pendingPermissions") > 0 || status(a, live) == "waiting_on_you") {
        "approval"
    } else if agents.iter().any(|a| status(a, live) == "working") {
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
            { "sessionId": "lead-b", "title": "  ", "updatedAt": "2026-11-04T00:00:00.500Z", "agents": [{ "sessionId": "b1", "status": "idle" }] },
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
        assert_eq!(rows[1], json!({ "id": "lead-a", "chat": null, "title": "Ship the parser", "agents": 2, "state": "working", "sessions": ["lead-a", "a1", "a2", "a3"] }));
        // A blank title is no name: the page says it's untitled.
        assert_eq!(rows[0]["title"], Json::Null);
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
        assert_eq!(rows[0], json!({ "id": "c-new", "chat": "c-new", "title": "Billing cleanup", "agents": 0, "state": "idle", "sessions": [] }));
        assert_eq!(rows[2]["chat"], "c-a");
        // Nothing listed (the read failed): the chats alone.
        // (c-a by its session, which it has.)
        assert_eq!(ids(&super::tests::rows(&Json::Null, &chats)), ["c-new", "far-lead", "lead-a"]);
    }

    #[test]
    fn the_corner_follows_the_rosters_order_over_agents_alone() {
        let state = |agents: Json, live: &[(&str, &'static str)]| {
            let listing = json!([{ "sessionId": "l", "agents": agents }]);
            let live = live.iter().map(|(s, v)| (s.to_string(), *v)).collect();
            workstreams(&listing, &[], None, &live)[0]["state"].clone()
        };
        let a = |id: &str, status: &str, questions: u32, permissions: u32| {
            json!({ "sessionId": id, "status": status, "pendingQuestions": questions, "pendingPermissions": permissions })
        };
        assert_eq!(state(json!([a("x", "working", 0, 0), a("y", "waiting_on_you", 1, 0)]), &[]), "question");
        assert_eq!(state(json!([a("x", "working", 0, 0), a("y", "idle", 0, 1)]), &[]), "approval");
        assert_eq!(state(json!([a("x", "working", 0, 0), a("y", "waiting_on_you", 0, 0)]), &[]), "approval");
        assert_eq!(state(json!([a("x", "idle", 0, 0), a("y", "working", 0, 0)]), &[]), "working");
        assert_eq!(state(json!([a("x", "idle", 0, 0), a("y", "archived", 1, 1)]), &[]), "idle");
        // A live status wins over the transcript's.
        assert_eq!(state(json!([a("x", "working", 0, 0)]), &[("x", "idle")]), "idle");
        assert_eq!(state(json!([a("x", "idle", 0, 0)]), &[("x", "waiting_on_you")]), "approval");
        // The lead's own state is not looked at.
        assert_eq!(state(json!([a("x", "idle", 0, 0)]), &[("l", "working")]), "idle");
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
        assert_eq!(proxy.published(), json!({ "workstreams": null, "automations": null, "sessions": {} }), "no read answered yet");
        assert_eq!(list(&mut proxy, None), automations::Landed::Done { again: false });
        assert_eq!(ids(&proxy.published()["workstreams"]), ["c-new"]);
        // Listed, then a failed read: what was listed stays.
        list(&mut proxy, Some(listing()));
        list(&mut proxy, None);
        assert_eq!(ids(&proxy.published()["workstreams"]), ["lead-b", "lead-a", "c-new"]);
        // This device not known yet: no chat matched.
        assert!(proxy.chats_read(None, &chats));
        assert_eq!(ids(&proxy.published()["workstreams"]), ["lead-b", "lead-a"]);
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
        assert_eq!(proxy.published()["workstreams"][0]["state"], "working");
        // Another working state is still working.
        assert_eq!(proxy.heard(&said("b1", "executing_tool")), Heard::Same);
        assert_eq!(proxy.heard(&said("lead-b", "idle")), Heard::Moved);
        assert_eq!(proxy.heard(&said("someone-new", "thinking")), Heard::Unlisted);
        assert_eq!(proxy.heard(&said("someone-new", "idle")), Heard::Same, "listed again once, not on each change");
        assert_eq!(proxy.heard(&json!({ "nonsense": true })), Heard::Same);
        // The stream ended: back to what the transcripts say.
        assert!(proxy.stale());
        assert_eq!(proxy.published()["workstreams"][0]["state"], "idle");
        assert!(!proxy.stale(), "nothing left to drop");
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
        assert_eq!(proxy.published()["workstreams"][1]["state"], "idle", "a2's live status kept");
        assert!(proxy.live.len() <= MAX_LIVE);
    }
}
