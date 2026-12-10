use super::*;
use serde_json::json;
use zeron_proto::{UserInputAnswer, UserInputQuestion, droid_session::ToolStep};

fn text(id: &str, role: &str, body: &str) -> Value {
    json!({"id": id, "role": role, "createdAt": 10, "content": [{"type": "text", "text": body}]})
}

fn state() -> DroidSessionState {
    DroidSessionState::new("s")
}

/// A MessageUser lead (desktop 1.28.0's `bye`, R28:103771): its text is
/// never shown; a post that starts a thread stays with its text; a
/// post, a person's message, or a question placed in a thread shows
/// only there; a failed post shows nowhere. Any other chat is left as it
/// is.
#[test]
fn a_message_user_leads_chat_shows_its_posts_and_keeps_replies_in_their_threads() {
    let call = |id: &str, name: &str, input: Value| json!({"type": "tool_use", "id": id, "name": name, "input": input});
    let result = |id: &str, content: &str, error: bool| {
        json!({"type": "tool_result", "toolUseId": id, "content": content, "isError": error})
    };
    let session = vec![
        json!({"id": "u1", "role": "user", "createdAt": 1, "content": [{"type": "text", "text": "Status?"}]}),
        json!({"id": "a1", "role": "assistant", "createdAt": 2, "content": [
            {"type": "thinking", "thinking": "plan"},
            {"type": "text", "text": "hidden from the person"},
            call("p1", "MessageUser", json!({"text": "Started the audit."})),
            call("p2", "MessageUser", json!({"text": "Two agents on it.", "threadId": "u1"})),
            call("p3", "MessageUser", json!({"text": "never posted"})),
            call("q1", "AskUser", json!({"questions": [{"question": "Which repo?"}], "threadId": "p1"})),
        ]}),
        json!({"id": "r1", "role": "tool", "createdAt": 3, "content": [
            result("p1", r#"{"messageId":"p1"}"#, false),
            result("p2", r#"{"messageId":"p2","threadId":"u1"}"#, false),
            result("p3", "MessageUser failed", true),
        ]}),
        json!({"id": "u2", "role": "user", "createdAt": 4, "replyTo": ["p1"], "content": [{"type": "text", "text": "Thanks"}]}),
    ];
    let mut thread = Thread::default();
    thread.set_message_user(true);
    thread.load(&session);
    let pieces = thread.pieces(&state());
    let shown: Vec<(String, Vec<String>)> = pieces
        .iter()
        .map(|p| (p.id.clone(), p.parts.iter().map(|part| part.id().to_owned()).collect()))
        .collect();
    assert_eq!(shown, vec![("u1".to_owned(), vec!["t0@u1".to_owned()]), ("a1".to_owned(), vec!["r0@a1".to_owned(), "p1".to_owned()])]);
    assert!(matches!(
        &pieces[1].parts[1],
        MessagePart::Tool { call: zeron_proto::ToolCall::Unknown { input: Some(input), .. }, .. } if input["text"] == "Started the audit."
    ));
    let threads = thread.chat_threads().unwrap();
    let summary: Vec<(String, Vec<(String, String, bool)>)> = threads
        .iter()
        .map(|t| (t.root_id.clone(), t.entries.iter().map(|e| (e.id.clone(), e.kind.clone(), e.waiting)).collect()))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("u1".into(), vec![("p2".into(), "reply".into(), false)]),
            ("p1".into(), vec![("q1".into(), "question".into(), true), ("u2".into(), "reply".into(), false)]),
        ]
    );
    assert_eq!(threads[0].root.as_ref().map(|r| (r.text.as_str(), r.from_user)), Some(("Status?", true)));

    let mut plain = Thread::default();
    plain.load(&session);
    assert!(plain.chat_threads().is_none());
    assert!(plain.pieces(&state()).iter().any(|p| p.parts.iter().any(|part| part.id() == "t0@a1")));
}

fn ids(thread: &Thread) -> Vec<String> {
    thread.pieces(&state()).into_iter().map(|p| p.id).collect()
}

fn body(piece: &Piece) -> String {
    piece
        .parts
        .iter()
        .filter_map(|p| match p {
            MessagePart::Text { text, .. } | MessagePart::Reasoning { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("|")
}

#[test]
fn a_loaded_session_shows_what_the_person_sees() {
    let mut thread = Thread::default();
    thread.load(&[
        json!({"id": "context-u1", "role": "user", "visibility": "llm_only", "content": [{"type": "text", "text": "<system-reminder>x</system-reminder>"}]}),
        text("u1", "user", "hello"),
        json!({"id": "a1", "role": "assistant", "createdAt": 11, "content": [
            {"type": "thinking", "thinking": "hm"},
            {"type": "tool_use", "id": "t1", "name": "Execute", "input": {"command": "ls"}},
        ]}),
        json!({"id": "r1", "role": "tool", "createdAt": 12, "content": [
            {"type": "tool_result", "toolUseId": "t1", "content": "a.txt\n[Process exited with code 3]", "isError": true},
        ]}),
        text("a2", "assistant", "done"),
    ]);
    let pieces = thread.pieces(&state());
    assert_eq!(pieces.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["u1", "a1", "a2"]);
    assert!(pieces[0].user && !pieces[1].user);
    match &pieces[1].parts[1] {
        MessagePart::Tool { id, resolved, is_error, output, exit_code, .. } => {
            assert_eq!(id, "t1");
            assert!(*resolved && *is_error);
            assert_eq!(output.as_deref(), Some("a.txt"));
            assert_eq!(*exit_code, Some(3));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn model_only_blocks_leave_a_prompt_and_an_empty_one_shows_nothing() {
    let mut thread = Thread::default();
    thread.load(&[
        text("u1", "user", "<system-reminder>x</system-reminder>\nreal words"),
        text("u2", "user", "<system-reminder>only this</system-reminder>"),
    ]);
    let pieces = thread.pieces(&state());
    assert_eq!(pieces.len(), 1);
    assert_eq!(body(&pieces[0]), "real words");
}

#[test]
fn a_saved_message_takes_the_place_of_what_streamed() {
    let mut thread = Thread::default();
    thread.upsert(&text("u1", "user", "hi"));
    thread.text_delta("a1", "Hel");
    thread.text_delta("a1", "lo wrold");
    thread.upsert(&text("u2", "user", "later"));
    assert_eq!(body(&thread.pieces(&state())[1]), "Hello wrold");
    // The rewrite lands in place, not after what came since.
    thread.upsert(&text("a1", "assistant", "Hello world"));
    let pieces = thread.pieces(&state());
    assert_eq!(pieces.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["u1", "a1", "u2"]);
    assert_eq!(body(&pieces[1]), "Hello world");
}

#[test]
fn thinking_streams_by_block_and_a_retraction_takes_the_message_out() {
    let mut thread = Thread::default();
    thread.thinking_delta("a1", 0, "first ");
    thread.thinking_delta("a1", 0, "thought");
    thread.thinking_delta("a1", 5, "second");
    thread.text_delta("a1", "text");
    assert_eq!(body(&thread.pieces(&state())[0]), "first thought|second|text");
    // Droid's block 5 is the message's second thought, as its saved
    // message will name it.
    assert!(thread.pieces(&state())[0].parts.iter().any(|p| p.id() == "r1@a1"));
    thread.retract("a1");
    assert!(thread.pieces(&state()).is_empty());
}

#[test]
fn a_lead_spawn_is_in_the_transcript_from_its_call() {
    // The roster's in-flight "New agent" row (`aLo`) reads the lead's
    // unresolved `SpawnAgent` part, so it must be there from `tool_call`,
    // as Factory's spawn list has it from `TOOL_CALL` (R:100368-100410).
    let mut thread = Thread::default();
    thread.upsert(&text("u1", "user", "split the work"));
    thread.tool_call(&json!({"id": "t1", "name": "SpawnAgent", "input": {"title": "Scout"}}));
    let pieces = thread.pieces(&state());
    let spawn = pieces.iter().flat_map(|p| &p.parts).find_map(|p| match p {
        MessagePart::Tool { id, call: zeron_proto::ToolCall::Unknown { name, input }, resolved, .. } if id == "t1" => {
            Some((name.clone(), input.clone(), *resolved))
        }
        _ => None,
    });
    assert_eq!(spawn, Some(("SpawnAgent".into(), Some(json!({"title": "Scout"})), false)));
}

#[test]
fn a_stop_after_a_tool_ran_marks_the_reply_that_called_it() {
    let mut thread = Thread::default();
    thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
        {"type": "text", "text": "Reading."},
        {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a.rs"}},
    ]}));
    thread.upsert(&json!({"id": "r1", "role": "tool", "content": [
        {"type": "tool_result", "toolUseId": "t1", "content": "ok"},
    ]}));
    thread.turn_completed("cancelled");
    assert_eq!(thread.stopped_at(), Some("a1"));
}

#[test]
fn a_streaming_call_shows_on_the_reply_or_its_own_stand_in() {
    let mut thread = Thread::default();
    thread.upsert(&text("u1", "user", "go"));
    // No reply to hold it: a stand-in opens, as the app's pending message.
    thread.tool_call(&json!({"id": "t1", "name": "Read", "input": {"file_path": "a"}}));
    assert_eq!(ids(&thread), ["u1", "pending-assistant-t1"]);
    // The next streamed call joins it.
    thread.tool_call(&json!({"id": "t2", "name": "Read", "input": {"file_path": "b"}}));
    assert_eq!(thread.pieces(&state())[1].parts.len(), 2);
    // The saved reply replaces it, and a result that came first still lands.
    thread.result(&json!({"toolUseId": "t1", "content": "x"}));
    thread.upsert(&json!({"id": "a1", "role": "assistant", "createdAt": 20, "content": [
        {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a"}},
        {"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "b"}},
    ]}));
    assert_eq!(ids(&thread), ["u1", "a1"]);
    let pieces = thread.pieces(&state());
    assert!(matches!(&pieces[1].parts[0], MessagePart::Tool { resolved: true, .. }));
    assert!(matches!(&pieces[1].parts[1], MessagePart::Tool { resolved: false, .. }));
    // A later call goes on the reply that's now last.
    thread.tool_call(&json!({"id": "t3", "name": "Read", "input": {"file_path": "c"}}));
    assert_eq!(thread.pieces(&state())[1].parts.len(), 3);
}

#[test]
fn a_question_tool_has_no_card() {
    let mut thread = Thread::default();
    thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
        {"type": "tool_use", "id": "t1", "name": "AskUser", "input": {}},
    ]}));
    assert!(thread.pieces(&state()).is_empty());
}

/// B21 (R28/R29 B2): a call that waits on the person (here a mission
/// proposal) is saved with Droid's placeholder result. Loaded, it still
/// waits; answered after the load, it shows the result that comes.
#[test]
fn a_call_answered_after_the_load_waits_until_its_result_comes() {
    let mut thread = Thread::default();
    thread.load(&[
        text("u1", "user", "PROPOSE_MISSION"),
        json!({"id": "a1", "role": "assistant", "createdAt": 11, "content": [
            {"type": "tool_use", "id": "t1", "name": "ProposeMission", "input": {"title": "Rollout", "proposal": "# Rollout"}},
        ]}),
        json!({"id": "r1", "role": "tool", "createdAt": 12, "content": [
            {"type": "tool_result", "toolUseId": "t1", "content": TOOL_RESULT_PENDING},
        ]}),
    ]);
    let card = |thread: &Thread| {
        let pieces = thread.pieces(&state());
        match pieces.iter().flat_map(|p| &p.parts).find(|p| p.id() == "t1") {
            Some(MessagePart::Tool { resolved, .. }) => *resolved,
            other => panic!("{other:?}"),
        }
    };
    assert!(!card(&thread), "the loaded proposal still waits");
    assert_eq!(thread.call("t1").map(|c| c.result), Some(None));
    let accepted = r#"{"accepted":true,"missionDir":"m"}"#;
    thread.result(&json!({"toolUseId": "t1", "content": accepted, "isError": false}));
    // The part keeps no output (`fold_event_into_parts`); the card reads
    // the result with the call (`ReadReviewInput`, `Thread::call`).
    assert!(card(&thread), "the answered proposal no longer waits");
    assert_eq!(thread.call("t1").and_then(|c| c.result), Some((false, Some(accepted.to_owned()))));
}

#[test]
fn an_answered_question_shows_from_its_result_live_and_after_a_reopen() {
    let call = json!({"id": "a1", "role": "assistant", "createdAt": 1, "content": [
        {"type": "tool_use", "id": "t1", "name": "AskUser", "input": {"questionnaire": "1. [question] Which db?\n[option] pg\n[option] sqlite"}},
    ]});
    let answered = json!({"id": "r1", "role": "tool", "createdAt": 2, "content": [
        {"type": "tool_result", "toolUseId": "t1", "content": "1. [question] Which db?\n[answer] pg\n\n2. [question] Why\nso?\n[answer] speed\nand size"},
    ]});
    let card = |thread: &Thread| match &thread.pieces(&state())[..] {
        [piece] => piece.parts.clone(),
        other => panic!("{other:?}"),
    };
    let expected = vec![MessagePart::Input {
        id: "ask@t1".into(),
        request_id: "t1".into(),
        questions: vec![
            UserInputQuestion {
                id: "1".into(),
                header: String::new(),
                question: "Which db?".into(),
                options: vec![],
                multi_select: false,
                prefill: None,
                multiline: false,
                note: None,
            },
            UserInputQuestion {
                id: "2".into(),
                header: String::new(),
                question: "Why\nso?".into(),
                options: vec![],
                multi_select: false,
                prefill: None,
                multiline: false,
                note: None,
            },
        ],
        resolved: true,
        answers: Some(vec![
            UserInputAnswer { question_id: "1".into(), labels: vec!["pg".into()] },
            UserInputAnswer { question_id: "2".into(), labels: vec!["speed\nand size".into()] },
        ]),
    }];
    // Live: the call, then its result.
    let mut live = Thread::default();
    live.upsert(&call);
    assert!(live.pieces(&state()).is_empty(), "a waiting question is the run's card");
    live.upsert(&answered);
    assert_eq!(card(&live), expected);
    // Reopened: both from `load_session`.
    let mut reopened = Thread::default();
    reopened.load(&[call.clone(), answered]);
    assert_eq!(card(&reopened), expected);
    // Dismissed: Droid saves an error result.
    let mut dismissed = Thread::default();
    dismissed.load(&[call, json!({"id": "r1", "role": "tool", "content": [
        {"type": "tool_result", "toolUseId": "t1", "isError": true, "content": "User cancelled AskUser"},
    ]})]);
    assert_eq!(
        card(&dismissed),
        [MessagePart::Error { id: "ask@t1".into(), message: "User cancelled AskUser".into() }]
    );
}

#[test]
fn a_compaction_hides_its_anchor_and_earlier_messages() {
    let mut thread = Thread::default();
    thread.load(&[
        text("u1", "user", "one"),
        text("a1", "assistant", "two"),
        text("u2", "user", "three"),
        text("a2", "assistant", "four"),
    ]);
    thread.set_cutoff(Some("a1".into()));
    assert_eq!(ids(&thread), ["u2", "a2"]);
    // Anchor at the last message hides everything without panicking.
    thread.set_cutoff(Some("a2".into()));
    assert!(ids(&thread).is_empty());
    // One the history no longer has fails open.
    thread.set_cutoff(Some("gone".into()));
    assert_eq!(ids(&thread).len(), 4);
}

#[test]
fn a_running_tool_shows_its_output_so_far() {
    let mut thread = Thread::default();
    thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
        {"type": "tool_use", "id": "t1", "name": "Task", "input": {"description": "look"}},
    ]}));
    let mut state = state();
    state.tools.push(ToolActivity {
        tool_use_id: "t1".into(),
        name: "Task".into(),
        phase: "executing".into(),
        input: Value::Null,
        call: None,
        unsaved: false,
        output: None,
        exit_code: None,
        steps: vec![ToolStep { kind: "tool_call".into(), tool_name: Some("Read".into()), text: "a.rs".into() }],
    });
    match &thread.pieces(&state)[0].parts[0] {
        MessagePart::Tool { output, .. } => assert_eq!(output.as_deref(), Some("[tool] Read a.rs")),
        other => panic!("{other:?}"),
    }
}

fn hook(id: &str, tool: Option<&str>) -> HookExecution {
    HookExecution {
        hook_id: id.into(),
        event_name: "PreToolUse".into(),
        matcher: Some("Execute".into()),
        commands: vec!["./a.sh".into(), "./b.sh".into()],
        tool_call_id: tool.map(Into::into),
        parent_id: None,
        status: "completed".into(),
        prevented_action: false,
        results: vec![
            json!({"exitCode": 0, "stdout": "fine", "stderr": ""}),
            json!({"exitCode": 2, "stdout": "", "stderr": "blocked rm -rf"}),
        ],
    }
}

#[test]
fn a_hook_row_follows_its_call_worded_as_the_tui() {
    let mut thread = Thread::default();
    thread.upsert(&json!({"id": "a1", "role": "assistant", "content": [
        {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a"}},
        {"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "b"}},
    ]}));
    let mut state = state();
    state.hooks = vec![hook("h1", Some("t1"))];
    let pieces = thread.pieces(&state);
    let order: Vec<&str> = pieces[0].parts.iter().map(|p| p.id()).collect();
    assert_eq!(order, ["t1", "hook-h1", "t2"]);
    match &pieces[0].parts[1] {
        MessagePart::Tool { call: ToolCall::Unknown { name, input }, is_error, output, resolved, .. } => {
            assert_eq!(name, "Hooks");
            assert_eq!(
                input.as_ref().and_then(|i| i.as_str()),
                Some("PreToolUse → Execute · 2 hooks · 1 completed, 1 failed")
            );
            assert!(*is_error && *resolved);
            assert_eq!(output.as_deref(), Some("blocked rm -rf"), "only the failure's output");
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_saved_hook_shows_after_a_reopen_and_is_not_the_persons_message() {
    let mut thread = Thread::default();
    thread.load(&[json!({
        "id": "h1", "role": "user", "visibility": "user_only", "createdAt": 5, "content": [],
        "hookEventName": "SessionStart", "hookMatcher": "startup",
        "hookCommands": [{"type": "command", "command": "./start.sh"}],
        "hookStatus": "completed",
        "hookResults": [{"exitCode": 0, "stdout": "ok"}],
    })]);
    let pieces = thread.pieces(&state());
    assert!(!pieces[0].user);
    assert_eq!(pieces[0].parts[0].id(), "hook-h1");
}

#[test]
fn a_message_from_another_session_names_its_sender() {
    let mut thread = Thread::default();
    let mut report = text("m1", "user", "Coffee.");
    report["sender"] = json!({"kind": "agent", "sessionId": "s-agent", "title": "Question Asker"});
    thread.upsert(&report);
    thread.upsert(&text("m2", "user", "Thanks"));
    let pieces = thread.pieces(&state());
    let MessagePart::Text { text: first, .. } = &pieces[0].parts[0] else { panic!("text") };
    let (sender, body) = zeron_proto::agent_messages::agent_message_sender(first).expect("header");
    assert_eq!(body, "Coffee.");
    assert_eq!(
        zeron_proto::droid_session::DroidSender::from_chat_key(&sender.chat_id, &sender.title),
        Some(zeron_proto::droid_session::DroidSender::Agent {
            session_id: "s-agent".into(),
            title: "Question Asker".into()
        })
    );
    let MessagePart::Text { text: plain, .. } = &pieces[1].parts[0] else { panic!("text") };
    assert_eq!(plain, "Thanks");
}

proptest::proptest! {
    #[test]
    fn exclusive_cutoff_hides_anchor_and_prefix(
        count in 1..20usize,
        anchor_idx in proptest::prelude::any::<proptest::sample::Index>(),
    ) {
        let messages: Vec<Value> = (0..count)
            .map(|i| {
                let role = if i % 2 == 0 { "user" } else { "assistant" };
                text(&format!("m{i}"), role, &format!("body {i}"))
            })
            .collect();
        let k = anchor_idx.index(count);
        let mut thread = Thread::default();
        thread.load(&messages);
        thread.set_cutoff(Some(format!("m{k}")));
        let expected: Vec<String> = ((k + 1)..count).map(|i| format!("m{i}")).collect();
        proptest::prop_assert_eq!(ids(&thread), expected);
    }

    #[test]
    fn unresolvable_or_null_cutoff_fails_open(
        count in 0..20usize,
        use_unknown in proptest::bool::ANY,
    ) {
        let messages: Vec<Value> = (0..count)
            .map(|i| {
                let role = if i % 2 == 0 { "user" } else { "assistant" };
                text(&format!("m{i}"), role, &format!("body {i}"))
            })
            .collect();
        let mut thread = Thread::default();
        thread.load(&messages);
        thread.set_cutoff(if use_unknown { Some("unknown-anchor".into()) } else { None });
        let expected: Vec<String> = (0..count).map(|i| format!("m{i}")).collect();
        proptest::prop_assert_eq!(ids(&thread), expected);
    }
}
