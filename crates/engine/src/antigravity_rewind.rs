//! Daemon: rewinding an Antigravity chat to one of the person's messages, in
//! place, keeping Antigravity's prompt cache.
//!
//! Antigravity's ACP has no rewind or fork method, and replaying the history
//! as one text prompt (Zeron's side-chat path) misses the cache and loses the
//! tool calls. So the conversation itself is cut, as Codex rolls a thread
//! back and opencode reverts a session: same conversation id, its steps from
//! the chosen message on deleted, so the next request's prefix is
//! byte-identical to what Antigravity already sent and the cache still hits.
//! (Proven on a real conversation by `.agy_rewind_check.py`, 2026-12-08:
//! remembered what came before, forgot what came after, `cache_read_tokens`
//! 21994.)
//!
//! Antigravity keeps a conversation in
//! `<GEMINI_HOME>/antigravity-acp/conversations/<id>.db` (SQLite, WAL):
//! - `steps(idx, step_type, step_payload)`, `idx` contiguous from 0;
//!   `step_type` 14 is a person's message (its text at payload field 19.2),
//!   15 a model call (field 5.20.3 its `gen_metadata` row, absent = 0).
//! - `gen_metadata(idx)`: one per model call, contiguous; a failed attempt's
//!   row is never referenced.
//! - `executor_metadata(idx, data)`: one per turn, `data` field 3 the turn's
//!   last step.
//!
//! The cut before step `K` (a person's message): steps from `K` on deleted;
//! `gen_metadata` rows kept up to the first one a later step uses (else up
//! to the last one a kept step uses); turns whose last step is gone deleted.
//! Checked over all 133 local conversations' 171 rewind points (consistent
//! steps, every gen row referenced still there, `integrity_check` ok).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use zeron_doc::{MessagePart, MessageRole, SessionMessageEntry};
use zeron_proto::{Chat, HarnessId};

use crate::doc_host::DocHost;
use crate::workspace_host::WorkspaceHost;

/// The person's messages' step type.
const USER: i64 = 14;
/// A model call's step type.
const MODEL: i64 = 15;

/// Zeron's instructions block a fresh session's first prompt starts with
/// (crates/harness/src/lib.rs `with_system_instructions`).
const INSTRUCTIONS_OPEN: &str = "<zeron_cli>\n";
const INSTRUCTIONS_CLOSE: &str = "\n</zeron_cli>\n\n";

/// Antigravity's conversation file for session `id`, under its home: the
/// ACP server's folder, else the CLI's.
pub fn conversation_file(home: &Path, id: &str) -> Option<PathBuf> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    ["antigravity-acp", "antigravity-cli"]
        .iter()
        .map(|dir| home.join(dir).join("conversations").join(format!("{id}.db")))
        .find(|p| p.is_file())
}

/// A message's words as compared: Zeron's instructions block and its
/// attachments' list taken off (doc_host.rs `queued_message_prompt`), an
/// attachment-only message's stand-in as no words, whitespace folded.
pub fn body(text: &str) -> String {
    let mut text = text;
    if let Some(rest) = text.strip_prefix(INSTRUCTIONS_OPEN)
        && let Some(end) = rest.find(INSTRUCTIONS_CLOSE)
    {
        text = &rest[end + INSTRUCTIONS_CLOSE.len()..];
    }
    if let Some(at) = text.find(&format!("\n\n{}", crate::doc_host::ATTACHMENT_PROMPT_HEADER)) {
        text = &text[..at];
    }
    let folded = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if folded == crate::doc_host::ATTACHMENT_ONLY_PROMPT { String::new() } else { folded }
}

/// Each of the chat's person's messages (`(id, body)`, oldest first) found
/// among the conversation's person's steps (`(idx, body)`, oldest first):
/// message id to step idx. Walked from the newest back, each message taking
/// the nearest earlier step with the same words; a message with no such
/// step (sent to another provider, or carried inside a history prompt) is
/// left out and can't be rewound to.
pub fn align(messages: &[(String, String)], steps: &[(i64, String)]) -> HashMap<String, i64> {
    let mut found = HashMap::new();
    let mut before = steps.len();
    for (id, words) in messages.iter().rev() {
        if let Some(at) = steps[..before].iter().rposition(|(_, s)| s == words) {
            found.insert(id.clone(), steps[at].0);
            before = at;
        }
    }
    found
}

/// The conversation's person's steps, oldest first: `(idx, body)`.
pub fn user_steps(conn: &Connection) -> rusqlite::Result<Vec<(i64, String)>> {
    let mut q = conn.prepare("select idx, step_payload from steps where step_type = ?1 order by idx")?;
    let rows = q.query_map([USER], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
    let mut out = Vec::new();
    for row in rows {
        let (idx, payload) = row?;
        let text = field(&payload, 19).and_then(|m| field(m, 2)).map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
        out.push((idx, body(&text)));
    }
    Ok(out)
}

/// The conversation cut in place before step `k`, which must be a person's
/// message. In the caller's transaction.
pub fn cut(conn: &Connection, k: i64) -> Result<(), String> {
    let kind: Option<i64> = conn.query_row("select step_type from steps where idx = ?1", [k], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    if kind != Some(USER) {
        return Err("That message isn't in Antigravity's conversation.".into());
    }
    let mut kept = Vec::new();
    let mut later = Vec::new();
    {
        let mut q = conn.prepare("select idx, step_payload from steps where step_type = ?1").map_err(|e| e.to_string())?;
        let rows = q.query_map([MODEL], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?))).map_err(|e| e.to_string())?;
        for row in rows {
            let (idx, payload) = row.map_err(|e| e.to_string())?;
            let generation = field(&payload, 5).and_then(|m| field(m, 20)).map_or(Some(0), |m| varint_field(m, 3).or(Some(0)));
            let generation = generation.unwrap_or(0) as i64;
            if idx < k { kept.push(generation) } else { later.push(generation) }
        }
    }
    let last_kept_gen = match later.iter().min() {
        Some(first_later) => first_later - 1,
        None => kept.iter().max().copied().unwrap_or(-1),
    };
    let mut turns = Vec::new();
    {
        let mut q = conn.prepare("select idx, data from executor_metadata").map_err(|e| e.to_string())?;
        let rows = q.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))).map_err(|e| e.to_string())?;
        for row in rows {
            let (idx, data) = row.map_err(|e| e.to_string())?;
            turns.push((idx, data.as_deref().and_then(|d| varint_field(d, 3)).map(|v| v as i64)));
        }
    }
    let run = |sql: &str, arg: i64| conn.execute(sql, [arg]).map(|_| ()).map_err(|e| e.to_string());
    run("delete from steps where idx >= ?1", k)?;
    run("delete from gen_metadata where idx > ?1", last_kept_gen)?;
    for (idx, last) in turns {
        if last.is_none_or(|last| last >= k) {
            run("delete from executor_metadata where idx = ?1", idx)?;
        }
    }
    Ok(())
}

/// A copy of the conversation as it is now, beside it, named for the time:
/// what the archived chat had, kept.
pub fn back_up(conn: &Connection, file: &Path, now_ms: i64) -> Result<PathBuf, String> {
    let to = file.with_extension(format!("db.before-rewind-{now_ms}"));
    conn.execute("vacuum into ?1", [to.to_string_lossy()]).map_err(|e| format!("Couldn't back up Antigravity's conversation: {e}"))?;
    Ok(to)
}

/// Chat `chat_id`'s Antigravity conversation, for a rewind: the chat (on
/// this device, Antigravity's, idle-checked by the caller), its session id
/// and the conversation's file.
pub(crate) fn source(workspace: &WorkspaceHost, doc_host: &DocHost, chat_id: &str) -> Result<(Chat, PathBuf), String> {
    let chat = workspace.chat(chat_id).map_err(|e| e.to_string())?.ok_or("No such chat")?;
    if chat.device_id != doc_host.device_id() {
        return Err("Rewind an Antigravity chat on the device it runs on.".into());
    }
    if chat.config.as_ref().map(|c| c.harness) != Some(HarnessId::Antigravity) {
        return Err("Not an Antigravity chat".into());
    }
    let owner = chat.harness_session_harness.as_deref();
    let session = chat
        .harness_session_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .filter(|_| owner.is_none_or(|o| o == HarnessId::Antigravity.as_str()))
        .ok_or("Antigravity has no conversation for this chat yet.")?;
    let home = zeron_harness::acp::antigravity_home().map_err(|e| e.to_string())?;
    let file = conversation_file(&home, session).ok_or("Antigravity's conversation for this chat wasn't found.")?;
    Ok((chat, file))
}

/// The person's messages of a chat's doc, oldest first: `(id, words as
/// shown)`.
fn messages(entries: &[SessionMessageEntry]) -> Vec<(String, String)> {
    entries
        .iter()
        .filter(|e| e.role == MessageRole::User)
        .map(|e| {
            let words: Vec<&str> = e.parts.iter().filter_map(|p| match p {
                MessagePart::Text { text, .. } => Some(text.as_str()),
                _ => None,
            }).collect();
            (e.id.clone(), words.join("\n"))
        })
        .collect()
}

fn open(file: &Path) -> Result<Connection, String> {
    let conn = Connection::open(file).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    Ok(conn)
}

/// Each person's message found in the conversation, with its step.
fn found(entries: &[SessionMessageEntry], conn: &Connection) -> Result<(Vec<(String, String)>, HashMap<String, i64>), String> {
    let shown = messages(entries);
    let compared: Vec<(String, String)> = shown.iter().map(|(id, w)| (id.clone(), body(w))).collect();
    let steps = user_steps(conn).map_err(|e| format!("Couldn't read Antigravity's conversation: {e}"))?;
    Ok((shown, align(&compared, &steps)))
}

/// What a chat can be rewound to (Droid's `rewindPoints` shape, newest
/// first, as rewind.luau lists them): the person's messages with words that
/// are in Antigravity's conversation.
pub(crate) fn points(entries: &[SessionMessageEntry], file: &Path) -> Result<Vec<serde_json::Value>, String> {
    let conn = open(file)?;
    let (shown, found) = found(entries, &conn)?;
    Ok(shown
        .into_iter()
        .rev()
        .filter(|(id, w)| found.contains_key(id) && !body(w).is_empty())
        .map(|(id, text)| serde_json::json!({ "messageId": id, "text": text }))
        .collect())
}

/// Chat `source` rewound to just before its message `message`, its run
/// stopped by the caller: the conversation backed up and cut in place, and
/// a chat `new_id` made on it with the doc's messages before that one. The
/// cut is committed only once the chat is made. Archiving the source and
/// moving its pin are the window's (zgx session_actions_bridge.rs).
pub(crate) fn rewind(
    workspace: &WorkspaceHost,
    doc_host: &DocHost,
    source: &Chat,
    file: &Path,
    entries: &[SessionMessageEntry],
    message: &str,
    new_id: &str,
) -> Result<Chat, String> {
    let at = entries.iter().position(|e| e.id == message).ok_or("That message isn't in this chat.")?;
    if workspace.chat(new_id).map_err(|e| e.to_string())?.is_some() {
        return Err("Chat id already exists".into());
    }
    let conn = open(file)?;
    back_up(&conn, file, chrono::Utc::now().timestamp_millis())?;
    conn.execute_batch("begin immediate").map_err(|e| e.to_string())?;
    let made = found(entries, &conn)
        .and_then(|(_, found)| found.get(message).copied().ok_or_else(|| "That message isn't in Antigravity's conversation.".into()))
        .and_then(|k| cut(&conn, k))
        .and_then(|()| make_chat(workspace, doc_host, source, &entries[..at], new_id));
    match made {
        Ok(chat) => match conn.execute_batch("commit") {
            Ok(()) => {
                let _ = conn.execute_batch("pragma wal_checkpoint(truncate)");
                Ok(chat)
            }
            Err(e) => {
                let _ = conn.execute_batch("rollback");
                let _ = workspace.delete_chat(new_id);
                doc_host.purge_chat(new_id);
                Err(e.to_string())
            }
        },
        Err(e) => {
            let _ = conn.execute_batch("rollback");
            Err(e)
        }
    }
}

/// The rewound chat: the source's row (same title, folder, config and
/// Antigravity session) as a new chat, with `kept` copied into its doc as
/// the side-chat fork copies them (rpc.rs `FORK_SIDE_CHAT`: an open question
/// answered with nothing, a running subagent failed).
fn make_chat(workspace: &WorkspaceHost, doc_host: &DocHost, source: &Chat, kept: &[SessionMessageEntry], new_id: &str) -> Result<Chat, String> {
    let failed = |e: crate::EngineError| e.to_string();
    let mut chat = source.clone();
    chat.id = new_id.to_owned();
    chat.archived = false;
    chat.created_at = chrono::Utc::now();
    chat.last_message_at = None;
    chat.last_message_preview = None;
    chat.last_seen_at = None;
    chat.room_gen = Some(2);
    chat.harness_session_harness = Some(HarnessId::Antigravity.as_str().to_owned());
    let target = doc_host.open(&chat.id).map_err(failed)?;
    let write = || -> Result<(), String> {
        for entry in kept {
            let mut entry = entry.clone();
            for part in &mut entry.parts {
                match part {
                    MessagePart::Input { resolved, answers, .. } => {
                        if !*resolved {
                            *answers = Some(Vec::new());
                        }
                        *resolved = true;
                    }
                    MessagePart::Tool { subagent_status, .. } if *subagent_status == Some(zeron_doc::SubagentStatus::Running) => {
                        *subagent_status = Some(zeron_doc::SubagentStatus::Failed);
                    }
                    _ => {}
                }
            }
            target.doc().push_message(&entry).map_err(|e| e.to_string())?;
        }
        doc_host.persist_fork(&target).map_err(failed)?;
        workspace.import_chat_row(&chat).map_err(failed)?;
        Ok(())
    };
    if let Err(e) = write() {
        drop(target);
        doc_host.purge_chat(&chat.id);
        return Err(e);
    }
    Ok(chat)
}

/// The first field `n` of a protobuf message that is bytes (wire type 2).
fn field(msg: &[u8], n: u64) -> Option<&[u8]> {
    fields(msg).find_map(|(f, v)| match v {
        Value::Bytes(b) if f == n => Some(b),
        _ => None,
    })
}

/// The first field `n` of a protobuf message that is a varint.
fn varint_field(msg: &[u8], n: u64) -> Option<u64> {
    fields(msg).find_map(|(f, v)| match v {
        Value::Varint(x) if f == n => Some(x),
        _ => None,
    })
}

enum Value<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed,
}

/// A protobuf message's fields in order, stopping at the first malformed one.
fn fields(msg: &[u8]) -> impl Iterator<Item = (u64, Value<'_>)> {
    let mut at = 0;
    std::iter::from_fn(move || {
        let key = varint(msg, &mut at)?;
        let value = match key & 7 {
            0 => Value::Varint(varint(msg, &mut at)?),
            1 => skip(msg, &mut at, 8)?,
            2 => {
                let n = usize::try_from(varint(msg, &mut at)?).ok()?;
                let b = msg.get(at..at.checked_add(n)?)?;
                at += n;
                Value::Bytes(b)
            }
            5 => skip(msg, &mut at, 4)?,
            _ => return None,
        };
        Some((key >> 3, value))
    })
}

fn skip<'a>(msg: &[u8], at: &mut usize, n: usize) -> Option<Value<'a>> {
    msg.get(*at..*at + n)?;
    *at += n;
    Some(Value::Fixed)
}

fn varint(msg: &[u8], at: &mut usize) -> Option<u64> {
    let mut out = 0u64;
    for shift in (0..64).step_by(7) {
        let b = *msg.get(*at)?;
        *at += 1;
        out |= u64::from(b & 0x7f) << shift;
        if b < 0x80 {
            return Some(out);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn put_varint(out: &mut Vec<u8>, mut v: u64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(b);
                return;
            }
            out.push(b | 0x80);
        }
    }
    fn put_bytes(out: &mut Vec<u8>, n: u64, b: &[u8]) {
        put_varint(out, n << 3 | 2);
        put_varint(out, b.len() as u64);
        out.extend_from_slice(b);
    }
    fn put_u(out: &mut Vec<u8>, n: u64, v: u64) {
        put_varint(out, n << 3);
        put_varint(out, v);
    }

    /// A step's payload as Antigravity writes it: field 5.20 `{2: idx, 3:
    /// gen (absent for 0), 4: conversation}`, a person's words at 19.2.
    fn payload(idx: i64, generation: Option<i64>, words: Option<&str>) -> Vec<u8> {
        let mut meta = Vec::new();
        put_u(&mut meta, 2, idx as u64);
        if let Some(g) = generation.filter(|g| *g > 0) {
            put_u(&mut meta, 3, g as u64);
        }
        put_bytes(&mut meta, 4, b"conversation");
        let mut five = Vec::new();
        put_u(&mut five, 1, 7);
        put_bytes(&mut five, 20, &meta);
        let mut out = Vec::new();
        put_u(&mut out, 1, 1);
        put_bytes(&mut out, 5, &five);
        if let Some(w) = words {
            let mut nineteen = Vec::new();
            put_bytes(&mut nineteen, 2, w.as_bytes());
            put_bytes(&mut out, 19, &nineteen);
        }
        out
    }

    /// One turn: a person's message, then model calls (each may follow
    /// failed attempts: gen rows nobody references) and tool results.
    #[derive(Debug, Clone)]
    struct Turn {
        calls: Vec<(u8, bool)>,
    }

    fn conversation(turns: &[Turn]) -> (Connection, Vec<i64>) {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "create table steps(idx integer primary key, step_type integer, status integer, step_payload blob);
             create table gen_metadata(idx integer primary key, data blob);
             create table executor_metadata(idx integer primary key, data blob);",
        )
        .unwrap();
        let (mut idx, mut generation, mut users) = (0i64, 0i64, Vec::new());
        for (t, turn) in turns.iter().enumerate() {
            users.push(idx);
            c.execute("insert into steps values (?1, 14, 3, ?2)", rusqlite::params![idx, payload(idx, None, Some(&format!("message {t}")))]).unwrap();
            idx += 1;
            for (failed, tool) in &turn.calls {
                for _ in 0..*failed {
                    c.execute("insert into gen_metadata values (?1, x'00')", [generation]).unwrap();
                    generation += 1;
                }
                c.execute("insert into gen_metadata values (?1, x'00')", [generation]).unwrap();
                c.execute("insert into steps values (?1, 15, 3, ?2)", rusqlite::params![idx, payload(idx, Some(generation), None)]).unwrap();
                generation += 1;
                idx += 1;
                if *tool {
                    c.execute("insert into steps values (?1, 132, 3, ?2)", rusqlite::params![idx, payload(idx, None, None)]).unwrap();
                    idx += 1;
                }
            }
            let mut data = Vec::new();
            put_u(&mut data, 3, (idx - 1) as u64);
            c.execute("insert into executor_metadata values (?1, ?2)", rusqlite::params![t as i64, data]).unwrap();
        }
        (c, users)
    }

    proptest! {
        /// Cut before any person's message, the conversation is the one it
        /// was just before that message was sent: steps 0..K, every model
        /// call's gen row still there and none past the last one used but
        /// the failed attempts before it, and only the finished turns.
        #[test]
        fn a_cut_leaves_the_conversation_as_it_was_before_that_message(
            turns in prop::collection::vec(prop::collection::vec((0u8..3, any::<bool>()), 0..4).prop_map(|calls| Turn { calls }), 1..6),
            pick in any::<prop::sample::Index>(),
        ) {
            let (c, users) = conversation(&turns);
            let t = pick.index(users.len());
            let k = users[t];
            // What it was before message t: the same build of turns 0..t.
            let (before, _) = conversation(&turns[..t]);
            cut(&c, k).unwrap();
            let dump = |c: &Connection, table: &str| -> Vec<(i64, Option<Vec<u8>>)> {
                let col = if table == "steps" { "step_payload" } else { "data" };
                c.prepare(&format!("select idx, {col} from {table} order by idx")).unwrap()
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
            };
            prop_assert_eq!(dump(&c, "steps"), dump(&before, "steps"));
            prop_assert_eq!(dump(&c, "executor_metadata"), dump(&before, "executor_metadata"));
            // Gen rows: those it had, and the failed attempts just before
            // the next model call (unused rows, as Antigravity leaves a
            // failed attempt's), so the next call's row follows them.
            let gens = |c: &Connection| -> Vec<i64> { c.prepare("select idx from gen_metadata order by idx").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect() };
            let had = gens(&before).len() as i64;
            let failed_next = turns[t..].iter().flat_map(|turn| &turn.calls).next().map_or(0, |(failed, _)| i64::from(*failed));
            prop_assert_eq!(gens(&c), (0..had + failed_next).collect::<Vec<_>>());
        }

        /// Each message is matched to a step with its own words, in order,
        /// whatever else either side holds.
        #[test]
        fn messages_match_steps_with_their_words_in_order(
            words in prop::collection::vec(0u8..4, 0..12),
            extra in prop::collection::vec(0u8..4, 0..12),
            mix in prop::collection::vec(any::<bool>(), 0..24),
        ) {
            let messages: Vec<(String, String)> = words.iter().enumerate().map(|(i, w)| (format!("m{i}"), format!("w{w}"))).collect();
            // Steps: each message, after some steps the chat never showed
            // (another agent's message, a history prompt), and more after.
            let mut others = extra.iter().map(|w| format!("w{w}"));
            let mut steps: Vec<(i64, String)> = Vec::new();
            for (i, (_, w)) in messages.iter().enumerate() {
                if mix.get(i).copied().unwrap_or(false) {
                    steps.extend(others.next().map(|o| (0, o)));
                }
                steps.push((0, w.clone()));
            }
            steps.extend(others.map(|o| (0, o)));
            for (i, s) in steps.iter_mut().enumerate() {
                s.0 = i as i64;
            }
            let found = align(&messages, &steps);
            let mut last = i64::MAX;
            for (id, w) in messages.iter().rev() {
                if let Some(&idx) = found.get(id) {
                    prop_assert_eq!(&steps[idx as usize].1, w);
                    prop_assert!(idx < last);
                    last = idx;
                }
            }
            // Every message is there, so every one is found.
            prop_assert_eq!(found.len(), messages.len());
        }

        /// `body` strips Zeron's instructions block and attachment list, folds
        /// whitespace runs to single spaces, and maps the attachment-only
        /// stand-in to empty.
        #[test]
        fn body_strips_wrappers_folds_whitespace_and_empties_attachment_only(
            words in prop::collection::vec("[A-Za-z0-9]{1,8}", 1..8),
            seps in prop::collection::vec(prop_oneof![" ", "  ", "\t", "\n", " \t\n "], 0..8),
            lead in prop_oneof!["", " ", "\t\n"],
            trail in prop_oneof!["", " ", "\n\t"],
            instructions in "[A-Za-z0-9 \n_-]{0,40}",
            attachments in "[A-Za-z0-9 /._\n-]{0,40}",
        ) {
            let mut w = lead;
            for (i, word) in words.iter().enumerate() {
                if i > 0 {
                    w.push_str(seps.get(i - 1).map_or(" ", String::as_str));
                }
                w.push_str(word);
            }
            w.push_str(&trail);

            let expected = words.join(" ");
            prop_assert_eq!(body(&w), expected);

            let with_instructions = format!("{INSTRUCTIONS_OPEN}{instructions}{INSTRUCTIONS_CLOSE}{w}");
            prop_assert_eq!(body(&with_instructions), body(&w));

            let with_attachments = format!("{w}\n\n{}{attachments}", crate::doc_host::ATTACHMENT_PROMPT_HEADER);
            prop_assert_eq!(body(&with_attachments), body(&w));

            let with_both = format!(
                "{INSTRUCTIONS_OPEN}{instructions}{INSTRUCTIONS_CLOSE}{w}\n\n{}{attachments}",
                crate::doc_host::ATTACHMENT_PROMPT_HEADER
            );
            prop_assert_eq!(body(&with_both), body(&w));

            prop_assert_eq!(body(crate::doc_host::ATTACHMENT_ONLY_PROMPT), "");
            let wrapped_attachment_only = format!(
                "{INSTRUCTIONS_OPEN}{instructions}{INSTRUCTIONS_CLOSE}{}\n\n{}{attachments}",
                crate::doc_host::ATTACHMENT_ONLY_PROMPT,
                crate::doc_host::ATTACHMENT_PROMPT_HEADER
            );
            prop_assert_eq!(body(&wrapped_attachment_only), "");
        }
    }

    #[tokio::test]
    async fn rewind_rolls_back_chat_when_commit_fails() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("conv.db");
        let (mem, _) = conversation(&[Turn { calls: vec![(0, false)] }, Turn { calls: vec![(0, false)] }]);
        mem.execute("vacuum into ?1", [db_path.to_string_lossy()]).unwrap();
        drop(mem);

        let store = std::sync::Arc::new(zeron_sync::DocsStore::open(dir.path()).unwrap());
        let doc_host = DocHost::new(
            store.clone(),
            crate::doc_host::DocHostConfig {
                device_id: "host".into(),
                default_harness: HarnessId::Antigravity,
                edge: None,
            },
        );
        let workspace = WorkspaceHost::open(
            store.clone(),
            crate::workspace_host::WorkspaceHostConfig {
                device_id: "host".into(),
                device_name: "Test host".into(),
                platform: "linux".into(),
                org_id: "test-org".into(),
                user_id: "test-user".into(),
                edge: None,
                local_only: true,
            },
        )
        .unwrap();
        workspace.create_chat("src-chat", None, Some("host"), None, None).unwrap();
        let source = workspace.chat("src-chat").unwrap().unwrap();
        let entries = vec![
            SessionMessageEntry {
                id: "m0".into(),
                role: MessageRole::User,
                parts: vec![MessagePart::Text { id: "p0".into(), text: "message 0".into() }],
                created_at: 1,
                device_id: "host".into(),
                status: None,
                continuation_of: None,
                duration_ms: None,
            },
            SessionMessageEntry {
                id: "m1".into(),
                role: MessageRole::User,
                parts: vec![MessagePart::Text { id: "p1".into(), text: "message 1".into() }],
                created_at: 2,
                device_id: "host".into(),
                status: None,
                continuation_of: None,
                duration_ms: None,
            },
        ];

        // Hold a SHARED lock in rollback-journal mode: VACUUM INTO, BEGIN IMMEDIATE,
        // cut(), and make_chat() all succeed, then COMMIT fails with SQLITE_BUSY.
        let reader = Connection::open(&db_path).unwrap();
        reader.execute_batch("begin deferred; select count(*) from steps;").unwrap();

        let err = rewind(&workspace, &doc_host, &source, &db_path, &entries, "m1", "rewound-chat");
        assert!(err.is_err(), "commit should fail while another connection holds a shared lock");
        drop(reader);

        assert!(workspace.chat("rewound-chat").unwrap().is_none(), "failed commit must not leave an unarchived chat");
        assert!(!store.has_snapshot("rewound-chat").unwrap(), "failed commit must purge the new chat snapshot");
        let check = Connection::open(&db_path).unwrap();
        assert_eq!(user_steps(&check).unwrap().len(), 2, "failed commit must roll back the conversation cut");
    }

}
