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
            // An archived lead's workstream leaves the list with it: archived
            // in Droid (`!archivedAt`, the desktop app's `utf`, R:1058106) or
            // its chat archived here.
            !row.listing.archived
                && row
                    .chat
                    .as_ref()
                    .is_none_or(|id| chats.iter().any(|chat| &chat.id == id && !chat.archived))
        })
        .collect();
    // A lead whose Droid session hasn't started yet (a new workstream waits
    // for its first message) lists by its chat.
    for chat in chats.iter().filter(|chat| {
        !chat.archived
            && chat.parent_chat_id.is_none()
            && chat.config.as_ref().is_some_and(|c| zeron_proto::mission::mission_v2(&c.model_options))
    }) {
        if rows.iter().any(|row| row.chat.as_deref() == Some(chat.id.as_str())) {
            continue;
        }
        rows.push(Row {
            listing: MissionV2Listing {
                pull_requests: Vec::new(),
                space_id: None,
                ledger: false,
                symbol: None,
                archived: false,
                session_id: chat.harness_session_id.clone().unwrap_or_default(),
                title: chat.title.clone(),
                cwd: chat.cwd.clone(),
                updated_at: Some(chat.last_message_at.unwrap_or(chat.created_at).to_rfc3339()),
                agents: Vec::new(),
            },
            device: chat.device_id.clone(),
            chat: Some(chat.id.clone()),
        });
    }
    rows.sort_by(|a, b| b.listing.updated_at.cmp(&a.listing.updated_at));
    rows
}

/// Whether a workstream belongs to the sidebar's selected project, by the
/// rule the Sessions list uses (`chat_in_project`, from
/// `AppState::project_filter`). One whose lead has no chat or no project yet
/// answers by its folder: inside one of the project's `checkouts`, each
/// (device, path). Factory's section has no project to follow (deviation 90).
pub fn in_project(
    row: &Row,
    chats: &[Chat],
    chat_in_project: impl Fn(&Chat) -> bool,
    checkouts: &[(&str, &str)],
) -> bool {
    let chat = row.chat.as_ref().and_then(|id| chats.iter().find(|chat| &chat.id == id));
    if let Some(chat) = chat.filter(|chat| chat.space_id.is_some()) {
        return chat_in_project(chat);
    }
    let norm = |path: &str| path.trim_end_matches(['/', '\\']).replace('\\', "/").to_lowercase();
    let Some(cwd) = row.listing.cwd.as_deref().map(norm) else {
        return false;
    };
    checkouts.iter().any(|(device, path)| {
        let path = norm(path);
        row.device == *device && (cwd == path || cwd.starts_with(&format!("{path}/")))
    })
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

/// The branch a new worktree for a workstream named `title` is cut on, as
/// Factory names it (`FVi` + `QVi`, R:310062-310125): `droid/`, then the
/// title's first five words, lower case, joined by `-`, padded with
/// "session", "worktree", "task" to three, and cut at a word to fit 32
/// characters in all. Factory folds accents first (NFKD); here a letter
/// outside ASCII separates words.
pub fn worktree_branch(title: &str) -> String {
    const PREFIX: &str = "droid/";
    const MAX: usize = 32;
    let lower = title.to_lowercase();
    let mut words: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(5)
        .collect();
    let pad = ["session", "worktree", "task"];
    let have = words.len();
    words.extend(pad.iter().skip(have.min(3)).take(3usize.saturating_sub(have)));
    let budget = MAX - PREFIX.len();
    let mut slug = String::new();
    for word in &words {
        let next = if slug.is_empty() { (*word).to_owned() } else { format!("{slug}-{word}") };
        if next.len() > budget {
            break;
        }
        slug = next;
    }
    if slug.is_empty() {
        slug = words.first().map(|w| w.chars().take(budget).collect()).unwrap_or_default();
    }
    format!("{PREFIX}{slug}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::mission::MissionV2Agent;

    fn listing(id: &str, updated: &str, agents: &[(MissionV2AgentStatus, u32, u32)]) -> MissionV2Listing {
        MissionV2Listing {
            pull_requests: Vec::new(),
            space_id: None,
            ledger: false,
            symbol: None,
            archived: false,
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
                    pull_requests: Vec::new(),
                    listener_id: None,
                    listener_item: None,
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
                // Archived in Droid, its chat deleted here: gone too.
                MissionV2Listing { archived: true, ..listing("deleted", "2026-11-06", &[]) },
            ],
        )]);
        let chats = vec![chat("c-old", "old", false), chat("c-new", "new", false), chat("c-gone", "gone", true)];
        let rows = rows(&listings, &chats);
        let ids: Vec<_> = rows.iter().map(|r| (r.listing.session_id.as_str(), r.chat.as_deref())).collect();
        assert_eq!(ids, [("new", Some("c-new")), ("tui", None), ("old", Some("c-old"))]);
        assert_eq!(name(&rows[1], &chats), "ws tui");
        // A new lead with no session yet lists by its chat.
        let mut fresh = chat("c-fresh", "", false);
        fresh.harness_session_id = None;
        fresh.title = Some("Billing cleanup".into());
        fresh.created_at = "2026-11-06T00:00:00Z".parse().unwrap();
        fresh.config = Some(
            serde_json::from_value(serde_json::json!({
                "harness": zeron_proto::DROID_SLUG, "model": null, "reasoning": null, "sandbox": "workspace-write",
                "modelOptions": {"missionMode": "v2"},
            }))
            .unwrap(),
        );
        let rows = super::rows(&listings, &[chats, vec![fresh.clone()]].concat());
        assert_eq!(rows[0].chat.as_deref(), Some("c-fresh"));
        assert_eq!(name(&rows[0], &[fresh]), "Billing cleanup");
    }

    #[test]
    fn a_workstream_follows_its_leads_project_else_its_folder() {
        let row = |session: &str, device: &str, cwd: Option<&str>, chat: Option<&str>| Row {
            listing: MissionV2Listing { cwd: cwd.map(str::to_owned), ..listing(session, "1", &[]) },
            device: device.into(),
            chat: chat.map(str::to_owned),
        };
        let mut mine = chat("c-mine", "mine", false);
        mine.space_id = Some("lisbon".into());
        let mut other = chat("c-other", "other", false);
        other.space_id = Some("porto".into());
        let spaceless = chat("c-none", "none", false);
        let chats = [mine, other, spaceless];
        let in_lisbon = |chat: &Chat| chat.space_id.as_deref() == Some("lisbon");
        let checkouts = [("d", r"C:\Work\Lisbon\")];
        let check = |row: &Row| in_project(row, &chats, in_lisbon, &checkouts);

        // A lead's project decides, wherever its folder is (a worktree may be elsewhere).
        assert!(check(&row("mine", "d", Some(r"C:\wt\mine"), Some("c-mine"))));
        assert!(!check(&row("other", "d", Some(r"c:\work\lisbon"), Some("c-other"))));
        // With no chat, or a chat with no project, the folder decides: Windows
        // spelling aside, the checkout or inside it, on the checkout's device.
        assert!(check(&row("tui", "d", Some("c:/work/LISBON"), None)));
        assert!(check(&row("none", "d", Some(r"C:\Work\Lisbon\sub"), Some("c-none"))));
        assert!(!check(&row("tui", "d", Some(r"C:\Work\Lisbon-old"), None)));
        assert!(!check(&row("tui", "other-device", Some(r"C:\Work\Lisbon"), None)));
        assert!(!check(&row("tui", "d", None, None)));
    }

    #[test]
    fn a_worktree_branch_is_named_as_factory_names_it() {
        assert_eq!(worktree_branch("Landing page refresh"), "droid/landing-page-refresh");
        assert_eq!(worktree_branch("Fix"), "droid/fix-worktree-task");
        assert_eq!(worktree_branch(""), "droid/session-worktree-task");
        assert_eq!(worktree_branch("Billing: clean up the invoice export path now please"), "droid/billing-clean-up-the");
        assert!(worktree_branch("A very-long-title-with-many-words here").len() <= 32);
    }

}
