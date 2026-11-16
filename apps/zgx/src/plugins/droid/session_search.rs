//! Daemon: Droid's search over its sessions' content, for the command
//! palette (B15c), as the Factory desktop app's palette searches them
//! (`nof`, `tof` R:1067368-1067391, its rows R:1065919-1065990): asked of
//! this device's Droid daemon through the engine (`SearchDroidSessions`,
//! the query alone), each session found shaped as its row reads, and one
//! opened in its chat (made and bound when none holds it, as the GPUI
//! shell's `open_droid_search_hit`: automations_bridge.rs `open_session`).
//!
//! A row: the session, its title (none: the plugin says "Untitled
//! Session"), when it last moved, how many hits it has (`hitCount`, "3
//! matches"), the first two snippets (`Sn.slice(0, 2)`), and the window chat
//! that holds it on this device, if one does (its state and project then
//! drawn as the palette draws that chat). A snippet is cleaned of Markdown
//! as the app's `kif` cleans it (R:1065330-1065347), its `<mark>`s read as
//! Droid's `sessionSearchSnippetSegments` reads them (the source's own
//! `&lt;mark&gt;` kept as written), and its whitespace run together as the
//! app's one truncated line shows it: `{ text, at }`, `at` the matched
//! bytes (1-based, the palette's `marked`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value as Json, json};

use super::Asked;

/// The engine's search (crates/rpc `SEARCH_DROID_SESSIONS`).
pub const SEARCH_SESSIONS: &str = "SearchDroidSessions";

/// `An = Sn.slice(0, 2)`: the snippets a row shows.
const SNIPPETS: usize = 2;

/// The ops here.
pub const OPS: &[&str] = &["search_sessions", "search_open"];

/// Op `op` (one of [`OPS`]) asked with `asked`.
pub fn call(op: &str, asked: &Json) -> Result<Asked, String> {
    let given = |name: &str| asked[name].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    match op {
        "search_sessions" => match given("query") {
            Some(query) => Ok(Asked::Engine { method: SEARCH_SESSIONS, params: json!({ "query": query }), answer: super::Answer::Search }),
            None => Err("Search for what?".into()),
        },
        _ => match given("session") {
            Some(session) => Ok(Asked::Session { session, title: given("title") }),
            None => Err("Which session?".into()),
        },
    }
}

/// The engine's hits (`[SessionSearchHit]`) as the palette's rows, in
/// Droid's order; `chats` the window's chats, `here` this device.
pub fn rows(hits: &Json, chats: &Json, here: Option<&str>) -> Json {
    let held = |session: &str| {
        chats
            .as_array()
            .into_iter()
            .flatten()
            .find(|c| c["harnessSessionId"].as_str() == Some(session) && here.is_some() && c["deviceId"].as_str() == here)
            .and_then(|c| c["id"].as_str())
    };
    let rows = hits
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|hit| {
            let session = hit["sessionId"].as_str()?;
            let snippets = hit["snippets"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Json::as_str)
                .take(SNIPPETS)
                .map(|raw| {
                    let (text, at) = snippet(raw);
                    json!({ "text": text, "at": at })
                })
                .collect::<Vec<_>>();
            let mut row = json!({
                "session": session,
                "count": hit["hitCount"].as_u64().unwrap_or(0),
                "snippets": snippets,
            });
            if let Some(title) = hit["title"].as_str().filter(|t| !t.trim().is_empty()) {
                row["title"] = json!(title);
            }
            if let Some(at) = hit["updatedAt"].as_i64() {
                row["time"] = json!(at);
            }
            if let Some(chat) = held(session) {
                row["chat"] = json!(chat);
            }
            Some(row)
        })
        .collect();
    Json::Array(rows)
}

/// `kif`'s rules, in its order.
static KIF: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"```[\s\S]*?```", ""),
        (r"`([^`]+)`", "${1}"),
        (r"\*\*([^*]+)\*\*", "${1}"),
        (r"\*([^*]+)\*", "${1}"),
        (r"__([^_]+)__", "${1}"),
        (r"_([^_]+)_", "${1}"),
        (r"#{1,6}\s+", ""),
        (r"\[([^\]]+)\]\([^)]+\)", "${1}"),
        (r"!\[([^\]]*)\]\([^)]+\)", ""),
        (r"(?m)^[-*+]\s+", ""),
        (r"(?m)^\d+\.\s+", ""),
        (r"(?m)^>\s+", ""),
        (r"\n{3,}", "\n\n"),
    ]
    .into_iter()
    .map(|(rule, with)| (Regex::new(rule).expect("kif"), with))
    .collect()
});

/// A snippet as its row shows it: its text, and the bytes a match covers.
pub fn snippet(raw: &str) -> (String, Vec<usize>) {
    let mut text = raw.to_string();
    for (rule, with) in KIF.iter() {
        text = rule.replace_all(&text, *with).into_owned();
    }
    let text = text.trim();
    // (`sessionSearchSnippetSegments`: the marks off, each character marked
    // whether one covered it; then the entities undone, one covered when any
    // of it was.)
    let mut plain: Vec<(char, bool)> = Vec::new();
    let mut lit = false;
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("<mark>") {
            lit = true;
            rest = after;
        } else if let Some(after) = rest.strip_prefix("</mark>") {
            lit = false;
            rest = after;
        } else {
            let c = rest.chars().next().expect("not empty");
            plain.push((c, lit));
            rest = &rest[c.len_utf8()..];
        }
    }
    let mut chars: Vec<(char, bool)> = Vec::new();
    let mut i = 0;
    while i < plain.len() {
        let entity = [("&lt;", '<'), ("&gt;", '>'), ("&amp;", '&')].into_iter().find(|(name, _)| {
            let n = name.chars().count();
            i + n <= plain.len() && plain[i..i + n].iter().map(|(c, _)| *c).eq(name.chars())
        });
        match entity {
            Some((name, c)) => {
                let n = name.chars().count();
                chars.push((c, plain[i..i + n].iter().any(|(_, l)| *l)));
                i += n;
            }
            None => {
                chars.push(plain[i]);
                i += 1;
            }
        }
    }
    // (One line, as the app's truncated text shows it: whitespace run
    // together.)
    let mut out = String::new();
    let mut at = Vec::new();
    let mut space = false;
    for (c, lit) in chars {
        if c.is_whitespace() {
            if !space && !out.is_empty() {
                out.push(' ');
                space = true;
            }
            continue;
        }
        space = false;
        let from = out.len();
        out.push(c);
        if lit {
            at.extend(from + 1..=out.len());
        }
    }
    (out.trim_end().to_string(), at)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snippet_reads_as_the_apps_line_with_its_match_marked() {
        let (text, at) = snippet("…we **fixed** the <mark>cache</mark>\n\n- `run` it");
        assert_eq!(text, "…we fixed the cache run it", "kif: bold, list, code off; one line");
        let cache = text.find("cache").unwrap();
        assert_eq!(at, (cache + 1..=cache + 5).collect::<Vec<_>>());
        let (text, at) = snippet("a &lt;mark&gt; b <mark>x&amp;y</mark>");
        assert_eq!(text, "a <mark> b x&y", "the source's own tag kept as written");
        assert_eq!(at.len(), 3);
        let (text, _) = snippet("```\ncode\n```\nafter");
        assert_eq!(text, "after");
    }

    #[test]
    fn rows_count_hits_show_two_snippets_and_find_the_chat_here() {
        let hits = json!([
            {"sessionId": "s-1", "title": "Fix it", "updatedAt": 7, "hitCount": 3, "snippets": ["one", "two", "three"]},
            {"sessionId": "s-2", "hitCount": 1, "snippets": ["<mark>x</mark>"]},
            {"title": "no id"},
        ]);
        let chats = json!([
            {"id": "c-there", "harnessSessionId": "s-1", "deviceId": "d-2"},
            {"id": "c-1", "harnessSessionId": "s-1", "deviceId": "d-1"},
        ]);
        let rows = rows(&hits, &chats, Some("d-1"));
        assert_eq!(rows.as_array().unwrap().len(), 2);
        assert_eq!(rows[0]["count"], 3);
        assert_eq!(rows[0]["snippets"].as_array().unwrap().len(), 2, "Sn.slice(0, 2)");
        assert_eq!((rows[0]["chat"].as_str(), rows[0]["time"].as_i64()), (Some("c-1"), Some(7)));
        assert!(rows[1]["title"].is_null() && rows[1]["chat"].is_null(), "untitled, held by no chat");
        assert_eq!(rows[1]["snippets"][0], json!({"text": "x", "at": [1]}));
    }

    #[test]
    fn the_ops_ask_a_search_and_open_a_hit() {
        assert!(matches!(call("search_sessions", &json!({"query": " cache "})), Ok(Asked::Engine { method: SEARCH_SESSIONS, ref params, .. }) if params["query"] == "cache"));
        assert!(call("search_sessions", &json!({"query": " "})).is_err());
        assert_eq!(call("search_open", &json!({"session": "s-1", "title": "T"})), Ok(Asked::Session { session: "s-1".into(), title: Some("T".into()) }));
        assert!(call("search_open", &json!({})).is_err());
    }
}
