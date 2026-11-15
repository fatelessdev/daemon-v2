//! What the Automations screens show, decided as the Factory desktop app
//! decides it (`references/ui-map/automations-factory.md`): the list's rows
//! and dots, the detail chip, the overview's last run and success rate, the
//! events' wording, and the workstream tab's run stats. No drawing here.
//!
//! Copied from the GPUI app's `crates/ui/src/automations/model.rs` (that copy goes
//! in phase 5), only its imports changed, for the Droid proxy (droid.rs).
use std::collections::HashMap;

use chrono::{DateTime, Datelike, Duration, TimeZone, Timelike, Utc};
use zeron_proto::automation::{AutomationListing, AutomationPendingSetup, AutomationRun};

/// Droid's run statuses (`AutomationRunStatus`).
pub const IN_PROGRESS: &str = "in_progress";
pub const SUCCESS: &str = "success";
pub const FAILURE: &str = "failure";
pub const CANCELLED: &str = "cancelled";

/// A setup session's states (`q5`, R:157293).
const SETUP_CREATING: &str = "creating";
const SETUP_NEEDS_INPUT: &str = "needs_input";
const SETUP_FAILED: &str = "failed";

/// A setup still under way: the row Factory lists while Droid scaffolds.
#[derive(Debug, Clone, PartialEq)]
pub struct Pending {
    /// The setup session, to open.
    pub session_id: Option<String>,
    /// The setup asks the person something (Factory's Attention dialog).
    pub waiting_for_input: bool,
    /// The setup failed ("The setup session ended…").
    pub failed: bool,
}

/// One row of the list: an automation, or a setup not yet scaffolded.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    /// The automation's folder name, or the setup's automation id.
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// The device whose disk holds it.
    pub device: String,
    /// `None` while it is only a setup.
    pub listing: Option<AutomationListing>,
    pub pending: Option<Pending>,
}

impl Row {
    pub fn paused(&self) -> bool {
        self.listing.as_ref().is_some_and(|l| l.paused)
    }

    /// Why Run now is refused, if it is. Factory's workstream pane refuses it
    /// for a local automation that delivers into a session
    /// (`yx(n) && !!n.targetSessionId`, R:883346; `RTu.runNowUnavailableTooltip`).
    /// Every automation Daemon lists is local, so the session target decides.
    pub fn run_now_unavailable(&self) -> Option<&'static str> {
        self.listing
            .as_ref()
            .and_then(|l| l.target_session_id.as_ref())
            .map(|_| "Manual runs can't be delivered into the workstream session yet")
    }
}

fn setup_is_pending(state: &str) -> bool {
    matches!(state, SETUP_CREATING | SETUP_NEEDS_INPUT | SETUP_FAILED)
}

/// `D6d`: an automation whose setup is still under way reads as pending.
fn pending_of(listing: &AutomationListing, setups: &[AutomationPendingSetup]) -> Option<Pending> {
    let setup = setups.iter().find(|s| {
        listing.uuid.as_deref() == Some(s.automation_uuid.as_str()) || listing.id == s.automation_uuid
    });
    let state = setup.map(|s| s.state.as_str()).or(listing.setup_state.as_deref())?;
    if setup.is_none() && !setup_is_pending(state) {
        return None;
    }
    if state == "complete" {
        return None;
    }
    Some(Pending {
        session_id: setup.and_then(|s| s.session_id.clone()),
        waiting_for_input: state == SETUP_NEEDS_INPUT,
        failed: state == SETUP_FAILED,
    })
}

/// Every row across devices: the setups Droid hasn't scaffolded yet first
/// (`St`), then the automations by name (`mt`), as Factory's page orders them.
pub fn rows(
    listed: &HashMap<String, (Vec<AutomationListing>, Vec<AutomationPendingSetup>)>,
    mut devices: Vec<&String>,
) -> Vec<Row> {
    devices.sort();
    let mut setups_first = Vec::new();
    let mut automations = Vec::new();
    for device in devices {
        let Some((listings, setups)) = listed.get(device) else {
            continue;
        };
        for setup in setups {
            let scaffolded = listings
                .iter()
                .any(|l| l.uuid.as_deref() == Some(setup.automation_uuid.as_str()) || l.id == setup.automation_uuid);
            if scaffolded || setup.state == "complete" {
                continue;
            }
            setups_first.push(Row {
                id: setup.automation_uuid.clone(),
                name: "Setting up…".into(),
                description: Some(SETUP_IN_PROGRESS.into()),
                device: device.clone(),
                listing: None,
                pending: Some(Pending {
                    session_id: setup.session_id.clone(),
                    waiting_for_input: setup.state == SETUP_NEEDS_INPUT,
                    failed: setup.state == SETUP_FAILED,
                }),
            });
        }
        for listing in listings {
            automations.push(Row {
                id: listing.id.clone(),
                name: listing.name.clone(),
                description: listing.description.clone(),
                device: device.clone(),
                pending: pending_of(listing, setups),
                listing: Some(listing.clone()),
            });
        }
    }
    automations.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    setups_first.extend(automations);
    setups_first
}

/// `pendingAutomationCreationsAtom.setupInProgressDescription`.
pub const SETUP_IN_PROGRESS: &str = "Automation setup is still in progress.";

/// The list's status dot (`Xbr`, R:169249).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Creating,
    Running,
    Paused,
    Degraded,
    Failed,
    Active,
}

/// A status's colour family.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Info,
    Neutral,
    Warning,
    Error,
    Success,
}

impl Status {
    /// First match wins: a setup, a run under way, paused, degraded, a
    /// failed latest run, else active.
    pub fn of(row: &Row) -> Self {
        if row.pending.is_some() {
            return Status::Creating;
        }
        let Some(listing) = &row.listing else {
            return Status::Creating;
        };
        let latest = listing.latest_run.as_ref().map(|r| r.status.as_str());
        if latest == Some(IN_PROGRESS) {
            Status::Running
        } else if listing.paused {
            Status::Paused
        } else if listing.status.as_deref() == Some("degraded") {
            Status::Degraded
        } else if latest == Some(FAILURE) {
            Status::Failed
        } else {
            Status::Active
        }
    }

    /// `automationsTable.status*`.
    pub fn label(self) -> &'static str {
        match self {
            Status::Creating => "Creating",
            Status::Running => "Running",
            Status::Paused => "Paused",
            Status::Degraded => "Degraded",
            Status::Failed => "Failed",
            Status::Active => "Active",
        }
    }

    pub fn tone(self) -> Tone {
        match self {
            Status::Creating | Status::Running => Tone::Info,
            Status::Paused => Tone::Neutral,
            Status::Degraded => Tone::Warning,
            Status::Failed => Tone::Error,
            Status::Active => Tone::Success,
        }
    }
}

/// The detail page's chip (`C_d`, `D8e`, R:744244).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chip {
    Active,
    Paused,
    ActiveDegraded,
    Creating,
}

impl Chip {
    pub fn of(row: &Row) -> Self {
        if row.pending.is_some() || row.listing.is_none() {
            return Chip::Creating;
        }
        let listing = row.listing.as_ref().expect("checked");
        if listing.paused {
            Chip::Paused
        } else if listing.status.as_deref() == Some("degraded") {
            Chip::ActiveDegraded
        } else {
            Chip::Active
        }
    }

    /// `automationStatusChip.*`.
    pub fn label(self) -> &'static str {
        match self {
            Chip::Active => "Active",
            Chip::Paused => "Paused",
            Chip::ActiveDegraded => "Active · Degraded",
            Chip::Creating => "Creating",
        }
    }

    /// The chip's tooltip (`constants.degradedChipTooltip`; a paused
    /// reason is Factory's backend's, which airgap doesn't have).
    pub fn tooltip(self) -> Option<&'static str> {
        (self == Chip::ActiveDegraded).then_some(
            "Recent runs failed. The automation keeps running on its schedule and returns to Active after the next successful run.",
        )
    }
}

/// `automationsFilterMenu`: the trigger types Daemon supports (brief §7:
/// Factory's fixed list, minus the triggers that need connectors).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerFilter {
    All,
    Scheduled,
}

impl TriggerFilter {
    pub const ALL: [TriggerFilter; 2] = [TriggerFilter::All, TriggerFilter::Scheduled];

    pub fn label(self) -> &'static str {
        match self {
            TriggerFilter::All => "All",
            TriggerFilter::Scheduled => "Scheduled",
        }
    }

    /// Every automation here is scheduled.
    pub fn admits(self, _row: &Row) -> bool {
        true
    }
}

/// The search (R:764878): case-insensitive over the name, description, id,
/// uuid and setup session.
pub fn matches_search(row: &Row, query: &str) -> bool {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return true;
    }
    let fields = [
        Some(row.name.as_str()),
        row.description.as_deref(),
        Some(row.id.as_str()),
        row.listing.as_ref().and_then(|l| l.uuid.as_deref()),
        row.pending.as_ref().and_then(|p| p.session_id.as_deref()),
    ];
    fields.into_iter().flatten().any(|field| field.to_lowercase().contains(&query))
}

/// The page's Title header sort (`va`, R:122661): none (the list's own
/// order), ascending, descending. The pane's table has none (R:169506).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TitleSort {
    None,
    Asc,
    Desc,
}

impl TitleSort {
    pub fn named(word: Option<&str>) -> Self {
        match word {
            Some("asc") => Self::Asc,
            Some("desc") => Self::Desc,
            _ => Self::None,
        }
    }

    /// `uLi`'s sort, R:169452-169459: none leaves the rows as they are;
    /// otherwise by name (`localeCompare`), negated for descending. Stable,
    /// as `Array.prototype.sort` is: equal names keep their order.
    pub fn apply(self, rows: &mut [&Row]) {
        match self {
            Self::None => {}
            Self::Asc => rows.sort_by(|a, b| locale_compare(&a.name, &b.name)),
            Self::Desc => rows.sort_by(|a, b| locale_compare(&a.name, &b.name).reverse()),
        }
    }
}

/// `a.localeCompare(b)` for the words a title holds, as ICU's root order
/// has them: letters without their case, and only where nothing else
/// differs a small letter before its capital; spaces and punctuation before
/// digits, digits before letters, digits one by one ("10" before "9").
/// (Accents aren't folded: "é" sorts after "z".)
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    fn class(c: char) -> u8 {
        if c.is_alphabetic() {
            2
        } else if c.is_numeric() {
            1
        } else {
            0
        }
    }
    let primary = |s: &str| s.chars().flat_map(|c| c.to_lowercase().map(move |l| (class(c), l))).collect::<Vec<_>>();
    primary(a).cmp(&primary(b)).then_with(|| {
        a.chars()
            .zip(b.chars())
            .find(|(x, y)| x != y)
            .map_or(std::cmp::Ordering::Equal, |(x, y)| y.is_lowercase().cmp(&x.is_lowercase()))
    })
    .then_with(|| a.cmp(b))
}

/// The workstream tab's status filter (`zie`): Active and Paused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PaneStatus {
    Active,
    Paused,
}

impl PaneStatus {
    pub const ALL: [PaneStatus; 2] = [PaneStatus::Active, PaneStatus::Paused];

    pub fn of(row: &Row) -> Self {
        if row.paused() { PaneStatus::Paused } else { PaneStatus::Active }
    }

    pub fn label(self) -> &'static str {
        match self {
            PaneStatus::Active => "Active",
            PaneStatus::Paused => "Paused",
        }
    }
}

fn parse(at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at).ok().map(|t| t.to_utc())
}

/// `dRo`, the last run: the newest start across the history and `lastRunAt`.
pub fn last_run(history: &[AutomationRun], last_run_at: Option<&str>) -> Option<DateTime<Utc>> {
    history
        .iter()
        .filter_map(|run| parse(&run.started_at))
        .chain(last_run_at.and_then(parse))
        .max()
}

/// `cRo`: "Nov 3, 2026 · 04:06Z", or "Never".
pub fn last_run_label(at: Option<DateTime<Utc>>) -> String {
    match at {
        Some(at) => format!("{} · {:02}:{:02}Z", at.format("%b %-d, %Y"), at.hour(), at.minute()),
        None => "Never".into(),
    }
}

/// `dRo`, success rate (7d): successes over the runs started since the
/// start of the day six days ago, rounded, or `None` with no runs.
pub fn success_rate_7d(history: &[AutomationRun], now: DateTime<Utc>) -> Option<u32> {
    let since = Utc
        .with_ymd_and_hms(now.year(), now.month(), now.day(), 0, 0, 0)
        .single()?
        - Duration::days(6);
    let recent: Vec<&AutomationRun> = history
        .iter()
        .filter(|run| parse(&run.started_at).is_some_and(|at| at > since))
        .collect();
    if recent.is_empty() {
        return None;
    }
    let successes = recent.iter().filter(|run| run.status == SUCCESS).count();
    Some(((successes as f64 / recent.len() as f64) * 100.0).round() as u32)
}

/// "92%" or "—".
pub fn success_rate_label(rate: Option<u32>) -> String {
    rate.map_or_else(|| "—".into(), |r| format!("{r}%"))
}

/// A run's outcome (`constants.runOutcome`, R:983675).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Success,
    Failure,
    InProgress,
    Cancelled,
    Pending,
}

impl Outcome {
    pub fn of(run: &AutomationRun) -> Self {
        match run.status.as_str() {
            SUCCESS => Outcome::Success,
            FAILURE | "failed" => Outcome::Failure,
            IN_PROGRESS | "running" => Outcome::InProgress,
            CANCELLED => Outcome::Cancelled,
            _ => Outcome::Pending,
        }
    }

    /// The Recent runs table's word.
    pub fn label(self) -> &'static str {
        match self {
            Outcome::Success => "Success",
            Outcome::Failure => "Failed",
            Outcome::InProgress => "Running",
            Outcome::Cancelled => "Cancelled",
            Outcome::Pending => "Pending",
        }
    }

    /// The Events table's word.
    pub fn event_label(self) -> &'static str {
        match self {
            Outcome::Success => "Run success",
            Outcome::Failure => "Run failed",
            Outcome::InProgress => "Run in progress",
            Outcome::Cancelled => "Run cancelled",
            Outcome::Pending => "Run pending",
        }
    }

    pub fn tone(self) -> Tone {
        match self {
            Outcome::Success => Tone::Success,
            Outcome::Failure => Tone::Error,
            Outcome::InProgress => Tone::Info,
            Outcome::Cancelled | Outcome::Pending => Tone::Neutral,
        }
    }
}

/// The run's start in the tables: "2026-11-03 04:06" (UTC), with
/// " (create)" for the setup run (`startedCreate`).
pub fn started_label(run: &AutomationRun) -> String {
    let at = parse(&run.started_at)
        .map(|at| at.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| run.started_at.clone());
    if run.kind.as_deref() == Some("create") {
        format!("{at} (create)")
    } else {
        at
    }
}

/// `automationRunsDashboard.duration*`: "42s", "1m 12s", "2h 5m".
pub fn duration_label(ms: u64) -> String {
    let seconds = ms / 1000;
    if seconds < 60 {
        format!("{seconds}s")
    } else if seconds < 3600 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else {
        format!("{}h {}m", seconds / 3600, (seconds % 3600) / 60)
    }
}

/// The events' page size (`dCd`).
pub const EVENTS_PAGE: u64 = 10;

/// "1-10 of 18".
pub fn page_summary(page: u64, shown: usize, total: u64) -> String {
    if total == 0 || shown == 0 {
        return format!("0 of {total}");
    }
    let start = page * EVENTS_PAGE + 1;
    format!("{start}-{} of {total}", start + shown as u64 - 1)
}

/// One UTC day of the run stats.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Day {
    pub date: chrono::NaiveDate,
    pub succeeded: u32,
    pub failed: u32,
}

/// The workstream tab's run stats (`JSd`, R:728984).
#[derive(Debug, Clone, PartialEq)]
pub struct RunStats {
    pub days: Vec<Day>,
    pub average_duration_ms: Option<u64>,
}

/// The stats window (`pii`).
pub const STATS_DAYS: i64 = 14;

impl RunStats {
    /// The last 14 UTC days; setup runs skipped; successes and failures
    /// counted per day; the average duration over the counted runs.
    pub fn of(runs: &[AutomationRun], now: DateTime<Utc>) -> Self {
        let today = now.date_naive();
        let mut days: Vec<Day> = (0..STATS_DAYS)
            .rev()
            .map(|back| Day { date: today - Duration::days(back), succeeded: 0, failed: 0 })
            .collect();
        let (mut total, mut counted) = (0u64, 0u64);
        for run in runs {
            if run.kind.as_deref() == Some("create") {
                continue;
            }
            let Some(at) = parse(&run.started_at) else {
                continue;
            };
            let Some(day) = days.iter_mut().find(|d| d.date == at.date_naive()) else {
                continue;
            };
            match Outcome::of(run) {
                Outcome::Success => day.succeeded += 1,
                Outcome::Failure => day.failed += 1,
                _ => continue,
            }
            if let Some(ms) = run.duration_ms {
                total += ms;
                counted += 1;
            }
        }
        RunStats {
            days,
            average_duration_ms: (counted > 0).then(|| total / counted),
        }
    }

    pub fn runs(&self) -> u32 {
        self.days.iter().map(|d| d.succeeded + d.failed).sum()
    }

    pub fn failed(&self) -> u32 {
        self.days.iter().map(|d| d.failed).sum()
    }

    pub fn success_rate(&self) -> Option<u32> {
        let runs = self.runs();
        (runs > 0).then(|| (((runs - self.failed()) as f64 / runs as f64) * 100.0).round() as u32)
    }

    /// "Based on the latest run" / "Based on the latest 14 runs".
    pub fn sample_label(&self) -> String {
        match self.runs() {
            1 => "Based on the latest run".into(),
            n => format!("Based on the latest {n} runs"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing(id: &str) -> AutomationListing {
        serde_json::from_value(serde_json::json!({"id": id, "name": id, "path": format!("/a/{id}")})).unwrap()
    }

    fn run(started: &str, status: &str, ms: Option<u64>) -> AutomationRun {
        AutomationRun {
            run_id: started.into(),
            kind: Some("run".into()),
            status: status.into(),
            started_at: started.into(),
            completed_at: None,
            duration_ms: ms,
            error_message: None,
            session_id: None,
        }
    }

    fn row(listing: AutomationListing) -> Row {
        Row {
            id: listing.id.clone(),
            name: listing.name.clone(),
            description: None,
            device: "here".into(),
            pending: None,
            listing: Some(listing),
        }
    }

    #[test]
    fn run_now_is_refused_only_for_runs_delivered_into_a_session() {
        let mut l = listing("poll");
        assert_eq!(row(l.clone()).run_now_unavailable(), None, "a run of its own opens its own session");
        l.target_session_id = Some("lead-session".into());
        assert_eq!(
            row(l).run_now_unavailable(),
            Some("Manual runs can't be delivered into the workstream session yet"),
        );
    }

    #[test]
    fn the_dot_follows_factorys_order() {
        let mut l = listing("a");
        assert_eq!(Status::of(&row(l.clone())), Status::Active);
        l.latest_run = Some(run("2026-11-05T01:00:00Z", FAILURE, None));
        assert_eq!(Status::of(&row(l.clone())), Status::Failed);
        l.status = Some("degraded".into());
        assert_eq!(Status::of(&row(l.clone())), Status::Degraded);
        l.paused = true;
        assert_eq!(Status::of(&row(l.clone())), Status::Paused);
        l.latest_run = Some(run("2026-11-05T01:00:00Z", IN_PROGRESS, None));
        assert_eq!(Status::of(&row(l.clone())), Status::Running);
        let mut r = row(l);
        r.pending = Some(Pending { session_id: None, waiting_for_input: false, failed: false });
        assert_eq!(Status::of(&r), Status::Creating);
        assert_eq!(Chip::of(&r), Chip::Creating);
    }

    #[test]
    fn setups_list_first_until_scaffolded() {
        let mut scaffolded = listing("nightly");
        scaffolded.uuid = Some("u-1".into());
        let setups = vec![
            AutomationPendingSetup { automation_uuid: "u-1".into(), session_id: Some("s-1".into()), state: "needs_input".into(), started_at: None },
            AutomationPendingSetup { automation_uuid: "u-2".into(), session_id: Some("s-2".into()), state: "creating".into(), started_at: None },
        ];
        let listed = HashMap::from([("here".to_string(), (vec![scaffolded], setups))]);
        let rows = rows(&listed, listed.keys().collect());
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "u-2");
        assert!(rows[0].listing.is_none());
        assert_eq!(rows[1].id, "nightly");
        assert!(rows[1].pending.as_ref().is_some_and(|p| p.waiting_for_input));
        assert!(matches_search(&rows[0], "S-2"));
        assert!(!matches_search(&rows[1], "zzz"));
    }

    #[test]
    fn the_overview_reads_like_factorys() {
        let now: DateTime<Utc> = "2026-11-05T10:00:00Z".parse().unwrap();
        let history = vec![
            run("2026-11-05T04:06:00Z", SUCCESS, Some(42_000)),
            run("2026-11-02T04:06:00Z", FAILURE, Some(15_000)),
            run("2026-10-20T04:06:00Z", FAILURE, None),
        ];
        assert_eq!(success_rate_7d(&history, now), Some(50));
        assert_eq!(success_rate_7d(&[], now), None);
        assert_eq!(last_run_label(last_run(&history, Some("2026-11-01T00:00:00Z"))), "Nov 5, 2026 · 04:06Z");
        assert_eq!(last_run_label(None), "Never");
        let mut create = run("2026-11-01T09:00:00Z", SUCCESS, None);
        create.kind = Some("create".into());
        assert_eq!(started_label(&create), "2026-11-01 09:00 (create)");
        assert_eq!(Outcome::of(&history[1]).event_label(), "Run failed");
        assert_eq!(duration_label(72_000), "1m 12s");
        assert_eq!(page_summary(0, 10, 18), "1-10 of 18");
        assert_eq!(page_summary(1, 8, 18), "11-18 of 18");
    }

    #[test]
    fn run_stats_cover_fourteen_utc_days() {
        let now: DateTime<Utc> = "2026-11-05T10:00:00Z".parse().unwrap();
        let mut create = run("2026-11-05T01:00:00Z", SUCCESS, Some(1_000));
        create.kind = Some("create".into());
        let stats = RunStats::of(
            &[
                run("2026-11-05T04:00:00Z", SUCCESS, Some(60_000)),
                run("2026-11-04T04:00:00Z", FAILURE, Some(20_000)),
                run("2026-10-01T04:00:00Z", SUCCESS, Some(1)),
                create,
            ],
            now,
        );
        assert_eq!(stats.days.len(), 14);
        assert_eq!(stats.runs(), 2);
        assert_eq!(stats.failed(), 1);
        assert_eq!(stats.success_rate(), Some(50));
        assert_eq!(stats.average_duration_ms, Some(40_000));
        assert_eq!(stats.sample_label(), "Based on the latest 2 runs");
    }
}
