//! Run now, as the desktop app runs an automation by hand
//! (`useRunAutomationV2`, `renderer-index.js` `R5d`): Droid's daemon builds
//! the run (`PrepareAutomationRun` → `daemon.run_automation`), and the run
//! opens as a chat you can watch, titled `[Automation] <name>`, at High
//! autonomy, on the automation's model, carrying the session tags Droid
//! files manual runs under.
use serde_json::{Value, json};
use zeron_proto::{
    AccessMode, ChatConfig, HarnessId, RunRequest, SandboxLevel, automation::AutomationRunSpec,
};
use zeron_rpc::methods;

use crate::state::EngineHandle;

/// Start a run of automation `id` on `device` (`None` = this device) and
/// return the chat it runs in.
pub async fn run_now(
    engine: &EngineHandle,
    id: &str,
    device: Option<&str>,
    host_device: &str,
) -> Result<String, String> {
    let client = engine.client();
    let mut params = json!({"id": id});
    if let Some(device) = device {
        params["targetDeviceId"] = json!(device);
    }
    let spec: AutomationRunSpec = client
        .call(methods::PREPARE_AUTOMATION_RUN, params)
        .await
        .map_err(|e| e.to_string())
        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
    open_spec(engine, &spec, host_device).await
}

/// Create with session: the setup session Droid scaffolds a new automation
/// in (`PrepareAutomationSetup`), opened as a chat.
pub async fn open_setup(
    engine: &EngineHandle,
    setup: &zeron_harness::droid::automation_prompts::AutomationSetup,
    host_device: &str,
) -> Result<String, String> {
    let spec: AutomationRunSpec = engine
        .client()
        .call(methods::PREPARE_AUTOMATION_SETUP, json!({"setup": setup}))
        .await
        .map_err(|e| e.to_string())
        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
    open_spec(engine, &spec, host_device).await
}

/// Edit with session: Factory's review session for automation `id`
/// (`PrepareAutomationReview`), opened as a chat.
pub async fn open_review(
    engine: &EngineHandle,
    id: &str,
    focus: Option<&str>,
    device: Option<&str>,
    host_device: &str,
) -> Result<String, String> {
    let mut params = json!({"id": id});
    if let Some(focus) = focus {
        params["focus"] = json!(focus);
    }
    if let Some(device) = device {
        params["targetDeviceId"] = json!(device);
    }
    let spec: AutomationRunSpec = engine
        .client()
        .call(methods::PREPARE_AUTOMATION_REVIEW, params)
        .await
        .map_err(|e| e.to_string())
        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
    open_spec(engine, &spec, host_device).await
}

/// Open `spec` as a Droid chat at High autonomy and send its prompt.
async fn open_spec(engine: &EngineHandle, spec: &AutomationRunSpec, host_device: &str) -> Result<String, String> {
    let client = engine.client();
    let spec = spec.clone();
    let config = config(&spec);
    let chat_id = uuid::Uuid::new_v4().to_string();
    client
        .call(
            methods::MUTATE,
            json!({
                "op": "createChat",
                "chatId": chat_id,
                "deviceId": host_device,
                "cwd": spec.cwd,
                "config": config,
            }),
        )
        .await
        .map_err(|e| e.to_string())?;
    client
        .call(
            methods::MUTATE,
            json!({"op": "renameChat", "chatId": chat_id, "title": spec.title}),
        )
        .await
        .map_err(|e| e.to_string())?;
    let command = run_command(&spec, &config);
    client
        .call(
            methods::QUEUE_COMMAND,
            json!({"chatId": chat_id, "command": command}),
        )
        .await
        .map_err(|e| e.to_string())?;
    Ok(chat_id)
}

/// The run's chat settings: Droid, the automation's model, High autonomy
/// (full access), and the launch fields its session opens with.
fn config(spec: &AutomationRunSpec) -> ChatConfig {
    let mut model_options = serde_json::Map::new();
    model_options.insert(
        zeron_proto::mission::DROID_SESSION_OPTION.into(),
        spec.session.clone(),
    );
    ChatConfig {
        harness: HarnessId::Droid,
        model: spec.model.clone(),
        reasoning: None,
        model_options,
        sandbox: SandboxLevel::WorkspaceWrite,
        access: AccessMode::FullAccess,
        plan: false,
    }
}

fn run_command(spec: &AutomationRunSpec, config: &ChatConfig) -> Value {
    let command = zeron_doc::SessionCommandPayload::Run {
        request: RunRequest {
            mcp: None,
            extra_mcp: Vec::new(),
            prompt: spec.prompt.clone(),
            harness: Some(HarnessId::Droid),
            model: config.model.clone(),
            reasoning: None,
            model_options: config.model_options.clone(),
            cwd: spec.cwd.clone(),
            sandbox: config.sandbox,
            auto_approve: false,
            access: config.access,
            plan: false,
            resume: None,
            attachments: Vec::new(),
            worktree: None,
            env: Default::default(),
        },
        message_id: uuid::Uuid::new_v4().to_string(),
    };
    serde_json::to_value(&command).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_now_chat_runs_droid_at_high_autonomy_with_the_launch_fields() {
        let spec = AutomationRunSpec {
            title: "[Automation] Nightly".into(),
            prompt: "<system-reminder>…</system-reminder>\nGo".into(),
            cwd: "C:/work".into(),
            model: Some("custom:m".into()),
            session: json!({"tags": [{"name": "automation"}]}),
        };
        let config = config(&spec);
        assert_eq!(config.harness, HarnessId::Droid);
        assert!(config.access.is_full_access());
        assert_eq!(
            config.model_options[zeron_proto::mission::DROID_SESSION_OPTION]["tags"][0]["name"],
            "automation"
        );
        let command = run_command(&spec, &config);
        assert_eq!(command["request"]["prompt"], spec.prompt);
        assert_eq!(command["request"]["cwd"], "C:/work");
    }
}
