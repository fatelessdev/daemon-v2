//! A workstream's Ledger progress report, as the Factory desktop app reads it
//! (`Yau`, R:899429; the schema `Vau`, `qau`, R:899243-899301; the panel `Ksc`,
//! `qsc`, `$sc`, `Gsc`, R:557990-558984). The orchestrator publishes
//! `ledger/progress.json` to the shared folder; the "Migration" tab draws it.
//! No drawing here.
use serde_json::Value;

use crate::markdown::parser::TopBlock;
use crate::markdown::{Block, BlockTree};

/// `yNt`: the folder the Ledger's records live in.
pub const FOLDER: &str = "ledger";
/// `Udt`: the report. The Files tab leaves it out (R:898690).
pub const PROGRESS_PATH: &str = "ledger/progress.json";
pub const PROMISE_PATH: &str = "ledger/promise.md";
pub const PLAN_PATH: &str = "ledger/plan.md";

/// How often the panel's clock moves (`Joc`), and how long a report reads as
/// "Updated just now" (`Yoc`).
pub const CLOCK_MS: u64 = 30_000;
const JUST_NOW_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Progress {
    pub estimate: Option<f64>,
    pub status: String,
    pub summary: String,
    pub efforts: Vec<Effort>,
    pub remaining_work: String,
    pub history: Vec<HistoryEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Effort {
    pub id: String,
    pub title: String,
    pub description: String,
    pub agents: Vec<EffortAgent>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffortAgent {
    pub session_id: String,
    pub assignment: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    pub id: String,
    pub title: String,
    pub description: String,
    /// Only a time that parses (`Hau`).
    pub recorded_at: Option<String>,
}

/// `bhe`: anything but a string reads as empty.
fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

/// `Cgn`: an array's items that parse; anything else is an empty list.
fn items<T>(value: &Value, parse: impl Fn(&Value) -> Option<T>) -> Vec<T> {
    value.as_array().map(|list| list.iter().filter_map(parse).collect()).unwrap_or_default()
}

/// `m3.uniqBy`: the first of each id.
fn unique_by<T>(list: Vec<T>, id: impl Fn(&T) -> &str) -> Vec<T> {
    let mut seen = std::collections::HashSet::new();
    list.into_iter().filter(|item| seen.insert(id(item).to_owned())).collect()
}

/// A required string (`Z()`).
fn required(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn effort(value: &Value) -> Option<Effort> {
    let agents = items(&value["agents"], |agent| {
        Some(EffortAgent { session_id: required(&agent["sessionId"])?, assignment: text(&agent["assignment"]) })
    });
    Some(Effort {
        id: required(&value["id"])?,
        title: required(&value["title"])?,
        description: text(&value["description"]),
        agents: unique_by(agents, |a| &a.session_id),
    })
}

fn history_entry(value: &Value) -> Option<HistoryEntry> {
    Some(HistoryEntry {
        id: required(&value["id"])?,
        title: required(&value["title"])?,
        description: text(&value["description"]),
        recorded_at: value["recordedAt"]
            .as_str()
            .filter(|at| chrono::DateTime::parse_from_rfc3339(at).is_ok())
            .map(str::to_owned),
    })
}

/// The report, when the body is a JSON object (`qau`). Every field is
/// forgiving: `current` that doesn't match is an empty one (`zau`), and bad
/// list items drop out, so only unparsable JSON or a non-object is unreadable.
pub fn parse_progress(body: &str) -> Option<Progress> {
    let value: Value = serde_json::from_str(body).ok()?;
    if !value.is_object() {
        return None;
    }
    let current = &value["current"];
    let (status, summary, efforts, remaining_work) = if current.is_object() {
        (
            text(&current["status"]),
            text(&current["summary"]),
            unique_by(items(&current["efforts"], effort), |e| &e.id),
            text(&current["remainingWork"]),
        )
    } else {
        Default::default()
    };
    Some(Progress {
        estimate: value["progressEstimate"].as_f64().filter(|n| n.is_finite()),
        status,
        summary,
        efforts,
        remaining_work,
        history: unique_by(items(&value["history"], history_entry), |e| &e.id),
    })
}

/// A readable report, and where it came from (`Yb`'s result).
#[derive(Debug, Clone, PartialEq)]
pub struct Read {
    pub document_id: String,
    pub version: String,
    pub updated_at: Option<String>,
    pub progress: Progress,
}

/// What the panel shows (`$B`, R:899479).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Content<'a> {
    Ready(&'a Read),
    Unavailable,
    Loading,
    Unreadable,
    Missing,
}

/// The inputs of `Yau`'s choice.
#[derive(Debug, Clone, Copy)]
pub struct ContentInputs<'a> {
    /// The report at hand, or the last readable one of the same document.
    pub read: Option<&'a Read>,
    /// The folder's listing failed (`g.isError`).
    pub listing_failed: bool,
    /// The folder is being listed, or the report read, for the first time.
    pub pending: bool,
    /// The latest report didn't parse, with no earlier one to show.
    pub unreadable: bool,
}

pub fn content(inputs: ContentInputs<'_>) -> Content<'_> {
    if let Some(read) = inputs.read {
        return Content::Ready(read);
    }
    if inputs.listing_failed {
        return Content::Unavailable;
    }
    if inputs.pending {
        return Content::Loading;
    }
    if inputs.unreadable {
        return Content::Unreadable;
    }
    Content::Missing
}

/// `missions.progress` empty states: their title and description.
pub fn empty_words(content: Content<'_>) -> Option<(&'static str, &'static str)> {
    match content {
        Content::Missing => Some((
            "No progress yet",
            "This will fill in once the orchestrator publishes its first report.",
        )),
        Content::Unreadable => Some((
            "Progress couldn't be read",
            "The latest report isn't valid JSON or doesn't match the expected format. Open it to see what the orchestrator wrote.",
        )),
        Content::Unavailable => Some((
            "Progress isn't available",
            "Progress is published in the workstream's shared folder, which can't be reached from here.",
        )),
        Content::Ready(_) | Content::Loading => None,
    }
}

/// The estimate as a whole percent from 0 to 100 (`Math.round(min(max))`).
pub fn estimate_percent(estimate: f64) -> u8 {
    estimate.clamp(0.0, 100.0).round() as u8
}

/// "Updated …" (`missions.progress.updated`, `updatedJustNow`).
pub fn updated_label(updated_at: Option<&str>, now_ms: i64, ago: impl Fn(i64) -> String) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(updated_at?).ok()?.timestamp_millis();
    Some(if now_ms - at < JUST_NOW_MS { "Updated just now".to_owned() } else { format!("Updated {}", ago(at)) })
}

/// A history entry's time (`Gsc`): the time alone today, else the date too.
pub fn history_time(recorded_at: &str, now: chrono::DateTime<chrono::Local>) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(recorded_at).ok()?.with_timezone(&chrono::Local);
    Some(if at.date_naive() == now.date_naive() {
        at.format("%-I:%M %p").to_string()
    } else {
        at.format("%b %-d, %-I:%M %p").to_string()
    })
}

/// "{count} working" (`workingCount`), when any is.
pub fn working_count(working: usize) -> Option<String> {
    (working > 0).then(|| format!("{working} working"))
}

/// A history entry's full time, on hover (`formatDateTime`).
pub fn history_full_time(recorded_at: &str) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(recorded_at).ok()?.with_timezone(&chrono::Local);
    Some(at.format("%b %-d, %Y, %-I:%M %p").to_string())
}

/// `Koc`: a path's name split at its extension; a leading dot starts no
/// extension.
pub fn stem_and_extension(path: &str) -> (&str, &str) {
    let name = super::shared_files::file_name(path);
    match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    }
}

/// `decodeURIComponent`, leaving text that doesn't decode as it is (`qoc`).
fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut ix = 0;
    while ix < bytes.len() {
        if bytes[ix] == b'%' {
            let hex = bytes.get(ix + 1..ix + 3).and_then(|h| std::str::from_utf8(h).ok());
            let Some(byte) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) else {
                return text.to_owned();
            };
            out.push(byte);
            ix += 3;
        } else {
            out.push(bytes[ix]);
            ix += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

/// `Woc`: the shared-folder path a report's link names, when it names one:
/// no fragment, no `//`, no scheme (`Voc`), and no empty, `.` or `..` segment.
pub fn file_target(href: &str) -> Option<String> {
    if href.starts_with('#') || href.starts_with("//") {
        return None;
    }
    let scheme_end = href.find(':');
    if let Some(end) = scheme_end {
        let scheme = &href[..end];
        let mut chars = scheme.chars();
        if chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
        {
            return None;
        }
    }
    let path = href.split(['?', '#']).next().unwrap_or_default();
    let decoded = percent_decoded(path);
    let path = decoded.strip_prefix("./").or_else(|| decoded.strip_prefix('/')).unwrap_or(&decoded);
    path.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..").then(|| path.to_owned())
}

/// `G0`: a link to a GitHub pull request (`/{owner}/{repo}/pull/{number}`),
/// which opens in Daemon's pull request view (`lon`).
pub fn is_pull_request(url: &str) -> bool {
    let Some(path) = url.strip_prefix("https://github.com/").or_else(|| url.strip_prefix("http://github.com/")) else {
        return false;
    };
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let segments: Vec<&str> = path.trim_end_matches('/').split('/').collect();
    matches!(segments.as_slice(), [owner, repo, "pull", number, ..]
        if !owner.is_empty() && !repo.is_empty() && !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

/// `K_e`'s `allowedElements` with `unwrapDisallowed`: a report's prose holds
/// paragraphs, lists, links, emphasis and code. A heading reads as a
/// paragraph, a quote as what it holds, and a rule as nothing.
pub fn prose_tree(source: &str) -> BlockTree {
    fn allowed(block: &Block, out: &mut Vec<Block>) {
        match block {
            Block::Heading { runs, .. } => out.push(Block::Paragraph { runs: runs.clone() }),
            Block::BlockQuote { children } => children.iter().for_each(|child| allowed(child, out)),
            Block::Rule => {}
            Block::Table { header, rows, .. } => {
                for row in std::iter::once(header).chain(rows) {
                    out.push(Block::Paragraph { runs: row.iter().flatten().cloned().collect() });
                }
            }
            Block::List { ordered_start, items } => out.push(Block::List {
                ordered_start: *ordered_start,
                items: items
                    .iter()
                    .map(|item| {
                        let mut kept = Vec::new();
                        item.iter().for_each(|child| allowed(child, &mut kept));
                        kept
                    })
                    .collect(),
            }),
            other => out.push(other.clone()),
        }
    }
    let parsed = crate::markdown::parse_full(source);
    let blocks = parsed
        .blocks
        .iter()
        .flat_map(|top| {
            let mut kept = Vec::new();
            allowed(&top.block, &mut kept);
            let range = top.range.clone();
            kept.into_iter().map(move |block| std::sync::Arc::new(TopBlock { range: range.clone(), block }))
        })
        .collect();
    BlockTree { blocks }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_report_parses_as_factorys_forgiving_schema() {
        let progress = parse_progress(
            r#"{
              "progressEstimate": 85,
              "current": {
                "status": "Works; review remains.",
                "summary": "Mostly done.",
                "efforts": [
                  {"id": "a", "title": "Scale", "description": "Test it", "agents": [
                    {"sessionId": "s1", "assignment": "Verify"},
                    {"sessionId": "s1", "assignment": "Again"},
                    {"assignment": "no session"}
                  ]},
                  {"id": "a", "title": "Repeat"},
                  {"title": "no id"}
                ],
                "remainingWork": "- Fix findings"
              },
              "history": [
                {"id": "h1", "recordedAt": "2026-10-23T08:02:17Z", "title": "Approved", "description": "Yes"},
                {"id": "h2", "recordedAt": "not a time", "title": "Undated"},
                {"id": "h1", "title": "Repeat"},
                7
              ]
            }"#,
        )
        .unwrap();
        assert_eq!(progress.estimate, Some(85.0));
        assert_eq!(progress.status, "Works; review remains.");
        assert_eq!(progress.efforts.len(), 1, "repeats and items without an id drop out");
        assert_eq!(
            progress.efforts[0].agents,
            vec![EffortAgent { session_id: "s1".into(), assignment: "Verify".into() }]
        );
        assert_eq!(progress.remaining_work, "- Fix findings");
        assert_eq!(progress.history.len(), 2);
        assert_eq!(progress.history[1].recorded_at, None, "only a time that parses");
        assert_eq!(progress.history[1].description, "");
    }

    #[test]
    fn only_bad_json_or_a_non_object_is_unreadable() {
        assert_eq!(parse_progress("not json"), None);
        assert_eq!(parse_progress("[1]"), None);
        assert_eq!(parse_progress("{}"), Some(Progress::default()));
        let odd = parse_progress(r#"{"progressEstimate":"high","current":3,"history":"none"}"#).unwrap();
        assert_eq!(odd, Progress::default(), "`zau`: an empty current, no estimate, no history");
    }

    #[test]
    fn the_panels_states_follow_factorys_order() {
        let read = Read { document_id: "d".into(), version: "1".into(), updated_at: None, progress: Progress::default() };
        let inputs = |read, listing_failed, pending, unreadable| ContentInputs { read, listing_failed, pending, unreadable };
        assert_eq!(content(inputs(Some(&read), true, true, true)), Content::Ready(&read), "a report wins");
        assert_eq!(content(inputs(None, true, true, true)), Content::Unavailable);
        assert_eq!(content(inputs(None, false, true, true)), Content::Loading);
        assert_eq!(content(inputs(None, false, false, true)), Content::Unreadable);
        assert_eq!(content(inputs(None, false, false, false)), Content::Missing);
        assert_eq!(empty_words(Content::Missing).unwrap().0, "No progress yet");
        assert_eq!(empty_words(Content::Loading), None);
    }

    #[test]
    fn a_reports_links_name_a_shared_file_or_a_web_page() {
        assert_eq!(file_target("ledger/plan.md").as_deref(), Some("ledger/plan.md"));
        assert_eq!(file_target("./ledger/plan.md#top").as_deref(), Some("ledger/plan.md"));
        assert_eq!(file_target("my%20notes.md?x=1").as_deref(), Some("my notes.md"));
        assert_eq!(file_target("#section"), None);
        assert_eq!(file_target("//host/path"), None);
        assert_eq!(file_target("https://example.com/a.md"), None);
        assert_eq!(file_target("mailto:a@b.c"), None);
        assert_eq!(file_target("../secret.md"), None);
        assert_eq!(file_target("a//b.md"), None);
        assert!(is_pull_request("https://github.com/acme/app/pull/12"));
        assert!(is_pull_request("https://github.com/acme/app/pull/12/files?w=1"));
        assert!(!is_pull_request("https://github.com/acme/app/issues/12"));
        assert!(!is_pull_request("https://example.com/acme/app/pull/12"));
    }

    #[test]
    fn a_reports_prose_keeps_factorys_allowed_elements() {
        let tree = prose_tree("# Title\n\n> quoted\n\n---\n\n- item\n\n```rust\nlet a = 1;\n```\n");
        let kinds: Vec<&'static str> = tree
            .blocks
            .iter()
            .map(|top| match &top.block {
                Block::Paragraph { .. } => "paragraph",
                Block::List { .. } => "list",
                Block::CodeBlock { .. } => "code",
                _ => "other",
            })
            .collect();
        assert_eq!(kinds, ["paragraph", "paragraph", "list", "code"]);
    }

    #[test]
    fn the_small_words_are_factorys() {
        assert_eq!(stem_and_extension("ledger/promise.md"), ("promise", ".md"));
        assert_eq!(stem_and_extension(".env"), (".env", ""));
        assert_eq!(estimate_percent(84.6), 85);
        assert_eq!(estimate_percent(140.0), 100);
        assert_eq!(estimate_percent(-3.0), 0);
        assert_eq!(working_count(0), None);
        assert_eq!(working_count(2).as_deref(), Some("2 working"));
        let at = "2026-11-05T10:00:00Z";
        let ms = chrono::DateTime::parse_from_rfc3339(at).unwrap().timestamp_millis();
        let ago = |_| "5 minutes ago".to_owned();
        assert_eq!(updated_label(Some(at), ms + 59_000, ago).as_deref(), Some("Updated just now"));
        assert_eq!(updated_label(Some(at), ms + 60_000, ago).as_deref(), Some("Updated 5 minutes ago"));
        assert_eq!(updated_label(None, ms, ago), None);
    }
}
