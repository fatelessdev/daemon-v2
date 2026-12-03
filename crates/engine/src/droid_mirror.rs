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
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use futures::StreamExt;
use tokio::sync::{Semaphore, watch as tokio_watch};
use tokio_util::task::AbortOnDropHandle;
use zeron_doc::{
    DocError, MessagePart, MessageRole, MessageStatus, STREAM_COMMIT_MS, SegmentWriter, SessionDoc,
    SessionMessageEntry,
};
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

fn entry_id(message: &str) -> String {
    format!("{PREFIX}{message}")
}

/// One write the doc needs.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Op {
    /// A new entry, just before the entry named (`None`: at the end).
    Insert { before: Option<String>, entry: SessionMessageEntry },
    /// An entry's parts, from what the doc holds (`written`) to `parts`.
    Sync { id: String, written: Vec<MessagePart>, parts: Vec<MessagePart> },
    Status { id: String, status: MessageStatus },
    /// How long the entry's turn took (`durationMs`), on an entry already
    /// written; a new entry carries it in itself.
    Duration { id: String, ms: i64 },
}

/// What [`plan`] found.
#[derive(Debug, Default)]
pub(crate) struct Plan {
    pub ops: Vec<Op>,
    /// Something was held back for the run to write (see [`plan`]): look
    /// again in a while, since the run may end without the session moving.
    pub waiting: bool,
}

/// The doc as the plan goes: the entries, where each is, and which entries
/// hold each part.
struct Sim {
    entries: Vec<Arc<SessionMessageEntry>>,
    at: HashMap<String, usize>,
    holders: HashMap<String, Vec<String>>,
}

impl Sim {
    fn new(doc: &[Arc<SessionMessageEntry>]) -> Self {
        let mut sim = Self { entries: doc.to_vec(), at: HashMap::new(), holders: HashMap::new() };
        sim.reindex();
        for entry in doc {
            for part in &entry.parts {
                sim.holders.entry(part.id().to_owned()).or_default().push(entry.id.clone());
            }
        }
        sim
    }

    fn reindex(&mut self) {
        self.at = self.entries.iter().enumerate().map(|(i, e)| (e.id.clone(), i)).collect();
    }

    fn get(&self, id: &str) -> Option<&Arc<SessionMessageEntry>> {
        self.at.get(id).map(|&i| &self.entries[i])
    }

    fn insert(&mut self, at: usize, entry: SessionMessageEntry) {
        for part in &entry.parts {
            self.holders.entry(part.id().to_owned()).or_default().push(entry.id.clone());
        }
        let appended = at >= self.entries.len();
        self.entries.insert(at.min(self.entries.len()), Arc::new(entry));
        if appended {
            let last = self.entries.len() - 1;
            self.at.insert(self.entries[last].id.clone(), last);
        } else {
            self.reindex();
        }
    }

    fn set_parts(&mut self, id: &str, parts: Vec<MessagePart>) {
        let Some(&i) = self.at.get(id) else { return };
        for part in &self.entries[i].parts {
            if let Some(held) = self.holders.get_mut(part.id()) {
                held.retain(|e| e != id);
            }
        }
        for part in &parts {
            self.holders.entry(part.id().to_owned()).or_default().push(id.to_owned());
        }
        Arc::make_mut(&mut self.entries[i]).parts = parts;
    }

    fn set_status(&mut self, id: &str, status: MessageStatus) {
        if let Some(&i) = self.at.get(id) {
            Arc::make_mut(&mut self.entries[i]).status = Some(status);
        }
    }

    /// Whether an entry other than `own` holds a part by this id.
    fn held_elsewhere(&self, part: &str, own: Option<&str>) -> bool {
        self.holders.get(part).is_some_and(|held| held.iter().any(|e| Some(e.as_str()) != own))
    }
}

/// What the doc lacks of Droid's session `view`, given the doc's `entries`.
///
/// - One entry per Droid message, named [`entry_id`]. A message whose id is
///   already an entry (the person's message as typed in Daemon, whose doc id
///   is the id Droid got) isn't copied, so it never shows twice.
/// - A part some entry of the doc already holds is left out: a run's
///   subagent chip, a question a run asked (matched by its questions, as the
///   join's `answered_in_session` matches them). While a run writes the
///   turn (`run_live`, [`Run::writes`]), what a run's doc keeps (chips, questions, errors) in
///   the turn now waits: the run writes it itself, and the copy losing that
///   race would show it twice.
/// - A stand-in Droid opened for a streamed call keeps its entry when the
///   saved reply takes its place: the reply takes over an orphaned copy that
///   holds one of its parts.
/// - A new entry continues the turn's root (`continuationOf`) only when it
///   lands right after the turn's last copy, so a stock reader, which joins a
///   continuation onto its root wherever it sits, keeps everything in order.
/// - The root shows the turn's status: streaming while Droid works on it,
///   aborted where Droid was stopped, else complete.
/// - Parts leave only the live entry (Droid took the message back), and an
///   entry Droid retracted is emptied, never deleted (the doc has no entry
///   removal). A compaction hides what's above its boundary, and those copies
///   stay as written: they're older than the session's first message.
/// - Text only grows by appending, as the run's writer appends; parts keep the
///   order they were written in, so the writer's diff never rewrites a part.
/// - A new entry goes among the doc's entries by when it happened, as the join
///   sets the doc's entries among the session's messages, but after a live
///   writer's entry; while a run is live, always at the end, since the run's
///   writer holds its entry by index.
/// - A finished turn's last copy says how long the turn took ([`durations`]).
///
/// Planning the doc this plan writes gives no ops.
pub(crate) fn plan(view: &ThreadView, doc: &[Arc<SessionMessageEntry>], run_live: bool, device: &str) -> Plan {
    let mut plan = Plan::default();
    if !view.loaded {
        return plan;
    }
    let pieces = &view.pieces;
    let mut sim = Sim::new(doc);
    let live = view.working.then(|| pieces.last()).flatten().filter(|p| !p.user).map(|p| p.id.as_str());
    let turn_start = pieces.iter().rposition(|p| p.user).map_or(0, |i| i + 1);
    // Each piece's turn: how many of the person's messages came before it.
    let turns: Vec<usize> = pieces
        .iter()
        .scan(0, |n, p| {
            *n += usize::from(p.user);
            Some(*n)
        })
        .collect();
    let piece_ids: HashSet<&str> = pieces.iter().map(|p| p.id.as_str()).collect();
    let own_ids: HashSet<String> = pieces.iter().map(|p| entry_id(&p.id)).collect();
    // A run's questions, by their texts: a session's answered `AskUser` for
    // one of these is the run's card again.
    let asked: Vec<Vec<String>> = doc
        .iter()
        .filter(|e| !is_mirrored(&e.id))
        .flat_map(|e| &e.parts)
        .filter_map(|part| match part {
            MessagePart::Input { questions, .. } => Some(questions.iter().map(|q| q.question.clone()).collect()),
            _ => None,
        })
        .collect();
    // Which piece each entry stands for.
    let mut owner: HashMap<String, usize> = HashMap::new();
    let mut anchor: Option<String> = None;
    // The entry of the person's message that began each turn.
    let mut began: HashMap<usize, String> = HashMap::new();
    for (i, piece) in pieces.iter().enumerate() {
        if piece.user {
            if sim.at.contains_key(&piece.id) {
                anchor = Some(piece.id.clone());
                began.insert(turns[i], piece.id.clone());
                continue;
            }
            if let Some(typed) = typed_as_another(&sim, pieces, i, &piece_ids) {
                began.insert(turns[i], typed.clone());
                anchor = Some(typed);
                continue;
            }
        }
        let own = Some(entry_id(&piece.id))
            .filter(|id| sim.at.contains_key(id))
            .or_else(|| adopt(&sim, piece, &own_ids, &owner));
        let is_live = live == Some(piece.id.as_str());
        let waits = !piece.user && run_live && i >= turn_start;
        let mut desired = Vec::new();
        for part in &piece.parts {
            let Some(part) = as_doc_reads(part) else { continue };
            if sim.held_elsewhere(part.id(), own.as_deref()) || asked_by_run(&asked, &part) {
                continue;
            }
            if waits && crate::droid_transcript::doc_keeps(&part) {
                plan.waiting = true;
                continue;
            }
            desired.push(part);
        }
        match own {
            Some(id) => {
                let held = sim.get(&id).map(|e| e.parts.clone()).unwrap_or_default();
                let target = reconcile(&held, &desired, is_live);
                if target != held {
                    plan.ops.push(Op::Sync { id: id.clone(), written: held, parts: target.clone() });
                    sim.set_parts(&id, target);
                }
                owner.insert(id.clone(), i);
                if piece.user {
                    began.insert(turns[i], id.clone());
                }
                anchor = Some(id);
            }
            None if desired.is_empty() => {}
            None => {
                let id = entry_id(&piece.id);
                let at = if run_live { sim.entries.len() } else { place(&sim, anchor.as_deref(), piece.created_at) };
                let continuation_of = (!piece.user)
                    .then(|| at.checked_sub(1).map(|p| &sim.entries[p]))
                    .flatten()
                    .filter(|prev| is_mirrored(&prev.id) && prev.role == MessageRole::Assistant)
                    // A copy of an earlier turn's message isn't this turn's.
                    .filter(|prev| owner.get(&prev.id).is_none_or(|&p| turns[p] == turns[i]))
                    .map(|prev| prev.continuation_of.clone().unwrap_or_else(|| prev.id.clone()));
                let status = if piece.user || !is_live {
                    MessageStatus::Complete
                } else {
                    MessageStatus::Streaming
                };
                let entry = SessionMessageEntry {
                    id: id.clone(),
                    role: if piece.user { MessageRole::User } else { MessageRole::Assistant },
                    parts: desired,
                    created_at: piece.created_at,
                    device_id: device.to_owned(),
                    status: Some(status),
                    continuation_of,
                    duration_ms: None,
                };
                let before = sim.entries.get(at).map(|e| e.id.clone());
                plan.ops.push(Op::Insert { before, entry: entry.clone() });
                sim.insert(at, entry);
                owner.insert(id.clone(), i);
                if piece.user {
                    began.insert(turns[i], id.clone());
                }
                anchor = Some(id);
            }
        }
    }
    // A live copy no message stands for any more, and newer than the
    // session's first message (a compaction hides only older ones): Droid
    // took it back, so its parts go.
    if let Some(first) = pieces.first().map(|p| p.created_at) {
        let retracted: Vec<(String, Vec<MessagePart>)> = sim
            .entries
            .iter()
            .filter(|e| is_mirrored(&e.id) && e.status == Some(MessageStatus::Streaming))
            .filter(|e| !owner.contains_key(&e.id) && e.created_at >= first && !e.parts.is_empty())
            .map(|e| (e.id.clone(), e.parts.clone()))
            .collect();
        for (id, written) in retracted {
            plan.ops.push(Op::Sync { id: id.clone(), written, parts: Vec::new() });
            sim.set_parts(&id, Vec::new());
        }
    }
    statuses(&mut plan, &mut sim, view, &owner, live);
    // The turn Droid is on is still going while it works or a run here
    // writes it.
    let open = (run_live || view.working).then(|| turns.last().copied()).flatten();
    durations(&mut plan, &sim, pieces, &turns, &owner, &began, open);
    plan
}

/// A finished turn's duration (`durationMs`) on its last copy, where a stock
/// reader takes it when it joins the turn's entries (`join_continuation_*`:
/// the last one with a duration wins). Measured as a run measures its turn
/// (`SegmentWriter::finish`, counted from when the turn began) but by Droid's
/// own times, so a history fill hours later still says how long the turn
/// took: from the person's message that began it (else its first message) to
/// its last activity, the latest `updatedAt` of its messages, as the join's
/// `fold_turns` takes it. A stopped turn gets one too, as there.
///
/// Written once, never changed: a turn later carried on (a wake with no
/// message of the person's) gets it again on its new last copy. Not on the
/// turn still going (`open`), and not on a turn a run here stamps itself: an
/// entry of the run's in the turn has a duration, or is still being written.
fn durations(
    plan: &mut Plan,
    sim: &Sim,
    pieces: &[zeron_harness::droid::thread::Piece],
    turns: &[usize],
    owner: &HashMap<String, usize>,
    began: &HashMap<usize, String>,
    open: Option<usize>,
) {
    use std::collections::BTreeMap;
    // Each turn's start and last activity.
    let mut times: BTreeMap<usize, (i64, Option<i64>)> = BTreeMap::new();
    for (piece, &turn) in pieces.iter().zip(turns) {
        let (_, end) = times.entry(turn).or_insert((piece.created_at, None));
        if !piece.user {
            *end = Some(end.map_or(piece.updated_at, |end| end.max(piece.updated_at)));
        }
    }
    // Where each turn's entries begin in the doc, and its last copy.
    let mut starts: BTreeMap<usize, usize> =
        began.iter().filter_map(|(&turn, id)| sim.at.get(id).map(|&at| (turn, at))).collect();
    let mut last: BTreeMap<usize, usize> = BTreeMap::new();
    for (at, entry) in sim.entries.iter().enumerate() {
        let Some(turn) = owner.get(&entry.id).map(|&piece| turns[piece]) else { continue };
        let start = starts.entry(turn).or_insert(at);
        *start = (*start).min(at);
        if is_mirrored(&entry.id) && entry.role == MessageRole::Assistant {
            last.insert(turn, at);
        }
    }
    for (turn, at) in last {
        let entry = &sim.entries[at];
        if Some(turn) == open || entry.duration_ms.is_some() {
            continue;
        }
        let Some(&(start, Some(end))) = times.get(&turn) else { continue };
        let from = starts.get(&turn).copied().unwrap_or(at);
        let to = starts.range(turn + 1..).map(|(_, &at)| at).min().unwrap_or(sim.entries.len());
        let run_stamps = sim.entries.get(from..to).is_some_and(|span| {
            span.iter().any(|e| {
                !is_mirrored(&e.id)
                    && e.role == MessageRole::Assistant
                    && (e.duration_ms.is_some() || e.status == Some(MessageStatus::Streaming))
            })
        });
        if run_stamps {
            continue;
        }
        let ms = (end - start).max(0);
        let id = entry.id.clone();
        let inserted = plan.ops.iter_mut().find_map(|op| match op {
            Op::Insert { entry, .. } if entry.id == id => Some(entry),
            _ => None,
        });
        match inserted {
            Some(entry) => entry.duration_ms = Some(ms),
            None => plan.ops.push(Op::Duration { id, ms }),
        }
    }
}

/// Each mirrored entry's status: a root shows its turn's, a continuation is
/// streaming only while it's the live message. Aborted and complete stay as
/// written once settled (the view marks only the last stopped turn).
fn statuses(plan: &mut Plan, sim: &mut Sim, view: &ThreadView, owner: &HashMap<String, usize>, live: Option<&str>) {
    let piece_of = |entry: &str| owner.get(entry).map(|&i| view.pieces[i].id.as_str());
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for entry in sim.entries.iter().filter(|e| is_mirrored(&e.id) && e.role == MessageRole::Assistant) {
        let root = entry.continuation_of.clone().unwrap_or_else(|| entry.id.clone());
        match groups.iter_mut().find(|(r, _)| *r == root) {
            Some((_, members)) => members.push(entry.id.clone()),
            None => groups.push((root, vec![entry.id.clone()])),
        }
    }
    let settle = |status: Option<MessageStatus>| match status {
        Some(MessageStatus::Streaming) | None => Some(MessageStatus::Complete),
        _ => None,
    };
    let mut changes: Vec<(String, MessageStatus)> = Vec::new();
    for (root, members) in groups {
        let has = |piece: Option<&str>| piece.is_some() && members.iter().any(|m| piece_of(m) == piece);
        for member in &members {
            let Some(entry) = sim.get(member) else { continue };
            let wanted = if *member == root {
                if has(live) {
                    Some(MessageStatus::Streaming)
                } else if has(view.stopped_at.as_deref()) {
                    Some(MessageStatus::Aborted)
                } else {
                    settle(entry.status)
                }
            } else if live.is_some() && piece_of(member) == live {
                Some(MessageStatus::Streaming)
            } else {
                settle(entry.status)
            };
            if let Some(wanted) = wanted.filter(|w| entry.status != Some(*w)) {
                changes.push((member.clone(), wanted));
            }
        }
    }
    for (id, status) in changes {
        sim.set_status(&id, status);
        plan.ops.push(Op::Status { id, status });
    }
}

/// A part as the doc reads it back, so what's written compares equal to what
/// the session holds: an input part is keyed by its request id, a tool's
/// error flag is written only once it has its result. A person's image Droid
/// holds only in the message (one sent from Factory's app) has no file to
/// name, so it's left out.
fn as_doc_reads(part: &MessagePart) -> Option<MessagePart> {
    match part {
        MessagePart::Image { path, .. } if path.is_empty() => None,
        MessagePart::Input { request_id, questions, resolved, answers, .. } => Some(MessagePart::Input {
            id: request_id.clone(),
            request_id: request_id.clone(),
            questions: questions.clone(),
            resolved: *resolved,
            answers: answers.clone(),
        }),
        MessagePart::Tool { resolved: false, is_error: true, .. } => {
            let mut part = part.clone();
            if let MessagePart::Tool { is_error, .. } = &mut part {
                *is_error = false;
            }
            Some(part)
        }
        other => Some(other.clone()),
    }
}

fn asked_by_run(asked: &[Vec<String>], part: &MessagePart) -> bool {
    match part {
        MessagePart::Input { questions, .. } if !questions.is_empty() => {
            asked.iter().any(|texts| texts.iter().map(String::as_str).eq(questions.iter().map(|q| q.question.as_str())))
        }
        _ => false,
    }
}

/// The person's message the doc already holds under another id: one of its
/// own user entries that no message stands for, sent after the message
/// before this one (a retried start's, which Droid saw under a new id). The
/// join hides that entry the same way, as older than what followed it.
fn typed_as_another(sim: &Sim, pieces: &[zeron_harness::droid::thread::Piece], i: usize, piece_ids: &HashSet<&str>) -> Option<String> {
    let after = pieces[..i].last()?.created_at;
    let at = pieces[i].created_at;
    sim.entries
        .iter()
        .find(|e| {
            e.role == MessageRole::User
                && !is_mirrored(&e.id)
                && !piece_ids.contains(e.id.as_str())
                && e.created_at > after
                && e.created_at <= at
        })
        .map(|e| e.id.clone())
}

/// An orphaned copy (no message stands for it) holding one of `piece`'s
/// parts: the stand-in the saved reply replaced.
fn adopt(
    sim: &Sim,
    piece: &zeron_harness::droid::thread::Piece,
    own_ids: &HashSet<String>,
    owner: &HashMap<String, usize>,
) -> Option<String> {
    piece.parts.iter().filter_map(as_doc_reads).find_map(|part| {
        sim.holders
            .get(part.id())?
            .iter()
            .find(|e| is_mirrored(e) && !own_ids.contains(*e) && !owner.contains_key(*e))
            .cloned()
    })
}

/// Where a new entry dated `at` goes: after the entry of the message before
/// it and after any entry a writer still streams into, before the first entry
/// that's newer.
fn place(sim: &Sim, anchor: Option<&str>, at: i64) -> usize {
    let after_anchor = anchor.and_then(|id| sim.at.get(id)).map_or(0, |&i| i + 1);
    let after_live = sim
        .entries
        .iter()
        .rposition(|e| !is_mirrored(&e.id) && e.status == Some(MessageStatus::Streaming))
        .map_or(0, |i| i + 1);
    let lower = after_anchor.max(after_live);
    sim.entries[lower..].iter().position(|e| e.created_at > at).map_or(sim.entries.len(), |p| lower + p)
}

/// The parts an entry ends up with: what it holds, in the order written, each
/// as the session has it now (unless it changed kind), then what's new. What
/// the session no longer has stays, but for the live entry.
fn reconcile(held: &[MessagePart], desired: &[MessagePart], live: bool) -> Vec<MessagePart> {
    let mut target = Vec::with_capacity(desired.len().max(held.len()));
    for old in held {
        match desired.iter().find(|d| d.id() == old.id()) {
            Some(new) if std::mem::discriminant(new) == std::mem::discriminant(old) => {
                target.push(as_written(old, new.clone()));
            }
            Some(_) => target.push(old.clone()),
            None if live => {}
            None => target.push(old.clone()),
        }
    }
    target.extend(desired.iter().filter(|d| !held.iter().any(|h| h.id() == d.id())).cloned());
    target
}

/// `new` over `old` as the doc keeps it: the writer sets a part's fields in
/// place and never takes one away, so a field the session dropped reads back
/// as it was.
fn as_written(old: &MessagePart, new: MessagePart) -> MessagePart {
    match (old, new) {
        (
            MessagePart::Tool {
                is_error: old_error,
                resolved: old_resolved,
                output: old_output,
                diff: old_diff,
                output_ref: old_output_ref,
                output_bytes: old_output_bytes,
                diff_ref: old_diff_ref,
                diff_stats: old_diff_stats,
                subagent_ref: old_subagent_ref,
                subagent_status: old_subagent_status,
                subagent_tail: old_subagent_tail,
                preview_paths: old_preview_paths,
                exit_code: old_exit_code,
                output_truncated: old_truncated,
                output_lines: old_output_lines,
                review: old_review,
                chats: old_chats,
                privacy_suppressed: old_suppressed,
                execution_key: old_execution_key,
                ..
            },
            MessagePart::Tool {
                id,
                call,
                is_error,
                resolved,
                output,
                diff,
                output_ref,
                output_bytes,
                diff_ref,
                diff_stats,
                subagent_ref,
                subagent_status,
                subagent_tail,
                preview_paths,
                exit_code,
                output_truncated,
                output_lines,
                review,
                chats,
                privacy_suppressed,
                execution_key,
            },
        ) => MessagePart::Tool {
            id,
            call,
            is_error: if resolved { is_error } else { *old_error },
            resolved: resolved || *old_resolved,
            output: output.or_else(|| old_output.clone()),
            diff: diff.or_else(|| old_diff.clone()),
            output_ref: output_ref.or_else(|| old_output_ref.clone()),
            output_bytes: output_bytes.or(*old_output_bytes),
            diff_ref: diff_ref.or_else(|| old_diff_ref.clone()),
            diff_stats: diff_stats.or_else(|| old_diff_stats.clone()),
            subagent_ref: subagent_ref.or_else(|| old_subagent_ref.clone()),
            subagent_status: subagent_status.or(*old_subagent_status),
            subagent_tail: subagent_tail.or_else(|| old_subagent_tail.clone()),
            preview_paths: if preview_paths.is_empty() { old_preview_paths.clone() } else { preview_paths },
            exit_code: exit_code.or(*old_exit_code),
            output_truncated: output_truncated || *old_truncated,
            output_lines: output_lines.or(*old_output_lines),
            review: review.or_else(|| old_review.clone()),
            chats: if chats.is_empty() { old_chats.clone() } else { chats },
            privacy_suppressed: privacy_suppressed || *old_suppressed,
            execution_key: execution_key.or_else(|| old_execution_key.clone()),
        },
        (
            MessagePart::Input { answers: old_answers, .. },
            MessagePart::Input { id, request_id, questions, resolved, answers },
        ) => MessagePart::Input { id, request_id, questions, resolved, answers: answers.or_else(|| old_answers.clone()) },
        (_, new) => new,
    }
}

/// Write `op` into `doc`. Entries are found by id each time: a provider's
/// seam or another copy may have been inserted before them since.
pub(crate) fn apply(doc: &SessionDoc, op: &Op) -> Result<(), DocError> {
    match op {
        Op::Insert { before, entry } => match before.as_deref().and_then(|id| raw_index(doc, id)) {
            Some(at) => {
                let len = doc.doc().get_list("messages").len();
                doc.insert_message_before_last(len - at, entry)
            }
            None => doc.push_message(entry),
        },
        // The live entry's growth goes in as the run's does: appended to its
        // text, only what changed.
        Op::Sync { id, written, parts } => match raw_index(doc, id) {
            Some(at) => SegmentWriter::resume(doc, at, written.clone()).sync(parts),
            None => Ok(()),
        },
        Op::Status { id, status } => doc.set_message_status(id, *status).map(|_| ()),
        // The doc has no call to stamp a duration after the entry is
        // written, so it's set on the entry's map as `SegmentWriter::finish`
        // sets it.
        Op::Duration { id, ms } => {
            use loro::{Container, ValueOrContainer};
            let Some(at) = raw_index(doc, id) else { return Ok(()) };
            if let Some(ValueOrContainer::Container(Container::Map(map))) = doc.doc().get_list("messages").get(at) {
                map.insert("durationMs", *ms)?;
                doc.commit();
            }
            Ok(())
        }
    }
}

/// Where the entry `id` sits in the doc's messages list (an entry that
/// doesn't decode still takes its place there), looking from the end.
fn raw_index(doc: &SessionDoc, id: &str) -> Option<usize> {
    use loro::{Container, LoroValue, ValueOrContainer};
    let messages = doc.doc().get_list("messages");
    (0..messages.len()).rev().find(|&i| match messages.get(i) {
        Some(ValueOrContainer::Container(Container::Map(map))) => {
            matches!(map.get("id"), Some(ValueOrContainer::Value(LoroValue::String(s))) if s.as_str() == id)
        }
        _ => false,
    })
}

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
/// every state but `idle`.
fn wakes(state: &str) -> bool {
    state != "idle"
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

/// What a chat's mirror does when its session is heard of: Droid working
/// (a broadcast) or Daemon changing it without a turn ([`nudge`]).
#[derive(Debug, PartialEq)]
enum Heard {
    /// Its keeper looks again.
    Poke,
    /// A keeper starts.
    Start,
    Nothing,
}

/// `running`: the chat has a keeper. `wakes`: what was heard means the
/// session may have something new to copy.
fn heard(running: bool, wakes: bool) -> Heard {
    match (running, wakes) {
        (true, _) => Heard::Poke,
        (false, true) => Heard::Start,
        (false, false) => Heard::Nothing,
    }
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
    /// at work) or a [`nudge`] (always). See [`heard`].
    fn heard(&mut self, session: &str, wakes: bool) {
        let Some(chat_id) = chat_on(&self.chats, session).cloned() else {
            return;
        };
        let keeper = self.keepers.get(&chat_id);
        match heard(keeper.is_some(), wakes) {
            Heard::Poke => {
                if let Some(keeper) = keeper {
                    keeper.pokes.send_modify(|n| *n += 1);
                }
            }
            Heard::Start => self.start(&chat_id, Some(session.to_owned())),
            Heard::Nothing => {}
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

#[cfg(test)]
mod tests {
    use super::*;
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
    fn what_is_heard_of_a_session_starts_or_pokes_its_keeper() {
        assert_eq!(heard(false, true), Heard::Start);
        assert_eq!(heard(false, false), Heard::Nothing);
        assert_eq!(heard(true, true), Heard::Poke);
        assert_eq!(heard(true, false), Heard::Poke);
    }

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
}
