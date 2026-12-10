//! The Missions page (Droid 1.0), as the Factory desktop app's Mission
//! Control page decides it (`Sjo` R:918208-918460, words `D5u`
//! I:1809-1835): this device's missions (`ListMissions`, the engine's
//! `daemon.list_available_sessions { missionSessions, missionVersion "v1" }`
//! as Factory's `Jfu` R:917505 asks it; no Computers, deviation 69), read
//! as the page shows and as the window comes to the front (Factory's
//! `refetchOnWindowFocus`), newest first (`ohu` R:917760), each row shaped
//! as `ghu`/`Kfu` draw it: the title, the repository, the progress (`Wfu`
//! R:917232) toned as `nLo`, "done/total" and the created time
//! (`fhu`), with the filter it falls under (`hhu`). A row pressed opens the
//! chat that holds its orchestrator, else a new chat in Mission mode
//! resumed on it (`Opening`, automations.rs `Bound::Mission`). Pure:
//! missions_page_bridge.rs spawns and publishes.

use std::collections::BTreeSet;

use chrono::TimeZone;
use serde_json::{Value as Json, json};
use zeron_proto::mission::{MissionListing, MissionState};

use super::automations::{Landed, Read};
use super::{Chat, Opening};

/// The engine's call.
pub const LIST: &str = "ListMissions";

/// What the page asks.
pub const OPS: &[&str] = &["mission_open"];

/// A row pressed (`mission_open { id }`, the orchestrator's session).
#[derive(Debug, PartialEq)]
pub enum Op {
    Open { id: String },
}

/// `op` as asked, or why it can't be; `None` for an op that isn't the
/// page's.
pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    match op {
        "mission_open" => Some(match asked["id"].as_str().map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => Ok(Op::Open { id: id.to_string() }),
            None => Err("Which mission?".into()),
        }),
        _ => None,
    }
}

/// The window's Missions page: the listing as last read (kept through a
/// failed read, as Factory's query keeps its data), why the last read
/// failed, the read on its way, the plugins showing it and what's followed
/// while any does (`E`: the window coming to the front).
pub struct MissionsPage<E> {
    listed: Option<Vec<MissionListing>>,
    failed: Option<String>,
    reading: Read,
    pub watching: BTreeSet<String>,
    pub following: Vec<E>,
}

impl<E> Default for MissionsPage<E> {
    fn default() -> Self {
        Self { listed: None, failed: None, reading: Read::default(), watching: BTreeSet::new(), following: Vec::new() }
    }
}

/// `nLo` (R:863243): the bar's tone.
pub fn tone(state: MissionState) -> &'static str {
    match state {
        MissionState::Completed => "done",
        MissionState::Paused => "paused",
        MissionState::AwaitingInput => "waiting",
        _ => "active",
    }
}

/// `hhu`: the filter a mission falls under besides All.
pub fn filter(state: MissionState) -> &'static str {
    match state {
        MissionState::Completed => "completed",
        MissionState::Paused => "paused",
        _ => "running",
    }
}

/// `fhu`: "Nov 4, 2026 at 10:24 PM" in zone `tz`.
pub fn created<Tz: TimeZone>(stamp: &str, tz: &Tz) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let at = chrono::DateTime::parse_from_rfc3339(stamp).ok()?.with_timezone(tz);
    Some(at.format("%b %-d, %Y at %-I:%M %p").to_string())
}

fn millis(stamp: Option<&str>) -> i64 {
    stamp.and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map_or(0, |t| t.timestamp_millis())
}

/// The chat on this device `here` that holds session `session`: one not
/// archived first.
fn holder<'a>(chats: &'a [Chat], here: Option<&str>, session: &str) -> Option<&'a Chat> {
    let mut held: Vec<&Chat> = chats.iter().filter(|c| c.session.as_deref() == Some(session) && Some(c.device.as_str()) == here).collect();
    held.sort_by_key(|c| c.archived);
    held.into_iter().next()
}

impl<E> MissionsPage<E> {
    /// A read wanted: the try to start now, or none with one on its way.
    pub fn read_wanted(&mut self) -> Option<u64> {
        self.reading.want()
    }

    /// Whether try `ticket` is still the active read (false if cancelled or superseded).
    pub fn on_way(&self, ticket: u64) -> bool {
        self.reading.on_way(ticket)
    }

    /// Cancel any in-flight read or pending retry timer when no page watches.
    pub fn cancel(&mut self) {
        self.reading.cancel();
    }

    /// Engine reconnected: cancel any pending retry timer and start a fresh
    /// read immediately if at least one plugin watches.
    pub fn reconnect(&mut self) -> Option<u64> {
        if self.watching.is_empty() {
            return None;
        }
        self.reading.reconnect()
    }

    /// Try `ticket` landed (`ListMissions`'s answer, or why not, or
    /// `READ_BOUND` passed): a listing replaces what was listed; a failure
    /// is tried again as Factory's query client tries (`Read::retry`)
    /// while the page shows, then kept beside the last listing.
    pub fn read_answered(&mut self, ticket: u64, answer: Result<Json, String>) -> Landed {
        if !self.reading.on_way(ticket) {
            return Landed::Stale;
        }
        match answer.and_then(|v| serde_json::from_value::<Vec<MissionListing>>(v).map_err(|e| e.to_string())) {
            Ok(listed) => {
                // (A Missions 2.0 mission listed beside them isn't this page's.)
                self.listed = Some(listed.into_iter().filter(|l| l.v2_agents.is_none()).collect());
                self.failed = None;
            }
            Err(why) => {
                if !self.watching.is_empty()
                    && let Some((ticket, after)) = self.reading.retry()
                {
                    return Landed::Retry { ticket, after };
                }
                self.failed = Some(why);
            }
        }
        Landed::Done { again: self.reading.finish() }
    }

    /// The rows, newest first (`ohu`), each `{ id, chat?, title,
    /// repository, state, tone, filter, done?, total?, progress, created? }`
    /// (a page fills its bar to done/total: Zeron's progress bar in the
    /// place of Factory's 24 ticks).
    pub fn rows<Tz: TimeZone>(&self, chats: &[Chat], here: Option<&str>, tz: &Tz) -> Vec<Json>
    where
        Tz::Offset: std::fmt::Display,
    {
        let mut listed: Vec<&MissionListing> = self.listed.iter().flatten().collect();
        listed.sort_by_key(|l| std::cmp::Reverse(millis(l.updated_at.as_deref().or(l.created_at.as_deref()))));
        listed
            .into_iter()
            .map(|l| {
                let chat = holder(chats, here, &l.session_id);
                let title = l.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).or_else(|| chat.and_then(|c| c.title.as_deref()));
                let (done, total) = (l.completed_features.unwrap_or(0), l.total_features.unwrap_or(0));
                json!({
                    "id": l.session_id,
                    "chat": chat.map(|c| c.id.clone()),
                    "title": title.unwrap_or("-"),
                    "repository": l.working_directory.as_deref().filter(|w| !w.is_empty()).unwrap_or("—"),
                    "state": serde_json::to_value(l.state).unwrap_or(Json::Null),
                    "tone": tone(l.state),
                    "filter": filter(l.state),
                    "done": l.completed_features,
                    "total": l.total_features,
                    "progress": if total > 0 { format!("{done}/{total}") } else { "—".to_string() },
                    "created": l.created_at.as_deref().or(l.updated_at.as_deref()).and_then(|s| created(s, tz)),
                })
            })
            .collect()
    }

    /// What the plugins hold (`missions`): `{ state = "loading" }` until a
    /// read lands; `{ state = "failed", error }` when the last read failed
    /// with nothing ever listed (Factory: its error's message, else "Failed
    /// to load missions"); else `{ state = "ready", rows }`.
    pub fn published(&self, chats: &[Chat], here: Option<&str>) -> Json {
        match (&self.listed, &self.failed) {
            (None, None) => json!({ "state": "loading" }),
            (None, Some(why)) => json!({ "state": "failed", "error": why }),
            (Some(_), _) => json!({ "state": "ready", "rows": self.rows(chats, here, &chrono::Local) }),
        }
    }

    /// What pressing row `id` opens, from the listing this window holds
    /// (never what a plugin says of it): the chat on this device holding
    /// its orchestrator; else a new chat resumed on it in Mission mode, in
    /// the listing's folder, named its title (the GPUI shell's
    /// `resume_mission`).
    pub fn opening(&self, id: &str, chats: &[Chat], here: Option<&str>) -> Result<Opening, String> {
        let listing = self.listed.iter().flatten().find(|l| l.session_id == id).ok_or("not listed")?;
        if let Some(chat) = holder(chats, here, id) {
            return Ok(Opening::Held(chat.id.clone()));
        }
        Ok(Opening::Resume {
            session: id.to_string(),
            cwd: listing.working_directory.clone().unwrap_or_default(),
            title: listing.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_clears_pending_retry_and_reopen_reads_immediately() {
        let mut page: MissionsPage<()> = MissionsPage::default();
        page.watching.insert("droid".into());
        let t1 = page.read_wanted().expect("initial read");
        let Landed::Retry { ticket: retry_ticket, .. } = page.read_answered(t1, Err("offline".into())) else {
            panic!("expected Retry");
        };
        assert!(page.on_way(retry_ticket));

        // Last watcher leaves and cancels pending retry timer.
        page.watching.remove("droid");
        page.cancel();
        assert!(!page.on_way(retry_ticket), "pending retry ticket is now stale");
        assert_eq!(page.reconnect(), None, "no watcher: reconnect does nothing");

        // Reopening immediately starts a fresh read instead of stalling behind the old timer.
        page.watching.insert("droid".into());
        let new_ticket = page.read_wanted().expect("immediate fresh read on reopen");
        assert!(new_ticket > retry_ticket);
        assert!(!page.on_way(retry_ticket));
        assert!(page.on_way(new_ticket));
    }
}
