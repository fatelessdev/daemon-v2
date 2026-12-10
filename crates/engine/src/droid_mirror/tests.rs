use super::{plan::Op, *};
use zeron_doc::{MessagePart, MessageRole, MessageStatus, SegmentWriter, SessionDoc, SessionMessageEntry};
use zeron_harness::droid::thread::Piece;
use zeron_proto::{ToolCall, UserInputAnswer, UserInputQuestion};

fn text(id: &str, body: &str) -> MessagePart {
    MessagePart::Text { id: id.into(), text: body.into() }
}

fn piece(id: &str, user: bool, at: i64, parts: Vec<MessagePart>) -> Piece {
    Piece { id: id.into(), user, created_at: at, updated_at: at, parts }
}

fn view(pieces: Vec<Piece>, working: bool) -> ThreadView {
    ThreadView { pieces, working, loaded: true, stopped_at: None, asked: Vec::new(), subagents: Vec::new() }
}

fn entry(id: &str, role: MessageRole, at: i64, parts: Vec<MessagePart>) -> SessionMessageEntry {
    SessionMessageEntry {
        id: id.into(),
        role,
        parts,
        created_at: at,
        device_id: "host".into(),
        status: Some(MessageStatus::Complete),
        continuation_of: None,
        duration_ms: None,
    }
}

fn tool(id: &str, call: ToolCall, resolved: bool) -> MessagePart {
    MessagePart::Tool {
        id: id.into(),
        call,
        is_error: false,
        resolved,
        output: resolved.then(|| "ok".to_owned()),
        diff: None,
        preview_paths: Vec::new(),
        output_ref: None,
        output_bytes: None,
        diff_ref: None,
        diff_stats: None,
        subagent_ref: None,
        subagent_status: None,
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

fn read(id: &str, resolved: bool) -> MessagePart {
    tool(id, ToolCall::ReadFile { path: "a.rs".into() }, resolved)
}

fn spawn(id: &str) -> MessagePart {
    tool(id, ToolCall::Unknown { name: "Agent: look".into(), input: None }, false)
}

fn card(id: &str, request: &str, question: &str) -> MessagePart {
    MessagePart::Input {
        id: id.into(),
        request_id: request.into(),
        questions: vec![UserInputQuestion {
            id: "1".into(),
            header: String::new(),
            question: question.into(),
            options: vec![],
            multi_select: false,
            prefill: None,
            multiline: false,
            note: None,
        }],
        resolved: true,
        answers: Some(vec![UserInputAnswer { question_id: "1".into(), labels: vec!["sqlite".into()] }]),
    }
}

fn doc_with(entries: &[SessionMessageEntry]) -> SessionDoc {
    let doc = SessionDoc::init("chat").unwrap();
    for entry in entries {
        doc.push_message(entry).unwrap();
    }
    doc
}

/// Plan against `doc`, write the plan, and plan again: what was written
/// needs nothing more.
fn step(doc: &SessionDoc, view: &ThreadView, run_live: bool) -> Plan {
    let first = plan(view, &doc.read_entries_shared().unwrap(), run_live, "host");
    for op in &first.ops {
        apply(doc, op).unwrap();
    }
    let again = plan(view, &doc.read_entries_shared().unwrap(), run_live, "host");
    assert!(again.ops.is_empty(), "planning its own output wrote again: {:?}", again.ops);
    first
}

fn ids(doc: &SessionDoc) -> Vec<String> {
    doc.read_entries().unwrap().into_iter().map(|e| e.id).collect()
}

fn get(doc: &SessionDoc, id: &str) -> SessionMessageEntry {
    doc.read_entries().unwrap().into_iter().find(|e| e.id == id).unwrap()
}

fn part_ids(entry: &SessionMessageEntry) -> Vec<&str> {
    entry.parts.iter().map(MessagePart::id).collect()
}

const DAY: i64 = 24 * 60 * 60;

fn tracked(chats: &[(&str, Option<&str>, i64)]) -> HashMap<String, Tracked> {
    chats
        .iter()
        .map(|(chat, session, active_at)| {
            ((*chat).to_owned(), Tracked { session: session.map(str::to_owned), active_at: *active_at })
        })
        .collect()
}

fn stamps(of: &[(&str, i64)]) -> HashMap<String, i64> {
    of.iter().map(|(id, at)| ((*id).to_owned(), *at)).collect()
}

#[test]
fn chats_that_moved_lately_or_since_caught_up_are_looked_at() {
    let now = 100 * DAY;
    let chats = tracked(&[
        ("fresh", Some("s-fresh"), 0),
        // Its row moved lately, but Droid's listing says its session didn't.
        ("old", Some("s-old"), now),
        ("unstarted", None, now),
        ("caught", Some("s-caught"), 0),
        ("moved", Some("s-moved"), 0),
        ("unlisted", Some("s-gone"), now),
    ]);
    let moved = stamps(&[
        ("s-fresh", now - DAY),
        ("s-old", now - 8 * DAY),
        ("s-caught", now - 3 * DAY),
        ("s-moved", now - 2 * DAY),
    ]);
    // `moved` was caught up in the very second its session last moved.
    let caught_up = stamps(&[("caught", now - 2 * DAY), ("moved", now - 2 * DAY)]);
    assert_eq!(to_catch_up(&chats, Some(&moved), &caught_up, now), ["fresh", "moved"], "most recent first");
    // Without the listing, the chats' own rows say which were active.
    assert_eq!(to_catch_up(&chats, None, &caught_up, now), ["unlisted", "old"]);
    // The listing reaches back seven days, or to the oldest catch-up.
    assert_eq!(listing_reach(&HashMap::new(), now), now - 7 * DAY);
    assert_eq!(listing_reach(&stamps(&[("a", now - 9 * DAY), ("b", now)]), now), now - 9 * DAY);
}

/// The stamps file read back: a missing or corrupt file is no stamps, and
/// a stamp ahead of the clock (it went back since) is dropped, so its chat
/// falls back to the seven-day rule.
#[test]
fn stamps_read_back_without_trusting_a_bad_file_or_the_future() {
    let dir = tempfile::tempdir().unwrap();
    let file = stamps_file(dir.path());
    let now = 100 * DAY;
    assert!(read_stamps(&file, now).is_empty(), "no file yet");
    std::fs::write(&file, b"{ not json").unwrap();
    assert!(read_stamps(&file, now).is_empty(), "a corrupt file");
    std::fs::write(&file, br#"["a", 1]"#).unwrap();
    assert!(read_stamps(&file, now).is_empty(), "the wrong shape");
    let saved = stamps(&[("past", now - DAY), ("now", now), ("ahead", now + 1)]);
    crate::runner::write_private_atomic(&file, &serde_json::to_vec(&saved).unwrap()).unwrap();
    assert_eq!(read_stamps(&file, now), stamps(&[("past", now - DAY), ("now", now)]));
    // A copy caught up in a second reads as moved by anything that second.
    assert_eq!(stamp_for(now), now - 1);
}

/// What a restart loads: only the chats whose session moved since their
/// copy was caught up (stamps from disk), plus never-caught-up ones that
/// moved in the last seven days; an unchanged chat loads nothing.
#[test]
fn a_restart_loads_only_the_chats_that_moved_while_it_was_off() {
    let dir = tempfile::tempdir().unwrap();
    let file = stamps_file(dir.path());
    let now = 100 * DAY;
    let off_at = now - 3600;
    // Before the stop: three copies caught up.
    let saved = stamps(&[("quiet", stamp_for(off_at - 60)), ("worked", stamp_for(off_at - 60)), ("old", stamp_for(off_at - 60))]);
    crate::runner::write_private_atomic(&file, &serde_json::to_vec(&saved).unwrap()).unwrap();
    let caught_up = read_stamps(&file, now);
    let chats = tracked(&[
        ("quiet", Some("s-quiet"), now),
        ("worked", Some("s-worked"), now),
        ("old", Some("s-old"), now),
        ("new", Some("s-new"), now),
    ]);
    // Droid's listing: `worked` moved while the engine was off (an
    // automation), `quiet` didn't, `new` was never caught up and moved
    // a day ago, `old` isn't listed back that far.
    let moved = stamps(&[("s-quiet", off_at - 120), ("s-worked", off_at + 600), ("s-new", now - DAY)]);
    assert!(listing_reach(&caught_up, now) <= off_at - 120, "the listing reaches back past every stamp");
    assert_eq!(to_catch_up(&chats, Some(&moved), &caught_up, now), ["worked", "new"]);
}

/// Stamps of chats no longer mirrored go, and so does the stamp of a chat
/// now on another session; a chat first seen keeps the stamp read back.
#[test]
fn stamps_of_chats_gone_or_moved_to_another_session_are_dropped() {
    let known = tracked(&[("kept", Some("s1"), 0), ("moved", Some("s2"), 0), ("gone", Some("s3"), 0)]);
    let wanted = tracked(&[("kept", Some("s1"), 0), ("moved", Some("s2b"), 0), ("first", Some("s4"), 0)]);
    let mut caught_up = stamps(&[("kept", 1), ("moved", 1), ("gone", 1), ("first", 1)]);
    assert!(forget_stamps(&mut caught_up, &known, &wanted));
    assert_eq!(caught_up, stamps(&[("kept", 1), ("first", 1)]));
    assert!(!forget_stamps(&mut caught_up, &wanted, &wanted), "nothing changed, nothing to write");
    // The engine's first look at its chats (nothing known yet) keeps every
    // stamp of a chat still there.
    let mut read_back = stamps(&[("kept", 1), ("gone", 1)]);
    assert!(forget_stamps(&mut read_back, &HashMap::new(), &wanted));
    assert_eq!(read_back, stamps(&[("kept", 1)]));
}

/// A broadcast that Droid is at work, or a nudge, starts a keeper for a
/// chat that has none; anything heard pokes one that runs; an idle
/// broadcast for a chat without one does nothing.
#[test]
fn a_broadcast_finds_its_chat_and_work_wakes_it() {
    let chats = tracked(&[("a", Some("s-a"), 0), ("b", None, 0)]);
    assert_eq!(chat_on(&chats, "s-a").map(String::as_str), Some("a"));
    assert_eq!(chat_on(&chats, "s-subagent"), None, "a session no chat is on");
    assert!(wakes("streaming_assistant_message") && wakes("executing_tool") && wakes("waiting_for_tool_confirmation"));
    assert!(!wakes("idle"));
}

#[test]
fn a_keeper_lets_go_only_once_nothing_is_left() {
    let quiet = view(vec![], false);
    let nothing = Plan::default();
    assert!(caught_up(&quiet, &nothing, false, false));
    assert!(!caught_up(&view(vec![], true), &nothing, false, false), "Droid works");
    assert!(!caught_up(&quiet, &nothing, true, false), "a run drives the chat");
    assert!(!caught_up(&quiet, &nothing, false, true), "a stop paused messages");
    let mut asked = quiet.clone();
    asked.asked.push(("ask-1".into(), Vec::new()));
    assert!(!caught_up(&asked, &nothing, false, false), "a question waits on the person");
    let mut unloaded = quiet.clone();
    unloaded.loaded = false;
    assert!(!caught_up(&unloaded, &nothing, false, false), "not loaded yet");
    assert!(!caught_up(&quiet, &Plan { ops: Vec::new(), waiting: true }, false, false), "something waits for the run");
    let lacking = Plan { ops: vec![Op::Status { id: "droid-msg:a1".into(), status: MessageStatus::Complete }], waiting: false };
    assert!(!caught_up(&quiet, &lacking, false, false), "the doc lacks something");
}

/// A run parked between turns doesn't hold the copy open: once its turn
/// has ended the keeper is caught up as with no run at all, while a run
/// in a turn still holds it. A parked run still writes a turn Droid works
/// on (a wake it takes), so what its doc keeps waits for it then.
#[test]
fn a_parked_run_lets_the_keeper_go_and_one_in_a_turn_does_not() {
    // The turn the run drove: its chip in the run's entry, the reply copied.
    let doc = doc_with(&[
        entry("u1", MessageRole::User, 5, vec![text("t0", "go")]),
        entry("seg", MessageRole::Assistant, 7, vec![spawn("task")]),
    ]);
    let ended = vec![
        piece("u1", true, 5, vec![text("t0@u1", "go")]),
        piece("a1", false, 6, vec![text("t0@a1", "spawning"), spawn("task")]),
    ];
    let quiet = view(ended.clone(), false);
    for run in [Run::None, Run::Parked, Run::InTurn] {
        step(&doc, &quiet, run.writes(&quiet));
    }
    let look = |run: Run, view: &ThreadView| {
        let plan = plan(view, &doc.read_entries_shared().unwrap(), run.writes(view), "host");
        (plan.waiting, caught_up(view, &plan, run.in_turn(), false))
    };
    assert_eq!(look(Run::None, &quiet), (false, true));
    assert_eq!(look(Run::Parked, &quiet), (false, true), "a parked run doesn't hold the copy");
    assert_eq!(look(Run::InTurn, &quiet), (false, false), "a run in a turn does");
    // Droid works in the session again (a wake): the parked run takes the
    // turn and writes its chip, so the copy leaves it to the run.
    let mut woke = ended;
    woke.push(piece("a2", false, 9, vec![spawn("task2")]));
    let working = view(woke, true);
    assert_eq!(look(Run::Parked, &working), (true, false));
    assert_eq!(look(Run::InTurn, &working), (true, false));
    assert!(!Run::None.writes(&working));
}

#[test]
fn the_typed_message_is_not_copied_again() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let view = view(vec![piece("u1", true, 6, vec![text("t0@u1", "hi")]), piece("a1", false, 7, vec![text("t0@a1", "hello")])], false);
    step(&doc, &view, false);
    assert_eq!(ids(&doc), ["u1", "droid-msg:a1"]);
    let reply = get(&doc, "droid-msg:a1");
    assert_eq!((reply.role, reply.status, reply.continuation_of), (MessageRole::Assistant, Some(MessageStatus::Complete), None));
    assert_eq!(reply.parts, [text("t0@a1", "hello")]);
}

#[test]
fn messages_from_outside_a_run_are_written() {
    // A message sent from Factory's app: the doc never had it.
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let image = MessagePart::Image { id: "i0@f2".into(), path: String::new(), name: "image-1.png".into(), mime_type: "image/png".into() };
    let view = view(
        vec![
            piece("u1", true, 5, vec![text("t0@u1", "hi")]),
            piece("a1", false, 6, vec![text("t0@a1", "one")]),
            piece("f2", true, 10, vec![text("t0@f2", "from the app"), image]),
            piece("a2", false, 11, vec![read("c1", true)]),
            piece("a3", false, 12, vec![text("t0@a3", "done")]),
        ],
        false,
    );
    step(&doc, &view, false);
    assert_eq!(ids(&doc), ["u1", "droid-msg:a1", "droid-msg:f2", "droid-msg:a2", "droid-msg:a3"]);
    let sent = get(&doc, "droid-msg:f2");
    assert_eq!(sent.role, MessageRole::User);
    assert_eq!(sent.parts, [text("t0@f2", "from the app")], "an image with no file is left out");
    assert_eq!(get(&doc, "droid-msg:a2").continuation_of, None, "a new turn starts a root");
    assert_eq!(get(&doc, "droid-msg:a3").continuation_of.as_deref(), Some("droid-msg:a2"));
}

#[test]
fn a_catch_up_puts_each_reply_after_its_message() {
    let typed = [entry("u1", MessageRole::User, 5, vec![text("t0", "one")]), entry("u2", MessageRole::User, 20, vec![text("t0", "two")])];
    let view = view(
        vec![
            piece("u1", true, 5, vec![text("t0@u1", "one")]),
            piece("a1", false, 6, vec![text("t0@a1", "first")]),
            piece("u2", true, 20, vec![text("t0@u2", "two")]),
            piece("a2", false, 21, vec![text("t0@a2", "second")]),
        ],
        false,
    );
    let doc = doc_with(&typed);
    step(&doc, &view, false);
    assert_eq!(ids(&doc), ["u1", "droid-msg:a1", "u2", "droid-msg:a2"]);
    // While a run is live its writer holds its entry by index: the copies
    // go at the end, and an earlier turn's copy isn't this turn's root.
    let doc = doc_with(&typed);
    step(&doc, &view, true);
    assert_eq!(ids(&doc), ["u1", "u2", "droid-msg:a1", "droid-msg:a2"]);
    assert_eq!(get(&doc, "droid-msg:a2").continuation_of, None);
}

#[test]
fn a_retracted_message_leaves_its_entry_empty() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let u1 = piece("u1", true, 5, vec![text("t0@u1", "hi")]);
    let a1 = piece("a1", false, 6, vec![text("t0@a1", "one")]);
    step(&doc, &view(vec![u1.clone(), a1.clone(), piece("a2", false, 7, vec![text("t0@a2", "parti")])], true), false);
    assert_eq!(get(&doc, "droid-msg:a2").status, Some(MessageStatus::Streaming));
    assert_eq!(get(&doc, "droid-msg:a1").status, Some(MessageStatus::Streaming), "the root shows its turn");
    step(&doc, &view(vec![u1, a1], true), false);
    assert_eq!(ids(&doc), ["u1", "droid-msg:a1", "droid-msg:a2"], "no entry is deleted");
    let retracted = get(&doc, "droid-msg:a2");
    assert!(retracted.parts.is_empty());
    assert_eq!(retracted.status, Some(MessageStatus::Complete));
    assert_eq!(get(&doc, "droid-msg:a1").parts, [text("t0@a1", "one")]);
}

#[test]
fn a_compaction_keeps_what_was_written() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let before = view(
        vec![
            piece("u1", true, 5, vec![text("t0@u1", "hi")]),
            piece("a1", false, 6, vec![text("t0@a1", "one")]),
            piece("a2", false, 7, vec![read("c1", false)]),
        ],
        true,
    );
    step(&doc, &before, false);
    let written = (get(&doc, "droid-msg:a1").parts, get(&doc, "droid-msg:a2").parts);
    // Droid compacted mid-turn: only what's after the boundary shows.
    let after = view(vec![piece("a9", false, 50, vec![text("t0@a9", "carrying on")])], true);
    step(&doc, &after, false);
    assert_eq!((get(&doc, "droid-msg:a1").parts, get(&doc, "droid-msg:a2").parts), written);
    assert_eq!(get(&doc, "droid-msg:a9").continuation_of.as_deref(), Some("droid-msg:a1"));
    assert_eq!(get(&doc, "droid-msg:a1").status, Some(MessageStatus::Streaming));
    assert_eq!(get(&doc, "droid-msg:a2").status, Some(MessageStatus::Complete));
}

#[test]
fn a_stand_in_keeps_its_entry_when_the_reply_is_saved() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let u1 = piece("u1", true, 5, vec![text("t0@u1", "hi")]);
    let stand_in = zeron_harness::droid::thread::stand_in_id("c1");
    step(&doc, &view(vec![u1.clone(), piece(&stand_in, false, 6, vec![read("c1", false)])], true), false);
    let saved = view(vec![u1, piece("a1", false, 6, vec![text("t0@a1", "Looking."), read("c1", true)])], true);
    step(&doc, &saved, false);
    let copy = format!("droid-msg:{stand_in}");
    assert_eq!(ids(&doc), ["u1", copy.as_str()]);
    let held = get(&doc, &copy);
    assert_eq!(part_ids(&held), ["c1", "t0@a1"], "written parts keep their place; new ones follow");
    assert!(matches!(&held.parts[0], MessagePart::Tool { resolved: true, .. }));
}

#[test]
fn what_a_run_wrote_is_not_copied() {
    // The run's chip and its card for the question the session answered.
    let doc = doc_with(&[
        entry("u1", MessageRole::User, 5, vec![text("t0", "go")]),
        entry("seg", MessageRole::Assistant, 7, vec![spawn("task"), card("req-1", "req-1", "Which db?")]),
    ]);
    let mut chip = spawn("task");
    if let MessagePart::Tool { resolved, .. } = &mut chip {
        *resolved = true;
    }
    let pieces = vec![
        piece("u1", true, 5, vec![text("t0@u1", "go")]),
        piece("a1", false, 6, vec![text("t0@a1", "spawning"), chip]),
        piece("a2", false, 8, vec![card("ask@t1", "t1", "Which db?")]),
    ];
    let plan_ = step(&doc, &view(pieces.clone(), false), false);
    assert!(!plan_.waiting);
    assert_eq!(ids(&doc), ["u1", "droid-msg:a1", "seg"], "a2 holds only the run's question");
    assert_eq!(part_ids(&get(&doc, "droid-msg:a1")), ["t0@a1"]);
    // While a run is live, what it writes itself waits for it.
    let mut live = pieces;
    live.push(piece("a3", false, 9, vec![spawn("task2")]));
    let waiting = step(&doc, &view(live, true), true);
    assert!(waiting.waiting);
    assert!(!ids(&doc).contains(&"droid-msg:a3".to_owned()));
}

#[test]
fn a_run_entry_between_starts_a_new_root() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "go")])]);
    let u1 = piece("u1", true, 5, vec![text("t0@u1", "go")]);
    let a1 = piece("a1", false, 6, vec![text("t0@a1", "asking")]);
    step(&doc, &view(vec![u1.clone(), a1.clone()], true), true);
    let mut question = entry("seg", MessageRole::Assistant, 8, vec![card("req-1", "req-1", "Ship it?")]);
    question.status = Some(MessageStatus::Streaming);
    doc.push_message(&question).unwrap();
    step(&doc, &view(vec![u1, a1, piece("a2", false, 9, vec![text("t0@a2", "shipping")])], true), true);
    assert_eq!(ids(&doc), ["u1", "droid-msg:a1", "seg", "droid-msg:a2"]);
    let a2 = get(&doc, "droid-msg:a2");
    assert_eq!((a2.continuation_of, a2.status), (None, Some(MessageStatus::Streaming)));
    assert_eq!(get(&doc, "droid-msg:a1").status, Some(MessageStatus::Complete));
}

#[test]
fn the_root_shows_the_turns_status_and_text_grows_in_place() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let u1 = piece("u1", true, 5, vec![text("t0@u1", "hi")]);
    let a1 = piece("a1", false, 6, vec![read("c1", true)]);
    step(&doc, &view(vec![u1.clone(), a1.clone(), piece("a2", false, 7, vec![text("t0@a2", "one")])], true), false);
    let grown = step(&doc, &view(vec![u1.clone(), a1.clone(), piece("a2", false, 7, vec![text("t0@a2", "one two")])], true), false);
    assert_eq!(grown.ops.len(), 1, "only the live text: {:?}", grown.ops);
    assert_eq!(get(&doc, "droid-msg:a2").parts, [text("t0@a2", "one two")]);
    assert_eq!(get(&doc, "droid-msg:a2").continuation_of.as_deref(), Some("droid-msg:a1"));
    let mut stopped = view(vec![u1, a1, piece("a2", false, 7, vec![text("t0@a2", "one two")])], false);
    stopped.stopped_at = Some("a2".into());
    step(&doc, &stopped, false);
    assert_eq!(get(&doc, "droid-msg:a1").status, Some(MessageStatus::Aborted));
    assert_eq!(get(&doc, "droid-msg:a2").status, Some(MessageStatus::Complete));
    // A later turn doesn't take the stopped turn's mark away.
    stopped.stopped_at = None;
    assert!(plan(&stopped, &doc.read_entries_shared().unwrap(), false, "host").ops.is_empty());
}

#[test]
fn planning_its_own_output_writes_nothing() {
    // Parts the doc reads back differently: an answered question keyed by
    // its request, a running hook flagged as failing, a tool that later
    // drops a field the doc keeps.
    let doc = doc_with(&[entry("u1", MessageRole::User, 5, vec![text("t0", "hi")])]);
    let mut hook = tool("hook-1", ToolCall::Unknown { name: "Hooks".into(), input: Some("PreToolUse · 1 hook".into()) }, false);
    if let MessagePart::Tool { is_error, .. } = &mut hook {
        *is_error = true;
    }
    let mut run = tool("c2", ToolCall::Exec { command: "ls".into() }, true);
    if let MessagePart::Tool { exit_code, output_truncated, output_lines, .. } = &mut run {
        *exit_code = Some(0);
        *output_truncated = true;
        *output_lines = Some(400);
    }
    let parts = vec![
        MessagePart::Reasoning { id: "r0@a1".into(), text: "thinking".into() },
        text("t0@a1", "here"),
        hook,
        run.clone(),
        card("ask@t3", "t3", "Which db?"),
    ];
    let first = view(vec![piece("u1", true, 5, vec![text("t0@u1", "hi")]), piece("a1", false, 6, parts.clone())], false);
    step(&doc, &first, false);
    // The command's card comes back without the fields it had.
    let mut later = parts;
    if let MessagePart::Tool { output_truncated, output_lines, .. } = &mut later[3] {
        *output_truncated = false;
        *output_lines = None;
    }
    let later = view(vec![piece("u1", true, 5, vec![text("t0@u1", "hi")]), piece("a1", false, 6, later)], false);
    assert!(plan(&later, &doc.read_entries_shared().unwrap(), false, "host").ops.is_empty());
    assert_eq!(part_ids(&get(&doc, "droid-msg:a1")), ["r0@a1", "t0@a1", "hook-1", "c2", "t3"]);
}

fn timed(id: &str, user: bool, at: i64, updated_at: i64, parts: Vec<MessagePart>) -> Piece {
    Piece { id: id.into(), user, created_at: at, updated_at, parts }
}

/// A finished turn filled from history says how long it took, on its last
/// copy, by Droid's times: from the person's message to the turn's last
/// activity. A later look with other times changes nothing.
#[test]
fn a_history_fill_stamps_a_finished_turn_with_its_duration() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 1_000, vec![text("t0", "go")])]);
    let pieces = vec![
        timed("u1", true, 1_000, 1_000, vec![text("t0@u1", "go")]),
        timed("a1", false, 2_000, 30_000, vec![read("c1", true)]),
        timed("a2", false, 31_000, 66_000, vec![text("t0@a2", "done")]),
    ];
    let filled = step(&doc, &view(pieces.clone(), false), false);
    assert!(!filled.ops.iter().any(|op| matches!(op, Op::Duration { .. })), "a new entry carries it in itself");
    assert_eq!(get(&doc, "droid-msg:a1").duration_ms, None);
    assert_eq!(get(&doc, "droid-msg:a2").duration_ms, Some(65_000));
    let joined = zeron_doc::join_continuation_entries(doc.read_entries().unwrap());
    assert_eq!(joined.iter().map(|e| (e.id.as_str(), e.duration_ms)).collect::<Vec<_>>(), [("u1", None), ("droid-msg:a1", Some(65_000))]);
    let mut later = pieces;
    later[2].updated_at = 99_000;
    assert!(plan(&view(later, false), &doc.read_entries_shared().unwrap(), false, "host").ops.is_empty(), "a stamp stays");
}

/// A turn followed live has no duration while Droid works on it or a run
/// here writes it; once it ends, its last copy gets one. A turn before a
/// live one is finished, so it has its own.
#[test]
fn a_turn_followed_live_gets_its_duration_when_it_ends() {
    let doc = doc_with(&[entry("u1", MessageRole::User, 1_000, vec![text("t0", "one")])]);
    let first = vec![
        timed("u1", true, 1_000, 1_000, vec![text("t0@u1", "one")]),
        timed("a1", false, 2_000, 5_000, vec![text("t0@a1", "first")]),
    ];
    step(&doc, &view(first.clone(), true), false);
    assert_eq!(get(&doc, "droid-msg:a1").duration_ms, None, "Droid works on it");
    step(&doc, &view(first.clone(), false), true);
    assert_eq!(get(&doc, "droid-msg:a1").duration_ms, None, "a run here writes it");
    let ended = step(&doc, &view(first.clone(), false), false);
    assert_eq!(ended.ops, [Op::Duration { id: "droid-msg:a1".into(), ms: 4_000 }]);
    // A second turn, sent from Factory's app, live.
    let mut second = first;
    second.push(timed("u2", true, 10_000, 10_000, vec![text("t0@u2", "two")]));
    second.push(timed("a2", false, 11_000, 12_000, vec![text("t0@a2", "second")]));
    step(&doc, &view(second.clone(), true), false);
    assert_eq!(get(&doc, "droid-msg:a1").duration_ms, Some(4_000));
    assert_eq!(get(&doc, "droid-msg:a2").duration_ms, None, "the live turn has none");
    step(&doc, &view(second, false), false);
    assert_eq!(get(&doc, "droid-msg:a2").duration_ms, Some(2_000));
}

/// A turn whose run here wrote an entry of its own is left to the run,
/// which stamps that entry as it ends it (`SegmentWriter::finish`).
#[test]
fn a_turn_the_run_stamps_is_left_to_it() {
    let mut seg = entry("seg", MessageRole::Assistant, 1_500, vec![spawn("task")]);
    seg.status = Some(MessageStatus::Streaming);
    let doc = doc_with(&[entry("u1", MessageRole::User, 1_000, vec![text("t0", "go")]), seg]);
    let pieces = vec![
        timed("u1", true, 1_000, 1_000, vec![text("t0@u1", "go")]),
        timed("a1", false, 2_000, 9_000, vec![text("t0@a1", "spawning"), spawn("task")]),
    ];
    step(&doc, &view(pieces.clone(), false), false);
    assert_eq!(ids(&doc), ["u1", "seg", "droid-msg:a1"]);
    assert_eq!(get(&doc, "droid-msg:a1").duration_ms, None, "the run still writes its entry");
    SegmentWriter::resume(&doc, 1, vec![spawn("task")]).finish(&[spawn("task")], MessageStatus::Complete).unwrap();
    assert!(get(&doc, "seg").duration_ms.is_some());
    assert!(plan(&view(pieces, false), &doc.read_entries_shared().unwrap(), false, "host").ops.is_empty());
    assert_eq!(get(&doc, "droid-msg:a1").duration_ms, None);
}

/// Regression test for the `Keeper::mirror` / `SegmentWriter` interleaving:
/// `plan` is computed with `run_live = false` before a live run begins, then
/// `SegmentWriter::begin` appends the streaming entry at index K, and `apply`
/// executes `Op::Insert` before K (`insert_message_before_last`), shifting the
/// streaming entry to K + 1. Subsequent `sync` and `finish` must mutate only
/// the streaming entry, leave the inserted entry untouched, and clear
/// `MessageStatus::Streaming` on the streaming entry.
#[test]
fn mirror_insert_before_live_segment_does_not_corrupt_or_strand_streaming_entry() {
    let doc = doc_with(&[
        entry("u1", MessageRole::User, 1_000, vec![text("t0", "first")]),
        entry("u2", MessageRole::User, 3_000, vec![text("t0", "second")]),
    ]);
    let pieces = vec![
        timed("u1", true, 1_000, 1_000, vec![text("t0@u1", "first")]),
        timed("a1", false, 2_000, 2_500, vec![text("t0@a1", "mirrored reply")]),
        timed("u2", true, 3_000, 3_000, vec![text("t0@u2", "second")]),
    ];

    // 1) Mirror computes plan with run_live = false before the new run starts.
    let stale_plan = plan(&view(pieces, false), &doc.read_entries_shared().unwrap(), false, "host");
    assert!(
        stale_plan.ops.iter().any(|op| matches!(op, Op::Insert { before: Some(b), .. } if b == "u2")),
        "expected mid-list Op::Insert before u2, got: {:?}",
        stale_plan.ops
    );

    // 2) Live run begins streaming at index K (= 2).
    let mut writer = SegmentWriter::begin(&doc, "live-seg", "host", 4_000).unwrap();
    let part1 = vec![text("p0", "streaming ")];
    writer.sync(&part1).unwrap();

    // 3) Mirror applies its stale plan: Op::Insert inserts droid-msg:a1 before u2,
    //    shifting live-seg from index 2 to index 3 (and u2 into index 2).
    for op in &stale_plan.ops {
        apply(&doc, op).unwrap();
    }

    // 4) Live run continues streaming and finishes.
    let part2 = vec![text("p0", "streaming complete")];
    writer.sync(&part2).unwrap();
    writer.finish(&part2, MessageStatus::Complete).unwrap();

    assert_eq!(ids(&doc), ["u1", "droid-msg:a1", "u2", "live-seg"]);

    // Invariant: writer_targets_entry_id_across_shifts
    let live = get(&doc, "live-seg");
    assert_eq!(live.parts, part2);
    assert_eq!(live.status, Some(MessageStatus::Complete));

    // Invariant: unrelated_entries_unmodified_on_shift
    let u2 = get(&doc, "u2");
    assert_eq!(u2.parts, vec![text("t0", "second")]);
    assert_eq!(u2.status, Some(MessageStatus::Complete));
    assert_eq!(u2.duration_ms, None);

    let mirrored = get(&doc, "droid-msg:a1");
    assert_eq!(mirrored.parts, vec![text("t0@a1", "mirrored reply")]);
    assert_eq!(mirrored.status, Some(MessageStatus::Complete));
    assert_eq!(mirrored.duration_ms, Some(1_500));
}

