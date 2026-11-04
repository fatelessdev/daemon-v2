//! A Droid session as Markdown, as the Factory desktop app's "Copy as
//! Markdown" writes it (`C0a`, R:344834-344858): each message the person or
//! the agent wrote, `## <who>`, its time as `_<ISO time>_`, then its text,
//! joined by `---`. <who> is "User", "Assistant", or the session that sent
//! it (`X5i`: an agent's title, "orchestrator"). Consecutive assistant
//! messages are one (`maxAssistantMessagesPerDisplayRow: ∞`).
use zeron_doc::{MessagePart, MessageRole, SessionMessageEntry};
use zeron_proto::droid_session::DroidSender;

/// Factory's toast, `Copied {{item}}` with `sessionAsMarkdown`.
pub const COPIED: &str = "Copied session as Markdown";

pub fn markdown(entries: &[SessionMessageEntry]) -> String {
    let mut rows: Vec<(String, i64, String)> = Vec::new();
    for entry in entries {
        let text = entry
            .parts
            .iter()
            .filter_map(|part| match part {
                MessagePart::Text { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .filter(|t| !t.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let (who, text) = match entry.role {
            MessageRole::User => match zeron_proto::agent_messages::agent_message_sender(&text) {
                Some((sender, body)) => (
                    DroidSender::from_chat_key(&sender.chat_id, &sender.title)
                        .map_or_else(|| sender.title.clone(), |d| d.label().to_owned()),
                    body.to_owned(),
                ),
                None => ("User".to_owned(), text),
            },
            MessageRole::Assistant => ("Assistant".to_owned(), text),
            MessageRole::System => continue,
        };
        if text.trim().is_empty() {
            continue;
        }
        match rows.last_mut() {
            Some((last, _, body)) if who == "Assistant" && *last == "Assistant" => {
                body.push_str("\n\n");
                body.push_str(&text);
            }
            _ => rows.push((who, entry.created_at, text)),
        }
    }
    rows.into_iter()
        .map(|(who, at, text)| {
            let at = chrono::DateTime::from_timestamp_millis(at)
                .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                .unwrap_or_default();
            format!("## {who}\n\n_{at}_\n\n{text}")
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(role: MessageRole, at: i64, text: &str) -> SessionMessageEntry {
        SessionMessageEntry {
            id: format!("m{at}"),
            role,
            parts: vec![MessagePart::Text { id: "t".into(), text: text.into() }],
            created_at: at,
            device_id: "d".into(),
            status: None,
            continuation_of: None,
            duration_ms: None,
        }
    }

    #[test]
    fn a_session_reads_as_factorys_markdown() {
        let report = zeron_proto::agent_messages::agent_message("Question Asker", "droid-agent:s1", "Coffee.");
        let md = markdown(&[
            entry(MessageRole::User, 0, "Ask me something"),
            entry(MessageRole::Assistant, 1_000, "On it."),
            entry(MessageRole::Assistant, 2_000, "Asked."),
            entry(MessageRole::System, 2_500, "seam"),
            entry(MessageRole::User, 3_000, &report),
        ]);
        assert_eq!(
            md,
            "## User\n\n_1970-01-01T00:00:00.000Z_\n\nAsk me something\n\n---\n\n\
             ## Assistant\n\n_1970-01-01T00:00:01.000Z_\n\nOn it.\n\nAsked.\n\n---\n\n\
             ## Question Asker\n\n_1970-01-01T00:00:03.000Z_\n\nCoffee."
        );
    }
}
