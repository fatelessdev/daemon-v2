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
    /// The workstream's name as a slug (`worktreePromptSlug`, `QVi`); Droid
    /// names the branch `droid/<slug>`.
    pub prompt_slug: String,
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
}

/// The lead as Droid's daemon started it.
#[derive(Debug, Clone, PartialEq)]
pub struct LaunchedLead {
    pub session_id: String,
    /// Where it works: the new worktree, else the folder.
    pub cwd: String,
    /// The worktree's branch, when one was cut.
    pub branch: Option<String>,
}

/// Initialize the lead's session now, on this computer's Droid daemon.
pub async fn launch_workstream(launch: &WorkstreamLaunch) -> Result<LaunchedLead, HarnessError> {
    launch_on(daemon_client::port(&Default::default()), launch).await
}

pub(super) async fn launch_on(port: u16, launch: &WorkstreamLaunch) -> Result<LaunchedLead, HarnessError> {
    let session_id = uuid::Uuid::new_v4().to_string();
    let config = &launch.config;
    let agents = mission_v2::AgentSettings {
        model: zeron_proto::mission::workstream_agent_model(&config.model_options)
            .map(str::to_owned)
            .or_else(|| config.model.clone().filter(|m| !m.is_empty() && m != "default")),
        reasoning: zeron_proto::mission::workstream_agent_reasoning(&config.model_options).map(str::to_owned),
    };
    // Factory's `j` (R:861355): a lead in mission mode, named, tagged as its
    // own workstream's orchestrator.
    let mut params = json!({
        "sessionId": session_id,
        "machineId": "local",
        "cwd": launch.cwd,
        "token": daemon_client::AIRGAPPED_TOKEN,
        "interactionMode": "mission",
        "autonomyLevel": zeron_proto::droid_session::Autonomy::of(&config.model_options, config.access).wire(),
        "title": launch.title,
        "tags": mission_v2::lead_tags(&json!([]), &session_id, &agents),
    });
    if let Some(worktree) = &launch.worktree {
        params["worktree"] = json!(true);
        params["worktreeLifecycle"] = json!("ephemeral");
        params["worktreePromptSlug"] = json!(worktree.prompt_slug);
        if let Some(base) = &worktree.base_branch {
            params["worktreeBaseBranch"] = json!(base);
        }
    }
    let opened = store::call(port, "daemon.initialize_session", params).await?;
    let started = opened["sessionId"].as_str().filter(|s| !s.is_empty()).unwrap_or(&session_id).to_owned();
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
    })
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
            "harness": "droid",
            "model": "gpt-5",
            "reasoning": null,
            "sandbox": "workspace-write",
        }))
        .unwrap()
    }

    /// A fake daemon that answers `initialize_session` with `worktree` and
    /// keeps the params it was sent.
    async fn daemon(worktree: Value) -> (u16, Arc<Mutex<Option<Value>>>) {
        let seen = Arc::new(Mutex::new(None));
        let keep = seen.clone();
        let port = daemon_client::tests::fake_daemon(move |frame| {
            assert_eq!(frame["method"], "daemon.initialize_session");
            let params = frame["params"].clone();
            *keep.lock().unwrap() = Some(params.clone());
            let mut result = json!({"sessionId": params["sessionId"], "session": {}, "settings": {}});
            if !worktree.is_null() {
                result["worktree"] = worktree.clone();
            }
            vec![json!({"type": "response", "id": frame["id"], "result": result})]
        })
        .await;
        (port, seen)
    }

    #[tokio::test]
    async fn start_initializes_the_lead_at_once_and_droid_cuts_the_worktree() {
        let (port, seen) =
            daemon(json!({"branch": "droid/ship-v2-worktree", "path": "C:/wt/ship-v2", "isNewlyCreated": true})).await;
        let launch = WorkstreamLaunch {
            cwd: "C:/repo".into(),
            title: "Ship v2".into(),
            config: config(),
            worktree: Some(WorktreeLaunch { base_branch: Some("main".into()), prompt_slug: "ship-v2-worktree".into() }),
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
        assert_eq!(tag["metadata"]["agentModel"], "gpt-5");
        assert_eq!(lead.session_id, sent["sessionId"].as_str().unwrap());
        assert_eq!(lead.cwd, "C:/wt/ship-v2");
        assert_eq!(lead.branch.as_deref(), Some("droid/ship-v2-worktree"));
    }

    #[tokio::test]
    async fn without_a_worktree_the_lead_starts_in_the_folder() {
        let (port, seen) = daemon(Value::Null).await;
        let launch = WorkstreamLaunch { cwd: "C:/repo".into(), title: "Docs".into(), config: config(), worktree: None };
        let lead = launch_on(port, &launch).await.unwrap();
        let sent = seen.lock().unwrap().clone().unwrap();
        assert!(sent.get("worktree").is_none());
        assert!(sent.get("worktreeLifecycle").is_none());
        assert_eq!(lead.cwd, "C:/repo");
        assert_eq!(lead.branch, None);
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
