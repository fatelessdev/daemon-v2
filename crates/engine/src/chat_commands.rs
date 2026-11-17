//! Daemon: the chat a `/` list is asked for (`ListCommands` with its
//! `chatId`, as zgx's `chat.invocations` asks), handed to the harness's
//! [`zeron_harness::Harness::chat_commands`]. The list depends on the chat:
//! a Droid child chat is offered no `/rewind-conversation` (Factory's `e2`,
//! R:875760), and a session's own commands and skills are that session's
//! (the desktop app's `listCommands(session)`, R:769418).
use zeron_harness::ChatCommands;
use zeron_proto::{Chat, HarnessId};

/// `chat` as `harness` sees it: its session there, once it has one, and its
/// run options stamped as dispatch stamps a run's (`sessions.rs`
/// `stamp_child_chat`). A chat that's gone asks as a new one.
pub(crate) fn for_chat(chat: Option<&Chat>, harness: HarnessId) -> ChatCommands {
    let Some(chat) = chat else {
        return ChatCommands::default();
    };
    let session = chat
        .harness_session_id
        .clone()
        .filter(|s| !s.is_empty())
        .filter(|_| {
            chat.harness_session_harness
                .as_deref()
                .is_none_or(|h| HarnessId::from_slug(h) == Some(harness))
        });
    let mut model_options = chat
        .config
        .as_ref()
        .filter(|config| config.harness == harness)
        .map(|config| config.model_options.clone())
        .unwrap_or_default();
    zeron_proto::mission::stamp_child_chat(
        &mut model_options,
        harness == HarnessId::Droid && chat.parent_chat_id.is_some(),
    );
    ChatCommands { session, model_options }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(parent: Option<&str>, session: Option<&str>, harness: Option<&str>) -> Chat {
        let mut chat: Chat = serde_json::from_value(serde_json::json!({
            "id": "c", "deviceId": "d", "title": null, "archived": false, "cwd": null,
            "branch": null, "checkoutId": null, "lastMessagePreview": null,
            "lastMessageAt": null, "createdAt": "2026-11-17T00:00:00Z",
            "config": {"harness": zeron_proto::DROID_SLUG, "model": "m", "reasoning": null,
                "sandbox": "workspace-write", "modelOptions": {"missionMode": "v2"}},
        }))
        .expect("chat");
        chat.parent_chat_id = parent.map(Into::into);
        chat.harness_session_id = session.map(Into::into);
        chat.harness_session_harness = harness.map(Into::into);
        chat
    }

    #[test]
    fn a_droid_child_chat_asks_with_the_child_stamp_and_its_session() {
        let asked = for_chat(Some(&chat(Some("lead"), Some("s-1"), Some(zeron_proto::DROID_SLUG))), HarnessId::Droid);
        assert!(zeron_proto::mission::child_chat(&asked.model_options), "{asked:?}");
        assert_eq!(asked.session.as_deref(), Some("s-1"));
        assert_eq!(asked.model_options.get("missionMode"), Some(&serde_json::json!("v2")));
    }

    #[test]
    fn a_top_chat_has_no_stamp_and_a_session_elsewhere_is_not_its() {
        let asked = for_chat(Some(&chat(None, Some("s-1"), Some("codex"))), HarnessId::Droid);
        assert!(!zeron_proto::mission::child_chat(&asked.model_options));
        assert_eq!(asked.session, None);
        let asked = for_chat(Some(&chat(Some("lead"), Some(""), None)), HarnessId::Codex);
        assert!(!zeron_proto::mission::child_chat(&asked.model_options), "only Droid's runs are stamped");
        assert!(asked.model_options.is_empty(), "another harness's options aren't this one's");
        assert_eq!(asked.session, None);
    }
}
