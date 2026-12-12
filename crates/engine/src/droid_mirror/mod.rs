//! A one-way mirror of a Droid chat's conversation into its chat doc, for the
//! readers that only have the synced doc: Zeron's phone apps and the chat's
//! other devices, which never see the host's joined stream
//! (`droid_transcript::watch`).
//!
//! Droid's daemon stays the store (seam 2): the host's own viewer keeps
//! reading the join and passes the copies by ([`is_mirrored`]), and a run
//! still writes only what its doc keeps (`droid_transcript::doc_parts`), so
//! nothing of Droid's is written twice. The copies are entries of their own,
//! named `droid-msg:<Droid's message id>`, in the doc's stock kinds, so a
//! stock reader decodes every one of them.
//!
//! This departs from Factory: the desktop app keeps a session's messages in
//! its daemon alone, and its renderer's store is a cache of them
//! (`daemon-sdk` `SessionStore`). Daemon copies them into the chat doc because
//! a remote reader of the synced doc has no daemon to ask (decided by the
//! user, 2026-11-14).
//!
//! Three parts: [`plan`] says what the doc lacks (pure), [`apply`] writes it,
//! and [`spawn`] keeps a task following the session of each hosted Droid chat
//! that has something to copy.
//!
//! Which chats are mirrored, and when (decided by the user, 2026-11-14): a
//! chat's session is loaded only while Droid works in it or may have worked in
//! it unseen. Droid's daemon tells every client when any session starts or
//! stops working (`shouldBroadcastDaemonWide`), so a chat of any age is
//! mirrored again as soon as Droid does something in it (an automation, a
//! workstream lead woken by its agent, or Daemon's own change that leaves the
//! session idle, which calls [`nudge`]). As the broadcasts are followed afresh
//! (the engine starting, the connection back), the chats whose session moved
//! since their copy was last caught up, or, never caught up, in the last
//! seven days, are looked at; when each copy was caught up is kept on disk
//! (`droid-mirror.json`). Once a chat's copy is caught up and its session has
//! stayed quiet for a few seconds, its watch is let go: the session stays in
//! the harness store's cache of 20 per daemon, as the desktop app keeps its
//! session stores (`KHs`, R:105465-105481), and the least recently touched
//! idle one is evicted without telling the daemon (`evictCachedSession`,
//! R:105968), which reaps its process after its own inactivity timeout.
use std::{collections::HashMap, sync::Arc, time::Duration};

use futures::StreamExt;
use tokio::sync::{Semaphore, watch as tokio_watch};
use tokio_util::task::AbortOnDropHandle;
use zeron_doc::STREAM_COMMIT_MS;
use zeron_harness::droid::store::{ThreadView, ThreadWatch};
use zeron_proto::Chat;

use crate::{doc_host::DocHost, sessions::SessionsEngine, workspace_host::WorkspaceHost};

/// What a mirrored entry's id starts with; the rest is Droid's message id.
pub(crate) const PREFIX: &str = "droid-msg:";

/// Whether a doc entry is a copy of one of Droid's messages.
pub(crate) fn is_mirrored(id: &str) -> bool {
    id.starts_with(PREFIX)
}

/// Whether `harness`'s own session already holds the doc entry `id`, though
/// it may come after what that session was recorded as having seen: a copy
/// of one of Droid's messages is in the Droid session it was copied from. A
/// chat returning to that session isn't handed it as history (the copy of a
/// run's last reply lands after the run's end recorded the session's mark,
/// `note_provider_session`).
pub(crate) fn held_by_provider_session(harness: zeron_proto::HarnessId, id: &str) -> bool {
    harness == zeron_proto::HarnessId::Droid && is_mirrored(id)
}

mod plan;
#[cfg(test)]
mod tests;

pub(crate) use plan::{Plan, apply, plan};

/// How long to wait before looking again for a session that couldn't be
/// read, the first time and at most. Droid's daemon may be down for long.
const LOOK_AGAIN: Duration = Duration::from_secs(2);
const LOOK_AGAIN_MAX: Duration = Duration::from_secs(60);
/// How many chats read their session from Droid's daemon at once, so an
/// engine starting with many Droid chats doesn't ask for all of them at once.
const LOADING_AT_ONCE: usize = 4;
/// A chat whose session moved this recently (Unix seconds) is looked at when
/// the broadcasts are followed afresh, since Droid may have worked in it
/// unseen; an older one only once Droid works in it again. Seven days is the
/// user's call (2026-11-14).
const RECENT_SECS: i64 = 7 * 24 * 60 * 60;
/// How long a caught-up session stays quiet before its keeper lets it go:
/// well past the commit window (`STREAM_COMMIT_MS`) and the look again for
/// what waits on a run, so a turn's last copies are in. Droid working again
/// meanwhile (any broadcast for the session) starts the wait over.
const SETTLE: Duration = Duration::from_secs(5);

/// Whether a chat is mirrored: a Droid chat this device hosts (only its host
/// reaches the daemon that holds it), not archived. A bare subagent's or
/// workstream agent's session (`droid-session:`) isn't a chat, so it isn't.
fn mirrored(chat: &Chat, device: &str) -> bool {
    crate::droid_transcript::is_droid_chat(chat) && !chat.archived && chat.device_id == device
}

/// A mirrored chat as the supervisor knows it, without loading anything: its
/// session, and when its row last moved (Unix seconds).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Tracked {
    pub session: Option<String>,
    pub active_at: i64,
}

impl Tracked {
    fn of(chat: &Chat) -> Self {
        Self {
            session: crate::droid_transcript::session_of(chat),
            active_at: chat.last_message_at.unwrap_or(chat.created_at).timestamp(),
        }
    }
}

fn recent(at: i64, now: i64) -> bool {
    now - at <= RECENT_SECS
}

/// The chats whose copy may lack something as the broadcasts are followed
/// afresh (the engine starting, the connection back, broadcasts missed),
/// most recently moved first. `moved`: when Droid's listing says each session
/// last moved, or `None` when it couldn't be read. `caught_up`: when each
/// chat's copy was last caught up, this engine.
///
/// A chat caught up before is looked at again only if its session moved
/// since; any other only if its session moved in the last [`RECENT_SECS`].
/// Without the listing, a chat's own row says when it was last active.
pub(crate) fn to_catch_up(
    chats: &HashMap<String, Tracked>,
    moved: Option<&HashMap<String, i64>>,
    caught_up: &HashMap<String, i64>,
    now: i64,
) -> Vec<String> {
    let mut due: Vec<(i64, &String)> = chats
        .iter()
        .filter_map(|(chat, tracked)| {
            let session = tracked.session.as_ref()?;
            let at = match moved {
                Some(moved) => {
                    let at = *moved.get(session)?;
                    // Listed by the second: one that moved in the second it
                    // was caught up is looked at again.
                    let due = caught_up.get(chat).map_or_else(|| recent(at, now), |&caught| at >= caught);
                    due.then_some(at)?
                }
                None => recent(tracked.active_at, now).then_some(tracked.active_at)?,
            };
            Some((at, chat))
        })
        .collect();
    due.sort_by(|a, b| b.cmp(a));
    due.into_iter().map(|(_, chat)| chat.clone()).collect()
}

/// How far back the listing has to reach for [`to_catch_up`].
fn listing_reach(caught_up: &HashMap<String, i64>, now: i64) -> i64 {
    caught_up.values().copied().fold(now - RECENT_SECS, i64::min)
}

/// The mirrored chat on `session`, if any.
fn chat_on<'a>(chats: &'a HashMap<String, Tracked>, session: &str) -> Option<&'a String> {
    chats.iter().find(|(_, tracked)| tracked.session.as_deref() == Some(session)).map(|(chat, _)| chat)
}

/// Whether a working-state broadcast says Droid is at work in the session:
/// every state but `idle` and `awaiting_background_work`.
fn wakes(state: &str) -> bool {
    !matches!(state, "idle" | "awaiting_background_work")
}

/// The chat's run on this device, as the copy sees it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Run {
    None,
    /// Kept warm between turns (`ZERON_SESSION_IDLE_MS`), nothing in flight.
    Parked,
    /// In a turn: working, or asking the person (`SessionsEngine::turn_in_flight`).
    InTurn,
}

impl Run {
    fn of(sessions: &SessionsEngine, chat: &str) -> Self {
        if sessions.turn_in_flight(chat) {
            Self::InTurn
        } else if sessions.has_run(chat) {
            Self::Parked
        } else {
            Self::None
        }
    }

    /// Whether the run writes what its doc keeps of the turn Droid is on
    /// (`run_live` in [`plan`]): one in a turn does, and so does a parked one
    /// while Droid works in the session, since a parked Droid run takes any
    /// turn Droid starts there as a wake (`droid_working_state_changed` in the
    /// Droid runner) and writes it once its output resumes the run.
    pub(crate) fn writes(self, view: &ThreadView) -> bool {
        match self {
            Self::InTurn => true,
            Self::Parked => view.working,
            Self::None => false,
        }
    }

    /// Whether the run holds the copy open ([`caught_up`]): only one in a
    /// turn. A run parked between turns doesn't, though Zeron keeps it up to
    /// 30 minutes: its next turn makes Droid's daemon broadcast that the
    /// session works, which starts a keeper again (decided by the user,
    /// 2026-11-15).
    pub(crate) fn in_turn(self) -> bool {
        self == Self::InTurn
    }
}

/// Whether a keeper's copy is caught up with nothing coming that only a held
/// watch would see: the doc lacks nothing and nothing waits for a run, Droid
/// isn't working, no run on this device is in a turn on the chat
/// ([`Run::in_turn`]), and the session keeps nothing for the person (a
/// question waiting, messages a stop paused).
pub(crate) fn caught_up(view: &ThreadView, plan: &Plan, in_turn: bool, kept_for_person: bool) -> bool {
    view.loaded
        && plan.ops.is_empty()
        && !plan.waiting
        && !view.working
        && !in_turn
        && view.asked.is_empty()
        && !kept_for_person
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

/// How long the supervisor gathers changed stamps before it writes them, so
/// the keepers ending together at the engine's start cost one write.
const SAVE_AFTER: Duration = Duration::from_secs(2);

/// Where the stamps of when each chat's copy was caught up are kept.
fn stamps_file(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.join("droid-mirror.json")
}

/// The stamps kept last time, `{chat id: Unix seconds}`. One ahead of `now`
/// means the clock went back since, so a session's file time can't be
/// compared with it: that chat falls back to the seven-day rule.
fn read_stamps(path: &std::path::Path, now: i64) -> HashMap<String, i64> {
    let mut stamps: HashMap<String, i64> = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    stamps.retain(|_, at| *at <= now);
    stamps
}

/// The stamp for a copy found caught up at `at` (Unix seconds): a second
/// earlier, so that anything Droid wrote in the second of that last look
/// (its watch may not have shown it yet), or on a clock a little behind,
/// still reads as having moved since (a load too many rather than a change
/// missed).
fn stamp_for(at: i64) -> i64 {
    at - 1
}

/// Drop the stamps that no longer say anything: a chat no longer mirrored
/// (deleted, archived, moved to another harness or device), and a chat now on
/// another session than the one its copy was caught up with. `known`: the
/// chats as they were, `wanted`: as they are. Whether any went.
fn forget_stamps(stamps: &mut HashMap<String, i64>, known: &HashMap<String, Tracked>, wanted: &HashMap<String, Tracked>) -> bool {
    let before = stamps.len();
    stamps.retain(|chat, _| match (wanted.get(chat), known.get(chat)) {
        (None, _) => false,
        (Some(now), Some(was)) => now.session == was.session,
        (Some(_), None) => true,
    });
    stamps.len() != before
}

/// The running supervisor's ear for [`nudge`]; the last engine to start
/// holds it.
static NUDGES: std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>> = std::sync::Mutex::new(None);

/// Daemon changed `session`'s messages through a call that leaves it idle
/// (a compaction in place, the only such call: `droid_session::act`), so no
/// working-state broadcast tells the mirror: its chat's copy is looked at again.
pub(crate) fn nudge(session: &str) {
    if let Some(tx) = NUDGES.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = tx.send(session.to_owned());
    }
}

/// How many chats have a keeper now, and how many keepers ever started (each
/// a load of its session, unless the harness store still holds it), across
/// the engine's supervisors: for the end-to-end checks against a real Droid
/// (`verify-droid-routing-formal/confirm/wider/mirror_on_real_droid.rs`).
static KEEPERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static STARTED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[doc(hidden)]
pub fn keepers_running() -> usize {
    KEEPERS.load(std::sync::atomic::Ordering::SeqCst)
}

#[doc(hidden)]
pub fn keepers_started() -> usize {
    STARTED.load(std::sync::atomic::Ordering::SeqCst)
}

/// Keep the doc of every mirrored chat with something to copy following its
/// session. The supervisor knows every mirrored chat's session without
/// loading it; a chat gets a [`Keeper`], which loads its session, only when
/// Droid works in it (a working-state broadcast, which the daemon sends for
/// every session, `shouldBroadcastDaemonWide`), when it moves to another
/// session (a rewind, a fork, a new session, its first run's), when it comes
/// to be mirrored having been active lately, or when it may have moved unseen
/// (see [`to_catch_up`]). A keeper lets the session go once caught up.
pub(crate) fn spawn(workspace: WorkspaceHost, doc_host: DocHost, sessions: SessionsEngine, data_dir: &std::path::Path) {
    let chats = workspace.watch_chats();
    let device = workspace.device_id().to_owned();
    let (ended_tx, ended) = tokio::sync::mpsc::unbounded_channel();
    let (nudges_tx, nudges) = tokio::sync::mpsc::unbounded_channel();
    *NUDGES.lock().unwrap_or_else(|e| e.into_inner()) = Some(nudges_tx);
    let stamps = stamps_file(data_dir);
    let supervisor = Supervisor {
        device,
        doc_host,
        sessions,
        loading: Arc::new(Semaphore::new(LOADING_AT_ONCE)),
        chats: HashMap::new(),
        keepers: HashMap::new(),
        caught_up: read_stamps(&stamps, now_secs()),
        stamps,
        save_at: None,
        ended_tx,
        next: 0,
    };
    tokio::spawn(supervisor.run(chats, ended, nudges));
}

struct Supervisor {
    device: String,
    doc_host: DocHost,
    sessions: SessionsEngine,
    loading: Arc<Semaphore>,
    chats: HashMap<String, Tracked>,
    keepers: HashMap<String, Running>,
    /// When each chat's copy was last caught up (Unix seconds, see
    /// [`stamp_for`]), kept in [`stamps_file`] across restarts.
    caught_up: HashMap<String, i64>,
    stamps: std::path::PathBuf,
    /// When the changed stamps are written.
    save_at: Option<tokio::time::Instant>,
    ended_tx: tokio::sync::mpsc::UnboundedSender<Ended>,
    next: u64,
}

/// Wait until `at`, or forever without one.
async fn until(at: Option<tokio::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// A keeper at work. Dropping it ends its task and lets its session go.
struct Running {
    id: u64,
    session_tx: tokio_watch::Sender<Option<String>>,
    /// How many broadcasts came for its session while it ran.
    pokes: tokio_watch::Sender<u64>,
    _task: AbortOnDropHandle<()>,
}

/// A keeper let its session go.
struct Ended {
    chat_id: String,
    keeper: u64,
    /// The broadcasts it had seen when it looked last.
    pokes_seen: u64,
    /// Its last look, which found the copy caught up (Unix seconds), if it
    /// ended so.
    caught_up_at: Option<i64>,
}

impl Supervisor {
    async fn run(
        mut self,
        mut chats: tokio_watch::Receiver<Vec<Chat>>,
        mut ended: tokio::sync::mpsc::UnboundedReceiver<Ended>,
        mut nudges: tokio::sync::mpsc::UnboundedReceiver<String>,
    ) {
        self.track(&chats.borrow_and_update(), true);
        let mut follow_again = LOOK_AGAIN;
        loop {
            // Nothing can be read while Droid's daemon can't be reached.
            let mut broadcasts = match zeron_harness::droid::working_states().await {
                Ok(broadcasts) => {
                    follow_again = LOOK_AGAIN;
                    broadcasts
                }
                Err(error) => {
                    tracing::debug!(%error, "Droid's daemon not reachable for the doc copies");
                    let retry = tokio::time::sleep(follow_again);
                    follow_again = (follow_again * 2).min(LOOK_AGAIN_MAX);
                    tokio::pin!(retry);
                    loop {
                        tokio::select! {
                            _ = &mut retry => break,
                            changed = chats.changed() => {
                                if changed.is_err() {
                                    self.save();
                                    return;
                                }
                                self.track(&chats.borrow_and_update(), false);
                            }
                            Some(end) = ended.recv() => self.ended(end),
                            _ = until(self.save_at) => self.save(),
                        }
                    }
                    continue;
                }
            };
            // Followed afresh: what moved unseen is looked at.
            self.catch_up().await;
            loop {
                tokio::select! {
                    changed = chats.changed() => {
                        if changed.is_err() {
                            self.save();
                            return;
                        }
                        self.track(&chats.borrow_and_update(), false);
                    }
                    Some(end) = ended.recv() => self.ended(end),
                    Some(session) = nudges.recv() => self.heard(&session, true),
                    _ = until(self.save_at) => self.save(),
                    broadcast = broadcasts.next() => match broadcast {
                        Some(broadcast) => self.heard(&broadcast.session_id, wakes(&broadcast.activity.state)),
                        // The connection dropped or broadcasts were missed.
                        None => break,
                    },
                }
            }
        }
    }

    /// A stamp changed: write them all shortly.
    fn stamped(&mut self) {
        self.save_at.get_or_insert_with(|| tokio::time::Instant::now() + SAVE_AFTER);
    }

    fn save(&mut self) {
        if self.save_at.take().is_none() {
            return;
        }
        let written = serde_json::to_vec(&self.caught_up)
            .map_err(|e| e.to_string())
            .and_then(|raw| crate::runner::write_private_atomic(&self.stamps, &raw).map_err(|e| e.to_string()));
        if let Err(error) = written {
            tracing::warn!(%error, "the doc copies' stamps weren't saved");
        }
    }

    /// Take in the workspace's chats: keepers go with chats no longer
    /// mirrored, and follow their chat to another session.
    fn track(&mut self, chats: &[Chat], first: bool) {
        let now = now_secs();
        let wanted: HashMap<String, Tracked> =
            chats.iter().filter(|chat| mirrored(chat, &self.device)).map(|chat| (chat.id.clone(), Tracked::of(chat))).collect();
        self.keepers.retain(|id, _| wanted.contains_key(id));
        if forget_stamps(&mut self.caught_up, &self.chats, &wanted) {
            self.stamped();
        }
        for (chat_id, tracked) in &wanted {
            let start = match self.chats.get(chat_id) {
                Some(known) if known.session != tracked.session => true,
                Some(_) => false,
                // Newly mirrored (created, unarchived, back on Droid): looked
                // at if it was active lately.
                None => !first && recent(tracked.active_at, now),
            };
            match self.keepers.get(chat_id) {
                Some(keeper) => {
                    keeper.session_tx.send_if_modified(|held| {
                        let moved = *held != tracked.session;
                        if moved {
                            held.clone_from(&tracked.session);
                        }
                        moved
                    });
                }
                None if start && tracked.session.is_some() => self.start(chat_id, tracked.session.clone()),
                None => {}
            }
        }
        self.chats = wanted;
    }

    async fn catch_up(&mut self) {
        let now = now_secs();
        let moved = match zeron_harness::droid::sessions_moved_since(listing_reach(&self.caught_up, now)).await {
            Ok(moved) => Some(moved),
            Err(error) => {
                tracing::debug!(%error, "Droid's sessions not listed: the chats' own times say which to look at");
                None
            }
        };
        for chat_id in to_catch_up(&self.chats, moved.as_ref(), &self.caught_up, now) {
            if !self.keepers.contains_key(&chat_id) {
                let session = self.chats.get(&chat_id).and_then(|tracked| tracked.session.clone());
                self.start(&chat_id, session);
            }
        }
    }

    /// `session` was heard of: a working-state broadcast (`wakes` if Droid is
    /// at work) or a [`nudge`] (always). A chat with a keeper has it look
    /// again; one without gets a keeper if the session may have something new.
    fn heard(&mut self, session: &str, wakes: bool) {
        let Some(chat_id) = chat_on(&self.chats, session).cloned() else {
            return;
        };
        match self.keepers.get(&chat_id) {
            Some(keeper) => keeper.pokes.send_modify(|n| *n += 1),
            None if wakes => self.start(&chat_id, Some(session.to_owned())),
            None => {}
        }
    }

    fn ended(&mut self, end: Ended) {
        if self.keepers.get(&end.chat_id).is_none_or(|keeper| keeper.id != end.keeper) {
            return;
        }
        let Some(keeper) = self.keepers.remove(&end.chat_id) else {
            return;
        };
        if let Some(at) = end.caught_up_at {
            self.caught_up.insert(end.chat_id.clone(), stamp_for(at));
            self.stamped();
        }
        // A broadcast came after its last look: Droid is at it again.
        if *keeper.pokes.borrow() != end.pokes_seen
            && let Some(session) = self.chats.get(&end.chat_id).and_then(|tracked| tracked.session.clone())
        {
            self.start(&end.chat_id, Some(session));
        }
    }

    fn start(&mut self, chat_id: &str, session: Option<String>) {
        self.next += 1;
        let (session_tx, session_rx) = tokio_watch::channel(session);
        let (pokes, mut pokes_rx) = tokio_watch::channel(0);
        let pokes_seen = *pokes_rx.borrow_and_update();
        let keeper = Keeper {
            id: self.next,
            chat_id: chat_id.to_owned(),
            device: self.device.clone(),
            doc_host: self.doc_host.clone(),
            sessions: self.sessions.clone(),
            session_rx,
            pokes: pokes_rx,
            pokes_seen,
            ended: self.ended_tx.clone(),
            loading: self.loading.clone(),
            following: None,
            unread: false,
            look_again: LOOK_AGAIN,
            caught_up_at: None,
        };
        KEEPERS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        STARTED.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let task = AbortOnDropHandle::new(tokio::spawn(keeper.run()));
        self.keepers.insert(chat_id.to_owned(), Running { id: self.next, session_tx, pokes, _task: task });
    }
}

/// One chat's mirror: holds its session's watch and copies what changes,
/// until the copy is caught up.
struct Keeper {
    id: u64,
    chat_id: String,
    device: String,
    doc_host: DocHost,
    sessions: SessionsEngine,
    /// The session the chat is on.
    session_rx: tokio_watch::Receiver<Option<String>>,
    /// Broadcasts for the session, counted.
    pokes: tokio_watch::Receiver<u64>,
    pokes_seen: u64,
    ended: tokio::sync::mpsc::UnboundedSender<Ended>,
    loading: Arc<Semaphore>,
    following: Option<(String, ThreadWatch)>,
    /// The session couldn't be read; look again in a while.
    unread: bool,
    look_again: Duration,
    /// It ended with the copy caught up, from this second on (Unix seconds).
    caught_up_at: Option<i64>,
}

/// What one look at the session found.
#[derive(Default)]
struct Look {
    /// Something waits for the run to write it.
    waiting: bool,
    /// Copies were written.
    wrote: bool,
    caught_up: bool,
}

enum Woke {
    /// A broadcast for the session: Droid moved.
    Poked,
    Other,
}

impl Drop for Keeper {
    /// Tell the supervisor, however the keeper ended (a panic too, so the
    /// chat isn't left without one for good). One it already dropped
    /// doesn't listen for it.
    fn drop(&mut self) {
        let _ = self.ended.send(Ended {
            chat_id: self.chat_id.clone(),
            keeper: self.id,
            pokes_seen: self.pokes_seen,
            caught_up_at: self.caught_up_at,
        });
        KEEPERS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl Keeper {
    async fn run(mut self) {
        // At most one look (and so one write) per commit window, as a run
        // commits what streams (`STREAM_COMMIT_MS`, next_commit in
        // `sessions.rs`): the doc's history keeps every write, so the join's
        // 33 ms frames would be far too many. A change after a quiet spell
        // goes at once.
        let window = Duration::from_millis(STREAM_COMMIT_MS);
        let mut last: Option<tokio::time::Instant> = None;
        let mut quiet_since: Option<tokio::time::Instant> = None;
        self.caught_up_at = loop {
            if self.session_rx.borrow().is_none() {
                break None;
            }
            self.follow().await;
            if let Some(at) = last {
                tokio::time::sleep_until(at + window).await;
            }
            let look = self.mirror();
            let now = tokio::time::Instant::now();
            last = Some(now);
            quiet_since = look.caught_up.then(|| quiet_since.unwrap_or(now));
            let settle_left = quiet_since.map(|since| SETTLE.saturating_sub(now - since));
            if settle_left == Some(Duration::ZERO) && !self.pokes.has_changed().unwrap_or(false) {
                // This look found the copy caught up, and every change the
                // watch showed during the quiet was looked at too. Not the
                // second the quiet began: that is the second the turn
                // ended, which Droid's listing stamps the session with, so
                // every chat would read as moved at the next start.
                break Some(now_secs());
            }
            match self.wait(&look, settle_left).await {
                None => return,
                Some(Woke::Poked) => quiet_since = None,
                Some(Woke::Other) => {}
            }
        };
        // Dropping the watch lets the session go, unless someone else shows
        // it; the supervisor hears of it as the keeper drops.
        self.following = None;
    }

    /// Watch the session the chat is on now (`droid_transcript::watch_again`).
    async fn follow(&mut self) {
        let wanted = self.session_rx.borrow_and_update().clone();
        let following = self.following.as_ref().map(|(id, watch)| (id.as_str(), watch.closed()));
        if !crate::droid_transcript::watch_again(following, wanted.as_deref(), self.unread) {
            return;
        }
        self.following = None;
        self.unread = false;
        let Some(session) = wanted else { return };
        let Ok(_permit) = self.loading.acquire().await else { return };
        match zeron_harness::droid::watch_thread(&session).await {
            Ok(watch) => {
                self.following = Some((session, watch));
                self.look_again = LOOK_AGAIN;
            }
            Err(error) => {
                tracing::debug!(chat = %self.chat_id, %session, %error, "Droid session not readable for the doc's copy");
                self.unread = true;
            }
        }
    }

    /// Copy what the doc lacks.
    fn mirror(&self) -> Look {
        let Some((session, watch)) = &self.following else {
            return Look::default();
        };
        let Some(view) = zeron_harness::droid::thread_view(session).filter(|v| v.loaded) else {
            return Look::default();
        };
        let handle = match self.doc_host.open_local(&self.chat_id) {
            Ok(handle) => handle,
            Err(error) => {
                tracing::warn!(chat = %self.chat_id, %error, "a Droid chat's doc didn't open for its copy");
                return Look::default();
            }
        };
        let entries = match handle.doc().read_entries_shared() {
            Ok(entries) => entries,
            Err(error) => {
                tracing::warn!(chat = %self.chat_id, %error, "a Droid chat's doc didn't read for its copy");
                return Look::default();
            }
        };
        let run = Run::of(&self.sessions, &self.chat_id);
        let plan = plan(&view, &entries, run.writes(&view), &self.device);
        if plan.ops.is_empty() {
            return Look {
                waiting: plan.waiting,
                wrote: false,
                caught_up: caught_up(&view, &plan, run.in_turn(), watch.keeps_for_person()),
            };
        }
        // The copy is for other devices: the doc goes out as a run's does.
        self.doc_host.activate_sync(&handle);
        let doc = handle.writer();
        for op in &plan.ops {
            if let Err(error) = apply(&doc, op) {
                tracing::warn!(chat = %self.chat_id, %error, "a Droid message's copy wasn't written");
            }
        }
        Look { waiting: plan.waiting, wrote: true, caught_up: false }
    }

    /// Until the session or the chat's session may have changed, or it's
    /// time to look again: at what was just written, at what waits for the
    /// run, at a session that couldn't be read, or at the end of the settle
    /// time (`settle_left`, while caught up). `None` once the chat is no
    /// longer mirrored.
    async fn wait(&mut self, look: &Look, settle_left: Option<Duration>) -> Option<Woke> {
        let delay = if self.unread {
            let delay = self.look_again;
            self.look_again = (self.look_again * 2).min(LOOK_AGAIN_MAX);
            delay
        } else if look.wrote {
            Duration::from_millis(STREAM_COMMIT_MS)
        } else if look.waiting {
            LOOK_AGAIN
        } else {
            settle_left.unwrap_or(SETTLE)
        };
        let revisions = self.following.as_mut().map(|(_, watch)| &mut watch.revisions);
        let poked = tokio::select! {
            changed = self.session_rx.changed() => {
                changed.ok()?;
                false
            }
            changed = self.pokes.changed() => {
                changed.ok()?;
                true
            }
            _ = async {
                match revisions {
                    // A watch that closed is watched again.
                    Some(revisions) => { let _ = revisions.changed().await; }
                    None => std::future::pending().await,
                }
            } => false,
            _ = tokio::time::sleep(delay) => false,
        };
        if poked {
            self.pokes_seen = *self.pokes.borrow_and_update();
            return Some(Woke::Poked);
        }
        Some(Woke::Other)
    }
}
