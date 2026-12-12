//! A Droid session another session started (a workstream agent, a subagent,
//! a mission worker), opened as a child chat of its parent's chat and bound
//! to that session (docs/adr/0004). The desktop app opens any session id on
//! its one session page (`o7e`); in Daemon that page is a chat, so the child
//! gets a chat row the first time it's opened, and the same row after that.
use zeron_proto::droid_session::{AUTONOMY_OPTION, Autonomy, DroidSessionSettings, SCRIPT_MODE_OPTION};
use zeron_proto::{Chat, ChatConfig, HarnessId};

/// The child chat already bound to `session` under `parent`, if there is one
/// (an archived one included: opening it again shows the same chat).
pub(crate) fn existing<'a>(chats: &'a [Chat], parent: &str, session: &str) -> Option<&'a Chat> {
    chats.iter().find(|chat| {
        chat.parent_chat_id.as_deref() == Some(parent)
            && chat.harness_session_id.as_deref() == Some(session)
            && chat.harness_session_harness.as_deref().is_none_or(|h| h == HarnessId::Droid.as_str())
    })
}

/// The child's settings: its parent's Droid settings, without the mode that
/// makes the parent a mission's orchestrator or a workstream's lead. The
/// child is neither; its own session keeps the model it runs on.
pub(crate) fn child_config(parent: &Chat) -> Option<ChatConfig> {
    let mut config = parent.config.clone()?;
    config.harness = HarnessId::Droid;
    config.model_options.remove(zeron_proto::mission::MISSION_MODE_OPTION);
    config.model_options.remove(SCRIPT_MODE_OPTION);
    config.plan = false;
    Some(config)
}

/// The child runs on what its session runs on, as the desktop app's model
/// selector shows a session's own (`settings_updated` → `setModelId`): its
/// model, reasoning and autonomy, not its parent's. Without this the first
/// message would push the lead's model onto an agent that runs on the
/// workstream's agent model.
pub(crate) fn seed(config: &mut ChatConfig, settings: &DroidSessionSettings) {
    if let Some(model) = settings.model_id.as_deref().filter(|m| !m.is_empty()) {
        config.model = Some(model.to_owned());
    }
    config.reasoning = settings
        .reasoning_effort
        .as_deref()
        .and_then(|effort| serde_json::from_value(serde_json::json!(effort)).ok());
    if let Some(level) = settings.autonomy_level.as_deref().and_then(Autonomy::from_wire) {
        config
            .model_options
            .insert(AUTONOMY_OPTION.to_owned(), serde_json::json!(level.wire()));
        config.access = level.access();
    }
    config.plan = settings.interaction_mode.as_deref() == Some("spec");
}

/// A mission worker's first message is its orchestrator's assignment
/// ("## Your Assigned Feature", Droid's `mission/prompts.ts`), which Droid
/// files as a plain user message. In the worker's chat it reads as the
/// orchestrator's, as a workstream agent's assignment does from its
/// `sender` (Zeron's routing header, keyed to `orchestrator`'s session).
pub(crate) fn attribute_assignment(entries: &mut [zeron_doc::SessionMessageEntry], orchestrator: &str) {
    use zeron_doc::{MessagePart, MessageRole};
    let Some(first) = entries.iter_mut().find(|e| e.role == MessageRole::User) else {
        return;
    };
    let Some(MessagePart::Text { text, .. }) = first.parts.iter_mut().find(|p| matches!(p, MessagePart::Text { .. })) else {
        return;
    };
    if zeron_proto::agent_messages::agent_message_sender(text).is_some() {
        return;
    }
    let sender = zeron_proto::droid_session::DroidSender::Orchestrator { session_id: orchestrator.to_owned() };
    *text = zeron_proto::agent_messages::agent_message(sender.label(), &sender.chat_key(), text);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(id: &str, parent: Option<&str>, session: Option<&str>) -> Chat {
        let mut chat: Chat = serde_json::from_value(serde_json::json!({
            "id": id, "deviceId": "d", "title": null, "archived": false, "cwd": null,
            "branch": null, "checkoutId": null, "config": null, "lastMessagePreview": null,
            "lastMessageAt": null, "createdAt": "2026-11-05T00:00:00Z",
        }))
        .expect("chat");
        chat.parent_chat_id = parent.map(Into::into);
        chat.harness_session_id = session.map(Into::into);
        chat
    }

    #[test]
    fn finds_the_child_bound_to_the_session_under_its_parent() {
        let chats = vec![
            chat("lead", None, Some("s-lead")),
            chat("other-lead-child", Some("other"), Some("s-agent")),
            chat("child", Some("lead"), Some("s-agent")),
        ];
        assert_eq!(existing(&chats, "lead", "s-agent").map(|c| c.id.as_str()), Some("child"));
        assert!(existing(&chats, "lead", "s-new").is_none());
    }

    #[test]
    fn a_session_another_harness_owns_is_not_the_child() {
        let mut other = chat("child", Some("lead"), Some("s-agent"));
        other.harness_session_harness = Some("codex".into());
        assert!(existing(&[other], "lead", "s-agent").is_none());
    }

    #[test]
    fn the_child_drops_the_lead_and_orchestrator_mode() {
        let mut lead = chat("lead", None, None);
        let mut config: ChatConfig = serde_json::from_value(serde_json::json!({
            "harness": zeron_proto::DROID_SLUG, "model": "m", "reasoning": null, "sandbox": "workspace-write",
            "modelOptions": {"missionMode": "v2", "autonomy": "high", "scriptMode": "on"}, "plan": true,
        }))
        .expect("config");
        config.plan = true;
        lead.config = Some(config);
        let child = child_config(&lead).expect("config");
        assert!(!zeron_proto::mission::mission_v2(&child.model_options));
        assert!(!child.model_options.contains_key(SCRIPT_MODE_OPTION));
        assert_eq!(child.model_options.get("autonomy"), Some(&serde_json::json!("high")));
        assert_eq!(child.model.as_deref(), Some("m"));
        assert!(!child.plan);
    }

    #[test]
    fn the_child_runs_on_its_sessions_own_settings() {
        let mut lead = chat("lead", None, None);
        lead.config = Some(
            serde_json::from_value(serde_json::json!({
                "harness": zeron_proto::DROID_SLUG, "model": "lead-model", "reasoning": "high", "sandbox": "workspace-write",
                "modelOptions": {"missionMode": "v2", "droidAutonomy": "high"},
            }))
            .expect("config"),
        );
        let mut child = child_config(&lead).expect("config");
        let settings: DroidSessionSettings = serde_json::from_value(serde_json::json!({
            "modelId": "agent-model", "reasoningEffort": "xhigh", "autonomyLevel": "low", "interactionMode": "auto",
        }))
        .expect("settings");
        seed(&mut child, &settings);
        assert_eq!(child.model.as_deref(), Some("agent-model"));
        assert_eq!(child.reasoning, Some(zeron_proto::ReasoningLevel::XHigh));
        assert_eq!(child.model_options.get(AUTONOMY_OPTION), Some(&serde_json::json!("low")));
        assert_eq!(child.access, zeron_proto::AccessMode::AutoAcceptEdits);
        assert!(!child.plan);
        // A level Zeron has no name for leaves the model's default.
        let mut other = child_config(&lead).expect("config");
        seed(&mut other, &serde_json::from_value(serde_json::json!({"reasoningEffort": "dynamic"})).expect("settings"));
        assert_eq!(other.reasoning, None);
        assert_eq!(other.model.as_deref(), Some("lead-model"));
    }

    #[test]
    fn a_workers_assignment_reads_as_its_orchestrators() {
        use zeron_doc::{MessagePart, MessageRole, SessionMessageEntry};
        let entry = |id: &str, role, text: &str| SessionMessageEntry {
            id: id.into(),
            role,
            parts: vec![MessagePart::Text { id: "t".into(), text: text.into() }],
            created_at: 0,
            device_id: "d".into(),
            status: None,
            continuation_of: None,
            duration_ms: None,
        };
        let mut entries = vec![
            entry("a", MessageRole::User, "## Your Assigned Feature"),
            entry("b", MessageRole::Assistant, "On it"),
            entry("c", MessageRole::User, "later"),
        ];
        attribute_assignment(&mut entries, "orch");
        let MessagePart::Text { text, .. } = &entries[0].parts[0] else { panic!() };
        let (sender, body) = zeron_proto::agent_messages::agent_message_sender(text).expect("header");
        assert_eq!(body, "## Your Assigned Feature");
        assert_eq!(
            zeron_proto::droid_session::DroidSender::from_chat_key(&sender.chat_id, &sender.title),
            Some(zeron_proto::droid_session::DroidSender::Orchestrator { session_id: "orch".into() })
        );
        let MessagePart::Text { text, .. } = &entries[2].parts[0] else { panic!() };
        assert_eq!(text, "later");
        // Twice changes nothing.
        let before = entries.clone();
        attribute_assignment(&mut entries, "orch");
        assert_eq!(entries, before);
    }
}

