//! A workstream's listeners, as the Factory desktop app reads them, for the
//! Droid proxy (droid.rs): each listener keeps its config in the shared
//! folder at `listeners/<slug>/listener.json` (`$7r`, `Pru`, `tLi`, `dbr`),
//! parsed by `H7r` against `ebr`; the badge a listener shows everywhere (the
//! automation pane's Listener card and data flow; later the roster's and the
//! PRs tab's marks and filter chips) is `Nru`'s; the card's data sources
//! drop repeats by `oOt`.
//!
//! Carried from the GPUI app's `crates/ui/src/harness/listeners.rs` (frozen),
//! rules and tests, with `roster::Source` (`eRe`) beside them. One change:
//! `automations_by_session` works out a next run as Factory's `Fru` does
//! (R:896520-896551: `nextRunAt`, else the next from the schedule while not
//! paused, `jru`), where the GPUI rule took `nextRunAt` alone and dropped it
//! when paused.

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Utc};
use serde::Deserialize;
use zeron_proto::mission::{ListenerItem, MissionV2Agent};

use super::automations::model::{Row, locale_compare};
use super::automations::schedule;

/// `tLi`: the folder listeners keep their configs in.
pub const FOLDER: &str = "listeners";
/// `dbr`: a listener's config file.
pub const CONFIG_FILE: &str = "listener.json";
/// `sessionManager.untitledAutomation`: a listener nothing names.
pub const UNTITLED: &str = "Untitled automation";

/// A data source as Factory names it (`eRe`): its key and its label.
/// (The GPUI app's `harness/roster.rs` `Source`.)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub key: String,
    pub label: String,
}

impl Source {
    pub fn of(kind: &str) -> Source {
        let key = kind.trim().to_lowercase().split(|c: char| c.is_whitespace() || c == '-').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("_");
        let key = if key.is_empty() { "integration".to_owned() } else { key };
        let known = match key.as_str() {
            "amazon_s3" => Some("Amazon S3"),
            "bitbucket" => Some("Bitbucket"),
            "datadog" => Some("Datadog"),
            "email" => Some("Email"),
            "git" => Some("Git"),
            "github" => Some("GitHub"),
            "gitlab" => Some("GitLab"),
            "google_drive" => Some("Google Drive"),
            "jira" => Some("Jira"),
            "linear" => Some("Linear"),
            "microsoft_teams" => Some("Microsoft Teams"),
            "notion" => Some("Notion"),
            "pager_duty" | "pagerduty" => Some("PagerDuty"),
            "sentry" => Some("Sentry"),
            "slack" => Some("Slack"),
            "stripe" => Some("Stripe"),
            _ => None,
        };
        let label = known.map(str::to_owned).unwrap_or_else(|| {
            key.split('_')
                .filter(|w| !w.is_empty())
                .map(|w| {
                    let mut chars = w.chars();
                    chars.next().map(|c| c.to_uppercase().chain(chars).collect::<String>()).unwrap_or_default()
                })
                .collect::<Vec<_>>()
                .join(" ")
        });
        Source { key, label }
    }

    /// Its glyph on zgx: GitHub's mark for GitHub, one generic mark (Zeron's
    /// `bell`) for every other source, as the GPUI app's `source_glyph`
    /// (deviation 82: Factory draws each connector's logo, `n1o`; Zeron's
    /// icon set has none of them).
    pub fn glyph(&self) -> &'static str {
        if self.key == "github" { "github" } else { "bell" }
    }
}

/// One data source a listener reads (`Z2r`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataSource {
    pub kind: String,
    pub label: Option<String>,
}

/// A listener's config (`ebr`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub listener_id: String,
    pub name: String,
    pub description: Option<String>,
    pub sources: Vec<DataSource>,
}

/// What a listener shows wherever it is named (`Nru`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Badge {
    pub name: String,
    pub description: Option<String>,
    pub sources: Vec<DataSource>,
    /// Its folder in the shared folder, when it has a config there: "Open
    /// skills" opens it.
    pub folder_path: Option<String>,
}

/// The slug of a listener config's path (`$7r`): `listeners/<slug>/listener.json`
/// exactly, leading slashes ignored.
pub fn config_slug(path: &str) -> Option<&str> {
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    match parts.as_slice() {
        [folder, slug, file] if *folder == FOLDER && *file == CONFIG_FILE && !slug.is_empty() => Some(slug),
        _ => None,
    }
}

/// A config file's body, when it is valid JSON that `ebr` accepts (`H7r`).
pub fn parse_config(body: &str) -> Option<Config> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawSource {
        kind: String,
        label: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Raw {
        listener_id: String,
        name: String,
        description: Option<String>,
        #[serde(default)]
        sources: Vec<RawSource>,
    }
    // zod's `.trim().min(1)`: trimmed, and empty after trimming fails.
    let filled = |text: String| {
        let trimmed = text.trim().to_owned();
        (!trimmed.is_empty()).then_some(trimmed)
    };
    let raw: Raw = serde_json::from_str(body).ok()?;
    if raw.listener_id.is_empty() {
        return None;
    }
    let sources = raw
        .sources
        .into_iter()
        .map(|s| {
            let label = match s.label {
                Some(label) => Some(filled(label)?),
                None => None,
            };
            Some(DataSource { kind: filled(s.kind)?, label })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(Config { listener_id: raw.listener_id, name: filled(raw.name)?, description: raw.description, sources })
}

/// An automation aimed at a session (one entry of `Fru`'s map).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Automation {
    /// Its uuid, else its id (`s.uuid ?? s.id`).
    pub id: String,
    /// The listing's id: the Automations page's row (its detail screen).
    pub row_id: String,
    pub device: String,
    pub name: String,
    pub description: Option<String>,
    pub paused: bool,
    /// Its schedule in words (`describeSchedule`).
    pub schedule_label: Option<String>,
    pub next_run_at: Option<String>,
}

/// The automations aimed at each session, by name (`Fru`, R:896524-896551).
/// The next run is the listing's `nextRunAt`, else, while not paused, the
/// next time the schedule gives from `now` (`jru`, `oyr`).
pub fn automations_by_session(rows: &[Row], now: DateTime<Utc>) -> HashMap<String, Vec<Automation>> {
    let mut map: HashMap<String, Vec<Automation>> = HashMap::new();
    for row in rows {
        let Some(listing) = &row.listing else { continue };
        let Some(session) = listing.target_session_id.as_ref().filter(|s| !s.is_empty()) else { continue };
        let next_from_schedule = || {
            let ms = schedule::until_next(listing.schedule.as_deref()?, now)?;
            Some((now + chrono::Duration::milliseconds(ms)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        };
        let next_run_at = listing.next_run_at.clone().or_else(|| if listing.paused { None } else { next_from_schedule() });
        map.entry(session.clone()).or_default().push(Automation {
            id: listing.uuid.clone().unwrap_or_else(|| row.id.clone()),
            row_id: row.id.clone(),
            device: row.device.clone(),
            name: row.name.clone(),
            description: row.description.clone().filter(|d| !d.is_empty()),
            paused: listing.paused,
            schedule_label: listing.schedule.as_deref().map(|s| schedule::label(s).0),
            next_run_at,
        });
    }
    // (`r.name.localeCompare(a.name)`.)
    for automations in map.values_mut() {
        automations.sort_by(|a, b| locale_compare(&a.name, &b.name));
    }
    map
}

/// The item a listener started an agent for (`signal`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signal {
    pub source: Source,
    pub title: String,
    pub label: Option<String>,
    /// Only a web link opens (`Lru`).
    pub url: Option<String>,
}

/// What a row or an agent's chat says about the listener behind it (`Agn`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mark {
    pub listener: String,
    pub name: String,
    pub description: Option<String>,
    pub automation: Option<Automation>,
    /// The session is the listener itself: Factory's Repeat glyph.
    pub is_listener: bool,
    pub signal: Option<Signal>,
}

/// A session's mark (`Agn`): none without a listener, or a badge for it.
/// (The roster's automation mark and its hover card read it, B17f; the PRs
/// tab's mark and the origin line will.)
pub fn mark(
    badges: &BTreeMap<String, Badge>,
    automations: &HashMap<String, Vec<Automation>>,
    session: &str,
    listener: Option<&str>,
    item: Option<&ListenerItem>,
) -> Option<Mark> {
    let listener = listener?;
    let badge = badges.get(listener)?;
    let automation = automations.get(listener).and_then(|a| a.first()).cloned();
    let is_listener = listener == session;
    Some(Mark {
        listener: listener.to_owned(),
        name: badge.name.clone(),
        description: badge.description.clone().or_else(|| automation.as_ref().and_then(|a| a.description.clone())),
        automation,
        is_listener,
        signal: item.filter(|_| !is_listener).map(|item| Signal {
            source: Source::of(&item.source),
            title: item.title.clone(),
            label: item.label.clone(),
            url: item.url.clone().filter(|u| {
                let lower = u.to_ascii_lowercase();
                lower.starts_with("http://") || lower.starts_with("https://")
            }),
        }),
    })
}

/// The mark's "Next run …" time, while the next run is ahead (`i1o`), in the
/// words of `Xoe` (`Intl.RelativeTimeFormat`, long, `numeric: "auto"`).
pub fn next_run_label(next_run_at: &str, now_ms: i64) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(next_run_at).ok()?.timestamp_millis();
    if at <= now_ms {
        return None;
    }
    const UNITS: [(&str, i64); 7] = [
        ("year", 31_536_000),
        ("month", 2_592_000),
        ("week", 604_800),
        ("day", 86_400),
        ("hour", 3_600),
        ("minute", 60),
        ("second", 1),
    ];
    let seconds = (at - now_ms) / 1000;
    let Some((unit, size)) = UNITS.into_iter().find(|(_, size)| seconds >= *size) else {
        return Some("now".to_owned());
    };
    let count = seconds / size;
    Some(match (unit, count) {
        ("day", 1) => "tomorrow".to_owned(),
        ("week" | "month" | "year", 1) => format!("next {unit}"),
        (_, 1) => format!("in 1 {unit}"),
        _ => format!("in {count} {unit}s"),
    })
}

/// A mark as a roster row publishes it, for the automation hover card
/// (`o1o` R:507821): `{ name, description?, is_listener, automation? = { id
/// (the Automations page's row), name, paused, schedule?, next_run? },
/// signal? = { key, glyph, source (`eRe`'s label), label (the item's, else
/// the source's: `i.label ?? r`), title, url? } }`. The schedule and the
/// next run go apart so the plugin says `pFl`'s line in its own words.
pub fn mark_json(mark: &Mark, now_ms: i64) -> serde_json::Value {
    let mut out = serde_json::json!({ "name": mark.name, "is_listener": mark.is_listener });
    if let Some(d) = &mark.description {
        out["description"] = serde_json::json!(d);
    }
    if let Some(a) = &mark.automation {
        out["automation"] = serde_json::json!({
            "id": a.row_id,
            "name": a.name,
            "paused": a.paused,
            "schedule": a.schedule_label,
            "next_run": a.next_run_at.as_deref().and_then(|at| next_run_label(at, now_ms)),
        });
    }
    if let Some(s) = &mark.signal {
        out["signal"] = serde_json::json!({
            "key": s.source.key,
            "glyph": s.source.glyph(),
            "source": s.source.label,
            "label": s.label.clone().unwrap_or_else(|| s.source.label.clone()),
            "title": s.title,
            "url": s.url,
        });
    }
    out
}

/// A mark's schedule line (`pFl`): the schedule and the next run, or either.
#[allow(dead_code)]
pub fn schedule_line(automation: &Automation, now_ms: i64) -> Option<String> {
    let next = automation.next_run_at.as_deref().and_then(|at| next_run_label(at, now_ms));
    match (&automation.schedule_label, next) {
        (Some(schedule), Some(next)) => Some(format!("{schedule} · Next run {next}")),
        (None, Some(next)) => Some(format!("Next run {next}")),
        (Some(schedule), None) => Some(schedule.clone()),
        (None, None) => None,
    }
}

/// A signal's title on the origin line, at most 60 characters (`bFl`, `tGn`).
#[allow(dead_code)]
pub fn short_title(title: &str) -> String {
    const MAX: usize = 60;
    if title.chars().count() <= MAX {
        return title.to_owned();
    }
    let kept: String = title.chars().take(MAX - 1).collect();
    format!("{}…", kept.trim_end())
}

/// Every listener's badge, by listener id (`Nru`): the first time an agent
/// names a listener, its config's name, else the automation aimed at it,
/// else the listener agent's own title, else "Untitled automation".
pub fn badges(
    agents: &[MissionV2Agent],
    configs: &[(String, Config)],
    automations: &HashMap<String, Vec<Automation>>,
) -> BTreeMap<String, Badge> {
    let mut badges = BTreeMap::new();
    for agent in agents {
        let Some(id) = agent.listener_id.as_deref() else {
            continue;
        };
        if badges.contains_key(id) {
            continue;
        }
        let own = agents.iter().find(|a| a.session_id == id).and_then(|a| a.title.clone());
        let found = configs.iter().find(|(_, config)| config.listener_id == id);
        let config = found.map(|(_, config)| config);
        let name = config
            .map(|c| c.name.clone())
            .or_else(|| automations.get(id).and_then(|a| a.first()).map(|a| a.name.clone()))
            .or(own)
            .unwrap_or_else(|| UNTITLED.to_owned());
        badges.insert(
            id.to_owned(),
            Badge {
                name,
                // The config's alone (the card shows only this); a mark's
                // tooltip falls back to the automation's (`Agn`).
                description: config.and_then(|c| c.description.clone()).filter(|d| !d.is_empty()),
                sources: config.map(|c| c.sources.clone()).unwrap_or_default(),
                folder_path: found.map(|(slug, _)| format!("{FOLDER}/{slug}")),
            },
        );
    }
    badges
}

/// The data sources the Listener card lists: the first of each source and
/// label (`oOt`: `eRe(kind).key` and the label).
pub fn distinct_sources(sources: &[DataSource]) -> Vec<DataSource> {
    let key = |s: &DataSource| (Source::of(&s.kind).key, s.label.clone().unwrap_or_default());
    let mut seen = Vec::new();
    sources
        .iter()
        .filter(|s| {
            let k = key(s);
            let fresh = !seen.contains(&k);
            if fresh {
                seen.push(k);
            }
            fresh
        })
        .cloned()
        .collect()
}

/// The data-flow diagram's stages for a listener (`Occ`, `Xqn`): what each
/// is called, what it does, and which open something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Integrations,
    /// The listener agent: "Triage".
    Intake,
    Signals,
    /// The agents it started.
    Worker,
    Prs,
}

impl Stage {
    pub const ALL: [Stage; 5] = [Stage::Integrations, Stage::Intake, Stage::Signals, Stage::Worker, Stage::Prs];

    /// `automationListenerDataFlow` names the listener's two stages; the rest
    /// keep `workstreamDataFlow`'s names. (English: the label's width is
    /// laid out from it, as Factory's `labelWidth` measures its own; the
    /// plugin words the label from `locales/` by `key`.)
    pub fn label(self) -> &'static str {
        match self {
            Stage::Integrations => "Integrations",
            Stage::Intake => "Triage",
            Stage::Signals => "Signals",
            Stage::Worker => "Agents",
            Stage::Prs => "PRs",
        }
    }

    /// Factory's node id (`Xqn`), the plugin's locale key.
    pub fn key(self) -> &'static str {
        match self {
            Stage::Integrations => "integrations",
            Stage::Intake => "intake",
            Stage::Signals => "signals",
            Stage::Worker => "worker",
            Stage::Prs => "prs",
        }
    }

    /// Whether Factory's diagram can select it at all: only the listener,
    /// its agents and their pull requests open anything (`Occ`'s handlers);
    /// a stage whose handler isn't given isn't selectable
    /// (`selectableNodeIds`, R:566156-566160).
    #[allow(dead_code)]
    pub fn opens(self) -> bool {
        matches!(self, Stage::Intake | Stage::Worker | Stage::Prs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeron_proto::automation::AutomationListing;
    use zeron_proto::mission::MissionV2AgentStatus;

    fn agent(session: &str, title: Option<&str>, listener: Option<&str>) -> MissionV2Agent {
        MissionV2Agent {
            session_id: session.into(),
            title: title.map(Into::into),
            status: MissionV2AgentStatus::Idle,
            updated_at: None,
            last_text: None,
            pending_questions: 0,
            pending_permissions: 0,
            pull_requests: vec![],
            listener_id: listener.map(Into::into),
            listener_item: None,
        }
    }

    fn automation(name: &str) -> Automation {
        Automation {
            id: name.into(),
            row_id: name.into(),
            device: "here".into(),
            name: name.into(),
            description: None,
            paused: false,
            schedule_label: None,
            next_run_at: None,
        }
    }

    #[test]
    fn the_next_run_reads_as_factorys_relative_time() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-05T10:00:00Z").unwrap().timestamp_millis();
        let label = |at: &str| next_run_label(at, now);
        assert_eq!(label("2026-11-05T09:00:00Z"), None, "only ahead");
        assert_eq!(label("2026-11-05T10:00:30Z").as_deref(), Some("in 30 seconds"));
        assert_eq!(label("2026-11-05T10:05:00Z").as_deref(), Some("in 5 minutes"));
        assert_eq!(label("2026-11-05T11:00:00Z").as_deref(), Some("in 1 hour"));
        assert_eq!(label("2026-11-06T10:00:00Z").as_deref(), Some("tomorrow"));
        assert_eq!(label("2026-11-08T10:00:00Z").as_deref(), Some("in 3 days"));
        assert_eq!(label("2026-11-12T10:00:00Z").as_deref(), Some("next week"));

        let mut timer = automation("Hourly");
        assert_eq!(schedule_line(&timer, now), None);
        timer.schedule_label = Some("Every hour".into());
        assert_eq!(schedule_line(&timer, now).as_deref(), Some("Every hour"));
        timer.next_run_at = Some("2026-11-05T10:05:00Z".into());
        assert_eq!(schedule_line(&timer, now).as_deref(), Some("Every hour · Next run in 5 minutes"));
        timer.schedule_label = None;
        assert_eq!(schedule_line(&timer, now).as_deref(), Some("Next run in 5 minutes"));

        assert_eq!(short_title("short"), "short");
        assert_eq!(short_title(&"x".repeat(61)).chars().count(), 60);
    }

    #[test]
    fn a_mark_says_which_listener_and_what_it_was_started_for() {
        let badge = |description: Option<&str>| Badge {
            name: "Triage".into(),
            description: description.map(Into::into),
            sources: vec![],
            folder_path: None,
        };
        let badges = BTreeMap::from([("l1".to_owned(), badge(None))]);
        let mut timer = automation("Every hour");
        timer.description = Some("From the automation".into());
        let automations = HashMap::from([("l1".to_owned(), vec![timer])]);
        let item = ListenerItem {
            source: "pager-duty".into(),
            label: Some("P1".into()),
            id: "INC-7".into(),
            title: "Checkout is down".into(),
            url: Some("javascript:alert(1)".into()),
            details: None,
        };
        let own = mark(&badges, &automations, "l1", Some("l1"), Some(&item)).unwrap();
        assert!(own.is_listener);
        assert_eq!(own.signal, None, "a listener's own mark has no signal");
        assert_eq!(own.description.as_deref(), Some("From the automation"), "`Agn` falls back to the automation's");
        let started = mark(&badges, &automations, "w1", Some("l1"), Some(&item)).unwrap();
        assert!(!started.is_listener);
        let signal = started.signal.unwrap();
        assert_eq!(signal.source.label, "PagerDuty");
        assert_eq!(signal.url, None, "only web links open (`Lru`)");
        assert_eq!(mark(&badges, &automations, "w2", None, None), None);
        assert_eq!(mark(&badges, &automations, "w2", Some("nobody"), None), None, "no badge, no mark");
    }

    #[test]
    fn a_source_is_named_as_factorys_ere_names_it() {
        let source = Source::of("pager-duty");
        assert_eq!((source.key.as_str(), source.label.as_str()), ("pager_duty", "PagerDuty"));
        assert_eq!(Source::of("custom feed").label, "Custom Feed");
        assert_eq!(Source::of("  ").key, "integration");
        assert_eq!((Source::of("GitHub").glyph(), Source::of("slack").glyph()), ("github", "bell"));
    }

    #[test]
    fn a_config_lives_at_listeners_slug_listener_json_only() {
        assert_eq!(config_slug("listeners/triage-bot/listener.json"), Some("triage-bot"));
        assert_eq!(config_slug("/listeners/triage-bot/listener.json"), Some("triage-bot"));
        assert_eq!(config_slug("listeners//listener.json"), None);
        assert_eq!(config_slug("listeners/a/b/listener.json"), None);
        assert_eq!(config_slug("listeners/a/skill.md"), None);
        assert_eq!(config_slug("other/a/listener.json"), None);
    }

    #[test]
    fn a_config_parses_the_way_factorys_schema_accepts_it() {
        let config = parse_config(
            r#"{"listenerId":"s1","name":"  Sentry triage ","description":"Watches errors","sources":[{"kind":"sentry","label":" web "}]}"#,
        )
        .unwrap();
        assert_eq!(config.name, "Sentry triage");
        assert_eq!(config.sources, vec![DataSource { kind: "sentry".into(), label: Some("web".into()) }]);
        assert_eq!(parse_config(r#"{"listenerId":"s1","name":"x"}"#).unwrap().sources, vec![]);
        // Not JSON, no id, a blank name or a blank label: no config at all.
        assert_eq!(parse_config("not json"), None);
        assert_eq!(parse_config(r#"{"listenerId":"","name":"x"}"#), None);
        assert_eq!(parse_config(r#"{"listenerId":"s1","name":"   "}"#), None);
        assert_eq!(parse_config(r#"{"listenerId":"s1","name":"x","sources":[{"kind":"slack","label":" "}]}"#), None);
    }

    #[test]
    fn a_badge_takes_the_config_then_the_automation_then_the_agent_then_untitled() {
        let agents = vec![
            agent("l1", Some("Listener one"), Some("l1")),
            agent("w1", Some("Worker"), Some("l1")),
            agent("l2", Some("Listener two"), Some("l2")),
            agent("l3", Some("Listener three"), Some("l3")),
            agent("w4", None, Some("gone")),
        ];
        let configs = vec![(
            "one".to_owned(),
            Config { listener_id: "l1".into(), name: "From config".into(), description: None, sources: vec![] },
        )];
        let automations = HashMap::from([
            ("l1".to_owned(), vec![automation("From automation")]),
            ("l2".to_owned(), vec![automation("From automation")]),
        ]);
        let badges = badges(&agents, &configs, &automations);
        assert_eq!(badges["l1"].name, "From config");
        assert_eq!(badges["l1"].folder_path.as_deref(), Some("listeners/one"));
        assert_eq!(badges["l1"].description, None);
        assert_eq!(badges["l2"].name, "From automation");
        assert_eq!(badges["l2"].folder_path, None);
        assert_eq!(badges["l3"].name, "Listener three");
        assert_eq!(badges["gone"].name, "Untitled automation");
        assert_eq!(badges.len(), 4);
    }

    #[test]
    fn the_card_lists_each_source_and_label_once() {
        let s = |kind: &str, label: Option<&str>| DataSource { kind: kind.into(), label: label.map(Into::into) };
        let sources = [s("GitHub", None), s("github", None), s("github", Some("web")), s("Slack", None)];
        assert_eq!(distinct_sources(&sources), vec![s("GitHub", None), s("github", Some("web")), s("Slack", None)]);
    }

    fn row(id: &str, listing: serde_json::Value) -> Row {
        let mut l = serde_json::json!({ "id": id, "name": id, "path": format!("/a/{id}") });
        for (k, v) in listing.as_object().cloned().unwrap_or_default() {
            l[k] = v;
        }
        let listing: AutomationListing = serde_json::from_value(l).unwrap();
        Row { id: id.into(), name: listing.name.clone(), description: listing.description.clone(), device: String::new(), listing: Some(listing), pending: None }
    }

    #[test]
    fn automations_by_session_follow_factorys_fru() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-05T10:00:30Z").unwrap().with_timezone(&Utc);
        let rows = [
            row("zeta", serde_json::json!({ "targetSessionId": "l1", "schedule": "daily", "uuid": "u-zeta" })),
            row("Alpha", serde_json::json!({ "targetSessionId": "l1", "schedule": "daily", "paused": true })),
            row("beta", serde_json::json!({ "targetSessionId": "l1", "schedule": "daily", "paused": true, "nextRunAt": "2026-11-07T09:00:00Z" })),
            row("loose", serde_json::json!({ "schedule": "daily" })),
        ];
        let map = automations_by_session(&rows, now);
        assert_eq!(map.len(), 1, "only those aimed at a session");
        let l1 = &map["l1"];
        assert_eq!(l1.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["Alpha", "beta", "zeta"], "by name, as localeCompare");
        // Paused with none from Droid: none; paused with Droid's: Droid's
        // (`nextRunAt ?? (paused ? undefined : jru(...))`).
        assert_eq!(l1[0].next_run_at, None);
        assert_eq!(l1[1].next_run_at.as_deref(), Some("2026-11-07T09:00:00Z"));
        // Active with none from Droid: the next from its schedule.
        assert_eq!(l1[2].next_run_at.as_deref(), Some("2026-11-06T09:00:00.000Z"));
        assert_eq!(l1[2].id, "u-zeta", "its uuid, else its id");
        assert_eq!(l1[0].id, "Alpha");
        assert_eq!(l1[2].schedule_label.as_deref(), Some(schedule::label("daily").0.as_str()));
    }
}
