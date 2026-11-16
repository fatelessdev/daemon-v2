//! The Factory desktop app's own commands in a Droid chat's `/` list, run by
//! this driver instead of going to Droid as a message (the user, 2026-11-16:
//! "listed by the Droid driver and run by the engine"). Only those Daemon has
//! no click path for (deviation 33): `/compress`, `/handoff` and
//! `/create-skill`; `/context` is the composer ring's click and `/cwd` waits
//! in the backlog.
//!
//! Factory's words, its table `Vzd` (R:848434-848547, I:3795-3803), with no
//! argument hints (Factory shows none for its own) and `/compress`'s
//! "(alias: compact)" dropped (no aliases). Every one takes the text after
//! its name (`GOo` R:848834 hands each its `args`): `/compress` and
//! `/handoff` as the summary's instructions (`S3`, `ly` R:876173-876232),
//! `/create-skill` as the dialog's workflow (`J1` R:876335-876342).
use zeron_proto::SlashCommand;

/// One of Factory's commands as typed, with the text after its name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppCommand {
    Compress(Option<String>),
    Handoff(Option<String>),
    CreateSkill(Option<String>),
}

impl AppCommand {
    /// Its name, as the `/` list shows it.
    pub fn name(&self) -> &'static str {
        match self {
            AppCommand::Compress(_) => "compress",
            AppCommand::Handoff(_) => "handoff",
            AppCommand::CreateSkill(_) => "create-skill",
        }
    }
}

/// The rows, in Factory's order (`$Oo` R:848562: all in group `session`).
const ROWS: &[(&str, &str)] = &[
    ("compress", "Compress the current session in place. Add instructions to customize the summary"),
    ("handoff", "Start a new session with a summary of this conversation"),
    ("create-skill", "Create a reusable skill from this session"),
];

/// The rows the `/` list starts with. `/create-skill` is left out while the
/// session's mission holds it (`J1`'s `!Am`), as Factory unmounts it then
/// (`Jzd` R:848652-848833: not in the list at all).
pub fn rows(skill_creation: bool) -> Vec<SlashCommand> {
    ROWS.iter()
        .filter(|(name, _)| skill_creation || *name != "create-skill")
        .map(|(name, description)| SlashCommand {
            name: (*name).to_owned(),
            description: (*description).to_owned(),
            input_hint: None,
        })
        .collect()
}

/// The command a whole prompt is, if it is one: `/name`, then the rest as its
/// text. A command picked from the `/` list rides the prompt as its chip (an
/// invocation link), read as the `/name` it stands for. `/create-skill` only
/// while the list offers it.
pub fn parse(prompt: &str, skill_creation: bool) -> Option<AppCommand> {
    let text = zeron_proto::invocation::invocation_prompt(prompt);
    let rest = text.trim().strip_prefix('/')?;
    let (name, argument) = match rest.split_once(char::is_whitespace) {
        Some((name, argument)) => (name, Some(argument.trim()).filter(|a| !a.is_empty())),
        None => (rest, None),
    };
    let argument = argument.map(str::to_owned);
    match name {
        "compress" => Some(AppCommand::Compress(argument)),
        "handoff" => Some(AppCommand::Handoff(argument)),
        "create-skill" if skill_creation => Some(AppCommand::CreateSkill(argument)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_runs_factorys_command_with_its_text() {
        assert_eq!(parse("/compress", true), Some(AppCommand::Compress(None)));
        assert_eq!(
            parse("  /compress keep the API notes ", true),
            Some(AppCommand::Compress(Some("keep the API notes".into())))
        );
        assert_eq!(
            parse("/handoff keep the API notes", true),
            Some(AppCommand::Handoff(Some("keep the API notes".into()))),
            "Factory's ly passes the text as the summary's instructions"
        );
        assert_eq!(parse("/create-skill Triage CI", true), Some(AppCommand::CreateSkill(Some("Triage CI".into()))));
        let picked = zeron_proto::invocation::Invocation::Command { name: "handoff".into() }.link();
        assert_eq!(parse(&format!("{picked} "), true), Some(AppCommand::Handoff(None)), "a chip picked from the list");
        assert_eq!(parse("/deploy", true), None, "Droid's own commands go to Droid");
        assert_eq!(parse("compress", true), None);
    }

    #[test]
    fn create_skill_is_neither_listed_nor_run_while_a_mission_holds_it() {
        let names = |on| rows(on).into_iter().map(|r| r.name).collect::<Vec<_>>();
        assert_eq!(names(true), ["compress", "handoff", "create-skill"]);
        assert_eq!(names(false), ["compress", "handoff"]);
        assert_eq!(parse("/create-skill x", false), None);
    }

    #[test]
    fn no_hints_no_aliases_and_nothing_with_a_click_path() {
        assert!(rows(true).iter().all(|r| r.input_hint.is_none()));
        assert!(rows(true).iter().all(|r| !r.description.contains("alias")));
        for name in ["compact", "context", "cwd", "cd", "rewind-conversation", "fork", "copy", "cost"] {
            assert_eq!(parse(&format!("/{name}"), true), None, "{name}");
        }
    }
}
