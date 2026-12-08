//! Daemon: rewinding a Droid chat to one of the person's messages (B15b,
//! findings 5.24 "Rewind"), the pure part; the bridge runs the steps
//! (session_actions_bridge.rs `rewind_chat`) and the plugin draws the button
//! and the modal (plugins-builtin/droid/rewind.luau).
//!
//! - Where it's offered, as the Factory desktop app's `nb` (R:875789: `cd &&
//!   !Xs && e2`, `e2` R:875760): not in a mission (`hasMission`,
//!   `missionHeader`, `isMissionSessionExpected`: a chat in Mission mode,
//!   Droid 1.0's or a Missions 2.0 lead's, whose mission state Factory keeps
//!   alike, `missionVersion` R:1065028), not on a worker, a child session or
//!   a session another session called (`isWorkerView`, `isChildSession`,
//!   `callingSessionId`: on Daemon each opens as a child chat of its
//!   parent's, `parentChatId`, crates/engine/src/droid_child.rs). `cd`
//!   (`hasFullFeatureSupport`) holds for every Droid chat, and `Xs` (a
//!   session shared to you read-only) has no Daemon counterpart.
//! - The fork's title, as `LZd` (R:867180-867215) names it: the session's
//!   title as the app shows it, else "Untitled" (GPUI's
//!   shell/droid_rewind.rs, which has no backend title to ask either).

use serde_json::Value as Json;

/// Whether chat `chat` among the window's `chats` is offered Rewind (its
/// session found by the session watch, `target_of`).
pub fn offered(chats: &Json, chat: &str) -> bool {
    let Some(c) = chats.as_array().and_then(|all| all.iter().find(|c| c["id"].as_str() == Some(chat))) else {
        return false;
    };
    let child = c["parentChatId"].as_str().is_some_and(|p| !p.is_empty());
    let mission = c["config"]["modelOptions"][zeron_proto::mission::MISSION_MODE_OPTION].as_str().is_some_and(|m| !m.is_empty());
    !child && !mission
}

/// Daemon: whether chat `chat` is an Antigravity chat offered Rewind (Droid's
/// button and modal, answered by the engine's `AntigravityRewindPoints` and
/// `RewindAntigravityChat`): offered as a Droid chat is, it has an
/// Antigravity conversation, and runs on this device `here`, where that
/// conversation's file is.
pub fn antigravity(chats: &Json, here: Option<&str>, chat: &str) -> bool {
    let Some(c) = chats.as_array().and_then(|all| all.iter().find(|c| c["id"].as_str() == Some(chat))) else {
        return false;
    };
    c["config"]["harness"].as_str() == Some(zeron_proto::HarnessId::Antigravity.as_str())
        && c["harnessSessionId"].as_str().is_some_and(|s| !s.is_empty())
        && here.is_some_and(|here| c["deviceId"].as_str() == Some(here))
        && offered(chats, chat)
}

/// The fork's title (`LZd`: `sessionTitleMap[id] ?? backendSessionTitle ??
/// "Untitled"`).
pub fn fork_title(source: &Json) -> String {
    source["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Untitled").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rewind_is_offered_outside_missions_and_child_chats() {
        let chats = json!([
            { "id": "plain", "config": { "harness": "acp.daemon-droid", "modelOptions": { "autonomy": "high" } } },
            { "id": "mission", "config": { "modelOptions": { "missionMode": "on" } } },
            { "id": "lead", "config": { "modelOptions": { "missionMode": "v2" } } },
            { "id": "agent", "parentChatId": "lead", "config": {} },
            { "id": "no-config" },
        ]);
        assert!(offered(&chats, "plain"));
        assert!(!offered(&chats, "mission"), "a Droid 1.0 mission (`hasMission`)");
        assert!(!offered(&chats, "lead"), "a workstream's lead");
        assert!(!offered(&chats, "agent"), "a session another started (`callingSessionId`)");
        assert!(offered(&chats, "no-config"));
        assert!(!offered(&chats, "gone"));
    }

    #[test]
    fn the_fork_takes_the_chats_title() {
        assert_eq!(fork_title(&json!({ "title": " Parser " })), "Parser");
        assert_eq!(fork_title(&json!({ "title": "  " })), "Untitled");
        assert_eq!(fork_title(&json!({})), "Untitled");
    }
}
