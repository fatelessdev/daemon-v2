//! What a message typed while a Droid session works does, as the Factory
//! desktop app sends it: Enter steers it into the running turn (Droid's
//! `queuePlacement: end_of_turn`), Ctrl/Cmd+Enter queues it for after the
//! turn (`end_of_loop`; renderer `renderer-index.js:335021`, `:876966`).
//! Zeron's queue carries both: a row that isn't held steers at the next
//! boundary, a held one waits for the turn to end. Other harnesses keep
//! Zeron's own default (held).
use zeron_proto::{Chat, HarnessId};

/// Whether a message sent to `chat` while it works waits for the turn to
/// end. `modified`: sent with Ctrl/Cmd+Enter.
pub fn hold_for_turn_end(chat: Option<&Chat>, harness_mode: bool, modified: bool) -> bool {
    if harness_mode && chat.is_some_and(is_droid) {
        modified
    } else {
        true
    }
}

fn is_droid(chat: &Chat) -> bool {
    chat.config.as_ref().is_some_and(|c| c.harness == HarnessId::Droid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(harness: HarnessId) -> Chat {
        let mut chat: Chat = serde_json::from_value(serde_json::json!({
            "id": "c",
            "deviceId": "d",
            "title": null,
            "archived": false,
            "cwd": null,
            "branch": null,
            "checkoutId": null,
            "config": null,
            "lastMessagePreview": null,
            "lastMessageAt": null,
            "createdAt": "2026-11-01T00:00:00Z",
        }))
        .unwrap();
        chat.config = Some(zeron_proto::ChatConfig {
            harness,
            model: None,
            reasoning: None,
            model_options: Default::default(),
            sandbox: zeron_proto::SandboxLevel::WorkspaceWrite,
            access: Default::default(),
            plan: false,
        });
        chat
    }

    #[test]
    fn enter_steers_a_droid_chat_and_ctrl_enter_waits() {
        let droid = chat(HarnessId::Droid);
        assert!(!hold_for_turn_end(Some(&droid), true, false));
        assert!(hold_for_turn_end(Some(&droid), true, true));
        let codex = chat(HarnessId::Codex);
        assert!(hold_for_turn_end(Some(&codex), false, false), "Zeron mode keeps Zeron's default");
    }
}
