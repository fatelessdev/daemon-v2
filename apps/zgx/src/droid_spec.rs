//! Daemon: a Droid spec's or mission proposal's review, as the Factory
//! desktop app decides it (`FJl`, `zVn`, `XJl`, R:539580-539760, R:540242;
//! the submit `Plu`, R:900966-900993; the transcript's cards `Wjn`
//! R:408505-408539 and `lQn` R:436310-436334). Moved from GPUI's frozen
//! `crates/ui/src/harness/spec_review.rs`, with its tests; no drawing here.
//!
//! Two hooks in `chat.rs` call it: `session_value` hands over the review the
//! open chat waits on ([`waiting`], H1), which the composer then leaves
//! alone (`ask.kind = "review"`) and the Droid proxy publishes
//! (plugins/droid/spec.rs); `tool_row` gives an `ExitSpecMode` or
//! `ProposeMission` row its card ([`row`], H2); `blocks_of` and
//! `compact_blocks` keep that call out of any group of tools
//! ([`stands_alone`], H7).
//!
//! What zgx's transcript can't say, and how the card reads without it:
//! - A tool's input never reaches the doc (crates/engine `render_parts`,
//!   crates/doc `sanitize_tool_call`: inputs stay in the host's run journal),
//!   so a row has no plan or title. Where `Wjn` asks "is there a plan", the
//!   card counts one while the call's review waits (the question carries
//!   it); once the call is answered the card reads its plan and title back
//!   from the host's journal (`ReadReviewInput`, crates/engine
//!   droid_review.rs, through the Droid proxy's `review_input`; row 140).
//! - A call's input still streaming (`Fu.Streaming`): zgx's tool part has
//!   only `resolved` and `isError`, so `loading` is `PD`'s half alone: no
//!   plan while the call is under way (GPUI's rule).
//! - The result is the doc's summary (crates/doc `summarize_tool_output`,
//!   160 characters and "…"): Droid writes its JSON flags first
//!   (`{"approved":…`, `{"accepted":…`), so a cut summary is read by its
//!   head; the saved file's path, past the cut, is read from the whole
//!   output (`outputRef`) when asked (plugins/droid/spec_bridge.rs).

use std::cell::RefCell;
use std::collections::HashMap;

use serde_json::Value as Json;
use zeron_proto::droid_session::Autonomy;
use zgx_script::Value;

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

/// `L1.ProceedOnce`, `L1.Cancel`.
pub const PROCEED_ONCE: &str = "proceed_once";
pub const CANCEL: &str = "cancel";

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

/// How the person's approval answers Droid (`submitApproval`).
pub fn approval_outcome(chosen: Autonomy, options: &[(String, String)], new_chat: bool) -> (&'static str, Autonomy) {
    let new_chat = new_chat && handoff_offered(options);
    let level = effective(chosen, &levels(options, new_chat));
    (outcome(level, new_chat), level)
}

/// Whether `outcome` builds in a new session (`I8t`).
pub fn is_new_session(outcome: &str) -> bool {
    outcome.starts_with("proceed_new_session")
}

/// A comment on the spec.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Comment {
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

/// What a review is of (`mO`, R:436238).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Spec,
    Mission,
}

impl Kind {
    pub fn wire(self) -> &'static str {
        match self {
            Kind::Spec => "spec",
            Kind::Mission => "mission",
        }
    }

    /// The tool whose call it is (`Rtl`; `Upl`).
    fn of_tool(name: &str) -> Option<Self> {
        match name {
            "ExitSpecMode" => Some(Kind::Spec),
            "ProposeMission" => Some(Kind::Mission),
            _ => None,
        }
    }

    /// The question Daemon's Droid driver asks for it
    /// (crates/harness/src/droid/permission.rs `SPEC_HEADER`, `MISSION_HEADER`).
    fn of_header(header: &str) -> Option<Self> {
        match header {
            "Approve spec" => Some(Kind::Spec),
            "Mission proposal" => Some(Kind::Mission),
            _ => None,
        }
    }
}

/// Where a review stands in the transcript (`Wjn`'s `C`, `lQn`'s `p`).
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
    /// Factory's names; the card words them (`ui/ds/review_card.luau`).
    pub fn wire(self) -> &'static str {
        match self {
            CardState::Loading => "loading",
            CardState::AwaitingReview => "awaiting-review",
            CardState::Accepted => "accepted",
            CardState::Rejected => "rejected",
            CardState::Unreviewed => "unreviewed",
            CardState::Interrupted => "interrupted",
            CardState::Failed => "failed",
        }
    }
}

/// How the call stands, beside its result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CallState {
    pub is_error: bool,
    pub resolved: bool,
    /// The call is under way (`PD`: Streaming, Pending or Executing).
    pub running: bool,
    /// Droid's question about this call is waiting (`isPendingReview`).
    pub pending_review: bool,
}

/// `gHe` (R:78178), the refusal `ktl` reads as "rejected", bare or after
/// `Ulr` ("Error:").
const REFUSED: &str = "Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec.";

/// `Gva` (R:349003-349010): the results `eke` reads as interrupted.
const INTERRUPTED: [&str; 7] = [
    "Error: Tool execution was cancelled",
    "Tool execution cancelled by user",
    "Error: Tool execution cancelled by user",
    "Tool execution was cancelled by user",
    "Error: Tool execution was cancelled by user",
    "Tool execution cancelled: Batch cancelled",
    "Tool execution was interrupted",
];

/// Droid's result for a refused permission (ToolExecutor.ts 1586-1596,
/// `common:toolExecution.cancelledByUser`): a sent-back mission proposal.
const SENT_BACK: &str = "Tool execution cancelled by user";

/// `eke` (R:349505): the call never finished.
fn interrupted(result: &str) -> bool {
    let result = result.trim();
    INTERRUPTED.contains(&result) || result.to_lowercase().contains("tool execution cancelled: batch cancelled")
}

/// A boolean flag of Droid's JSON result, as `ktl` and `jpl` read it (only
/// a text that starts with "{"; a flag of another type is none). The doc's
/// summary of a long result is its head and "…": Droid writes the flag
/// first, so the head is read for it.
fn flag(result: &str, key: &str) -> Option<bool> {
    let text = result.trim();
    if !text.starts_with('{') {
        return None;
    }
    if let Ok(answer) = serde_json::from_str::<Json>(text) {
        return answer[key].as_bool();
    }
    let head = text.strip_suffix('…')?.strip_prefix('{')?.trim_start();
    let rest = head.strip_prefix(&format!("\"{key}\""))?.trim_start().strip_prefix(':')?.trim_start();
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

/// An approved spec's saved file (`ktl`'s `filePath`, non-blank), from a
/// result whole enough to have it.
pub fn saved_file(result: &str) -> Option<String> {
    let text = result.trim();
    if !text.starts_with('{') {
        return None;
    }
    let answer = serde_json::from_str::<Json>(text).ok()?;
    let path = answer["filePath"].as_str()?;
    (answer["approved"].as_bool() == Some(true) && !path.trim().is_empty()).then(|| path.to_owned())
}

/// What the transcript's row says of a review's call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    pub kind: Kind,
    /// The plan or proposal, when the doc carries the input (it doesn't).
    pub plan: String,
    pub title: Option<String>,
    pub state: CardState,
    /// Where an approved spec was saved (`savedFilePath`).
    pub saved_file: Option<String>,
}

/// The card for a review's tool call. `input` is none when the doc has
/// stripped it: a plan then counts as there while the review waits.
pub fn card(kind: Kind, input: Option<&Json>, result: Option<&str>, call: CallState) -> Card {
    let key = match kind {
        Kind::Spec => "plan",
        Kind::Mission => "proposal",
    };
    let plan = input.and_then(|i| i[key].as_str()).unwrap_or_default().to_owned();
    let title = input.and_then(|i| i["title"].as_str()).map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned);
    let has_plan = !plan.trim().is_empty() || (input.is_none() && call.pending_review);
    let text = result.unwrap_or_default();
    let state = match kind {
        Kind::Spec => spec_state(text, has_plan, call),
        Kind::Mission => mission_state(text, has_plan, call),
    };
    let saved_file = (kind == Kind::Spec).then(|| saved_file(text)).flatten();
    Card { kind, plan, title, state, saved_file }
}

/// The state an answered call's result reads (`ReadReviewInput`'s `result`,
/// `{ output?, isError }`, read from the run journal of the chat's host,
/// row 140): the card's when its part keeps no result, as a Droid chat's
/// never does (`crates/doc/src/parts.rs`, the `ToolResult` fold). Factory's
/// card reads it from the call's result (`Wjn`, `lQn`); B18e, the user's
/// choice. None without a result.
pub fn answered_state(kind: Kind, result: &Json) -> Option<CardState> {
    if !result.is_object() {
        return None;
    }
    let call = CallState { is_error: result["isError"].as_bool() == Some(true), resolved: true, running: false, pending_review: false };
    Some(card(kind, None, result["output"].as_str(), call).state)
}

/// `Wjn`'s order (R:408527-408539).
fn spec_state(text: &str, has_plan: bool, call: CallState) -> CardState {
    let trimmed = text.trim();
    let approved = if trimmed == REFUSED || trimmed == format!("Error: {REFUSED}") { Some(false) } else { flag(text, "approved") };
    if interrupted(text) {
        CardState::Interrupted
    } else if approved == Some(false) {
        CardState::Rejected
    } else if call.is_error {
        CardState::Failed
    } else if !has_plan && call.running {
        CardState::Loading
    } else if approved == Some(true) || (approved.is_none() && !trimmed.is_empty()) {
        CardState::Accepted
    } else if call.pending_review {
        CardState::AwaitingReview
    } else {
        CardState::Unreviewed
    }
}

/// `lQn`'s order (R:436322-436334), but a proposal sent back (Droid's
/// refusal, which `eke` reads as interrupted) reads "changes requested"
/// (deviation 138, the user's).
fn mission_state(text: &str, has_plan: bool, call: CallState) -> CardState {
    if text.trim() == SENT_BACK {
        CardState::Rejected
    } else if interrupted(text) {
        CardState::Interrupted
    } else if call.is_error {
        CardState::Failed
    } else if !has_plan && call.running {
        CardState::Loading
    } else {
        match flag(text, "accepted") {
            Some(true) => CardState::Accepted,
            Some(false) => CardState::Rejected,
            None => CardState::AwaitingReview,
        }
    }
}

/// Whether `part` is a review's call (`ExitSpecMode`, `ProposeMission`), which
/// stands in the reply as a card of its own, never inside a group of tools
/// or its fold (H7, chat.rs `blocks_of` and `compact_blocks`). Factory's
/// `Cdo` (R:441159) sorts both as "other": `J1l` (R:441255-441308) folds only
/// exploration and connector calls, an other call ends the fold and stands
/// alone (R:441302), and `I1l` (`y1l` R:440190) draws these two as their card
/// alone, full width (R:440759-440770).
pub fn stands_alone(part: &Json) -> bool {
    let call = &part["call"];
    part["kind"].as_str() == Some("tool")
        && call["kind"].as_str() == Some("unknown")
        && call["name"].as_str().and_then(Kind::of_tool).is_some()
}

/// A review's tool row's `review` field (H2): `{ kind, state, title?,
/// saved_file?, output_ref?, no_result? }`, and for a call not yet
/// resolved the state it reads while its review waits (`waiting_state`)
/// and while it runs with none (`running_state`): the row is built once
/// and kept, so the chat page picks between them by its `ask` and
/// `running` (ui/ds/review_card.luau).
/// `output_ref`, for an approved spec whose summary lost its saved file.
/// `no_result`, for an answered call whose part keeps no result (a Droid
/// chat's): the card reads its state from the one read back with its input
/// (`answered_state`, row 140).
pub fn row(part: &Json) -> Option<Value> {
    let call = &part["call"];
    if call["kind"].as_str() != Some("unknown") {
        return None;
    }
    let kind = Kind::of_tool(call["name"].as_str()?)?;
    let input = call.get("input").filter(|i| i.is_object());
    let result = part["output"].as_str();
    let resolved = part["resolved"].as_bool() == Some(true);
    let base = CallState { is_error: part["isError"].as_bool() == Some(true), resolved, running: false, pending_review: false };
    let card = card(kind, input, result, base);
    let mut fields = vec![("kind", Value::from(kind.wire())), ("state", Value::from(card.state.wire()))];
    if let Some(title) = &card.title {
        fields.push(("title", Value::from(title.as_str())));
    }
    if !card.plan.trim().is_empty() {
        fields.push(("plan", Value::from(card.plan.as_str())));
    }
    if !resolved {
        let waiting = self::card(kind, input, result, CallState { running: true, pending_review: true, ..base });
        let running = self::card(kind, input, result, CallState { running: true, ..base });
        fields.push(("waiting_state", Value::from(waiting.state.wire())));
        fields.push(("running_state", Value::from(running.state.wire())));
    }
    if resolved && result.is_none() {
        fields.push(("no_result", Value::from(true)));
    }
    match &card.saved_file {
        Some(path) => fields.push(("saved_file", Value::from(path.as_str()))),
        None if card.state == CardState::Accepted && kind == Kind::Spec => {
            if let Some(blob) = part["outputRef"].as_str().filter(|r| !r.is_empty()) {
                fields.push(("output_ref", Value::from(blob)));
            }
        }
        None => {}
    }
    Some(Value::record(fields))
}

/// A review the open chat waits on: Droid's question, as Daemon's driver
/// asks it (crates/harness/src/droid/permission.rs: the header, and what
/// the review reads in its `prefill`), and what the Plan tab needs of the
/// chat.
#[derive(Debug, Clone, PartialEq)]
pub struct Review {
    pub kind: Kind,
    pub request: String,
    pub question: String,
    pub plan: String,
    pub title: Option<String>,
    pub savings: Option<f64>,
    /// Droid's options as (label, outcome).
    pub options: Vec<(String, String)>,
    /// The call it reviews (the latest reply's: `isPendingReview` is the
    /// same tool use, R:445088).
    pub tool: Option<String>,
    /// The chat's own level (`Olu`), else Medium.
    pub default_level: Autonomy,
}

impl Review {
    /// The review `part` (an input part) asks, in reply `entry`, for a chat
    /// whose config is `config`.
    pub fn of(part: &Json, entry: &Json, config: &Json) -> Option<Self> {
        let request = part["requestId"].as_str()?;
        let [question] = part["questions"].as_array()?.as_slice() else {
            return None;
        };
        let kind = Kind::of_header(question["header"].as_str()?)?;
        let prefill: Json = serde_json::from_str(question["prefill"].as_str()?).ok()?;
        if prefill["kind"].as_str() != Some(kind.wire()) {
            return None;
        }
        let plan = match kind {
            Kind::Spec => prefill["plan"].as_str()?,
            Kind::Mission => prefill["proposal"].as_str().unwrap_or_default(),
        };
        let options = prefill["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| Some((o[0].as_str()?.to_owned(), o[1].as_str()?.to_owned())))
            .collect();
        let tool = entry["parts"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|p| {
                p["kind"].as_str() == Some("tool")
                    && p["resolved"].as_bool() != Some(true)
                    && p["call"]["name"].as_str().and_then(Kind::of_tool) == Some(kind)
            })
            .and_then(|p| p["id"].as_str())
            .map(str::to_owned);
        let default_level = crate::droid_autonomy::chip(config).and_then(|(level, _)| Autonomy::from_wire(level)).unwrap_or(Autonomy::Medium);
        Some(Self {
            kind,
            request: request.to_owned(),
            question: question["id"].as_str()?.to_owned(),
            plan: plan.to_owned(),
            title: prefill["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned),
            savings: prefill["contextSavingsPercent"].as_f64(),
            options,
            tool,
            default_level,
        })
    }

    /// The composer's `ask` for it: a review, which it draws nothing for
    /// (`getComposerPendingPermissions`, R:870771); the call it reviews and
    /// its title, for the transcript's card.
    pub fn ask(&self) -> Value {
        let mut fields = vec![
            ("request", Value::from(self.request.as_str())),
            ("kind", Value::from("review")),
            ("of", Value::from(self.kind.wire())),
        ];
        if let Some(tool) = &self.tool {
            fields.push(("tool", Value::from(tool.as_str())));
        }
        if let Some(title) = &self.title {
            fields.push(("title", Value::from(title.as_str())));
        }
        Value::record(fields)
    }
}

thread_local! {
    /// The reviews the chats shown wait on, by chat, and who hears them move.
    static WAITING: RefCell<HashMap<String, Review>> = RefCell::new(HashMap::new());
    static MOVED: RefCell<Option<Box<dyn Fn()>>> = const { RefCell::new(None) };
}

/// H1: what chat `chat` waits on (`part`, its latest reply's unresolved
/// input, in `entry`), its config `config`: the composer's `ask` when it's
/// a review, which is kept for the Droid proxy; none, and nothing kept,
/// when it isn't one.
pub fn waiting(chat: &str, part: Option<&Json>, entry: Option<&Json>, config: &Json) -> Option<Value> {
    let review = part.zip(entry).and_then(|(part, entry)| Review::of(part, entry, config));
    let ask = review.as_ref().map(Review::ask);
    let moved = WAITING.with_borrow_mut(|waiting| match review {
        Some(review) if waiting.get(chat) != Some(&review) => {
            waiting.insert(chat.to_owned(), review);
            true
        }
        Some(_) => false,
        None => waiting.remove(chat).is_some(),
    });
    if moved {
        MOVED.with_borrow(|heard| {
            if let Some(heard) = heard {
                heard();
            }
        });
    }
    ask
}

/// The reviews the chats shown wait on now.
pub fn reviews() -> HashMap<String, Review> {
    WAITING.with_borrow(Clone::clone)
}

/// The review chat `chat` waits on.
pub fn review(chat: &str) -> Option<Review> {
    WAITING.with_borrow(|waiting| waiting.get(chat).cloned())
}

/// `heard` called as a chat's review comes or goes (the Droid proxy, which
/// publishes later, with nothing borrowed).
pub fn on_moved(heard: impl Fn() + 'static) {
    MOVED.with_borrow_mut(|slot| *slot = Some(Box::new(heard)));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        assert!(is_new_session("proceed_new_session_low") && !is_new_session("proceed_once"));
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
            Comment { anchor_text: " First\n  line ".into(), body: " why? ".into(), line_number: 3 },
            Comment { anchor_text: "Second".into(), body: "no".into(), line_number: 4 },
        ];
        assert_eq!(feedback(&comments), "> First line (@line:3)\nwhy?\n\n> Second (@line:4)\nno");
        assert_eq!(feedback(&[]), "");
    }

    fn spec(input: Option<&Json>, result: Option<&str>, is_error: bool, resolved: bool, running: bool, pending_review: bool) -> CardState {
        card(Kind::Spec, input, result, CallState { is_error, resolved, running, pending_review }).state
    }

    #[test]
    fn the_spec_card_follows_wjns_order() {
        let input = json!({"plan": "do it", "title": "Refactor"});
        let i = Some(&input);
        assert_eq!(spec(i, None, false, false, true, true), CardState::AwaitingReview);
        // The run died with the question gone: never reviewed, not awaiting.
        assert_eq!(spec(i, None, false, false, false, false), CardState::Unreviewed);
        assert_eq!(spec(i, Some(r#"{"approved":true}"#), false, true, false, false), CardState::Accepted);
        assert_eq!(spec(i, Some(r#"{"approved":false}"#), false, true, false, false), CardState::Rejected);
        assert_eq!(spec(i, Some("done"), false, true, false, false), CardState::Accepted);
        assert_eq!(spec(i, None, false, true, false, false), CardState::Unreviewed);
        assert_eq!(spec(i, Some("boom"), true, true, false, false), CardState::Failed);
        // `ktl`'s refusal, bare or after "Error:", even as an error.
        assert_eq!(spec(i, Some(REFUSED), true, true, false, false), CardState::Rejected);
        assert_eq!(spec(i, Some(&format!("Error: {REFUSED}")), true, true, false, false), CardState::Rejected);
        // `eke`'s exact sentences and the batch's, before everything.
        for sentence in INTERRUPTED {
            assert_eq!(spec(i, Some(sentence), true, true, false, false), CardState::Interrupted, "{sentence}");
        }
        assert_eq!(spec(i, Some("Error: tool execution cancelled: batch cancelled (3)"), true, true, false, false), CardState::Interrupted);
        // Only the exact sentences: a tool that says more failed.
        assert_eq!(spec(i, Some("Tool execution was interrupted by the network"), true, true, false, false), CardState::Failed);
        let empty = json!({});
        let drafting = card(Kind::Spec, Some(&empty), None, CallState { running: true, ..CallState::default() });
        assert_eq!((drafting.state, drafting.title), (CardState::Loading, None));
    }

    #[test]
    fn with_its_input_stripped_a_spec_has_a_plan_while_its_review_waits() {
        // zgx's doc: no input. Waiting: awaiting review; under way with no
        // question yet: being written; neither: never reviewed.
        assert_eq!(spec(None, None, false, false, true, true), CardState::AwaitingReview);
        assert_eq!(spec(None, None, false, false, true, false), CardState::Loading);
        assert_eq!(spec(None, None, false, false, false, false), CardState::Unreviewed);
        assert_eq!(spec(None, Some(r#"{"approved":true,"message":"Spec mode exited. The user approved the plan. Continue with the implementation.","filePath":"C:\\Users…"#), false, true, false, false), CardState::Accepted);
    }

    #[test]
    fn a_cut_summary_is_read_by_its_head() {
        // JSON that doesn't parse and isn't the summary's cut: no flag, as
        // `ktl`'s failed parse.
        assert_eq!(flag(r#"{"approved":false,"message":""#, "approved"), None);
        assert_eq!(flag("{\"approved\": false, \"message\":\"x…", "approved"), Some(false));
        assert_eq!(flag("{\"message\":\"x\",\"approved\":true…", "approved"), None);
        assert_eq!(flag(r#"{"accepted":true,"missionDir":"/a…"#, "accepted"), Some(true));
        assert_eq!(flag("approved: true", "approved"), None);
        assert_eq!(flag(r#"{"approved":"yes"}"#, "approved"), None);
    }

    #[test]
    fn only_an_approved_spec_names_its_saved_file() {
        let input = json!({"plan": "do it"});
        let done = CallState { resolved: true, ..CallState::default() };
        let approved = r#"{"approved":true,"filePath":" C:/specs/a.md "}"#;
        assert_eq!(card(Kind::Spec, Some(&input), Some(approved), done).saved_file.as_deref(), Some(" C:/specs/a.md "));
        let refused = r#"{"approved":false,"filePath":"C:/specs/a.md"}"#;
        assert_eq!(card(Kind::Spec, Some(&input), Some(refused), done).saved_file, None);
        assert_eq!(saved_file(r#"{"approved":true,"filePath":"  "}"#), None);
    }

    fn mission(result: Option<&str>, is_error: bool, resolved: bool, running: bool, pending_review: bool) -> CardState {
        card(Kind::Mission, None, result, CallState { is_error, resolved, running, pending_review }).state
    }

    #[test]
    fn the_mission_card_follows_lqns_order_but_a_sent_back_one_reads_changes_requested() {
        assert_eq!(mission(None, false, false, true, true), CardState::AwaitingReview);
        assert_eq!(mission(None, false, false, true, false), CardState::Loading);
        // No unreviewed state: `lQn` falls to awaiting review.
        assert_eq!(mission(None, false, false, false, false), CardState::AwaitingReview);
        assert_eq!(mission(Some(r#"{"accepted":true,"missionDir":"/m"}"#), false, true, false, false), CardState::Accepted);
        assert_eq!(mission(Some(r#"{"accepted":false}"#), false, true, false, false), CardState::Rejected);
        // Droid's refusal (deviation 138); every other `eke` sentence stays.
        assert_eq!(mission(Some(SENT_BACK), true, true, false, false), CardState::Rejected);
        assert_eq!(mission(Some("Error: Tool execution cancelled by user"), true, true, false, false), CardState::Interrupted);
        assert_eq!(mission(Some("Tool execution was interrupted"), true, true, false, false), CardState::Interrupted);
        assert_eq!(mission(Some("boom"), true, true, false, false), CardState::Failed);
        assert_eq!(mission(Some("done"), false, true, false, false), CardState::AwaitingReview);
    }

    fn rows(part: Json) -> Json {
        crate::plugins::value_json(&row(&part).unwrap())
    }

    #[test]
    fn a_review_row_carries_its_card_and_what_it_reads_while_it_waits() {
        let open = rows(json!({ "kind": "tool", "id": "t1", "call": { "kind": "unknown", "name": "ExitSpecMode" }, "resolved": false }));
        assert_eq!(open, json!({ "kind": "spec", "state": "unreviewed", "waiting_state": "awaiting-review", "running_state": "loading" }));
        let approved = rows(json!({
            "kind": "tool", "id": "t1", "resolved": true, "outputRef": "chat/t1",
            "call": { "kind": "unknown", "name": "ExitSpecMode" },
            "output": "{\"approved\":true,\"message\":\"Spec mode exited…",
        }));
        assert_eq!(approved, json!({ "kind": "spec", "state": "accepted", "output_ref": "chat/t1" }));
        let saved = rows(json!({
            "kind": "tool", "id": "t1", "resolved": true,
            "call": { "kind": "unknown", "name": "ExitSpecMode" },
            "output": "{\"approved\":true,\"filePath\":\"/s.md\"}",
        }));
        assert_eq!(saved["saved_file"], "/s.md");
        let mission = rows(json!({ "kind": "tool", "id": "t2", "call": { "kind": "unknown", "name": "ProposeMission" }, "resolved": true, "isError": true, "output": SENT_BACK }));
        assert_eq!(mission, json!({ "kind": "mission", "state": "rejected" }));
        // A Droid chat's part: answered, no result kept; the card reads its
        // state with its input (row 140).
        let bare = rows(json!({ "kind": "tool", "id": "t4", "call": { "kind": "unknown", "name": "ExitSpecMode" }, "resolved": true, "isError": true }));
        assert_eq!(bare, json!({ "kind": "spec", "state": "failed", "no_result": true }));
        assert!(row(&json!({ "kind": "tool", "id": "t3", "call": { "kind": "unknown", "name": "Execute" } })).is_none());
    }

    fn asking(header: &str, prefill: Json) -> (Json, Json) {
        let part = json!({
            "kind": "input", "requestId": "r1", "resolved": false,
            "questions": [{ "id": "q1", "header": header, "question": "?", "options": ["Yes"], "prefill": prefill.to_string() }],
        });
        let entry = json!({ "role": "assistant", "parts": [
            { "kind": "tool", "id": "old", "call": { "kind": "unknown", "name": "ExitSpecMode" }, "resolved": true },
            { "kind": "tool", "id": "t9", "call": { "kind": "unknown", "name": "ExitSpecMode" }, "resolved": false },
            part.clone(),
        ] });
        (part, entry)
    }

    #[test]
    fn a_waiting_review_is_read_from_its_question() {
        let (part, entry) = asking("Approve spec", json!({
            "kind": "spec", "plan": "# P", "title": " T ", "contextSavingsPercent": 40.0,
            "options": [["Yes", "proceed_once"], ["No", "cancel"]],
        }));
        let config = json!({ "harness": zeron_proto::DROID_SLUG, "modelOptions": { "droidAutonomy": "low" } });
        let review = Review::of(&part, &entry, &config).unwrap();
        assert_eq!((review.kind, review.request.as_str(), review.question.as_str()), (Kind::Spec, "r1", "q1"));
        assert_eq!((review.plan.as_str(), review.title.as_deref(), review.savings), ("# P", Some("T"), Some(40.0)));
        assert_eq!(review.options, [("Yes".to_owned(), "proceed_once".to_owned()), ("No".to_owned(), "cancel".to_owned())]);
        assert_eq!((review.tool.as_deref(), review.default_level), (Some("t9"), Autonomy::Low));
        assert_eq!(crate::plugins::value_json(&review.ask()), json!({ "request": "r1", "kind": "review", "of": "spec", "tool": "t9", "title": "T" }));
        // Not a review: another header, or a prefill of another kind.
        assert!(Review::of(&asking("Approve command", json!({ "kind": "spec", "plan": "x" })).0, &entry, &config).is_none());
        assert!(Review::of(&asking("Approve spec", json!({ "kind": "mission", "plan": "x" })).0, &entry, &config).is_none());
        // A chat with no level of its own: Medium.
        let mission = asking("Mission proposal", json!({ "kind": "mission", "proposal": "M", "options": [] })).0;
        let review = Review::of(&mission, &entry, &json!({})).unwrap();
        assert_eq!((review.kind, review.plan.as_str(), review.tool, review.default_level), (Kind::Mission, "M", None, Autonomy::Medium));
    }

    #[test]
    fn a_review_is_kept_while_it_waits_and_heard_as_it_moves() {
        use std::rc::Rc;
        let heard = Rc::new(std::cell::Cell::new(0));
        let counter = heard.clone();
        on_moved(move || counter.set(counter.get() + 1));
        let (part, entry) = asking("Approve spec", json!({ "kind": "spec", "plan": "# P", "options": [] }));
        let config = json!({});
        assert!(waiting("c1", Some(&part), Some(&entry), &config).is_some());
        assert!(waiting("c1", Some(&part), Some(&entry), &config).is_some());
        assert_eq!((heard.get(), review("c1").map(|r| r.request)), (1, Some("r1".to_owned())));
        assert!(waiting("c1", None, None, &config).is_none());
        assert_eq!((heard.get(), review("c1")), (2, None));
        assert!(waiting("c1", None, None, &config).is_none());
        assert_eq!(heard.get(), 2);
    }
}
