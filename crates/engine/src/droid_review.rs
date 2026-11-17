//! Daemon: `ReadReviewInput {chatId, toolId}` → `{kind, plan, title?,
//! result?: {output?, isError}}`: what a Droid spec's (`ExitSpecMode`) or
//! mission proposal's (`ProposeMission`) call asked, and once it is answered
//! what it gave back, read on the device that ran it.
//!
//! A chat's doc keeps no tool input (`sanitize_tool_call`), so once Droid's
//! question about the call is answered nothing on the chat page has its plan
//! or its title. The Factory desktop app's card always has them (`Wjn`,
//! `Etl`, R:408085-408570): an answered spec's card keeps its title and opens
//! its review read-only (`handleOpenSpecReview`, R:870767-870805). The user
//! chose to read them back from the journal on demand, beside
//! `ReadToolOutput`, leaving Zeron's doc as it is (session 22, deviation
//! 140).
//!
//! The doc keeps no tool's result either (the `ToolResult` fold in
//! `crates/doc/src/parts.rs`), so a call Droid sent back (`isError`, its
//! refusal in the output) would read "Failed" on the card. The card reads
//! its state from this result when its part has none (B18e, the user's
//! choice, session 27; Factory's card reads the result, `Wjn`/`lQn`).
//!
//! The call is read first from the chat's Droid session as the host holds it
//! (the session's messages from Droid's daemon, where Factory's card reads
//! it), then from the journal (B20a): a forked chat has no journal, and a
//! call made before the run that answered it is journalled without its name.
//! Only these two tools' `plan` / `proposal`, `title` and result leave the
//! host; every other call's input stays where it is kept, as the doc keeps
//! it. A call neither holds answers that it isn't there.

use serde::Deserialize;
use serde_json::{Value, json};
use zeron_harness::droid::thread::Call;
use zeron_proto::ToolCall;
use zeron_rpc::RpcError;

use crate::run_journal::RunJournal;

/// What a review's call asked: `{ kind: "spec" | "mission", plan, title? }`.
pub fn input_of(call: &ToolCall) -> Option<Value> {
    let ToolCall::Unknown { name, input: Some(input) } = call else {
        return None;
    };
    // (`Rtl` "Propose Specification" reads `plan`; `Upl` "Propose Mission"
    // reads `proposal`.)
    let (kind, key) = match name.as_str() {
        "ExitSpecMode" => ("spec", "plan"),
        "ProposeMission" => ("mission", "proposal"),
        _ => return None,
    };
    let mut out = json!({ "kind": kind, "plan": input[key].as_str().unwrap_or_default() });
    if let Some(title) = input["title"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
        out["title"] = json!(title);
    }
    Some(out)
}

/// What a review's call asked, with its `result` (`isError`, output) once
/// there is one.
fn asked(call: &ToolCall, result: Option<(bool, Option<String>)>) -> Option<Value> {
    let mut out = input_of(call)?;
    if let Some((is_error, output)) = result {
        let mut given = json!({ "isError": is_error });
        if let Some(output) = output {
            given["output"] = json!(output);
        }
        out["result"] = given;
    }
    Some(out)
}

/// Tool `tool_id`'s review input in doc `doc_id`, with its `result` once
/// there is one. First as the chat's Droid session holds it (`session`, the
/// call as Droid's daemon gives it), where the desktop app's card reads it
/// (`Wjn`'s `input`, `result`, `isError`, R:408508): a chat made by a fork
/// (`/rewind-conversation`, create-skill) has no journal of its own, and a
/// call made before the run that answered it is journalled nameless (the
/// driver's `tool_result` announces a call it never saw stream). Else from
/// the journal, for a session the host doesn't hold now (a subagent's doc
/// reads its root chat's journal, as `ReadToolOutput`).
pub fn read(journal: &RunJournal, doc_id: &str, tool_id: &str, session: Option<Call>) -> Result<Value, RpcError> {
    if let Some(found) = session.and_then(|c| asked(&ToolCall::Unknown { name: c.name, input: Some(c.input) }, c.result)) {
        return Ok(found);
    }
    let exchange = journal
        .tool_exchange(crate::tool_output::journal_chat(doc_id), tool_id)
        .map_err(|e| RpcError::Failed(e.to_string()))?
        .ok_or_else(|| RpcError::BadParams("This call isn't kept on the device that ran it.".into()))?;
    asked(&exchange.call, exchange.result.map(|r| (r.is_error, r.output)))
        .ok_or_else(|| RpcError::BadParams("Not a spec or a mission proposal.".into()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Params {
    chat_id: String,
    tool_id: String,
}

/// The method: only the chat's host has its journal (the same check as
/// `ReadToolOutput`'s); routed there with `targetDeviceId`.
pub(crate) async fn serve(
    params: Value,
    workspace: &crate::workspace_host::WorkspaceHost,
    device: &str,
    sessions: &crate::sessions::SessionsEngine,
) -> Result<Value, RpcError> {
    let p: Params = serde_json::from_value(params).map_err(|e| RpcError::BadParams(e.to_string()))?;
    let chat = workspace
        .chat(crate::tool_output::journal_chat(&p.chat_id))
        .map_err(|e| RpcError::Failed(e.to_string()))?
        .ok_or_else(|| RpcError::BadParams("chat not found".into()))?;
    if chat.device_id != device {
        return Err(RpcError::BadParams("chat belongs to another device".into()));
    }
    let session = crate::droid_transcript::session_of(&chat).and_then(|s| zeron_harness::droid::thread_call(&s, &p.tool_id));
    let journal = sessions.run_journal();
    tokio::task::spawn_blocking(move || read(&journal, &p.chat_id, &p.tool_id, session))
        .await
        .map_err(|e| RpcError::Failed(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::AgentEvent;

    fn unknown(name: &str, input: Value) -> ToolCall {
        ToolCall::Unknown { name: name.into(), input: Some(input) }
    }

    #[test]
    fn a_spec_and_a_proposal_give_their_plan_and_title() {
        let spec = unknown("ExitSpecMode", json!({ "plan": "# Plan\n\n- one", "title": "  Add search  " }));
        assert_eq!(input_of(&spec), Some(json!({ "kind": "spec", "plan": "# Plan\n\n- one", "title": "Add search" })));
        let mission = unknown("ProposeMission", json!({ "proposal": "Build it", "title": "" }));
        assert_eq!(input_of(&mission), Some(json!({ "kind": "mission", "plan": "Build it" })));
    }

    #[test]
    fn no_other_call_gives_its_input() {
        assert_eq!(input_of(&unknown("Read", json!({ "plan": "secret" }))), None);
        assert_eq!(input_of(&ToolCall::Exec { command: "ls".into() }), None);
        assert_eq!(input_of(&ToolCall::Unknown { name: "ExitSpecMode".into(), input: None }), None);
    }

    #[test]
    fn the_journal_gives_the_call_as_last_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let journal = RunJournal::open(dir.path()).unwrap();
        let call = |input: Value| AgentEvent::ToolCall { id: "t1".into(), call: unknown("ExitSpecMode", input) };
        journal.append("chat-1", &call(json!({ "plan": "# Pl" }))).unwrap();
        journal.append("chat-1", &call(json!({ "plan": "# Plan", "title": "Search" }))).unwrap();
        assert_eq!(read(&journal, "chat-1", "t1", None).unwrap(), json!({ "kind": "spec", "plan": "# Plan", "title": "Search" }));
        // A subagent's doc reads its root chat's journal.
        assert_eq!(read(&journal, "chat-1--sub--a", "t1", None).unwrap()["plan"], "# Plan");
        assert!(read(&journal, "chat-1", "t2", None).is_err(), "not kept");
        assert!(read(&journal, "chat-2", "t1", None).is_err(), "no journal");
    }

    #[test]
    fn an_answered_call_gives_its_result_too() {
        let dir = tempfile::tempdir().unwrap();
        let journal = RunJournal::open(dir.path()).unwrap();
        let result = |id: &str, output: &str| AgentEvent::ToolResult {
            id: id.into(),
            is_error: true,
            output: Some(output.into()),
            diff: None,
            preview_paths: Vec::new(),
            image_payloads: Vec::new(),
            exit_code: None,
        };
        journal.append("chat-1", &AgentEvent::ToolCall { id: "t1".into(), call: unknown("ExitSpecMode", json!({ "plan": "# Plan" })) }).unwrap();
        // Still waiting: no result.
        assert_eq!(read(&journal, "chat-1", "t1", None).unwrap(), json!({ "kind": "spec", "plan": "# Plan" }));
        // Sent back (ToolExecutor.ts `EXIT_SPEC_MODE_REJECTED`, isError).
        let refused = "Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec.";
        journal.append("chat-1", &result("t1", refused)).unwrap();
        assert_eq!(
            read(&journal, "chat-1", "t1", None).unwrap(),
            json!({ "kind": "spec", "plan": "# Plan", "result": { "output": refused, "isError": true } })
        );
    }

    /// B20a (R28's B2, B5): an answered call is read from the session's
    /// messages as Droid's daemon loads them, whatever the journal holds of
    /// it: nothing (a chat made by `/rewind-conversation`), or the call
    /// announced again without its name by the run that answered it (a
    /// proposal answered after a reload).
    #[test]
    fn an_answered_call_is_read_from_its_session_whatever_the_journal_holds() {
        use zeron_harness::droid::thread::Thread;
        let dir = tempfile::tempdir().unwrap();
        let journal = RunJournal::open(dir.path()).unwrap();
        let mut thread = Thread::default();
        thread.load(&[
            json!({ "id": "m1", "role": "assistant", "content": [
                { "type": "tool_use", "id": "t1", "name": "ExitSpecMode", "input": { "plan": "# Plan", "title": "Release checklist" } },
            ] }),
            json!({ "id": "m2", "role": "tool", "content": [
                { "type": "tool_result", "toolUseId": "t1", "content": "{\"approved\":true,\"filePath\":\"C:\\\\specs\\\\a.md\"}" },
            ] }),
            json!({ "id": "m3", "role": "assistant", "content": [
                { "type": "tool_use", "id": "t2", "name": "ProposeMission", "input": { "proposal": "# Rollout", "title": "Lighthouse rollout" } },
            ] }),
            json!({ "id": "m4", "role": "tool", "content": [
                { "type": "tool_result", "toolUseId": "t2", "content": "{\"accepted\":true,\"missionDir\":\"/m\"}" },
            ] }),
        ]);
        // A fork: no journal at all.
        assert_eq!(
            read(&journal, "fork", "t1", thread.call("t1")).unwrap(),
            json!({ "kind": "spec", "plan": "# Plan", "title": "Release checklist",
                "result": { "output": "{\"approved\":true,\"filePath\":\"C:\\\\specs\\\\a.md\"}", "isError": false } })
        );
        // After a reload: the first run's call, then the answering run's
        // nameless one and its result.
        journal.append("chat-1", &AgentEvent::ToolCall { id: "t2".into(), call: unknown("ProposeMission", json!({ "proposal": "# Rollout" })) }).unwrap();
        journal.append("chat-1", &AgentEvent::ToolCall { id: "t2".into(), call: ToolCall::Unknown { name: String::new(), input: None } }).unwrap();
        let accepted = AgentEvent::ToolResult {
            id: "t2".into(),
            is_error: false,
            output: Some("{\"accepted\":true,\"missionDir\":\"/m\"}".into()),
            diff: None,
            preview_paths: Vec::new(),
            image_payloads: Vec::new(),
            exit_code: None,
        };
        journal.append("chat-1", &accepted).unwrap();
        assert_eq!(
            read(&journal, "chat-1", "t2", thread.call("t2")).unwrap(),
            json!({ "kind": "mission", "plan": "# Rollout", "title": "Lighthouse rollout",
                "result": { "output": "{\"accepted\":true,\"missionDir\":\"/m\"}", "isError": false } })
        );
    }
}
