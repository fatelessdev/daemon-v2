//! Daemon: the one way the Droid plugin's session actions make a chat for a
//! Droid session another one led to (findings 5.24, "What the proxy must
//! add" 2; 5.16): a handoff's new session, a skill-creation fork, and next
//! a rewind's fork (B15b). As the Factory desktop app opens the session it
//! made (`ly` R:876201-876232, `HZd` R:867461-867505, `LZd` R:867180-867215)
//! and the GPUI app made its chat (shell/droid_session.rs `droid_handoff`,
//! shell/droid_create_skill.rs): a chat with the source chat's folder and
//! config, in its project (its space) or else on its device; bound to the
//! session (on the source's device when that isn't this one); renamed when
//! titled; and the source archived with `force` when asked (rewind's,
//! `LZd` step 5). Opening it and its draft are the plugin's (`zeron.open`,
//! `zeron.compose`); moving the pin is rewind's (sessions.rs `move_pin`).

use serde_json::{Value as Json, json};

use super::automations::{BIND_DROID_SESSION, MUTATE};

/// A chat to make for Droid session `session`.
pub struct NewChat<'a> {
    /// The chat it comes from, as the window's chats hold it.
    pub source: &'a Json,
    /// Its config: the source's, as the action adjusts it.
    pub config: Json,
    pub session: &'a str,
    /// The device hosting the source's session, when not this one.
    pub device: Option<&'a str>,
    pub title: Option<&'a str>,
    /// The source archived after (rewind's), with `force`.
    pub archive_source: bool,
}

impl NewChat<'_> {
    /// The engine calls that make it as chat `chat`, in order.
    pub fn calls(&self, chat: &str) -> Vec<(&'static str, Json)> {
        let cwd = self.source["cwd"].as_str().unwrap_or_default();
        let mut create = json!({ "op": "createChat", "chatId": chat, "cwd": cwd, "config": self.config });
        match self.source["spaceId"].as_str() {
            Some(space) => create["spaceId"] = json!(space),
            None => create["deviceId"] = self.source["deviceId"].clone(),
        }
        let mut bind = json!({ "chatId": chat, "sessionId": self.session, "cwd": cwd });
        if let Some(device) = self.device {
            bind["targetDeviceId"] = json!(device);
        }
        let mut calls = vec![(MUTATE, create), (BIND_DROID_SESSION, bind)];
        if let Some(title) = self.title.map(str::trim).filter(|t| !t.is_empty()) {
            calls.push((MUTATE, json!({ "op": "renameChat", "chatId": chat, "title": title })));
        }
        if self.archive_source {
            let source = self.source["id"].clone();
            calls.push((MUTATE, json!({ "op": "setChatArchived", "chatId": source, "archived": true, "force": true })));
        }
        calls
    }
}

/// Chat `chat` as the window's chats hold it.
pub fn source_of(chats: &Json, chat: &str) -> Option<Json> {
    chats.as_array()?.iter().find(|c| c["id"].as_str() == Some(chat)).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(space: Option<&str>) -> Json {
        let mut c = json!({ "id": "src", "deviceId": "dev-2", "cwd": "C:/work", "title": "Parser", "config": { "harness": "acp.daemon-droid", "model": "m" } });
        if let Some(space) = space {
            c["spaceId"] = json!(space);
        }
        c
    }

    #[test]
    fn a_chat_is_made_where_its_source_is_and_bound_to_the_session() {
        let source = source(None);
        let new = NewChat { source: &source, config: source["config"].clone(), session: "s-2", device: Some("dev-2"), title: None, archive_source: false };
        let calls = new.calls("chat-9");
        let methods: Vec<&str> = calls.iter().map(|(m, _)| *m).collect();
        assert_eq!(methods, [MUTATE, BIND_DROID_SESSION], "no title, no rename");
        assert_eq!(calls[0].1, json!({ "op": "createChat", "chatId": "chat-9", "cwd": "C:/work", "config": source["config"], "deviceId": "dev-2" }));
        assert_eq!(calls[1].1, json!({ "chatId": "chat-9", "sessionId": "s-2", "cwd": "C:/work", "targetDeviceId": "dev-2" }));
    }

    #[test]
    fn titled_in_its_project_and_the_source_archived_when_asked() {
        let source = source(Some("space-1"));
        let new = NewChat { source: &source, config: json!({}), session: "s-2", device: None, title: Some(" Fork "), archive_source: true };
        let calls = new.calls("chat-9");
        assert_eq!((&calls[0].1["spaceId"], &calls[0].1["deviceId"]), (&json!("space-1"), &Json::Null));
        assert!(calls[1].1.get("targetDeviceId").is_none());
        assert_eq!(calls[2].1, json!({ "op": "renameChat", "chatId": "chat-9", "title": "Fork" }));
        assert_eq!(calls[3].1, json!({ "op": "setChatArchived", "chatId": "src", "archived": true, "force": true }));
    }
}
