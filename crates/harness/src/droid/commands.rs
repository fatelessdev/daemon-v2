//! Droid's slash commands for the composer's `/` popup, as the desktop app
//! fills its menu (`renderer-index.js` `listCommands`, groups `Custom
//! commands` and `Skills`): the session's custom commands
//! (`list_commands`) and the skills a person can invoke (`list_skills`,
//! enabled and `userInvocable`). Picking one sends `/name args`, which Droid
//! resolves into the command's prompt when the message arrives
//! (`streamingJsonRpcExecRunner` `handleListCommands`).
use serde_json::Value;
use zeron_proto::SlashCommand;

use super::normalize::string;

/// The `/` entries for a `list_commands` and a `list_skills` answer:
/// custom commands first, then skills, as the app groups them.
pub(super) fn slash_commands(commands: &Value, skills: &Value) -> Vec<SlashCommand> {
    let custom = commands["commands"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let name = c["name"]
                .as_str()
                .map(|n| n.trim_start_matches('/'))
                .filter(|n| !n.is_empty())?;
            Some(SlashCommand {
                name: name.to_owned(),
                description: string(c, "description").to_owned(),
                input_hint: c["argumentHint"]
                    .as_str()
                    .filter(|h| !h.is_empty())
                    .map(str::to_owned),
            })
        });
    let skills = skills["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["enabled"] != false && s["userInvocable"] != false)
        .filter_map(|s| {
            let name = s["name"].as_str().filter(|n| !n.is_empty())?;
            Some(SlashCommand {
                name: name.to_owned(),
                description: string(s, "description").to_owned(),
                input_hint: None,
            })
        });
    let mut entries: Vec<SlashCommand> = Vec::new();
    for entry in custom.chain(skills) {
        if !entries.iter().any(|e| e.name == entry.name) {
            entries.push(entry);
        }
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn custom_commands_then_invocable_skills() {
        let commands = json!({"commands": [
            {"name": "review-pr", "description": "Review a PR", "argumentHint": "<number>"},
        ]});
        let skills = json!({"skills": [
            {"name": "wiki", "description": "Write the wiki", "enabled": true, "userInvocable": true},
            {"name": "hidden", "description": "Model only", "userInvocable": false},
            {"name": "off", "description": "Disabled", "enabled": false},
            {"name": "review-pr", "description": "Same name as a command"},
        ]});
        let entries = slash_commands(&commands, &skills);
        let names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["review-pr", "wiki"]);
        assert_eq!(entries[0].input_hint.as_deref(), Some("<number>"));
    }
}
