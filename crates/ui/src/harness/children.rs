//! A Droid session another session started, opened on Zeron's chat page as
//! a child chat (docs/adr/0004): which children those are, what the
//! titlebar says about one, what its composer says, and when it locks. Each
//! rule is the Factory desktop app's:
//!
//! - Status: the roster's (`rLo`, `renderer-index.js` R:864378): waiting on
//!   you while something is asked or a tool waits for confirmation, working
//!   while the session isn't idle, else idle. A subagent's last group is
//!   "Done", as the Subagents panel names it (`c6u`, I:3716).
//! - Placeholder: "Message this agent…" / "Message the orchestrator…"
//!   (`missionComposer`, I:3461-3462).
//! - Lock (`dYd`, R:864261): the orchestrator while its mission runs
//!   ("Mission is running. Pause to send messages."), and a worker or
//!   validator once it has completed (`lYd`: completed or cancelled).
use zeron_proto::{Chat, ChildKind, HarnessId};

/// What a Droid child is to its parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A workstream agent: its parent is the lead.
    Agent,
    /// A subagent (Droid's Task tool): its parent is the session that ran it.
    Subagent,
    /// A mission worker or validator: its parent is the orchestrator.
    Worker,
}

fn is_droid(chat: &Chat) -> bool {
    chat.config.as_ref().is_some_and(|c| c.harness == HarnessId::Droid)
}

/// The Droid child `chat` is, if it is one.
pub fn kind(chat: &Chat) -> Option<Kind> {
    chat.parent_chat_id.as_ref()?;
    match chat.child_kind? {
        ChildKind::Agent => Some(Kind::Agent),
        ChildKind::Worker => Some(Kind::Worker),
        ChildKind::Subagent if is_droid(chat) => Some(Kind::Subagent),
        _ => None,
    }
}

/// Whether a child lists in Zeron's session lanes (side chats, the Zeron
/// MCP's subagents). Droid's children list where Factory lists them: the
/// Agents tab, the Subagents tab, the mission's sidebar.
pub fn lists_in_lanes(chat: &Chat) -> bool {
    kind(chat).is_none()
}

/// The session's state, as the titlebar's chip says it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    WaitingOnYou,
    Working,
    Idle,
    Done,
}

impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Status::WaitingOnYou => "Waiting on you",
            Status::Working => "Working",
            Status::Idle => "Idle",
            Status::Done => "Done",
        }
    }
}

/// `rLo` over one session: `asked` is a question or approval waiting on the
/// person; `working_state` is Droid's `DroidWorkingState`.
pub fn status(kind: Option<Kind>, working_state: &str, asked: bool) -> Status {
    if asked || working_state == "waiting_for_tool_confirmation" {
        return Status::WaitingOnYou;
    }
    if working_state != "idle" {
        return Status::Working;
    }
    match kind {
        Some(Kind::Subagent) => Status::Done,
        _ => Status::Idle,
    }
}

/// The composer's placeholder for a workstream lead or agent; `None` keeps
/// the chat page's own.
pub fn placeholder(kind: Option<Kind>, lead: bool) -> Option<&'static str> {
    match kind {
        Some(Kind::Agent) => Some("Message this agent…"),
        None if lead => Some("Message the orchestrator…"),
        _ => None,
    }
}

/// Who a mission session is (`cYd`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Orchestrator,
    Worker,
    Validator,
}

/// Why the composer is locked, in Factory's words (`dYd`); `None` when it
/// isn't. `completed` is the worker's feature done or cancelled (`lYd`).
pub fn composer_lock(role: Role, mission_running: bool, completed: bool) -> Option<&'static str> {
    match role {
        Role::Validator if completed => Some("Validator has completed. Return to the orchestrator to continue."),
        Role::Worker if completed => Some("Worker has completed. Return to the orchestrator to continue."),
        Role::Orchestrator if mission_running => Some("Mission is running. Pause to send messages."),
        _ => None,
    }
}

/// The chats above `chat_id`, the root first: the titlebar's breadcrumb.
/// Stops at a parent this device doesn't know, and at a loop.
pub fn ancestors<'a>(chats: &'a [Chat], chat_id: &str) -> Vec<&'a Chat> {
    let mut chain: Vec<&Chat> = Vec::new();
    let mut next = chats
        .iter()
        .find(|c| c.id == chat_id)
        .and_then(|c| c.parent_chat_id.as_deref());
    while let Some(id) = next {
        if chain.iter().any(|c| c.id == id) || id == chat_id {
            break;
        }
        let Some(parent) = chats.iter().find(|c| c.id == id) else {
            break;
        };
        chain.push(parent);
        next = parent.parent_chat_id.as_deref();
    }
    chain.reverse();
    chain
}

/// The child chat already bound to `session` under `parent`, if it exists.
pub fn child_for_session<'a>(chats: &'a [Chat], parent: &str, session: &str) -> Option<&'a Chat> {
    chats.iter().find(|c| {
        c.parent_chat_id.as_deref() == Some(parent) && c.harness_session_id.as_deref() == Some(session)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(id: &str, parent: Option<&str>, kind: Option<ChildKind>, droid: bool) -> Chat {
        let mut chat: Chat = serde_json::from_value(serde_json::json!({
            "id": id, "deviceId": "d", "title": null, "archived": false, "cwd": null,
            "branch": null, "checkoutId": null, "config": null, "lastMessagePreview": null,
            "lastMessageAt": null, "createdAt": "2026-11-05T00:00:00Z",
        }))
        .expect("chat");
        chat.parent_chat_id = parent.map(Into::into);
        chat.child_kind = kind;
        if droid {
            chat.config = Some(
                serde_json::from_value(serde_json::json!({
                    "harness": zeron_proto::DROID_SLUG, "model": null, "reasoning": null, "sandbox": "workspace-write",
                }))
                .expect("config"),
            );
        }
        chat
    }

    #[test]
    fn droid_children_list_where_factory_lists_them_not_in_the_lanes() {
        let agent = chat("a", Some("lead"), Some(ChildKind::Agent), true);
        let worker = chat("w", Some("orch"), Some(ChildKind::Worker), true);
        let droid_sub = chat("s", Some("p"), Some(ChildKind::Subagent), true);
        let zeron_sub = chat("z", Some("p"), Some(ChildKind::Subagent), false);
        let side = chat("side", Some("p"), None, true);
        assert_eq!(kind(&agent), Some(Kind::Agent));
        assert_eq!(kind(&worker), Some(Kind::Worker));
        assert_eq!(kind(&droid_sub), Some(Kind::Subagent));
        assert!(!lists_in_lanes(&agent) && !lists_in_lanes(&worker) && !lists_in_lanes(&droid_sub));
        assert!(lists_in_lanes(&zeron_sub) && lists_in_lanes(&side));
        assert_eq!(kind(&chat("top", None, Some(ChildKind::Agent), true)), None);
    }

    #[test]
    fn status_follows_the_rosters_rule() {
        assert_eq!(status(Some(Kind::Agent), "idle", true), Status::WaitingOnYou);
        assert_eq!(status(Some(Kind::Agent), "waiting_for_tool_confirmation", false), Status::WaitingOnYou);
        assert_eq!(status(Some(Kind::Agent), "thinking", false), Status::Working);
        assert_eq!(status(Some(Kind::Agent), "idle", false), Status::Idle);
        assert_eq!(status(Some(Kind::Subagent), "idle", false), Status::Done);
        assert_eq!(status(None, "executing_tool", false).label(), "Working");
    }

    #[test]
    fn placeholders_are_factorys() {
        assert_eq!(placeholder(Some(Kind::Agent), false), Some("Message this agent…"));
        assert_eq!(placeholder(None, true), Some("Message the orchestrator…"));
        assert_eq!(placeholder(Some(Kind::Subagent), false), None);
        assert_eq!(placeholder(None, false), None);
    }

    #[test]
    fn the_composer_locks_as_factorys_dyd_decides() {
        assert_eq!(composer_lock(Role::Orchestrator, true, false), Some("Mission is running. Pause to send messages."));
        assert_eq!(composer_lock(Role::Orchestrator, false, false), None);
        // A running worker can be messaged; a finished one can't.
        assert_eq!(composer_lock(Role::Worker, true, false), None);
        assert_eq!(
            composer_lock(Role::Worker, true, true),
            Some("Worker has completed. Return to the orchestrator to continue.")
        );
        assert_eq!(
            composer_lock(Role::Validator, false, true),
            Some("Validator has completed. Return to the orchestrator to continue.")
        );
    }

    #[test]
    fn the_breadcrumb_runs_root_first_and_survives_gaps_and_loops() {
        let chats = vec![
            chat("root", None, None, true),
            chat("lead", Some("root"), None, true),
            chat("agent", Some("lead"), Some(ChildKind::Agent), true),
            chat("orphan", Some("gone"), None, true),
            chat("x", Some("y"), None, true),
            chat("y", Some("x"), None, true),
        ];
        let ids = |id| ancestors(&chats, id).iter().map(|c| c.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids("agent"), ["root", "lead"]);
        assert!(ids("root").is_empty());
        assert!(ids("orphan").is_empty());
        assert_eq!(ids("x"), ["y"]);
    }
}
