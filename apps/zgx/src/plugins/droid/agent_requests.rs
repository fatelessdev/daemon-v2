//! The docs a workstream's agents asked the person to look at (Droid's
//! `RequestAttention`), for their lead's roster and attention card, as the
//! Factory desktop app (1.28.0) reads them: from **each agent's own
//! session** (`J_h` R28:397378 builds every roster agent's `attention` from
//! that agent's session's `attentionRequests`; Droid delivers them only per
//! session, on its load and in `attention_requests_changed`).
//!
//! - One `WatchDroidSession` (session_watch.rs `WATCH`) for each listed agent
//!   of a shown roster, on its lead's device; let go once no shown roster
//!   lists it; one that ends tried again as a chat's session watch is
//!   (`Again`), what it last said kept through the end.
//! - `of(agent)`: its pending requests, as last heard.
//! - `clears`: what Open file and Dismiss clear (`Fas`, R28:396676): Dismiss
//!   one request of one agent; Open every pending request with that path in
//!   the lead's session and each agent's (`agentSessionIds` = the lead, then
//!   the roster's agents, R28:409015).
//!
//! Pure: the bridge spawns, calls and publishes (roster_bridge.rs).

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use serde_json::{Value as Json, json};
use zeron_proto::droid_session::AttentionRequest;

use super::session_watch::{Again, Target};

/// One agent session watched: where, the watch (`W`) and the try it is,
/// and the requests it last sent.
struct Watched<W> {
    target: Target,
    watch: Option<W>,
    ticket: u64,
    requests: Vec<AttentionRequest>,
    again: Again,
}

/// The agents' sessions watched for their requests.
pub struct AgentRequests<W> {
    watched: BTreeMap<String, Watched<W>>,
    tickets: u64,
}

impl<W> Default for AgentRequests<W> {
    fn default() -> Self {
        Self { watched: BTreeMap::new(), tickets: 0 }
    }
}

/// One watch to start: agent `session`'s, try `ticket`, at `target`.
#[derive(Debug, Clone, PartialEq)]
pub struct Try {
    pub session: String,
    pub ticket: u64,
    pub target: Target,
}

/// The watches a change starts, and those it lets go (dropped with no
/// borrow held).
#[derive(Debug)]
pub struct Moved<W> {
    pub tries: Vec<Try>,
    pub let_go: Vec<W>,
    /// Requests went with an agent no roster lists: what's published moved.
    pub publish: bool,
}

/// What Open file or Dismiss asks to clear.
#[derive(Debug, Clone, PartialEq)]
pub enum Clear {
    /// Dismiss: agent `session`'s request `request`.
    One { session: String, request: String },
    /// Open file: every pending request with this path.
    Path(String),
}

impl<W> AgentRequests<W> {
    /// The agents the shown rosters list, each at its lead's device: new
    /// ones watched, moved ones watched again where they are, the rest let
    /// go.
    pub fn want(&mut self, wanted: BTreeMap<String, Target>) -> Moved<W> {
        let mut moved = Moved { tries: Vec::new(), let_go: Vec::new(), publish: false };
        let gone: Vec<String> = self.watched.keys().filter(|s| !wanted.contains_key(*s)).cloned().collect();
        for session in gone {
            if let Some(w) = self.watched.remove(&session) {
                moved.publish |= !w.requests.is_empty();
                moved.let_go.extend(w.watch);
            }
        }
        for (session, target) in wanted {
            if self.watched.get(&session).is_some_and(|w| w.target == target) {
                continue;
            }
            self.tickets += 1;
            let ticket = self.tickets;
            let was = self.watched.insert(
                session.clone(),
                Watched { target: target.clone(), watch: None, ticket, requests: Vec::new(), again: Again::new() },
            );
            if let Some(was) = was {
                moved.publish |= !was.requests.is_empty();
                moved.let_go.extend(was.watch);
            }
            moved.tries.push(Try { session, ticket, target });
        }
        moved
    }

    /// Try `ticket`'s watch started: held, or handed back when it's no
    /// longer wanted.
    pub fn started(&mut self, session: &str, ticket: u64, watch: W) -> Option<W> {
        match self.watched.get_mut(session) {
            Some(w) if w.ticket == ticket => {
                w.watch = Some(watch);
                None
            }
            _ => Some(watch),
        }
    }

    /// A frame of try `ticket`'s watch (a `DroidSessionState`): whether the
    /// agent's requests moved. Unreadable entries are skipped
    /// (`AttentionRequest::list`, Droid's `readableListSchema`).
    pub fn heard(&mut self, session: &str, ticket: u64, frame: &Json) -> bool {
        let Some(w) = self.watched.get_mut(session).filter(|w| w.ticket == ticket) else { return false };
        if !frame.is_object() {
            return false;
        }
        w.again.heard();
        let requests = AttentionRequest::list(&frame["attentionRequests"]);
        let moved = requests != w.requests;
        w.requests = requests;
        moved
    }

    /// Try `ticket` failed or ended: how long before it's tried again, none
    /// if it's no longer wanted; the ended watch handed back.
    pub fn ended(&mut self, session: &str, ticket: u64) -> (Option<Duration>, Option<W>) {
        match self.watched.get_mut(session) {
            Some(w) if w.ticket == ticket => (Some(w.again.ended()), w.watch.take()),
            _ => (None, None),
        }
    }

    /// The engine reconnected: wake every watched agent with no live watch,
    /// resetting its backoff and bumping its ticket so sleeping timers no-op.
    pub fn reconnect(&mut self) -> Vec<Try> {
        let mut tries = Vec::new();
        for (session, w) in &mut self.watched {
            if w.watch.is_some() {
                continue;
            }
            w.again.heard();
            self.tickets += 1;
            w.ticket = self.tickets;
            tries.push(Try { session: session.clone(), ticket: w.ticket, target: w.target.clone() });
        }
        tries
    }

    /// The wait after try `ticket` ended passed: the next try, unless the
    /// agent went or a newer try is on its way.
    pub fn again(&mut self, session: &str, ticket: u64) -> Option<Try> {
        let w = self.watched.get_mut(session)?;
        if w.ticket != ticket || w.watch.is_some() {
            return None;
        }
        self.tickets += 1;
        w.ticket = self.tickets;
        Some(Try { session: session.to_string(), ticket: w.ticket, target: w.target.clone() })
    }

    /// Agent `session`'s pending requests, as last heard.
    pub fn of(&self, session: &str) -> &[AttentionRequest] {
        self.watched.get(session).map_or(&[], |w| w.requests.as_slice())
    }

    /// Every watched agent's requests, by session.
    pub fn all(&self) -> HashMap<String, Vec<AttentionRequest>> {
        self.watched.iter().filter(|(_, w)| !w.requests.is_empty()).map(|(s, w)| (s.clone(), w.requests.clone())).collect()
    }

    /// Where agent `session` is watched.
    pub fn target(&self, session: &str) -> Option<&Target> {
        self.watched.get(session).map(|w| &w.target)
    }
}

/// `DroidSessionAction`'s params clearing request `request` in the session
/// at `target` (Droid's `daemon.clear_attention_request`).
pub fn clear_params(target: &Target, request: &str) -> Json {
    let mut params = target.params();
    params["action"] = json!({ "kind": "clearAttention", "requestId": request });
    params
}

/// What `clear` clears, as `(session, request)`: from `sessions`, the lead's
/// session first and then its agents' (`Fas`'s `agentSessionIds`), each
/// with its pending requests. Dismiss names one request of a listed
/// session; Open every request with the path.
pub fn clears(clear: &Clear, sessions: &[(&str, &[AttentionRequest])]) -> Vec<(String, String)> {
    match clear {
        Clear::One { session, request } => sessions
            .iter()
            .filter(|(s, _)| s == session)
            .flat_map(|(s, list)| list.iter().filter(|r| &r.request_id == request).map(|r| (s.to_string(), r.request_id.clone())))
            .collect(),
        Clear::Path(path) => sessions
            .iter()
            .flat_map(|(s, list)| list.iter().filter(|r| &r.path == path).map(|r| (s.to_string(), r.request_id.clone())))
            .collect(),
    }
}
