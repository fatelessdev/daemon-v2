//! Daemon: `ListCommands` with a `chatId` asks the harness for that chat's
//! list ([`zeron_harness::Harness::chat_commands`]): its session there, and
//! its run options stamped as dispatch stamps a run's (a Droid child chat:
//! no `/rewind-conversation`, Factory's `e2`). Without a chat, the folder's
//! list as before.
use std::sync::Arc;

use async_trait::async_trait;
use futures::stream::BoxStream;
use zeron_engine::{EngineCore, HarnessRegistry};
use zeron_harness::{ChatCommands, Harness, HarnessError, RunControls};
use zeron_proto::{
    AccessMode, AgentEvent, ChatConfig, HarnessId, Model, ReasoningLevel, RunRequest, SandboxLevel, SlashCommand,
    SteeringMode,
};

/// Lists what it was asked with: the session, then whether the chat is a child.
struct Echo;

fn row(name: &str) -> SlashCommand {
    SlashCommand { name: name.into(), description: String::new(), input_hint: None }
}

#[async_trait]
impl Harness for Echo {
    fn id(&self) -> HarnessId {
        HarnessId::Droid
    }
    fn display_name(&self) -> &str {
        "Echo"
    }
    fn supports_steering(&self) -> bool {
        false
    }
    fn steering_mode(&self) -> SteeringMode {
        SteeringMode::StepBoundary
    }
    fn reasoning_levels(&self) -> &[ReasoningLevel] {
        &[]
    }
    async fn models(&self) -> Result<Vec<Model>, HarnessError> {
        Ok(vec![])
    }
    async fn commands_for(&self, _cwd: &std::path::Path) -> Result<Vec<SlashCommand>, HarnessError> {
        Ok(vec![row("folder")])
    }
    async fn chat_commands(&self, _cwd: &std::path::Path, chat: &ChatCommands) -> Result<Vec<SlashCommand>, HarnessError> {
        let child = zeron_proto::mission::child_chat(&chat.model_options);
        Ok(vec![row(chat.session.as_deref().unwrap_or("no-session")), row(if child { "child" } else { "top" })])
    }
    async fn run(
        &self,
        _request: RunRequest,
        _controls: RunControls,
    ) -> Result<BoxStream<'static, Result<AgentEvent, HarnessError>>, HarnessError> {
        Err(HarnessError::Protocol("not run here".into()))
    }
}

fn config() -> ChatConfig {
    ChatConfig {
        harness: HarnessId::Droid,
        model: None,
        reasoning: None,
        model_options: Default::default(),
        unrecognized_reasoning: None,
        unrecognized_sandbox: None,
        sandbox: SandboxLevel::WorkspaceWrite,
        access: AccessMode::FullAccess,
        plan: false,
    }
}

#[tokio::test]
async fn a_chats_slash_list_is_asked_with_its_session_and_child_stamp() {
    let tmp = tempfile::tempdir().unwrap();
    let registry = HarnessRegistry::new();
    registry.register(Arc::new(Echo));
    let core = EngineCore::assemble(&tmp.path().join("data"), Arc::new(registry), HarnessId::Droid, None).unwrap();
    let cwd = tmp.path().join("project");
    std::fs::create_dir(&cwd).unwrap();
    let cwd = cwd.canonicalize().unwrap().to_string_lossy().into_owned();
    let device = core.device_id.clone();
    for (chat, parent) in [("top", None), ("child", Some("top".to_owned()))] {
        core.workspace
            .create_chat_with_parent(chat, None, Some(device.as_str()), Some(config()), Some(cwd.clone()), parent)
            .unwrap();
    }
    core.workspace.set_chat_harness_session("top", "s-top", &cwd, Some(HarnessId::Droid));
    let client = zeron_rpc::memory_client(core.rpc_service());
    let names = |listed: serde_json::Value| -> Vec<String> {
        listed.as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap().to_owned()).collect()
    };
    let method = zeron_rpc::methods::LIST_COMMANDS;
    let top = client.call(method, serde_json::json!({"harness": HarnessId::Droid, "chatId": "top"})).await.unwrap();
    assert_eq!(names(top), ["s-top", "top"]);
    let child = client.call(method, serde_json::json!({"harness": HarnessId::Droid, "chatId": "child"})).await.unwrap();
    assert_eq!(names(child), ["no-session", "child"]);
    let new_chat = client.call(method, serde_json::json!({"harness": HarnessId::Droid})).await.unwrap();
    assert_eq!(names(new_chat), ["folder"], "no chat: the folder's");
    core.shutdown().await;
}
