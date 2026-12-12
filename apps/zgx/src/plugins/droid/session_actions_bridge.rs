//! Daemon: the window's side of a Droid chat's session actions
//! (session_actions.rs): the plugin's ops answered through the engine, and
//! each finished app command of a shown chat taken once and acted on (a
//! toast's event, a handoff's new chat, `/create-skill`'s dialog). Only
//! calls the engine and publishes, as spec_bridge.rs.

use std::rc::{Rc, Weak};

use serde_json::{Value as Json, json};
use zeron_proto::droid_session::DroidSessionAction;

use super::super::{Bridge, call};
use super::new_chat::{NewChat, source_of};
use super::session_actions::{self, Op, Taken};
use super::session_watch::{Target, target_of};
use super::spec::DROID_SESSION_ACTION;
use super::{context_breakdown, create_skill};

/// `action` on the session at `target` (`DroidSessionAction`'s params).
async fn act(target: &Target, action: &DroidSessionAction) -> Result<Json, String> {
    let mut params = target.params();
    params["action"] = serde_json::to_value(action).map_err(|e| e.to_string())?;
    call(DROID_SESSION_ACTION, params).await
}

/// Chat `chat` as the window's chats hold it, and its session's target.
fn chat_and_target(chat: &str) -> Result<(Json, Target), String> {
    crate::sessions::with_chats(|here, chats| {
        let target = target_of(chats, here, chat).ok_or("No Droid session")?;
        let source = source_of(chats, chat).ok_or("No such chat")?;
        Ok((source, target))
    })
}

/// The engine's calls that make a chat, in order: the first failure stops.
async fn make(new: &NewChat<'_>, chat: &str) -> Result<(), String> {
    for (method, params) in new.calls(chat) {
        call(method, params).await?;
    }
    Ok(())
}

impl Bridge {
    /// A session op a plugin asked, answered.
    pub(super) async fn droid_session_op(op: Op) -> Result<Json, String> {
        match op {
            // Daemon: an Antigravity chat's Rewind, answered by the engine
            // (crates/engine/src/antigravity_rewind.rs).
            Op::Act { chat, action } if action["kind"] == "rewindPoints" && antigravity(&chat) => {
                call(ANTIGRAVITY_REWIND_POINTS, json!({ "chatId": chat })).await
            }
            Op::Rewind { chat, message } if antigravity(&chat) => rewind_antigravity_chat(&chat, &message).await.map(|new| json!({ "chat": new })),
            Op::Act { chat, action } => {
                let params = crate::sessions::with_chats(|here, chats| super::spec::session_action(chats, here, &chat, action)).ok_or("No Droid session")?;
                call(DROID_SESSION_ACTION, params).await
            }
            Op::Breakdown { chat } => {
                let (_, target) = chat_and_target(&chat)?;
                act(&target, &DroidSessionAction::ContextBreakdown).await.map(|b| context_breakdown::shaped(&b))
            }
            Op::CreateSkill { chat, description } => create_skill_chat(&chat, &description).await.map(|new| json!({ "chat": new })),
            Op::Fork { chat, title } => fork_chat(&chat, &title).await.map(|new| json!({ "chat": new })),
            Op::Rewind { chat, message } => rewind_chat(&chat, &message).await.map(|new| json!({ "chat": new })),
        }
    }

    /// After a frame of chat `chat`'s session: its finished app command, if
    /// one waits, taken and acted on; the plugin told (an event).
    pub(super) fn droid_take_app_command(self: &Rc<Self>, chat: &str) {
        let Some((target, seq)) = self.droid.borrow_mut().sessions.to_take(chat) else { return };
        let (me, chat) = (Rc::downgrade(self), chat.to_string());
        self.tasks.spawn(async move {
            let mut params = target.params();
            params["action"] = session_actions::take(seq);
            let answer = match call(DROID_SESSION_ACTION, params).await {
                Ok(answer) => answer,
                Err(why) => {
                    if let Some(b) = me.upgrade() {
                        b.droid.borrow_mut().sessions.untake(&chat, seq);
                    }
                    return eprintln!("zeron-zgx: plugins: chat {chat}'s command {seq} wasn't taken: {why}");
                }
            };
            let Some(taken) = session_actions::taken(&answer) else { return };
            let event = match taken {
                Taken::Event(event) => event,
                // (`ly`: a failure to open it is "Failed to hand off session".)
                Taken::Handoff { session } => match handoff(&me, &chat, &session, target.device.as_deref()).await {
                    Ok(new) => json!({ "kind": "handoff", "chat": new }),
                    Err(why) => json!({ "kind": "failed", "name": "handoff", "error": why }),
                },
            };
            if let Some(b) = me.upgrade() {
                let moved = b.droid.borrow_mut().sessions.event(&chat, event);
                if moved {
                    b.droid_publish();
                }
            }
        });
    }
}

/// `/handoff`'s new session `session` opened as a new chat beside chat
/// `chat` (its session on `device`), remembered as continuing it: the new
/// chat's id.
async fn handoff(me: &Weak<Bridge>, chat: &str, session: &str, device: Option<&str>) -> Result<String, String> {
    let source = crate::sessions::with_chats(|_, chats| source_of(chats, chat)).ok_or("No such chat")?;
    let new = crate::sessions::new_id();
    let config = session_actions::handoff_config(&source);
    make(&NewChat { source: &source, config, session, device, title: None, archive_source: false }, &new).await?;
    let from_session = source["harnessSessionId"].as_str().unwrap_or_default();
    if let Some(b) = me.upgrade() {
        b.droid.borrow_mut().sessions.continue_from(&new, session_actions::continues(&source, from_session));
    }
    Ok(new)
}

/// `HZd`'s steps for chat `chat` and the workflow `description`: the new
/// chat's id.
async fn create_skill_chat(chat: &str, description: &str) -> Result<String, String> {
    let (source, target) = chat_and_target(chat)?;
    let title = create_skill::fork_title(source["title"].as_str());
    let forked = act(&target, &DroidSessionAction::Fork { title: title.clone() }).await?;
    let fork = forked["newSessionId"].as_str().filter(|s| !s.is_empty()).ok_or("Droid forked no session")?.to_string();
    let device = target.device.clone();
    // (`Z8e`: the fork recorded in the app's list, with the source's folder,
    // before it loads.)
    let new = crate::sessions::new_id();
    let config = session_actions::skill_config(&source);
    make(&NewChat { source: &source, config, session: &fork, device: device.as_deref(), title: Some(&title), archive_source: false }, &new).await?;
    let fork = Target { session: fork, device: device.clone() };
    let skills = act(&fork, &DroidSessionAction::PrepareSkillCreation).await?;
    let skills: Vec<String> = serde_json::from_value(skills).unwrap_or_default();
    // (Factory names the folders on the session's machine: this device's
    // home when it hosts the chat, else `~`, as Factory falls back.)
    let home = device.is_none().then(|| std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok()).flatten();
    let text = create_skill::first_message(description, home.as_deref(), &skills);
    act(&fork, &DroidSessionAction::StartSkillCreation { text }).await?;
    Ok(new)
}

/// Factory's Fork Session for chat `chat` with `title`: an independent chat on
/// the forked session, the source left as it is (no archive, no pin move).
async fn fork_chat(chat: &str, title: &str) -> Result<String, String> {
    let (source, target) = chat_and_target(chat)?;
    let forked = act(&target, &DroidSessionAction::Fork { title: title.to_string() }).await?;
    let fork = forked["newSessionId"].as_str().filter(|s| !s.is_empty()).ok_or("Droid forked no session")?.to_string();
    let new = crate::sessions::new_id();
    let config = source["config"].clone();
    make(&NewChat { source: &source, config, session: &fork, device: target.device.as_deref(), title: Some(title), archive_source: false }, &new).await?;
    Ok(new)
}

/// Whether chat `chat` is an Antigravity chat offered Rewind (rewind.rs).
fn antigravity(chat: &str) -> bool {
    crate::sessions::with_chats(|here, chats| super::rewind::antigravity(chats, here, chat))
}

const ANTIGRAVITY_REWIND_POINTS: &str = "AntigravityRewindPoints";
const REWIND_ANTIGRAVITY_CHAT: &str = "RewindAntigravityChat";

/// Daemon: Antigravity chat `chat` rewound to just before the person's
/// message `message` (Droid's modal, `LZd`'s shape): the engine stops its
/// run, cuts Antigravity's conversation in place and makes the new chat on
/// it; then, as a Droid rewind, the source archived with `force` and its
/// pin moved. The new chat's id.
async fn rewind_antigravity_chat(chat: &str, message: &str) -> Result<String, String> {
    let new = crate::sessions::new_id();
    call(REWIND_ANTIGRAVITY_CHAT, json!({ "chatId": chat, "newChatId": new, "messageId": message })).await?;
    call(super::automations::MUTATE, json!({ "op": "setChatArchived", "chatId": chat, "archived": true, "force": true })).await?;
    crate::sessions::move_pin(chat, &new);
    Ok(new)
}

/// `LZd`'s steps (R:867180-867215) for chat `chat` and the person's message
/// `message` (Droid's id for it): the new chat's id. The session rewound to
/// just before it, files left as they are (`executeRewind`, `filesToRestore`
/// and `filesToDelete` empty), into a fork titled as the chat (`Z8e`
/// records that title: the rename); a chat made on the fork with the
/// source's folder and config, the source archived with `force` (Factory's
/// `{ force: true, suppressToast: true }`); then a pinned source's pin moved
/// to it (`togglePin(newSessionId, true)`, the source unpinned as GPUI's
/// `execute_droid_rewind` does), through the sidebar's own queue. The draft
/// and the opening are the plugin's (rewind.luau).
async fn rewind_chat(chat: &str, message: &str) -> Result<String, String> {
    let (source, target) = chat_and_target(chat)?;
    let title = super::rewind::fork_title(&source);
    let rewound = act(&target, &DroidSessionAction::Rewind { message_id: message.to_string(), fork_title: title.clone() }).await?;
    let fork = rewound["newSessionId"].as_str().filter(|s| !s.is_empty()).ok_or("Droid made no session")?.to_string();
    let new = crate::sessions::new_id();
    let config = source["config"].clone();
    make(&NewChat { source: &source, config, session: &fork, device: target.device.as_deref(), title: Some(&title), archive_source: true }, &new).await?;
    crate::sessions::move_pin(chat, &new);
    Ok(new)
}
