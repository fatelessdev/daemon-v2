//! Opening a Droid child (a workstream agent, a subagent, a mission worker)
//! as a chat of its own on Zeron's chat page (docs/adr/0004), as the Factory
//! desktop app opens any session id on its one session page (`o7e`). The
//! child chat is found when it exists, else made by the parent's host
//! (`OpenDroidChild`), then focused like any session the sidebar opens.
use super::*;
use crate::harness::children;
use zeron_proto::ChildKind;

/// What to open: the session, who started it, and what it is.
pub(super) struct DroidChild {
    /// The chat of the session that started it (the lead, the orchestrator,
    /// the chat that ran the Task tool).
    pub parent_chat_id: String,
    pub session_id: String,
    pub kind: ChildKind,
    /// Its name where the parent lists it ("Question Asker", "Worker #5: …").
    pub title: Option<String>,
    /// Its own folder, when it isn't the parent's (an agent's worktree).
    pub cwd: Option<String>,
}

impl Shell {
    /// Focus `child`'s chat, making it first if it has none yet.
    pub(super) fn open_droid_child(&mut self, child: DroidChild, cx: &mut Context<Self>) {
        let existing = {
            let state = self.state.read(cx);
            children::child_for_session(&state.chats, &child.parent_chat_id, &child.session_id)
                .map(|chat| chat.id.clone())
        };
        if let Some(chat_id) = existing {
            self.open_chat(chat_id, cx);
            return;
        }
        let (engine, device) = {
            let state = self.state.read(cx);
            let device = state
                .chats
                .iter()
                .find(|c| c.id == child.parent_chat_id)
                .map(|c| c.device_id.clone())
                .filter(|device| state.local_device_id.as_deref() != Some(device.as_str()));
            (state.engine().cloned(), device)
        };
        let Some(engine) = engine else {
            crate::toast::error(cx, "Daemon isn't connected to its engine yet.");
            return;
        };
        let mut params = serde_json::json!({
            "parentChatId": child.parent_chat_id,
            "sessionId": child.session_id,
            "kind": child.kind.as_str(),
            "title": child.title,
            "cwd": child.cwd,
        });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        cx.spawn(async move |this, cx| {
            let reply = engine.client().call(methods::OPEN_DROID_CHILD, params).await;
            let chat = reply
                .map_err(|error| error.to_string())
                .and_then(|value| serde_json::from_value::<zeron_proto::Chat>(value).map_err(|e| e.to_string()));
            this.update(cx, |shell, cx| match chat {
                Ok(chat) => {
                    let id = chat.id.clone();
                    shell.state.update(cx, |state, _| state.hold_until_listed(chat));
                    shell.open_chat(id, cx);
                }
                Err(error) => {
                    tracing::warn!(%error, "a Droid child didn't open");
                    crate::toast::error(cx, "Couldn't open that session.");
                }
            })
            .ok();
        })
        .detach();
    }

    /// The selected chat's Droid child kind, if it is one.
    pub(super) fn selected_droid_child(&self, cx: &App) -> Option<(children::Kind, zeron_proto::Chat)> {
        let state = self.state.read(cx);
        let chat = state.selected_chat_row()?;
        Some((children::kind(chat)?, chat.clone()))
    }

    /// Each render: the composer's placeholder and lock for the selected
    /// Droid session ([`children::placeholder`], [`children::composer_lock`]).
    pub(super) fn prepare_harness_prompt(&mut self, cx: &mut Context<Self>) {
        let kind = self.selected_droid_child(cx).map(|(kind, _)| kind);
        let lead = self
            .mission_v2_chat(cx)
            .is_some_and(|lead| lead == self.active_chat);
        let prompt = crate::composer::HarnessPrompt {
            placeholder: children::placeholder(kind, lead),
            lock: self.mission_composer_lock(cx),
        };
        self.composer
            .update(cx, |composer, cx| composer.set_harness_prompt(prompt, cx));
    }

    /// A Droid message's sender clicked (its routing header's key): open the
    /// session that sent it. False for a key that isn't a Droid sender's.
    pub(super) fn open_droid_sender(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        use zeron_proto::droid_session::DroidSender;
        let Some(sender) = DroidSender::from_chat_key(key, "") else {
            return false;
        };
        let known = self
            .state
            .read(cx)
            .chats
            .iter()
            .find(|c| c.harness_session_id.as_deref() == Some(sender.session_id()))
            .map(|c| c.id.clone());
        match (known, sender) {
            (Some(chat_id), _) => self.open_chat(chat_id, cx),
            (None, DroidSender::Agent { session_id, .. }) => self.open_mission_v2_agent(session_id, cx),
            (None, DroidSender::Orchestrator { .. }) => {}
        }
        true
    }
}
