//! Daemon: a Droid chat's Artifacts tab, shaped as the Factory desktop app's
//! session artifacts panel (`session-artifacts-panel`, R:466509): the
//! session's artifacts grouped by provider (`Fuo`, R:458817), each drawn as
//! `ASl` (R:458783) labels it.
//!
//! - Only what the desktop app draws: GitHub, Linear, Jira, GitLab, Notion
//!   and Web, in that order (`YQn`); pull requests, issues, documents and
//!   links (`JQn`); a Web page only as a link (`yuo`'s `includeWebLinks`).
//!   Files and other apps' records (Droid's `OutputsPanel` flag) aren't in
//!   that app, so they aren't drawn (deviation 254).
//! - An entry Droid's own schema would refuse (an action, source, provider or
//!   kind it doesn't know) is dropped, as `SessionArtifactsSchema` drops it.
//! - In a group: pull requests, then issues, documents, links; newest first
//!   within each (`vSl`), the list read newest-written first (`toReversed`).
//! - Label: the title, cleaned as `cbl` cleans it, else `pSl`'s name for it;
//!   its reference (`gSl`) beside the activity. The pull request's live
//!   title (`pullRequestLifecycles`) isn't known here, so its record's title
//!   stands.
//! - Activity: "Linked" when the person linked it (`ySl`), else its action.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value as Json, json};
use zeron_proto::droid_session::SessionArtifact;

/// `YQn`, R:458655.
const PROVIDERS: [&str; 6] = ["github", "linear", "jira", "gitlab", "notion", "web"];
/// `JQn`, R:458656.
const KINDS: [&str; 4] = ["pull_request", "issue", "document", "link"];
const ACTIONS: [&str; 6] = ["create", "update", "delete", "view", "close", "merge"];
const SOURCES: [&str; 3] = ["tool", "classifier", "user_message"];
/// `r_i`, R:79311.
const TITLE_MAX: usize = 500;

/// The tab's groups, or None when there's nothing to draw (the desktop app
/// offers the tool only then, `Nh`, R:910484).
pub fn published(list: &[SessionArtifact]) -> Option<Json> {
    let mut groups: Vec<(&str, Vec<(usize, i64, Json)>)> = Vec::new();
    for a in list.iter().rev() {
        let Some(provider) = PROVIDERS.iter().copied().find(|p| *p == a.provider) else { continue };
        let Some(kind) = KINDS.iter().position(|k| *k == a.kind) else { continue };
        if !ACTIONS.contains(&a.action.as_str()) || !SOURCES.contains(&a.source.as_str()) {
            continue;
        }
        if provider == "web" && a.kind != "link" {
            continue;
        }
        let at = chrono::DateTime::parse_from_rfc3339(&a.created_at).ok().map(|t| t.timestamp_millis());
        let label = title(a).unwrap_or_else(|| fallback(a));
        let mut link = json!({
            "id": a.id,
            "url": a.url,
            "kind": a.kind,
            "label": label,
            "action": if a.source == "user_message" { "linked" } else { past(&a.action) },
        });
        if let Some(r) = reference(a, &label) {
            link["reference"] = json!(r);
        }
        if let Some(at) = at {
            link["at"] = json!(at / 1000);
        }
        let entry = (kind, at.unwrap_or(i64::MIN), link);
        match groups.iter_mut().find(|(p, _)| *p == provider) {
            Some((_, links)) => links.push(entry),
            None => groups.push((provider, vec![entry])),
        }
    }
    if groups.is_empty() {
        return None;
    }
    groups.sort_by_key(|(p, _)| PROVIDERS.iter().position(|x| x == p));
    let groups: Vec<Json> = groups
        .into_iter()
        .map(|(provider, mut links)| {
            // (Stable: equal ones keep the newest-written first.)
            links.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
            json!({ "provider": provider, "links": links.into_iter().map(|l| l.2).collect::<Vec<_>>() })
        })
        .collect();
    Some(json!(groups))
}

/// `cSl`'s words, as the tab's locale keys.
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

/// `J2l`, R:453535: a title that restates the provider and its id.
static RESTATED: LazyLock<[(&str, Regex); 5]> = LazyLock::new(|| {
    [
        ("github", Regex::new(r"^GitHub (?:PR|Issue) #(\d+): (.+?)(?: \(Public\))?$").unwrap()),
        ("gitlab", Regex::new(r"^GitLab MR #(\d+): (.+)$").unwrap()),
        ("linear", Regex::new(r"^Linear Issue (\S+): (.+)$").unwrap()),
        ("jira", Regex::new(r"^Jira Ticket (\S+): (.+)$").unwrap()),
        ("notion", Regex::new(r"^Notion (?:Document|Database): (.+)$").unwrap()),
    ]
});
/// `X2l`, R:453542.
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[#!](\d+)$").unwrap());

/// `kCt`: at most 500 characters, trimmed at the end.
fn capped(s: &str) -> Option<String> {
    let s: String = s.chars().take(TITLE_MAX).collect();
    let s = s.trim_end();
    (!s.is_empty()).then(|| s.to_owned())
}

/// `cbl`, R:453661: the title on one line, without a restated "GitHub PR
/// #12: " when it names this artifact.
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
    // `lbl`: the restated id is this artifact's.
    let ours = match id {
        None => true,
        Some(id) => {
            let external = a.external_id.as_deref().unwrap_or("");
            match NUMBER.captures(external) {
                Some(n) => &n[1] == id,
                None => external.eq_ignore_ascii_case(id),
            }
        }
    };
    if ours { capped(rest.trim()) } else { capped(&t) }
}

/// `pSl`, R:458740: a name for an artifact with no title.
fn fallback(a: &SessionArtifact) -> String {
    let gitlab = a.provider == "gitlab";
    let external = a.external_id.as_deref();
    match a.kind.as_str() {
        "pull_request" => {
            let name = if gitlab { "GitLab" } else { "GitHub" };
            match external.and_then(|e| NUMBER.find(e).map(|m| m.as_str().to_owned())) {
                Some(n) => format!("{name} {n}"),
                None => name.into(),
            }
        }
        "issue" if gitlab || a.provider == "github" => {
            match external.and_then(|e| Regex::new(r"#\d+$").unwrap().find(e).map(|m| m.as_str().to_owned())) {
                Some(n) => format!("Issue {n}"),
                None => "Issue".into(),
            }
        }
        "issue" => external.unwrap_or("Issue").into(),
        "document" => "Notion page".into(),
        "link" => match url::Url::parse(&a.url) {
            Ok(u) => {
                let host = host(&u);
                if u.path() == "/" { host } else { format!("{host}{}", u.path()) }
            }
            Err(_) => a.url.clone(),
        },
        other => other.into(),
    }
}

/// `URL.host`: the host and its port.
fn host(u: &url::Url) -> String {
    let h = u.host_str().unwrap_or_default();
    match u.port() {
        Some(p) => format!("{h}:{p}"),
        None => h.into(),
    }
}

/// `gSl`, R:458772: what's said before the activity, when the label
/// doesn't already say it.
fn reference(a: &SessionArtifact, label: &str) -> Option<String> {
    match a.kind.as_str() {
        "document" => None,
        "link" => {
            let host = host(&url::Url::parse(&a.url).ok()?);
            (!label.starts_with(&host)).then_some(host)
        }
        _ => {
            let external = a.external_id.as_deref()?;
            let short = external.rsplit_once('/').map_or(external, |(_, s)| s);
            (!short.is_empty() && short != label).then(|| short.to_owned())
        }
    }
}
