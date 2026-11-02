//! The automations on this device's disk (`<factory home>/automations/<id>`),
//! read the way Droid's daemon reads them (`discoverAllAutomations`): the
//! `HEARTBEAT.md` front matter for what the automation is, `memory/state.json`
//! for how its runs went.
use std::path::Path;

use serde_json::Value;
use zeron_proto::automation::AutomationListing;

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
    let state: Value = std::fs::read_to_string(dir.join("memory").join("state.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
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
    })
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
    }
}
