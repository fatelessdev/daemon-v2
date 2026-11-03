//! The line above a Droid chat's composer while the session is busy with
//! something other than its reply, worded and ordered as the Factory desktop
//! app's active-session status (renderer `renderer-index.js:878660-878705`):
//! compacting the conversation first, then a model retry while it works.
use zeron_proto::droid_session::DroidSessionState;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StatusLine {
    /// `CompactingConversation`, with Factory's spinner.
    Compacting,
    /// Droid is backing off a failed model call (`llm_retry`).
    Retrying { attempt: u32 },
}

impl StatusLine {
    pub fn of(state: &DroidSessionState) -> Option<Self> {
        if state.working_state == "compacting_conversation" {
            return Some(Self::Compacting);
        }
        match &state.retry {
            Some(retry) if state.working() => Some(Self::Retrying { attempt: retry.attempt }),
            _ => None,
        }
    }

    /// Factory's words (`activeSession.compressingSessionHistoryTheSessionWill`,
    /// `BId`).
    pub fn text(&self) -> String {
        match self {
            Self::Compacting => {
                "Compressing session history. The session will continue automatically when done."
                    .into()
            }
            Self::Retrying { attempt } => format!("Retrying the model request (attempt {attempt})..."),
        }
    }

    /// Factory draws a spinner beside compacting only.
    pub fn spins(&self) -> bool {
        matches!(self, Self::Compacting)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::droid_session::LlmRetry;

    #[test]
    fn compacting_wins_and_a_retry_shows_only_while_working() {
        let mut state = DroidSessionState::new("s");
        state.retry = Some(LlmRetry { attempt: 3, reason: "overloaded".into() });
        assert_eq!(StatusLine::of(&state), None, "idle: the retry is over");
        state.working_state = "thinking".into();
        assert_eq!(
            StatusLine::of(&state).map(|l| l.text()),
            Some("Retrying the model request (attempt 3)...".into())
        );
        state.working_state = "compacting_conversation".into();
        assert_eq!(StatusLine::of(&state), Some(StatusLine::Compacting));
    }
}
