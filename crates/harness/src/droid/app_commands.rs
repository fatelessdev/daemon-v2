//! The Factory desktop app's own commands in a Droid chat's `/` list, run by
//! this driver instead of going to Droid as a message (the user, 2026-11-16:
//! "listed by the Droid driver and run by the engine"). Only those Daemon has
//! no click path for (deviation 33): `/compress`, `/handoff`,
//! `/create-skill` and `/rewind-conversation` (the only way to the rewind
//! modal's list; a message's Rewind button opens it at that message);
//! `/context` is the composer ring's click and `/cwd` waits in the backlog.
//!
//! Factory's words, its table `Vzd` (R:848434-848547, I:3795-3803), with no
//! argument hints (Factory shows none for its own) and `/compress`'s
//! "(alias: compact)" dropped (no aliases). Every one takes the text after
//! its name (`GOo` R:848834 hands each its `args`): `/compress` and
//! `/handoff` as the summary's instructions (`S3`, `ly` R:876173-876232),
//! `/create-skill` as the dialog's workflow (`J1` R:876335-876342).
//! `/rewind-conversation` takes none (`sb = nb ? () => nA() : void 0`,
//! R:876348).
use zeron_proto::SlashCommand;

/// Which of the guarded commands the session is offered now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Offer {
    /// `/create-skill`: not while the session's mission holds it (`J1`'s
    /// `!Am`).
    pub skill_creation: bool,
    /// `/rewind-conversation`: not in a mission (`nb`'s `e2`, R:875760:
    /// `!hasMission && !missionHeader && !isMissionSessionExpected`), as
    /// Factory leaves `sb` unset there.
    pub rewind: bool,
}

impl Offer {
    /// Everything offered.
    pub const ALL: Offer = Offer { skill_creation: true, rewind: true };

    /// What a chat with run `options` is offered: `/create-skill` unless its
    /// mission holds it (`skill_held`); `/rewind-conversation` not in a
    /// mission, Droid 1.0's or a Missions 2.0 lead's (the chat's option, or
    /// Droid's tag: `lead`), nor in a child chat as the engine stamps it.
    pub fn of(options: &serde_json::Map<String, serde_json::Value>, lead: bool, skill_held: bool) -> Offer {
        use zeron_proto::mission::{child_chat, mission_mode, mission_v2};
        Offer {
            skill_creation: !skill_held,
            rewind: !(mission_mode(options) || mission_v2(options) || lead || child_chat(options)),
        }
    }

    fn offers(self, name: &str) -> bool {
        match name {
            "create-skill" => self.skill_creation,
            "rewind-conversation" => self.rewind,
            _ => true,
        }
    }
}

/// One of Factory's commands as typed, with the text after its name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppCommand {
    Compress(Option<String>),
    Handoff(Option<String>),
    CreateSkill(Option<String>),
    RewindConversation,
}

impl AppCommand {
    /// Its name, as the `/` list shows it.
    pub fn name(&self) -> &'static str {
        match self {
            AppCommand::Compress(_) => "compress",
            AppCommand::Handoff(_) => "handoff",
            AppCommand::CreateSkill(_) => "create-skill",
            AppCommand::RewindConversation => "rewind-conversation",
        }
    }
}

/// The rows, in Factory's order (`$Oo` R:848562-848575: all in group
/// `session`), `/rewind-conversation`'s words `I:3820`.
const ROWS: &[(&str, &str)] = &[
    ("compress", "Compress the current session in place. Add instructions to customize the summary"),
    ("handoff", "Start a new session with a summary of this conversation"),
    ("create-skill", "Create a reusable skill from this session"),
    ("rewind-conversation", "Rewind the conversation to a previous message"),
];

/// The rows the `/` list starts with. A guarded command is left out while
/// its [`Offer`] doesn't hold, as Factory unmounts it then (`Jzd`
/// R:848652-848833: not in the list at all).
pub fn rows(offer: Offer) -> Vec<SlashCommand> {
    ROWS.iter()
        .filter(|(name, _)| offer.offers(name))
        .map(|(name, description)| SlashCommand {
            name: (*name).to_owned(),
            description: (*description).to_owned(),
            input_hint: None,
        })
        .collect()
}

/// The command a whole prompt is, if it is one: `/name`, then the rest as its
/// text. A command picked from the `/` list rides the prompt as its chip (an
/// invocation link), read as the `/name` it stands for. A guarded command
/// only while the list offers it.
pub fn parse(prompt: &str, offer: Offer) -> Option<AppCommand> {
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
        "create-skill" if offer.skill_creation => Some(AppCommand::CreateSkill(argument)),
        "rewind-conversation" if offer.rewind => Some(AppCommand::RewindConversation),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_runs_factorys_command_with_its_text() {
        assert_eq!(parse("/compress", Offer::ALL), Some(AppCommand::Compress(None)));
        assert_eq!(
            parse("  /compress keep the API notes ", Offer::ALL),
            Some(AppCommand::Compress(Some("keep the API notes".into())))
        );
        assert_eq!(
            parse("/handoff keep the API notes", Offer::ALL),
            Some(AppCommand::Handoff(Some("keep the API notes".into()))),
            "Factory's ly passes the text as the summary's instructions"
        );
        assert_eq!(parse("/create-skill Triage CI", Offer::ALL), Some(AppCommand::CreateSkill(Some("Triage CI".into()))));
        let picked = zeron_proto::invocation::Invocation::Command { name: "handoff".into() }.link();
        assert_eq!(parse(&format!("{picked} "), Offer::ALL), Some(AppCommand::Handoff(None)), "a chip picked from the list");
        assert_eq!(parse("/deploy", Offer::ALL), None, "Droid's own commands go to Droid");
        assert_eq!(parse("compress", Offer::ALL), None);
    }

    #[test]
    fn a_guarded_command_is_neither_listed_nor_run_while_its_guard_holds() {
        let names = |offer| rows(offer).into_iter().map(|r| r.name).collect::<Vec<_>>();
        assert_eq!(names(Offer::ALL), ["compress", "handoff", "create-skill", "rewind-conversation"]);
        let held = Offer { skill_creation: false, rewind: true };
        assert_eq!(names(held), ["compress", "handoff", "rewind-conversation"]);
        assert_eq!(parse("/create-skill x", held), None);
        let mission = Offer { skill_creation: true, rewind: false };
        assert_eq!(names(mission), ["compress", "handoff", "create-skill"]);
        assert_eq!(parse("/rewind-conversation", mission), None, "nb: not in a mission");
        assert_eq!(parse("/rewind-conversation", Offer::ALL), Some(AppCommand::RewindConversation));
        assert_eq!(
            parse("/rewind-conversation to the start", Offer::ALL),
            Some(AppCommand::RewindConversation),
            "sb takes no text"
        );
    }

    #[test]
    fn no_hints_no_aliases_and_nothing_with_a_click_path() {
        assert!(rows(Offer::ALL).iter().all(|r| r.input_hint.is_none()));
        assert!(rows(Offer::ALL).iter().all(|r| !r.description.contains("alias")));
        for name in ["compact", "context", "cwd", "cd", "fork", "copy", "cost"] {
            assert_eq!(parse(&format!("/{name}"), Offer::ALL), None, "{name}");
        }
    }
}
