//! A Droid review's card in a reply (R27 note b, the user's decision "come
//! out of the fold, as in Factory"): a reply as the chat bridge lays it out
//! (`crate::chat::message`) drawn by ds/transcript with the chat page's
//! review handlers (ui/review_fold_fixture.luau), headless.
//!
//! Factory folds only exploration and connector calls (`Cdo` R:441159,
//! `J1l` R:441255-441308); `ExitSpecMode` and `ProposeMission` are drawn as
//! their card alone (`y1l` R:440190, `I1l` R:440759-440770). Daemon's
//! groups fold every call, so a review's call is a block of its own (H7,
//! `droid_spec::stands_alone`), where it sat; the tools before and after it
//! still group.

use serde_json::json;
use zgx_script::{ScriptHost, Value, testing::TestApp};

/// The reply drawn, laid out compact or not (Settings' compact transcript).
fn transcript_of(entry: &serde_json::Value, compact: bool) -> TestApp {
    // (Compact: built as the host builds it while that setting shows.)
    let build = || crate::chat::message(entry, None).expect("a reply shows");
    let shown = if compact { crate::chat::built_compact(build) } else { build() };
    let path = crate::ui_dir().join("review_fold_fixture.luau");
    let mut app = TestApp::new(move |runtime| {
        let host = ScriptHost::new(runtime, path);
        host.shared("review_fold.messages", Value::List(vec![shown].into()));
        host.shared("review_fold.compact", Value::Bool(compact));
        host
    });
    app.ui.scene.borrow_mut().resize(900., 1400.);
    app.frames(40);
    assert_eq!(app.error(), None, "{}", app.tree());
    app
}

fn exec(id: &str) -> serde_json::Value {
    json!({ "kind": "tool", "id": id, "resolved": true, "isError": false, "call": { "kind": "exec", "command": "ls" } })
}

/// A settled reply: words, a command, the review's call (`name`, answered
/// with `output`), a command, and the words it ends on.
fn reply(name: &str, output: &str) -> serde_json::Value {
    json!({ "id": "a1", "role": "assistant", "status": "complete", "createdAt": 0, "durationMs": 4000, "parts": [
        { "kind": "text", "id": "t1", "text": "Writing the spec." },
        exec("x1"),
        { "kind": "tool", "id": "s1", "resolved": true, "isError": false, "output": output,
          "call": { "kind": "unknown", "name": name } },
        exec("x2"),
        { "kind": "text", "id": "t2", "text": "DONE" },
    ]})
}

/// The kind and id of each block in `field` of the reply as laid out.
fn kinds(message: &Value, field: &str) -> Vec<(String, String)> {
    let text = |v: &Value, k: &str| match v.field(k) {
        Some(Value::Str(s)) => s.to_string(),
        _ => String::new(),
    };
    message.field(field).map(|b| b.list().iter().map(|b| (text(b, "id"), text(b, "kind"))).collect()).unwrap_or_default()
}

/// While the review waits (the turn still under way, the call its tail), the
/// work before it is a group that is no longer the one being written; the
/// card is the reply's tail. Never a "card" for any other call.
#[test]
fn a_waiting_reviews_call_is_the_replys_tail_not_its_groups() {
    let entry = json!({ "id": "a1", "role": "assistant", "status": "streaming", "createdAt": 0, "parts": [
        exec("x1"),
        { "kind": "tool", "id": "s1", "resolved": false, "call": { "kind": "unknown", "name": "ExitSpecMode" } },
    ]});
    let shown = crate::chat::built_whole(|| crate::chat::message(&entry, None)).expect("a reply shows");
    assert_eq!(kinds(&shown, "blocks"), [("g:x1".into(), "tools".into()), ("c:s1".into(), "card".into())]);
    let group = &shown.field("blocks").unwrap().list()[0];
    assert!(matches!(group.field("live"), Some(Value::Bool(false))), "the group before a waiting card is not live");
    let card = &shown.field("blocks").unwrap().list()[1];
    let row = &card.field("tools").unwrap().list()[0];
    assert!(row.field("droid_review").is_some(), "the card's row carries its review");

    // Another tool by an unknown name still groups.
    let other = json!({ "id": "a2", "role": "assistant", "status": "complete", "createdAt": 0, "parts": [
        exec("x1"),
        { "kind": "tool", "id": "o1", "resolved": true, "call": { "kind": "unknown", "name": "Skill" } },
    ]});
    let shown = crate::chat::message(&other, None).expect("a reply shows");
    assert_eq!(kinds(&shown, "blocks"), [("g:x1".into(), "tools".into())]);

    // Compact with no work but the review: no fold at all.
    let only = json!({ "id": "a3", "role": "assistant", "status": "complete", "createdAt": 0, "parts": [
        { "kind": "tool", "id": "s1", "resolved": true, "output": "{\"approved\":true}", "call": { "kind": "unknown", "name": "ExitSpecMode" } },
        { "kind": "text", "id": "t1", "text": "DONE" },
    ]});
    let shown = crate::chat::message(&only, None).expect("a reply shows");
    assert!(shown.field("compact").is_none(), "no work to fold");
    assert_eq!(kinds(&shown, "blocks"), [("c:s1".into(), "card".into()), ("t1".into(), "text".into())]);
}

#[test]
fn a_review_card_stands_outside_the_tool_fold_in_both_layouts() {
    for (name, output, card) in [
        ("ExitSpecMode", r#"{"approved":true}"#, "review-card-s1"),
        ("ProposeMission", r#"{"accepted":true}"#, "review-row-s1"),
    ] {
        let entry = reply(name, output);

        // Full layout: the card between the two commands' groups, each its
        // own "Ran 1 command", folded; the card shown.
        let mut app = transcript_of(&entry, false);
        let tree = app.tree();
        assert!(app.find(card).is_some(), "{name}: the card is folded away:\n{tree}");
        assert_eq!(tree.matches("Ran 1 command").count(), 2, "{name}: a group before the card and one after:\n{tree}");
        let y = |app: &mut TestApp, target: &str| app.bounds(target).y;
        let (words, at, done) = (y(&mut app, "\"Writing the spec.\""), y(&mut app, card), y(&mut app, "\"DONE\""));
        assert!(words < at && at < done, "{name}: the card where its call sat: {words} {at} {done}\n{tree}");

        // Compact: the work before the card and after it each fold into a
        // group of their own; the card between them, shown; "Worked for"
        // over the reply.
        let mut app = transcript_of(&entry, true);
        let tree = app.tree();
        assert!(app.find(card).is_some(), "{name}: the card is folded away (compact):\n{tree}");
        assert!(!tree.contains("\"Writing the spec.\""), "{name}: the work's words are folded:\n{tree}");
        assert!(tree.contains("Ran 1 command") && tree.contains("Worked for 4s"), "{name}: two folds:\n{tree}");
        let (at, done) = (y(&mut app, card), y(&mut app, "\"DONE\""));
        let worked = y(&mut app, "\"Worked for 4s\"");
        assert!(at < worked && worked < done, "{name}: card, then the work after it, then the reply: {at} {worked} {done}\n{tree}");
    }
}

#[test]
fn a_lead_agent_fold_stays_open_outside_compact_work_groups() {
    let entry = json!({ "id": "a1", "role": "assistant", "status": "complete", "createdAt": 0, "durationMs": 4000, "parts": [
        exec("x1"),
        { "kind": "tool", "id": "s1", "resolved": true, "isError": false,
          "call": { "kind": "unknown", "name": "SpawnAgent", "input": { "title": "Asker" } } },
        exec("x2"),
        { "kind": "text", "id": "t2", "text": "DONE" },
    ]});
    let mut app = transcript_of(&entry, true);
    let tree = app.tree();
    assert!(tree.contains("Started 1 agent"), "lead agent fold is hidden in compact mode:\n{tree}");
    assert!(tree.contains("New agent") && tree.contains("Asker"), "open agent fold row is hidden:\n{tree}");
    assert!(tree.contains("Ran 1 command") && tree.contains("Worked for 4s"), "work before and after split:\n{tree}");
    let y = |app: &mut TestApp, target: &str| app.bounds(target).y;
    let before = y(&mut app, "\"Ran 1 command\"");
    let fold = y(&mut app, "\"Started 1 agent\"");
    let after = y(&mut app, "\"Worked for 4s\"");
    let done = y(&mut app, "\"DONE\"");
    assert!(before < fold && fold < after && after < done, "expected work < agent fold < work < reply: {before} {fold} {after} {done}\n{tree}");
}
