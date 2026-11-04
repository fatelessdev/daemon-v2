//! A chat opened on a fork of a Droid session (Rewind, `/create-skill`)
//! shows the conversation the fork carries, as the Factory desktop app's
//! forked session does. Until a Droid chat's transcript is read from Droid's
//! daemon (seam 1, `factory-parity-ranking.md` rank 36), the history is the
//! source chat's, copied as Zeron's own fork copies a Droid chat's
//! (`FORK_SIDE_CHAT`): questions left open are closed and a subagent still
//! running is settled failed, since nothing in the copy would settle them.
use zeron_doc::{MessagePart, MessageRole, SessionMessageEntry};

use crate::doc_host::DocHost;

/// Copy `source`'s history into `target`: all of it, or with `before`, the
/// entries before the last message of the person's that reads `before`
/// (the message a rewind goes back to). Returns how many entries were
/// copied; entries `target` already holds are skipped.
pub(crate) fn copy(doc_host: &DocHost, source: &str, target: &str, before: Option<&str>) -> Result<usize, String> {
    let entries = doc_host
        .open(source)
        .map_err(|e| e.to_string())?
        .doc()
        .read_entries()
        .map_err(|e| e.to_string())?;
    let end = match before {
        Some(text) => entries
            .iter()
            .rposition(|entry| entry.role == MessageRole::User && reads(entry, text))
            .ok_or_else(|| "The message to rewind to isn't in this chat".to_owned())?,
        None => entries.len(),
    };
    let target = doc_host.open(target).map_err(|e| e.to_string())?;
    let existing = target.doc().read_entries().map_err(|e| e.to_string())?;
    let mut copied = 0;
    for entry in entries[..end].iter().filter(|entry| !existing.iter().any(|e| e.id == entry.id)) {
        target.doc().push_message(&settled(entry)).map_err(|e| e.to_string())?;
        copied += 1;
    }
    Ok(copied)
}

/// Whether the person's message `entry` is the one Droid reads as `text`
/// (a rewind point: its text parts joined). The chat keeps what the person
/// typed, chips included; Droid got the chips as the `/name` they stand for.
fn reads(entry: &SessionMessageEntry, text: &str) -> bool {
    let typed: Vec<&str> = entry
        .parts
        .iter()
        .filter_map(|part| match part {
            MessagePart::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let typed = typed.join("\n\n");
    let text = text.trim();
    typed.trim() == text || zeron_proto::invocation::invocation_prompt(&typed).trim() == text
}

fn settled(entry: &SessionMessageEntry) -> SessionMessageEntry {
    let mut entry = entry.clone();
    for part in &mut entry.parts {
        match part {
            MessagePart::Input { resolved, answers, .. } => {
                if !*resolved {
                    *answers = Some(Vec::new());
                }
                *resolved = true;
            }
            MessagePart::Tool { subagent_status, .. }
                if *subagent_status == Some(zeron_doc::SubagentStatus::Running) =>
            {
                *subagent_status = Some(zeron_doc::SubagentStatus::Failed);
            }
            _ => {}
        }
    }
    entry
}
