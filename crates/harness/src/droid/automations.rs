//! Droid's automations, driven through its daemon as the Factory desktop app
//! drives them: `daemon.list_automations`, `pause_automation`,
//! `resume_automation`, `dispatch_automation_run`, `delete_automation` and
//! `get_automation_history` (`droid-sdk-core/.../daemon/schemas/automations.ts`).
//! Every verb takes the automation's folder name (`getAutomationDirName`).
//!
//! The daemon's entry lacks two things the page shows, which its own state
//! file keeps: the run count and the last run's session. Those are read from
//! `<factory home>/automations/<id>/memory/state.json`, and when the daemon
//! cannot be reached the whole list is read from disk the way the daemon
//! reads it (`discoverAllAutomations`): `HEARTBEAT.md`'s front matter for what
//! the automation is, `memory/state.json` for how its runs went.
use std::path::Path;

use serde_json::{Value, json};
use zeron_proto::automation::{
    AutomationHistory, AutomationListing, AutomationRun, AutomationRunSpec,
};

use super::daemon_client::Connection;
use crate::HarnessError;

/// What the Automations page can do to an automation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutomationAction {
    Pause,
    Resume,
    Run,
    Delete,
}

/// The automations Droid's daemon hosts, by name; read from disk when the
/// daemon cannot be reached.
pub async fn list(automations_dir: &Path, port: u16) -> Vec<AutomationListing> {
    match daemon_list(automations_dir, port).await {
        Ok(listings) => listings,
        Err(error) => {
            tracing::warn!(target: "zeron_harness::droid", %error, "listing automations from disk");
            list_automations(automations_dir)
        }
    }
}

async fn daemon_list(
    automations_dir: &Path,
    port: u16,
) -> Result<Vec<AutomationListing>, HarnessError> {
    let listed = call(port, "daemon.list_automations", json!({})).await?;
    let mut listings: Vec<AutomationListing> = listed["automations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| from_entry(entry, automations_dir))
        .collect();
    listings.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(listings)
}

/// One `AutomationEntry`, with the run state only its state file keeps.
fn from_entry(entry: &Value, automations_dir: &Path) -> Option<AutomationListing> {
    let id = entry["id"].as_str().filter(|id| !id.is_empty())?;
    let text = |key: &str| entry[key].as_str().map(str::to_owned);
    let state = read_state(&automations_dir.join(id));
    let from_state = |key: &str| state[key].as_str().map(str::to_owned);
    let status = text("status");
    Some(AutomationListing {
        id: id.to_owned(),
        name: text("name").unwrap_or_else(|| id.to_owned()),
        description: text("description"),
        schedule: text("schedule"),
        paused: status.as_deref() == Some("paused"),
        model: text("model"),
        last_run_at: text("lastRunAt").or_else(|| from_state("lastRunAt")),
        last_run_status: text("lastRunStatus").or_else(|| from_state("lastRunStatus")),
        last_run_session_id: from_state("lastRunSessionId"),
        run_count: state["runCount"].as_u64(),
        path: text("path")
            .unwrap_or_else(|| automations_dir.join(id).to_string_lossy().into_owned()),
        uuid: text("uuid"),
        prompt: text("prompt"),
        reasoning_effort: text("reasoningEffort"),
        next_run_at: text("nextRunAt"),
        working_directory: text("workingDirectory"),
        status,
        valid: entry["isValid"].as_bool().unwrap_or(true),
    })
}

/// Pause, resume, run now or delete `id` through Droid's daemon. A run now
/// answers with the session the daemon started for it.
pub async fn act(
    id: &str,
    action: AutomationAction,
    port: u16,
) -> Result<Option<String>, HarnessError> {
    let params = json!({"automationId": id, "automationDirName": id});
    let method = match action {
        AutomationAction::Pause => "daemon.pause_automation",
        AutomationAction::Resume => "daemon.resume_automation",
        AutomationAction::Run => "daemon.dispatch_automation_run",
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

fn read_state(dir: &Path) -> Value {
    std::fs::read_to_string(dir.join("memory").join("state.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

/// Every automation under `automations_dir` with a readable `HEARTBEAT.md`,
/// by name.
pub fn list_automations(automations_dir: &Path) -> Vec<AutomationListing> {
    let Ok(entries) = std::fs::read_dir(automations_dir) else {
        return Vec::new();
    };
    let mut listings: Vec<AutomationListing> = entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| {
            let id = entry.file_name().to_string_lossy().into_owned();
            read_automation(&entry.path(), &id)
        })
        .collect();
    listings.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    listings
}

fn read_automation(dir: &Path, id: &str) -> Option<AutomationListing> {
    let heartbeat = std::fs::read_to_string(dir.join("HEARTBEAT.md")).ok()?;
    let front: Value = front_matter(&heartbeat)
        .and_then(|yaml| serde_yaml_ng::from_str(yaml).ok())
        .unwrap_or(Value::Null);
    let state = read_state(dir);
    let text = |json: &Value, key: &str| json[key].as_str().map(str::to_owned);
    Some(AutomationListing {
        id: id.to_owned(),
        name: text(&front, "name").unwrap_or_else(|| id.to_owned()),
        description: text(&front, "description"),
        schedule: text(&front, "schedule"),
        paused: front["paused"].as_bool().unwrap_or(false),
        model: text(&front, "model"),
        last_run_at: text(&state, "lastRunAt"),
        last_run_status: text(&state, "lastRunStatus"),
        last_run_session_id: text(&state, "lastRunSessionId"),
        run_count: state["runCount"].as_u64(),
        path: dir.to_string_lossy().into_owned(),
        uuid: text(&front, "id"),
        prompt: heartbeat_body(&heartbeat),
        reasoning_effort: text(&front, "reasoningEffort"),
        next_run_at: None,
        working_directory: text(&front, "workingDirectory"),
        status: None,
        valid: true,
    })
}

/// The prompt under the front matter.
fn heartbeat_body(markdown: &str) -> Option<String> {
    let rest = markdown
        .strip_prefix("---\r\n")
        .or_else(|| markdown.strip_prefix("---\n"))?;
    let end = rest.find("\n---")?;
    let body = rest[end + 4..].trim();
    (!body.is_empty()).then(|| body.to_owned())
}

/// The YAML between a leading `---` line and the next one.
fn front_matter(markdown: &str) -> Option<&str> {
    let rest = markdown
        .strip_prefix("---\r\n")
        .or_else(|| markdown.strip_prefix("---\n"))?;
    let end = rest.find("\n---")?;
    Some(&rest[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_automations_by_name_with_their_run_state() {
        let dir = tempfile::tempdir().unwrap();
        let write = |id: &str, file: &str, body: &str| {
            let path = dir.path().join(id).join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, body).unwrap();
        };
        write(
            "nightly",
            "HEARTBEAT.md",
            "---\nname: Nightly report\nschedule: 0 2 * * *\npaused: true\n---\n\nprompt",
        );
        write(
            "nightly",
            "memory/state.json",
            r#"{"lastRunAt":"2026-11-01T02:00:00Z","lastRunStatus":"success","runCount":3}"#,
        );
        write(
            "a-check",
            "HEARTBEAT.md",
            "---\r\nname: \"* check\"\r\nschedule: '* * * * *'\r\n---\r\nbody",
        );
        write("broken", "notes.md", "no heartbeat");

        let listed = list_automations(dir.path());
        let summary: Vec<_> = listed
            .iter()
            .map(|a| (a.id.as_str(), a.name.as_str(), a.schedule.as_deref(), a.paused, a.run_count))
            .collect();
        assert_eq!(
            summary,
            [
                ("a-check", "* check", Some("* * * * *"), false, None),
                ("nightly", "Nightly report", Some("0 2 * * *"), true, Some(3)),
            ]
        );
        assert_eq!(listed[1].last_run_status.as_deref(), Some("success"));
        assert_eq!(listed[1].prompt.as_deref(), Some("prompt"));
    }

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
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("nightly").join("memory")).unwrap();
        std::fs::write(
            dir.path().join("nightly").join("memory").join("state.json"),
            r#"{"runCount":4,"lastRunSessionId":"s-9"}"#,
        )
        .unwrap();
        let entry = json!({"id":"nightly","uuid":"u-1","name":"Nightly","status":"paused",
            "schedule":"0 2 * * *","nextRunAt":"2026-11-04T02:00:00Z","isValid":true,
            "path":"/x/nightly","prompt":"Summarise"});
        let listing = from_entry(&entry, dir.path()).unwrap();
        assert!(listing.paused);
        assert_eq!(listing.run_count, Some(4));
        assert_eq!(listing.last_run_session_id.as_deref(), Some("s-9"));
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
