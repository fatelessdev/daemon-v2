//! The missions plugins show (mission.rs decides what each reads): one
//! `WatchMission` on each orchestrator's chat while any plugin shows a piece
//! of it (the Mission tab, the Sessions tab, the header, a worker's chat),
//! tried again every `AGAIN` when it ends, as a workstream's roster is
//! (roster.rs); the resume under way (`_Vd`) and the unread marks (`Gni`),
//! kept in this window's memory as Factory keeps them. Pure:
//! mission_bridge.rs spawns and publishes.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;

use serde_json::{Map, Value as Json, json};
use zeron_proto::mission::MissionSnapshot;

use super::mission;
use super::roster::Again;

/// One `WatchMission` to start: on orchestrator chat `chat`, try `ticket`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Try {
    pub chat: String,
    pub ticket: u64,
}

impl Try {
    /// `WatchMission`'s params: the chat doc's mission alone.
    pub fn params(&self) -> Json {
        json!({ "chatId": self.chat })
    }
}

/// What a change asks of the bridge: watches to start, and to let go of
/// (dropped with no borrow held).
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

struct Shown<W> {
    plugins: BTreeSet<String>,
    watch: Option<W>,
    ticket: Option<u64>,
    /// As last heard; `None` until the first frame, or a chat with none.
    snapshot: Option<MissionSnapshot>,
    heard: bool,
    /// The newest log entry when Resume was pressed: "resuming" until it
    /// changes (`_Vd`, R:856397).
    resuming: Option<Option<String>>,
    /// The `Gni` entries already seen; `None` before the first frame (a
    /// mission's history isn't news).
    seen: Option<HashSet<String>>,
    again: Again,
}

/// The missions shown, by orchestrator chat.
pub struct Missions<W> {
    shown: BTreeMap<String, Shown<W>>,
    tickets: u64,
    /// Workers marked unread, for this window's life.
    unread: HashSet<String>,
}

impl<W> Default for Missions<W> {
    fn default() -> Self {
        Self { shown: BTreeMap::new(), tickets: 0, unread: HashSet::new() }
    }
}

/// The newest log entry, as a key (`session:state:lastLogEntry`).
fn last_entry(s: Option<&MissionSnapshot>) -> Option<String> {
    s.and_then(|s| s.progress_log.last()).and_then(|e| serde_json::to_string(e).ok())
}

impl<W> Missions<W> {
    /// Every plugin showing a mission.
    pub fn showing(&self) -> impl Iterator<Item = &String> {
        self.shown.values().flat_map(|s| &s.plugins)
    }

    pub fn chats(&self) -> impl Iterator<Item = &String> {
        self.shown.keys()
    }

    fn try_for(&mut self, chat: &str) -> Option<Try> {
        self.tickets += 1;
        let ticket = self.tickets;
        let s = self.shown.get_mut(chat)?;
        s.ticket = Some(ticket);
        Some(Try { chat: chat.to_string(), ticket })
    }

    /// Plugin `plugin` showing orchestrator chat `chat`'s mission, or no
    /// longer: the first watches it, the last lets it go.
    pub fn show(&mut self, plugin: &str, chat: &str, on: bool) -> Watches<W> {
        let mut out = Watches::default();
        if on {
            let new = !self.shown.contains_key(chat);
            let s = self.shown.entry(chat.to_string()).or_insert_with(|| Shown {
                plugins: BTreeSet::new(),
                watch: None,
                ticket: None,
                snapshot: None,
                heard: false,
                resuming: None,
                seen: None,
                again: Again::new(),
            });
            s.plugins.insert(plugin.to_string());
            if new {
                out.tries.extend(self.try_for(chat));
            }
            return out;
        }
        let Some(s) = self.shown.get_mut(chat) else { return out };
        s.plugins.remove(plugin);
        if s.plugins.is_empty() {
            let s = self.shown.remove(chat).expect("held");
            out.let_go.extend(s.watch);
        }
        out
    }

    /// Try `ticket` started: held, or handed back to be dropped.
    pub fn started(&mut self, chat: &str, ticket: u64, watch: W) -> Option<W> {
        match self.shown.get_mut(chat) {
            Some(s) if s.ticket == Some(ticket) => {
                s.watch = Some(watch);
                None
            }
            _ => Some(watch),
        }
    }

    /// A frame of try `ticket` (the snapshot, or null): whether it moved.
    /// `on_show`: whether a worker's chat is on show in the window at the
    /// front (its new completion isn't unread).
    pub fn heard(&mut self, chat: &str, ticket: u64, frame: &Json, on_show: impl Fn(&str) -> bool) -> bool {
        let Some(s) = self.shown.get_mut(chat).filter(|s| s.ticket == Some(ticket)) else { return false };
        s.again.heard();
        let snapshot: Option<MissionSnapshot> = serde_json::from_value(frame.clone()).ok().flatten();
        let moved = !s.heard || s.snapshot != snapshot;
        s.heard = true;
        // `_Vd`: a resume ends as the newest entry changes.
        if s.resuming.as_ref().is_some_and(|was| *was != last_entry(snapshot.as_ref())) {
            s.resuming = None;
        }
        // `Gni`: a completion or failure that arrives unseen.
        if let Some(snap) = &snapshot {
            let entries = mission::unread_entries(&snap.progress_log);
            match &mut s.seen {
                None => s.seen = Some(entries.into_iter().map(|(k, _)| k).collect()),
                Some(seen) => {
                    for (key, worker) in entries {
                        if seen.insert(key) && !on_show(&worker) {
                            self.unread.insert(worker);
                        }
                    }
                }
            }
        }
        s.snapshot = snapshot;
        moved
    }

    /// Try `ticket` ended: how long before it's tried again, and the watch
    /// to drop. What it said stays until the next try's first frame.
    pub fn ended(&mut self, chat: &str, ticket: u64) -> (Option<Duration>, Option<W>) {
        match self.shown.get_mut(chat) {
            Some(s) if s.ticket == Some(ticket) => (Some(s.again.ended()), s.watch.take()),
            _ => (None, None),
        }
    }

    /// The engine reconnected: reset backoff, drop old watches, advance
    /// tickets, and emit immediate retries for every shown mission.
    pub fn reconnect(&mut self) -> Watches<W> {
        let mut out = Watches::default();
        let keys: Vec<String> = self.shown.keys().cloned().collect();
        for chat in keys {
            let s = self.shown.get_mut(&chat).expect("listed");
            s.again.heard();
            out.let_go.extend(s.watch.take());
            out.tries.extend(self.try_for(&chat));
        }
        out
    }

    /// `AGAIN` passed after try `ticket` ended: the next try, unless the
    /// mission went or a newer try is on its way.
    pub fn again(&mut self, chat: &str, ticket: u64) -> Option<Try> {
        let s = self.shown.get(chat)?;
        if s.ticket != Some(ticket) || s.watch.is_some() {
            return None;
        }
        self.try_for(chat)
    }

    /// Chat `chat`'s mission as last heard.
    pub fn snapshot(&self, chat: &str) -> Option<&MissionSnapshot> {
        self.shown.get(chat).and_then(|s| s.snapshot.as_ref())
    }

    /// Resume pressed on chat `chat`: "resuming" until the newest entry
    /// changes. Whether it moved.
    pub fn resume(&mut self, chat: &str) -> bool {
        let Some(s) = self.shown.get_mut(chat) else { return false };
        let last = last_entry(s.snapshot.as_ref());
        s.resuming.replace(last).is_none()
    }

    /// A resume that didn't go: "resuming" off.
    pub fn resume_failed(&mut self, chat: &str) {
        if let Some(s) = self.shown.get_mut(chat) {
            s.resuming = None;
        }
    }

    /// Worker `session` opened, or seen on show: its mark cleared.
    pub fn read(&mut self, session: &str) -> bool {
        self.unread.remove(session)
    }

    /// `mission = { [chat] = { state ("loading" | "none" | "ready"), ... } }`:
    /// each shown mission as mission.rs publishes it; `root` the
    /// orchestrator's session for a chat.
    pub fn published(&self, root: impl Fn(&str) -> Option<String>, now_ms: i64) -> Map<String, Json> {
        let mut out = Map::new();
        for (chat, s) in &self.shown {
            let value = match (&s.snapshot, s.heard) {
                (_, false) => json!({ "state": "loading" }),
                (None, true) => json!({ "state": "none" }),
                (Some(snapshot), true) => {
                    let root = root(chat);
                    let mut v = mission::published(
                        snapshot,
                        &mission::Seen { root: root.as_deref(), unread: &self.unread, resuming: s.resuming.is_some(), now_ms },
                    );
                    v["state"] = json!("ready");
                    v
                }
            };
            out.insert(chat.clone(), value);
        }
        out
    }

    /// The message box's lock for each shown mission's chats: the
    /// orchestrator's chat, and each worker's chat (`worker_chats`: the
    /// window's chats bound to a worker session under that orchestrator).
    pub fn locks(&self, root: impl Fn(&str) -> Option<String>, worker_chats: impl Fn(&str) -> Vec<(String, String)>, now_ms: i64) -> HashMap<String, String> {
        let mut out = HashMap::new();
        for (chat, s) in &self.shown {
            let Some(snapshot) = &s.snapshot else { continue };
            let root = root(chat);
            if let Some(why) = mission::lock(snapshot, root.as_deref(), None, now_ms) {
                out.insert(chat.clone(), why.to_string());
            }
            for (worker_chat, session) in worker_chats(chat) {
                if let Some(why) = mission::lock(snapshot, root.as_deref(), Some(&session), now_ms) {
                    out.insert(worker_chat, why.to_string());
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ended_backs_off_exponentially_and_reconnect_resets() {
        let mut m: Missions<&'static str> = Missions::default();
        let w = m.show("droid", "orch-1", true);
        assert_eq!(w.tries.len(), 1);
        let mut ticket = w.tries[0].ticket;
        assert_eq!(m.started("orch-1", ticket, "w1"), None);

        let mut waits = Vec::new();
        for _ in 0..9 {
            let (wait, _) = m.ended("orch-1", ticket);
            waits.push(wait.unwrap().as_secs());
            ticket = m.again("orch-1", ticket).expect("retry").ticket;
        }
        assert_eq!(&waits[..4], &[2, 4, 8, 16]);
        assert_eq!(*waits.last().unwrap(), 300, "capped at 5 minutes");

        // Reconnect resets backoff to 2s and emits immediate Try.
        let re = m.reconnect();
        assert_eq!(re.tries.len(), 1);
        assert!(re.tries[0].ticket > ticket);
        assert_eq!(m.again("orch-1", ticket), None);
        assert_eq!(m.ended("orch-1", re.tries[0].ticket).0, Some(Duration::from_secs(2)));
    }
}
