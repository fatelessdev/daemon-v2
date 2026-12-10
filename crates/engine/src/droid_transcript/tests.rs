use super::*;
use zeron_doc::SubagentStatus;
use zeron_proto::ToolCall;

fn text(id: &str, body: &str) -> MessagePart {
    MessagePart::Text { id: id.into(), text: body.into() }
}

#[test]
fn a_chat_watches_its_session_again_once_the_watch_closes() {
    assert!(!watch_again(Some(("s", false)), Some("s"), false), "a live watch is kept");
    assert!(watch_again(Some(("s", true)), Some("s"), false), "a closed watch is watched again");
    assert!(watch_again(Some(("s", false)), Some("t"), false), "a chat that moved follows its new session");
    assert!(watch_again(None, None, true), "an unread session is looked for again");
    assert!(!watch_again(None, None, false));
}

fn piece(id: &str, user: bool, at: i64, parts: Vec<MessagePart>) -> Piece {
    Piece { id: id.into(), user, created_at: at, updated_at: at, parts }
}

fn view(pieces: Vec<Piece>) -> ThreadView {
    ThreadView { pieces, working: false, loaded: true, stopped_at: None, asked: Vec::new(), subagents: Vec::new() }
}

fn entry(id: &str, role: MessageRole, at: i64, parts: Vec<MessagePart>) -> SessionMessageEntry {
    SessionMessageEntry {
        id: id.into(),
        role,
        parts,
        created_at: at,
        device_id: "d".into(),
        status: Some(MessageStatus::Complete),
        continuation_of: None,
        duration_ms: None,
    }
}

fn input(id: &str) -> MessagePart {
    MessagePart::Input {
        id: id.into(),
        request_id: id.into(),
        questions: vec![],
        resolved: false,
        answers: None,
    }
}

fn spawn(id: &str, reference: Option<&str>) -> MessagePart {
    MessagePart::Tool {
        id: id.into(),
        call: ToolCall::Unknown { name: "Agent: look".into(), input: None },
        is_error: false,
        resolved: true,
        output: None,
        diff: None,
        preview_paths: Vec::new(),
        output_ref: None,
        output_bytes: None,
        diff_ref: None,
        diff_stats: None,
        subagent_ref: reference.map(Into::into),
        subagent_status: reference.map(|_| SubagentStatus::Running),
        subagent_tail: None,
        exit_code: None,
        output_truncated: false,
        output_lines: None,
        review: None,
        chats: Vec::new(),
        privacy_suppressed: false,
        execution_key: None,
    }
}

fn shape(entries: &[SessionMessageEntry]) -> Vec<(String, usize)> {
    entries.iter().map(|e| (e.id.clone(), e.parts.len())).collect()
}

#[test]
fn a_turns_messages_make_one_entry_named_for_the_first() {
    let view = view(vec![
        piece("u1", true, 1, vec![text("t", "hi")]),
        piece("a1", false, 2, vec![text("t0@a1", "one")]),
        piece("a2", false, 3, vec![text("t0@a2", "two")]),
        piece("u2", true, 4, vec![text("t", "again")]),
        piece("a3", false, 5, vec![text("t0@a3", "three")]),
    ]);
    let joined = join(Some(&view), &[], "d");
    assert_eq!(shape(&joined), [("u1".into(), 1), ("a1".into(), 2), ("u2".into(), 1), ("a3".into(), 1)]);
    assert_eq!(joined[1].role, MessageRole::Assistant);
    assert_eq!(joined[1].status, Some(MessageStatus::Complete));
    assert_eq!(joined[1].duration_ms, Some(2), "from the person's message that began it to its last");
}

#[test]
fn a_turn_opening_on_a_tool_call_keeps_its_name_when_the_reply_is_saved() {
    let call = |id: &str| {
        let mut parts = Vec::new();
        let event = zeron_proto::AgentEvent::ToolCall {
            id: id.into(),
            call: zeron_proto::ToolCall::ReadFile { path: "a.rs".into() },
        };
        zeron_doc::fold_event_into_parts(&mut parts, &event);
        parts.remove(0)
    };
    let streamed = view(vec![
        piece("u1", true, 1, vec![text("t", "hi")]),
        piece("pending-assistant-c1", false, 2, vec![call("c1")]),
    ]);
    let saved = view(vec![
        piece("u1", true, 1, vec![text("t", "hi")]),
        piece("a1", false, 2, vec![call("c1")]),
    ]);
    let name = |view: &ThreadView| join(Some(view), &[], "d")[1].id.clone();
    assert_eq!(name(&streamed), name(&saved));
}

#[test]
fn only_the_last_turn_streams_and_only_while_droid_works() {
    let mut working = view(vec![
        piece("a1", false, 1, vec![text("t0@a1", "old")]),
        piece("u2", true, 2, vec![text("t", "next")]),
        piece("a2", false, 3, vec![text("t0@a2", "now")]),
    ]);
    working.working = true;
    let joined = join(Some(&working), &[], "d");
    assert_eq!(joined[0].status, Some(MessageStatus::Complete));
    assert_eq!(joined[2].status, Some(MessageStatus::Streaming));
    assert_eq!(joined[2].duration_ms, None);
    working.working = false;
    working.stopped_at = Some("a2".into());
    assert_eq!(join(Some(&working), &[], "d")[2].status, Some(MessageStatus::Aborted));
}

#[test]
fn the_message_shows_as_droid_stored_it() {
    // As the app draws it from the session: a picked command is `/name`.
    let stored = text("t0@u1", "/foo please");
    let view = view(vec![piece("u1", true, 5, vec![stored.clone()])]);
    let doc = [entry("u1", MessageRole::User, 5, vec![text("t0", "@@cmd:foo@@ please")])];
    assert_eq!(join(Some(&view), &doc, "d")[0].parts, [stored]);
}

#[test]
fn a_question_the_session_answered_replaces_the_runs_card() {
    let question = |text: &str| zeron_proto::UserInputQuestion {
        id: "1".into(),
        header: String::new(),
        question: text.into(),
        options: vec![],
        multi_select: false,
        prefill: None,
        multiline: false,
        note: None,
    };
    let card = |id: &str, text: &str, resolved: bool| MessagePart::Input {
        id: id.into(),
        request_id: id.into(),
        questions: vec![question(text)],
        resolved,
        answers: resolved.then(Vec::new),
    };
    let view = view(vec![
        piece("u1", true, 5, vec![text("t", "go")]),
        piece("a1", false, 6, vec![card("ask@t1", "Which db?", true)]),
    ]);
    let doc = [
        entry("u1", MessageRole::User, 5, vec![text("t", "go")]),
        entry("r1", MessageRole::Assistant, 6, vec![card("req-1", "Which db?", true), card("req-2", "Pick one", true)]),
        entry("r2", MessageRole::Assistant, 7, vec![card("req-3", "Which db?", false)]),
    ];
    let ids: Vec<String> = join(Some(&view), &doc, "d")
        .iter()
        .flat_map(|e| &e.parts)
        .filter(|p| matches!(p, MessagePart::Input { .. }))
        .map(|p| p.id().to_owned())
        .collect();
    // The session's own, the run's for another question, and one still asked.
    assert_eq!(ids, ["ask@t1", "req-2", "req-3"]);

    // A question Droid waits on that no run took: an open card at the end,
    // unless a run's card already asks it.
    let mut waiting = view.clone();
    waiting.asked = vec![("d-1".into(), vec![question("Ship it?")]), ("d-2".into(), vec![question("Which db?")])];
    let joined = join(Some(&waiting), &doc, "d");
    let last = joined.last().unwrap();
    assert_eq!(last.role, MessageRole::Assistant);
    assert!(matches!(
        last.parts.last(),
        Some(MessagePart::Input { request_id, resolved: false, .. }) if request_id == "d-1"
    ));
    let asked: Vec<&str> = joined
        .iter()
        .flat_map(|e| &e.parts)
        .filter_map(|p| match p {
            MessagePart::Input { request_id, .. } if request_id.starts_with("d-") => Some(request_id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(asked, ["d-1"], "the run's card asks d-2's question already");
}

#[test]
fn a_message_droid_has_not_seen_shows_until_it_does() {
    let view = view(vec![
        piece("u1", true, 5, vec![text("t", "hi")]),
        piece("a1", false, 6, vec![text("t0@a1", "ok")]),
    ]);
    let doc = [
        entry("u1", MessageRole::User, 5, vec![text("t", "hi")]),
        entry("u2", MessageRole::User, 9, vec![text("t", "next")]),
    ];
    assert_eq!(shape(&join(Some(&view), &doc, "d")).last().unwrap().0, "u2");
}

#[test]
fn a_retried_starts_doc_message_does_not_repeat_what_droid_has() {
    let view = view(vec![
        piece("droid-id", true, 6, vec![text("t", "hi")]),
        piece("a1", false, 7, vec![text("t0@a1", "ok")]),
    ]);
    let doc = [entry("doc-id", MessageRole::User, 6, vec![text("t", "hi")])];
    assert_eq!(shape(&join(Some(&view), &doc, "d")), [("droid-id".into(), 1), ("a1".into(), 1)]);
}

#[test]
fn a_question_falls_between_the_messages_around_it() {
    let view = view(vec![
        piece("a1", false, 10, vec![text("t0@a1", "before")]),
        piece("a2", false, 30, vec![text("t0@a2", "after")]),
    ]);
    let doc = [entry("seg", MessageRole::Assistant, 20, vec![input("in-1")])];
    let joined = join(Some(&view), &doc, "d");
    let ids: Vec<&str> = joined[0].parts.iter().map(|p| p.id()).collect();
    assert_eq!(ids, ["t0@a1", "in-1", "t0@a2"]);
}

#[test]
fn a_subagents_chip_lends_its_ref_to_the_sessions_call() {
    let view = view(vec![piece("a1", false, 10, vec![spawn("task", None)])]);
    let doc = [entry("seg", MessageRole::Assistant, 11, vec![spawn("task", Some("sub-doc"))])];
    let joined = join(Some(&view), &doc, "d");
    assert_eq!(joined.len(), 1, "the chip itself doesn't show twice");
    match &joined[0].parts[0] {
        MessagePart::Tool { subagent_ref, subagent_status, .. } => {
            assert_eq!(subagent_ref.as_deref(), Some("sub-doc"));
            assert_eq!(*subagent_status, Some(SubagentStatus::Running));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn another_providers_history_stays_above_the_session() {
    let view = view(vec![piece("u2", true, 50, vec![text("t", "now droid")])]);
    let doc = [
        entry("u1", MessageRole::User, 1, vec![text("t", "codex?")]),
        entry("a1", MessageRole::Assistant, 2, vec![text("t", "codex says")]),
    ];
    assert_eq!(shape(&join(Some(&view), &doc, "d")), [("u1".into(), 1), ("a1".into(), 1), ("u2".into(), 1)]);
}

#[test]
fn the_docs_copies_of_droids_messages_stay_out_of_the_join() {
    // After a compaction the session starts after the copies: left in,
    // they'd read as another provider's history above it.
    let compacted = view(vec![piece("a5", false, 50, vec![text("t0@a5", "after")])]);
    let doc = [
        entry("u1", MessageRole::User, 1, vec![text("t", "hi")]),
        entry("droid-msg:a1", MessageRole::Assistant, 2, vec![text("t0@a1", "before")]),
        entry("droid-msg:a5", MessageRole::Assistant, 50, vec![text("t0@a5", "after")]),
    ];
    assert_eq!(shape(&join(Some(&compacted), &doc, "d")), [("u1".into(), 1), ("a5".into(), 1)]);
    assert_eq!(shape(&join(None, &doc, "d")), [("u1".into(), 1)], "nor with no session read");
}

#[test]
fn with_no_session_read_the_doc_shows_alone() {
    let doc = [entry("u1", MessageRole::User, 1, vec![text("t", "hi")])];
    assert_eq!(join(None, &doc, "d"), doc);
    let unread = ThreadView {
        pieces: vec![],
        working: false,
        loaded: false,
        stopped_at: None,
        asked: vec![],
        subagents: vec![],
    };
    assert_eq!(join(Some(&unread), &doc, "d"), doc);
}

#[test]
fn the_doc_keeps_only_what_the_session_does_not_hold() {
    let mut plain = spawn("read", None);
    if let MessagePart::Tool { call, .. } = &mut plain {
        *call = ToolCall::ReadFile { path: "a".into() };
    }
    let parts = [text("t", "x"), input("in-1"), spawn("task", None), plain];
    let kept = doc_parts(HarnessId::Droid, &parts);
    assert_eq!(kept.iter().map(|p| p.id()).collect::<Vec<_>>(), ["in-1", "task"]);
    assert_eq!(doc_parts(HarnessId::Codex, &parts).len(), 4, "other harnesses keep theirs");
}

fn chat(device_id: &str, harness: Option<HarnessId>) -> Chat {
    Chat {
        id: "chat-1".into(),
        device_id: device_id.into(),
        title: None,
        archived: false,
        cwd: Some("/tmp/project".into()),
        branch: None,
        checkout_id: None,
        source_context: None,
        config: harness.map(|harness| zeron_proto::ChatConfig {
            harness,
            model: None,
            reasoning: None,
            model_options: serde_json::Map::new(),
            sandbox: zeron_proto::SandboxLevel::WorkspaceWrite,
            access: Default::default(),
            plan: false,
        }),
        last_message_preview: None,
        last_message_at: None,
        created_at: chrono::Utc::now(),
        harness_session_id: None,
        harness_session_cwd: None,
        harness_session_harness: None,
        space_id: None,
        last_seen_at: None,
        room_gen: None,
        parent_chat_id: None,
        child_kind: None,
        sleep: None,
    }
}

#[test]
fn provider_follow_respects_host_device() {
    let mut remote_droid = chat("device-b", Some(HarnessId::Droid));
    assert!(is_droid_chat(&remote_droid), "harness-only predicate stays true for any Droid chat");
    assert!(
        !is_local_droid_chat(&remote_droid, "device-a"),
        "remote Droid chat is not local to device-a"
    );
    assert!(
        !provider_changed(false, &remote_droid, "device-a"),
        "remote Droid chat stays on the doc stream"
    );

    // Metadata updates on a remote Droid chat (title, session id) must not trigger a switch.
    remote_droid.title = Some("Renamed on host".into());
    remote_droid.harness_session_id = Some("droid-sess-2".into());
    remote_droid.harness_session_harness = Some(HarnessId::Droid.as_str().into());
    assert!(!is_local_droid_chat(&remote_droid, "device-a"));
    assert!(
        !provider_changed(false, &remote_droid, "device-a"),
        "metadata updates on a remote Droid chat must not switch to droid_transcript::watch"
    );

    // A locally hosted chat switching to and from Droid must trigger a stream switch.
    let local_empty = chat("device-a", None);
    assert!(!is_local_droid_chat(&local_empty, "device-a"));
    assert!(!provider_changed(false, &local_empty, "device-a"));

    let local_droid = chat("device-a", Some(HarnessId::Droid));
    assert!(is_local_droid_chat(&local_droid, "device-a"));
    assert!(
        provider_changed(false, &local_droid, "device-a"),
        "local chat switching to Droid switches into droid_transcript::watch"
    );
    assert!(!provider_changed(true, &local_droid, "device-a"));

    let local_codex = chat("device-a", Some(HarnessId::Codex));
    assert!(!is_local_droid_chat(&local_codex, "device-a"));
    assert!(
        provider_changed(true, &local_codex, "device-a"),
        "local Droid chat switching to another harness switches back to doc stream"
    );
}
