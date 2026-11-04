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

/// How often a streaming transcript goes out: the doc's own commit rhythm.
const FRAME_EVERY: Duration = Duration::from_millis(100);
/// How often to look again for a session that isn't there or isn't loaded.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

/// Whether a part goes in a Droid chat's doc: everything but what the session
/// itself holds (its text, thinking and tool calls). A subagent's chip stays,
/// since the doc holds its transcript's ref and lifecycle.
fn doc_keeps(part: &MessagePart) -> bool {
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
pub(crate) fn join(view: Option<&ThreadView>, doc: &[SessionMessageEntry], device: &str) -> Vec<SessionMessageEntry> {
    let Some(view) = view.filter(|view| view.loaded) else {
        return doc.to_vec();
    };
    let mut pieces = view.pieces.clone();
    for piece in &mut pieces {
        if piece.user
            && let Some(entry) = doc.iter().find(|e| e.id == piece.id && e.role == MessageRole::User)
        {
            // The message as typed: chips and images, which Droid has as text.
            piece.parts = entry.parts.clone();
        }
        for part in &mut piece.parts {
            take_chip(part, doc);
        }
    }
    let first = pieces.first().map(|p| p.created_at);
    let last = pieces.last().map_or(i64::MIN, |p| p.created_at);
    let holds_tool = |id: &str| pieces.iter().any(|p| p.parts.iter().any(|part| part.id() == id));
    let mut extra = Vec::new();
    for entry in doc {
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
                    .filter(|part| doc_keeps(part) && !holds_tool(part.id()))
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

/// A subagent's ref, status and tail, which its chip in the doc keeps.
fn take_chip(part: &mut MessagePart, doc: &[SessionMessageEntry]) {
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
    // The open turn's last activity and whether it was stopped.
    let mut open: Option<(i64, bool)> = None;
    let close = |entries: &mut Vec<SessionMessageEntry>, open: &mut Option<(i64, bool)>, live: bool| {
        let Some((updated_at, stopped)) = open.take() else {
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
        entry.duration_ms = (!live).then_some((updated_at - entry.created_at).max(0));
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
                    Some((updated_at, was_stopped)) => {
                        *updated_at = piece.updated_at.max(*updated_at);
                        *was_stopped |= stopped;
                        if let Some(entry) = entries.last_mut() {
                            entry.parts.extend(piece.parts);
                        }
                    }
                    None => {
                        open = Some((piece.updated_at, stopped));
                        entries.push(SessionMessageEntry {
                            id: piece.id,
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
fn session_of(chat: &Chat) -> Option<String> {
    let owner = chat.harness_session_harness.as_deref();
    chat.harness_session_id
        .clone()
        .filter(|id| !id.is_empty())
        .filter(|_| owner.is_none_or(|o| o == HarnessId::Droid.as_str()))
}

struct Watch {
    chat_id: String,
    device: String,
    workspace: crate::workspace_host::WorkspaceHost,
    doc: Arc<zeron_doc::SessionDoc>,
    snapshots: tokio_watch::Receiver<TranscriptSnapshot>,
    session: Option<(String, ThreadWatch)>,
    previous: Option<Vec<SessionMessageEntry>>,
    usage: Option<zeron_proto::ContextUsage>,
    /// The chat's session could not be read; look again in a while.
    unread: bool,
}

impl Watch {
    /// Follow the session the chat is on now.
    async fn follow_session(&mut self) {
        let wanted = self.workspace.chat(&self.chat_id).ok().flatten().as_ref().and_then(session_of);
        if self.session.as_ref().map(|(id, _)| id) == wanted.as_ref() && !self.unread {
            return;
        }
        self.unread = false;
        self.session = match wanted {
            None => None,
            Some(id) => match zeron_harness::droid::watch_thread(&id).await {
                Ok(watch) => Some((id, watch)),
                Err(error) => {
                    tracing::debug!(chat = %self.chat_id, session = %id, %error, "Droid session not readable yet");
                    self.unread = true;
                    None
                }
            },
        };
    }

    fn entries(&self) -> Vec<SessionMessageEntry> {
        let view = self
            .session
            .as_ref()
            .and_then(|(id, _)| zeron_harness::droid::thread_view(id));
        let doc = self.snapshots.borrow().entries.clone();
        join(view.as_ref(), &doc, &self.device)
    }

    /// The next frame worth sending.
    async fn next_frame(&mut self) -> Option<serde_json::Value> {
        loop {
            self.follow_session().await;
            let entries = self.entries();
            let usage = self.doc.context_usage();
            let (frame, baseline) = match &self.previous {
                None => (TranscriptFrame::reset(&entries), Some(TranscriptBaseline::capture(&entries))),
                Some(previous) => (diff_transcript(previous, &entries), None),
            };
            let first = self.previous.is_none();
            self.previous = Some(entries);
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
        tokio::select! {
            changed = self.snapshots.changed() => changed.ok()?,
            _ = async {
                match revisions {
                    // A session whose stream ended is looked for again.
                    Some(revisions) => { let _ = revisions.changed().await; }
                    None => std::future::pending().await,
                }
            } => {}
            _ = tokio::time::sleep(LOOK_AGAIN), if poll => {}
        }
        tokio::time::sleep(FRAME_EVERY).await;
        Some(())
    }
}

/// `WatchDocMessages` for a Droid chat: its transcript now, then each change.
/// A session that goes away leaves the watch on the doc until it can be read
/// again, and the session a chat moves to (its first run's, say) is followed.
pub(crate) fn watch(
    chat: &Chat,
    handle: &ChatDocHandle,
    workspace: crate::workspace_host::WorkspaceHost,
) -> BoxStream<'static, serde_json::Value> {
    let watch = Watch {
        chat_id: chat.id.clone(),
        device: chat.device_id.clone(),
        workspace,
        doc: handle.doc_arc(),
        snapshots: handle.watch_messages(),
        session: None,
        previous: None,
        usage: None,
        unread: false,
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

    fn piece(id: &str, user: bool, at: i64, parts: Vec<MessagePart>) -> Piece {
        Piece { id: id.into(), user, created_at: at, updated_at: at, parts }
    }

    fn view(pieces: Vec<Piece>) -> ThreadView {
        ThreadView { pieces, working: false, loaded: true, stopped_at: None }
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
        assert_eq!(joined[1].duration_ms, Some(1), "from its first message to its last");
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
    fn the_message_as_typed_replaces_what_droid_has() {
        let typed = text("t0", "@@cmd:foo@@ please");
        let view = view(vec![piece("u1", true, 5, vec![text("t0@u1", "/foo please")])]);
        let doc = [entry("u1", MessageRole::User, 5, vec![typed.clone()])];
        assert_eq!(join(Some(&view), &doc, "d")[0].parts, [typed]);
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
    fn with_no_session_read_the_doc_shows_alone() {
        let doc = [entry("u1", MessageRole::User, 1, vec![text("t", "hi")])];
        assert_eq!(join(None, &doc, "d"), doc);
        let unread = ThreadView { pieces: vec![], working: false, loaded: false, stopped_at: None };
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
