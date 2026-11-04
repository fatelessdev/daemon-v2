//! `/create-skill` in a Droid chat, as the Factory desktop app starts skill
//! creation (`HZd` R:867461): its dialog's words (`chat.createSkillModal`,
//! `Cdc` R:568241), the fork's title (`$Zd`), and the first message the fork
//! gets (`QZd`: the task in a `<system-notification>`, the skills reference
//! and the existing skills each in a `<system-reminder>`, then the person's
//! line). The task and reference texts are Factory's (`jZd`, `FZd`), copied
//! into `create_skill/`.

pub const TITLE: &str = "Create Skill";
pub const DESCRIPTION: &str = "Turn a workflow you repeat into a reusable skill that Droid can invoke later.";
/// How it works (`ydc`).
pub const HOW_IT_WORKS: [&str; 3] = [
    "Forks this conversation into a skill-creation session. Your current session stays intact.",
    "Droid reviews related context, like your local session history and the repository, to capture variations and edge cases.",
    "You review the proposed skill (name, description, instructions) and choose where to save it: project or personal.",
];
pub const FIELD_LABEL: &str = "Workflow to capture";
pub const FIELD_HELPER: &str = "Write 1–2 sentences: what it does and when to use it (keywords a user might say). Steps and checklists belong in the skill itself.";
pub const FIELD_PLACEHOLDER: &str = "e.g. Investigate a production error from logs and stack traces. Use when the user reports an incident or exception.";
pub const EXAMPLES_LABEL: &str = "Examples";
/// The examples, each with a "Use" button that fills the field (`bdc`).
pub const EXAMPLES: [&str; 4] = [
    "Generate descriptive commit messages from git diffs. Use when the user asks for help writing commit messages or reviewing staged changes.",
    "Triage and fix a failing CI workflow. Use when CI is failing and the user wants help getting tests and builds green.",
    "Safely upgrade an npm dependency in a TypeScript project. Use when upgrading packages or resolving type errors after an upgrade.",
    "Investigate a production error from logs and stack traces. Use when the user reports an incident, an exception, or elevated error rates.",
];
pub const USE: &str = "Use";
pub const CANCEL: &str = "Cancel";
pub const START: &str = "Start skill creation";
pub const STARTING: &str = "Starting...";
pub const EMPTY_ERROR: &str = "Describe the workflow you want to capture (one sentence is enough).";
pub const GENERIC_ERROR: &str = "Failed to start skill creation. Please try again.";
/// Why the command doesn't run while a mission is active (the reason
/// Factory's popup gives when `/create-skill` isn't mounted).
pub const UNAVAILABLE: &str = "Skill creation is only available in an active session";

const TASK: &str = include_str!("create_skill/task.md");
const REFERENCE: &str = include_str!("create_skill/reference.md");
/// Droid's locale-independent marker (`SKILL_CREATION_TITLE_MARKER`).
const TITLE_MARKER: &str = "[skill-creation]";
/// Droid's home folder name (`factoryDirName`).
const FACTORY_DIR: &str = ".factory";

/// The fork's title (`$Zd`).
pub fn fork_title(session_title: Option<&str>) -> String {
    let title = session_title.map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Session");
    format!("{TITLE_MARKER} Skill Creation: {title}")
}

/// The fork's first message (`QZd` and `activeSession.skillCreationUserMessage`):
/// `description` already trimmed, `home` the host's home folder when known
/// (Factory falls back to `~`), `existing` the session's skill files.
pub fn first_message(description: &str, home: Option<&str>, existing: &[String]) -> String {
    let home = home.map(|h| h.trim_end_matches(['/', '\\'])).unwrap_or("~");
    let personal = format!("{home}/{FACTORY_DIR}");
    // A checkout may give the files Windows line ends; Factory's are `\n`.
    let reference = REFERENCE.replace("\r\n", "\n");
    let task = TASK
        .replace("\r\n", "\n")
        .replace("{description}", description)
        .replace("{project}", &format!("{FACTORY_DIR}/skills"))
        .replace("{personal}", &format!("{personal}/skills"))
        .replace("{sessions}", &format!("{personal}/sessions"));
    let existing = if existing.is_empty() {
        "No existing skills found.".to_owned()
    } else {
        existing.iter().map(|path| format!("- {path}")).collect::<Vec<_>>().join("\n")
    };
    format!(
        "<system-notification>\n{task}\n</system-notification>\n\
         <system-reminder>\n{reference}\n</system-reminder>\n\
         <system-reminder>\n## Existing Skills\n{existing}\n</system-reminder>\n\
         Create a reusable skill: {description}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fork_is_titled_as_factory_titles_it() {
        assert_eq!(fork_title(Some("Release prep")), "[skill-creation] Skill Creation: Release prep");
        assert_eq!(fork_title(Some("  ")), "[skill-creation] Skill Creation: Session");
        assert_eq!(fork_title(None), "[skill-creation] Skill Creation: Session");
    }

    #[test]
    fn the_first_message_carries_the_task_reference_and_skills() {
        let text = first_message("Triage CI.", Some("C:/Users/me/"), &["a/SKILL.md".into()]);
        assert!(text.starts_with("<system-notification>\n# Skill Creation Task"));
        assert!(text.contains("## User Request\nTriage CI.\n"));
        assert!(text.contains("- **Project skills directory**: `.factory/skills/`"));
        assert!(text.contains("- **Personal skills directory**: `C:/Users/me/.factory/skills/`"));
        assert!(text.contains("Search `C:/Users/me/.factory/sessions/` for sessions"));
        assert!(text.contains("<system-reminder>\n## Skills Documentation Reference"));
        assert!(text.contains("## Existing Skills\n- a/SKILL.md\n</system-reminder>"));
        assert!(text.ends_with("</system-reminder>\nCreate a reusable skill: Triage CI."));
        assert!(!text.contains("{description}") && !text.contains("{sessions}"));
    }

    #[test]
    fn no_skills_and_no_home_read_as_factory_writes_them() {
        let text = first_message("x", None, &[]);
        assert!(text.contains("`~/.factory/skills/`"));
        assert!(text.contains("## Existing Skills\nNo existing skills found."));
    }
}
