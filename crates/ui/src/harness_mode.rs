//! Harness mode: Daemon's home for Droid beside Zeron's own screens
//! (docs/design/harness-mode.md). Both modes are views of one store; a chat
//! belongs to harness mode exactly when it runs Droid, so the split needs no
//! field of its own. Neither mode lists, searches or offers the other's
//! sessions or harness.
use zeron_proto::{Chat, HarnessId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    #[default]
    Zeron,
    Harness,
}

impl Mode {
    pub fn from_setting(harness: bool) -> Self {
        if harness { Self::Harness } else { Self::Zeron }
    }

    pub fn is_harness(self) -> bool {
        self == Self::Harness
    }

    pub fn other(self) -> Self {
        match self {
            Self::Zeron => Self::Harness,
            Self::Harness => Self::Zeron,
        }
    }

    /// The mode a harness's chats live in.
    pub fn of_harness(harness: HarnessId) -> Self {
        if harness == HarnessId::Droid {
            Self::Harness
        } else {
            Self::Zeron
        }
    }

    /// The mode a chat lives in. A chat without a config (rows written
    /// before configs) is a Zeron chat: Droid chats always carry one.
    pub fn of_chat(chat: &Chat) -> Self {
        chat.config
            .as_ref()
            .map_or(Self::Zeron, |config| Self::of_harness(config.harness))
    }

    pub fn admits(self, chat: &Chat) -> bool {
        Self::of_chat(chat) == self
    }

    /// Whether this mode's pickers offer `harness`.
    pub fn offers(self, harness: HarnessId) -> bool {
        Self::of_harness(harness) == self
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Zeron => "Zeron",
            Self::Harness => "Droid",
        }
    }
}

/// A Droid chat that leads a mission, of either kind. Harness mode lists
/// these on the Missions page, not with the sessions.
pub fn is_mission(chat: &Chat) -> bool {
    is_mission_v1(chat) || is_mission_v2(chat)
}

/// A Droid chat in Mission mode: a Missions 1.0 orchestrator.
pub fn is_mission_v1(chat: &Chat) -> bool {
    chat.config.as_ref().is_some_and(|config| {
        config.harness == HarnessId::Droid
            && zeron_proto::mission::mission_mode(&config.model_options)
    })
}

/// A Droid chat that is a Missions 2.0 lead.
pub fn is_mission_v2(chat: &Chat) -> bool {
    chat.config.as_ref().is_some_and(|config| {
        config.harness == HarnessId::Droid
            && zeron_proto::mission::mission_v2(&config.model_options)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(harness: Option<HarnessId>) -> Chat {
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
        chat.config = harness.map(|harness| zeron_proto::ChatConfig {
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
    fn droid_chats_live_in_harness_mode_and_the_rest_in_zeron_mode() {
        assert!(Mode::Harness.admits(&chat(Some(HarnessId::Droid))));
        assert!(!Mode::Zeron.admits(&chat(Some(HarnessId::Droid))));
        assert!(Mode::Zeron.admits(&chat(Some(HarnessId::Codex))));
        assert!(!Mode::Harness.admits(&chat(Some(HarnessId::ClaudeCode))));
        assert!(Mode::Zeron.admits(&chat(None)));
        assert!(Mode::Harness.offers(HarnessId::Droid));
        assert!(!Mode::Zeron.offers(HarnessId::Droid));
        assert!(Mode::Zeron.offers(HarnessId::Codex));
    }
}
