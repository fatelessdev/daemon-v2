//! A workstream's roster, the Agents tab's rows, decided as the Factory
//! desktop app decides them (renderer-index.js R:864319-864620,
//! R:902080-902300): each agent's status (`rLo` over `wcu`, `Tcu`), the
//! groups and their order (`yYd`), the activity line (`kYd`), the name
//! (R:902240), the "New agent" rows a lead's spawn shows before its agent is
//! listed (`aLo`), and the unread mark (`EZu`), kept in this window's memory.
//! Carried from the GPUI app's crates/ui/src/harness/roster.rs, with
//! findings 5.22's corrections and the user's answers (session 26): only the
//! listing and the pending spawns have rows (Q7); the listing's counts word
//! a wait until the live request arrives (Q8, a deviation row); the unread
//! mark is Factory's, not GPUI's (Q4, deviation 24); no rename (Q3).
//!
//! `Rosters` is what the proxy keeps for the workstreams plugins show a
//! roster of (`droid_watch_roster`): one `WatchMission` on each lead's chat
//! (the lead's mission state and spawns, crates/engine/src/droid_roster.rs),
//! tried again every `AGAIN`, the broadcast working states, the marks. The
//! search and the Idle window are the plugin's (one
//! comparison each). Pure: roster_bridge.rs spawns and publishes.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value as Json, json};
use zeron_proto::mission::{MissionSnapshot, MissionV2Agent, MissionV2AgentStatus, WorkstreamPullRequest};
use zeron_proto::droid_session::AttentionRequest;

/// The engine's call behind a lead's live state.
pub const MISSION: &str = "WatchMission";

/// How long an ended or failed `WatchMission` waits before it's tried
/// again: exponential backoff (2s up to 5m), reset on frame or reconnect.
pub type Again = crate::plugins::github::Retry;

/// How often the listing is read while a roster shows (`M4e`, R:738252: the
/// agents query's `refetchInterval`).
pub const PACE: Duration = Duration::from_secs(15);

/// How long a returned spawn shows before its agent is listed (`r8o`,
/// R:738266).
const SPAWN_GRACE_MS: i64 = 60_000;

/// The roster's groups, in the app's order (`Gxd`, R:738278).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Status {
    WaitingOnYou,
    Working,
    Idle,
    Archived,
}

impl Status {
    pub const ORDER: [Status; 4] = [Status::WaitingOnYou, Status::Working, Status::Idle, Status::Archived];

    /// As published (the plugin words it, `missionV2Agents.group.*`).
    pub fn key(self) -> &'static str {
        match self {
            Status::WaitingOnYou => "waiting_on_you",
            Status::Working => "working",
            Status::Idle => "idle",
            Status::Archived => "archived",
        }
    }
}

/// A session's working state as Droid's daemon last broadcast it
/// (`WorkingStateBroadcast`), current since the stream last opened
/// (`getBroadcastWorkingState` while `isCurrent`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Live {
    pub state: String,
    pub changed_at_ms: i64,
}

/// One of the lead's `SpawnAgent` calls, as the engine reads it from the
/// lead's doc (`CYd`, crates/engine/src/droid_roster.rs).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spawn {
    pub tool_use_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub called_at_ms: i64,
    #[serde(default)]
    pub settled: bool,
    #[serde(default)]
    pub failed: bool,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// One roster row.
#[derive(Debug, Clone, PartialEq)]
pub struct Agent {
    /// Its session; a pending spawn's tool call id until it has one.
    pub session: String,
    pub name: String,
    pub status: Status,
    /// The live request it waits on, worded (`gYd`'s `summary`).
    pub attention: Option<String>,
    /// Since when it has waited on that request (`attention.sinceMs`).
    pub attention_since_ms: Option<i64>,
    /// Daemon (Q8): what the listing's counts say it waits on, until the
    /// live request arrives.
    pub listed_wait: Option<String>,
    /// Its state is live (`statusSource === Live`), not the listing's.
    pub live: bool,
    /// When its state last changed (`stateChangedAtMs`), Unix ms.
    pub since: i64,
    /// Its place in the lead's spawn order (`spawnIndex`).
    pub order: usize,
    pub unread: bool,
    /// A spawn not listed yet (`pendingSpawn`): `true` while in flight.
    pub pending: Option<bool>,
    /// Its newest pull request: its url and badge (`giu`, `miu`).
    pub pr: Option<(String, String)>,
    /// What it's doing now (`latestActivity`).
    pub step: Option<String>,
    /// The doc it asked you to look at, when that is what it waits on
    /// (`attention.request`, `vXn` R28:380143).
    pub request: Option<AttentionRequest>,
}

/// What the roster reads.
pub struct Inputs<'a> {
    /// The workstream's listed agents, in listing order (`pYd`).
    pub listed: &'a [MissionV2Agent],
    /// The lead's mission state, as its run relays its agents.
    pub snapshot: Option<&'a MissionSnapshot>,
    pub broadcast: &'a HashMap<String, Live>,
    pub spawns: &'a [Spawn],
    /// The lead's Droid working state isn't idle (`isOrchestratorWorking`,
    /// `iNo` R:883040).
    pub lead_working: bool,
    /// Each session's title as the app last heard it (`pF`): an agent's
    /// chat's.
    pub titles: &'a HashMap<String, String>,
    pub unread: &'a HashSet<String>,
    /// When each spawn was seen to return (`returnedAtMs`, deviation 99).
    pub returned: &'a HashMap<String, i64>,
    /// Each agent's pending doc requests, from its own session
    /// (agent_requests.rs; `J_h` R28:397378).
    pub requests: &'a HashMap<String, Vec<AttentionRequest>>,
    pub now_ms: i64,
}

/// Every listed agent of the workstream, then its pending spawns (`Tcu`,
/// `kcu`). An agent heard live but not listed has no row until the listing
/// has it (Q7: the proxy reads the listing again on sight of one).
pub fn agents(i: &Inputs) -> Vec<Agent> {
    let snapshot = i.snapshot;
    let mut agents: Vec<Agent> = Vec::new();
    for listed in i.listed {
        let session = listed.session_id.as_str();
        if agents.iter().any(|a| a.session == session) {
            continue;
        }
        // Live when the lead relays it or the broadcast is current (`wcu`),
        // the newer of the two when both are.
        let live = newest(snapshot.and_then(|s| s.worker_activity.get(session)).map(|a| (a.state.as_str(), a.changed_at_ms)), i.broadcast.get(session).map(|l| (l.state.as_str(), l.changed_at_ms)));
        // The live request, whatever the source (`gYd` over the app's own
        // pending prompts).
        let attention = snapshot
            .filter(|s| s.agent_attention.contains_key(session))
            .map(|s| s.agent_attention_summary.get(session).cloned().unwrap_or_else(|| "Needs your approval".into()));
        let attention_since_ms = attention.as_ref().and(snapshot.and_then(|s| s.agent_attention_since.get(session).copied()));
        // A doc request counts only when nothing else waits (`Zar` sorts
        // them after permissions and questions), the oldest first; its
        // line the note's first line (`vXn`).
        let request = attention.is_none().then(|| doc_request(i.requests.get(session).map_or(&[], Vec::as_slice))).flatten();
        let (attention, attention_since_ms) = match &request {
            Some(r) => (Some(r.note.split('\n').next().unwrap_or(&r.note).to_owned()), Some(r.requested_at)),
            None => (attention, attention_since_ms),
        };
        let waiting_listed = listed.pending_questions > 0 || listed.pending_permissions > 0 || listed.status == MissionV2AgentStatus::WaitingOnYou;
        // `rLo` (R:864378): the listing's state counts only when not live.
        let status = match live {
            _ if attention.is_some() => Status::WaitingOnYou,
            Some(("waiting_for_tool_confirmation", _)) => Status::WaitingOnYou,
            Some(("idle", _)) => Status::Idle,
            Some(_) => Status::Working,
            None if waiting_listed && listed.status != MissionV2AgentStatus::Idle => Status::WaitingOnYou,
            None if listed.status == MissionV2AgentStatus::Working => Status::Working,
            None => Status::Idle,
        };
        // Archived only once it would read Idle (R:902231).
        let status = if status == Status::Idle && listed.status == MissionV2AgentStatus::Archived { Status::Archived } else { status };
        let updated_ms = listed.updated_at.as_deref().and_then(epoch_ms);
        let since = attention_since_ms.or(live.map(|(_, at)| at)).or(updated_ms).unwrap_or_default();
        agents.push(Agent {
            session: session.to_owned(),
            name: name(i.titles.get(session).map(String::as_str), listed.title.as_deref(), session),
            status,
            listed_wait: (status == Status::WaitingOnYou && attention.is_none())
                .then(|| listed_wait(listed.pending_questions, listed.pending_permissions))
                .flatten(),
            attention,
            attention_since_ms,
            live: live.is_some(),
            since,
            order: agents.len(),
            unread: i.unread.contains(session),
            pending: None,
            pr: pull_request_badge(&listed.pull_requests),
            step: snapshot.and_then(|s| s.worker_step.get(session).cloned()),
            request,
        });
    }
    let pending = pending_spawns(i, &agents);
    agents.extend(pending);
    agents
}

/// The doc request an agent waits on: its oldest (`Zar`'s `sinceMs`
/// order, a stable sort).
fn doc_request(requests: &[AttentionRequest]) -> Option<AttentionRequest> {
    requests.iter().min_by_key(|r| r.requested_at).cloned()
}

fn newest<'a>(a: Option<(&'a str, i64)>, b: Option<(&'a str, i64)>) -> Option<(&'a str, i64)> {
    match (a, b) {
        (Some(a), Some(b)) => Some(if b.1 > a.1 { b } else { a }),
        (a, b) => a.or(b),
    }
}

/// An agent's name (R:902240-902246): its title as the app last heard it,
/// else the listing's, trimmed, else `missionV2Agents.fallbackAgentName`.
pub fn name(heard: Option<&str>, listed: Option<&str>, session: &str) -> String {
    [heard, listed]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|t| !t.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| fallback_name(session))
}

/// `missionV2Agents.fallbackAgentName`: "Agent {first 8 of the id}".
pub fn fallback_name(session: &str) -> String {
    format!("Agent {}", session.chars().take(8).collect::<String>())
}

/// Daemon (Q8): the listing's counts worded as Factory words the live
/// request (`missionV2Agents.needsYourApproval`, `hasQuestions`).
fn listed_wait(questions: u32, permissions: u32) -> Option<String> {
    match (permissions, questions) {
        (p, _) if p > 0 => Some("Needs your approval".into()),
        (_, 1) => Some("Has 1 question for you".into()),
        (_, q) if q > 1 => Some(format!("Has {q} questions for you")),
        _ => None,
    }
}

/// An agent's newest pull request, and its badge: `#12`, or `#12 +2` when it
/// has more (`giu`, `miu`, R:884139-884146).
fn pull_request_badge(prs: &[WorkstreamPullRequest]) -> Option<(String, String)> {
    let newest = prs.iter().max_by_key(|pr| pr.recorded_at_ms)?;
    let extra = prs.len() - 1;
    let label = if extra > 0 { format!("#{} +{extra}", newest.number) } else { format!("#{}", newest.number) };
    Some((newest.url.clone(), label))
}

/// The spawns seen to return since the last look (`returnedAtMs`): a spawn
/// seen in flight and now settled is stamped `now_ms`, once. One first seen
/// already settled has no return time and counts from its call (`??
/// calledAtMs`, R:864477; deviation 99).
pub fn stamp_returned(was: &[Spawn], now: &[Spawn], returned: &mut HashMap<String, i64>, now_ms: i64) {
    for s in now.iter().filter(|s| s.settled) {
        if was.iter().any(|w| w.tool_use_id == s.tool_use_id && !w.settled) {
            returned.entry(s.tool_use_id.clone()).or_insert(now_ms);
        }
    }
}

/// The lead's spawns whose agent isn't listed (`aLo`, R:864461): one in
/// flight while the lead works and has given it a title; one returned until
/// its agent is listed, a minute at most; a failed one, never.
fn pending_spawns(i: &Inputs, agents: &[Agent]) -> Vec<Agent> {
    let mut rows: Vec<Agent> = Vec::new();
    for s in i.spawns {
        if s.failed {
            continue;
        }
        let in_flight = !s.settled;
        if in_flight && (!i.lead_working || s.title.is_empty()) {
            continue;
        }
        if let Some(session) = &s.session_id {
            let at = i.returned.get(&s.tool_use_id).copied().unwrap_or(s.called_at_ms);
            if agents.iter().any(|a| &a.session == session) || i.now_ms - at > SPAWN_GRACE_MS {
                continue;
            }
        }
        let session = s.session_id.clone().unwrap_or_else(|| s.tool_use_id.clone());
        if rows.iter().any(|r| r.session == session) {
            continue;
        }
        rows.push(Agent {
            session,
            name: if s.title.is_empty() { "New agent".into() } else { s.title.clone() },
            status: Status::Working,
            attention: None,
            attention_since_ms: None,
            listed_wait: None,
            live: false,
            since: s.called_at_ms,
            order: agents.len() + rows.len(),
            unread: false,
            pending: Some(in_flight),
            pr: None,
            step: None,
            request: None,
        });
    }
    rows
}

/// The roster in its groups' order, each sorted as the app sorts it
/// (`yYd`, R:864400): Working by name (`vYd`), the rest newest change first,
/// then spawn order (`mYd`).
pub fn sorted(mut agents: Vec<Agent>) -> Vec<Agent> {
    agents.sort_by(|a, b| {
        a.status.cmp(&b.status).then_with(|| {
            if a.status == Status::Working {
                by_name(&a.name, &b.name).then_with(|| a.session.cmp(&b.session))
            } else {
                b.since.cmp(&a.since).then(a.order.cmp(&b.order))
            }
        })
    });
    agents
}

/// `Intl.Collator(numeric, sensitivity: base)`: case-blind, numbers by value.
fn by_name(a: &str, b: &str) -> std::cmp::Ordering {
    fn chunks(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in s.chars() {
            let digit = c.is_ascii_digit();
            match out.last_mut() {
                Some((d, chunk)) if *d == digit => chunk.push(c),
                _ => out.push((digit, c.to_string())),
            }
        }
        out
    }
    let (a, b) = (chunks(&a.to_lowercase()), chunks(&b.to_lowercase()));
    for (x, y) in a.iter().zip(&b) {
        let order = match (x, y) {
            ((true, x), (true, y)) => {
                let (x, y) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                x.len().cmp(&y.len()).then_with(|| x.cmp(y))
            }
            ((_, x), (_, y)) => x.cmp(y),
        };
        if order.is_ne() {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

/// A row's activity line and whether it shimmers (`kYd` over `TYd`,
/// R:864571-864605): "Starting" for a spawn in flight; else the request it
/// waits on (Q8: the listing's counts until it arrives); else, while it
/// works, its latest step or "Working"; nothing when idle.
pub fn line(a: &Agent) -> Option<(String, bool)> {
    if a.pending == Some(true) {
        return Some(("Starting".into(), true));
    }
    if let Some(wait) = a.attention.as_ref().or(a.listed_wait.as_ref()) {
        return Some((wait.clone(), false));
    }
    (a.status == Status::Working).then(|| (a.step.clone().unwrap_or_else(|| "Working".into()), true))
}

/// A row as published.
pub fn row(a: &Agent) -> Json {
    let (line, shimmer) = line(a).map_or((None, false), |(l, s)| (Some(l), s));
    let mut row = json!({
        "session": a.session,
        "name": a.name,
        "status": a.status.key(),
        "line": line,
        "shimmer": shimmer,
        "since": a.since,
        "unread": a.unread,
        "pending": a.pending.is_some(),
        "order": a.order,
    });
    if let Some((url, label)) = &a.pr {
        row["pr"] = json!({ "url": url, "label": label });
    }
    row
}

fn epoch_ms(rfc3339: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(rfc3339).ok().map(|t| t.timestamp_millis())
}

/// One `WatchMission` to start: workstream `workstream`'s, try `ticket`, on
/// the lead's chat `chat`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Try {
    pub workstream: String,
    pub chat: String,
    pub ticket: u64,
}

impl Try {
    /// `WatchMission`'s params, asking for the lead's spawns too.
    pub fn params(&self) -> Json {
        json!({ "chatId": self.chat, "roster": true })
    }
}

/// What a change asks of the bridge: the watches to start and those to let
/// go (dropped with no borrow held).
#[derive(Debug)]
pub struct Watches<W> {
    pub tries: Vec<Try>,
    pub let_go: Vec<W>,
}

impl<W> Default for Watches<W> {
    fn default() -> Self {
        Self { tries: Vec::new(), let_go: Vec::new() }
    }
}

/// A workstream whose roster plugins show.
struct Shown<W> {
    plugins: BTreeSet<String>,
    /// The lead's chat its watch is on, once known.
    chat: Option<String>,
    watch: Option<W>,
    ticket: Option<u64>,
    mission: Option<MissionSnapshot>,
    spawns: Vec<Spawn>,
    again: Again,
}

/// The rosters plugins show, and what every roster reads: the broadcast
/// working states, the unread marks, when spawns returned.
pub struct Rosters<W> {
    shown: BTreeMap<String, Shown<W>>,
    tickets: u64,
    /// Every session's broadcast state since the stream last opened.
    pub broadcast: HashMap<String, Live>,
    /// Agents marked unread, for this window's life (`VD`; Factory keeps
    /// the set in memory, M:48925-49000).
    unread: HashSet<String>,
    /// Agents last seen waiting on you, to mark a new wait.
    waiting: HashSet<String>,
    returned: HashMap<String, i64>,
    /// Sessions a frame named that the listing didn't have: read once.
    unlisted: HashSet<String>,
    /// The window is at the front (`document.hasFocus()`, `PHo`).
    pub focused: bool,
    /// Chats waiting on the person's answer (the sidebar's "input").
    pub asking: HashSet<String>,
}

impl<W> Default for Rosters<W> {
    fn default() -> Self {
        Self {
            shown: BTreeMap::new(),
            tickets: 0,
            broadcast: HashMap::new(),
            unread: HashSet::new(),
            waiting: HashSet::new(),
            returned: HashMap::new(),
            unlisted: HashSet::new(),
            focused: true,
            asking: HashSet::new(),
        }
    }
}

/// What a frame of a lead's `WatchMission` did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Heard {
    /// What's published moved.
    pub moved: bool,
    /// It named an agent the listing doesn't have: read the listing again
    /// (Q7, as an activation refetches, R:904112-904175).
    pub read: bool,
}

impl<W> Rosters<W> {
    /// Whether any roster shows: the broadcast, the chats and the listing at
    /// `PACE` are held for it.
    pub fn wanted(&self) -> bool {
        !self.shown.is_empty()
    }

    /// The workstreams shown.
    pub fn workstreams(&self) -> impl Iterator<Item = &String> {
        self.shown.keys()
    }

    /// Every plugin showing a roster.
    pub fn showing(&self) -> impl Iterator<Item = &String> {
        self.shown.values().flat_map(|s| &s.plugins)
    }

    fn try_for(&mut self, workstream: &str) -> Option<Try> {
        self.tickets += 1;
        let ticket = self.tickets;
        let s = self.shown.get_mut(workstream)?;
        let chat = s.chat.clone()?;
        s.ticket = Some(ticket);
        Some(Try { workstream: workstream.to_string(), chat, ticket })
    }

    /// Plugin `plugin` showing workstream `workstream`'s roster (`on`) or no
    /// longer, its lead's chat `chat` as the window knows it now. The first
    /// to show it watches the lead's chat; the last to go lets it go.
    pub fn show(&mut self, plugin: &str, workstream: &str, on: bool, chat: Option<&str>) -> Watches<W> {
        let mut out = Watches::default();
        if on {
            let new = !self.shown.contains_key(workstream);
            let s = self.shown.entry(workstream.to_string()).or_insert_with(|| Shown {
                plugins: BTreeSet::new(),
                chat: chat.map(str::to_string),
                watch: None,
                ticket: None,
                mission: None,
                spawns: Vec::new(),
                again: Again::new(),
            });
            s.plugins.insert(plugin.to_string());
            if new {
                out.tries.extend(self.try_for(workstream));
            }
            return out;
        }
        let Some(s) = self.shown.get_mut(workstream) else { return out };
        s.plugins.remove(plugin);
        if s.plugins.is_empty() {
            let s = self.shown.remove(workstream).expect("held");
            out.let_go.extend(s.watch);
        }
        out
    }

    /// The window's chats read again: a shown workstream whose lead's chat
    /// is now another (or now known) watches it instead.
    pub fn chats_read(&mut self, chat_of: impl Fn(&str) -> Option<String>) -> Watches<W> {
        let mut out = Watches::default();
        let moved: Vec<String> = self.shown.iter().filter(|(w, s)| s.chat != chat_of(w)).map(|(w, _)| w.clone()).collect();
        for w in moved {
            let s = self.shown.get_mut(&w).expect("listed");
            s.chat = chat_of(&w);
            s.ticket = None;
            s.mission = None;
            s.spawns.clear();
            s.again.heard();
            out.let_go.extend(s.watch.take());
            out.tries.extend(self.try_for(&w));
        }
        out
    }

    /// Try `ticket`'s watch started: held, or handed back to be dropped.
    pub fn started(&mut self, workstream: &str, ticket: u64, watch: W) -> Option<W> {
        match self.shown.get_mut(workstream) {
            Some(s) if s.ticket == Some(ticket) => {
                s.watch = Some(watch);
                None
            }
            _ => Some(watch),
        }
    }

    /// A frame of try `ticket` (`{ mission, spawns }`), with every session
    /// the listing has (`listed`) and the time now.
    pub fn heard(&mut self, workstream: &str, ticket: u64, frame: &Json, listed: &HashSet<String>, now_ms: i64) -> Heard {
        let Some(s) = self.shown.get_mut(workstream).filter(|s| s.ticket == Some(ticket)) else { return Heard::default() };
        s.again.heard();
        let mission: Option<MissionSnapshot> = serde_json::from_value(frame["mission"].clone()).ok().flatten();
        let spawns: Vec<Spawn> = serde_json::from_value(frame["spawns"].clone()).unwrap_or_default();
        stamp_returned(&s.spawns, &spawns, &mut self.returned, now_ms);
        let moved = s.mission != mission || s.spawns != spawns;
        // (Agents it names that the listing doesn't have yet.)
        let named: Vec<String> = mission
            .iter()
            .flat_map(|m| m.worker_activity.keys().chain(m.agent_attention.keys()))
            .chain(spawns.iter().filter_map(|s| s.session_id.as_ref()))
            .filter(|s| !listed.contains(*s))
            .cloned()
            .collect();
        s.mission = mission;
        s.spawns = spawns;
        let mut read = false;
        for session in named {
            read |= self.unlisted.insert(session);
        }
        Heard { moved, read }
    }

    /// Try `ticket` ended or failed: how long before it's tried again (still
    /// shown, the same try), and the ended watch to drop. What it said stays
    /// until the next try's first frame.
    pub fn ended(&mut self, workstream: &str, ticket: u64) -> (Option<Duration>, Option<W>) {
        match self.shown.get_mut(workstream) {
            Some(s) if s.ticket == Some(ticket) => (Some(s.again.ended()), s.watch.take()),
            _ => (None, None),
        }
    }

    /// The engine reconnected: reset backoff, drop old watches, advance
    /// tickets, and emit immediate retries for every shown roster with a chat.
    pub fn reconnect(&mut self) -> Watches<W> {
        let mut out = Watches::default();
        let keys: Vec<String> = self.shown.keys().cloned().collect();
        for workstream in keys {
            let s = self.shown.get_mut(&workstream).expect("listed");
            s.again.heard();
            out.let_go.extend(s.watch.take());
            if s.chat.is_some() {
                out.tries.extend(self.try_for(&workstream));
            }
        }
        out
    }

    /// `AGAIN` passed after try `ticket` ended: the next try, unless the
    /// roster went or a newer try is on its way.
    pub fn again(&mut self, workstream: &str, ticket: u64) -> Option<Try> {
        let s = self.shown.get(workstream)?;
        if s.ticket != Some(ticket) || s.watch.is_some() {
            return None;
        }
        self.try_for(workstream)
    }

    /// A broadcast (`{ sessionId, state, changedAtMs }`): whether it moved.
    pub fn heard_state(&mut self, session: &str, state: &str, changed_at_ms: i64) -> bool {
        let live = Live { state: state.to_string(), changed_at_ms };
        self.broadcast.insert(session.to_string(), live.clone()) != Some(live)
    }

    /// The lead's mission state and spawns as last heard.
    pub fn lead(&self, workstream: &str) -> (Option<&MissionSnapshot>, &[Spawn]) {
        match self.shown.get(workstream) {
            Some(s) => (s.mission.as_ref(), &s.spawns),
            None => (None, &[]),
        }
    }

    pub fn unread(&self) -> &HashSet<String> {
        &self.unread
    }

    pub fn returned(&self) -> &HashMap<String, i64> {
        &self.returned
    }

    /// The unread marks, as Factory keeps them (`EZu` R:1052869, its caller
    /// R:1058797-1058814; `PHo` R:1052862): an agent that comes to wait on
    /// you while its chat isn't on show in the window at the front is
    /// marked (an agent finishing isn't: it has a parent); one on show there
    /// is cleared (`YLo`, R:873590-873607). A mark stays after the wait
    /// ends, until opened or seen. `visible`: whether a session's chat is on
    /// show. Whether a mark moved.
    pub fn settle(&mut self, agents: &[Agent], visible: impl Fn(&str) -> bool) -> bool {
        let mut moved = false;
        for a in agents.iter().filter(|a| a.pending.is_none()) {
            let waits = a.status == Status::WaitingOnYou;
            // (A first sighting already waiting is a wait it came to unseen.)
            let new_wait = waits && !self.waiting.contains(&a.session);
            if waits {
                self.waiting.insert(a.session.clone());
            } else {
                self.waiting.remove(&a.session);
            }
            if self.focused && visible(&a.session) {
                moved |= self.unread.remove(&a.session);
            } else if new_wait {
                moved |= self.unread.insert(a.session.clone());
            }
        }
        moved
    }

    /// Agent `session` opened from the roster: its mark cleared (R:904482).
    pub fn open(&mut self, session: &str) -> bool {
        self.unread.remove(session)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn listed(session: &str, title: &str, status: MissionV2AgentStatus, updated: &str) -> MissionV2Agent {
        MissionV2Agent {
            session_id: session.into(),
            title: Some(title.into()),
            status,
            updated_at: Some(updated.into()),
            last_text: None,
            pending_questions: 0,
            pending_permissions: 0,
            pull_requests: Vec::new(),
        }
    }

    struct World {
        listed: Vec<MissionV2Agent>,
        snapshot: MissionSnapshot,
        broadcast: HashMap<String, Live>,
        spawns: Vec<Spawn>,
        lead_working: bool,
        titles: HashMap<String, String>,
        returned: HashMap<String, i64>,
        now_ms: i64,
    }

    impl World {
        fn new(listed: Vec<MissionV2Agent>) -> Self {
            Self {
                listed,
                snapshot: MissionSnapshot::default(),
                broadcast: HashMap::new(),
                spawns: Vec::new(),
                lead_working: false,
                titles: HashMap::new(),
                returned: HashMap::new(),
                now_ms: 0,
            }
        }

        fn agents(&self) -> Vec<Agent> {
            agents(&Inputs {
                listed: &self.listed,
                snapshot: Some(&self.snapshot),
                broadcast: &self.broadcast,
                spawns: &self.spawns,
                lead_working: self.lead_working,
                titles: &self.titles,
                unread: &HashSet::new(),
                returned: &self.returned,
                requests: &HashMap::new(),
                now_ms: self.now_ms,
            })
        }
    }

    fn live(state: &str, at: i64) -> Live {
        Live { state: state.into(), changed_at_ms: at }
    }

    /// Each agent's status, line and name, as Factory's `rLo`, `kYd` and
    /// R:902240 decide them, with the user's Q8 line.
    #[test]
    fn status_line_and_name_are_factorys_with_the_listings_wait_worded() {
        let t = "2026-11-03T10:00:00Z";
        let mut asks = listed("asks", "Asks", MissionV2AgentStatus::WaitingOnYou, t);
        asks.pending_questions = 2;
        let mut gap = listed("gap", "Gap", MissionV2AgentStatus::Working, t);
        gap.pending_permissions = 1;
        let mut w = World::new(vec![
            listed("busy", "Busy", MissionV2AgentStatus::Archived, t),
            listed("done", "  ", MissionV2AgentStatus::Archived, t),
            listed("stale", "Stale", MissionV2AgentStatus::Working, t),
            asks,
            gap,
            listed("req", "Req", MissionV2AgentStatus::Working, t),
        ]);
        w.broadcast.insert("busy".into(), live("executing_tool", 7));
        // Live says idle: the listing's Working no longer counts (`wcu`).
        w.broadcast.insert("stale".into(), live("idle", 9));
        // Waiting live, the request not here yet: the listing's count words it (Q8).
        w.broadcast.insert("gap".into(), live("waiting_for_tool_confirmation", 11));
        // The live request: its own words and time win over everything.
        w.snapshot.agent_attention.insert("req".into(), zeron_proto::mission::AgentAttention::Permission);
        w.snapshot.agent_attention_summary.insert("req".into(), "Needs approval to run Execute".into());
        w.snapshot.agent_attention_since.insert("req".into(), 42);
        w.titles.insert("busy".into(), " Renamed ".into());
        let all = w.agents();
        let of = |s: &str| all.iter().find(|a| a.session == s).unwrap().clone();
        assert_eq!((of("busy").status, of("busy").name.as_str()), (Status::Working, "Renamed"), "archived but working; its chat's title");
        assert_eq!((of("done").status, of("done").name.as_str()), (Status::Archived, "Agent done"));
        assert_eq!((of("stale").status, of("stale").since), (Status::Idle, 9));
        assert_eq!(line(&of("asks")), Some(("Has 2 questions for you".into(), false)), "not live: the listing's wait");
        assert_eq!((of("gap").status, line(&of("gap"))), (Status::WaitingOnYou, Some(("Needs your approval".into(), false))));
        assert_eq!((of("req").status, of("req").since, line(&of("req"))), (Status::WaitingOnYou, 42, Some(("Needs approval to run Execute".into(), false))));
        assert_eq!(line(&of("busy")), Some(("Working".into(), true)));
        assert_eq!(line(&of("stale")), None, "idle says nothing");
    }

    fn agent(session: String, name: String, status: Status, since: i64, order: usize) -> Agent {
        Agent {
            session,
            name,
            status,
            attention: None,
            attention_since_ms: None,
            listed_wait: None,
            live: false,
            since,
            order,
            unread: false,
            pending: None,
            pr: None,
            step: None,
            request: None,
        }
    }

    fn status() -> impl Strategy<Value = Status> {
        prop_oneof![Just(Status::WaitingOnYou), Just(Status::Working), Just(Status::Idle), Just(Status::Archived)]
    }

    proptest! {
        /// Whatever the team, the rows run in Factory's group order
        /// (`Gxd`), each agent once; Working by name, numbers by value and
        /// case-blind (`vYd`), the others newest change first, then spawn
        /// order (`mYd`).
        #[test]
        fn rows_run_in_factorys_groups_and_sorts(team in prop::collection::vec((status(), "[a-cA-C]{0,2}[0-9]{0,3}", 0i64..5), 0..12)) {
            let agents: Vec<Agent> = team.iter().enumerate().map(|(i, (s, n, at))| agent(format!("s{i}"), n.clone(), *s, *at, i)).collect();
            let out = sorted(agents.clone());
            let mut ids: Vec<_> = out.iter().map(|a| a.session.clone()).collect();
            ids.sort();
            let mut want: Vec<_> = agents.iter().map(|a| a.session.clone()).collect();
            want.sort();
            prop_assert_eq!(ids, want);
            for pair in out.windows(2) {
                let (a, b) = (&pair[0], &pair[1]);
                let at = |s: Status| Status::ORDER.iter().position(|o| *o == s).unwrap();
                prop_assert!(at(a.status) <= at(b.status));
                if a.status == b.status {
                    if a.status == Status::Working {
                        prop_assert!(by_name(&a.name, &b.name).is_le());
                    } else {
                        prop_assert!(a.since > b.since || (a.since == b.since && a.order < b.order));
                    }
                }
            }
        }

        /// The lead's spawns (`aLo`): a failed one never has a row; none
        /// repeats a listed agent or another row; one in flight shows only
        /// while the lead works and has a title; a returned one only within
        /// a minute of its return (`?? calledAtMs`).
        #[test]
        fn a_spawn_shows_as_a_new_agent_only_as_factory_shows_it(
            spawns in prop::collection::vec((any::<bool>(), any::<bool>(), "[a-b]{0,1}", prop::option::of(0u8..4), -100_000i64..100_000, prop::option::of(0i64..100_000)), 0..8),
            working in any::<bool>(),
        ) {
            let mut w = World::new(vec![listed("s0", "Listed", MissionV2AgentStatus::Idle, "2026-11-03T10:00:00Z")]);
            w.lead_working = working;
            w.now_ms = 100_000;
            for (i, (settled, failed, title, session, called, returned)) in spawns.iter().enumerate() {
                let id = format!("t{i}");
                w.spawns.push(Spawn { tool_use_id: id.clone(), title: title.clone(), called_at_ms: *called, settled: *settled, failed: *failed, session_id: session.map(|n| format!("s{n}")) });
                if let Some(at) = returned {
                    w.returned.insert(id, *at);
                }
            }
            let rows = w.agents();
            let mut sessions: Vec<_> = rows.iter().map(|a| a.session.clone()).collect();
            sessions.sort();
            sessions.dedup();
            prop_assert_eq!(sessions.len(), rows.len(), "a session twice");
            for r in rows.iter().filter(|a| a.pending.is_some()) {
                prop_assert_eq!(r.status, Status::Working);
                let shows = |s: &Spawn| {
                    let at = w.returned.get(&s.tool_use_id).copied().unwrap_or(s.called_at_ms);
                    s.session_id.as_ref().unwrap_or(&s.tool_use_id) == &r.session
                        && !s.failed
                        && (s.settled || (working && !s.title.is_empty()))
                        && (s.session_id.is_none() || w.now_ms - at <= SPAWN_GRACE_MS)
                };
                prop_assert!(w.spawns.iter().any(shows), "{} shows against Factory's rule", r.session);
            }
        }
    }

    #[test]
    fn names_sort_numerically_and_without_case() {
        assert!(by_name("agent 9", "Agent 10").is_lt());
        assert!(by_name("Beta", "alpha").is_gt());
    }

    /// Factory's unread mark (Q4): lit when an agent comes to wait while its
    /// chat isn't on show in the window at the front, kept after the wait
    /// ends, cleared by opening it or seeing it there; never for finishing.
    #[test]
    fn the_unread_mark_is_factorys() {
        let mut r: Rosters<()> = Rosters::default();
        let a = |status| vec![agent("a".into(), "A".into(), status, 0, 0)];
        let hidden = |_: &str| false;
        let shown = |s: &str| s == "a";
        assert!(!r.settle(&a(Status::Working), hidden));
        assert!(!r.settle(&a(Status::Idle), hidden), "finishing doesn't mark");
        assert!(r.settle(&a(Status::WaitingOnYou), hidden), "it came to wait, unseen");
        assert!(r.unread().contains("a"));
        assert!(!r.settle(&a(Status::Idle), hidden));
        assert!(r.unread().contains("a"), "kept after the wait ends");
        assert!(r.settle(&a(Status::Idle), shown), "seen");
        assert!(r.settle(&a(Status::WaitingOnYou), hidden));
        assert!(r.open("a"), "opened from the roster");
        assert!(!r.settle(&a(Status::WaitingOnYou), hidden), "the same wait doesn't mark again");
        // On show, but the window isn't at the front: marked.
        r.settle(&a(Status::Working), hidden);
        r.focused = false;
        assert!(r.settle(&a(Status::WaitingOnYou), shown));
        // A first sighting already waiting is a wait it came to unseen.
        let mut fresh: Rosters<()> = Rosters::default();
        assert!(fresh.settle(&a(Status::WaitingOnYou), hidden));
        // A pending spawn is never marked.
        let mut spawn = a(Status::WaitingOnYou);
        spawn[0].pending = Some(false);
        let mut other: Rosters<()> = Rosters::default();
        assert!(!other.settle(&spawn, hidden));
    }

    #[test]
    fn ended_backs_off_exponentially_and_reconnect_resets() {
        let mut r: Rosters<&'static str> = Rosters::default();
        let w = r.show("droid", "ws-1", true, Some("lead-chat"));
        assert_eq!(w.tries.len(), 1);
        let mut ticket = w.tries[0].ticket;
        assert_eq!(r.started("ws-1", ticket, "w1"), None);

        let mut waits = Vec::new();
        for _ in 0..9 {
            let (wait, _) = r.ended("ws-1", ticket);
            waits.push(wait.unwrap().as_secs());
            ticket = r.again("ws-1", ticket).expect("retry").ticket;
        }
        assert_eq!(&waits[..4], &[2, 4, 8, 16]);
        assert_eq!(*waits.last().unwrap(), 300, "capped at 5 minutes");

        // Reconnect resets backoff to 2s and emits immediate Try.
        let re = r.reconnect();
        assert_eq!(re.tries.len(), 1);
        assert!(re.tries[0].ticket > ticket);
        assert_eq!(r.again("ws-1", ticket), None);
        assert_eq!(r.ended("ws-1", re.tries[0].ticket).0, Some(Duration::from_secs(2)));
    }
}
