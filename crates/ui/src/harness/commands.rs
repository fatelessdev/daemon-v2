//! The Factory desktop app's own slash commands in a Droid chat's `/` popup
//! (`chat.slashCommands.descriptions`, grouped as `slashCommandMenu.group`),
//! run by the app rather than sent to Droid. Droid's own commands and skills
//! sit beside them as before.
//!
//! Only the ones with no click path in Daemon are offered, and no aliases:
//! the user's rule (2026-11-04, deviation 33). Pinning, renaming, forking,
//! a new chat, the model picker, settings and shortcuts, copying a reply, a
//! side chat, the session card and rewinding each have their own control.
//! The ones that wait on something Daemon doesn't have (Factory's backend,
//! or a later rank's screen) aren't offered either; `factory-deviations.md`
//! lists them.

/// One of Factory's app commands, with its argument when it takes one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DroidCommand {
    /// `/compress [instructions]`.
    Compress(Option<String>),
    /// `/handoff`: a new session with a summary of this one.
    Handoff,
    /// `/context`: the context window's breakdown.
    Context,
    /// `/create-skill [workflow]`: the Create Skill dialog, the field filled
    /// with the argument.
    CreateSkill(Option<String>),
    /// `/cwd [path]`: move the session to a folder, picked when none is
    /// given (`Utu`).
    Cwd(Option<String>),
}

/// A row of the `/` popup: its name, Factory's description, and a hint for
/// the argument it takes.
pub struct CommandRow {
    pub name: &'static str,
    pub description: &'static str,
    pub argument: Option<&'static str>,
}

/// Factory's commands Daemon runs, in the popup's order.
pub const ROWS: &[CommandRow] = &[
    // Factory's words without its "(alias: compact)": no aliases here.
    CommandRow {
        name: "compress",
        description: "Compress the current session in place. Add instructions to customize the summary",
        argument: Some("instructions"),
    },
    CommandRow {
        name: "handoff",
        description: "Start a new session with a summary of this conversation",
        argument: None,
    },
    CommandRow { name: "context", description: "Show context window usage breakdown", argument: None },
    CommandRow {
        name: "cwd",
        description: "Change the current session working directory",
        argument: Some("path"),
    },
    CommandRow {
        name: "create-skill",
        description: "Create a reusable skill from this session",
        argument: Some("workflow"),
    },
    // Droid runs these itself: the draft goes to it as Factory sends it (`HOo`).
    CommandRow {
        name: "readiness-report",
        description: "Evaluate the current repository for agent readiness and generate a report",
        argument: None,
    },
    CommandRow {
        name: "readiness-fix",
        description: "Fix failing agent readiness signals from the latest report",
        argument: None,
    },
];

/// Rows Droid runs itself: offered in the popup, sent to Droid as typed.
pub fn sent_to_droid(name: &str) -> bool {
    matches!(name, "readiness-report" | "readiness-fix")
}

/// The command a whole draft runs, if it is one: `/name` then, for the ones
/// that take it, the rest of the draft as the argument. A command picked
/// from the popup sits in the draft as its chip (an invocation link), read
/// as the `/name` it stands for.
pub fn parse(text: &str) -> Option<DroidCommand> {
    let text = zeron_proto::invocation::invocation_prompt(text);
    let text = text.trim();
    let rest = text.strip_prefix('/')?;
    let (name, argument) = match rest.split_once(char::is_whitespace) {
        Some((name, argument)) => (name, Some(argument.trim()).filter(|a| !a.is_empty())),
        None => (rest, None),
    };
    let argument = argument.map(str::to_owned);
    let bare = |command: DroidCommand| argument.is_none().then_some(command);
    match name {
        "compress" => Some(DroidCommand::Compress(argument)),
        "handoff" => bare(DroidCommand::Handoff),
        "context" => bare(DroidCommand::Context),
        "create-skill" => Some(DroidCommand::CreateSkill(argument)),
        "cwd" => Some(DroidCommand::Cwd(argument)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_draft_runs_factorys_command_with_its_argument() {
        assert_eq!(parse("/compress"), Some(DroidCommand::Compress(None)));
        assert_eq!(
            parse("  /compress keep the API notes "),
            Some(DroidCommand::Compress(Some("keep the API notes".into())))
        );
        assert_eq!(
            parse("/create-skill Triage CI"),
            Some(DroidCommand::CreateSkill(Some("Triage CI".into())))
        );
        let picked = zeron_proto::invocation::Invocation::Command { name: "context".into() }.link();
        assert_eq!(parse(&picked), Some(DroidCommand::Context), "a chip picked from the popup");
        assert_eq!(parse(&format!("{picked} ")), Some(DroidCommand::Context));
        assert_eq!(parse("/handoff now"), None, "a command without an argument takes none");
        assert_eq!(parse("/deploy"), None, "Droid's own commands go to Droid");
        assert_eq!(parse("compress"), None);
    }

    #[test]
    fn no_aliases_and_nothing_with_a_click_path() {
        for name in [
            "compact", "favorite", "clear", "pin", "cost", "model", "rewind-conversation", "rename", "fork", "new",
            "settings", "help", "copy", "btw", "fast", "cd",
        ] {
            assert_eq!(parse(&format!("/{name}")), None, "{name}");
            assert!(!ROWS.iter().any(|row| row.name == name), "{name}");
        }
    }

    #[test]
    fn every_row_parses() {
        for row in ROWS.iter().filter(|row| !sent_to_droid(row.name)) {
            assert!(parse(&format!("/{}", row.name)).is_some(), "{}", row.name);
        }
    }
}
