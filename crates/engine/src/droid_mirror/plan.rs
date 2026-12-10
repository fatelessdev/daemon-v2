//! What a Droid chat's doc lacks of its session ([`plan`], pure) and how
//! each write goes in ([`apply`]).
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use zeron_doc::{DocError, MessagePart, MessageRole, MessageStatus, SegmentWriter, SessionDoc, SessionMessageEntry};
use zeron_harness::droid::{store::ThreadView, thread::Piece};

use super::{PREFIX, is_mirrored};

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
///   turn (`run_live`, [`super::Run::writes`]), what a run's doc keeps (chips, questions, errors) in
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
    pieces: &[Piece],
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
fn typed_as_another(sim: &Sim, pieces: &[Piece], i: usize, piece_ids: &HashSet<&str>) -> Option<String> {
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
    piece: &Piece,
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
