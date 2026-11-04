//! The Factory desktop app's own slash commands in a Droid chat's `/` popup
//! (`chat.slashCommands.descriptions`, grouped as `slashCommandMenu.group`),
//! run by the app rather than sent to Droid. Droid's own commands and skills
//! sit beside them as before.
//!
//! The ones that wait on something Daemon doesn't have yet (Factory's
//! backend, or a later rank's screen) aren't offered; `factory-deviations.md`
//! lists them.

/// One of Factory's app commands, with its argument when it takes one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DroidCommand {
    /// `/compress [instructions]` (alias `/compact`).
    Compress(Option<String>),
    /// `/handoff`: a new session with a summary of this one.
    Handoff,
    /// `/fork`.
    Fork,
    /// `/rename [title]`.
    Rename(Option<String>),
    /// `/new` (alias `/clear`).
    New,
    /// `/model`.
    Model,
    /// `/settings`.
    Settings,
    /// `/copy`: the last assistant message to the clipboard.
    Copy,
    /// `/context`: the context window's breakdown.
    Context,
    /// `/help`: keyboard shortcuts and tips.
    Help,
    /// `/rewind-conversation`: back to before one of the person's messages.
    Rewind,
    /// `/pin` (alias `/favorite`): the session's pin on or off.
    Pin,
    /// `/btw [question]`: a side chat, asked without interrupting.
    Btw(Option<String>),
    /// `/cost`: the session's details and token usage.
    Cost,
    /// `/create-skill [workflow]`: the Create Skill dialog, the field filled
    /// with the argument.
    CreateSkill(Option<String>),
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
    CommandRow {
        name: "compress",
        description: "Compress the current session in place. Add instructions to customize the summary (alias: compact)",
        argument: Some("instructions"),
    },
    CommandRow { name: "compact", description: "Alias for /compress", argument: Some("instructions") },
    CommandRow {
        name: "handoff",
        description: "Start a new session with a summary of this conversation",
        argument: None,
    },
    CommandRow { name: "fork", description: "Fork this session into a new independent session", argument: None },
    CommandRow {
        name: "rename",
        description: "Rename the current session (e.g. /rename My Title)",
        argument: Some("title"),
    },
    CommandRow { name: "context", description: "Show context window usage breakdown", argument: None },
    CommandRow {
        name: "rewind-conversation",
        description: "Rewind the conversation to a previous message",
        argument: None,
    },
    CommandRow { name: "copy", description: "Copy the last assistant message to clipboard", argument: None },
    CommandRow { name: "new", description: "Start a new session", argument: None },
    CommandRow { name: "clear", description: "Alias for /new", argument: None },
    CommandRow { name: "model", description: "Open model selector", argument: None },
    CommandRow { name: "settings", description: "Navigate to settings page", argument: None },
    CommandRow { name: "help", description: "Open help modal with keyboard shortcuts and tips", argument: None },
    CommandRow { name: "pin", description: "Toggle pin on the current session (alias: favorite)", argument: None },
    CommandRow { name: "favorite", description: "Alias for /pin", argument: None },
    CommandRow { name: "btw", description: "Ask a question without interrupting", argument: Some("question") },
    // Factory's "Show token usage and cost details": Daemon has no Factory
    // credits, so `/cost` shows token usage only (deviation 33).
    CommandRow { name: "cost", description: "Show token usage", argument: None },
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
        "compress" | "compact" => Some(DroidCommand::Compress(argument)),
        "rename" => Some(DroidCommand::Rename(argument)),
        "handoff" => bare(DroidCommand::Handoff),
        "fork" => bare(DroidCommand::Fork),
        "new" | "clear" => bare(DroidCommand::New),
        "model" => bare(DroidCommand::Model),
        "settings" => bare(DroidCommand::Settings),
        "copy" => bare(DroidCommand::Copy),
        "context" => bare(DroidCommand::Context),
        "help" => bare(DroidCommand::Help),
        "rewind-conversation" => bare(DroidCommand::Rewind),
        "pin" | "favorite" => bare(DroidCommand::Pin),
        "btw" => Some(DroidCommand::Btw(argument)),
        "cost" => bare(DroidCommand::Cost),
        "create-skill" => Some(DroidCommand::CreateSkill(argument)),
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
            parse("  /compact keep the API notes "),
            Some(DroidCommand::Compress(Some("keep the API notes".into())))
        );
        assert_eq!(parse("/rename Release prep"), Some(DroidCommand::Rename(Some("Release prep".into()))));
        assert_eq!(parse("/clear"), Some(DroidCommand::New));
        assert_eq!(parse("/cost"), Some(DroidCommand::Cost));
        assert_eq!(
            parse("/create-skill Triage CI"),
            Some(DroidCommand::CreateSkill(Some("Triage CI".into())))
        );
        assert_eq!(parse("/fast"), None, "Factory's models only: not offered");
        let picked = zeron_proto::invocation::Invocation::Command { name: "cost".into() }.link();
        assert_eq!(parse(&picked), Some(DroidCommand::Cost), "a chip picked from the popup");
        assert_eq!(parse(&format!("{picked} ")), Some(DroidCommand::Cost));
        assert_eq!(parse("/fork now"), None, "a command without an argument takes none");
        assert_eq!(parse("/deploy"), None, "Droid's own commands go to Droid");
        assert_eq!(parse("compress"), None);
    }

    #[test]
    fn every_row_parses() {
        for row in ROWS.iter().filter(|row| !sent_to_droid(row.name)) {
            assert!(parse(&format!("/{}", row.name)).is_some(), "{}", row.name);
        }
    }
}
