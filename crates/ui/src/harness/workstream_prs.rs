//! A workstream's PRs tab, decided as the Factory desktop app decides it
//! (`renderer-index.js` `jcu` R:902396, `Aiu`/`gvd`/`yvd` R:717835-717862,
//! `olu` R:899819): every pull request the lead and its agents recorded, in
//! groups Open, Draft, Closed, Merged (`KSr`), Closed and Merged folded at
//! first (`udu`), newest first within a group (`mvd`).
//!
//! A pull request's state is what the provider says once read (Zeron's
//! change request, standing in for Factory's metadata), else what the
//! sessions last did to it (`buo`: merged, closed, else open).
use zeron_proto::mission::WorkstreamPullRequest;

/// `layout.missionSidePanel.prs.label` and the panel's words (`kTu`).
pub const TAB: &str = "PRs";
pub const AGENTS_TAB: &str = "Agents";
pub const EMPTY_TITLE: &str = "No pull requests yet.";
pub const EMPTY_DESCRIPTION: &str = "PRs opened by agents in this workstream appear here.";

/// A group of the tab (`x9`), in the app's order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Open,
    Draft,
    Closed,
    Merged,
}

impl Kind {
    pub const ORDER: [Kind; 4] = [Kind::Open, Kind::Draft, Kind::Closed, Kind::Merged];

    pub fn label(self) -> &'static str {
        match self {
            Kind::Open => "Open",
            Kind::Draft => "Draft",
            Kind::Closed => "Closed",
            Kind::Merged => "Merged",
        }
    }

    /// Folded until the person opens it (`udu`).
    pub fn folded_at_first(self) -> bool {
        matches!(self, Kind::Closed | Kind::Merged)
    }
}

/// What the provider says of a pull request, once read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Metadata {
    /// GitHub's `OPEN`, `CLOSED` or `MERGED` (any case).
    pub state: String,
    pub is_draft: bool,
    pub title: String,
}

/// One row of the tab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub url: String,
    pub number: u64,
    pub title: String,
    pub kind: Kind,
    pub recorded_at_ms: i64,
}

/// The rows in their groups.
pub fn groups(
    prs: &[WorkstreamPullRequest],
    metadata: impl Fn(&str) -> Option<Metadata>,
) -> Vec<(Kind, Vec<Row>)> {
    let rows: Vec<Row> = prs
        .iter()
        .map(|pr| {
            let meta = metadata(&pr.url);
            let state = meta.as_ref().map(|m| m.state.to_ascii_lowercase());
            let kind = match state.as_deref() {
                Some("merged") => Kind::Merged,
                Some("closed") => Kind::Closed,
                Some(_) if meta.as_ref().is_some_and(|m| m.is_draft) => Kind::Draft,
                Some(_) => Kind::Open,
                None => match pr.last_action.as_str() {
                    "merge" => Kind::Merged,
                    "close" => Kind::Closed,
                    _ => Kind::Open,
                },
            };
            Row {
                url: pr.url.clone(),
                number: pr.number,
                title: meta
                    .map(|m| m.title)
                    .filter(|t| !t.is_empty())
                    .or_else(|| pr.title.clone())
                    .unwrap_or_else(|| format!("#{}", pr.number)),
                kind,
                recorded_at_ms: pr.recorded_at_ms,
            }
        })
        .collect();
    Kind::ORDER
        .into_iter()
        .filter_map(|kind| {
            let mut group: Vec<Row> = rows.iter().filter(|r| r.kind == kind).cloned().collect();
            group.sort_by(|a, b| {
                b.recorded_at_ms
                    .cmp(&a.recorded_at_ms)
                    .then(b.number.cmp(&a.number))
                    .then_with(|| a.url.cmp(&b.url))
            });
            (!group.is_empty()).then_some((kind, group))
        })
        .collect()
}

/// How many are open, for the tab's badge (`openCount`).
pub fn open_count(groups: &[(Kind, Vec<Row>)]) -> usize {
    groups
        .iter()
        .filter(|(kind, _)| *kind == Kind::Open)
        .map(|(_, rows)| rows.len())
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(number: u64, action: &str, at: i64) -> WorkstreamPullRequest {
        WorkstreamPullRequest {
            url: format!("https://github.com/o/r/pull/{number}"),
            number,
            title: None,
            last_action: action.into(),
            recorded_at_ms: at,
        }
    }

    #[test]
    fn groups_follow_the_provider_then_the_sessions() {
        let prs = [pr(1, "create", 10), pr(2, "merge", 20), pr(3, "create", 30), pr(4, "update", 5)];
        let grouped = groups(&prs, |url| {
            url.ends_with("/3").then(|| Metadata { state: "OPEN".into(), is_draft: true, title: "Wip".into() })
        });
        let kinds: Vec<(Kind, Vec<u64>)> =
            grouped.iter().map(|(k, rows)| (*k, rows.iter().map(|r| r.number).collect())).collect();
        assert_eq!(
            kinds,
            [(Kind::Open, vec![1, 4]), (Kind::Draft, vec![3]), (Kind::Merged, vec![2])]
        );
        assert_eq!(grouped[1].1[0].title, "Wip");
        assert_eq!(grouped[0].1[0].title, "#1");
        assert_eq!(open_count(&grouped), 2);
        assert!(Kind::Merged.folded_at_first() && !Kind::Open.folded_at_first());
    }
}
