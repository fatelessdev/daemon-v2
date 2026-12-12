//! Daemon: a Droid chat's session actions for the Droid plugin (findings
//! 5.24, "What the proxy must add"), the pure part; the bridge calls the
//! engine (session_actions_bridge.rs).
//!
//! - `session_act { chat, action }`: one of the engine's `DroidSessionAction`s
//!   on the chat's session (its id and device filled from the chat, as the
//!   session watch finds them), for the actions a plugin may ask.
//! - `context_breakdown { chat }`: Factory's breakdown (`vv` R:875740-875758
//!   asks `getContextBreakdown` each time the modal opens), shaped
//!   (context_breakdown.rs).
//! - `create_skill { chat, description }`: the desktop app's `HZd`
//!   (R:867461-867505): the session forked as "[skill-creation] Skill
//!   Creation: …" (`$Zd`), a chat made on the fork (new_chat.rs, the source
//!   kept: Factory neither archives it nor moves its pin), the fork loaded,
//!   in Spec mode, its skills listed, then Factory's first message sent there
//!   (`addUserMessage`); answered `{ chat }` for the plugin to open.
//! - `fork { chat, title }`: Factory's Fork Session (`forkSession`, deviation
//!   23): the session forked with `title`, an independent chat made on the
//!   fork (new_chat.rs, the source kept: no archive, no pin move); answered
//!   `{ chat }` for the plugin to open.
//! - `rewind { chat, message }`: the desktop app's `LZd` (R:867180-867215,
//!   rewind.rs): the session rewound to just before the message into a fork
//!   titled as the chat, a chat made on the fork, the pin moved to it, the
//!   source archived with `force`; answered `{ chat }` for the plugin to open
//!   with the message's words in its composer.
//!
//! And what a taken app command comes to (`Taken`): `/compress`, `/handoff`
//! and `/create-skill` run by the Droid driver (crates/harness/src/droid/
//! app_commands.rs) and taken once by the window that shows the chat.

use serde_json::{Value as Json, json};
use zeron_proto::droid_session::AppCommand;

/// The actions a plugin may ask through `session_act` (5.24's list; a
/// folder change needs its chat and waits in the backlog, user Q11; a
/// rewind is `rewind`'s, which makes its chat).
/// Daemon: and a MessageUser lead's thread reply (`replyInThread`,
/// threads.luau).
const ACTIONS: &[&str] = &[
    "rewindPoints",
    "markdown",
    "contextBreakdown",
    "fork",
    "skills",
    "pauseLoop",
    "resumeLoop",
    "stopLoop",
    "clearAttention",
    "replyInThread",
];

/// A session op a plugin asked.
#[derive(Debug, PartialEq)]
pub enum Op {
    Act { chat: String, action: Json },
    Breakdown { chat: String },
    CreateSkill { chat: String, description: String },
    Fork { chat: String, title: String },
    /// Daemon (B15b): `rewind { chat, message }`, the desktop app's `LZd`
    /// (rewind.rs, session_actions_bridge.rs `rewind_chat`).
    Rewind { chat: String, message: String },
}

/// What `droid_call`'s `op` asks of a chat's session, if it's one of these.
pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    let chat = || {
        asked["chat"].as_str().map(str::trim).filter(|c| !c.is_empty()).map(str::to_owned).ok_or_else(|| "Which chat?".to_string())
    };
    Some(match op {
        "session_act" => chat().and_then(|chat| {
            let kind = asked["action"]["kind"].as_str().unwrap_or_default();
            if ACTIONS.contains(&kind) {
                Ok(Op::Act { chat, action: asked["action"].clone() })
            } else {
                Err(format!("Not a session action a plugin may ask: {kind:?}"))
            }
        }),
        "context_breakdown" => chat().map(|chat| Op::Breakdown { chat }),
        "create_skill" => chat().and_then(|chat| {
            // (`Cdc`'s Start is disabled while the field is empty; `HZd`
            // takes it trimmed.)
            let description = asked["description"].as_str().map(str::trim).filter(|d| !d.is_empty());
            let description = description.ok_or("Describe the workflow you want to capture (one sentence is enough).")?;
            Ok(Op::CreateSkill { chat, description: description.to_owned() })
        }),
        "fork" => chat().and_then(|chat| {
            let title = asked["title"].as_str().map(str::trim).filter(|t| !t.is_empty());
            let title = title.ok_or("Give the session a title.")?;
            Ok(Op::Fork { chat, title: title.to_owned() })
        }),
        "rewind" => chat().and_then(|chat| {
            // (`fWd`'s Rewind is disabled with no message picked.)
            let message = asked["message"].as_str().map(str::trim).filter(|m| !m.is_empty()).ok_or("Which message?")?;
            Ok(Op::Rewind { chat, message: message.to_owned() })
        }),
        _ => return None,
    })
}

/// The action taking app command `seq`'s outcome, once.
pub fn take(seq: u64) -> Json {
    json!({ "kind": "takeAppCommand", "seq": seq })
}

/// What a taken app command asks the window to do.
#[derive(Debug, PartialEq)]
pub enum Taken {
    /// Tell the plugin (an event on the chat): a compression's count, a
    /// failure, `/create-skill`'s dialog.
    Event(Json),
    /// `/handoff`'s new session, to make a chat for and open (`ly`).
    Handoff { session: String },
}

/// What `TakeAppCommand` answered (null: nothing to take), as the window
/// acts on it: `/compress` a toast (deviation 43's count), a failure
/// Factory's toast (`S3`/`ly`: "Failed to compress session" / "Failed to
/// hand off session" with the error), `/handoff` a new chat, `/create-skill`
/// its dialog with the text (`J1`: `w1(args?.trim() ?? "")`),
/// `/rewind-conversation` the rewind modal at its list (`sb`: `nA()`).
pub fn taken(answer: &Json) -> Option<Taken> {
    let command: AppCommand = serde_json::from_value(answer.clone()).ok()?;
    if let Some(error) = command.error {
        return Some(Taken::Event(json!({ "kind": "failed", "name": command.name, "error": error })));
    }
    Some(match command.name.as_str() {
        "compress" => Taken::Event(json!({ "kind": "compressed", "removed": command.removed.unwrap_or(0) })),
        "handoff" => match command.new_session {
            Some(session) => Taken::Handoff { session },
            None => Taken::Event(json!({ "kind": "failed", "name": "handoff", "error": "Droid made no new session" })),
        },
        "create-skill" => Taken::Event(json!({ "kind": "create_skill", "text": command.text.unwrap_or_default() })),
        "rewind-conversation" => Taken::Event(json!({ "kind": "rewind_conversation" })),
        _ => return None,
    })
}

/// The new chat a handoff's session opens in: the source chat's config as
/// it is (GPUI's `droid_handoff`; Droid carries the source's settings over,
/// droid/src/hooks/compaction/flows.ts 153-166), unnamed (Droid's title).
pub fn handoff_config(source: &Json) -> Json {
    source["config"].clone()
}

/// The new chat a skill-creation fork opens in: the source's config in Spec
/// mode (`HZd` step 4, `interactionMode: Spec`, which Zeron's plan toggle
/// shows as `plan`), never a mission (GPUI's `start_droid_skill_creation`).
pub fn skill_config(source: &Json) -> Json {
    let mut config = source["config"].clone();
    config["plan"] = json!(true);
    if let Some(options) = config["modelOptions"].as_object_mut() {
        options.remove(zeron_proto::mission::MISSION_MODE_OPTION);
    }
    config
}

/// Where a handoff's note links to (`xn`, R:874909, read as the title map
/// `Ds[xn] ?? xn`): the source chat, named by its title, else its session.
pub fn continues(source: &Json, session: &str) -> Json {
    let title = source["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).unwrap_or(session);
    json!({ "chat": source["id"], "title": title })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plugin_asks_only_the_listed_actions_of_a_named_chat() {
        let act = |action: Json| call("session_act", &json!({ "chat": "c", "action": action })).unwrap();
        assert_eq!(act(json!({ "kind": "rewindPoints" })), Ok(Op::Act { chat: "c".into(), action: json!({ "kind": "rewindPoints" }) }));
        assert!(act(json!({ "kind": "queueMessage", "text": "x" })).is_err(), "a message goes through the composer");
        assert!(act(json!({ "kind": "compact", "handoff": false })).is_err(), "the commands are the driver's");
        assert!(act(json!({ "kind": "takeAppCommand", "seq": 1 })).is_err(), "taken by the window only");
        assert!(act(json!({ "kind": "rewind", "messageId": "m", "forkTitle": "t" })).is_err(), "`rewind` makes its chat");
        assert_eq!(call("rewind", &json!({ "chat": "c", "message": " m-1 " })).unwrap(), Ok(Op::Rewind { chat: "c".into(), message: "m-1".into() }));
        assert!(call("rewind", &json!({ "chat": "c", "message": "" })).unwrap().is_err());
        assert!(call("context_breakdown", &json!({})).unwrap().is_err());
        assert_eq!(call("context_breakdown", &json!({ "chat": "c" })).unwrap(), Ok(Op::Breakdown { chat: "c".into() }));
        assert_eq!(
            call("create_skill", &json!({ "chat": "c", "description": "  Triage CI " })).unwrap(),
            Ok(Op::CreateSkill { chat: "c".into(), description: "Triage CI".into() })
        );
        assert!(call("create_skill", &json!({ "chat": "c", "description": "  " })).unwrap().is_err());
        assert!(call("workstreams", &json!({})).is_none());
    }

    #[test]
    fn a_taken_command_says_what_it_came_to() {
        let t = |v: Json| taken(&v);
        assert_eq!(t(Json::Null), None);
        assert_eq!(t(json!({ "seq": 1, "name": "compress", "removed": 12 })), Some(Taken::Event(json!({ "kind": "compressed", "removed": 12 }))));
        assert_eq!(
            t(json!({ "seq": 1, "name": "compress", "error": "Wait for the current turn to finish before compressing." })),
            Some(Taken::Event(json!({ "kind": "failed", "name": "compress", "error": "Wait for the current turn to finish before compressing." })))
        );
        assert_eq!(t(json!({ "seq": 2, "name": "handoff", "newSession": "s-9", "removed": 4 })), Some(Taken::Handoff { session: "s-9".into() }));
        assert_eq!(t(json!({ "seq": 3, "name": "create-skill", "text": "Triage CI" })), Some(Taken::Event(json!({ "kind": "create_skill", "text": "Triage CI" }))));
        assert_eq!(t(json!({ "seq": 4, "name": "rewind-conversation" })), Some(Taken::Event(json!({ "kind": "rewind_conversation" }))));
        assert_eq!(t(json!({ "seq": 3, "name": "create-skill" })), Some(Taken::Event(json!({ "kind": "create_skill", "text": "" }))));
    }

    #[test]
    fn the_new_chats_config_and_note() {
        let source = json!({ "id": "src", "title": " ", "config": { "plan": false, "modelOptions": { "missionMode": "v1", "autonomy": "high" } } });
        assert_eq!(handoff_config(&source), source["config"]);
        assert_eq!(skill_config(&source), json!({ "plan": true, "modelOptions": { "autonomy": "high" } }));
        assert_eq!(continues(&source, "s-1"), json!({ "chat": "src", "title": "s-1" }), "no title: its id");
        assert_eq!(continues(&json!({ "id": "src", "title": "Parser" }), "s-1")["title"], "Parser");
    }
}
