//! Droid's automations, driven through its daemon as the Factory desktop app
//! drives them: `daemon.list_automations`, `pause_automation`,
//! `resume_automation`, `run_automation` (Run now), `update_automation`
//! (Save), `delete_automation`, `get_automation_history` and
//! `get_automation_visual` (`droid-sdk-core/.../daemon/schemas/automations.ts`).
//! Every verb takes the automation's folder name (`getAutomationDirName`).
//!
//! The daemon is the only source, as it is for the desktop app. The list's
//! Running and Failed dots read each automation's newest run (`Xbr` reads
//! `history[0]`), so that comes from the first page of its history.
use serde_json::{Value, json};
use zeron_proto::automation::{
    AutomationHistory, AutomationListing, AutomationPendingSetup, AutomationRun, AutomationRunSpec,
    AutomationUpdate, AutomationVisual, AutomationsListing,
};

use super::daemon_client::Connection;
use crate::HarnessError;

/// What the Automations page can do to an automation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutomationAction {
    Pause,
    Resume,
    Delete,
}

/// The automations Droid's daemon hosts, by name, and the setups it is
/// still scaffolding.
pub async fn list(port: u16) -> Result<AutomationsListing, HarnessError> {
    let listed = call(port, "daemon.list_automations", json!({})).await?;
    // Each automation's newest run, asked for together: one after another,
    // the page waited a round trip per automation.
    let entries = listed["automations"].as_array().into_iter().flatten().filter_map(from_entry);
    let mut automations = futures::future::try_join_all(entries.map(|mut listing| async move {
        let latest = history(&listing.id, 1, 0, port).await?;
        listing.latest_run = latest.runs.into_iter().next();
        Ok::<_, HarnessError>(listing)
    }))
    .await?;
    automations.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(AutomationsListing {
        automations,
        pending_setups: pending_setups(&listed),
    })
}

/// `pendingSetups`: the setup sessions the daemon tracks.
fn pending_setups(listed: &Value) -> Vec<AutomationPendingSetup> {
    listed["pendingSetups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let text = |key: &str| entry[key].as_str().map(str::to_owned);
            Some(AutomationPendingSetup {
                automation_uuid: text("automationUuid")?,
                session_id: text("sessionId"),
                state: text("state").unwrap_or_default(),
                started_at: text("startedAt"),
            })
        })
        .collect()
}

/// One `AutomationEntry`; its run count and last run come from its history.
fn from_entry(entry: &Value) -> Option<AutomationListing> {
    let id = entry["id"].as_str().filter(|id| !id.is_empty())?;
    let text = |key: &str| entry[key].as_str().map(str::to_owned);
    let status = text("status");
    Some(AutomationListing {
        id: id.to_owned(),
        name: text("name").unwrap_or_else(|| id.to_owned()),
        description: text("description"),
        schedule: text("schedule"),
        paused: status.as_deref() == Some("paused"),
        model: text("model"),
        last_run_at: text("lastRunAt"),
        last_run_status: text("lastRunStatus"),
        latest_run: None,
        path: text("path").unwrap_or_default(),
        uuid: text("uuid"),
        prompt: text("prompt"),
        reasoning_effort: text("reasoningEffort"),
        next_run_at: text("nextRunAt"),
        working_directory: text("workingDirectory"),
        status,
        target_session_id: text("targetSessionId"),
        workstream_id: text("workstreamId"),
        setup_state: text("setupState"),
        template_id: text("templateId"),
        valid: entry["isValid"].as_bool().unwrap_or(true),
    })
}

/// Pause, resume or delete `id` through Droid's daemon. (Run now is
/// [`prepare_run`]: the run opens as a chat of its own.)
pub async fn act(
    id: &str,
    action: AutomationAction,
    port: u16,
) -> Result<Option<String>, HarnessError> {
    let params = json!({"automationId": id, "automationDirName": id});
    let method = match action {
        AutomationAction::Pause => "daemon.pause_automation",
        AutomationAction::Resume => "daemon.resume_automation",
        AutomationAction::Delete => "daemon.delete_automation",
    };
    let answer = call(port, method, params).await?;
    if answer["success"] != true {
        let error = answer["error"]["message"]
            .as_str()
            .or_else(|| answer["error"].as_str())
            .unwrap_or("Factory daemon refused it");
        return Err(HarnessError::Protocol(error.to_owned()));
    }
    Ok(answer["sessionId"].as_str().map(str::to_owned))
}

/// Save `id`'s configuration (`daemon.update_automation`), as the desktop
/// app's edit form saves it.
pub async fn update(id: &str, update: &AutomationUpdate, port: u16) -> Result<(), HarnessError> {
    let mut params = serde_json::to_value(update).map_err(|e| HarnessError::Protocol(e.to_string()))?;
    params["automationId"] = json!(id);
    params["automationDirName"] = json!(id);
    let answer = call(port, "daemon.update_automation", params).await?;
    if answer["success"] != true {
        let error = answer["error"].as_str().unwrap_or("Factory daemon refused it");
        return Err(HarnessError::Protocol(error.to_owned()));
    }
    Ok(())
}

/// The page `id`'s latest run drew, or one run's (`sessionId`)
/// (`daemon.get_automation_visual`).
pub async fn visual(id: &str, session: Option<&str>, port: u16) -> Result<AutomationVisual, HarnessError> {
    let mut params = json!({"automationId": id, "automationDirName": id});
    if let Some(session) = session {
        params["sessionId"] = json!(session);
    }
    let answer = call(port, "daemon.get_automation_visual", params).await?;
    Ok(AutomationVisual {
        exists: answer["exists"] == true,
        content: answer["content"].as_str().map(str::to_owned),
        is_stale: answer["isStale"] == true,
    })
}

/// What Run now opens for `id`, as the desktop app's `useRunAutomationV2`
/// builds it from `daemon.run_automation`'s answer (`renderer-index.js`
/// `R5d`, `k5d`): the run prompt, the title `[Automation] <name>`, and the
/// session's `automation` tag (`type: "run"`, `triggerSource: "manual"`),
/// session source and MCP gate.
pub async fn prepare_run(id: &str, port: u16) -> Result<AutomationRunSpec, HarnessError> {
    let answer = call(port, "daemon.run_automation", json!({"automationId": id})).await?;
    Ok(run_spec(&answer))
}

/// Droid's automation file names (`packages/common/src/automations/constants.ts`).
const VISUAL_FILE: &str = "VISUAL.html";
const MEMORY_DIR: &str = "memory";
const REPORTS_DIR: &str = "reports";
const SKILLS_DIR: &str = "skills";
const HEARTBEAT_FILE: &str = "HEARTBEAT.md";

fn run_spec(answer: &Value) -> AutomationRunSpec {
    let text = |key: &str| answer[key].as_str().unwrap_or_default();
    let automation_id = text("automationId");
    let name = text("automationName");
    let mut tag_metadata = json!({
        "automationId": automation_id,
        "automationUuid": automation_id,
        "automationName": name,
        "triggerSource": "manual",
        "type": "run",
    });
    if let Some(template) = answer["templateId"].as_str() {
        tag_metadata["templateId"] = json!(template);
    }
    AutomationRunSpec {
        title: format!("[Automation] {name}"),
        prompt: run_prompt(text("prompt")),
        cwd: text("cwd").to_owned(),
        model: answer["model"].as_str().filter(|m| !m.is_empty()).map(str::to_owned),
        session: json!({
            "blockOnMcpLoad": true,
            "sessionSource": {"platform": "automation", "automationId": automation_id, "computerId": ""},
            "tags": [{"name": "automation", "metadata": tag_metadata}],
        }),
    }
}

/// The desktop app's run prompt (`R5d`): Droid's run reminder, then the
/// automation's own prompt.
fn run_prompt(prompt: &str) -> String {
    let heartbeat_rule = format!(
        "Do NOT modify {HEARTBEAT_FILE} unless the automation instructions below explicitly tell you to: it is the prompt for this and every future run, and anything written into it becomes an instruction the next run follows. \
         Keep per-run notes, run logs, and agent state in a file under ./{MEMORY_DIR}/ (for example ./{MEMORY_DIR}/notes.md) and per-run output under ./{REPORTS_DIR}/. \
         Do NOT clone or copy a repository, add a git worktree, install dependencies, or write build output or binaries anywhere inside the automation directory, including per-run subdirectories of ./{MEMORY_DIR}/ or ./{REPORTS_DIR}/: ./{MEMORY_DIR}/ and ./{SKILLS_DIR}/ are mirrored to the cloud on every sync, and a checkout or build tree there breaks the sync and fills the disk. Work on repositories from the automation's configured workingDirectory or another location outside the automation directory, keep only small text files (notes, JSON, patches) under ./{MEMORY_DIR}/, and record the repository path there if a later run needs to find it."
    );
    let reminder = [
        "<system-reminder>".to_owned(),
        "You are running an automation. This is a non-interactive execution.".to_owned(),
        "Do NOT use the AskUser tool. The user is not present and cannot respond.".to_owned(),
        "Make all decisions autonomously based on the prompt instructions below.".to_owned(),
        format!(
            "Regenerate {VISUAL_FILE} from scratch in the working directory on every run, fully overwriting any existing file with useful visual HTML output for this run."
        ),
        heartbeat_rule,
        "</system-reminder>".to_owned(),
    ]
    .join("\n");
    format!("{reminder}\n{prompt}")
}

/// A page of `id`'s runs, newest first (`daemon.get_automation_history`).
pub async fn history(
    id: &str,
    limit: u64,
    offset: u64,
    port: u16,
) -> Result<AutomationHistory, HarnessError> {
    let params = json!({
        "automationId": id,
        "automationDirName": id,
        "limit": limit,
        "offset": offset,
    });
    let answer = call(port, "daemon.get_automation_history", params).await?;
    Ok(read_history(&answer))
}

fn read_history(answer: &Value) -> AutomationHistory {
    let text = |run: &Value, key: &str| run[key].as_str().map(str::to_owned);
    AutomationHistory {
        runs: answer["runs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|run| {
                Some(AutomationRun {
                    run_id: text(run, "runId")?,
                    kind: text(run, "type"),
                    status: text(run, "status").unwrap_or_default(),
                    started_at: text(run, "startedAt").unwrap_or_default(),
                    completed_at: text(run, "completedAt"),
                    duration_ms: run["durationMs"].as_f64().map(|ms| ms.max(0.0) as u64),
                    error_message: text(run, "errorMessage"),
                    session_id: text(run, "sessionId"),
                })
            })
            .collect(),
        total_count: answer["totalCount"].as_u64().unwrap_or_default(),
    }
}

async fn call(port: u16, method: &str, params: Value) -> Result<Value, HarnessError> {
    Connection::shared(port)
        .await?
        .call(method, params)
        .await?
        .map_err(|failure| HarnessError::Protocol(format!("Factory daemon: {}", failure.message)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_now_opens_what_the_desktop_app_opens() {
        let spec = run_spec(&json!({"prompt":"Check the build","automationName":"Nightly",
            "automationId":"u-1","cwd":"C:/work","model":"custom:m","templateId":"triage"}));
        assert_eq!(spec.title, "[Automation] Nightly");
        assert_eq!(spec.cwd, "C:/work");
        assert_eq!(spec.model.as_deref(), Some("custom:m"));
        assert!(spec.prompt.starts_with("<system-reminder>\nYou are running an automation."));
        assert!(spec.prompt.ends_with("</system-reminder>\nCheck the build"));
        assert!(spec.prompt.contains("Regenerate VISUAL.html from scratch"));
        let tag = &spec.session["tags"][0];
        assert_eq!(tag["name"], "automation");
        assert_eq!(tag["metadata"]["type"], "run");
        assert_eq!(tag["metadata"]["triggerSource"], "manual");
        assert_eq!(tag["metadata"]["templateId"], "triage");
        assert_eq!(spec.session["blockOnMcpLoad"], true);
    }

    #[test]
    fn daemon_entries_and_history_read_as_the_page_shows_them() {
        let entry = json!({"id":"nightly","uuid":"u-1","name":"Nightly","status":"paused",
            "schedule":"0 2 * * *","nextRunAt":"2026-11-04T02:00:00Z","isValid":true,
            "path":"/x/nightly","prompt":"Summarise"});
        let listing = from_entry(&entry).unwrap();
        assert!(listing.paused);
        assert!(pending_setups(&json!({"pendingSetups":[{"automationUuid":"u-2","sessionId":"s-1","state":"needs_input"}]}))
            .first()
            .is_some_and(|p| p.state == "needs_input" && p.session_id.as_deref() == Some("s-1")));
        assert_eq!(listing.path, "/x/nightly");
        assert_eq!(listing.next_run_at.as_deref(), Some("2026-11-04T02:00:00Z"));
        let history = read_history(&json!({"totalCount":2,"runs":[
            {"runId":"r2","type":"manual","status":"success","startedAt":"b","durationMs":1200.0,"sessionId":"s-9"},
            {"runId":"r1","status":"failed","startedAt":"a","errorMessage":"boom"},
        ]}));
        assert_eq!(history.total_count, 2);
        assert_eq!(history.runs[0].session_id.as_deref(), Some("s-9"));
        assert_eq!(history.runs[0].duration_ms, Some(1200));
        assert_eq!(history.runs[1].error_message.as_deref(), Some("boom"));
    }
}
