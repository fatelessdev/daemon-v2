//! The chat-level options a Droid chat's config carries for missions,
//! workstreams and child chats, and how to read them.

/// The chat-level model option that puts a Droid chat in Mission mode
/// (`"on"`). It rides `model_options` like Droid's Script mode, so it moves
/// with the chat config; pickers keep it across model switches
/// ([`is_chat_level_option`]).
pub const MISSION_MODE_OPTION: &str = "missionMode";

/// The doc a mission worker's transcript streams into: a subagent-style doc
/// of the orchestrator chat (`{chatId}--sub--mw-{worker}`), kept within the
/// doc id alphabet and length (`^[A-Za-z0-9_-]{1,128}$`). Engine and every
/// client derive it here.
pub fn worker_doc_id(chat_id: &str, worker_session_id: &str) -> String {
    let id: String = format!("{chat_id}--sub--mw-{worker_session_id}")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    id.chars().take(128).collect()
}

/// Options that belong to the chat, not to a model: no model offers them,
/// and a model switch keeps them.
pub fn is_chat_level_option(id: &str) -> bool {
    id == MISSION_MODE_OPTION
        || id == WORKSTREAM_AGENT_MODEL_OPTION
        || id == WORKSTREAM_AGENT_REASONING_OPTION
        || id == DROID_SESSION_OPTION
}

/// Extra `initialize_session` fields a Droid chat's session starts with
/// (an object: `tags`, `sessionSource`, `title`, `blockOnMcpLoad`, ...), as
/// the Factory desktop app passes them when it opens a session for a
/// purpose (an automation's run). Only a fresh session takes them.
pub const DROID_SESSION_OPTION: &str = "droidSession";

/// Daemon: set by the host engine on a Droid run whose chat is a child chat
/// (a workstream agent, a subagent, a mission worker: the chat has a parent),
/// so the Droid driver offers no `/rewind-conversation` there, as Factory's
/// `e2` offers no rewind in a worker, child or called session (R:875760).
/// Never the chat's own: the host stamps it on every run and replaces a
/// sender's ([`stamp_child_chat`]).
pub const CHILD_CHAT_OPTION: &str = "zeronChildChat";

/// Whether the host stamped the run as a child chat's.
pub fn child_chat(options: &serde_json::Map<String, serde_json::Value>) -> bool {
    options.get(CHILD_CHAT_OPTION) == Some(&serde_json::Value::Bool(true))
}

/// The host's stamp: `child` set, anything a sender put there replaced.
pub fn stamp_child_chat(options: &mut serde_json::Map<String, serde_json::Value>, child: bool) {
    if child {
        options.insert(CHILD_CHAT_OPTION.into(), serde_json::Value::Bool(true));
    } else {
        options.remove(CHILD_CHAT_OPTION);
    }
}

/// A workstream lead chat's model for the agents it spawns (Factory's
/// roster Settings: "agent model"); unset, they run on the chat's model.
pub const WORKSTREAM_AGENT_MODEL_OPTION: &str = "workstreamAgentModel";

/// The chat's pick for its workstream agents' model, if any.
pub fn workstream_agent_model(options: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    options
        .get(WORKSTREAM_AGENT_MODEL_OPTION)
        .and_then(|v| v.as_str())
        .filter(|m| !m.is_empty())
}

/// A workstream lead chat's reasoning effort for its agents, as Droid names
/// efforts (Factory's workstream settings "Agent reasoning"); unset, they
/// inherit.
pub const WORKSTREAM_AGENT_REASONING_OPTION: &str = "workstreamAgentReasoning";

/// The chat's pick for its workstream agents' reasoning effort, if any.
pub fn workstream_agent_reasoning(options: &serde_json::Map<String, serde_json::Value>) -> Option<&str> {
    options
        .get(WORKSTREAM_AGENT_REASONING_OPTION)
        .and_then(|v| v.as_str())
        .filter(|e| !e.is_empty())
}

/// Whether a chat's options put it in Mission mode.
pub fn mission_mode(options: &serde_json::Map<String, serde_json::Value>) -> bool {
    options.get(MISSION_MODE_OPTION).and_then(|v| v.as_str()) == Some("on")
}

/// [`MISSION_MODE_OPTION`]'s value for a Missions 2.0 lead.
pub const MISSION_V2: &str = "v2";

/// Whether a chat's options make it a Missions 2.0 lead: Droid's
/// `mission-v2` orchestrator, whose agents are sessions of their own (Droid
/// 1.0's missions are [`mission_mode`]).
pub fn mission_v2(options: &serde_json::Map<String, serde_json::Value>) -> bool {
    options.get(MISSION_MODE_OPTION).and_then(|v| v.as_str()) == Some(MISSION_V2)
}
