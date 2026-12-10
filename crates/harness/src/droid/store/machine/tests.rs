use std::collections::HashMap;

use serde_json::json;

use super::*;

fn store() -> Store {
    let mut store = Store::new("s");
    store.loaded(&json!({"settings": {"modelId": "m", "autonomyLevel": "low"}}));
    store
}

#[test]
fn a_retry_shows_until_the_session_moves_again() {
    let mut store = store();
    assert!(store.notification(&json!({"type": "llm_retry", "attempt": 2, "reason": "overloaded"})));
    assert_eq!(store.state().retry, Some(LlmRetry { attempt: 2, reason: "overloaded".into() }));
    // Usage and titles are not progress (they're outside Factory's FHs).
    store.notification(&json!({"type": "session_token_usage_changed"}));
    assert!(store.state().retry.is_some());
    store.notification(&json!({"type": "assistant_text_delta", "messageId": "a", "textDelta": "x"}));
    assert_eq!(store.state().retry, None);
}

#[test]
fn a_compaction_sets_the_cutoff_and_settings_keep_what_is_left_out() {
    let mut store = store();
    store.notification(&json!({"type": "session_compacted", "summaryId": "sum", "removedCount": 4, "visibleBoundaryMessageId": "m9"}));
    assert_eq!(store.state().render_cutoff.as_deref(), Some("m9"));
    store.notification(&json!({"type": "settings_updated", "settings": {"specModeModelId": "spec-m"}}));
    let settings = &store.state().settings;
    assert_eq!(settings.model_id.as_deref(), Some("m"));
    assert_eq!(settings.autonomy_level.as_deref(), Some("low"));
    assert_eq!(settings.spec_mode_model_id.as_deref(), Some("spec-m"));
    store.notification(&json!({"type": "settings_updated", "settings": {"specModeModelId": null}}));
    assert_eq!(store.state().settings.spec_mode_model_id, None);
    // The artifacts too: the load's list (an unreadable entry dropped, a
    // missing action a creation, `SessionArtifactsSchema`), kept by an
    // update without one, replaced whole by one that has it (`cli.ts:243`).
    let pr = json!({"id": "gh:o/r#1", "url": "https://github.com/o/r/pull/1", "provider": "github", "kind": "pull_request", "source": "tool", "createdAt": "2026-12-05T10:00:00Z"});
    store.loaded(&json!({"settings": {"artifacts": [pr, {"id": "no-url"}]}}));
    let artifacts = |store: &Store| store.state().artifacts.iter().map(|a| (a.id.clone(), a.action.clone())).collect::<Vec<_>>();
    assert_eq!(artifacts(&store), [("gh:o/r#1".to_owned(), "create".to_owned())]);
    store.notification(&json!({"type": "settings_updated", "settings": {"specModeModelId": "spec-m"}}));
    assert_eq!(artifacts(&store).len(), 1, "an update without the list keeps it");
    store.notification(&json!({"type": "settings_updated", "settings": {"artifacts": []}}));
    assert!(artifacts(&store).is_empty(), "the whole list, replaced");
}

#[test]
fn the_conversation_follows_the_notifications_and_a_compaction_cuts_it() {
    let mut store = Store::new("s");
    let message = |id: &str, role: &str, text: &str| json!({"id": id, "role": role, "content": [{"type": "text", "text": text}]});
    store.loaded(&json!({"settings": {}, "session": {"messages": [
        message("u1", "user", "first"),
        message("a1", "assistant", "one"),
    ]}}));
    store.notification(&json!({"type": "create_message", "requestId": "r", "message": message("u2", "user", "second")}));
    let before = store.revision;
    store.notification(&json!({"type": "assistant_text_delta", "messageId": "a2", "textDelta": "tw"}));
    assert!(store.revision > before, "a delta moves the conversation without changing the state");
    store.notification(&json!({"type": "create_message", "message": message("a2", "assistant", "two")}));
    let ids = |store: &Store| store.view().pieces.into_iter().map(|p| p.id).collect::<Vec<_>>();
    assert_eq!(ids(&store), ["u1", "a1", "u2", "a2"]);
    store.notification(&json!({"type": "session_compacted", "summaryId": "s", "removedCount": 2, "visibleBoundaryMessageId": "u2"}));
    assert_eq!(ids(&store), ["u2", "a2"]);
    store.notification(&json!({"type": "assistant_message_retracted", "messageId": "a2"}));
    assert_eq!(ids(&store), ["u2"]);
}

/// A store that missed frames loads again. Its older messages aren't in
/// the load's tail; kept, they would land after it as if they were live.
#[test]
fn a_store_that_missed_frames_takes_the_load_as_the_whole_conversation() {
    let mut store = store();
    let message = |id: &str, role: &str, text: &str| json!({"id": id, "role": role, "content": [{"type": "text", "text": text}]});
    let load = |ids: &[&str]| {
        let messages: Vec<Value> = ids.iter().map(|id| message(id, "assistant", id)).collect();
        json!({"settings": {}, "session": {"messages": messages}})
    };
    store.loaded(&load(&["a2", "a3"]));
    store.older(&[message("a1", "assistant", "a1")]);
    let ids = |store: &Store| store.view().pieces.into_iter().map(|p| p.id).collect::<Vec<_>>();
    assert_eq!(ids(&store), ["a1", "a2", "a3"]);
    store.stale = true;
    assert!(!store.current());
    store.loaded(&load(&["a3", "a4"]));
    assert!(store.current());
    assert_eq!(ids(&store), ["a3", "a4"], "the tail's older messages moved after it");
    store.older(&[message("a1", "assistant", "a1"), message("a2", "assistant", "a2")]);
    assert_eq!(ids(&store), ["a1", "a2", "a3", "a4"]);
}

#[test]
fn a_tool_streams_runs_and_leaves_with_its_result() {
    let mut store = store();
    store.notification(&json!({"type": "tool_call", "toolUse": {"id": "t1", "name": "Execute", "input": {"command": "cargo t"}}}));
    let tool = store.state().tool("t1").unwrap();
    assert_eq!((tool.phase.as_str(), tool.unsaved), ("streaming_input", true));
    store.notification(&json!({"type": "create_message", "message": {"id": "a1", "role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "Execute", "input": {}}]}}));
    assert!(!store.state().tool("t1").unwrap().unsaved);
    store.notification(&json!({"type": "tool_progress_update", "toolUseId": "t1", "toolName": "Execute", "update": {"type": "status", "fullOutput": "Compiling\n"}}));
    store.notification(&json!({"type": "tool_progress_update", "toolUseId": "t1", "toolName": "Execute", "update": {"type": "status", "fullOutput": "Compiling\nRunning 3 tests\n"}}));
    let tool = store.state().tool("t1").unwrap();
    assert_eq!(tool.phase, "executing");
    assert_eq!(tool.output.as_deref(), Some("Compiling\nRunning 3 tests\n"));
    assert!(tool.steps.is_empty());
    store.notification(&json!({"type": "tool_result", "toolUseId": "t1", "messageId": "u1", "content": "ok"}));
    assert!(store.state().tools.is_empty());
}

#[test]
fn a_subagent_reports_steps() {
    let mut store = store();
    let step = |text: &str| json!({"type": "tool_progress_update", "toolUseId": "task", "toolName": "Task", "update": {"type": "tool_call", "toolName": "Read", "text": text}});
    store.notification(&step("Read src/lib.rs"));
    store.notification(&step("Read src/lib.rs"));
    store.notification(&step("Read src/main.rs"));
    let steps = &store.state().tool("task").unwrap().steps;
    assert_eq!(steps.len(), 2, "a repeated update is one step");
    assert_eq!(steps[1].tool_name.as_deref(), Some("Read"));
}

#[test]
fn hooks_start_and_complete() {
    let mut store = store();
    store.notification(&json!({"type": "hook_execution_started", "hookId": "h1", "hookEventName": "PreToolUse", "hookMatcher": "Execute", "hookCommands": [{"type": "command", "command": "./check.sh"}], "hookToolCallId": "t1"}));
    let hook = &store.state().hooks[0];
    assert_eq!((hook.status.as_str(), hook.commands.as_slice()), ("executing", &["./check.sh".to_owned()][..]));
    store.notification(&json!({"type": "hook_execution_completed", "hookId": "h1", "hookStatus": "completed", "hookPreventedAction": true, "hookResults": [{"stdout": "blocked"}]}));
    let hook = &store.state().hooks[0];
    assert_eq!(hook.status, "completed");
    assert!(hook.prevented_action);
    assert_eq!(hook.results.len(), 1);
}

#[test]
fn background_processes_and_the_queue_follow_the_daemon() {
    let mut store = Store::new("s");
    store.loaded(&json!({
        "settings": {},
        "workingState": "executing_tool",
        "backgroundProcesses": {"capturedAtMs": 1, "processes": [{"id": "p1", "pid": 42, "command": "npm run dev", "startedAtMs": 5}]},
        "queuedMessages": [{"requestId": "r1", "text": "and then?"}],
    }));
    assert!(store.state().working());
    assert_eq!(store.state().background_processes[0].pid, 42);
    assert_eq!(store.state().queued_messages[0].text, "and then?");
    store.notification(&json!({"type": "background_processes_changed", "capturedAtMs": 2, "processes": []}));
    assert!(store.state().background_processes.is_empty());
    store.queue(QueuedMessage {
        request_id: "r2".into(),
        text: "also this".into(),
        image_paths: vec![],
        placement: "end_of_turn".into(),
        paused: false,
    });
    assert_eq!(store.state().queued_messages[1].placement, "end_of_turn");
    store.notification(&json!({"type": "create_message", "requestId": "r1", "message": {"id": "u", "role": "user", "content": []}}));
    store.notification(&json!({"type": "queued_messages_discarded", "requestId": "r2", "text": "also this"}));
    assert!(store.state().queued_messages.is_empty());
}

fn waiting(id: &str, placement: &str, images: usize) -> QueuedMessage {
    QueuedMessage {
        request_id: id.into(),
        text: id.into(),
        image_paths: vec!["a.png".into(); images],
        placement: placement.into(),
        paused: false,
    }
}

#[test]
fn a_stop_returns_steering_text_and_pauses_the_rest() {
    let mut store = store();
    store.queue(waiting("steer", "end_of_turn", 0));
    store.queue(waiting("steer-image", "end_of_turn", 1));
    store.queue(waiting("wait", "end_of_loop", 0));
    store.notification(&json!({"type": "queued_messages_discarded", "text": "steer\nsteer-image"}));
    let left: Vec<(&str, bool)> = store
        .state()
        .queued_messages
        .iter()
        .map(|m| (m.request_id.as_str(), m.paused))
        .collect();
    assert_eq!(left, [("steer-image", true), ("wait", true)]);
    let draft = store.state().returned_draft.clone().unwrap();
    assert_eq!((draft.revision, draft.text.as_str()), (1, "steer\nsteer-image"));
    // A later load keeps what's paused: it's the app's, not Droid's.
    store.loaded(&json!({"settings": {}, "queuedMessages": [{"requestId": "new", "text": "n"}]}));
    let left: Vec<&str> = store.state().queued_messages.iter().map(|m| m.request_id.as_str()).collect();
    assert_eq!(left, ["steer-image", "wait", "new"]);
}

#[test]
fn an_unloaded_session_settles() {
    let mut store = store();
    store.notification(&json!({"type": "droid_working_state_changed", "newState": "thinking"}));
    store.notification(&json!({"type": "llm_retry", "attempt": 1, "reason": "timeout"}));
    store.notification(&json!({"type": "session_inactivity"}));
    assert!(!store.state().working());
    assert_eq!(store.state().retry, None);
}

/// A turn of Droid's replies, as its notifications come (the order the
/// verify-droid-harness `agent-loop` wire shows): each reply's thinking
/// and text streamed or not, its calls (each told once with its input
/// empty, once whole), the saved reply, then each call's result under a
/// tool message of its own; a turn may end on a reply of words alone
/// (Droid's loop goes on only after a call's result, so only its last
/// reply has none). However they fall, the conversation holds each call
/// once (a call held twice is a turn's row listing it twice,
/// zgx's "duplicate virtual list child key").
#[derive(Debug, Clone)]
struct Reply {
    thinks: bool,
    says: bool,
    calls: usize,
    told_twice: bool,
}

fn reply() -> impl proptest::strategy::Strategy<Value = Reply> {
    use proptest::prelude::*;
    (any::<bool>(), any::<bool>(), 1..3usize, any::<bool>())
        .prop_map(|(thinks, says, calls, told_twice)| Reply { thinks, says, calls, told_twice })
}

proptest::proptest! {
    #[test]
    fn a_streamed_turn_holds_each_call_once(turns in proptest::collection::vec((proptest::collection::vec(reply(), 1..5), proptest::bool::ANY), 1..4)) {
        let mut store = store();
        let mut calls = 0;
        for (t, (replies, ends_in_words)) in turns.iter().enumerate() {
            store.notification(&json!({"type": "create_message", "message": {"id": format!("u{t}"), "role": "user", "content": [{"type": "text", "text": "go"}]}}));
            for (r, reply) in replies.iter().enumerate() {
                let id = format!("a{t}-{r}");
                let mut content = Vec::new();
                if reply.thinks {
                    store.notification(&json!({"type": "thinking_text_delta", "messageId": id, "blockIndex": 0, "textDelta": "weighing"}));
                    content.push(json!({"type": "thinking", "thinking": "weighing"}));
                }
                if reply.says {
                    store.notification(&json!({"type": "assistant_text_delta", "messageId": id, "blockIndex": 1, "textDelta": "doing it"}));
                    content.push(json!({"type": "text", "text": "doing it"}));
                }
                let mine: Vec<String> = (0..reply.calls).map(|_| { calls += 1; format!("call{calls}") }).collect();
                for call in &mine {
                    let input = json!({"command": format!("echo {call}")});
                    if reply.told_twice {
                        store.notification(&json!({"type": "tool_call", "toolUse": {"type": "tool_use", "id": call, "name": "Execute", "input": {}}}));
                    }
                    store.notification(&json!({"type": "tool_call", "toolUse": {"type": "tool_use", "id": call, "name": "Execute", "input": input}}));
                    content.push(json!({"type": "tool_use", "id": call, "name": "Execute", "input": input}));
                }
                if !content.is_empty() {
                    store.notification(&json!({"type": "create_message", "message": {"id": id, "role": "assistant", "content": content}}));
                }
                for call in &mine {
                    store.notification(&json!({"type": "tool_result", "toolUseId": call, "messageId": format!("result-{call}"), "content": "ok"}));
                }
            }
            if *ends_in_words {
                let id = format!("a{t}-end");
                store.notification(&json!({"type": "assistant_text_delta", "messageId": id, "blockIndex": 0, "textDelta": "done"}));
                store.notification(&json!({"type": "create_message", "message": {"id": id, "role": "assistant", "content": [{"type": "text", "text": "done"}]}}));
            }
        }
        let mut held: HashMap<String, Vec<String>> = HashMap::new();
        for piece in store.view().pieces {
            for part in &piece.parts {
                if let zeron_doc::MessagePart::Tool { id, .. } = part {
                    held.entry(id.clone()).or_default().push(piece.id.clone());
                }
            }
        }
        let twice: Vec<_> = held.iter().filter(|(_, pieces)| pieces.len() > 1).collect();
        proptest::prop_assert!(twice.is_empty(), "calls held twice: {twice:?}");
        proptest::prop_assert_eq!(held.len(), calls, "every call shows");
    }
}

#[derive(Debug, Clone)]
struct QueuedSpec {
    end_of_loop: bool,
    has_images: bool,
    paused: bool,
}

fn queued_spec() -> impl proptest::strategy::Strategy<Value = QueuedSpec> {
    use proptest::prelude::*;
    (any::<bool>(), any::<bool>(), any::<bool>())
        .prop_map(|(end_of_loop, has_images, paused)| QueuedSpec { end_of_loop, has_images, paused })
}

fn queued_from_spec(id: String, spec: &QueuedSpec) -> QueuedMessage {
    QueuedMessage {
        request_id: id.clone(),
        text: format!("text-{id}"),
        image_paths: if spec.has_images { vec!["a.png".into()] } else { vec![] },
        placement: if spec.end_of_loop { "end_of_loop".into() } else { "end_of_turn".into() },
        paused: spec.paused,
    }
}

proptest::proptest! {
    #[test]
    fn single_handback_isolates_queue(
        specs in proptest::collection::vec(queued_spec(), 1..10),
        target_idx in proptest::option::of(0..10usize),
        has_text in proptest::bool::ANY,
    ) {
        let mut store = store();
        let initial: Vec<QueuedMessage> = specs
            .iter()
            .enumerate()
            .map(|(i, spec)| queued_from_spec(format!("req-{i}"), spec))
            .collect();
        for msg in &initial {
            store.queue(msg.clone());
        }

        let target_id = match target_idx {
            Some(idx) => format!("req-{}", idx % initial.len()),
            None => "unknown-req".into(),
        };
        let text = if has_text { format!("returned-{target_id}") } else { String::new() };

        // Emit Droid 1.28.0's paired hand-back notifications (buildQueuedMessageHandBackNotices).
        store.notification(&json!({
            "type": "queued_message_handed_back",
            "requestId": target_id,
            "text": text,
            "message": "hook veto",
        }));
        store.notification(&json!({
            "type": "queued_messages_discarded",
            "requestId": target_id,
            "text": text,
            "drainedRequestIds": [],
            "messages": [],
        }));

        let expected: Vec<QueuedMessage> = initial
            .into_iter()
            .filter_map(|mut msg| {
                if msg.request_id != target_id {
                    return Some(msg);
                }
                if msg.image_paths.is_empty() {
                    return None;
                }
                msg.paused = true;
                Some(msg)
            })
            .collect();
        proptest::prop_assert_eq!(&store.state().queued_messages, &expected);

        if has_text {
            proptest::prop_assert_eq!(
                store.state().returned_draft.as_ref(),
                Some(&ReturnedDraft { revision: 1, text })
            );
        } else {
            proptest::prop_assert_eq!(store.state().returned_draft.as_ref(), None);
        }
    }

    #[test]
    fn stop_drain_scopes_to_drained_ids(
        entries in proptest::collection::vec((queued_spec(), proptest::bool::ANY), 1..10),
        force_drain_idx in 0..10usize,
    ) {
        let mut store = store();
        let mut initial = Vec::with_capacity(entries.len());
        let mut drained_ids = Vec::new();
        let mut steering_msgs = Vec::new();
        let forced = force_drain_idx % entries.len();

        for (i, (spec, mut drained)) in entries.into_iter().enumerate() {
            if i == forced {
                drained = true;
            }
            let id = format!("req-{i}");
            let msg = queued_from_spec(id.clone(), &spec);
            store.queue(msg.clone());
            if drained {
                drained_ids.push(id.clone());
                if !spec.paused && !spec.end_of_loop {
                    steering_msgs.push(json!({"requestId": id, "text": msg.text}));
                }
            }
            initial.push((msg, drained));
        }

        let joined_text = steering_msgs
            .iter()
            .filter_map(|m| m["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let mut notice = json!({
            "type": "queued_messages_discarded",
            "drainedRequestIds": drained_ids,
            "messages": steering_msgs,
            "text": joined_text,
        });
        if steering_msgs.len() == 1
            && let Some(id) = steering_msgs[0]["requestId"].as_str()
        {
            notice["requestId"] = json!(id);
        }
        store.notification(&notice);

        let expected: Vec<QueuedMessage> = initial
            .into_iter()
            .filter_map(|(mut msg, drained)| {
                if msg.paused || !drained {
                    return Some(msg);
                }
                if msg.placement != "end_of_loop" && msg.image_paths.is_empty() {
                    return None;
                }
                msg.paused = true;
                Some(msg)
            })
            .collect();
        proptest::prop_assert_eq!(&store.state().queued_messages, &expected);

        if joined_text.is_empty() {
            proptest::prop_assert_eq!(store.state().returned_draft.as_ref(), None);
        } else {
            proptest::prop_assert_eq!(
                store.state().returned_draft.as_ref(),
                Some(&ReturnedDraft { revision: 1, text: joined_text })
            );
        }
    }
}

#[test]
fn malformed_drained_request_ids_falls_back_to_legacy_pause() {
    let mut store = store();
    store.queue(waiting("steer", "end_of_turn", 0));
    store.queue(waiting("wait", "end_of_loop", 0));
    store.notification(&json!({
        "type": "queued_messages_discarded",
        "drainedRequestIds": [123],
        "text": "steer",
    }));
    let left: Vec<(&str, bool)> = store
        .state()
        .queued_messages
        .iter()
        .map(|m| (m.request_id.as_str(), m.paused))
        .collect();
    assert_eq!(left, [("wait", true)]);
    let draft = store.state().returned_draft.clone().unwrap();
    assert_eq!((draft.revision, draft.text.as_str()), (1, "steer"));
}
