//! Daemon: the Plan tab's Droid (5.23 §4 R2): the reviews the chats shown
//! wait on, published, and what answering one asks of the engine, as the
//! Factory desktop app's review panel submits (`Plu`, R:900966-900993) and
//! starts a new chat for an approved spec (`bPo`'s `kVd`, R:856647; GPUI's
//! crates/ui/src/shell/spec_review.rs `wait_for_spec_handoff`). Its rules
//! are `crate::droid_spec`'s; the window's side is spec_bridge.rs.
//!
//! Published under the plugin's `droid`, for a plugin that watches them
//! (`droid_watch_reviews`): `reviews = { [chat] = { request, question,
//! kind ("spec" | "mission"), plan, title?, savings?, options = { { label,
//! outcome } }, handoff, levels, new_levels, default_level, tool?,
//! submitting } }`, the levels by their wire names (`off` … `high`).
//!
//! The ops (`droid_call`), each answered `{ ok }` unless said:
//! - `review_answer { chat, request, outcome?, level?, new_chat?, comments }`:
//!   `outcome` Droid's (`cancel` sends it back), else approved at `level`
//!   in this chat or a new one (`approval_outcome`), an approval's comments
//!   with it, a sent-back review's never. A new chat answers `{ chat }`.
//! - `review_retry { chat, plan, comments }`: the comments sent as a message
//!   of their own (a sent-back review's, after its answer; Factory's Retry
//!   never answers twice); `{ feedback_failed = true }` when they weren't
//!   delivered.
//! - `review_save { kind, plan, name? }`: the save dialog (deviation 87),
//!   `{ path }` or null.
//! - `review_file { path?, ref?, how }` (`how` "open", "reveal", "download"
//!   or "path"): a saved spec (the card's Default App, File Explorer and
//!   Download, deviations 87 and 89), its path read from the whole output
//!   (`ref`) when the summary lost it; "path" answers `{ path }`, "download"
//!   `{ path }` (where it went) or null.
//! - `review_input { chat, tool }`: what an answered call asked, `{ kind,
//!   plan, title?, state?, saved_file? }`, read on the chat's host from its
//!   Droid session, else its run journal (`ReadReviewInput`, row 140): an
//!   answered card's title, and the plan its Plan tab shows read-only
//!   (Factory's card always has the input, `Wjn`/`Etl` R:408085-408570);
//!   `state`, the card state its result reads (`droid_spec::answered_state`),
//!   for a card whose part keeps no result (B18e); `saved_file`, an approved
//!   spec's file (`ktl`'s `filePath`), for its file buttons (B20a). Null when
//!   neither keeps it.
//! - `review_picture { chat, path }`: a picture the plan names, read
//!   through Droid's daemon from the chat's session (`IWd`'s
//!   `getWorkspaceFileContent`, R:859185, row 143) and kept as a file:
//!   `{ src }` (the file), `{ error }` when Droid answered that it can't be
//!   read; a connection that failed is an error, which the Plan tab asks
//!   again (`vWd`, `xWd`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use serde_json::{Value as Json, json};
use zeron_proto::droid_session::Autonomy;

use crate::droid_spec::{self, CANCEL, Comment, Kind, PROCEED_ONCE, Review};

/// `HANDOFF_POLLS`, `HANDOFF_POLL` (GPUI's): a minute for the new session.
pub const HANDOFF_POLLS: usize = 120;
pub const HANDOFF_POLL: Duration = Duration::from_millis(500);
/// `SpecHandoffSessionFailed` (GPUI's `HANDOFF_FAILED`).
pub const HANDOFF_FAILED: &str = "Failed to continue the spec in a new chat";

pub const DROID_SESSION_ACTION: &str = "DroidSessionAction";

/// What the window keeps: the plugins that show reviews, and the chats
/// whose answer is on its way (`Plu`'s `l`: nothing while one runs).
#[derive(Default)]
pub struct Reviews {
    pub watching: BTreeSet<String>,
    submitting: HashSet<String>,
}

/// A review op, read.
#[derive(Debug, PartialEq)]
pub enum Op {
    Answer { chat: String, request: String, choice: Choice, comments: Vec<(String, String)> },
    Retry { chat: String, plan: String, comments: Vec<(String, String)> },
    Save { kind: Kind, plan: String, name: Option<String> },
    File { path: Option<String>, blob: Option<String>, how: How },
    Input { chat: String, tool: String },
    Picture { chat: String, path: String },
}

/// What the person chose.
#[derive(Debug, Clone, PartialEq)]
pub enum Choice {
    Outcome(String),
    Approve { level: Option<Autonomy>, new_chat: bool },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum How {
    Open,
    Reveal,
    Download,
    Path,
}

fn text(asked: &Json, key: &str) -> Option<String> {
    asked[key].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn comments(asked: &Json) -> Vec<(String, String)> {
    asked["comments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["anchor"].as_str().unwrap_or_default().to_owned(), c["body"].as_str()?.to_owned())))
        .filter(|(_, body)| !body.trim().is_empty())
        .collect()
}

/// A review op `op`, read from what was asked; none for another op.
pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    let chat = || text(asked, "chat").ok_or_else(|| "Which chat?".to_string());
    Some(match op {
        "review_answer" => (|| {
            let chat = chat()?;
            let request = text(asked, "request").ok_or("Which review?")?;
            let choice = match text(asked, "outcome") {
                Some(outcome) => Choice::Outcome(outcome),
                None => Choice::Approve {
                    level: asked["level"].as_str().and_then(Autonomy::from_wire),
                    new_chat: asked["new_chat"].as_bool() == Some(true),
                },
            };
            Ok(Op::Answer { chat, request, choice, comments: comments(asked) })
        })(),
        "review_retry" => chat().map(|chat| Op::Retry { chat, plan: asked["plan"].as_str().unwrap_or_default().to_owned(), comments: comments(asked) }),
        "review_save" => Ok(Op::Save {
            kind: if asked["kind"].as_str() == Some("mission") { Kind::Mission } else { Kind::Spec },
            plan: asked["plan"].as_str().unwrap_or_default().to_owned(),
            name: text(asked, "name"),
        }),
        "review_file" => {
            let how = match asked["how"].as_str() {
                Some("open") => How::Open,
                Some("reveal") => How::Reveal,
                Some("download") => How::Download,
                _ => How::Path,
            };
            let (path, blob) = (text(asked, "path"), text(asked, "ref"));
            if path.is_none() && blob.is_none() { Err("Which file?".into()) } else { Ok(Op::File { path, blob, how }) }
        }
        "review_picture" => (|| {
            let chat = chat()?;
            Ok(Op::Picture { chat, path: text(asked, "path").ok_or("Which picture?")? })
        })(),
        "review_input" => (|| {
            let chat = chat()?;
            Ok(Op::Input { chat, tool: text(asked, "tool").ok_or("Which call?")? })
        })(),
        _ => return None,
    })
}

/// `ReadReviewInput`'s params for chat `chat`'s call `tool`, on the chat's
/// host `host` (the device that ran it, as `ReadToolOutput`'s).
pub fn input_params(chat: &str, tool: &str, host: Option<String>) -> Json {
    let mut params = json!({ "chatId": chat, "toolId": tool });
    if let Some(device) = host {
        params["targetDeviceId"] = json!(device);
    }
    params
}

/// What `ReadReviewInput` answered, as the plugin reads it: `{ kind, plan,
/// title?, state?, saved_file? }` with a plan, else null; `state` once the
/// call has a result, `saved_file` an approved spec's.
pub fn input_read(answer: &Json) -> Json {
    match answer["plan"].as_str() {
        Some(plan) if !plan.trim().is_empty() => {
            let kind = if answer["kind"].as_str() == Some("mission") { Kind::Mission } else { Kind::Spec };
            let mut out = json!({ "kind": kind.wire(), "plan": plan });
            if let Some(title) = answer["title"].as_str().filter(|t| !t.trim().is_empty()) {
                out["title"] = json!(title);
            }
            if let Some(state) = droid_spec::answered_state(kind, &answer["result"]) {
                out["state"] = json!(state.wire());
            }
            // An approved spec's saved file (`ktl`'s `filePath`, R:408483),
            // for the card's file buttons (B20a).
            if let Some(path) = answer["result"]["output"].as_str().filter(|_| kind == Kind::Spec).and_then(droid_spec::saved_file) {
                out["saved_file"] = json!(path);
            }
            out
        }
        _ => Json::Null,
    }
}

/// The feedback the comments say (`zVn`), each at its line in `plan`
/// (`XJl`).
pub fn feedback(plan: &str, comments: &[(String, String)]) -> String {
    let comments: Vec<Comment> = comments
        .iter()
        .map(|(anchor, body)| Comment { anchor_text: anchor.clone(), body: body.clone(), line_number: droid_spec::line_number(plan, anchor) })
        .collect();
    droid_spec::feedback(&comments)
}

/// How a review is answered (`Plu`'s `m`).
#[derive(Debug, PartialEq)]
pub struct Answer {
    /// `QueueCommand`'s params: the answer to Droid's question.
    pub respond: Json,
    /// The outcome sent, and an approved spec's level.
    pub outcome: String,
    pub level: Option<Autonomy>,
}

/// Chat `chat`'s review answered with `choice`: a mission is approved only
/// once (`ProceedOnce` unless `Cancel`); an approval's comments go with it,
/// a sent-back review's never (the Plan tab sends them as a message of
/// their own, `review_retry`, as `Plu`'s `m` does, R:900975-900978).
pub fn answer(review: &Review, chat: &str, choice: &Choice, feedback: &str) -> Answer {
    let (outcome, level) = match choice {
        Choice::Outcome(outcome) => (outcome.clone(), None),
        Choice::Approve { level, new_chat } => {
            let (outcome, level) = droid_spec::approval_outcome(level.unwrap_or(review.default_level), &review.options, *new_chat);
            (outcome.to_owned(), Some(level))
        }
    };
    let outcome = if review.kind == Kind::Mission && outcome != CANCEL { PROCEED_ONCE.to_owned() } else { outcome };
    let sent_back = outcome == CANCEL;
    let mut answers = Vec::new();
    // (No label for the outcome: no answer, which Droid's driver reads as a
    // cancel, `Choices::answer`.)
    if let Some((label, _)) = review.options.iter().find(|(_, value)| *value == outcome) {
        answers.push(json!({ "questionId": review.question, "labels": [label] }));
        if !sent_back && !feedback.is_empty() {
            answers.push(json!({ "questionId": format!("{}:comment", review.question), "labels": [feedback] }));
        }
    }
    Answer {
        respond: json!({ "chatId": chat, "command": { "kind": "respondInput", "requestId": review.request, "answers": answers } }),
        level: (review.kind == Kind::Spec && !sent_back).then_some(level).flatten(),
        outcome,
    }
}

/// `DroidSessionAction`'s params for `action` on chat `chat`'s session,
/// as the session watch targets it (session_watch.rs `target_of`).
pub fn session_action(chats: &Json, here: Option<&str>, chat: &str, action: Json) -> Option<Json> {
    let target = super::session_watch::target_of(chats, here, chat)?;
    let mut params = target.params();
    params["action"] = action;
    Some(params)
}

/// The session action reading picture `path` (`getWorkspaceFileContent`).
pub fn workspace_file(path: &str) -> Json {
    json!({ "kind": "workspaceFile", "filePath": path })
}

/// Where the pictures a plan names are kept once read.
pub fn pictures_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("zeron-zgx-plan-pictures")
}

/// What reading picture `path` answered (`workspaceFile`'s `{ content,
/// mimeType? }` or `{ failed }`), kept in `dir` as a file named by its
/// bytes: `{ src }`, else `{ error }` (Droid couldn't read it; as Factory,
/// not asked again).
pub fn picture_kept(answer: &Json, path: &str, dir: &std::path::Path) -> Json {
    use base64::Engine as _;
    use std::hash::{Hash, Hasher};
    if let Some(failed) = answer["failed"].as_str() {
        return json!({ "error": failed });
    }
    let bytes = match answer["content"].as_str().map(|c| base64::engine::general_purpose::STANDARD.decode(c)) {
        Some(Ok(bytes)) if !bytes.is_empty() => bytes,
        Some(Err(e)) => return json!({ "error": e.to_string() }),
        _ => return json!({ "error": "The file is empty" }),
    };
    let ext = match answer["mimeType"].as_str().unwrap_or_default() {
        "image/png" => "png".to_string(),
        "image/jpeg" => "jpg".to_string(),
        "image/gif" => "gif".to_string(),
        "image/webp" => "webp".to_string(),
        "image/svg+xml" => "svg".to_string(),
        _ => std::path::Path::new(path)
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .filter(|e| e.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or_else(|| "bin".to_string()),
    };
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    let file = dir.join(format!("{:016x}.{ext}", hasher.finish()));
    if !file.exists() {
        if let Err(e) = std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&file, &bytes)) {
            return json!({ "error": e.to_string() });
        }
    }
    json!({ "src": file.to_string_lossy() })
}

/// The message a sent-back review's feedback goes as (`daemon.add_user_message`).
pub fn message(text: &str) -> Json {
    json!({ "kind": "queueMessage", "text": text, "waitForTurnEnd": false })
}

pub fn take_handoff() -> Json {
    json!({ "kind": "takeSpecHandoff" })
}

/// The calls that start approved spec's new session `session` as new chat
/// `chat` (GPUI's `wait_for_spec_handoff`): the planning chat `source`'s
/// config with `plan` off and the approved level (and its access mode,
/// as the composer's chip writes them, droid_autonomy.rs `merge`), in its
/// project or on its device and folder; bound to the session (on the
/// session's device, `device`); then `prompt` sent there.
pub fn handoff_calls(source: &Json, level: Autonomy, session: &str, device: Option<&str>, chat: &str, message: &str, prompt: &str) -> Vec<(&'static str, Json)> {
    use super::automations::{BIND_DROID_SESSION, MUTATE, QUEUE_COMMAND};
    let was = &source["config"];
    let mut config = was.clone();
    config["plan"] = json!(false);
    crate::droid_autonomy::merge(&mut config, was, Some(level.wire()));
    let cwd = source["cwd"].as_str().unwrap_or_default();
    let mut create = json!({ "op": "createChat", "chatId": chat, "cwd": cwd, "config": config });
    match source["spaceId"].as_str() {
        Some(space) => create["spaceId"] = json!(space),
        None => create["deviceId"] = source["deviceId"].clone(),
    }
    let mut bind = json!({ "chatId": chat, "sessionId": session, "cwd": cwd });
    if let Some(device) = device {
        bind["targetDeviceId"] = json!(device);
    }
    // (A run as the composer sends one, chat.rs `send`.)
    let run_cwd = if cwd.is_empty() { "~" } else { cwd };
    let mut request = json!({
        "prompt": prompt,
        "harness": config["harness"],
        "model": config["model"],
        "reasoning": config["reasoning"],
        "modelOptions": config.get("modelOptions").cloned().unwrap_or(json!({})),
        "cwd": run_cwd,
        "sandbox": "workspace-write",
        "autoApprove": false,
        "resume": null,
        "plan": false,
    });
    if let Some(access) = config.get("access") {
        request["access"] = access.clone();
    }
    vec![
        (MUTATE, create),
        (BIND_DROID_SESSION, bind),
        (QUEUE_COMMAND, json!({ "chatId": chat, "command": { "kind": "run", "messageId": message, "request": request } })),
    ]
}

/// The name a review downloads as (`NAe`'s).
pub fn file_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Spec => "specification.md",
        Kind::Mission => "mission-proposal.md",
    }
}

impl Reviews {
    /// Chat `chat`'s answer on its way, unless one already is.
    pub fn start(&mut self, chat: &str) -> bool {
        self.submitting.insert(chat.to_owned())
    }

    pub fn finish(&mut self, chat: &str) {
        self.submitting.remove(chat);
    }

    /// What's published: each waiting review.
    pub fn published(&self, waiting: &HashMap<String, Review>) -> Json {
        let wires = |levels: Vec<Autonomy>| levels.into_iter().map(Autonomy::wire).collect::<Vec<_>>();
        let reviews: serde_json::Map<String, Json> = waiting
            .iter()
            .map(|(chat, r)| {
                let mut row = json!({
                    "request": r.request,
                    "question": r.question,
                    "kind": r.kind.wire(),
                    "plan": r.plan,
                    "options": r.options.iter().map(|(label, outcome)| json!({ "label": label, "outcome": outcome })).collect::<Vec<_>>(),
                    "handoff": r.kind == Kind::Spec && droid_spec::handoff_offered(&r.options),
                    "levels": wires(droid_spec::levels(&r.options, false)),
                    "new_levels": wires(droid_spec::levels(&r.options, true)),
                    "default_level": r.default_level.wire(),
                    "submitting": self.submitting.contains(chat),
                });
                if let Some(title) = &r.title {
                    row["title"] = json!(title);
                }
                if let Some(savings) = r.savings {
                    row["savings"] = json!(savings);
                }
                if let Some(tool) = &r.tool {
                    row["tool"] = json!(tool);
                }
                (chat.clone(), row)
            })
            .collect();
        Json::Object(reviews)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn review(kind: Kind, values: &[&str]) -> Review {
        Review {
            kind,
            request: "r1".into(),
            question: "q1".into(),
            plan: "# Plan\nStep one\nStep two".into(),
            title: Some("T".into()),
            savings: None,
            options: values.iter().map(|v| (format!("L {v}"), (*v).to_owned())).collect(),
            tool: Some("t1".into()),
            default_level: Autonomy::Medium,
        }
    }

    const SPEC: &[&str] = &["proceed_once", "proceed_auto_run_low", "proceed_auto_run_medium", "proceed_new_session_medium", "cancel"];

    #[test]
    fn ops_read_what_the_plan_tab_asks() {
        let asked = json!({ "chat": "c", "request": "r1", "level": "high", "new_chat": true, "comments": [{ "anchor": "a", "body": "b" }, { "anchor": "x", "body": " " }] });
        assert_eq!(
            call("review_answer", &asked),
            Some(Ok(Op::Answer { chat: "c".into(), request: "r1".into(), choice: Choice::Approve { level: Some(Autonomy::High), new_chat: true }, comments: vec![("a".into(), "b".into())] }))
        );
        let sent_back = call("review_answer", &json!({ "chat": "c", "request": "r1", "outcome": "cancel" }));
        assert!(matches!(sent_back, Some(Ok(Op::Answer { choice: Choice::Outcome(o), .. })) if o == "cancel"));
        assert_eq!(call("review_answer", &json!({ "chat": "c" })), Some(Err("Which review?".into())));
        assert_eq!(call("review_file", &json!({ "how": "open" })), Some(Err("Which file?".into())));
        assert_eq!(call("review_file", &json!({ "ref": "c/t", "how": "reveal" })), Some(Ok(Op::File { path: None, blob: Some("c/t".into()), how: How::Reveal })));
        assert_eq!(call("review_save", &json!({ "kind": "mission", "plan": "p" })), Some(Ok(Op::Save { kind: Kind::Mission, plan: "p".into(), name: None })));
        assert_eq!(call("review_input", &json!({ "chat": "c", "tool": "t1" })), Some(Ok(Op::Input { chat: "c".into(), tool: "t1".into() })));
        assert_eq!(call("review_input", &json!({ "chat": "c" })), Some(Err("Which call?".into())));
        assert_eq!(call("review_picture", &json!({ "chat": "c", "path": "docs/a.png" })), Some(Ok(Op::Picture { chat: "c".into(), path: "docs/a.png".into() })));
        assert_eq!(call("review_picture", &json!({ "chat": "c" })), Some(Err("Which picture?".into())));
        assert_eq!(call("workstreams", &json!({})), None);
    }

    #[test]
    fn an_answered_calls_input_is_read_from_its_host() {
        assert_eq!(input_params("c", "t1", Some("d2".into())), json!({ "chatId": "c", "toolId": "t1", "targetDeviceId": "d2" }));
        assert_eq!(input_params("c", "t1", None), json!({ "chatId": "c", "toolId": "t1" }));
        assert_eq!(input_read(&json!({ "kind": "mission", "plan": "Do it", "title": "M" })), json!({ "kind": "mission", "plan": "Do it", "title": "M" }));
        assert_eq!(input_read(&json!({ "kind": "spec", "plan": " ", "title": "T" })), Json::Null, "no plan: nothing to show");
        // With its result, the state it reads (`Wjn`, `lQn`; row 140).
        let refused = "Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec.";
        let spec = input_read(&json!({ "kind": "spec", "plan": "P", "result": { "output": refused, "isError": true } }));
        assert_eq!(spec, json!({ "kind": "spec", "plan": "P", "state": "rejected" }));
        let approved = input_read(&json!({ "kind": "spec", "plan": "P", "result": { "output": "{\"approved\":true}", "isError": false } }));
        assert_eq!(approved["state"], "accepted");
        let mission = input_read(&json!({ "kind": "mission", "plan": "P", "result": { "output": "Tool execution cancelled by user", "isError": true } }));
        assert_eq!(mission["state"], "rejected");
        let broke = input_read(&json!({ "kind": "spec", "plan": "P", "result": { "isError": true } }));
        assert_eq!(broke["state"], "failed");
    }

    #[test]
    fn an_approval_answers_its_outcome_with_the_comments() {
        let r = review(Kind::Spec, SPEC);
        let a = answer(&r, "c", &Choice::Approve { level: Some(Autonomy::High), new_chat: false }, "> Step (@line:2)\nwhy");
        assert_eq!((a.outcome.as_str(), a.level), ("proceed_auto_run_medium", Some(Autonomy::Medium)));
        assert_eq!(
            a.respond,
            json!({ "chatId": "c", "command": { "kind": "respondInput", "requestId": "r1", "answers": [
                { "questionId": "q1", "labels": ["L proceed_auto_run_medium"] },
                { "questionId": "q1:comment", "labels": ["> Step (@line:2)\nwhy"] },
            ] } })
        );
        // The chat's own level when none is picked; a new chat when offered.
        let a = answer(&r, "c", &Choice::Approve { level: None, new_chat: true }, "");
        assert_eq!((a.outcome.as_str(), a.level), ("proceed_new_session_medium", Some(Autonomy::Medium)));
        assert_eq!(a.respond["command"]["answers"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn a_sent_back_review_answers_cancel_without_its_comments() {
        let r = review(Kind::Spec, SPEC);
        let a = answer(&r, "c", &Choice::Outcome(CANCEL.into()), "fix it");
        assert_eq!((a.outcome.as_str(), a.level), ("cancel", None));
        assert_eq!(a.respond["command"]["answers"], json!([{ "questionId": "q1", "labels": ["L cancel"] }]));
    }

    #[test]
    fn a_mission_is_approved_once_or_sent_back() {
        let r = review(Kind::Mission, &["proceed_once", "proceed_always", "cancel"]);
        let a = answer(&r, "c", &Choice::Outcome("proceed_always".into()), "ok");
        assert_eq!((a.outcome.as_str(), a.level), ("proceed_once", None));
        assert_eq!(a.respond["command"]["answers"][1], json!({ "questionId": "q1:comment", "labels": ["ok"] }));
        let a = answer(&r, "c", &Choice::Approve { level: Some(Autonomy::High), new_chat: true }, "");
        assert_eq!(a.outcome, "proceed_once");
        assert_eq!(answer(&r, "c", &Choice::Outcome(CANCEL.into()), "no").respond["command"]["answers"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn a_picture_read_is_kept_as_a_file_or_says_why_not() {
        use base64::Engine as _;
        let dir = std::env::temp_dir().join(format!("zgx-plan-pictures-{}", std::process::id()));
        let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG fake");
        let kept = picture_kept(&json!({ "content": png, "mimeType": "image/png" }), "a/b.PNG", &dir);
        let src = kept["src"].as_str().expect("kept").to_string();
        assert!(src.ends_with(".png"), "{src}");
        assert_eq!(std::fs::read(&src).unwrap(), b"\x89PNG fake");
        // The same bytes, the same file.
        assert_eq!(picture_kept(&json!({ "content": png }), "x.png", &dir)["src"], json!(src));
        assert_eq!(picture_kept(&json!({ "failed": "ENOENT" }), "x.png", &dir), json!({ "error": "ENOENT" }));
        assert_eq!(workspace_file("x.png"), json!({ "kind": "workspaceFile", "filePath": "x.png" }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_feedback_names_each_comments_line() {
        assert_eq!(feedback("# Plan\nStep one\nStep two", &[("Step two".into(), " later ".into())]), "> Step two (@line:3)\nlater");
    }

    #[test]
    fn the_new_chat_takes_the_planning_chats_config_at_the_approved_level() {
        let source = json!({
            "id": "c", "cwd": "/w", "deviceId": "d1", "spaceId": "s1",
            "config": { "harness": zeron_proto::DROID_SLUG, "model": "m", "plan": true, "modelOptions": { "droidAutonomy": "off", "x": 1 }, "access": "supervised" },
        });
        let calls = handoff_calls(&source, Autonomy::High, "new", Some("d2"), "c2", "m1", "Build it");
        let names: Vec<&str> = calls.iter().map(|(m, _)| *m).collect();
        assert_eq!(names, ["Mutate", "BindDroidSession", "QueueCommand"]);
        let create = &calls[0].1;
        assert_eq!((&create["spaceId"], create.get("deviceId")), (&json!("s1"), None));
        assert_eq!(create["config"]["plan"], false);
        assert_eq!(create["config"]["modelOptions"], json!({ "droidAutonomy": "high", "x": 1 }));
        assert_eq!(create["config"].get("access"), None, "high is full access");
        assert_eq!(calls[1].1, json!({ "chatId": "c2", "sessionId": "new", "cwd": "/w", "targetDeviceId": "d2" }));
        let run = &calls[2].1;
        assert_eq!((&run["chatId"], &run["command"]["messageId"], &run["command"]["request"]["prompt"]), (&json!("c2"), &json!("m1"), &json!("Build it")));
        assert_eq!(run["command"]["request"]["plan"], false);
        // No project: its device.
        let mut source = source;
        source.as_object_mut().unwrap().remove("spaceId");
        assert_eq!(handoff_calls(&source, Autonomy::Low, "new", None, "c2", "m1", "p")[0].1["deviceId"], "d1");
    }

    #[test]
    fn reviews_publish_what_the_plan_tab_draws() {
        let mut reviews = Reviews::default();
        let waiting = HashMap::from([("c".to_owned(), review(Kind::Spec, SPEC))]);
        assert!(reviews.start("c") && !reviews.start("c"));
        let p = reviews.published(&waiting);
        assert_eq!(p["c"]["levels"], json!(["off", "low", "medium"]));
        assert_eq!(p["c"]["new_levels"], json!(["medium"]));
        assert_eq!((&p["c"]["handoff"], &p["c"]["submitting"], &p["c"]["tool"]), (&json!(true), &json!(true), &json!("t1")));
        assert_eq!(p["c"]["options"][0], json!({ "label": "L proceed_once", "outcome": "proceed_once" }));
        reviews.finish("c");
        assert_eq!(reviews.published(&waiting)["c"]["submitting"], false);
        let mission = HashMap::from([("m".to_owned(), review(Kind::Mission, &["proceed_once", "proceed_new_session", "cancel"]))]);
        assert_eq!(reviews.published(&mission)["m"]["handoff"], false);
    }
}
