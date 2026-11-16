//! Daemon: `/create-skill`'s texts, as the Factory desktop app starts skill
//! creation (`HZd` R:867461-867505): the fork's title (`$Zd` R:867457) and
//! the first message the fork gets (`QZd` R:867436-867448: the task in a
//! `<system-notification>`, the skills reference and the existing skills
//! each in a `<system-reminder>`, then the person's line,
//! `activeSession.skillCreationUserMessage` I:3085). The task and reference
//! are Factory's (`jZd`, `FZd`), in `create_skill/`. Moved beside the proxy
//! from the frozen GPUI app's `crates/ui/src/harness/create_skill.rs`; the
//! dialog's words are the Droid plugin's (`locales/en.json`, `create_skill`).

const TASK: &str = include_str!("create_skill/task.md");
const REFERENCE: &str = include_str!("create_skill/reference.md");
/// Droid's locale-independent marker (`SKILL_CREATION_TITLE_MARKER`).
const TITLE_MARKER: &str = "[skill-creation]";
/// Droid's home folder name (`factoryDirName`).
const FACTORY_DIR: &str = ".factory";

/// The fork's title (`$Zd`): "Session" for a session with no title.
pub fn fork_title(session_title: Option<&str>) -> String {
    let title = session_title.map(str::trim).filter(|t| !t.is_empty()).unwrap_or("Session");
    format!("{TITLE_MARKER} Skill Creation: {title}")
}

/// The fork's first message (`QZd`): `description` already trimmed, `home`
/// the host's home folder when known (Factory falls back to `~`),
/// `existing` the fork's skill files (`UZd` R:867420).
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
        assert!(!text.contains("{description}") && !text.contains("{sessions}") && !text.contains('\r'));
    }

    #[test]
    fn no_skills_and_no_home_read_as_factory_writes_them() {
        let text = first_message("x", None, &[]);
        assert!(text.contains("`~/.factory/skills/`"));
        assert!(text.contains("## Existing Skills\nNo existing skills found."));
    }
}
