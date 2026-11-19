//! A spec's review, as the Factory desktop app decides it (`FJl`, `zVn`,
//! `XJl`, R:539580-539760, R:540242; the transcript's card `Wjn`, `Etl`,
//! R:408085-408570). No drawing here: [`super::spec_review_view`] draws it.
use serde_json::Value;
use zeron_proto::droid_session::Autonomy;

/// `DS`: where the approved spec is built.
fn outcome(level: Autonomy, new_chat: bool) -> &'static str {
    // `O9t`.
    match (level, new_chat) {
        (Autonomy::Off, false) => "proceed_once",
        (Autonomy::Low, false) => "proceed_auto_run_low",
        (Autonomy::Medium, false) => "proceed_auto_run_medium",
        (Autonomy::High, false) => "proceed_auto_run_high",
        (Autonomy::Off, true) => "proceed_new_session",
        (Autonomy::Low, true) => "proceed_new_session_low",
        (Autonomy::Medium, true) => "proceed_new_session_medium",
        (Autonomy::High, true) => "proceed_new_session_high",
    }
}

fn has(options: &[(String, String)], value: &str) -> bool {
    options.iter().any(|(_, offered)| offered == value)
}

/// `isHandoffOffered`: any new-session outcome Droid offers.
pub fn handoff_offered(options: &[(String, String)]) -> bool {
    Autonomy::ALL.into_iter().any(|level| has(options, outcome(level, true)))
}

/// `b`: the levels Droid offers for this choice of chat.
pub fn levels(options: &[(String, String)], new_chat: bool) -> Vec<Autonomy> {
    Autonomy::ALL.into_iter().filter(|level| has(options, outcome(*level, new_chat))).collect()
}

/// `S`: the highest offered level not above the one chosen, else the lowest
/// offered.
pub fn effective(chosen: Autonomy, offered: &[Autonomy]) -> Autonomy {
    let rank = |level: Autonomy| Autonomy::ALL.iter().position(|l| *l == level).unwrap_or(0);
    offered
        .iter()
        .copied()
        .filter(|level| rank(*level) <= rank(chosen))
        .next_back()
        .or_else(|| offered.first().copied())
        .unwrap_or(Autonomy::Off)
}

/// The level a click moves to (`QJl`'s `u`): the next offered, round.
pub fn next_level(current: Autonomy, offered: &[Autonomy]) -> Autonomy {
    let Some(at) = offered.iter().position(|level| *level == current) else {
        return current;
    };
    offered[(at + 1) % offered.len()]
}

/// `chatComposerAutonomySelector.levels.*.tooltip`.
pub fn level_tooltip(level: Autonomy) -> &'static str {
    match level {
        Autonomy::Off => "Autonomy: Off (all actions require approval)",
        Autonomy::Low => "Autonomy: Low (edits and read-only commands)",
        Autonomy::Medium => "Autonomy: Medium (allow reversible commands)",
        Autonomy::High => "Autonomy: High (allow all commands)",
    }
}

/// How the person's approval answers Droid (`submitApproval`).
pub fn approval_outcome(chosen: Autonomy, options: &[(String, String)], new_chat: bool) -> (&'static str, Autonomy) {
    let new_chat = new_chat && handoff_offered(options);
    let level = effective(chosen, &levels(options, new_chat));
    (outcome(level, new_chat), level)
}

/// A comment on the spec.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Comment {
    pub id: u64,
    pub anchor_text: String,
    pub body: String,
    pub line_number: usize,
}

/// `XJl`: the line the anchor first appears on, else the first.
pub fn line_number(plan: &str, anchor: &str) -> usize {
    let anchor = anchor.trim();
    if anchor.is_empty() {
        return 1;
    }
    plan.find(anchor).map_or(1, |at| plan[..at].split('\n').count())
}

/// `zVn`: what the comments say to Droid.
pub fn feedback(comments: &[Comment]) -> String {
    comments
        .iter()
        .map(|comment| {
            let anchor = comment.anchor_text.split_whitespace().collect::<Vec<_>>().join(" ");
            format!("> {anchor} (@line:{})\n{}", comment.line_number, comment.body.trim())
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Where a spec stands in the transcript (`Wjn`'s `C`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardState {
    Loading,
    AwaitingReview,
    Accepted,
    Rejected,
    Unreviewed,
    Interrupted,
    Failed,
}

impl CardState {
    /// `chat.v3ExitSpecModeToolResult.*`.
    pub fn word(self) -> &'static str {
        match self {
            CardState::Loading => "Writing spec…",
            CardState::AwaitingReview => "Awaiting review",
            CardState::Accepted => "Approved",
            CardState::Rejected => "Changes requested",
            CardState::Unreviewed => "Not reviewed",
            CardState::Interrupted => "Interrupted",
            CardState::Failed => "Failed",
        }
    }
}

/// The tool whose call is a spec (`Rtl`).
pub const SPEC_TOOL: &str = "ExitSpecMode";

/// What the transcript's row says of an `ExitSpecMode` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    pub plan: String,
    pub title: String,
    pub state: CardState,
    /// Where an approved spec was saved (`savedFilePath`).
    pub saved_file: Option<String>,
}

/// How the call stands, beside its result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CallState {
    pub is_error: bool,
    pub resolved: bool,
    /// Droid's question about this spec is waiting (`isPendingReview`).
    pub pending_review: bool,
}

/// `eke`: the call never finished.
fn interrupted(result: &str) -> bool {
    let result = result.trim().to_lowercase();
    result.starts_with("tool execution") && (result.contains("cancelled") || result.contains("interrupted"))
}

/// The card for a spec's tool call (`Wjn`, `Etl`). A call still open with no
/// question waiting (the run died) reads "Not reviewed", as `Wjn`'s last branch.
pub fn card(input: Option<&Value>, result: Option<&str>, call: CallState) -> Card {
    let plan = input.and_then(|i| i["plan"].as_str()).unwrap_or_default().to_owned();
    let title = input
        .and_then(|i| i["title"].as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or("Untitled specification")
        .to_owned();
    let text = result.unwrap_or_default();
    let answer = serde_json::from_str::<Value>(text).ok();
    let approved = answer.as_ref().and_then(|v| v["approved"].as_bool());
    let state = if interrupted(text) {
        CardState::Interrupted
    } else if approved == Some(false) {
        CardState::Rejected
    } else if call.is_error {
        CardState::Failed
    } else if !call.resolved && plan.trim().is_empty() {
        CardState::Loading
    } else if approved == Some(true) || (approved.is_none() && !text.trim().is_empty()) {
        CardState::Accepted
    } else if call.pending_review {
        CardState::AwaitingReview
    } else {
        CardState::Unreviewed
    };
    let saved_file = answer
        .as_ref()
        .filter(|_| approved == Some(true))
        .and_then(|v| v["filePath"].as_str())
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(str::to_owned);
    Card { plan, title, state, saved_file }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(values: &[&str]) -> Vec<(String, String)> {
        values.iter().map(|value| (format!("label {value}"), (*value).to_owned())).collect()
    }

    #[test]
    fn approving_answers_with_the_offered_level_nearest_below() {
        let all = options(&[
            "proceed_once",
            "proceed_auto_run_low",
            "proceed_auto_run_medium",
            "proceed_new_session",
            "proceed_new_session_low",
            "cancel",
        ]);
        assert!(handoff_offered(&all));
        assert_eq!(levels(&all, false), [Autonomy::Off, Autonomy::Low, Autonomy::Medium]);
        // High isn't offered: Medium answers in this chat, Low in a new one.
        assert_eq!(approval_outcome(Autonomy::High, &all, false), ("proceed_auto_run_medium", Autonomy::Medium));
        assert_eq!(approval_outcome(Autonomy::High, &all, true), ("proceed_new_session_low", Autonomy::Low));
        assert_eq!(approval_outcome(Autonomy::Off, &all, false), ("proceed_once", Autonomy::Off));
    }

    #[test]
    fn a_new_chat_is_only_chosen_when_droid_offers_one() {
        let here = options(&["proceed_once", "proceed_auto_run_medium"]);
        assert!(!handoff_offered(&here));
        assert_eq!(approval_outcome(Autonomy::Medium, &here, true), ("proceed_auto_run_medium", Autonomy::Medium));
    }

    #[test]
    fn the_autonomy_button_moves_round_the_offered_levels() {
        let offered = [Autonomy::Off, Autonomy::Low, Autonomy::High];
        assert_eq!(next_level(Autonomy::Low, &offered), Autonomy::High);
        assert_eq!(next_level(Autonomy::High, &offered), Autonomy::Off);
        assert_eq!(effective(Autonomy::Medium, &offered), Autonomy::Low);
        assert_eq!(effective(Autonomy::Off, &[Autonomy::Low]), Autonomy::Low);
    }

    #[test]
    fn comments_read_as_factorys_feedback() {
        let plan = "# Title\n\nFirst line\nSecond line\n";
        assert_eq!(line_number(plan, "Second"), 4);
        assert_eq!(line_number(plan, "missing"), 1);
        assert_eq!(line_number(plan, "  "), 1);
        let comments = [
            Comment { id: 1, anchor_text: " First\n  line ".into(), body: " why? ".into(), line_number: 3 },
            Comment { id: 2, anchor_text: "Second".into(), body: "no".into(), line_number: 4 },
        ];
        assert_eq!(feedback(&comments), "> First line (@line:3)\nwhy?\n\n> Second (@line:4)\nno");
        assert_eq!(feedback(&[]), "");
    }

    #[test]
    fn the_card_follows_factorys_order() {
        let input = serde_json::json!({"plan": "do it", "title": "Refactor"});
        let state = |result: Option<&str>, is_error, resolved, pending_review| {
            card(Some(&input), result, CallState { is_error, resolved, pending_review }).state
        };
        assert_eq!(state(None, false, false, true), CardState::AwaitingReview);
        // The run died with the question gone: never reviewed, not awaiting.
        assert_eq!(state(None, false, false, false), CardState::Unreviewed);
        assert_eq!(state(Some(r#"{"approved":true}"#), false, true, false), CardState::Accepted);
        assert_eq!(state(Some(r#"{"approved":false}"#), false, true, false), CardState::Rejected);
        assert_eq!(state(Some("done"), false, true, false), CardState::Accepted);
        assert_eq!(state(None, false, true, false), CardState::Unreviewed);
        assert_eq!(state(Some("boom"), true, true, false), CardState::Failed);
        assert_eq!(state(Some("Tool execution was interrupted"), true, true, false), CardState::Interrupted);
        let empty = serde_json::json!({});
        let drafting = card(Some(&empty), None, CallState::default());
        assert_eq!(drafting.state, CardState::Loading);
        assert_eq!(drafting.title, "Untitled specification");
    }

    #[test]
    fn only_an_approved_spec_names_its_saved_file() {
        let input = serde_json::json!({"plan": "do it"});
        let done = CallState { resolved: true, ..CallState::default() };
        let approved = r#"{"approved":true,"filePath":" C:/specs/a.md "}"#;
        assert_eq!(card(Some(&input), Some(approved), done).saved_file.as_deref(), Some("C:/specs/a.md"));
        let refused = r#"{"approved":false,"filePath":"C:/specs/a.md"}"#;
        assert_eq!(card(Some(&input), Some(refused), done).saved_file, None);
    }
}
