//! Droid's requests to the person.
//!
//! - `droid.request_permission` (a batch of tool calls Droid's autonomy level
//!   does not cover, or a spec to approve): the person picks one of the
//!   options Droid offers, by Droid's own labels, as the desktop app's
//!   permission card offers them; a title run refuses. A spec or a mission
//!   proposal is a review (its question's prefill), which zgx's Plan tab
//!   answers, as the desktop app's review panel does (`PLo`, `Plu`).
//! - `droid.ask_user` (Droid's `AskUser` questionnaire) and
//!   `droid.pick_options` (a picker over server-supplied rows) become
//!   [`UserInputQuestion`]s; no answer is Droid's own cancel.
use serde_json::{Value, json};
use zeron_proto::{UserInputAnswer, UserInputQuestion};

use super::normalize::string;
use crate::approval;

/// How to answer one permission request.
pub(super) enum Decision {
    Answer(Value),
    /// Ask the person to pick one of Droid's own options, by its label.
    Ask {
        question: UserInputQuestion,
        choices: Choices,
    },
}

/// The options Droid offered, as (label, value).
#[derive(Clone, Debug)]
pub(super) struct Choices {
    options: Vec<(String, String)>,
}

impl Choices {
    /// Droid's answer for what the person picked: the picked option, else a
    /// cancel (no pick, free text, or the card closed). A spec's review adds
    /// its comments, and starts a new session itself (`bPo`, R:856647:
    /// `clientStartsHandoffSession`).
    pub(super) fn answer(&self, question: &UserInputQuestion, answers: &[UserInputAnswer]) -> Value {
        let Some(value) = answers
            .iter()
            .filter(|a| a.question_id == question.id)
            .flat_map(|a| &a.labels)
            .find_map(|label| self.options.iter().find(|(l, _)| l == label))
            .map(|(_, value)| value)
        else {
            return cancel();
        };
        let mut answer = json!({"selectedOption": value});
        // A review (a spec's, or a mission proposal's: `respondToPermission`'s
        // `comment`, R:104293) carries its comments.
        let spec = SpecRequest::of(question).is_some();
        if spec || is_mission_review(question) {
            if let Some(comment) = answers
                .iter()
                .find(|a| a.question_id == spec_comment_id(&question.id))
                .and_then(|a| a.labels.first())
            {
                answer["comment"] = json!(comment);
            }
        }
        if spec && value.starts_with(NEW_SESSION_OUTCOME) {
            answer["clientStartsHandoffSession"] = json!(true);
        }
        answer
    }
}

/// `I8t`: the outcomes that build in a new session.
const NEW_SESSION_OUTCOME: &str = "proceed_new_session";
const SPEC_HEADER: &str = "Approve spec";
/// A mission proposal's question (its review is kind Mission, `PLo`
/// R:870702-870703): the header the GPUI menu had, kept.
const MISSION_HEADER: &str = "Mission proposal";

/// Whether a question is a mission proposal's review.
fn is_mission_review(question: &UserInputQuestion) -> bool {
    question.header == MISSION_HEADER
        && question
            .prefill
            .as_deref()
            .and_then(|p| serde_json::from_str::<Value>(p).ok())
            .is_some_and(|p| p["kind"] == "mission")
}

/// A spec Droid wants approved, as the desktop app's review reads it (`PLo`,
/// R:870690). It rides on its question's `prefill`, which only the Plan tab
/// reads: a spec's question has no typed answer.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecRequest {
    pub plan: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub context_savings_percent: Option<f64>,
    /// Droid's options as (label, outcome): those a client that starts new
    /// sessions itself may offer (`allowedOutcomes`, R:870745).
    pub options: Vec<(String, String)>,
}

impl SpecRequest {
    /// The spec a question asks about, when it does.
    pub fn of(question: &UserInputQuestion) -> Option<Self> {
        if question.header != SPEC_HEADER {
            return None;
        }
        serde_json::from_str(question.prefill.as_deref()?).ok()
    }

    /// The answer that picks `outcome`, with the review's comments.
    pub fn answers(&self, question_id: &str, outcome: &str, comment: Option<String>) -> Vec<UserInputAnswer> {
        let Some((label, _)) = self.options.iter().find(|(_, value)| value == outcome) else {
            return Vec::new();
        };
        let mut answers = vec![UserInputAnswer { question_id: question_id.to_owned(), labels: vec![label.clone()] }];
        if let Some(comment) = comment {
            answers.push(UserInputAnswer { question_id: spec_comment_id(question_id), labels: vec![comment] });
        }
        answers
    }

    fn from_details(details: &Value, options: &[(String, String)]) -> Option<Self> {
        let plan = details["plan"].as_str()?.to_owned();
        let handoff = details["supportsClientStartedHandoff"] == true;
        Some(Self {
            plan,
            title: details["title"].as_str().map(str::to_owned),
            context_savings_percent: details["contextSavingsPercent"].as_f64(),
            options: options
                .iter()
                .filter(|(_, value)| handoff || !value.starts_with(NEW_SESSION_OUTCOME))
                .cloned()
                .collect(),
        })
    }
}

fn spec_comment_id(question_id: &str) -> String {
    format!("{question_id}:comment")
}

/// The new session a spec's approval made, for its client to start
/// (`spec_handoff_session_created`, `startSpecHandoffSession`, R:104331).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecHandoff {
    pub new_session_id: String,
    pub initial_prompt: String,
}

static SPEC_HANDOFFS: std::sync::Mutex<Option<std::collections::HashMap<String, SpecHandoff>>> =
    std::sync::Mutex::new(None);

pub(super) fn store_spec_handoff(session: &str, handoff: SpecHandoff) {
    let mut handoffs = SPEC_HANDOFFS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    handoffs.get_or_insert_with(Default::default).insert(session.to_owned(), handoff);
}

/// The handoff `session`'s approval made, once: reading it clears it.
pub fn take_spec_handoff(session: &str) -> Option<SpecHandoff> {
    let mut handoffs = SPEC_HANDOFFS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    handoffs.as_mut()?.remove(session)
}

/// Droid's refusal of a permission request.
pub(super) fn cancel() -> Value {
    json!({"selectedOption": "cancel"})
}

/// Confirmation kinds that only change files.
const EDIT_KINDS: [&str; 3] = ["edit", "create", "apply_patch"];

/// Droid asks only when its autonomy level doesn't cover the call. Then the
/// person picks among the options Droid offers, as the desktop app's
/// permission card shows every one of them (`yeu`), labels included. A
/// title run, or a read-only one, refuses.
pub(super) fn decide(params: &Value, read_only: bool) -> Decision {
    let options: Vec<(String, String)> = params["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| {
            let value = o["value"].as_str()?;
            // Editing the spec first answers with the edited spec
            // (`editedSpecContent`, which Factory requires with it), and the
            // Plan tab has no editor (deviations 34, 84).
            if value == "proceed_edit" {
                return None;
            }
            let label = o["label"]
                .as_str()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .unwrap_or(value);
            Some((label.to_owned(), value.to_owned()))
        })
        .collect();
    let uses: Vec<&Value> = params["toolUses"].as_array().into_iter().flatten().collect();
    if read_only || uses.is_empty() || options.is_empty() {
        return Decision::Answer(cancel());
    }
    let mut question = question(&uses);
    question.options = options.iter().map(|(label, _)| label.clone()).collect();
    // A spec or a mission proposal is a review, not a question: what it
    // reviews rides in the prefill, its `kind` saying which (`mO`, R:436238).
    if let [single] = uses.as_slice() {
        match string(single, "confirmationType") {
            "exit_spec_mode" => {
                if let Some(spec) = SpecRequest::from_details(&single["details"], &options)
                    && let Ok(mut prefill) = serde_json::to_value(&spec)
                {
                    prefill["kind"] = json!("spec");
                    question.prefill = Some(prefill.to_string());
                }
            }
            "propose_mission" => question.prefill = Some(mission_prefill(single, &options).to_string()),
            _ => {}
        }
    }
    Decision::Ask {
        question,
        choices: Choices { options },
    }
}

/// The paths an edit-kind confirmation changes.
fn paths(details: &Value) -> Vec<&str> {
    match details["files"].as_array() {
        Some(files) if !files.is_empty() => files
            .iter()
            .filter_map(|f| f["filePath"].as_str())
            .collect(),
        _ => details["filePath"].as_str().into_iter().collect(),
    }
}

/// What a batch asks: one call reads as that call; several read as a list.
fn question(uses: &[&Value]) -> UserInputQuestion {
    if let [single] = uses {
        let details = &single["details"];
        if string(single, "confirmationType") == "exit_spec_mode" {
            let title = details["title"]
                .as_str()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| format!(" ({t})"))
                .unwrap_or_default();
            return approval::question(
                SPEC_HEADER,
                format!("Droid wrote a spec{title}. How should it go ahead?"),
            );
        }
        if string(single, "confirmationType") == "propose_mission" {
            return approval::question(MISSION_HEADER, mission_title(single).unwrap_or(MISSION_HEADER));
        }
        return match string(details, "type") {
            "exec" => approval::command(
                "Droid",
                details["fullCommand"]
                    .as_str()
                    .unwrap_or(string(details, "command")),
            ),
            kind if EDIT_KINDS.contains(&kind) => approval::edit("Droid", &paths(details)),
            "mcp_tool" => {
                let tool = details["actualToolName"]
                    .as_str()
                    .unwrap_or(string(details, "toolName"));
                let server = details["serverName"].as_str().map(|s| format!("the {s} MCP server"));
                approval::tool("Droid", tool, server.as_deref())
            }
            "sandbox_violation" | "droid_shield_violation" => approval::question(
                "Approve action",
                format!(
                    "Droid wants to go ahead despite a safety check: {}. Allow it?",
                    string(details, "reason").trim_end_matches('.')
                ),
            ),
            _ => approval::tool(
                "Droid",
                string(&single["toolUse"], "name"),
                details["impactLevel"].as_str().map(|level| format!("{level} impact")).as_deref(),
            ),
        };
    }
    let actions: Vec<String> = uses
        .iter()
        .map(|u| {
            let details = &u["details"];
            match string(details, "type") {
                "exec" => format!(
                    "`{}`",
                    details["fullCommand"]
                        .as_str()
                        .unwrap_or(string(details, "command"))
                        .trim()
                ),
                kind if EDIT_KINDS.contains(&kind) => format!("change {}", paths(details).join(", ")),
                _ => format!("use {}", string(&u["toolUse"], "name")),
            }
        })
        .collect();
    approval::question(
        "Approve actions",
        format!("Droid wants to {}. Allow it?", actions.join("; ")),
    )
}

/// What an agent's open request reads as on its roster row, in Factory's
/// words (`gYd`, `missionV2Agents.*`).
pub(super) fn attention_summary(params: &Value, attention: zeron_proto::mission::AgentAttention) -> String {
    match attention {
        zeron_proto::mission::AgentAttention::Permission => {
            let uses = params["toolUses"].as_array().map(Vec::as_slice).unwrap_or_default();
            let Some(tool) = uses.first().and_then(|u| u["toolUse"]["name"].as_str()) else {
                return "Needs your approval".into();
            };
            match uses.len() - 1 {
                0 => format!("Needs approval to run {tool}"),
                1 => format!("Needs approval to run {tool} and 1 more tool"),
                more => format!("Needs approval to run {tool} and {more} more tools"),
            }
        }
        zeron_proto::mission::AgentAttention::Question => {
            match params["questions"].as_array().map_or(0, Vec::len) {
                1 => "Has 1 question for you".into(),
                count => format!("Has {count} questions for you"),
            }
        }
    }
}

/// Whether a request is a mission proposal (`confirmationType`
/// `propose_mission`, one tool): the person reviews it in the Plan tab,
/// kind Mission, as the desktop app opens it in its review panel (`PLo`
/// R:870702-870703), not as Droid TUI's three-option menu.
pub(super) fn is_mission_proposal(params: &Value) -> bool {
    matches!(params["toolUses"].as_array().map(Vec::as_slice), Some([single]) if string(single, "confirmationType") == "propose_mission")
}

/// A proposal's title (`details.title`, else the tool's input).
fn mission_title(single: &Value) -> Option<&str> {
    single["details"]["title"]
        .as_str()
        .or(single["toolUse"]["input"]["title"].as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
}

/// What a mission proposal's review reads, in its question's prefill: the
/// proposal (`details.proposal`, else the tool's input, as `PLo` reads it),
/// its title, and Droid's options as (label, outcome). Approving answers
/// `proceed_once` with the comments; "Request changes" a cancel, then the
/// comments as a message (`Plu` R:900966-900993).
fn mission_prefill(single: &Value, options: &[(String, String)]) -> Value {
    let proposal = single["details"]["proposal"]
        .as_str()
        .or(single["toolUse"]["input"]["proposal"].as_str())
        .unwrap_or_default();
    json!({"kind": "mission", "proposal": proposal, "title": mission_title(single), "options": options})
}

/// `droid.ask_user`'s questions; each keeps its 1-based index as its id.
/// A workstream agent's question or permission, which reaches the lead's run
/// on Droid's daemon labelled with the agent (`agentTitle`, set by the
/// driver): its card names the agent, since only the lead's chat shows it.
pub(super) fn label_agent(params: &Value, questions: &mut [UserInputQuestion]) {
    let Some(agent) = params["agentTitle"].as_str().filter(|t| !t.is_empty()) else {
        return;
    };
    // (A mission proposal's review keeps its header: the Plan tab knows it by
    // it, and the GPUI menu it replaces was never labelled.)
    for question in questions.iter_mut().filter(|q| !is_mission_review(q)) {
        question.header = if question.header.is_empty() {
            agent.to_owned()
        } else {
            format!("{agent} · {}", question.header)
        };
    }
}

pub(super) fn ask_user_questions(params: &Value) -> Vec<UserInputQuestion> {
    params["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|q| UserInputQuestion {
            id: q["index"].as_u64().unwrap_or_default().to_string(),
            header: string(q, "topic").into(),
            question: string(q, "question").into(),
            options: q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|o| o.as_str().map(str::to_owned))
                .collect(),
            multi_select: q["multiSelect"] == true,
            prefill: None,
            multiline: false,
            note: None,
        })
        .collect()
}

/// The `droid.ask_user` result for the person's answers. No answers at all
/// is a cancel; an unanswered question says so rather than vanishing.
pub(super) fn ask_user_result(
    questions: &[UserInputQuestion],
    answers: &[UserInputAnswer],
) -> Value {
    if answers.is_empty() {
        return json!({"cancelled": true, "answers": []});
    }
    let answers: Vec<Value> = questions
        .iter()
        .map(|question| {
            let answer = answers
                .iter()
                .find(|a| a.question_id == question.id)
                .map(|a| a.labels.join(", "))
                .filter(|a| !a.trim().is_empty())
                .unwrap_or_else(|| "(no answer)".into());
            json!({
                "index": question.id.parse::<u64>().unwrap_or_default(),
                "question": question.question,
                "answer": answer,
            })
        })
        .collect();
    json!({"answers": answers})
}

/// A `droid.pick_options` picker as one question; the rows' labels are its
/// options, their details beside them.
pub(super) fn pick_question(params: &Value) -> (UserInputQuestion, Vec<(String, String)>) {
    let rows: Vec<(String, String)> = params["rows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = row["id"].as_str()?;
            let label = string(row, "label");
            let label = match row["detail"].as_str().map(str::trim) {
                Some(detail) if !detail.is_empty() => format!("{label} ({detail})"),
                _ => label.to_owned(),
            };
            Some((label, id.to_owned()))
        })
        .collect();
    let hint = params["hint"]
        .as_str()
        .or_else(|| rows.is_empty().then(|| params["emptyText"].as_str()).flatten())
        .map(|h| format!("\n\n{h}"))
        .unwrap_or_default();
    let question = UserInputQuestion {
        id: "pick".into(),
        header: string(params, "title").into(),
        question: format!("{}{hint}", string(params, "title")),
        options: rows.iter().map(|(label, _)| label.clone()).collect(),
        multi_select: params["multi"] == true,
        prefill: None,
        multiline: false,
        note: None,
    };
    (question, rows)
}

/// The `droid.pick_options` result: the picked rows' ids, or a cancel.
pub(super) fn pick_result(rows: &[(String, String)], answers: &[UserInputAnswer]) -> Value {
    let picked: Vec<&str> = answers
        .iter()
        .flat_map(|a| &a.labels)
        .filter_map(|label| rows.iter().find(|(l, _)| l == label).map(|(_, id)| id.as_str()))
        .collect();
    if picked.is_empty() {
        return json!({"cancelled": true, "selectedIds": []});
    }
    json!({"selectedIds": picked})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_relayed_agent_question_names_the_agent() {
        let params = json!({
            "agentTitle": "Picker",
            "questions": [{"index": 1, "topic": "Colour", "question": "Red or blue?", "options": ["Red", "Blue"]}],
        });
        let mut questions = ask_user_questions(&params);
        label_agent(&params, &mut questions);
        assert_eq!(questions[0].header, "Picker · Colour");
        let mut own = ask_user_questions(&json!({"questions": [{"index": 1, "topic": "Colour"}]}));
        label_agent(&json!({}), &mut own);
        assert_eq!(own[0].header, "Colour");
    }

    fn options(values: &[&str]) -> Value {
        json!(values.iter().map(|v| json!({"label": v, "value": v})).collect::<Vec<_>>())
    }

    fn request(kind: &str, details: Value, values: &[&str]) -> Value {
        let mut details = details;
        details["type"] = json!(kind);
        json!({
            "toolUses": [{"toolUse": {"id": "t", "name": "Tool"}, "confirmationType": kind, "details": details}],
            "options": options(values),
        })
    }

    fn asked(decision: Decision) -> (UserInputQuestion, Choices) {
        match decision {
            Decision::Ask { question, choices } => (question, choices),
            Decision::Answer(value) => panic!("answered {value}"),
        }
    }

    fn pick(question: &UserInputQuestion, label: &str) -> Vec<UserInputAnswer> {
        vec![UserInputAnswer {
            question_id: question.id.clone(),
            labels: vec![label.into()],
        }]
    }

    #[test]
    fn every_request_offers_droids_own_options() {
        let mut exec = request(
            "exec",
            json!({"fullCommand": "cargo test", "command": "cargo"}),
            &["proceed_once", "proceed_always", "cancel"],
        );
        exec["options"] = json!([
            {"label": "Yes, allow once", "value": "proceed_once"},
            {"label": "Yes, and always allow cargo", "value": "proceed_always"},
            {"label": "No, cancel", "value": "cancel"},
        ]);
        let (question, choices) = asked(decide(&exec, false));
        assert_eq!(question.question, "Droid wants to run `cargo test`. Allow it?");
        assert_eq!(question.options, ["Yes, allow once", "Yes, and always allow cargo", "No, cancel"]);
        let always = choices.answer(&question, &pick(&question, "Yes, and always allow cargo"));
        assert_eq!(always["selectedOption"], "proceed_always");
        assert_eq!(choices.answer(&question, &[])["selectedOption"], "cancel");
        assert_eq!(choices.answer(&question, &pick(&question, "something typed"))["selectedOption"], "cancel");

        let edit = request(
            "apply_patch",
            json!({"filePath": "a.rs", "files": [{"filePath": "a.rs"}, {"filePath": "b.rs"}]}),
            &["proceed_once", "cancel"],
        );
        let (question, _) = asked(decide(&edit, false));
        assert_eq!(question.question, "Droid wants to modify a.rs, b.rs. Allow it?");
    }

    #[test]
    fn a_read_only_run_or_an_empty_request_refuses() {
        let exec = request("exec", json!({"command": "ls"}), &["proceed_once", "cancel"]);
        assert!(matches!(decide(&exec, true), Decision::Answer(a) if a["selectedOption"] == "cancel"));
        let nothing = request("exec", json!({}), &[]);
        assert!(matches!(decide(&nothing, false), Decision::Answer(a) if a["selectedOption"] == "cancel"));
    }

    #[test]
    fn a_spec_is_always_put_to_the_person_with_every_way_to_proceed() {
        let plan = request(
            "exit_spec_mode",
            json!({"plan": "- a", "title": "Add subtract"}),
            &["proceed_once", "proceed_auto_run_low", "proceed_auto_run_medium", "proceed_auto_run_high", "proceed_new_session", "cancel"],
        );
        let (question, choices) = asked(decide(&plan, false));
        assert_eq!(question.header, "Approve spec");
        assert!(question.question.contains("(Add subtract)"));
        assert_eq!(question.options.len(), 6);
        let high = choices.answer(&question, &pick(&question, "proceed_auto_run_high"));
        assert_eq!(high["selectedOption"], "proceed_auto_run_high");
    }

    #[test]
    fn a_mission_proposal_is_a_review_answered_with_its_comment() {
        let mut proposal = request(
            "propose_mission",
            json!({"proposal": "# Plan\n- build", "title": " Ship it "}),
            &["proceed_once", "cancel"],
        );
        proposal["agentTitle"] = json!("Worker");
        assert!(is_mission_proposal(&proposal));
        let (mut question, choices) = asked(decide(&proposal, false));
        label_agent(&proposal, std::slice::from_mut(&mut question));
        assert_eq!((question.header.as_str(), question.question.as_str()), ("Mission proposal", "Ship it"));
        let prefill: Value = serde_json::from_str(question.prefill.as_deref().unwrap()).unwrap();
        assert_eq!(prefill["kind"], "mission");
        assert_eq!(prefill["proposal"], "# Plan\n- build");
        assert_eq!(prefill["options"], json!([["proceed_once", "proceed_once"], ["cancel", "cancel"]]));
        // Approve Mission: `proceed_once` with the comments (`Plu`).
        let mut answers = pick(&question, "proceed_once");
        answers.push(UserInputAnswer { question_id: spec_comment_id(&question.id), labels: vec!["> x (@line:1)\nwhy".into()] });
        let answer = choices.answer(&question, &answers);
        assert_eq!(answer, json!({"selectedOption": "proceed_once", "comment": "> x (@line:1)\nwhy"}));
        // Request changes: a cancel, its comments sent apart.
        assert_eq!(choices.answer(&question, &pick(&question, "cancel")), json!({"selectedOption": "cancel"}));
        // A spec carries its kind too, and a new chat starts on the client.
        let spec = request("exit_spec_mode", json!({"plan": "- a", "supportsClientStartedHandoff": true}), &["proceed_once", "proceed_new_session"]);
        assert!(!is_mission_proposal(&spec));
        let (question, choices) = asked(decide(&spec, false));
        let prefill: Value = serde_json::from_str(question.prefill.as_deref().unwrap()).unwrap();
        assert_eq!((&prefill["kind"], &prefill["plan"]), (&json!("spec"), &json!("- a")));
        assert_eq!(choices.answer(&question, &pick(&question, "proceed_new_session"))["clientStartsHandoffSession"], true);
    }

    #[test]
    fn ask_user_round_trips_and_no_answer_cancels() {
        let questions = ask_user_questions(&json!({"questions": [
            {"index": 1, "topic": "Color", "question": "Which color?", "options": ["Red", "Blue"]},
            {"index": 2, "topic": "Size", "question": "Which size?", "options": ["S", "L"], "multiSelect": true},
        ]}));
        assert_eq!(questions[0].id, "1");
        assert!(questions[1].multi_select);
        let result = ask_user_result(
            &questions,
            &[UserInputAnswer { question_id: "1".into(), labels: vec!["Red".into()] }],
        );
        assert_eq!(result["answers"][0], json!({"index": 1, "question": "Which color?", "answer": "Red"}));
        assert_eq!(result["answers"][1]["answer"], "(no answer)");
        assert_eq!(ask_user_result(&questions, &[])["cancelled"], true);
    }

    #[test]
    fn picks_map_labels_back_to_row_ids() {
        let (question, rows) = pick_question(&json!({
            "title": "Channels", "multi": true, "preselectedIds": [],
            "rows": [{"id": "c1", "label": "#general", "detail": "public"}, {"id": "c2", "label": "#dev"}],
        }));
        assert_eq!(question.options, ["#general (public)", "#dev"]);
        let picked = pick_result(&rows, &[UserInputAnswer { question_id: "pick".into(), labels: vec!["#dev".into()] }]);
        assert_eq!(picked, json!({"selectedIds": ["c2"]}));
        assert_eq!(pick_result(&rows, &[])["cancelled"], true);
    }
}
