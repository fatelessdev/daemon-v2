//! A Droid chat's `/` list when the engine asks for it (`ListCommands` with
//! the chat's id: [`crate::Harness::chat_commands`]), as the desktop app
//! fills its menu per session: Factory's own rows ([`super::app_commands`]),
//! then the session's custom commands and skills ([`super::commands`]). The
//! app asks those of the session it shows (`Lfn`, R:769157-769420): it waits
//! for the session to be ready (`cun(…, {timeoutMs: 3e4})`), then calls
//! `listCommands(session)` and `listSkills(session)`, and a failed call
//! leaves its group empty.
//!
//! - A session a run has advertised ([`advertised`], written each time its
//!   Runner sends `AvailableCommands`): that list, while this process lives.
//!   The run knows what it offers best (its mission, its lead tag).
//! - A session with no list here (its run ended before an engine restart,
//!   nothing sent since): loaded on Zeron's daemon connection the way the
//!   window loads a session it shows ([`super::store::watch`], no turn
//!   started), then asked for its commands and skills, and the answer kept
//!   (the user, 2026-11-17: "`/` wakes the session to fetch the full list").
//!   The menu waits at most [`MENU_WAIT`]; a slower answer still lands, for
//!   the next `/`. A session that won't load: Factory's rows alone.
//! - No session yet (a new chat): Factory's rows, as the chat's options
//!   offer them (a child chat has no `/rewind-conversation`, `e2`).
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex, MutexGuard},
    time::Duration,
};

use serde_json::{Value, json};
use tokio::sync::watch;
use zeron_proto::SlashCommand;

use super::app_commands::{self, Offer};
use crate::ChatCommands;

/// How long `/` waits for a session that isn't loaded yet.
pub(super) const MENU_WAIT: Duration = Duration::from_secs(3);

/// How long a session gets to load and list (Factory's readiness wait,
/// `cun`'s `timeoutMs: 3e4`).
const LOAD_BUDGET: Duration = Duration::from_secs(30);

type Key = (u16, String);

/// The last list each session's run advertised.
static ADVERTISED: LazyLock<Mutex<HashMap<Key, Vec<SlashCommand>>>> = LazyLock::new(Default::default);

/// What a loaded session listed, or the load still going.
static LISTED: LazyLock<Mutex<HashMap<Key, watch::Receiver<Listing>>>> = LazyLock::new(Default::default);

#[derive(Clone, Debug)]
enum Listing {
    Loading,
    Listed { commands: Value, skills: Value, lead: bool },
    Failed,
}

fn lock<T>(map: &Mutex<T>) -> MutexGuard<'_, T> {
    map.lock().unwrap_or_else(|e| e.into_inner())
}

/// The Runner's word: `session` on `port` offers `commands` now.
pub(super) fn advertised(port: u16, session: &str, commands: &[SlashCommand]) {
    if !session.is_empty() {
        lock(&ADVERTISED).insert((port, session.to_owned()), commands.to_vec());
    }
}

/// The `/` list for `chat`, its session on the daemon on `port`.
pub(super) async fn for_chat(port: u16, chat: &ChatCommands) -> Vec<SlashCommand> {
    let rows = |lead: bool| app_commands::rows(Offer::of(&chat.model_options, lead, false));
    let Some(session) = chat.session.as_deref().filter(|s| !s.is_empty()) else {
        return rows(false);
    };
    if let Some(list) = lock(&ADVERTISED).get(&(port, session.to_owned())) {
        return list.clone();
    }
    let mut listing = listing(port, session);
    let listed = tokio::time::timeout(MENU_WAIT, listing.wait_for(|l| !matches!(l, Listing::Loading)))
        .await
        .ok()
        .and_then(Result::ok)
        .map(|listed| listed.clone());
    match listed {
        Some(Listing::Listed { commands, skills, lead }) => {
            super::commands::slash_commands(&commands, &skills, rows(lead))
        }
        _ => rows(false),
    }
}

/// `session`'s listing: the one kept or going, else a new load (one that
/// failed is tried again).
fn listing(port: u16, session: &str) -> watch::Receiver<Listing> {
    let key = (port, session.to_owned());
    let mut listed = lock(&LISTED);
    if let Some(rx) = listed.get(&key)
        && !matches!(*rx.borrow(), Listing::Failed)
    {
        return rx.clone();
    }
    let (tx, rx) = watch::channel(Listing::Loading);
    listed.insert(key, rx.clone());
    let session = session.to_owned();
    tokio::spawn(async move {
        let listing = match tokio::time::timeout(LOAD_BUDGET, list(port, &session)).await {
            Ok(Ok(listing)) => listing,
            Ok(Err(error)) => {
                tracing::info!(target: "zeron_harness::droid", %session, %error, "the / list: the session didn't load");
                Listing::Failed
            }
            Err(_) => {
                tracing::info!(target: "zeron_harness::droid", %session, "the / list: the session took too long to load");
                Listing::Failed
            }
        };
        tx.send_replace(listing);
    });
    rx
}

/// Load `session` as the window does, then ask it what it lists. A refused
/// list leaves its group empty, as the app's `at` does.
async fn list(port: u16, session: &str) -> Result<Listing, crate::HarnessError> {
    super::store::watch(port, session).await?;
    let ask = |method: &'static str| async move {
        super::store::call(port, method, json!({"sessionId": session}))
            .await
            .inspect_err(|error| tracing::warn!(target: "zeron_harness::droid", %session, %error, "{method}"))
            .unwrap_or(Value::Null)
    };
    let commands = ask("daemon.list_commands").await;
    let skills = ask("daemon.list_skills").await;
    let lead = super::store::tags(port, session).is_some_and(|tags| super::mission_v2::is_lead(&tags));
    Ok(Listing::Listed { commands, skills, lead })
}

#[cfg(test)]
mod tests {
    use super::super::daemon_client::tests::fake_daemon;
    use super::*;

    fn names(list: &[SlashCommand]) -> Vec<&str> {
        list.iter().map(|c| c.name.as_str()).collect()
    }

    fn chat(session: Option<&str>, child: bool) -> ChatCommands {
        let mut chat = ChatCommands { session: session.map(str::to_owned), ..Default::default() };
        zeron_proto::mission::stamp_child_chat(&mut chat.model_options, child);
        chat
    }

    const ALL: [&str; 4] = ["compress", "handoff", "create-skill", "rewind-conversation"];

    #[tokio::test]
    async fn a_chat_with_no_session_lists_factorys_rows_and_a_child_no_rewind() {
        assert_eq!(names(&for_chat(1, &chat(None, false)).await), ALL);
        assert_eq!(names(&for_chat(1, &chat(None, true)).await), ["compress", "handoff", "create-skill"], "e2");
    }

    #[tokio::test]
    async fn a_session_its_run_advertised_lists_what_the_run_said() {
        let said = vec![SlashCommand { name: "compress".into(), description: String::new(), input_hint: None }];
        advertised(2, "s-advertised", &said);
        assert_eq!(names(&for_chat(2, &chat(Some("s-advertised"), false)).await), ["compress"]);
    }

    /// A daemon that loads any session and lists `review-pr` and the
    /// `wiki` skill for it; every method it hears.
    async fn listing_daemon() -> (u16, tokio::sync::mpsc::UnboundedReceiver<String>) {
        let (heard_tx, heard) = tokio::sync::mpsc::unbounded_channel();
        let port = fake_daemon(move |frame| {
            let method = frame["method"].as_str().unwrap_or_default().to_owned();
            heard_tx.send(method.clone()).ok();
            let result = match method.as_str() {
                "daemon.load_session" => json!({"settings": {}, "messages": []}),
                "daemon.list_commands" => json!({"commands": [{"name": "review-pr", "description": "Review a PR"}]}),
                "daemon.list_skills" => json!({"skills": [{"name": "wiki", "description": "Write the wiki"}]}),
                _ => json!({}),
            };
            vec![json!({"type": "response", "id": frame["id"], "result": result})]
        })
        .await;
        (port, heard)
    }

    #[tokio::test]
    async fn a_session_with_no_run_is_loaded_and_asked_without_a_turn() {
        let (port, mut heard) = listing_daemon().await;
        let top = for_chat(port, &chat(Some("s-idle"), false)).await;
        assert_eq!(names(&top), ["compress", "handoff", "create-skill", "rewind-conversation", "review-pr", "wiki"]);
        let child = for_chat(port, &chat(Some("s-idle"), true)).await;
        assert_eq!(names(&child), ["compress", "handoff", "create-skill", "review-pr", "wiki"], "kept, per chat's offer");
        let mut methods = Vec::new();
        while let Ok(method) = heard.try_recv() {
            methods.push(method);
        }
        assert!(methods.iter().any(|m| m == "daemon.load_session"), "{methods:?}");
        assert_eq!(methods.iter().filter(|m| *m == "daemon.list_commands").count(), 1, "the answer is kept: {methods:?}");
        assert!(!methods.iter().any(|m| m == "daemon.add_user_message" || m == "daemon.initialize_session"), "{methods:?}");
    }

    #[tokio::test]
    async fn a_session_that_wont_load_lists_factorys_rows() {
        let port = fake_daemon(|frame| {
            vec![json!({"type": "response", "id": frame["id"], "error": {"code": -32000, "message": "No session"}})]
        })
        .await;
        assert_eq!(names(&for_chat(port, &chat(Some("s-gone"), false)).await), ALL);
        assert_eq!(names(&for_chat(port, &chat(Some("s-gone"), true)).await), ["compress", "handoff", "create-skill"]);
    }
}
