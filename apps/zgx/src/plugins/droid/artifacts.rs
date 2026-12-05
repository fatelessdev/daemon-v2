//! Daemon: a Droid chat's Artifacts tab, shaped as the Factory desktop app's
//! (1.28.0) session artifacts pane (`OTd`, R28:213265, test id
//! `session-artifacts-panel`): the session's artifacts grouped as `cCo`
//! (R28:213253) groups them, each row labelled as `lCo` (R28:213233) labels it.
//!
//! - Identity is the record's own. The desktop app parses each record's URL
//!   again (`aCo`); for every artifact Droid records that gives the same id,
//!   provider, kind and connector back (proved over Droid's own code in
//!   `droid/src/services/session-artifacts/artifactIdentity.test.ts`), so only
//!   what that parse can't give is dropped here: a provider/kind pair it never
//!   makes, a file of a type it doesn't record, or a file URL it can't read.
//!   An entry Droid's schema refuses (`CUe`: an unknown provider, kind, action
//!   or source, or a time that isn't an ISO date) is dropped as its reader does.
//! - Groups (`F4d`/`U4d`): one per provider; one per connected app; local files
//!   by file group (Specs for the agent's spec, then Documents, Images, Files
//!   by type, `j4d`). Ordered GitHub, Linear, Jira, local, GitLab, Notion,
//!   connectors, Web (`LBi`); file groups as `NBi`; apps by their key (`z4d`).
//! - In a group: pull requests, issues, documents, records, files, links
//!   (`jBi`), newest first within each (`Q4d`), the list read newest-written
//!   first (`toReversed`).
//! - Label: the title, cleaned as `getSessionArtifactTitle` cleans it, else
//!   `L4d`'s name for it; its reference (`N4d`) before the activity (`kCo`).
//!   The pull request's live title and state (`pullRequestLifecycles`) aren't
//!   known here, so its record's title stands (deviation 254).
//! - Activity (`_Co`/`o5d`): "Linked" when the person linked it, else its action.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value as Json, json};
use zeron_proto::droid_session::SessionArtifact;

/// `LBi`, R28:213118: the groups' order by provider.
const PROVIDERS: [&str; 8] = ["github", "linear", "jira", "local", "gitlab", "notion", "connector", "web"];
/// `NBi`: local files' groups, in order.
const FILE_GROUPS: [&str; 4] = ["specs", "documents", "images", "files"];
/// `jBi`: a group's rows by kind.
const KINDS: [&str; 6] = ["pull_request", "issue", "document", "record", "file", "link"];
const ACTIONS: [&str; 6] = ["create", "update", "delete", "view", "close", "merge"];
const SOURCES: [&str; 3] = ["tool", "classifier", "user_message"];
/// `SESSION_ARTIFACT_TITLE_MAX_LENGTH`.
const TITLE_MAX: usize = 500;

/// `SESSION_FILE_TYPES` (`packages/utils/src/sessionArtifacts/constants.ts`):
/// the file types Droid records, first match wins, with `P4d`'s group.
const FILE_TYPES: [(&str, &[&str], &str); 9] = [
    ("pdf-doc", &["pdf.json"], "documents"),
    ("pdf", &["pdf"], "documents"),
    ("pptx-deck", &["pptx.html"], "documents"),
    ("word-doc", &["docx.json"], "documents"),
    ("word", &["docx"], "documents"),
    ("xlsx-doc", &["xlsx.json"], "documents"),
    ("xlsx", &["xlsx"], "documents"),
    ("markdown", &["md"], "files"),
    ("image", &["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp", "ico"], "images"),
];

/// `CONNECTOR_RECORD_HOSTS` (`packages/utils/src/connectors/constants.ts`).
const RECORD_HOSTS: [(&str, &str); 3] = [("sentry", "sentry.io"), ("slack", "slack.com"), ("vercel", "vercel.com")];

/// `CONNECTOR_DISPLAY_NAMES` (same file).
const CONNECTOR_NAMES: [(&str, &str); 30] = [
    ("amazons3", "Amazon S3"),
    ("blackduck", "Black Duck"),
    ("clickup", "ClickUp"),
    ("crowdstrike", "CrowdStrike"),
    ("github", "GitHub"),
    ("gitlab", "GitLab"),
    ("googlecalendar", "Google Calendar"),
    ("googledocs", "Google Docs"),
    ("googlebigquery", "Google BigQuery"),
    ("googledrive", "Google Drive"),
    ("googlemaps", "Google Maps"),
    ("googlesheets", "Google Sheets"),
    ("googleslides", "Google Slides"),
    ("grafanamcp", "Grafana MCP"),
    ("hubspot", "HubSpot"),
    ("hubspotmcp", "HubSpot MCP"),
    ("launchdarkly", "LaunchDarkly"),
    ("microsoftteams", "Microsoft Teams"),
    ("onedrive", "OneDrive"),
    ("onenote", "OneNote"),
    ("pagerduty", "PagerDuty"),
    ("posthog", "PostHog"),
    ("powerbi", "Microsoft Power BI"),
    ("saps4hana", "SAP S/4HANA Cloud"),
    ("sapsf", "SAP SuccessFactors"),
    ("sendgrid", "SendGrid"),
    ("servicenow", "ServiceNow"),
    ("sharepoint", "SharePoint"),
    ("sonarqubecloud", "SonarQube Cloud"),
    ("youcom", "You.com"),
];

/// One row, before it's published.
struct Row {
    kind: usize,
    at: i64,
    link: Json,
}

/// One group: its key (`U4d`), what sorts it (`z4d`) and its rows.
struct Group {
    key: String,
    provider: usize,
    file_group: Option<usize>,
    head: Json,
    rows: Vec<Row>,
}

/// The tab's groups, or None when there's nothing to draw (the desktop app
/// offers the tool only then, `Nh`, R:910484).
pub fn published(list: &[SessionArtifact]) -> Option<Json> {
    let mut groups: Vec<Group> = Vec::new();
    for a in list.iter().rev() {
        let Some(provider) = PROVIDERS.iter().position(|p| *p == a.provider) else { continue };
        let Some(kind) = KINDS.iter().position(|k| *k == a.kind) else { continue };
        if !ACTIONS.contains(&a.action.as_str()) || !SOURCES.contains(&a.source.as_str()) {
            continue;
        }
        let Some(at) = iso_millis(&a.created_at) else { continue };
        if !parsed_as(&a.provider, &a.kind) {
            continue;
        }
        let file = if a.kind == "file" {
            let Some(path) = file_path(&a.url) else { continue };
            let Some(group) = file_group(&path, a.file_role.as_deref()) else { continue };
            Some((path, group))
        } else {
            None
        };
        let connector = match a.provider.as_str() {
            "connector" => match a.connector.as_deref().filter(|c| !c.is_empty()) {
                Some(c) => Some(c),
                None => continue,
            },
            _ => None,
        };
        let Ok(url) = url::Url::parse(&a.url) else { continue };

        let label = title(a).unwrap_or_else(|| fallback(a, &url, file.as_ref().map(|f| f.0.as_str())));
        let mut link = json!({
            "id": a.id,
            "url": a.url,
            "kind": a.kind,
            "label": label,
            "action": if a.source == "user_message" { "linked" } else { past(&a.action) },
            "at": at / 1000,
        });
        if let Some(r) = reference(a, &url, &label, file.as_ref().map(|f| f.0.as_str())) {
            link["reference"] = json!(r);
        }
        if let Some((path, _)) = &file {
            link["file_path"] = json!(path);
            // (`RCo`: a deleted file's row can't be opened.)
            if a.action == "delete" {
                link["gone"] = json!(true);
            }
        }

        let (key, file_group, head) = match (&file, connector) {
            (Some((_, g)), _) => (format!("local:{}", FILE_GROUPS[*g]), Some(*g), json!({ "group": FILE_GROUPS[*g] })),
            (None, Some(c)) => (format!("connector:{c}"), None, json!({ "group": "connector", "name": connector_name(c) })),
            (None, None) => (a.provider.clone(), None, json!({ "group": a.provider })),
        };
        let row = Row { kind, at, link };
        match groups.iter_mut().find(|g| g.key == key) {
            Some(g) => g.rows.push(row),
            None => groups.push(Group { key, provider, file_group, head, rows: vec![row] }),
        }
    }
    if groups.is_empty() {
        return None;
    }
    // `z4d`: by provider; local groups by file group; the rest by key.
    groups.sort_by(|a, b| {
        a.provider.cmp(&b.provider).then_with(|| match (a.file_group, b.file_group) {
            (Some(x), Some(y)) => x.cmp(&y),
            _ => a.key.cmp(&b.key),
        })
    });
    let out: Vec<Json> = groups
        .into_iter()
        .map(|mut g| {
            // `Q4d` (stable: equal ones keep the newest-written first).
            g.rows.sort_by(|a, b| a.kind.cmp(&b.kind).then(b.at.cmp(&a.at)));
            let mut head = g.head;
            head["id"] = json!(g.key);
            head["links"] = json!(g.rows.into_iter().map(|r| r.link).collect::<Vec<_>>());
            head
        })
        .collect();
    Some(json!(out))
}

/// `te().datetime()`: an ISO 8601 time in UTC (`Z`), as Droid writes it.
fn iso_millis(s: &str) -> Option<i64> {
    if !s.ends_with('Z') {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|t| t.timestamp_millis())
}

/// The provider/kind pairs `parseSessionArtifactUrl` makes; any other can't
/// survive the desktop app's second parse (`aCo` gives null or another kind).
fn parsed_as(provider: &str, kind: &str) -> bool {
    matches!(
        (provider, kind),
        ("github" | "gitlab", "pull_request" | "issue")
            | ("linear" | "jira", "issue")
            | ("notion", "document")
            | ("connector", "record")
            | ("local", "file")
            | ("web", "link")
    )
}

/// `o_l`, R28:102633: a `file://` URL's path, `C:\…` for a Windows drive.
fn file_path(raw: &str) -> Option<String> {
    let u = url::Url::parse(raw).ok()?;
    if u.scheme() != "file" || u.host_str().is_some_and(|h| !h.is_empty()) {
        return None;
    }
    let path = percent_decode(u.path())?;
    if path.contains('\0') {
        return None;
    }
    static DRIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/[A-Za-z]:/").unwrap());
    Some(if DRIVE.is_match(&path) { path[1..].replace('/', "\\") } else { path })
}

/// `decodeURIComponent`: None where it would throw.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `W8n`: the file's type, by its lower-case ending.
fn file_type(path: &str) -> Option<&'static (&'static str, &'static [&'static str], &'static str)> {
    let lower = path.to_lowercase();
    FILE_TYPES.iter().find(|(_, exts, _)| exts.iter().any(|e| lower.ends_with(&format!(".{e}"))))
}

/// `r_l` keeps only files of a recorded type; `j4d` groups them, the spec
/// first of all (`O4d`).
fn file_group(path: &str, role: Option<&str>) -> Option<usize> {
    let (_, _, group) = file_type(path)?;
    let group = if role == Some("spec") { "specs" } else { group };
    FILE_GROUPS.iter().position(|g| *g == group)
}

/// `cSl`'s words, as the tab's locale keys (`uCo`).
fn past(action: &str) -> &'static str {
    match action {
        "close" => "closed",
        "delete" => "deleted",
        "merge" => "merged",
        "update" => "updated",
        "view" => "viewed",
        _ => "created",
    }
}

/// `TITLE_LABEL_PATTERNS`: a title that restates the provider and its id.
static RESTATED: LazyLock<[(&str, Regex); 5]> = LazyLock::new(|| {
    [
        ("github", Regex::new(r"^GitHub (?:PR|Issue) #(\d+): (.+?)(?: \(Public\))?$").unwrap()),
        ("gitlab", Regex::new(r"^GitLab MR #(\d+): (.+)$").unwrap()),
        ("linear", Regex::new(r"^Linear Issue (\S+): (.+)$").unwrap()),
        ("jira", Regex::new(r"^Jira Ticket (\S+): (.+)$").unwrap()),
        ("notion", Regex::new(r"^Notion (?:Document|Database): (.+)$").unwrap()),
    ]
});
/// `EXTERNAL_ID_NUMBER_PATTERN`.
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[#!](\d+)$").unwrap());
static ISSUE_NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#\d+$").unwrap());

/// `capSessionArtifactTitle`: at most 500 characters, trimmed at the end.
/// (Droid masked secrets when it recorded the title.)
fn capped(s: &str) -> Option<String> {
    let s: String = s.chars().take(TITLE_MAX).collect();
    let s = s.trim_end();
    (!s.is_empty()).then(|| s.to_owned())
}

/// `getSessionArtifactTitle` (`__l`, R28:102759): the title on one line,
/// without a restated "GitHub PR #12: " when it names this artifact.
fn title(a: &SessionArtifact) -> Option<String> {
    let t = a.title.as_deref()?.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() {
        return None;
    }
    let Some((_, re)) = RESTATED.iter().find(|(p, _)| *p == a.provider) else { return capped(&t) };
    let Some(m) = re.captures(&t) else { return capped(&t) };
    let (id, rest) = match m.get(2) {
        Some(rest) => (m.get(1).map(|x| x.as_str()), rest.as_str()),
        None => (None, m.get(1).map_or("", |x| x.as_str())),
    };
    // `isTitleLabelFor`: the restated id is this artifact's.
    let ours = match id {
        None => true,
        Some(id) => {
            let external = a.external_id.as_deref().unwrap_or("");
            match NUMBER.captures(external) {
                Some(n) => &n[1] == id,
                None => external.to_uppercase() == id.to_uppercase(),
            }
        }
    };
    if ours { capped(rest.trim()) } else { capped(&t) }
}

/// `URL.host`: the host and its port.
fn host(u: &url::Url) -> String {
    let h = u.host_str().unwrap_or_default();
    match u.port() {
        Some(p) => format!("{h}:{p}"),
        None => h.into(),
    }
}

/// `ZL`, R28:110295: a file's name, without the `.json`/`.html` a rendered
/// document's spec carries.
fn file_name(path: &str) -> String {
    let windows = path.contains('\\') || path.as_bytes().get(1) == Some(&b':');
    let name = if windows { path.rsplit(['/', '\\']).next() } else { path.rsplit('/').next() };
    let name = name.filter(|n| !n.is_empty()).unwrap_or(path);
    match file_type(path).map(|t| t.0) {
        Some("pdf-doc" | "word-doc" | "xlsx-doc") => name[..name.len() - ".json".len()].to_owned(),
        Some("pptx-deck") => name[..name.len() - ".html".len()].to_owned(),
        _ => name.to_owned(),
    }
}

/// `L4d`, R28:213122: a name for an artifact with no title.
fn fallback(a: &SessionArtifact, url: &url::Url, path: Option<&str>) -> String {
    let gitlab = a.provider == "gitlab";
    let external = a.external_id.as_deref();
    match a.kind.as_str() {
        "pull_request" => {
            // `zRe(sCo(…)).label` (`Cza`, R28:66938).
            let name = if gitlab { "Merge request" } else { "Pull request" };
            match external.and_then(|e| NUMBER.find(e)) {
                Some(n) => format!("{name} {}", n.as_str()),
                None => name.into(),
            }
        }
        "issue" if gitlab || a.provider == "github" => match external.and_then(|e| ISSUE_NUMBER.find(e)) {
            Some(n) => format!("Issue {}", n.as_str()),
            None => "Issue".into(),
        },
        "issue" => external.unwrap_or("Issue").into(),
        "document" => "Notion page".into(),
        "file" => file_name(path.unwrap_or_default()),
        _ => {
            let h = host(url);
            if url.path() == "/" { h } else { format!("{h}{}", url.path()) }
        }
    }
}

/// `N4d`, R28:213149: what's said before the activity, when the label
/// doesn't already say it.
fn reference(a: &SessionArtifact, url: &url::Url, label: &str, path: Option<&str>) -> Option<String> {
    let h = host(url);
    match a.kind.as_str() {
        "document" => None,
        "record" => {
            // `fWs`: the connected app's own host goes without saying.
            let name = url.host_str().unwrap_or_default().to_lowercase();
            let own = RECORD_HOSTS
                .iter()
                .any(|(c, host)| Some(*c) == a.connector.as_deref() && (name == *host || name.ends_with(&format!(".{host}"))));
            (!own && !label.starts_with(&h)).then_some(h)
        }
        "file" => {
            let parts: Vec<&str> = path?.split(['/', '\\']).collect();
            parts.len().checked_sub(2).map(|i| parts[i]).filter(|p| !p.is_empty()).map(str::to_owned)
        }
        "link" => (!label.starts_with(&h)).then_some(h),
        _ => {
            let short = a.external_id.as_deref().map(|e| e.rsplit_once('/').map_or(e, |(_, s)| s));
            let short = short.filter(|s| !s.is_empty() && *s != label).map(str::to_owned);
            if a.kind != "pull_request" {
                return short;
            }
            // (`jW`: a request off github.com or gitlab.com names its host.)
            let known = matches!(url.host_str().map(str::to_lowercase).as_deref(), Some("github.com" | "gitlab.com"));
            match (known, short) {
                (true, s) => s,
                (false, Some(s)) => Some(format!("{h} · {s}")),
                (false, None) => Some(h),
            }
        }
    }
}

/// `connectorDisplayName` (`packages/utils/src/connectors/index.ts:312`).
fn connector_name(slug: &str) -> String {
    static GLEAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^glean(?:_[a-z0-9]+)*$").unwrap());
    static CAMEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([a-z0-9])([A-Z])").unwrap());
    static SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-zA-Z0-9]+").unwrap());
    if GLEAN.is_match(slug) {
        return "Glean".into();
    }
    let normalized: String = slug.to_lowercase().chars().filter(char::is_ascii_alphanumeric).collect();
    if let Some((_, name)) = CONNECTOR_NAMES.iter().find(|(k, _)| *k == normalized) {
        return (*name).into();
    }
    let spaced = CAMEL.replace_all(slug, "$1 $2");
    let words: Vec<&str> = SPLIT.split(&spaced).filter(|w| !w.is_empty()).collect();
    let words = if words.is_empty() { vec![normalized.as_str()] } else { words };
    words
        .iter()
        .map(|w| {
            let mut c = w.chars();
            c.next().map_or(String::new(), |f| f.to_uppercase().collect::<String>() + c.as_str())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    fn artifact() -> impl Strategy<Value = SessionArtifact> {
        let shape = prop_oneof![
            Just(("github", "pull_request", "https://github.com/o/r/pull/7", Some("o/r#7"), None)),
            Just(("gitlab", "pull_request", "https://git.acme.io/g/p/-/merge_requests/3", Some("g/p!3"), None)),
            Just(("github", "issue", "https://github.com/o/r/issues/2", Some("o/r#2"), None)),
            Just(("linear", "issue", "https://linear.app/a/issue/FAC-1", Some("FAC-1"), None)),
            Just(("jira", "issue", "https://a.atlassian.net/browse/K-9", Some("K-9"), None)),
            Just(("notion", "document", "https://www.notion.so/0123", Some("0123"), None)),
            Just(("connector", "record", "https://acme.slack.com/archives/C1/p1", None, Some("slack"))),
            Just(("connector", "record", "https://sentry.io/issues/4", None, Some("google_drive"))),
            Just(("local", "file", "file:///w/docs/spec.md", None, None)),
            Just(("local", "file", "file:///w/out/deck.pptx.html", None, None)),
            Just(("local", "file", "file:///w/out/shot.png", None, None)),
            Just(("local", "file", "file:///w/out/notes.txt", None, None)),
            Just(("web", "link", "https://docs.rs/serde/", None, None)),
            Just(("web", "document", "https://example.com/doc", None, None)),
            Just(("bitbucket", "pull_request", "https://bitbucket.org/o/r/pull-requests/1", None, None)),
        ];
        (
            shape,
            prop::sample::select(vec!["create", "update", "delete", "view", "close", "merge", "archive"]),
            prop::sample::select(vec!["tool", "classifier", "user_message"]),
            0u32..5000,
            prop::option::of(prop::sample::select(vec!["spec", "other"])),
            prop::option::of("[ -~]{0,12}"),
            any::<bool>(),
        )
            .prop_map(|((provider, kind, url, external, connector), action, source, minute, role, title, local_time)| {
                let at = chrono::DateTime::from_timestamp(1_800_000_000 + i64::from(minute) * 60, 0).unwrap();
                SessionArtifact {
                    id: format!("{provider}:{url}"),
                    url: url.into(),
                    title,
                    external_id: external.map(Into::into),
                    provider: provider.into(),
                    kind: kind.into(),
                    connector: connector.map(Into::into),
                    file_role: role.map(Into::into),
                    action: action.into(),
                    source: source.into(),
                    created_at: if local_time {
                        at.format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
                    } else {
                        at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
                    },
                }
            })
    }

    proptest! {
        /// The rules a person sees in the tab, for any list Droid can send:
        /// every drawable entry shows once, under its owner's group; groups in
        /// `LBi`/`NBi` order; rows by kind (`jBi`), then newest first.
        #[test]
        fn every_drawable_artifact_shows_once_in_factorys_order(list in prop::collection::vec(artifact(), 0..24)) {
            // (Droid keeps one record per id, `mergeSessionArtifacts`.)
            let list: Vec<SessionArtifact> = list.into_iter().enumerate().map(|(i, a)| SessionArtifact { id: format!("{i}:{}", a.id), ..a }).collect();
            let drawable = |a: &SessionArtifact| {
                ACTIONS.contains(&a.action.as_str())
                    && a.created_at.ends_with('Z')
                    && parsed_as(&a.provider, &a.kind)
                    && !(a.kind == "file" && a.url.ends_with(".txt"))
            };
            let want = list.iter().filter(|a| drawable(a)).count();
            let Some(groups) = published(&list) else {
                prop_assert_eq!(want, 0);
                return Ok(());
            };
            let groups = groups.as_array().unwrap().clone();
            let shown: usize = groups.iter().map(|g| g["links"].as_array().unwrap().len()).sum();
            prop_assert_eq!(shown, want);

            let rank = |g: &Json| {
                let group = g["group"].as_str().unwrap();
                let provider = if FILE_GROUPS.contains(&group) { "local" } else { group };
                (
                    PROVIDERS.iter().position(|p| *p == provider).unwrap(),
                    FILE_GROUPS.iter().position(|f| *f == group),
                    g["id"].as_str().unwrap().to_owned(),
                )
            };
            for pair in groups.windows(2) {
                prop_assert!(rank(&pair[0]) < rank(&pair[1]), "{:?}", groups);
            }
            for g in &groups {
                let links = g["links"].as_array().unwrap();
                for pair in links.windows(2) {
                    let k = |l: &Json| KINDS.iter().position(|k| *k == l["kind"].as_str().unwrap()).unwrap();
                    prop_assert!(k(&pair[0]) < k(&pair[1])
                        || (k(&pair[0]) == k(&pair[1]) && pair[0]["at"].as_i64() >= pair[1]["at"].as_i64()), "{:?}", g);
                }
                for l in links {
                    let a = list.iter().find(|a| a.id == l["id"].as_str().unwrap()).unwrap();
                    let expected = match (a.provider.as_str(), a.file_role.as_deref()) {
                        ("local", Some("spec")) => "specs",
                        ("local", _) if a.url.ends_with(".png") => "images",
                        ("local", _) if a.url.ends_with(".md") => "files",
                        ("local", _) => "documents",
                        (p, _) => p,
                    };
                    prop_assert_eq!(g["group"].as_str().unwrap(), expected);
                    prop_assert_eq!(l["action"].as_str().unwrap() == "linked", a.source == "user_message");
                }
            }
        }
    }

    #[test]
    fn names_as_factorys_panel_names() {
        let a = |provider: &str, kind: &str, url: &str, external: Option<&str>, connector: Option<&str>| SessionArtifact {
            id: url.into(),
            url: url.into(),
            external_id: external.map(Into::into),
            provider: provider.into(),
            kind: kind.into(),
            connector: connector.map(Into::into),
            action: "create".into(),
            source: "tool".into(),
            created_at: "2026-12-05T10:00:00.000Z".into(),
            ..Default::default()
        };
        let row = |x: SessionArtifact| published(&[x]).unwrap()[0].clone();
        let pr = row(a("gitlab", "pull_request", "https://git.acme.io/g/p/-/merge_requests/3", Some("g/p!3"), None));
        assert_eq!((pr["links"][0]["label"].as_str(), pr["links"][0]["reference"].as_str()), (Some("Merge request !3"), Some("git.acme.io · p!3")));
        let deck = row(a("local", "file", "file:///w/out/Q4%20plan.pptx.html", None, None));
        assert_eq!((deck["group"].as_str(), deck["links"][0]["label"].as_str(), deck["links"][0]["reference"].as_str()), (Some("documents"), Some("Q4 plan.pptx"), Some("out")));
        let slack = row(a("connector", "record", "https://acme.slack.com/archives/C1/p1", None, Some("slack")));
        assert_eq!((slack["name"].as_str(), slack["links"][0]["reference"].as_str()), (Some("Slack"), None));
        assert_eq!(connector_name("google_drive"), "Google Drive");
        assert_eq!(connector_name("glean_acme"), "Glean");
        assert_eq!(connector_name("myCustomThing"), "My Custom Thing");
    }
}
