//! Daemon: where the Droid plugin offers "Copy as Markdown" (B15c), as the
//! Factory desktop app's session menu offers it (`St` R:465696-465708, its
//! guard `!Ye && ie && ne`, `Ye = tabMenu?.isMissionAgent`, R:465545): on a
//! Droid chat that isn't a mission's agent. On Daemon a mission's agent is
//! a child chat (`parentChatId`, crates/engine/src/droid_child.rs) of a
//! chat in Mission mode, Droid 1.0's or a Missions 2.0 lead's. The text is
//! Droid's driver's (crates/harness/src/droid/session_markdown.rs), asked
//! through `session_act { kind = "markdown" }`.

use serde_json::Value as Json;

/// Whether chat `chat` among the window's `chats` is a mission's agent.
pub fn mission_agent(chats: &Json, chat: &str) -> bool {
    let all = chats.as_array().map(Vec::as_slice).unwrap_or_default();
    let find = |id: &str| all.iter().find(|c| c["id"].as_str() == Some(id));
    let Some(parent) = find(chat).and_then(|c| c["parentChatId"].as_str()).filter(|p| !p.is_empty()) else {
        return false;
    };
    find(parent).is_some_and(|p| {
        p["config"]["modelOptions"][zeron_proto::mission::MISSION_MODE_OPTION].as_str().is_some_and(|m| !m.is_empty())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_missions_agent_is_a_child_of_a_chat_in_mission_mode() {
        let chats = json!([
            { "id": "lead", "config": { "modelOptions": { "missionMode": "v2" } } },
            { "id": "mission", "config": { "modelOptions": { "missionMode": "on" } } },
            { "id": "plain", "config": {} },
            { "id": "worker", "parentChatId": "lead" },
            { "id": "agent", "parentChatId": "mission" },
            { "id": "subagent", "parentChatId": "plain" },
        ]);
        assert!(mission_agent(&chats, "worker") && mission_agent(&chats, "agent"));
        assert!(!mission_agent(&chats, "lead"), "the lead itself copies");
        assert!(!mission_agent(&chats, "subagent"), "a plain chat's child isn't a mission's agent");
        assert!(!mission_agent(&chats, "plain") && !mission_agent(&chats, "gone"));
    }
}
