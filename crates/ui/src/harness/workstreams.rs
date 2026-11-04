//! The sidebar's Workstreams section, decided (brief §3): every workstream
//! found on this device and every device with a project (`ListMissionsV2`),
//! one row per lead, most recently active first, as Factory's sidebar lists
//! its workstreams (`sectionTitles.yourMissions`, "No workstreams yet",
//! R:1000438). Agents never get rows (`sYt`). A row's corner says what its
//! team most needs, in the roster's order (`rLo`): a question or an approval
//! waiting on you, else an agent at work.
use std::collections::HashMap;

use zeron_proto::Chat;
use zeron_proto::mission::{MissionV2AgentStatus, MissionV2Listing};

/// Rows shown before "Show N more".
pub const SHOWN: usize = 5;
/// Factory's words.
pub const TITLE: &str = "Workstreams";
pub const EMPTY: &str = "No workstreams yet";
pub const NEW: &str = "New Workstream";

/// One workstream: its lead's listing, the device that has it, and the chat
/// bound to its lead, if any (one started in Droid's own TUI has none yet).
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub listing: MissionV2Listing,
    pub device: String,
    pub chat: Option<String>,
}

/// Every workstream read, most recently active first, each with its chat.
pub fn rows(listings: &HashMap<String, Vec<MissionV2Listing>>, chats: &[Chat]) -> Vec<Row> {
    let mut rows: Vec<Row> = listings
        .iter()
        .flat_map(|(device, listings)| {
            listings.iter().map(|listing| Row {
                chat: chats
                    .iter()
                    .find(|chat| {
                        chat.device_id == *device
                            && chat.harness_session_id.as_deref() == Some(&listing.session_id)
                    })
                    .map(|chat| chat.id.clone()),
                listing: listing.clone(),
                device: device.clone(),
            })
        })
        .filter(|row| {
            // An archived lead's workstream leaves the list with it.
            row.chat
                .as_ref()
                .is_none_or(|id| chats.iter().any(|chat| &chat.id == id && !chat.archived))
        })
        .collect();
    rows.sort_by(|a, b| b.listing.updated_at.cmp(&a.listing.updated_at));
    rows
}

/// What a row's corner shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Corner {
    /// An agent asked the person a question.
    Question,
    /// An agent waits for an approval.
    Approval,
    /// An agent is at work.
    Working,
    /// Nothing pressing: the row shows its age.
    Age,
}

/// The team's most pressing state.
pub fn corner(listing: &MissionV2Listing) -> Corner {
    let live = || listing.agents.iter().filter(|a| a.status != MissionV2AgentStatus::Archived);
    if live().any(|a| a.pending_questions > 0) {
        Corner::Question
    } else if live().any(|a| a.pending_permissions > 0 || a.status == MissionV2AgentStatus::WaitingOnYou) {
        Corner::Approval
    } else if live().any(|a| a.status == MissionV2AgentStatus::Working) {
        Corner::Working
    } else {
        Corner::Age
    }
}

/// A row's name: its lead's title, else Zeron's untitled "New session".
pub fn name(row: &Row, chats: &[Chat]) -> String {
    row.chat
        .as_ref()
        .and_then(|id| chats.iter().find(|c| &c.id == id))
        .and_then(|chat| chat.title.clone())
        .or_else(|| row.listing.title.clone())
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "New session".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::mission::MissionV2Agent;

    fn listing(id: &str, updated: &str, agents: &[(MissionV2AgentStatus, u32, u32)]) -> MissionV2Listing {
        MissionV2Listing {
            pull_requests: Vec::new(),
            session_id: id.into(),
            title: Some(format!("ws {id}")),
            cwd: None,
            updated_at: Some(updated.into()),
            agents: agents
                .iter()
                .enumerate()
                .map(|(ix, (status, questions, permissions))| MissionV2Agent {
                    session_id: format!("{id}-a{ix}"),
                    title: None,
                    status: *status,
                    updated_at: None,
                    last_text: None,
                    pending_questions: *questions,
                    pending_permissions: *permissions,
                })
                .collect(),
        }
    }

    fn chat(id: &str, session: &str, archived: bool) -> Chat {
        let mut chat: Chat = serde_json::from_value(serde_json::json!({
            "id": id, "deviceId": "d", "title": null, "archived": archived, "cwd": null,
            "branch": null, "checkoutId": null, "config": null, "lastMessagePreview": null,
            "lastMessageAt": null, "createdAt": "2026-11-05T00:00:00Z",
        }))
        .expect("chat");
        chat.harness_session_id = Some(session.into());
        chat
    }

    #[test]
    fn the_corner_follows_the_rosters_order() {
        use MissionV2AgentStatus::*;
        assert_eq!(corner(&listing("l", "1", &[(Working, 0, 0), (WaitingOnYou, 1, 0)])), Corner::Question);
        assert_eq!(corner(&listing("l", "1", &[(Working, 0, 0), (WaitingOnYou, 0, 1)])), Corner::Approval);
        assert_eq!(corner(&listing("l", "1", &[(Idle, 0, 0), (Working, 0, 0)])), Corner::Working);
        assert_eq!(corner(&listing("l", "1", &[(Idle, 0, 0), (Archived, 1, 0)])), Corner::Age);
    }

    #[test]
    fn rows_run_newest_first_with_their_chats_and_leave_with_an_archived_lead() {
        let listings = HashMap::from([(
            "d".to_owned(),
            vec![
                listing("old", "2026-11-01", &[]),
                listing("new", "2026-11-04", &[]),
                listing("gone", "2026-11-05", &[]),
                listing("tui", "2026-11-02", &[]),
            ],
        )]);
        let chats = vec![chat("c-old", "old", false), chat("c-new", "new", false), chat("c-gone", "gone", true)];
        let rows = rows(&listings, &chats);
        let ids: Vec<_> = rows.iter().map(|r| (r.listing.session_id.as_str(), r.chat.as_deref())).collect();
        assert_eq!(ids, [("new", Some("c-new")), ("tui", None), ("old", Some("c-old"))]);
        assert_eq!(name(&rows[1], &chats), "ws tui");
    }
}
