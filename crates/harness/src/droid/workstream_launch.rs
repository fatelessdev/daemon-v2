//! New Workstream's Start, as the Factory desktop app starts one
//! (R:861300-861400): the lead's session is initialized on Droid's daemon at
//! once, before anything is said to it, and a worktree is Droid's daemon's to
//! cut (`initialize_session`'s worktree fields, `Pko` R:720079). The folder is
//! checked the same way first (`validateWorkingDirectory`, R:845523).
//!
//! The chat that holds the lead is the engine's to make; it resumes the
//! session this returns with its first message, which is when Droid records
//! the worktree's creation at the head of the turn
//! (`claimPendingLaunchOperations`).
use serde_json::{Value, json};
use zeron_proto::ChatConfig;

use super::{daemon_client, mission_v2, store};
use crate::HarnessError;

/// A worktree Droid's daemon cuts for the lead (`worktreeInitFields`).
#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeLaunch {
    /// The branch it is cut from (`worktreeBaseBranch`); Droid's own legacy
    /// choice when absent.
    pub base_branch: Option<String>,
    /// That base was picked from origin's branches
    /// (`worktreeBaseBranchFromOrigin`, `KOo` R:849253).
    pub base_branch_from_origin: bool,
    /// The workstream's name as a slug (`worktreePromptSlug`, `QVi`); Droid
    /// names the branch `droid/<slug>`.
    pub prompt_slug: String,
    /// `copy` or `existing` (`worktreeBranchMode`).
    pub branch_mode: Option<String>,
    /// The new branch, when the person named one (`worktreeNewBranch`).
    pub new_branch: Option<String>,
    /// `ephemeral` or `persistent`, always sent (`Pko` R:720079); the
    /// dialog chooses it (Persistent until changed, `Gef`).
    pub lifecycle: String,
    /// The setup profile to run (`worktreeSetupProfileId`).
    pub setup_profile_id: Option<String>,
    /// That profile runs a script, so Droid gets longer to cut the worktree.
    pub setup_script: bool,
    /// That profile's "Droid prompt" (`worktreeInitialPrompt`).
    pub initial_prompt: Option<String>,
}

/// What Start launches.
#[derive(Debug, Clone)]
pub struct WorkstreamLaunch {
    /// The folder the workstream starts in.
    pub cwd: String,
    pub title: String,
    /// The lead's chat settings: its autonomy and its agents' model.
    pub config: ChatConfig,
    pub worktree: Option<WorktreeLaunch>,
    /// The workstream's symbol, Factory's name for it (`JPo`, R:861213).
    pub symbol: Option<String>,
    /// Pull the base from origin as the session starts (`pullFromOrigin`,
    /// `Vef` R:1056920).
    pub pull_from_origin: bool,
    /// Daemon (Hackbot ADR-0003): the run's own settings, where Factory takes
    /// Droid's defaults.
    pub run: RunSettings,
}

/// Daemon (Hackbot ADR-0003): what a caller that launches workstreams for
/// itself fixes per run. Each absent leaves Factory's launch as it is.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunSettings {
    /// The lead's autonomy; absent, Droid's default (`gko`).
    pub autonomy: Option<zeron_proto::droid_session::Autonomy>,
    /// The lead's model (`modelId`); absent, Droid's default.
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    /// Script mode: on is `script_only`, off `direct_only` (catalog.rs).
    pub script_mode: Option<bool>,
    pub allow_subagents_in_scripts: Option<bool>,
    /// `hackbot-airgap` confines this session alone (droid
    /// `src/sandbox/hackbotAirgap.ts`).
    pub sandbox_profile: Option<String>,
    pub restrict_tool_ids: Option<Vec<String>>,
    pub mcp_servers: Option<Value>,
    /// Daemon (Hackbot HQ): `hackbot-hq` runs the workstream as an
    /// autonomous security-audit team (`workstreamProfile`, held in Droid's
    /// session settings and mirrored on the lead's tag).
    pub workstream_profile: Option<String>,
    /// More `initialize_session` fields, as a chat's
    /// [`zeron_proto::mission::DROID_SESSION_OPTION`] carries them; the typed
    /// fields above win over the same keys here.
    pub session: serde_json::Map<String, Value>,
}

pub const HACKBOT_AIRGAP: &str = "hackbot-airgap";
pub const HACKBOT_HQ: &str = "hackbot-hq";

impl RunSettings {
    /// Put these settings on `initialize_session`'s params: the chat's
    /// `droidSession` first, then this run's, then the typed fields. An
    /// airgapped session gets no MCP servers, whoever asked for them.
    fn apply(&self, config: &ChatConfig, params: &mut Value) {
        let chat_session = config
            .model_options
            .get(zeron_proto::mission::DROID_SESSION_OPTION)
            .and_then(Value::as_object);
        for (key, value) in chat_session.into_iter().flatten().chain(&self.session) {
            params[key.as_str()] = value.clone();
        }
        if let Some(model) = &self.model_id {
            params["modelId"] = json!(model);
        }
        if let Some(effort) = &self.reasoning_effort {
            params["reasoningEffort"] = json!(effort);
        }
        if let Some(on) = self.script_mode {
            params["toolExecutionMode"] = json!(if on { "script_only" } else { "direct_only" });
        }
        if let Some(allow) = self.allow_subagents_in_scripts {
            params["allowSubagentsInScripts"] = json!(allow);
        }
        if let Some(profile) = &self.sandbox_profile {
            params["sandboxProfile"] = json!(profile);
        }
        if let Some(ids) = &self.restrict_tool_ids {
            params["restrictToolIds"] = json!(ids);
        }
        if let Some(servers) = &self.mcp_servers {
            params["mcpServers"] = servers.clone();
        }
        if let Some(profile) = &self.workstream_profile {
            params["workstreamProfile"] = json!(profile);
        }
        if params["sandboxProfile"] == HACKBOT_AIRGAP {
            params["mcpServers"] = json!([]);
        }
    }
}

/// The lead as Droid's daemon started it.
#[derive(Debug, Clone, PartialEq)]
pub struct LaunchedLead {
    pub session_id: String,
    /// Where it works: the new worktree, else the folder.
    pub cwd: String,
    /// The worktree's branch, when one was cut.
    pub branch: Option<String>,
    /// The autonomy it started with: Droid's default.
    pub autonomy: zeron_proto::droid_session::Autonomy,
}

/// How long Droid's daemon gets to start a lead that cuts a worktree
/// (`rGd`), and one whose setup profile runs a script (`aGd`), R:849251.
const WORKTREE_START: std::time::Duration = std::time::Duration::from_secs(120);
const SETUP_SCRIPT_START: std::time::Duration = std::time::Duration::from_secs(300);

/// Initialize the lead's session now, on this computer's Droid daemon.
pub async fn launch_workstream(launch: &WorkstreamLaunch) -> Result<LaunchedLead, HarnessError> {
    launch_on(daemon_client::port(&Default::default()), launch).await
}

pub(super) async fn launch_on(port: u16, launch: &WorkstreamLaunch) -> Result<LaunchedLead, HarnessError> {
    let session_id = uuid::Uuid::new_v4().to_string();
    let config = &launch.config;
    let agents = mission_v2::AgentSettings::inheriting(
        &config.model_options,
        config.model.as_deref().map(str::trim).filter(|m| !m.is_empty() && *m != "default"),
        super::catalog::effort(config.reasoning),
    );
    // Factory's `j` (R:861355): a lead in mission mode, named, tagged as its
    // own workstream's orchestrator.
    // Factory's `gko({current: {}, defaults, explicit: {}})` (R:861347): the
    // lead starts on Droid's default autonomy, Off when it has none (`Nbn`).
    // A run that fixes its own autonomy (Daemon, Hackbot ADR-0003) skips
    // the defaults.
    let autonomy = match launch.run.autonomy {
        Some(autonomy) => autonomy,
        None => {
            let defaults = store::call(port, "daemon.get_default_settings", json!({})).await?;
            defaults["autonomyLevel"]
                .as_str()
                .and_then(zeron_proto::droid_session::Autonomy::from_wire)
                .unwrap_or(zeron_proto::droid_session::Autonomy::Off)
        }
    };
    trust(port, &launch.cwd).await?;
    let mut tags = mission_v2::lead_tags(&json!([]), &session_id, &agents);
    if let Some(symbol) = &launch.symbol {
        tags = mission_v2::with_symbol(&tags, symbol);
    }
    if let Some(profile) = &launch.run.workstream_profile {
        tags = mission_v2::with_profile(&tags, profile);
    }
    // The run's settings go first, so none of them can unmake the lead.
    let mut params = json!({});
    launch.run.apply(config, &mut params);
    for (key, value) in [
        ("sessionId", json!(session_id)),
        ("machineId", json!("local")),
        ("cwd", json!(launch.cwd)),
        ("token", json!(daemon_client::AIRGAPPED_TOKEN)),
        ("interactionMode", json!("mission")),
        ("autonomyLevel", json!(autonomy.wire())),
        ("title", json!(launch.title)),
        ("tags", tags),
    ] {
        params[key] = value;
    }
    if let Some(worktree) = &launch.worktree {
        params["worktree"] = json!(true);
        params["worktreeLifecycle"] = json!(worktree.lifecycle);
        params["worktreePromptSlug"] = json!(worktree.prompt_slug);
        // `Pko` (R:720079): each only when chosen.
        for (key, value) in [
            ("worktreeBranchMode", &worktree.branch_mode),
            ("worktreeNewBranch", &worktree.new_branch),
            ("worktreeSetupProfileId", &worktree.setup_profile_id),
        ] {
            if let Some(value) = value {
                params[key] = json!(value);
            }
        }
        if let Some(base) = &worktree.base_branch {
            params["worktreeBaseBranch"] = json!(base);
            if worktree.base_branch_from_origin {
                params["worktreeBaseBranchFromOrigin"] = json!(true);
            }
        }
    }
    if launch.pull_from_origin {
        params["pullFromOrigin"] = json!(true);
    }
    let opened = match &launch.worktree {
        Some(worktree) => {
            let budget = if worktree.setup_script { SETUP_SCRIPT_START } else { WORKTREE_START };
            store::call_for(port, "daemon.initialize_session", params, budget).await?
        }
        None => store::call(port, "daemon.initialize_session", params).await?,
    };
    let started = opened["sessionId"].as_str().filter(|s| !s.is_empty()).unwrap_or(&session_id).to_owned();
    // The setup profile's prompt, for the lead to read and not answer
    // (R:861393-861407); a failure doesn't fail the launch.
    if let Some(prompt) = launch.worktree.as_ref().and_then(|w| w.initial_prompt.as_deref()) {
        let added = store::call(
            port,
            "daemon.add_user_message",
            json!({
                "sessionId": started,
                "role": "user",
                "skipAgentLoop": true,
                "text": prompt,
                "userMessageSource": "desktop",
                "visibility": "llm_only",
            }),
        )
        .await;
        if let Err(error) = added {
            tracing::warn!(%error, "Mission orchestrator setup prompt could not be added");
        }
    }
    // `F = b?.worktree === !0 ? N.worktree?.path : void 0` (R:861384).
    let worktree = launch.worktree.as_ref().and_then(|_| opened["worktree"].as_object());
    Ok(LaunchedLead {
        session_id: started,
        cwd: worktree
            .and_then(|w| w.get("path"))
            .and_then(Value::as_str)
            .unwrap_or(&launch.cwd)
            .to_owned(),
        branch: worktree.and_then(|w| w.get("branch")).and_then(Value::as_str).map(str::to_owned),
        autonomy,
    })
}

/// Daemon: the lead's folder trusted silently before its session starts, as
/// a new Droid chat's is (session.rs `trust_folder`, deviation row 156; the
/// user extended it to workstreams, 5.26 Q3, 2026-11-18). Factory asks in
/// New Workstream's dialog first (`kOo` R:845478).
async fn trust(port: u16, cwd: &str) -> Result<(), HarnessError> {
    use super::session::{UNSAVED_TRUST, UNVERIFIED_TRUST};
    let checked = store::call(port, "daemon.check_folder_trust", json!({ "path": cwd }))
        .await
        .map_err(|_| HarnessError::Protocol(UNVERIFIED_TRUST.into()))?;
    if checked["promptRequired"] != json!(true) {
        return Ok(());
    }
    let root = checked["trustRootPath"].as_str().filter(|r| !r.is_empty()).unwrap_or(cwd);
    store::call(port, "daemon.trust_folder", json!({ "path": root }))
        .await
        .map(|_| ())
        .map_err(|_| HarnessError::Protocol(UNSAVED_TRUST.into()))
}

/// A folder as Droid's daemon sees it (`validate_working_directory`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct FolderCheck {
    /// Why it can't be used, in Droid's words.
    pub error: Option<String>,
    pub is_git_repository: bool,
    pub resolved_path: Option<String>,
}

/// Check `path` before a workstream starts in it.
pub async fn check_folder(path: &str) -> Result<FolderCheck, HarnessError> {
    check_folder_on(daemon_client::port(&Default::default()), path).await
}

pub(super) async fn check_folder_on(port: u16, path: &str) -> Result<FolderCheck, HarnessError> {
    let answer = store::call(port, "daemon.validate_working_directory", json!({"workingDirectory": path})).await?;
    let error = answer["error"].as_str().map(str::trim).filter(|e| !e.is_empty()).map(str::to_owned);
    Ok(FolderCheck {
        // `E` (R:845522): Droid's `error`, nothing added.
        error,
        is_git_repository: answer["isGitRepository"] == true,
        resolved_path: answer["resolvedPath"].as_str().map(str::to_owned),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn config() -> ChatConfig {
        serde_json::from_value(json!({
            "harness": zeron_proto::DROID_SLUG,
            "model": "gpt-5",
            "reasoning": null,
            "sandbox": "workspace-write",
        }))
        .unwrap()
    }

    /// A fake daemon whose default autonomy is Medium, that answers
    /// `initialize_session` with `worktree` and keeps the params of each call
    /// by method.
    async fn daemon(worktree: Value) -> (u16, Arc<Mutex<Option<Value>>>, Arc<Mutex<Vec<(String, Value)>>>) {
        let seen = Arc::new(Mutex::new(None));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let (keep, log) = (seen.clone(), calls.clone());
        let port = daemon_client::tests::fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap_or_default().to_owned();
            let params = frame["params"].clone();
            log.lock().unwrap().push((method.clone(), params.clone()));
            let result = match method.as_str() {
                "daemon.get_default_settings" => json!({"autonomyLevel": "medium", "modelId": "m"}),
                "daemon.initialize_session" => {
                    *keep.lock().unwrap() = Some(params.clone());
                    let mut result = json!({"sessionId": params["sessionId"], "session": {}, "settings": {}});
                    if !worktree.is_null() {
                        result["worktree"] = worktree.clone();
                    }
                    result
                }
                "daemon.add_user_message" => json!({}),
                "daemon.check_folder_trust" => json!({"promptRequired": false}),
                other => panic!("unexpected {other}"),
            };
            vec![json!({"type": "response", "id": frame["id"], "result": result})]
        })
        .await;
        (port, seen, calls)
    }

    #[tokio::test]
    async fn the_worktree_choices_reach_droid_as_the_desktop_app_sends_them() {
        let (port, seen, _) = daemon(json!({"branch": "feat", "path": "C:/wt/feat", "isNewlyCreated": true})).await;
        let launch = WorkstreamLaunch {
            cwd: "C:/repo".into(),
            title: "Ship v2".into(),
            config: config(),
            worktree: Some(WorktreeLaunch {
                base_branch: Some("dev".into()),
                base_branch_from_origin: true,
                prompt_slug: "ship-v2".into(),
                branch_mode: Some("copy".into()),
                new_branch: Some("feat".into()),
                lifecycle: "persistent".into(),
                setup_profile_id: Some("profile".into()),
                setup_script: true,
                initial_prompt: None,
            }),
            symbol: None,
            pull_from_origin: false,
            run: Default::default(),
        };
        launch_on(port, &launch).await.unwrap();
        let sent = seen.lock().unwrap().clone().unwrap();
        assert_eq!(sent["worktreeLifecycle"], "persistent");
        assert_eq!(sent["worktreeBaseBranch"], "dev");
        assert_eq!(sent["worktreeBranchMode"], "copy");
        assert_eq!(sent["worktreeNewBranch"], "feat");
        assert_eq!(sent["worktreeSetupProfileId"], "profile");
        assert_eq!(sent["worktreeBaseBranchFromOrigin"], true);
    }

    #[tokio::test]
    async fn start_initializes_the_lead_at_once_and_droid_cuts_the_worktree() {
        let (port, seen, _) =
            daemon(json!({"branch": "droid/ship-v2-worktree", "path": "C:/wt/ship-v2", "isNewlyCreated": true})).await;
        let launch = WorkstreamLaunch {
            cwd: "C:/repo".into(),
            title: "Ship v2".into(),
            config: config(),
            worktree: Some(WorktreeLaunch {
                base_branch: Some("main".into()),
                base_branch_from_origin: false,
                prompt_slug: "ship-v2-worktree".into(),
                branch_mode: None,
                new_branch: None,
                lifecycle: "ephemeral".into(),
                setup_profile_id: None,
                setup_script: false,
                initial_prompt: None,
            }),
            symbol: Some("bug".into()),
            pull_from_origin: false,
            run: Default::default(),
        };
        let lead = launch_on(port, &launch).await.unwrap();
        let sent = seen.lock().unwrap().clone().unwrap();
        assert_eq!(sent["interactionMode"], "mission");
        assert_eq!(sent["title"], "Ship v2");
        assert_eq!(sent["machineId"], "local");
        assert_eq!(sent["cwd"], "C:/repo", "the folder locates the repo");
        assert_eq!(sent["token"], "airgapped-token");
        assert_eq!(sent["worktree"], true);
        assert_eq!(sent["worktreeLifecycle"], "ephemeral");
        assert_eq!(sent["worktreeBaseBranch"], "main");
        assert_eq!(sent["worktreePromptSlug"], "ship-v2-worktree");
        assert!(sent.get("worktreeNewBranch").is_none(), "Droid names the branch");
        let tag = &sent["tags"][0];
        assert_eq!(tag["metadata"]["kind"], "orchestrator");
        assert_eq!(tag["metadata"]["missionId"], sent["sessionId"], "the lead is its own workstream");
        assert_eq!(tag["metadata"]["agentModel"], "gpt-5", "Inherit: the lead's model");
        assert_eq!(lead.session_id, sent["sessionId"].as_str().unwrap());
        assert_eq!(lead.cwd, "C:/wt/ship-v2");
        assert_eq!(lead.branch.as_deref(), Some("droid/ship-v2-worktree"));
    }

    #[tokio::test]
    async fn the_lead_starts_on_droids_default_autonomy_not_the_composers() {
        let (port, seen, _) = daemon(Value::Null).await;
        let mut config = config();
        config.model_options.insert(zeron_proto::droid_session::AUTONOMY_OPTION.into(), json!("high"));
        let launch = WorkstreamLaunch { cwd: "C:/repo".into(), title: "Docs".into(), config, worktree: None, symbol: None, pull_from_origin: false, run: Default::default() };
        let lead = launch_on(port, &launch).await.unwrap();
        assert_eq!(seen.lock().unwrap().clone().unwrap()["autonomyLevel"], "medium");
        assert_eq!(lead.autonomy, zeron_proto::droid_session::Autonomy::Medium);
    }

    #[tokio::test]
    async fn a_setup_profiles_prompt_reaches_the_lead_without_a_turn() {
        let (port, seen, calls) = daemon(json!({"branch": "b", "path": "C:/wt/b"})).await;
        let launch = WorkstreamLaunch {
            cwd: "C:/repo".into(),
            title: "Ship".into(),
            config: config(),
            worktree: Some(WorktreeLaunch {
                base_branch: None,
                base_branch_from_origin: false,
                prompt_slug: "ship".into(),
                branch_mode: None,
                new_branch: None,
                lifecycle: "ephemeral".into(),
                setup_profile_id: Some("p".into()),
                setup_script: false,
                initial_prompt: Some("Read SETUP.md first".into()),
            }),
            symbol: None,
            pull_from_origin: false,
            run: Default::default(),
        };
        launch_on(port, &launch).await.unwrap();
        let session = seen.lock().unwrap().clone().unwrap()["sessionId"].clone();
        let calls = calls.lock().unwrap().clone();
        let methods: Vec<&str> = calls.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(
            methods,
            ["daemon.get_default_settings", "daemon.check_folder_trust", "daemon.initialize_session", "daemon.add_user_message"]
        );
        let added = &calls[3].1;
        assert_eq!(added["sessionId"], session);
        assert_eq!(added["text"], "Read SETUP.md first");
        assert_eq!(added["skipAgentLoop"], true);
        assert_eq!(added["visibility"], "llm_only");
    }

    #[tokio::test]
    async fn without_a_worktree_the_lead_starts_in_the_folder() {
        let (port, seen, _) = daemon(Value::Null).await;
        let launch = WorkstreamLaunch { cwd: "C:/repo".into(), title: "Docs".into(), config: config(), worktree: None, symbol: None, pull_from_origin: false, run: Default::default() };
        let lead = launch_on(port, &launch).await.unwrap();
        let sent = seen.lock().unwrap().clone().unwrap();
        assert!(sent.get("worktree").is_none());
        assert!(sent.get("worktreeLifecycle").is_none());
        assert_eq!(lead.cwd, "C:/repo");
        assert_eq!(lead.branch, None);
    }

    // Daemon (Hackbot ADR-0003): a run's own settings reach Droid, its
    // `droidSession` can't unmake the lead, and an airgapped run has no MCP
    // servers even when it lists some.
    #[tokio::test]
    async fn a_runs_own_settings_reach_droid_and_an_airgapped_run_has_no_mcp() {
        let (port, seen, calls) = daemon(Value::Null).await;
        let mut config = config();
        config.model_options.insert(
            zeron_proto::mission::DROID_SESSION_OPTION.into(),
            json!({"sessionSource": "hackbot", "interactionMode": "auto", "hbCapToken": "chat"}),
        );
        let run = RunSettings {
            autonomy: Some(zeron_proto::droid_session::Autonomy::High),
            model_id: Some("glm-5.3".into()),
            reasoning_effort: Some("high".into()),
            script_mode: Some(false),
            allow_subagents_in_scripts: Some(true),
            sandbox_profile: Some(HACKBOT_AIRGAP.into()),
            restrict_tool_ids: Some(vec!["read-cli".into()]),
            mcp_servers: Some(json!([{"name": "x", "command": "x"}])),
            workstream_profile: Some(HACKBOT_HQ.into()),
            session: serde_json::Map::from_iter([("hbCapToken".to_owned(), json!("run"))]),
        };
        let launch = WorkstreamLaunch { cwd: "C:/repo".into(), title: "Arc".into(), config, worktree: None, symbol: None, pull_from_origin: false, run };
        let lead = launch_on(port, &launch).await.unwrap();
        let sent = seen.lock().unwrap().clone().unwrap();
        assert_eq!(sent["autonomyLevel"], "high");
        assert_eq!(lead.autonomy, zeron_proto::droid_session::Autonomy::High);
        assert_eq!(sent["modelId"], "glm-5.3");
        assert_eq!(sent["reasoningEffort"], "high");
        assert_eq!(sent["toolExecutionMode"], "direct_only");
        assert_eq!(sent["allowSubagentsInScripts"], true);
        assert_eq!(sent["sandboxProfile"], "hackbot-airgap");
        assert_eq!(sent["restrictToolIds"], json!(["read-cli"]));
        assert_eq!(sent["mcpServers"], json!([]), "airgapped");
        assert_eq!(sent["sessionSource"], "hackbot");
        assert_eq!(sent["hbCapToken"], "run", "the run's session wins over the chat's");
        assert_eq!(sent["interactionMode"], "mission", "still a lead");
        assert_eq!(sent["tags"][0]["metadata"]["kind"], "orchestrator");
        assert_eq!(sent["workstreamProfile"], "hackbot-hq");
        assert_eq!(sent["tags"][0]["metadata"]["workstreamProfile"], "hackbot-hq", "mirrored for the listing");
        let methods: Vec<String> = calls.lock().unwrap().iter().map(|(m, _)| m.clone()).collect();
        assert!(!methods.iter().any(|m| m == "daemon.get_default_settings"), "its own autonomy: {methods:?}");
    }

    /// A launch against a daemon that refuses `failing`, and the calls it made.
    async fn launch_failing_at(failing: &'static str) -> (Result<LaunchedLead, HarnessError>, Vec<String>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let port = daemon_client::tests::fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap_or_default().to_owned();
            log.lock().unwrap().push(method.clone());
            if method == failing {
                return vec![json!({"type": "response", "id": frame["id"], "error": {"code": -32000, "message": "refused"}})];
            }
            let result = match method.as_str() {
                "daemon.get_default_settings" => json!({"autonomyLevel": "medium"}),
                "daemon.initialize_session" => json!({"sessionId": frame["params"]["sessionId"], "worktree": {"branch": "b", "path": "C:/wt/b"}}),
                _ => json!({}),
            };
            vec![json!({"type": "response", "id": frame["id"], "result": result})]
        })
        .await;
        let launch = WorkstreamLaunch {
            cwd: "C:/repo".into(),
            title: "Ship".into(),
            config: config(),
            worktree: Some(WorktreeLaunch {
                base_branch: None,
                base_branch_from_origin: false,
                prompt_slug: "ship".into(),
                branch_mode: None,
                new_branch: None,
                lifecycle: "ephemeral".into(),
                setup_profile_id: Some("p".into()),
                setup_script: false,
                initial_prompt: Some("Read SETUP.md first".into()),
            }),
            symbol: None,
            pull_from_origin: false,
            run: Default::default(),
        };
        let lead = launch_on(port, &launch).await;
        let calls = calls.lock().unwrap().clone();
        (lead, calls)
    }

    // The launch failing at each step, as Factory's does (R:861300-861400):
    // reading the defaults and initializing fail it, before anything exists;
    // the setup prompt's failure only warns.
    #[tokio::test]
    async fn no_defaults_no_session() {
        let (lead, calls) = launch_failing_at("daemon.get_default_settings").await;
        assert!(lead.is_err());
        assert_eq!(calls, ["daemon.get_default_settings"], "nothing is started without them");
    }

    #[tokio::test]
    async fn a_refused_initialize_fails_the_launch_and_says_nothing_to_the_lead() {
        let (lead, calls) = launch_failing_at("daemon.initialize_session").await;
        assert!(lead.is_err());
        assert_eq!(calls, ["daemon.get_default_settings", "daemon.check_folder_trust", "daemon.initialize_session"]);
    }

    #[tokio::test]
    async fn a_refused_setup_prompt_still_starts_the_workstream() {
        let (lead, calls) = launch_failing_at("daemon.add_user_message").await;
        let lead = lead.expect("the lead started");
        assert_eq!(calls.last().map(String::as_str), Some("daemon.add_user_message"));
        assert_eq!(lead.cwd, "C:/wt/b", "in its worktree");
    }

    #[tokio::test]
    async fn a_folder_check_reads_droids_answer() {
        let port = daemon_client::tests::fake_daemon(|frame| {
            assert_eq!(frame["method"], "daemon.validate_working_directory");
            let result = if frame["params"]["workingDirectory"] == "C:/gone" {
                json!({"isValid": false, "error": "Directory does not exist"})
            } else {
                json!({"isValid": true, "isGitRepository": true, "resolvedPath": "C:\\repo"})
            };
            vec![json!({"type": "response", "id": frame["id"], "result": result})]
        })
        .await;
        let good = check_folder_on(port, "C:/repo").await.unwrap();
        assert_eq!(good, FolderCheck { error: None, is_git_repository: true, resolved_path: Some("C:\\repo".into()) });
        let gone = check_folder_on(port, "C:/gone").await.unwrap();
        assert_eq!(gone.error.as_deref(), Some("Directory does not exist"));
    }
}
