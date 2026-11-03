//! A compacted Droid chat's transcript starts at the compaction boundary,
//! as the Factory desktop app prunes the messages before it
//! (`setUiRenderCutoff` → `pruneMessagesBeforeCutoff`). The chat keeps its
//! whole history; only what's drawn starts later.
use zeron_doc::{MessagePart, MessageRole, SessionMessageEntry};
use zeron_proto::droid_session::CutoffAnchor;

/// The cutoff a chat's transcript follows, set from its Droid session.
#[derive(Debug, Clone, PartialEq)]
pub struct DroidCutoff {
    pub chat_id: String,
    pub anchor: CutoffAnchor,
}

/// The entries `chat_id`'s transcript draws.
pub fn visible<'a>(
    entries: &'a [SessionMessageEntry],
    chat_id: Option<&str>,
    cutoff: Option<&DroidCutoff>,
) -> &'a [SessionMessageEntry] {
    match cutoff.filter(|c| chat_id == Some(c.chat_id.as_str())) {
        Some(cutoff) => &entries[first_shown(entries, &cutoff.anchor)..],
        None => entries,
    }
}

/// Where the drawn transcript starts. A boundary it can't find fails open
/// (everything shows), as Droid's does.
pub fn first_shown(entries: &[SessionMessageEntry], anchor: &CutoffAnchor) -> usize {
    let prompt_before = |at: usize| {
        (anchor.from_prompt && at > 0 && entries[at - 1].role == MessageRole::User)
            .then(|| at - 1)
            .unwrap_or(at)
    };
    match &anchor.assistant_message_id {
        Some(message) => entries
            .iter()
            .position(|entry| entry.parts.iter().any(|part| names(part, message)))
            .map_or(0, prompt_before),
        // The boundary is the latest prompt, not answered yet.
        None if anchor.from_prompt => entries
            .iter()
            .rposition(|entry| entry.role == MessageRole::User)
            .unwrap_or(0),
        None => 0,
    }
}

/// A text or thinking part streamed from Droid message `message`
/// (`<part>@<message>`, as the doc names it).
fn names(part: &MessagePart, message: &str) -> bool {
    let id = match part {
        MessagePart::Text { id, .. } | MessagePart::Reasoning { id, .. } => id,
        _ => return false,
    };
    id.strip_suffix(message).is_some_and(|rest| rest.ends_with('@'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, role: MessageRole, part: Option<&str>) -> SessionMessageEntry {
        SessionMessageEntry {
            id: id.into(),
            role,
            parts: part
                .map(|p| MessagePart::Text { id: p.into(), text: "x".into() })
                .into_iter()
                .collect(),
            created_at: 0,
            device_id: "d".into(),
            status: None,
            continuation_of: None,
            duration_ms: None,
        }
    }

    #[test]
    fn the_drawn_transcript_starts_at_the_boundary() {
        let entries = vec![
            entry("p1", MessageRole::User, None),
            entry("r1", MessageRole::Assistant, Some("0@a1")),
            entry("p2", MessageRole::User, None),
            entry("r2", MessageRole::Assistant, Some("0@a3")),
        ];
        let at = |assistant: Option<&str>, from_prompt| {
            first_shown(&entries, &CutoffAnchor { assistant_message_id: assistant.map(Into::into), from_prompt })
        };
        assert_eq!(at(Some("a3"), true), 2, "the boundary prompt shows");
        assert_eq!(at(Some("a3"), false), 3);
        assert_eq!(at(Some("missing"), true), 0, "fails open");
        assert_eq!(at(None, true), 2, "only the newest prompt");
        let cutoff = DroidCutoff {
            chat_id: "c".into(),
            anchor: CutoffAnchor { assistant_message_id: Some("a3".into()), from_prompt: true },
        };
        assert_eq!(visible(&entries, Some("other"), Some(&cutoff)).len(), 4, "another chat's cutoff");
        assert_eq!(visible(&entries, Some("c"), Some(&cutoff)).len(), 2);
    }
}
