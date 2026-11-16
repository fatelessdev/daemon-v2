//! A workstream's Ledger progress report, as the Factory desktop app reads it
//! (`Yau`, R:899429; the schema `Vau`, `qau`, R:899243-899301; `Wau`,
//! R:899302; the panel `Ksc`, `qsc`, `$sc`, `Qsc`, `Gsc`, `Wsc`,
//! R:557905-558984; its prose `K_e`, R:557730). The lead publishes
//! `ledger/progress.json` to the workstream's shared folder; the "Migration"
//! tab draws it. Rules only, no drawing: the GPUI app's
//! `crates/ui/src/harness/ledger.rs` carried beside the proxy (5.4), its
//! tests with it. `prose_tree` stays behind (it is built on the GPUI app's
//! Markdown parser): here `prose` rewrites a report's Markdown to what
//! `K_e` lets through, for Zeron's `@ds/markdown` to draw (5.20 point 1).
use serde_json::Value;
use std::sync::LazyLock;

/// `Udt`: the report. The Files tab leaves it out (R:898690).
pub const PROGRESS_PATH: &str = "ledger/progress.json";
/// `${yNt}/promise.md`, `${yNt}/plan.md` (R:899452, R:899462).
pub const PROMISE_PATH: &str = "ledger/promise.md";
pub const PLAN_PATH: &str = "ledger/plan.md";

/// How often the panel's clock moves (`Joc`), and how long a report reads as
/// "Updated just now" (`Yoc`).
pub const CLOCK: std::time::Duration = std::time::Duration::from_secs(30);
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

/// A readable report, and where it came from (`Wau`'s `x`).
#[derive(Debug, Clone, PartialEq)]
pub struct Read {
    pub document_id: String,
    pub version: String,
    pub updated_at: Option<String>,
    pub progress: Progress,
}

/// `bft` (R:897564): version `a` older than `b` (a shorter one is older;
/// the same length, by its characters).
pub fn older(a: &str, b: &str) -> bool {
    if a.len() == b.len() { a < b } else { a.len() < b.len() }
}

/// Whether `new` takes the last readable report's place (`Wau`'s
/// `setQueryData`, R:899350-899354): unless it is the same document at an
/// older version.
pub fn replaces(new: &Read, last: Option<&Read>) -> bool {
    !last.is_some_and(|last| last.document_id == new.document_id && older(&new.version, &last.version))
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

impl Content<'_> {
    /// The state's word on the wire (the plugin words it, `locales/`).
    pub fn key(&self) -> &'static str {
        match self {
            Content::Ready(_) => "ready",
            Content::Unavailable => "unavailable",
            Content::Loading => "loading",
            Content::Unreadable => "unreadable",
            Content::Missing => "missing",
        }
    }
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

/// `Yau`'s order (R:899479-899488).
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

/// The estimate as a whole percent from 0 to 100 (`Math.round(min(max))`).
pub fn estimate_percent(estimate: f64) -> u8 {
    estimate.clamp(0.0, 100.0).round() as u8
}

/// "Updated …" (`qsc`, R:558526-558531): just now under a minute, else how
/// long ago (`missions.progress.updated`'s `{time}`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Updated {
    JustNow,
    Ago(String),
}

pub fn updated(updated_at: Option<&str>, now_ms: i64) -> Option<Updated> {
    let at = chrono::DateTime::parse_from_rfc3339(updated_at?).ok()?.timestamp_millis();
    Some(if now_ms - at < JUST_NOW_MS { Updated::JustNow } else { Updated::Ago(ago(at, now_ms)) })
}

/// `formatRelativeTime` (`Xoe`: `Intl.RelativeTimeFormat` in English, long,
/// `numeric: "auto"`, its count cut toward zero), of a time `at_ms` before
/// `now_ms`. The units are `YBi`'s, as listeners.rs `next_run_label` reads
/// a time ahead.
pub fn ago(at_ms: i64, now_ms: i64) -> String {
    const UNITS: [(&str, i64); 7] =
        [("year", 31_536_000), ("month", 2_592_000), ("week", 604_800), ("day", 86_400), ("hour", 3_600), ("minute", 60), ("second", 1)];
    let seconds = (now_ms - at_ms) / 1000;
    let Some((unit, size)) = UNITS.into_iter().find(|(_, size)| seconds.abs() >= *size) else {
        return "now".to_owned();
    };
    match (unit, seconds / size) {
        ("day", 1) => "yesterday".to_owned(),
        ("week" | "month" | "year", 1) => format!("last {unit}"),
        (_, 1) => format!("1 {unit} ago"),
        (_, n) if n > 0 => format!("{n} {unit}s ago"),
        ("day", -1) => "tomorrow".to_owned(),
        ("week" | "month" | "year", -1) => format!("next {unit}"),
        (_, -1) => format!("in 1 {unit}"),
        (_, n) => format!("in {} {unit}s", -n),
    }
}

/// A history entry's time (`Gsc`, R:558310-558326): the time alone on the
/// day of `now`, else the date too, in `now`'s zone.
pub fn history_time<Tz: chrono::TimeZone>(recorded_at: &str, now: &chrono::DateTime<Tz>) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let at = chrono::DateTime::parse_from_rfc3339(recorded_at).ok()?.with_timezone(&now.timezone());
    Some(if at.date_naive() == now.date_naive() {
        at.format("%-I:%M %p").to_string()
    } else {
        at.format("%b %-d, %-I:%M %p").to_string()
    })
}

/// A history entry's full time, on hover (`formatDateTime`: medium date,
/// short time), in `zone`.
pub fn history_full_time<Tz: chrono::TimeZone>(recorded_at: &str, zone: &Tz) -> Option<String>
where
    Tz::Offset: std::fmt::Display,
{
    let at = chrono::DateTime::parse_from_rfc3339(recorded_at).ok()?.with_timezone(zone);
    Some(at.format("%b %-d, %Y, %-I:%M %p").to_string())
}

/// `Koc`: a path's name split at its extension; a leading dot starts no
/// extension.
pub fn stem_and_extension(path: &str) -> (&str, &str) {
    let name = path.rsplit('/').next().unwrap_or(path);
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

/// `G0` (R:310217-310240) over `Q8n`'s match (https, no user or password,
/// R:310186): a link to a pull request on github.com
/// (`/{owner}/{repo}/pull/{number}`) or a merge request on gitlab.com
/// (`/{group}/…/{project}/-/merge_requests/{number}`), named as Factory names
/// it: its repository's path and `#N`, GitLab's `!N` (`jot`).
pub fn pull_request(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let (host, path) = rest.split_once('/')?;
    let github = match host {
        "github.com" => true,
        "gitlab.com" => false,
        _ => return None,
    };
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let at = segments.iter().rposition(|s| *s == if github { "pull" } else { "merge_requests" })?;
    let number: u64 = segments.get(at + 1)?.parse().ok()?;
    let repo = if github {
        &segments[..at]
    } else {
        if at == 0 || segments[at - 1] != "-" {
            return None;
        }
        &segments[..at - 1]
    };
    (repo.len() >= 2).then(|| format!("{}{}{number}", repo.join("/"), if github { '#' } else { '!' }))
}

/// Each pull request a report's prose (as `prose` wrote it) links to, its
/// link and its name: what the Migration tab draws as a pill (`K_e`'s links,
/// R:557785-557797).
pub fn pull_requests(prose: &str) -> impl Iterator<Item = (String, String)> + '_ {
    LINK_TARGET.captures_iter(prose).filter_map(|c| {
        let url = c[1].to_owned();
        pull_request(&url).map(|name| (url, name))
    })
}

static LINK_TARGET: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"\]\((https://[^)\s]+)\)").unwrap());

static FENCE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^ {0,3}(`{3,}|~{3,})").unwrap());
static QUOTE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^(\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?)((?:>\s?)+)").unwrap());
static ATX: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^(\s{0,3}(?:(?:[-*+]|\d{1,9}[.)])\s+)?)#{1,6}(?:\s+(.*?))?(?:\s+#+)?\s*$").unwrap());
static RULE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$").unwrap());
static SETEXT: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^ {0,3}(?:=+|-+)[ \t]*$").unwrap());
static DELIMITER: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$").unwrap());
static TASK: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^(\s*(?:[-*+]|\d{1,9}[.)])\s+)\[[ xX]\]\s+").unwrap());
// (A code span of one or two backticks; the `regex` crate has no
// back-references, and a report's prose has no longer ones.)
static CODE_SPAN: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"``[^`]+(?:`[^`]+)*``|`[^`]+`").unwrap());
static INLINE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r#"!\[[^\]]*\]\([^)]*\)|\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)|~~([^~]+)~~|(https?://[^\s<>()\[\]]+)"#,
    )
    .unwrap()
});

/// A run of text outside code, as `K_e` lets it through: a picture dropped
/// (`img` is no allowed element and has nothing to unwrap), struck words
/// as plain ones (`del` unwrapped), a link that isn't the web's as its words
/// (R:557775, `return y`; a shared-folder path's chip, R:557774, waits for
/// zgx's Files tab: deviation 134), a pull request's link named
/// `owner/repo#N` or `group/project!N` (R:557790, `jot`).
fn inline(run: &str) -> String {
    INLINE
        .replace_all(run, |c: &regex::Captures| {
            if let Some(href) = c.get(2) {
                let words = c.get(1).map_or("", |m| m.as_str());
                let href = href.as_str();
                let lower = href.to_ascii_lowercase();
                if !(lower.starts_with("http://") || lower.starts_with("https://")) {
                    return words.to_owned();
                }
                return match pull_request(href) {
                    Some(name) => format!("[{name}]({href})"),
                    None => c[0].to_owned(),
                };
            }
            if let Some(struck) = c.get(3) {
                return struck.as_str().to_owned();
            }
            if let Some(url) = c.get(4) {
                // (GFM's bare link, its trailing punctuation not its own: a
                // pull request's named as a link would be.)
                let whole = url.as_str();
                let url = whole.trim_end_matches(['.', ',', ':', ';', '!', '?', '*', '_', '~', '\'', '"']);
                let rest = &whole[url.len()..];
                return match pull_request(url) {
                    Some(name) => format!("[{name}]({url}){rest}"),
                    None => whole.to_owned(),
                };
            }
            String::new()
        })
        .into_owned()
}

/// A line's text outside its code spans rewritten by `inline`; a hard
/// break's marks (two spaces, a backslash) dropped (`br` is no allowed
/// element), and a task's box (`input`).
fn line_text(line: &str) -> String {
    let line = TASK.replace(line, "$1");
    let line = line.trim_end_matches([' ', '\t']);
    let line = line.strip_suffix('\\').unwrap_or(line);
    let mut out = String::new();
    let mut at = 0;
    for code in CODE_SPAN.find_iter(line) {
        out.push_str(&inline(&line[at..code.start()]));
        out.push_str(code.as_str());
        at = code.end();
    }
    out.push_str(&inline(&line[at..]));
    out
}

/// A table row's cells (`|` outside code, unescaped), as their words.
fn cells(row: &str) -> Vec<String> {
    let row = row.trim();
    let row = row.strip_prefix('|').unwrap_or(row);
    let row = if row.ends_with('|') && !row.ends_with("\\|") { &row[..row.len() - 1] } else { row };
    let mut out = Vec::new();
    let (mut cell, mut ticks, mut escaped) = (String::new(), false, false);
    for ch in row.chars() {
        match ch {
            '|' if !ticks && !escaped => out.push(std::mem::take(&mut cell)),
            '`' => {
                ticks = !ticks;
                cell.push(ch);
            }
            _ => cell.push(ch),
        }
        escaped = ch == '\\' && !escaped;
    }
    out.push(cell);
    out.into_iter().map(|c| c.trim().replace("\\|", "|")).filter(|c| !c.is_empty()).collect()
}

/// `K_e`'s `allowedElements` with `unwrapDisallowed` (R:557742, 557829-557836),
/// as Markdown again: a report's prose holds paragraphs, lists, links,
/// emphasis and code. A heading reads as a paragraph (its marks stripped), a
/// quote as what it holds (its `>` stripped), a rule as nothing, a table as
/// its rows, one line each (cells apart by a space). Code, fenced, is left
/// as it is. Line by line, so anything stranger stays as it was written.
pub fn prose(source: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let lines: Vec<&str> = source.lines().collect();
    // (An open fence: its mark, its length, and whether it's in a quote.)
    let mut fence: Option<(char, usize, bool)> = None;
    let mut quoted = false;
    let mut ix = 0;
    let blank = |out: &mut Vec<String>| {
        if out.last().is_some_and(|l| !l.trim().is_empty()) {
            out.push(String::new());
        }
    };
    while ix < lines.len() {
        let raw = lines[ix];
        ix += 1;
        if let Some((ch, n, in_quote)) = fence {
            // (Its closing fence: the same mark, at least as long, alone.)
            let line = if in_quote { QUOTE.replace(raw, "$1") } else { std::borrow::Cow::Borrowed(raw) };
            let trimmed = line.trim_start();
            if trimmed.len() >= n && trimmed.chars().take_while(|c| *c == ch).count() >= n && trimmed.trim_matches(ch).trim().is_empty() {
                fence = None;
            }
            out.push(line.into_owned());
            continue;
        }
        let quote = QUOTE.captures(raw).is_some_and(|c| c.get(2).is_some());
        let line = QUOTE.replace(raw, "$1").into_owned();
        // (A quote begun under a paragraph is a block of its own.)
        if quote && !quoted {
            blank(&mut out);
        }
        quoted = quote;
        if line.trim().is_empty() {
            blank(&mut out);
            continue;
        }
        if let Some(open) = FENCE.captures(&line) {
            let mark = &open[1];
            fence = Some((mark.chars().next().unwrap_or('`'), mark.len(), quote));
            out.push(line);
            continue;
        }
        let after_text = out.last().is_some_and(|l| !l.trim().is_empty());
        if after_text && SETEXT.is_match(&line) {
            // (A setext heading's underline: the heading stays, a paragraph.)
            blank(&mut out);
            continue;
        }
        if RULE.is_match(&line) {
            blank(&mut out);
            continue;
        }
        if line.contains('|') && lines.get(ix).is_some_and(|next| DELIMITER.is_match(&QUOTE.replace(next, "$1"))) {
            blank(&mut out);
            let mut row = line;
            ix += 1;
            loop {
                out.push(line_text(&cells(&row).join(" ")));
                out.push(String::new());
                match lines.get(ix).map(|next| QUOTE.replace(next, "$1").into_owned()) {
                    Some(next) if !next.trim().is_empty() && next.contains('|') => {
                        row = next;
                        ix += 1;
                    }
                    _ => break,
                }
            }
            continue;
        }
        if let Some(heading) = ATX.captures(&line) {
            blank(&mut out);
            let words = heading.get(2).map_or("", |m| m.as_str());
            out.push(format!("{}{}", &heading[1], line_text(words)));
            out.push(String::new());
            continue;
        }
        out.push(line_text(&line));
    }
    while out.last().is_some_and(|l| l.trim().is_empty()) {
        out.pop();
    }
    out.join("\n")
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
        assert_eq!(Content::Missing.key(), "missing");
        assert_eq!(Content::Ready(&read).key(), "ready");
    }

    #[test]
    fn the_last_readable_report_gives_way_to_another_document_or_a_newer_version() {
        let read = |id: &str, version: &str| Read { document_id: id.into(), version: version.into(), updated_at: None, progress: Progress::default() };
        assert!(older("9", "10") && older("a", "b") && !older("10", "9"));
        assert!(replaces(&read("d", "2"), None));
        assert!(replaces(&read("d", "3"), Some(&read("d", "2"))));
        assert!(replaces(&read("d", "2"), Some(&read("d", "2"))), "the same version: the same report");
        assert!(!replaces(&read("d", "1"), Some(&read("d", "2"))), "an older version of the same document");
        assert!(replaces(&read("e", "1"), Some(&read("d", "2"))), "another document");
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
        assert_eq!(pull_request("https://github.com/acme/app/pull/12").as_deref(), Some("acme/app#12"));
        assert_eq!(pull_request("https://github.com/acme/app/pull/012/files?w=1").as_deref(), Some("acme/app#12"));
        assert_eq!(pull_request("https://github.com/acme/app/issues/12"), None);
        assert_eq!(pull_request("https://example.com/acme/app/pull/12"), None);
        assert_eq!(pull_request("http://github.com/acme/app/pull/12"), None, "https only (`Q8n`)");
        assert_eq!(pull_request("https://me@github.com/acme/app/pull/12"), None, "no user");
        assert_eq!(pull_request("https://github.com/acme/pull/12"), None, "an owner and a repository");
        assert_eq!(pull_request("https://gitlab.com/g/sub/proj/-/merge_requests/7").as_deref(), Some("g/sub/proj!7"));
        assert_eq!(pull_request("https://gitlab.com/g/proj/merge_requests/7"), None, "GitLab's `-` before it");
    }

    /// `prose_tree`'s test (GPUI ledger.rs): the same input, its blocks now
    /// as the rewritten Markdown.
    #[test]
    fn a_reports_prose_keeps_factorys_allowed_elements() {
        assert_eq!(
            prose("# Title\n\n> quoted\n\n---\n\n- item\n\n```rust\nlet a = 1;\n```\n"),
            "Title\n\nquoted\n\n- item\n\n```rust\nlet a = 1;\n```"
        );
    }

    #[test]
    fn a_reports_prose_unwraps_what_k_e_leaves_out() {
        // A heading under a paragraph is its own paragraph; its closing marks go.
        assert_eq!(prose("Intro\n## Next step ##\nMore"), "Intro\n\nNext step\n\nMore");
        // A setext heading's underline; a rule after a blank line.
        assert_eq!(prose("Done\n===\n\n***\n\nAfter"), "Done\n\nAfter");
        // A quote under a paragraph, nested quotes, a quoted heading.
        assert_eq!(prose("Said:\n> > # Deep\n> on"), "Said:\n\nDeep\n\non");
        // A table: its rows, one line each.
        assert_eq!(
            prose("Before\n\n| Step | State |\n|---|:-:|\n| `a|b` | done |\n| two | |\n\nAfter"),
            "Before\n\nStep State\n\n`a|b` done\n\ntwo\n\nAfter"
        );
        // A list keeps its items; a heading or quote in one loses its marks.
        assert_eq!(prose("- ## Item\n- > note\n1. [x] task"), "- Item\n\n- note\n1. task");
        // Code is left alone, a fence's insides too.
        assert_eq!(prose("```\n# not a heading\n> nor a quote\n```"), "```\n# not a heading\n> nor a quote\n```");
    }

    #[test]
    fn a_reports_links_read_as_factorys() {
        assert_eq!(
            prose("See [the plan](ledger/plan.md), [a note](#top) and [docs](https://docs.example.com) ![chart](c.png)."),
            "See the plan, a note and [docs](https://docs.example.com) ."
        );
        assert_eq!(
            prose("Opened [this](https://github.com/acme/app/pull/12) and https://github.com/acme/app/pull/13; ~~old~~ new."),
            "Opened [acme/app#12](https://github.com/acme/app/pull/12) and [acme/app#13](https://github.com/acme/app/pull/13); old new."
        );
        let named: Vec<(String, String)> = pull_requests(&prose("[a](https://github.com/acme/app/pull/12), [b](https://docs.example.com)")).collect();
        assert_eq!(named, vec![("https://github.com/acme/app/pull/12".into(), "acme/app#12".into())]);
        assert_eq!(prose("Keep `[x](y.md)` as code  "), "Keep `[x](y.md)` as code");
    }

    #[test]
    fn the_small_words_are_factorys() {
        assert_eq!(stem_and_extension("ledger/promise.md"), ("promise", ".md"));
        assert_eq!(stem_and_extension(".env"), (".env", ""));
        assert_eq!(estimate_percent(84.6), 85);
        assert_eq!(estimate_percent(140.0), 100);
        assert_eq!(estimate_percent(-3.0), 0);
        let at = "2026-11-05T10:00:00Z";
        let ms = chrono::DateTime::parse_from_rfc3339(at).unwrap().timestamp_millis();
        assert_eq!(updated(Some(at), ms + 59_000), Some(Updated::JustNow));
        assert_eq!(updated(Some(at), ms + 60_000), Some(Updated::Ago("1 minute ago".into())));
        assert_eq!(updated(Some(at), ms - 5_000), Some(Updated::JustNow), "a clock behind the report's");
        assert_eq!(updated(None, ms), None);
        assert_eq!(ago(ms, ms + 5 * 60_000 + 59_000), "5 minutes ago");
        assert_eq!(ago(ms, ms + 3_600_000), "1 hour ago");
        assert_eq!(ago(ms, ms + 86_400_000 + 5), "yesterday");
        assert_eq!(ago(ms, ms + 8 * 86_400_000), "last week");
        assert_eq!(ago(ms, ms + 3 * 86_400_000), "3 days ago");
    }

    #[test]
    fn a_history_entrys_time_is_the_time_today_else_the_date_too() {
        use chrono::TimeZone;
        let zone = chrono::FixedOffset::east_opt(2 * 3600).unwrap();
        let now = zone.with_ymd_and_hms(2026, 11, 5, 18, 0, 0).unwrap();
        assert_eq!(history_time("2026-11-05T08:02:00Z", &now).as_deref(), Some("10:02 AM"));
        assert_eq!(history_time("2026-11-04T23:30:00Z", &now).as_deref(), Some("1:30 AM"), "the 5th where it's read");
        assert_eq!(history_time("2026-11-03T13:05:00Z", &now).as_deref(), Some("Nov 3, 3:05 PM"));
        assert_eq!(history_full_time("2026-11-03T13:05:00Z", &zone).as_deref(), Some("Nov 3, 2026, 3:05 PM"));
        assert_eq!(history_time("not a time", &now), None);
    }
}
