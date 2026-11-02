//! Droid's requests to the person, decided from the run's access mode.
//!
//! - `droid.request_permission` (a batch of tool calls Droid's autonomy level
//!   does not cover): answered with one of the options Droid offers. Full
//!   access proceeds, a mode that covers the action proceeds, anything else
//!   asks the person the yes/no question every driver asks
//!   ([`crate::approval`]); a title run refuses. An `ExitSpecMode` plan asks
//!   to start implementing it and continues at the run's own autonomy.
//! - `droid.ask_user` (Droid's `AskUser` questionnaire) and
//!   `droid.pick_options` (a picker over server-supplied rows) become
//!   [`UserInputQuestion`]s; no answer is Droid's own cancel.
use serde_json::{Value, json};
use zeron_proto::{AccessMode, UserInputAnswer, UserInputQuestion};

use super::normalize::string;
use crate::approval::{self, Action};

/// How to answer one permission request.
pub(super) enum Decision {
    Answer(Value),
    /// Ask the person; `yes`/`no` are the answers for each reply.
    Ask {
        question: UserInputQuestion,
        yes: Value,
        no: Value,
    },
}

/// Confirmation kinds that only change files.
const EDIT_KINDS: [&str; 3] = ["edit", "create", "apply_patch"];

pub(super) fn decide(params: &Value, access: AccessMode, read_only: bool) -> Decision {
    let offered: Vec<&str> = params["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["value"].as_str())
        .collect();
    let answer = |preferred: &[&str]| {
        let chosen = preferred
            .iter()
            .copied()
            .find(|value| offered.contains(value))
            .or_else(|| {
                // Never answer with an option Droid did not offer.
                let proceeding = !preferred.contains(&"cancel");
                offered
                    .iter()
                    .copied()
                    .find(|value| value.starts_with("proceed") == proceeding)
            })
            .unwrap_or("cancel");
        json!({"selectedOption": chosen})
    };
    let cancel = answer(&["cancel"]);
    if read_only {
        return Decision::Answer(cancel);
    }
    let uses: Vec<&Value> = params["toolUses"].as_array().into_iter().flatten().collect();
    if uses.iter().any(|u| string(u, "confirmationType") == "exit_spec_mode") {
        let continue_at = match access {
            AccessMode::Supervised => "proceed_once",
            AccessMode::AutoAcceptEdits => "proceed_auto_run_low",
            AccessMode::FullAccess => "proceed_auto_run_high",
        };
        let yes = answer(&[continue_at, "proceed_once"]);
        if access.is_full_access() {
            return Decision::Answer(yes);
        }
        let title = uses
            .iter()
            .find_map(|u| u["details"]["title"].as_str())
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| format!(" ({t})"))
            .unwrap_or_default();
        return Decision::Ask {
            question: approval::question(
                "Approve plan",
                format!("Droid wants to start implementing its plan{title}. Allow it?"),
            ),
            yes,
            no: cancel,
        };
    }
    let yes = answer(&["proceed_once"]);
    if uses.is_empty() {
        return Decision::Answer(cancel);
    }
    let action = if uses.iter().all(|u| is_edit(&u["details"])) {
        Action::Edit
    } else {
        Action::Other
    };
    if approval::allowed_without_asking(access, action) {
        return Decision::Answer(yes);
    }
    Decision::Ask {
        question: question(&uses),
        yes,
        no: cancel,
    }
}

fn is_edit(details: &Value) -> bool {
    match string(details, "type") {
        "script" => details["calls"]
            .as_array()
            .is_some_and(|calls| calls.iter().all(|c| is_edit(&c["confirmation"]))),
        kind => EDIT_KINDS.contains(&kind),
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

/// Mission Control's proposal menu (`MissionProposalConfirmation`).
pub(super) const PROCEED: &str = "Proceed with the proposal";
pub(super) const PROCEED_WITH_COMMENT: &str = "Proceed with comment";
pub(super) const NO_AND_EXPLAIN: &str = "No and explain why";

/// A `propose_mission` request: the person always decides, at any access
/// mode, as in Droid's TUI. The proposal itself is in the transcript (the
/// ProposeMission call); the question carries its title.
pub(super) fn mission_proposal(params: &Value) -> Option<UserInputQuestion> {
    let uses = params["toolUses"].as_array()?;
    let [single] = uses.as_slice() else {
        return None;
    };
    if string(single, "confirmationType") != "propose_mission" {
        return None;
    }
    let title = single["details"]["title"]
        .as_str()
        .or(single["toolUse"]["input"]["title"].as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty());
    Some(UserInputQuestion {
        id: uuid::Uuid::new_v4().to_string(),
        header: "Mission proposal".into(),
        question: title.unwrap_or("Mission proposal").into(),
        options: vec![PROCEED.into(), PROCEED_WITH_COMMENT.into(), NO_AND_EXPLAIN.into()],
        multi_select: false,
        prefill: None,
        multiline: false,
    })
}

/// The proposal's markdown (`details.proposal`, else the tool's input).
pub(super) fn mission_proposal_body(params: &Value) -> Option<String> {
    let single = params["toolUses"].as_array()?.first()?;
    single["details"]["proposal"]
        .as_str()
        .or(single["toolUse"]["input"]["proposal"].as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
}

/// The comment step after "Proceed with comment".
pub(super) fn mission_comment() -> UserInputQuestion {
    UserInputQuestion {
        id: uuid::Uuid::new_v4().to_string(),
        header: "Mission proposal".into(),
        question: "Comment: add guidance for the mission".into(),
        options: vec![],
        multi_select: false,
        prefill: None,
        multiline: true,
    }
}

/// What the person picked on the proposal menu: anything but a menu pick
/// (free text, no answer) is a no, like every approval.
pub(super) fn mission_choice<'a>(
    question: &UserInputQuestion,
    answers: &'a [UserInputAnswer],
) -> Option<&'a str> {
    answers
        .iter()
        .find(|a| a.question_id == question.id)?
        .labels
        .iter()
        .map(String::as_str)
        .find(|l| [PROCEED, PROCEED_WITH_COMMENT, NO_AND_EXPLAIN].contains(l))
}

/// `droid.ask_user`'s questions; each keeps its 1-based index as its id.
/// A workstream agent's question or permission, which reaches the lead's run
/// on Droid's daemon labelled with the agent (`agentTitle`, set by the
/// driver): its card names the agent, since only the lead's chat shows it.
pub(super) fn label_agent(params: &Value, questions: &mut [UserInputQuestion]) {
    let Some(agent) = params["agentTitle"].as_str().filter(|t| !t.is_empty()) else {
        return;
    };
    for question in questions {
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

    fn answer(decision: Decision) -> Value {
        match decision {
            Decision::Answer(value) => value["selectedOption"].clone(),
            Decision::Ask { .. } => json!("ask"),
        }
    }

    #[test]
    fn access_modes_decide_what_is_asked() {
        let exec = request(
            "exec",
            json!({"fullCommand": "cargo test", "command": "cargo"}),
            &["proceed_once", "proceed_always", "cancel"],
        );
        let edit = request(
            "apply_patch",
            json!({"filePath": "a.rs", "files": [{"filePath": "a.rs"}, {"filePath": "b.rs"}]}),
            &["proceed_once", "cancel"],
        );
        assert_eq!(answer(decide(&exec, AccessMode::FullAccess, false)), "proceed_once");
        assert_eq!(answer(decide(&edit, AccessMode::AutoAcceptEdits, false)), "proceed_once");
        assert_eq!(answer(decide(&exec, AccessMode::AutoAcceptEdits, false)), "ask");
        assert_eq!(answer(decide(&exec, AccessMode::FullAccess, true)), "cancel");
        let Decision::Ask { question, yes, no } = decide(&edit, AccessMode::Supervised, false)
        else {
            panic!("supervised asks");
        };
        assert_eq!(question.question, "Droid wants to modify a.rs, b.rs. Allow it?");
        assert_eq!((yes["selectedOption"].as_str(), no["selectedOption"].as_str()), (Some("proceed_once"), Some("cancel")));
        let Decision::Ask { question, .. } = decide(&exec, AccessMode::Supervised, false) else {
            panic!("supervised asks");
        };
        assert_eq!(question.question, "Droid wants to run `cargo test`. Allow it?");
    }

    #[test]
    fn a_script_is_an_edit_only_when_every_call_is() {
        let script = |kinds: &[&str]| {
            request(
                "script",
                json!({"impactLevel": "low", "calls": kinds.iter().map(|k| json!({"confirmation": {"type": k}})).collect::<Vec<_>>()}),
                &["proceed_once", "cancel"],
            )
        };
        assert_eq!(answer(decide(&script(&["edit", "create"]), AccessMode::AutoAcceptEdits, false)), "proceed_once");
        assert_eq!(answer(decide(&script(&["edit", "exec"]), AccessMode::AutoAcceptEdits, false)), "ask");
    }

    #[test]
    fn a_plan_continues_at_the_runs_autonomy() {
        let plan = request(
            "exit_spec_mode",
            json!({"plan": "- a", "title": "Add subtract"}),
            &["proceed_once", "proceed_auto_run_low", "proceed_auto_run_medium", "proceed_auto_run_high", "proceed_new_session", "cancel"],
        );
        assert_eq!(answer(decide(&plan, AccessMode::FullAccess, false)), "proceed_auto_run_high");
        let Decision::Ask { question, yes, no } = decide(&plan, AccessMode::AutoAcceptEdits, false)
        else {
            panic!("asks");
        };
        assert_eq!(question.header, "Approve plan");
        assert!(question.question.contains("(Add subtract)"));
        assert_eq!(yes["selectedOption"], "proceed_auto_run_low");
        assert_eq!(no["selectedOption"], "cancel");
    }

    #[test]
    fn only_offered_options_are_ever_chosen() {
        let mcp = request("mcp_tool", json!({"toolName": "x", "impactLevel": "high"}), &["proceed_always_tools", "cancel"]);
        assert_eq!(answer(decide(&mcp, AccessMode::FullAccess, false)), "proceed_always_tools");
        let nothing = request("exec", json!({}), &[]);
        assert_eq!(answer(decide(&nothing, AccessMode::FullAccess, false)), "cancel");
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
