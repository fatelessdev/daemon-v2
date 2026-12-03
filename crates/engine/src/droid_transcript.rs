//! A Droid chat's transcript, read from Droid's daemon as the Factory desktop
//! app reads a session's messages (seam 2 in `factory-parity-ranking.md`: the
//! daemon is the store).
//!
//! The chat doc doesn't hold Droid's messages. It keeps what only Zeron knows:
//! the message as the person typed it, question cards, a run's errors, a
//! subagent's chip and the seams between providers. [`join`] sets those among
//! the session's messages by when they happened and folds a turn's messages
//! into one entry, so a viewer reads the same frames as any other chat's
//! (`WatchDocMessages`, [`watch`]).
use std::{borrow::Cow, sync::Arc, time::Duration};

use futures::{StreamExt, stream::BoxStream};
use tokio::sync::watch as tokio_watch;
use zeron_doc::{
    MessagePart, MessageRole, MessageStatus, SessionMessageEntry, TranscriptBaseline, TranscriptFrame,
    TranscriptUpdate, diff_transcript,
};
use zeron_harness::droid::{
    store::{ThreadView, ThreadWatch},
    thread::Piece,
};
use zeron_proto::{Chat, HarnessId};

use crate::doc_host::{ChatDocHandle, TranscriptSnapshot};

/// How often a streaming transcript goes out. Factory's store tells its
/// transcript of streamed text once per animation frame, with no reveal-rate
/// limiter (`SessionStore.notifyStreamingChange`,
/// `STREAMING_NOTIFY_FALLBACK_MS = 16`). Each frame here joins the whole
/// transcript again, so it goes every other frame (deviation 112); the doc's
/// own 100 ms rhythm read as text arriving in lumps.
const FRAME_EVERY: Duration = Duration::from_millis(33);
/// How often to look again for a session that isn't there or isn't loaded.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

/// Whether a part goes in a Droid chat's doc: everything but what the session
/// itself holds (its text, thinking and tool calls). A subagent's chip stays,
/// since the doc holds its transcript's ref and lifecycle.
pub(crate) fn doc_keeps(part: &MessagePart) -> bool {
    match part {
        MessagePart::Text { .. } | MessagePart::Reasoning { .. } => false,
        MessagePart::Tool { call, .. } => call.is_subagent_spawn(),
        _ => true,
    }
}

/// What of a run's parts its chat doc gets.
pub(crate) fn doc_parts(harness: HarnessId, parts: &[MessagePart]) -> Cow<'_, [MessagePart]> {
    if harness == HarnessId::Droid {
        Cow::Owned(parts.iter().filter(|part| doc_keeps(part)).cloned().collect())
    } else {
        Cow::Borrowed(parts)
    }
}

/// Whether a Droid run's event adds a part its doc keeps, which then needs an
/// entry dated now to fall in the right place among the session's messages.
pub(crate) fn dates_doc_entry(harness: HarnessId, event: &zeron_proto::AgentEvent) -> bool {
    use zeron_proto::AgentEvent;
    harness == HarnessId::Droid
        && matches!(
            event,
            AgentEvent::InputRequested { .. }
                | AgentEvent::Error { .. }
                | AgentEvent::Done { error: Some(_), .. }
                | AgentEvent::GeneratedImage { .. }
                | AgentEvent::Visual { .. }
        )
}

/// One thing on the transcript's timeline.
enum Item {
    Piece(Piece),
    /// A doc entry from before the session's messages: another provider's, in
    /// a chat that switched to Droid.
    Whole(SessionMessageEntry),
}

impl Item {
    fn created_at(&self) -> i64 {
        match self {
            Item::Piece(piece) => piece.created_at,
            Item::Whole(entry) => entry.created_at,
        }
    }
}

/// The chat's transcript: the session's messages, and what its doc adds. With
/// no session read yet, the doc alone.
#[cfg(test)]
pub(crate) fn join(view: Option<&ThreadView>, doc: &[SessionMessageEntry], device: &str) -> Vec<SessionMessageEntry> {
    join_view(view.cloned(), doc, device)
}

/// [`join`] of a view that's the caller's to use up: every frame joins the
/// whole conversation, so it isn't copied a second time on the way.
pub(crate) fn join_view(view: Option<ThreadView>, doc: &[SessionMessageEntry], device: &str) -> Vec<SessionMessageEntry> {
    // The doc's copies of Droid's messages are for readers that have only
    // the synced doc (`droid_mirror`); here the session itself is read. Left
    // in, they'd show twice, and a copy a compaction hid from the session
    // would come back as another provider's history (older than the
    // session's first message).
    let doc: Vec<&SessionMessageEntry> = doc.iter().filter(|e| !crate::droid_mirror::is_mirrored(&e.id)).collect();
    let Some(mut view) = view.filter(|view| view.loaded) else {
        return doc.into_iter().cloned().collect();
    };
    let view = &mut view;
    // The person's messages show as Droid stored them, as the app draws them
    // from the session (a command picked as a chip reads as its `/name`).
    let mut pieces = std::mem::take(&mut view.pieces);
    let view = &*view;
    for piece in &mut pieces {
        for part in &mut piece.parts {
            take_chip(part, &doc);
            open_from_session(part, &view.subagents);
        }
    }
    let first = pieces.first().map(|p| p.created_at);
    let last = pieces.last().map_or(i64::MIN, |p| p.created_at);
    let holds_tool = |id: &str| pieces.iter().any(|p| p.parts.iter().any(|part| part.id() == id));
    // A question the session answered shows from its `AskUser` call; the
    // run's card for it gives way (Factory matches them by their questions,
    // `BDn`).
    let asked: Vec<Vec<&str>> = pieces
        .iter()
        .flat_map(|p| &p.parts)
        .filter_map(|part| match part {
            MessagePart::Input { questions, .. } => Some(questions.iter().map(|q| q.question.as_str()).collect()),
            _ => None,
        })
        .collect();
    let answered_in_session = |part: &MessagePart| match part {
        MessagePart::Input { questions, resolved: true, .. } => {
            let texts: Vec<&str> = questions.iter().map(|q| q.question.as_str()).collect();
            asked.contains(&texts)
        }
        _ => false,
    };
    let mut extra = Vec::new();
    for &entry in &doc {
        if pieces.iter().any(|p| p.id == entry.id) {
            continue;
        }
        // Older than anything the session has: another provider's history.
        if first.is_none_or(|first| entry.created_at < first) {
            extra.push(Item::Whole(entry.clone()));
            continue;
        }
        match entry.role {
            // The session hasn't seen it yet. One it saw under another id (a
            // retried start) is older than what followed it.
            MessageRole::User => {
                if entry.created_at > last {
                    extra.push(Item::Whole(entry.clone()));
                }
            }
            // A seam of its own (a fork's).
            MessageRole::System => extra.push(Item::Whole(entry.clone())),
            MessageRole::Assistant => {
                let parts: Vec<MessagePart> = entry
                    .parts
                    .iter()
                    .filter(|part| doc_keeps(part) && !holds_tool(part.id()) && !answered_in_session(part))
                    .cloned()
                    .collect();
                if !parts.is_empty() {
                    extra.push(Item::Piece(Piece {
                        id: entry.id.clone(),
                        user: false,
                        created_at: entry.created_at,
                        updated_at: entry.created_at,
                        parts,
                    }));
                }
            }
        }
    }
    // A question Droid waits on that no run took (asked while nothing ran,
    // or still open after a restart) shows as an open card at the end, where
    // the composer's question panel finds it; a run's own card for it wins.
    let open_in_doc: Vec<Vec<&str>> = doc
        .iter()
        .flat_map(|e| &e.parts)
        .filter_map(|part| match part {
            MessagePart::Input { questions, resolved: false, .. } => {
                Some(questions.iter().map(|q| q.question.as_str()).collect())
            }
            _ => None,
        })
        .collect();
    for (request, questions) in &view.asked {
        let texts: Vec<&str> = questions.iter().map(|q| q.question.as_str()).collect();
        if open_in_doc.contains(&texts) {
            continue;
        }
        extra.push(Item::Piece(Piece {
            id: format!("asked@{request}"),
            user: false,
            created_at: last.saturating_add(1),
            updated_at: last.saturating_add(1),
            parts: vec![MessagePart::Input {
                id: format!("asked@{request}"),
                request_id: request.clone(),
                questions: questions.clone(),
                resolved: false,
                answers: None,
            }],
        }));
    }
    let mut items: Vec<Item> = pieces.into_iter().map(Item::Piece).collect();
    for item in extra {
        let at = items
            .iter()
            .position(|held| held.created_at() > item.created_at())
            .unwrap_or(items.len());
        items.insert(at, item);
    }
    fold_turns(items, view, device)
}

/// A subagent's chip opens its own session on Droid's daemon, as the app's
/// Subagents panel opens one (any the session started, a past run's too).
fn open_from_session(part: &mut MessagePart, subagents: &[zeron_proto::droid_session::Subagent]) {
    let MessagePart::Tool { id, call, subagent_ref, subagent_status, .. } = part else {
        return;
    };
    if !call.is_subagent_spawn() {
        return;
    }
    let Some(subagent) = subagents.iter().find(|s| s.tool_use_id.as_deref() == Some(id.as_str())) else {
        return;
    };
    *subagent_ref = Some(zeron_proto::droid_session::session_transcript_id(&subagent.session_id));
    *subagent_status = Some(match subagent.status.as_str() {
        "failed" | "cancelled" => zeron_doc::SubagentStatus::Failed,
        "completed" => zeron_doc::SubagentStatus::Done,
        _ => zeron_doc::SubagentStatus::Running,
    });
}

/// A subagent's ref, status and tail, which its chip in the doc keeps.
fn take_chip(part: &mut MessagePart, doc: &[&SessionMessageEntry]) {
    let MessagePart::Tool { id, subagent_ref, subagent_status, subagent_tail, .. } = part else {
        return;
    };
    let chip = doc.iter().flat_map(|e| &e.parts).find_map(|p| match p {
        MessagePart::Tool { id: chip, subagent_ref, subagent_status, subagent_tail, .. } if chip == id => {
            Some((subagent_ref, subagent_status, subagent_tail))
        }
        _ => None,
    });
    if let Some((reference, status, tail)) = chip {
        *subagent_ref = reference.clone();
        *subagent_status = *status;
        *subagent_tail = tail.clone();
    }
}

/// A turn's messages make one entry, as a Zeron transcript draws a turn: the
/// person's message starts a new one. The entry takes its first message's id,
/// so it stays put as the turn grows.
fn fold_turns(items: Vec<Item>, view: &ThreadView, device: &str) -> Vec<SessionMessageEntry> {
    let mut entries: Vec<SessionMessageEntry> = Vec::new();
    // The open turn's start (the person's message that began it, as a Zeron
    // turn is timed from the send and as the mirror times it, droid_mirror.rs;
    // else its own first message), its last activity and whether it was
    // stopped.
    let mut open: Option<(i64, i64, bool)> = None;
    let close = |entries: &mut Vec<SessionMessageEntry>, open: &mut Option<(i64, i64, bool)>, live: bool| {
        let Some((started_at, updated_at, stopped)) = open.take() else {
            return;
        };
        let Some(entry) = entries.last_mut() else {
            return;
        };
        entry.status = Some(if live {
            MessageStatus::Streaming
        } else if stopped {
            MessageStatus::Aborted
        } else {
            MessageStatus::Complete
        });
        entry.duration_ms = (!live).then_some((updated_at - started_at).max(0));
    };
    for item in items {
        match item {
            Item::Whole(entry) => {
                close(&mut entries, &mut open, false);
                entries.push(entry);
            }
            Item::Piece(piece) if piece.user => {
                close(&mut entries, &mut open, false);
                entries.push(SessionMessageEntry {
                    id: piece.id,
                    role: MessageRole::User,
                    parts: piece.parts,
                    created_at: piece.created_at,
                    device_id: device.to_owned(),
                    status: Some(MessageStatus::Complete),
                    continuation_of: None,
                    duration_ms: None,
                });
            }
            Item::Piece(piece) => {
                let stopped = view.stopped_at.as_deref() == Some(piece.id.as_str());
                match &mut open {
                    Some((_, updated_at, was_stopped)) => {
                        *updated_at = piece.updated_at.max(*updated_at);
                        *was_stopped |= stopped;
                        if let Some(entry) = entries.last_mut() {
                            entry.parts.extend(piece.parts);
                        }
                    }
                    None => {
                        let started_at = entries
                            .last()
                            .filter(|e| e.role == MessageRole::User)
                            .map_or(piece.created_at, |e| e.created_at.min(piece.created_at));
                        open = Some((started_at, piece.updated_at, stopped));
                        // A turn that opens on a tool call is first a
                        // stand-in named for the call, then the saved reply
                        // under its own id. The entry keeps one name through
                        // that, or every row of the turn is drawn again when
                        // the reply is saved (its card would arrive twice).
                        let id = match piece.parts.first() {
                            Some(MessagePart::Tool { id: call, .. }) => zeron_harness::droid::thread::stand_in_id(call),
                            _ => piece.id,
                        };
                        entries.push(SessionMessageEntry {
                            id,
                            role: MessageRole::Assistant,
                            parts: piece.parts,
                            created_at: piece.created_at,
                            device_id: device.to_owned(),
                            status: None,
                            continuation_of: None,
                            duration_ms: None,
                        });
                    }
                }
            }
        }
    }
    close(&mut entries, &mut open, view.working);
    entries
}

/// Whether `chat` reads its transcript from Droid's daemon.
pub(crate) fn is_droid_chat(chat: &Chat) -> bool {
    chat.config.as_ref().is_some_and(|c| c.harness == HarnessId::Droid)
}

/// The Droid session a chat runs on, if it has one yet.
pub(crate) fn session_of(chat: &Chat) -> Option<String> {
    let owner = chat.harness_session_harness.as_deref();
    chat.harness_session_id
        .clone()
        .filter(|id| !id.is_empty())
        .filter(|_| owner.is_none_or(|o| o == HarnessId::Droid.as_str()))
}

/// What a watch shows: a Droid chat (its session and what its doc adds), or a
/// bare session on Droid's daemon (a subagent's, a workstream agent's), as
/// the desktop app opens any session from the daemon.
enum Source {
    Chat {
        chat_id: String,
        workspace: crate::workspace_host::WorkspaceHost,
        doc: Arc<zeron_doc::SessionDoc>,
        snapshots: tokio_watch::Receiver<TranscriptSnapshot>,
    },
    Session(String),
}

/// The transcript id a bare Droid session is watched under
/// (`WatchDocMessages`), for the views that show one.
pub(crate) const SESSION_PREFIX: &str = zeron_proto::droid_session::SESSION_TRANSCRIPT_PREFIX;

struct Watch {
    source: Source,
    device: String,
    session: Option<(String, ThreadWatch)>,
    previous: Option<Vec<SessionMessageEntry>>,
    usage: Option<zeron_proto::ContextUsage>,
    /// The chat's session could not be read; look again in a while.
    unread: bool,
    /// Where a person's images from the session are kept as files.
    uploads: crate::uploads::Uploads,
    /// Each image's file once kept, by its part's id (`None`: refused).
    images: std::collections::HashMap<String, Option<String>>,
    /// How long the last frame took to put together.
    cost: Duration,
    /// The workspace's chats, for a chat's watch: the chat's row is where
    /// its session appears (its first run's), so the reply starts showing as
    /// the session does, not at the next look.
    chats: Option<tokio_watch::Receiver<Vec<Chat>>>,
}

impl Watch {
    /// Follow the session the chat is on now.
    async fn follow_session(&mut self) {
        let wanted = match &self.source {
            Source::Chat { chat_id, workspace, .. } => workspace.chat(chat_id).ok().flatten().as_ref().and_then(session_of),
            Source::Session(id) => Some(id.clone()),
        };
        let following = self.session.as_ref().map(|(id, watch)| (id.as_str(), watch.closed()));
        if !watch_again(following, wanted.as_deref(), self.unread) {
            return;
        }
        self.unread = false;
        self.session = match wanted {
            None => None,
            Some(id) => match zeron_harness::droid::watch_thread(&id).await {
                Ok(watch) => Some((id, watch)),
                Err(error) => {
                    tracing::debug!(session = %id, %error, "Droid session not readable yet");
                    self.unread = true;
                    None
                }
            },
        };
    }

    fn entries(&mut self) -> Vec<SessionMessageEntry> {
        let view = self
            .session
            .as_ref()
            .and_then(|(id, _)| zeron_harness::droid::thread_view(id));
        let doc: Vec<SessionMessageEntry> = match &self.source {
            Source::Chat { snapshots, .. } => snapshots.borrow().entries.iter().map(|entry| (**entry).clone()).collect(),
            Source::Session(_) => Default::default(),
        };
        let mut entries = join_view(view, &doc, &self.device);
        // A mission worker's chat: its assignment is its orchestrator's.
        if let Source::Chat { chat_id, workspace, .. } = &self.source
            && let Some(chat) = workspace.chat(chat_id).ok().flatten()
            && chat.child_kind == Some(zeron_proto::ChildKind::Worker)
            && let Some(orchestrator) = chat
                .parent_chat_id
                .as_deref()
                .and_then(|parent| workspace.chat(parent).ok().flatten())
                .and_then(|parent| parent.harness_session_id)
        {
            crate::droid_child::attribute_assignment(&mut entries, &orchestrator);
        }
        if let Some((session, _)) = &self.session {
            let session = session.clone();
            for entry in entries.iter_mut().filter(|e| e.role == MessageRole::User) {
                self.attach_images(&session, entry);
            }
        }
        entries
    }

    /// A person's images Droid holds only in the message (one sent from
    /// Factory's app, say), kept as files and named in the message's
    /// attachment trailer, which is how a Zeron transcript shows a person's
    /// images. A message sent from Daemon names its files already.
    fn attach_images(&mut self, session: &str, entry: &mut SessionMessageEntry) {
        let images: Vec<(String, String)> = entry
            .parts
            .iter()
            .filter_map(|part| match part {
                MessagePart::Image { id, path, name, .. } if path.is_empty() => Some((id.clone(), name.clone())),
                _ => None,
            })
            .collect();
        if images.is_empty() {
            return;
        }
        entry.parts.retain(|part| !matches!(part, MessagePart::Image { path, .. } if path.is_empty()));
        let named = entry.parts.iter().any(
            |part| matches!(part, MessagePart::Text { text, .. } if text.contains(crate::doc_host::ATTACHMENT_PROMPT_HEADER)),
        );
        if named {
            return;
        }
        let paths: Vec<String> = images
            .into_iter()
            .filter_map(|(id, name)| {
                let uploads = &self.uploads;
                self.images
                    .entry(id.clone())
                    .or_insert_with(|| keep_image(uploads, session, &id, &name))
                    .clone()
            })
            .collect();
        if paths.is_empty() {
            return;
        }
        let refs: Vec<String> = paths.iter().map(|p| format!("- {p}")).collect();
        let trailer = format!("{}\n{}", crate::doc_host::ATTACHMENT_PROMPT_HEADER, refs.join("\n"));
        match entry.parts.iter_mut().rev().find_map(|part| match part {
            MessagePart::Text { text, .. } => Some(text),
            _ => None,
        }) {
            Some(text) => *text = format!("{text}\n\n{trailer}"),
            None => entry.parts.push(MessagePart::Text {
                id: format!("images@{}", entry.id),
                text: format!("{}\n\n{trailer}", crate::doc_host::ATTACHMENT_ONLY_PROMPT),
            }),
        }
    }

    /// The next frame worth sending.
    async fn next_frame(&mut self) -> Option<serde_json::Value> {
        loop {
            self.follow_session().await;
            let began = std::time::Instant::now();
            let entries = self.entries();
            let usage = match &self.source {
                Source::Chat { doc, .. } => doc.context_usage(),
                Source::Session(_) => None,
            };
            let (frame, baseline) = match &self.previous {
                None => (TranscriptFrame::reset(&entries), Some(TranscriptBaseline::capture(&entries))),
                Some(previous) => (diff_transcript(previous, &entries), None),
            };
            let first = self.previous.is_none();
            self.previous = Some(entries);
            self.cost = began.elapsed();
            if first || !frame.is_empty_delta() || usage != self.usage {
                self.usage = usage;
                return serde_json::to_value(TranscriptUpdate {
                    frame,
                    context_usage: usage,
                    replay_baseline: baseline,
                })
                .ok();
            }
            self.wait().await?;
        }
    }

    /// Until something may have changed, at most one frame's worth of changes
    /// at a time.
    async fn wait(&mut self) -> Option<()> {
        let poll = self.session.is_none() || self.unread;
        let revisions = self.session.as_mut().map(|(_, watch)| &mut watch.revisions);
        let chats = self.chats.as_mut().filter(|_| poll);
        let mut chats_ended = false;
        let snapshots = match &mut self.source {
            Source::Chat { snapshots, .. } => Some(snapshots),
            Source::Session(_) => None,
        };
        tokio::select! {
            changed = async {
                match snapshots {
                    Some(snapshots) => snapshots.changed().await,
                    None => std::future::pending().await,
                }
            } => changed.ok()?,
            _ = async {
                match revisions {
                    // A session whose stream ended is looked for again.
                    Some(revisions) => { let _ = revisions.changed().await; }
                    None => std::future::pending().await,
                }
            } => {}
            ended = async {
                match chats {
                    Some(chats) => chats.changed().await.is_err(),
                    None => std::future::pending().await,
                }
            } => chats_ended = ended,
            _ = tokio::time::sleep(LOOK_AGAIN), if poll => {}
        }
        if chats_ended {
            self.chats = None;
        }
        // A frame joins the whole transcript, so a very long chat's frames
        // come as often as it can afford: at most a quarter of the time.
        tokio::time::sleep(FRAME_EVERY.max(self.cost * 3)).await;
        Some(())
    }
}

/// Whether the chat watches its session afresh: it moved to another session,
/// the last try couldn't read it, or the watch it follows closed with its
/// connection, so the chat follows the session on the next one
/// (`DroidReconnect.tla`, `Rewatch`). `following` is the session watched now
/// and whether its watch closed.
pub(crate) fn watch_again(following: Option<(&str, bool)>, wanted: Option<&str>, unread: bool) -> bool {
    match following {
        Some((id, closed)) => Some(id) != wanted || unread || closed,
        None => wanted.is_some() || unread,
    }
}

/// A person's image from the session as a file in the uploads store.
fn keep_image(uploads: &crate::uploads::Uploads, session: &str, part: &str, name: &str) -> Option<String> {
    use base64::Engine as _;
    let (_, data) = zeron_harness::droid::thread_image(session, part)?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).ok()?;
    match uploads.store_shown_image(&format!("droid-{session}-{part}"), name, &bytes) {
        Ok(image) => Some(image.path),
        Err(error) => {
            tracing::debug!(%session, %part, %error, "a Droid message's image isn't kept");
            None
        }
    }
}

/// `WatchDocMessages` for a Droid chat: its transcript now, then each change.
/// A session that goes away leaves the watch on the doc until it can be read
/// again, and the session a chat moves to (its first run's, say) is followed.
pub(crate) fn watch(
    chat: &Chat,
    handle: &ChatDocHandle,
    workspace: crate::workspace_host::WorkspaceHost,
    uploads: crate::uploads::Uploads,
) -> BoxStream<'static, serde_json::Value> {
    let source = Source::Chat {
        chat_id: chat.id.clone(),
        workspace,
        doc: handle.doc_arc(),
        snapshots: handle.watch_messages(),
    };
    let chats = match &source {
        Source::Chat { workspace, .. } => Some(workspace.watch_chats()),
        Source::Session(_) => None,
    };
    stream(source, chat.device_id.clone(), uploads, chats)
}

/// `WatchDocMessages` for a bare Droid session (`droid-session:{id}`): its
/// conversation from the daemon alone, as the desktop app shows a subagent or
/// a workstream agent's session.
pub(crate) fn watch_session(
    session: &str,
    device: String,
    uploads: crate::uploads::Uploads,
) -> BoxStream<'static, serde_json::Value> {
    stream(Source::Session(session.to_owned()), device, uploads, None)
}

/// A chat's transcript across a change of provider. Which transcript a chat
/// has (its doc, or its session on Droid's daemon) is chosen when the watch
/// opens, and a chat can become a Droid chat after that: a new chat's row is
/// stamped with its provider only as its first message is dispatched, and a
/// chat may switch provider between turns. A watch left on the doc showed
/// the person's message and never the reply, until the chat was opened
/// again. `first` is the stream picked for the chat as it was (`droid`);
/// `pick` gives the stream for the chat as it is now, whose first frame is a
/// reset.
pub(crate) fn following_provider(
    chat_id: String,
    droid: bool,
    first: BoxStream<'static, serde_json::Value>,
    workspace: &crate::workspace_host::WorkspaceHost,
    pick: impl Fn(&Chat) -> Option<BoxStream<'static, serde_json::Value>> + Send + 'static,
) -> BoxStream<'static, serde_json::Value> {
    use futures::StreamExt as _;
    struct Following<P> {
        chat_id: String,
        droid: bool,
        stream: BoxStream<'static, serde_json::Value>,
        chats: tokio_watch::Receiver<Vec<Chat>>,
        /// The workspace's watch ended: the stream it has plays out.
        settled: bool,
        /// The chat may have changed since the stream was picked.
        look: bool,
        pick: P,
    }
    let following = Following { chat_id, droid, stream: first, chats: workspace.watch_chats(), settled: false, look: true, pick };
    futures::stream::unfold(following, |mut f| async move {
        loop {
            if std::mem::take(&mut f.look) {
                let chat = f.chats.borrow_and_update().iter().find(|chat| chat.id == f.chat_id).cloned();
                if let Some(chat) = chat
                    && provider_changed(f.droid, &chat)
                    && let Some(next) = (f.pick)(&chat)
                {
                    f.droid = !f.droid;
                    f.stream = next;
                }
            }
            tokio::select! {
                frame = f.stream.next() => return frame.map(|frame| (frame, f)),
                changed = f.chats.changed(), if !f.settled => match changed {
                    Ok(()) => f.look = true,
                    Err(_) => f.settled = true,
                },
            }
        }
    })
    .boxed()
}

/// Whether a watch picked for a chat that was (or wasn't) a Droid chat now
/// shows the wrong transcript.
fn provider_changed(droid: bool, chat: &Chat) -> bool {
    is_droid_chat(chat) != droid
}

fn stream(
    source: Source,
    device: String,
    uploads: crate::uploads::Uploads,
    chats: Option<tokio_watch::Receiver<Vec<Chat>>>,
) -> BoxStream<'static, serde_json::Value> {
    let watch = Watch {
        source,
        device,
        session: None,
        previous: None,
        usage: None,
        unread: false,
        uploads,
        images: Default::default(),
        cost: Duration::ZERO,
        chats,
    };
    futures::stream::unfold(watch, |mut watch| async move {
        if watch.previous.is_some() {
            watch.wait().await?;
        }
        let frame = watch.next_frame().await?;
        Some((frame, watch))
    })
    .boxed()
}

#[cfg(test)]
mod tests {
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
}
