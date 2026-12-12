use super::*;
use serde_json::json;

fn store() -> Store {
    let mut store = Store::new("s");
    store.loaded(&json!({"settings": {"modelId": "m", "autonomyLevel": "low"}}));
    store
}

#[test]
fn an_unwatched_session_is_kept_while_it_holds_a_paused_message() {
    let registry: Registry = Default::default();
    let watched = |paused: bool, touched: u64| {
        let mut store = store();
        store.state.queued_messages.push(QueuedMessage {
            request_id: "q".into(),
            text: "later".into(),
            image_paths: Vec::new(),
            placement: "end_of_loop".into(),
            paused,
        });
        let (tx, _) = tokio_watch::channel(store.state().clone());
        let (revisions, _) = tokio_watch::channel(0);
        Watched { store, tx, revisions, load: Default::default(), touched }
    };
    let mut watched_now = registry.lock().unwrap();
    watched_now.insert((1, "held".into()), watched(true, 0));
    watched_now.insert((1, "queued".into()), watched(false, 1));
    for n in 2..=20 {
        watched_now.insert((1, format!("other{n}")), watched(false, n));
    }
    evict_if_needed(&mut watched_now, 1);
    assert!(watched_now.contains_key(&(1, "held".into())), "a paused message was evicted");
    assert!(!watched_now.contains_key(&(1, "queued".into())), "Droid holds this one's queue; it may go");
    assert_eq!(watched_now.len(), CACHED);
}

/// `findEvictionTarget` (R:105465-105481) skips the shown session, one
/// loading and one not idle; with nothing that may go, the cache stays
/// over the count. Another port's sessions don't count.
#[test]
fn a_watched_working_or_loading_session_is_never_evicted() {
    let entry = |touched: u64| {
        let store = store();
        let (tx, _) = tokio_watch::channel(store.state().clone());
        let (revisions, _) = tokio_watch::channel(0);
        Watched { store, tx, revisions, load: Default::default(), touched }
    };
    let mut watched: HashMap<(u16, String), Watched> = HashMap::new();
    let shown = entry(0);
    let _reader = shown.tx.subscribe();
    watched.insert((1, "shown".into()), shown);
    let mut working = entry(1);
    working.store.state.working_state = "streaming_assistant_message".into();
    watched.insert((1, "working".into()), working);
    let loading = entry(2);
    let _load = loading.load.clone().try_lock_owned().unwrap();
    watched.insert((1, "loading".into()), loading);
    for n in 3..CACHED as u64 {
        let mut busy = entry(n);
        busy.store.state.working_state = "executing_tool".into();
        watched.insert((1, format!("busy{n}")), busy);
    }
    for n in 0..5 {
        watched.insert((2, format!("elsewhere{n}")), entry(n));
    }
    watched.insert((1, "idle".into()), entry(100));
    watched.insert((1, "idle2".into()), entry(101));
    assert_eq!(watched.keys().filter(|(p, _)| *p == 1).count(), CACHED + 2);
    evict_if_needed(&mut watched, 1);
    assert!(!watched.contains_key(&(1, "idle".into())) && !watched.contains_key(&(1, "idle2".into())), "the idle ones went");
    assert!(["shown", "working", "loading"].iter().all(|s| watched.contains_key(&(1, (*s).to_owned()))));
    assert_eq!(watched.keys().filter(|(p, _)| *p == 1).count(), CACHED, "only down to the count");
    // Over the count, nothing may go: it stays over.
    watched.insert((1, "one-more-busy".into()), {
        let mut busy = entry(200);
        busy.store.state.working_state = "executing_tool".into();
        busy
    });
    evict_if_needed(&mut watched, 1);
    assert_eq!(watched.keys().filter(|(p, _)| *p == 1).count(), CACHED + 1);
    assert_eq!(watched.keys().filter(|(p, _)| *p == 2).count(), 5, "another port's cache untouched");
}

/// A daemon whose first connection closes when told. Every connection
/// answers `load_session`; a later one that loads `s` is asked what Droid
/// waits on, as Droid re-sends a pending request to a connection new to
/// the session (`dispatchPendingRequestsForListener`).
async fn droppable_daemon() -> (u16, Arc<tokio::sync::Notify>) {
    scripted_daemon(|nth, id| {
        let mut frames = vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}})];
        if nth > 1 {
            frames.push(json!({"type": "request", "id": "ask-1", "method": "daemon.ask_user", "params": {
                "sessionId": "s", "toolCallId": "t", "questions": [{"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]}]
            }}));
        }
        frames
    })
    .await
}

/// A daemon that sends `load(nth connection, request id)` for each
/// `load_session`, and closes its first connection when told.
async fn scripted_daemon(load: fn(usize, &Value) -> Vec<Value>) -> (u16, Arc<tokio::sync::Notify>) {
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let close_first = Arc::new(tokio::sync::Notify::new());
    let close = close_first.clone();
    tokio::spawn(async move {
        for nth in 1.. {
            let (stream, _) = listener.accept().await.unwrap();
            let close = close.clone();
            tokio::spawn(async move {
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                loop {
                    let frame = tokio::select! {
                        _ = close.notified(), if nth == 1 => return,
                        frame = socket.next() => frame,
                    };
                    let Some(Ok(Message::Text(text))) = frame else { return };
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    let id = frame["id"].clone();
                    let mut replies = Vec::new();
                    match frame["method"].as_str().unwrap_or_default() {
                        "daemon.authenticate" => replies.push(json!({"type": "response", "id": id, "result": {"userId": "airgapped-user", "orgId": "airgapped-org"}})),
                        "daemon.load_session" => replies.extend(load(nth, &id)),
                        _ => replies.push(json!({"type": "response", "id": id, "result": {}})),
                    }
                    for reply in replies {
                        socket.send(Message::text(reply.to_string())).await.unwrap();
                    }
                }
            });
        }
    });
    (port, close_first)
}

async fn within(what: &str, mut done: impl FnMut() -> bool) {
    let waited = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !done() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(waited.is_ok(), "{what}");
}

/// `DroidReconnect.tla`'s trace on the code before: the socket closes
/// while a chat is open, and the chat keeps following the dead
/// connection (`CloseSignal`); once watched again, it shows what Droid
/// asks on the new one (`Rewatch`), even when the old feeder is still
/// stalled in `apply` as the new connection opens.
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_connection_closes_the_chats_watch_and_the_next_shows_the_ask() {
    let (port, close_first) = droppable_daemon().await;
    let watch = watch_thread(port, "s").await.unwrap();
    assert!(!watch.closed());
    close_first.notify_one();
    within("the chat's watch closes with its connection", || watch.closed()).await;

    let again = watch_thread(port, "s").await.unwrap();
    within("Droid's request shows in the chat watched again", || {
        thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())
    })
    .await;
    assert!(!again.closed());

    // Reconnect while connection 1's feeder is stalled in `apply` on `registry()`.
    let (port, close_first) = scripted_daemon(|nth, id| {
        if nth == 1 {
            vec![
                state_note("idle"),
                json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
            ]
        } else {
            vec![
                json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
                json!({"type": "request", "id": "ask-2", "method": "daemon.ask_user", "params": {
                    "sessionId": "s2", "toolCallId": "t2",
                    "questions": [{"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]}],
                }}),
            ]
        }
    })
    .await;
    let watch1 = watch_thread(port, "s").await.unwrap();
    let conn1 = super::super::daemon_client::Connection::shared(port).await.unwrap();

    // Hold `registry()`'s lock so connection 1's feeder blocks in `apply`.
    let (locked_tx, locked_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let holder = tokio::task::spawn_blocking(move || {
        let reg = registry();
        let _guard = reg.lock().unwrap();
        let _ = locked_tx.send(());
        let _ = release_rx.recv();
    });
    locked_rx.await.unwrap();

    // Send a frame on connection 1 (notification precedes response, so it is
    // already queued for feeder 1 before `load_session` returns), then close it.
    conn1.load_session("s").await.unwrap().unwrap();
    close_first.notify_one();
    within("connection 1 closes", || conn1.is_closed()).await;

    // Open connection 2 and watch a second session while feeder 1 is still stalled.
    let watch2 = tokio::spawn(watch_thread(port, "s2"));
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // Release `registry()` so both feeder 1's exit and connection 2's watch proceed.
    let _ = release_tx.send(());
    holder.await.unwrap();

    let watch2 = watch2.await.unwrap().unwrap();
    within("connection 1's watch closes", || watch1.closed()).await;
    within("connection 2's ask_user is held", || {
        thread_view(port, "s2").is_some_and(|view| !view.asked.is_empty())
    })
    .await;
    assert!(!watch2.closed(), "old feeder must not wipe the new connection's watch");
}

/// `DroidLoadRace.tla`'s trace: Droid re-sends its question to the new
/// listener, the worker takes its snapshot, the question is answered
/// elsewhere and the session goes idle, and only then does the reply come,
/// with the snapshot from before. The store must show what Droid has now.
#[tokio::test]
async fn a_load_keeps_what_changed_while_it_was_on_its_way() {
    let (port, _) = scripted_daemon(|_, id| {
        let question = json!({"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]});
        let note = |notification: Value| {
            json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": notification}})
        };
        vec![
            json!({"type": "request", "id": "ask-1", "method": "daemon.ask_user", "params": {"sessionId": "s", "toolCallId": "t", "questions": [question]}}),
            note(json!({"type": "ask_user_resolved", "requestIds": ["ask-1"]})),
            note(json!({"type": "droid_working_state_changed", "newState": "idle"})),
            json!({"type": "response", "id": id, "result": {
                "messages": [], "settings": {}, "workingState": "streaming_assistant_message",
                "pendingAskUserRequests": [{"requestId": "ask-1", "toolCallId": "t", "questions": [question]}],
            }}),
        ]
    })
    .await;
    let _watch = watch_thread(port, "s").await.unwrap();
    let view = thread_view(port, "s").unwrap();
    assert!(view.asked.is_empty(), "a question answered during the load shows again: {:?}", view.asked);
    assert!(!view.working, "the session went idle during the load, but shows working");
}

/// A chat opening watches its session from several places at once (its
/// transcript, its state). Each used to send its own `load_session`, and
/// only the first answer had a load window: a later answer, its snapshot
/// older than a frame already applied, put the old state back (here
/// "working" over the idle that came between).
#[tokio::test]
async fn watchers_opening_a_session_together_load_it_once() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static LOADS: AtomicUsize = AtomicUsize::new(0);
    let (port, _) = scripted_daemon(|_, id| {
        let answer = json!({"type": "response", "id": id, "result": {
            "messages": [], "settings": {}, "workingState": "streaming_assistant_message",
        }});
        if LOADS.fetch_add(1, Ordering::SeqCst) == 0 {
            vec![answer]
        } else {
            vec![state_note("idle"), answer]
        }
    })
    .await;
    let (first, second) = tokio::join!(watch_thread(port, "s"), watch_thread(port, "s"));
    let _watches = (first.unwrap(), second.unwrap());
    assert_eq!(LOADS.load(Ordering::SeqCst), 1, "each watcher loaded the session");
    assert!(thread_view(port, "s").unwrap().loaded);
}

fn state_note(state: &str) -> Value {
    json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {
        "type": "droid_working_state_changed", "newState": state,
    }}})
}

fn ask_frame(id: &str) -> Value {
    json!({"type": "request", "id": id, "method": "daemon.ask_user", "params": {
        "sessionId": "s", "toolCallId": id, "questions": [{"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]}],
    }})
}

/// Measured on real Droid (`journeys/question-elsewhere.ts`,
/// `stop-while-asking.ts`): nothing says a question was settled but the
/// session moving on, so the card goes then (`clearStalePromptsOnResume`,
/// R:101651).
#[tokio::test]
async fn a_question_settled_elsewhere_closes_when_the_session_moves_on() {
    let (port, _) = scripted_daemon(|_, id| {
        vec![
            json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
            state_note("waiting_for_tool_confirmation"),
            ask_frame("ask-1"),
        ]
    })
    .await;
    let _watch = watch_thread(port, "s").await.unwrap();
    within("the question shows", || thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())).await;
    // The session keeps waiting: the card stays.
    apply(&registry(), port, &state_note("waiting_for_tool_confirmation"));
    assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
    apply(&registry(), port, &state_note("streaming_assistant_message"));
    assert!(thread_view(port, "s").unwrap().asked.is_empty(), "the card outlives the question");
}

/// Two open at once: which one the session moved on from isn't known, so
/// both stay (R:101660).
#[tokio::test]
async fn two_questions_open_stay_when_the_session_moves_on() {
    let (port, _) = scripted_daemon(|_, id| {
        vec![
            json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
            ask_frame("ask-1"),
            ask_frame("ask-2"),
        ]
    })
    .await;
    let _watch = watch_thread(port, "s").await.unwrap();
    within("both show", || thread_view(port, "s").is_some_and(|view| view.asked.len() == 2)).await;
    apply(&registry(), port, &state_note("streaming_assistant_message"));
    assert_eq!(thread_view(port, "s").unwrap().asked.len(), 2);
}

/// A load's pending request survives its tool's running state (R:101731):
/// the tool that asked is still the one executing.
#[tokio::test]
async fn a_loaded_question_survives_its_tool_still_executing() {
    let (port, _) = scripted_daemon(|_, id| {
        vec![json!({"type": "response", "id": id, "result": {
            "messages": [], "settings": {},
            "pendingAskUserRequests": [{"requestId": "ask-1", "toolCallId": "t", "questions": [
                {"index": 0, "topic": "Deploy", "question": "Deploy now?", "options": ["Yes", "No"]},
            ]}],
        }})]
    })
    .await;
    let _watch = watch_thread(port, "s").await.unwrap();
    assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
    apply(&registry(), port, &state_note("executing_tool"));
    assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
    apply(&registry(), port, &state_note("streaming_assistant_message"));
    assert!(thread_view(port, "s").unwrap().asked.is_empty());
}

fn plain_daemon() -> impl std::future::Future<Output = (u16, Arc<tokio::sync::Notify>)> {
    scripted_daemon(|_, id| vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}})])
}

/// Watch and let go of `count` sessions named `{prefix}{n}`, one after the other.
async fn show_and_leave(port: u16, prefix: &str, count: std::ops::RangeInclusive<usize>) {
    for n in count {
        drop(watch_thread(port, &format!("{prefix}{n}")).await.unwrap());
    }
}

/// The last watch dropping keeps the session cached, as the app keeps a
/// session's store after it's left (`KHs`).
#[tokio::test]
async fn the_last_watch_dropping_keeps_the_session_cached() {
    let (port, _) = plain_daemon().await;
    let first = watch_thread(port, "s").await.unwrap();
    let second = watch_thread(port, "s").await.unwrap();
    drop(first);
    drop(second);
    assert!(thread_view(port, "s").is_some(), "nobody watches it, and it was dropped");
    apply(&registry(), port, &state_note("idle"));
    assert!(thread_view(port, "s").is_some(), "its next frame dropped it");
}

/// The 21st session evicts the least recently touched one nobody watches
/// (`evictIfNeeded`, `findEvictionTarget`); one watched stays, and
/// showing a cached one touches it.
#[tokio::test]
async fn the_twenty_first_session_evicts_the_least_recently_touched() {
    let (port, _) = plain_daemon().await;
    let held = watch_thread(port, "s0").await.unwrap();
    show_and_leave(port, "s", 1..=19).await;
    assert!((0..=19).all(|n| thread_view(port, &format!("s{n}")).is_some()), "twenty fit");
    show_and_leave(port, "s", 20..=20).await;
    assert!(thread_view(port, "s1").is_none(), "the oldest left one stayed");
    assert!(thread_view(port, "s0").is_some(), "the watched one was evicted");
    show_and_leave(port, "s", 2..=2).await;
    show_and_leave(port, "s", 21..=21).await;
    assert!(thread_view(port, "s2").is_some(), "showing it again didn't touch it");
    assert!(thread_view(port, "s3").is_none());
    drop(held);
}

/// What lives only in the store keeps it from eviction: a question waiting
/// on the person, messages a stop paused.
#[tokio::test]
async fn a_session_keeping_something_for_the_person_is_not_evicted() {
    let (port, _) = scripted_daemon(|_, id| {
        vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}), ask_frame("ask-1")]
    })
    .await;
    let watch = watch_thread(port, "s").await.unwrap();
    within("the question shows", || thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())).await;
    assert!(watch.keeps_for_person());
    drop(watch);
    show_and_leave(port, "o", 1..=20).await;
    assert!(thread_view(port, "s").is_some(), "the question was evicted");
    assert!(thread_view(port, "o1").is_none());
    let watch = watch_thread(port, "s").await.unwrap();
    assert!(watch.keeps_for_person());
    apply(
        &registry(),
        port,
        &json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {"type": "session_closed"}}}),
    );
    assert!(!watch.keeps_for_person());
    drop(watch);

    let (port, _) = plain_daemon().await;
    let watch = watch_thread(port, "s").await.unwrap();
    assert!(!watch.keeps_for_person());
    registry().lock().unwrap().get_mut(&(port, "s".to_owned())).unwrap().store.state.queued_messages.push(QueuedMessage {
        request_id: "r1".into(),
        text: "later".into(),
        image_paths: vec![],
        placement: "end_of_turn".into(),
        paused: true,
    });
    assert!(watch.keeps_for_person());
    drop(watch);
    show_and_leave(port, "o", 1..=20).await;
    assert!(thread_view(port, "s").is_some(), "the paused message was evicted");
    assert!(thread_view(port, "o1").is_none());
}

/// A cached session shows again without a load while its frames come; one
/// the daemon let go (`session_inactivity`) loads again, as the app's
/// store goes `NotLoaded`.
#[tokio::test]
async fn a_cached_session_the_daemon_let_go_loads_again() {
    static LOADS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let (port, _) = scripted_daemon(|_, id| {
        LOADS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        vec![json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}})]
    })
    .await;
    let loads = || LOADS.load(std::sync::atomic::Ordering::SeqCst);
    drop(watch_thread(port, "s").await.unwrap());
    drop(watch_thread(port, "s").await.unwrap());
    assert_eq!(loads(), 1, "a cached session loaded again");
    apply(
        &registry(),
        port,
        &json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {"type": "session_inactivity"}}}),
    );
    drop(watch_thread(port, "s").await.unwrap());
    assert_eq!(loads(), 2, "a session the daemon let go showed its cache");
    drop(watch_thread(port, "s").await.unwrap());
    assert_eq!(loads(), 2);
}

/// An unloaded session's questions wait for its next load (R:101652).
#[tokio::test]
async fn an_inactive_sessions_question_waits_for_its_next_load() {
    let (port, _) = scripted_daemon(|_, id| {
        vec![
            json!({"type": "response", "id": id, "result": {"messages": [], "settings": {}}}),
            ask_frame("ask-1"),
            json!({"type": "notification", "method": "daemon.session_notification", "params": {"sessionId": "s", "notification": {"type": "session_process_exited"}}}),
        ]
    })
    .await;
    let _watch = watch_thread(port, "s").await.unwrap();
    within("the question shows", || thread_view(port, "s").is_some_and(|view| !view.asked.is_empty())).await;
    within("the session goes inactive", || {
        registry()
            .lock()
            .unwrap()
            .get(&(port, "s".to_owned()))
            .is_some_and(|w| w.store.surface.is_inactive())
    })
    .await;
    assert_eq!(
        registry().lock().unwrap().get(&(port, "s".to_owned())).unwrap().store.state().working_state,
        "waiting_for_tool_confirmation",
    );
    apply(&registry(), port, &state_note("idle"));
    assert_eq!(thread_view(port, "s").unwrap().asked.len(), 1);
    assert_eq!(
        registry().lock().unwrap().get(&(port, "s".to_owned())).unwrap().store.state().working_state,
        "waiting_for_tool_confirmation",
    );
}

#[test]
fn an_app_commands_outcome_is_taken_once_when_it_has_finished() {
    let (port, session) = (9, "app-command-held");
    let seq = next_command_seq(port, session);
    assert_eq!(next_command_seq(port, session), seq + 1, "each command its own number");
    let running = AppCommand { seq, name: "compress".into(), running: true, ..Default::default() };
    note_app_command(port, session, running);
    assert_eq!(take_app_command(port, session, seq), None, "still summarizing");
    let done = AppCommand { seq, name: "compress".into(), removed: Some(4), ..Default::default() };
    note_app_command(port, session, done.clone());
    assert_eq!(take_app_command(port, session, seq + 1), None, "another number");
    assert_eq!(take_app_command(port, session, seq), Some(done));
    assert_eq!(take_app_command(port, session, seq), None, "taken once");
}

#[tokio::test]
async fn a_spec_handoff_notification_is_captured_without_a_runner() {
    let (port, _) = plain_daemon().await;
    let session = "spec-handoff-store";
    let _watch = watch_thread(port, session).await.unwrap();
    apply(
        &registry(),
        port,
        &json!({
            "type": "notification",
            "method": "daemon.session_notification",
            "params": {
                "sessionId": session,
                "notification": {
                    "type": "spec_handoff_session_created",
                    "newSessionId": "handoff-child-1",
                    "initialPrompt": "Implement the approved spec",
                }
            }
        }),
    );
    assert_eq!(
        super::super::permission::take_spec_handoff(session),
        Some(super::super::permission::SpecHandoff {
            new_session_id: "handoff-child-1".into(),
            initial_prompt: "Implement the approved spec".into(),
        }),
    );
    assert_eq!(super::super::permission::take_spec_handoff(session), None, "taken once");
}