//! A Droid session as Markdown, as the Factory desktop app's "Copy as
//! Markdown" writes it (`C0a`, R:344834-344858), read from Droid's daemon
//! (`daemon.get_session_messages`, the session's messages as Droid keeps
//! them, the shape the app holds in memory).
//!
//! - The messages are grouped as the app's display rows (`Y6e`
//!   R:344745, `maxAssistantMessagesPerDisplayRow: ∞`): consecutive
//!   assistant messages are one row, a fresh row after 100 of them (`bYi`);
//!   a person's message holding only tool results joins no row and breaks
//!   none (`IYi`); a hook's message (`isPersistedHookMessage`) and the
//!   "Conversation history has been compressed" notice (`g0a`, `p0a`
//!   R:344642) are left out.
//! - A row's text (`b0a`): its text parts, and each tool call as `Tool:
//!   <name>` and its input as a fenced `json` block (`y0a`), joined by a
//!   blank line, empty parts dropped (`TYi`); a row with no text is dropped.
//! - Each row is `## <who>`, `_<ISO time>_`, then its text, rows joined by
//!   `---`. `<who>`: "Assistant"; for a person's message, the session that
//!   sent it (`X5i`: "orchestrator", or an agent's title), else its author's
//!   name when the author isn't the session's owner (`PGt`), else "User".
//!   Daemon's Droid has one person, its owner (`owner` none: every author
//!   is the owner), so no author's name shows there.
use serde_json::Value;

/// `bYi`: a run of assistant messages starts a new row after this many.
const ROW_BREAK: usize = 100;

/// `p0a`: the compression notice in each language the app knows.
const COMPRESSED: &[&str] = &[
    "Conversation history has been compressed - previous messages may be summarized.",
    "La cronologia delle conversazioni è stata compressa: i messaggi precedenti possono essere riepilogati.",
    "대화 기록이 압축되었습니다 - 이전 메시지가 요약되었을 수 있습니다.",
    "对话历史已被压缩 - 之前的消息可能已被摘要。",
    "会話履歴が圧縮されました - 以前のメッセージは要約されている場合があります。",
];

/// `PGt`'s cap on an author's name.
const NAME: usize = 120;

struct Row {
    who: String,
    at: i64,
    parts: Vec<String>,
    assistant: usize,
}

/// The session's `messages`, oldest first, as Factory's Markdown; `owner`
/// the session owner's user id (`lf`), none when every author is the owner.
pub fn markdown(messages: &[Value], owner: Option<&str>) -> String {
    let mut rows: Vec<Row> = Vec::new();
    // Whether the last row is an assistant row still open to the next.
    let mut open = false;
    for message in messages {
        if hook(message) || compressed_notice(message) {
            continue;
        }
        let blocks = blocks(message);
        if message["role"] == "assistant" {
            let parts = blocks.iter().filter_map(part).collect::<Vec<_>>();
            match rows.last_mut().filter(|r| open && r.assistant < ROW_BREAK) {
                Some(row) => {
                    row.parts.extend(parts);
                    row.assistant += 1;
                }
                None => rows.push(Row { who: "Assistant".into(), at: at(message), parts, assistant: 1 }),
            }
            open = true;
            continue;
        }
        if message["role"] != "user" {
            continue;
        }
        if !blocks.is_empty() && blocks.iter().all(|b| b["type"] == "tool_result") {
            continue;
        }
        let parts = blocks.iter().filter(|b| b["type"] == "text").filter_map(part).collect();
        rows.push(Row { who: sender(message, owner), at: at(message), parts, assistant: 0 });
        open = false;
    }
    rows.into_iter()
        .filter_map(|row| {
            let text = joined(&row.parts);
            (!text.is_empty()).then(|| format!("## {}\n\n_{}_\n\n{text}", row.who, iso(row.at)))
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

fn blocks(message: &Value) -> Vec<Value> {
    match &message["content"] {
        Value::Array(blocks) => blocks.clone(),
        Value::String(text) => vec![serde_json::json!({"type": "text", "text": text})],
        _ => Vec::new(),
    }
}

/// A block's text in a row (`b0a`): a text part as it is, a tool call as
/// `y0a` writes it, nothing else.
fn part(block: &Value) -> Option<String> {
    match block["type"].as_str()? {
        "text" => block["text"].as_str().map(str::to_owned),
        "tool_use" => {
            let input = serde_json::to_string_pretty(&block["input"]).unwrap_or_else(|_| "null".into());
            Some(format!("Tool: {}\n```json\n{input}\n```", block["name"].as_str().unwrap_or_default()))
        }
        _ => None,
    }
}

/// `TYi`: the parts with words, a blank line between.
fn joined(parts: &[String]) -> String {
    parts.iter().filter(|p| !p.trim().is_empty()).cloned().collect::<Vec<_>>().join("\n\n")
}

/// `isPersistedHookMessage`: a hook's event, commands and status.
fn hook(message: &Value) -> bool {
    ["hookEventName", "hookCommands", "hookStatus"].iter().all(|k| !message[k].is_null() && message[k] != false && message[k] != "")
}

/// `g0a`: the person's single-text message, shown to them only, no source,
/// that is the compression notice.
fn compressed_notice(message: &Value) -> bool {
    let blocks = blocks(message);
    message["role"] == "user"
        && message["visibility"] == "user_only"
        && message["userMessageSource"].is_null()
        && blocks.len() == 1
        && blocks[0]["type"] == "text"
        && blocks[0]["text"].as_str().is_some_and(|t| COMPRESSED.contains(&t.trim()))
}

/// A person's message's `<who>` (`X5i`, `PGt`).
fn sender(message: &Value, owner: Option<&str>) -> String {
    match message["sender"]["kind"].as_str() {
        Some("orchestrator") => return "orchestrator".into(),
        Some("agent") => {
            if let Some(title) = message["sender"]["title"].as_str() {
                return title.to_owned();
            }
        }
        _ => {}
    }
    let other = owner.is_some_and(|o| message["author"]["userId"].as_str().is_some_and(|u| u != o));
    let name = message["author"]["name"].as_str().filter(|_| other).map(|n| {
        let spaced: String = n.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
        let folded = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
        folded.chars().take(NAME).collect::<String>().trim().to_owned()
    });
    name.filter(|n| !n.is_empty()).unwrap_or_else(|| "User".into())
}

fn at(message: &Value) -> i64 {
    message["createdAt"].as_i64().or_else(|| message["createdAt"].as_f64().map(|f| f as i64)).unwrap_or(0)
}

/// `new Date(createdAt).toISOString()`.
fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text(role: &str, at: i64, text: &str) -> Value {
        json!({"id": format!("m{at}"), "role": role, "createdAt": at, "content": [{"type": "text", "text": text}]})
    }

    #[test]
    fn a_session_reads_as_factorys_markdown() {
        let messages = [
            text("user", 0, "Ask me something"),
            json!({"id": "a1", "role": "assistant", "createdAt": 1_000, "content": [
                {"type": "text", "text": "On it."},
                {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a.rs"}},
            ]}),
            json!({"id": "r1", "role": "user", "createdAt": 1_500, "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "fn a() {}"}]}),
            text("assistant", 2_000, "Asked."),
            json!({"id": "h1", "role": "user", "createdAt": 2_100, "content": [{"type": "text", "text": "hook ran"}],
                "hookEventName": "Stop", "hookCommands": ["x"], "hookStatus": "ok"}),
            json!({"id": "c1", "role": "user", "createdAt": 2_200, "visibility": "user_only",
                "content": [{"type": "text", "text": COMPRESSED[0]}]}),
            json!({"id": "u2", "role": "user", "createdAt": 3_000, "sender": {"kind": "agent", "title": "Question Asker"},
                "content": [{"type": "text", "text": "Coffee."}]}),
            json!({"id": "u3", "role": "user", "createdAt": 4_000, "sender": {"kind": "orchestrator", "sessionId": "m1"},
                "content": [{"type": "text", "text": "Go on."}]}),
            text("user", 5_000, "   "),
        ];
        assert_eq!(
            markdown(&messages, None),
            "## User\n\n_1970-01-01T00:00:00.000Z_\n\nAsk me something\n\n---\n\n\
             ## Assistant\n\n_1970-01-01T00:00:01.000Z_\n\nOn it.\n\nTool: Read\n```json\n{\n  \"file_path\": \"a.rs\"\n}\n```\n\nAsked.\n\n---\n\n\
             ## Question Asker\n\n_1970-01-01T00:00:03.000Z_\n\nCoffee.\n\n---\n\n\
             ## orchestrator\n\n_1970-01-01T00:00:04.000Z_\n\nGo on."
        );
    }

    #[test]
    fn another_authors_name_shows_only_when_they_arent_the_owner() {
        let mut said = text("user", 0, "Hi");
        said["author"] = json!({"userId": "u-2", "name": "Ada  Lovelace"});
        assert!(markdown(&[said.clone()], Some("u-1")).starts_with("## Ada Lovelace"), "PGt");
        assert!(markdown(&[said.clone()], Some("u-2")).starts_with("## User"));
        assert!(markdown(&[said], None).starts_with("## User"), "Daemon: one person");
    }

    #[test]
    fn a_long_run_of_replies_starts_a_new_row_after_a_hundred() {
        let messages: Vec<Value> = (0..101).map(|n| text("assistant", n * 1_000, &format!("r{n}"))).collect();
        let md = markdown(&messages, None);
        assert_eq!(md.matches("## Assistant").count(), 2, "bYi");
        assert!(md.ends_with("## Assistant\n\n_1970-01-01T00:01:40.000Z_\n\nr100"), "{md}");
    }
}
