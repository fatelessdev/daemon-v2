//! A plugin's Droid automations, lent by the proxy (droid.rs) as the
//! workstreams are: this device's automations as rows ready to draw, one
//! automation's history and run page on ask, the actions, and the rules a
//! form asks as it types, answered here with no engine call. Data, rules and
//! actions only: the page that draws them is a plugin's.
//!
//! The rules are the GPUI app's, copied whole (`automations/`: `model`,
//! `schedule`, `templates`, `welcome`); what each surface reads and calls is
//! the GPUI app's too: the list as its store reads it (crates/ui/src/
//! automations/store.rs, this device only, deviation 69), the detail page's
//! and the workstream tab's history (`page.rs` `load_runs`, `pane.rs`
//! `select`), their actions (`page.rs` `act`, `save_edit`,
//! `create_with_session`, `start_improve`) and Run now
//! (crates/ui/src/harness/automation_run.rs). Factory's behaviour behind
//! them: references/ui-map/automations-factory.md.

use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::{Value as Json, json};
use zeron_proto::automation::{AutomationHistory, AutomationListing, AutomationRun, AutomationRunSpec, AutomationUpdate, AutomationsListing};

use super::{Answer, Asked};

// (Copied whole: what no surface reads, the welcome's "seen" file (a
// `zeron.store` key on zgx, deviation 66) and the like, stays as copied.)
#[allow(dead_code)]
pub mod model;
#[allow(dead_code)]
pub mod schedule;
#[allow(dead_code)]
pub mod templates;
#[allow(dead_code)]
pub mod welcome;

use model::{Chip, Outcome, PaneStatus, Row, RunStats, Status, TitleSort, Tone, TriggerFilter};

/// The engine's calls behind them (crates/rpc/src/lib.rs `methods`).
pub const LIST: &str = "ListAutomations";
pub const HISTORY: &str = "AutomationHistory";
pub const VISUAL: &str = "AutomationVisual";
pub const ACTION: &str = "AutomationAction";
pub const UPDATE: &str = "UpdateAutomation";
pub const PREPARE_RUN: &str = "PrepareAutomationRun";
pub const PREPARE_SETUP: &str = "PrepareAutomationSetup";
pub const PREPARE_REVIEW: &str = "PrepareAutomationReview";
/// And the chat a prepared run opens in (`automation_run.rs` `open_spec`).
pub const MUTATE: &str = "Mutate";
pub const QUEUE_COMMAND: &str = "QueueCommand";
/// And a run's session opened in a chat (`droid_search.rs`
/// `open_droid_search_hit`).
pub const DROID_SESSION_CWD: &str = "DroidSessionCwd";
pub const BIND_DROID_SESSION: &str = "BindDroidSession";
/// And a workstream's lead resumed in a new chat (`shell.rs`
/// `resume_mission`).
pub const RESUME_MISSION: &str = "ResumeMission";

/// How many runs the Overview and Dashboard read (`page.rs` `load_runs`'s
/// `recent`, `pane.rs` `select`).
pub const RECENT: u64 = 200;
/// The Dashboard's Recent runs table shows the first of them
/// (`detail.rs` `render_dashboard`).
const RECENT_SHOWN: usize = 10;

/// Factory's description cap (`A8`, `page.rs` `DESCRIPTION_MAX`).
pub const DESCRIPTION_MAX: usize = 1024;

/// Every automation Daemon lists runs here (deviation 69): its Runs on.
const THIS_MACHINE: &str = "This machine";
/// Factory's disabled tooltip on a pending setup's actions (`list.rs`).
const SETUP_PENDING: &str = "Automation setup is still in progress.";

/// An automation op a plugin asked (`droid_call`), or none when `op` isn't one.
pub fn call(op: &str, asked: &Json) -> Option<Result<Asked, String>> {
    let id = || needed(asked, "id", "Which automation?");
    let engine = |method, params, answer| Ok(Asked::Engine { method, params, answer });
    let action = |action: &str| id().and_then(|id| engine(ACTION, json!({ "id": id, "action": action }), Answer::Done { failed: None }));
    Some(match op {
        // One automation's runs, for its Overview and Dashboard.
        "automation_history" => id().and_then(|id| engine(HISTORY, json!({ "id": id, "limit": RECENT, "offset": 0 }), Answer::History(id))),
        // A page of its Events (ten a page, `dCd`).
        "automation_events" => id().and_then(|id| {
            let page = asked["page"].as_u64().unwrap_or(0);
            let params = json!({ "id": id, "limit": model::EVENTS_PAGE, "offset": page * model::EVENTS_PAGE });
            engine(HISTORY, params, Answer::Events(page))
        }),
        // The page its latest run (or one run) drew (`visual`).
        "automation_visual" => id().and_then(|id| {
            let mut params = json!({ "id": id });
            if let Some(session) = field(asked, "session") {
                params["sessionId"] = json!(session);
            }
            engine(VISUAL, params, Answer::Visual)
        }),
        "automation_pause" => action("pause"),
        "automation_resume" => action("resume"),
        "automation_delete" => action("delete"),
        "automation_edit" => id().and_then(|id| {
            let update = edit_update(&asked["update"]).ok_or_else(|| edit_refused(&asked["update"]))?;
            engine(UPDATE, json!({ "id": id, "update": update }), Answer::Done { failed: Some("Failed to save automation") })
        }),
        "automation_run" => id().map(|id| Asked::Open { method: PREPARE_RUN, params: json!({ "id": id }), failed: "Failed to run automation" }),
        "automation_setup" => {
            let fields = &asked["setup"];
            let errors = setup_errors(fields);
            // (The first step's that doesn't read, in the wizard's order.)
            match STEPS.iter().find_map(|step| errors[step].as_str()) {
                Some(error) => Err(error.to_string()),
                None => Ok(Asked::Open { method: PREPARE_SETUP, params: json!({ "setup": setup(fields, &crate::sessions::new_id()) }), failed: "Failed to create automation" }),
            }
        }
        "automation_review" => id().map(|id| {
            let mut params = json!({ "id": id });
            if let Some(focus) = field(asked, "focus") {
                params["focus"] = json!(focus);
            }
            Asked::Open { method: PREPARE_REVIEW, params, failed: "Failed to start the session" }
        }),
        // The rules a form asks as it types.
        "schedule" => Ok(Asked::Local(schedule_rule(asked["text"].as_str().unwrap_or_default()))),
        "schedule_label" => Ok(Asked::Local(schedule_label(asked["cron"].as_str()))),
        "automation_templates" => Ok(Asked::Local(templates_rule(asked["query"].as_str().unwrap_or_default()))),
        "automation_welcome" => Ok(Asked::Local(welcome_rule())),
        "automation_draft" => Ok(Asked::Local(draft_rule(asked))),
        "automation_check_edit" => Ok(Asked::Local(check_edit(&asked["update"], &asked["initial"]))),
        // Which automations a list shows: the page's search and trigger
        // filter, a page at a time; the workstream tab's sessions, search
        // and status filter.
        "automation_filter" => Ok(Asked::Listed(asked.clone())),
        // The list's Refresh.
        "automations_refresh" => Ok(Asked::Refresh),
        // A run's session (Go to Session), or a setup's (a pending row).
        "automation_open_session" => needed(asked, "session", "Which session?").map(|session| Asked::Session { session, title: field(asked, "title") }),
        "automation_check_setup" => Ok(Asked::Local(json!({ "errors": setup_errors(&asked["setup"]) }))),
        _ => return None,
    })
}

/// A field of `asked`, trimmed, if any is left.
fn field(asked: &Json, key: &str) -> Option<String> {
    asked[key].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn needed(asked: &Json, key: &str, why: &str) -> Result<String, String> {
    field(asked, key).ok_or_else(|| why.to_string())
}

fn text(asked: &Json, key: &str) -> String {
    asked[key].as_str().map(str::trim).unwrap_or_default().to_string()
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

/// How long one read of the list may stay on its way before it counts as
/// failed. Factory gives each daemon request 30 s (`dX.requestTimeoutMs`,
/// R:97422); the engine's `ListAutomations` is two of them one after the
/// other (Droid's list, then every automation's last run, read together,
/// crates/harness/src/droid/automations.rs `list`), each already bounded
/// at 30 s there. This bound is for a read that never answers at all (the
/// engine wedged): without it, the one on its way held every later read
/// back for good, and a page shown again never left its skeleton. The
/// workstreams' read (`ListMissionsV2`, droid.rs) takes the same bound, for
/// the same flaw (deviations 129, 130).
pub const READ_BOUND: Duration = Duration::from_secs(60);

/// A failed read is tried again this many times before the failure is
/// published, as Factory's list query is (`kun`, R:729148: no `retry` of
/// its own, so the query client's default, `t.retry ?? 3`, R:116430).
const RETRIES: u32 = 3;

/// The wait before try `n` (from 0) again: Factory's query client's
/// default `retryDelay` (`pnr`, R:116366: `Math.min(1e3 * 2 ** t, 3e4)`).
pub fn retry_delay(n: u32) -> Duration {
    Duration::from_millis(1000u64.saturating_mul(1 << n.min(5)).min(30_000))
}

/// A window's automations for its plugins, as the GPUI store keeps them
/// (`store.rs`: one listing every surface reads as it opens): this
/// device's, as last read, and why the last read failed if it did; the
/// pauses and resumes on their way, the plugins that show them, the
/// 30-second re-read, and what's followed while any page shows them (`E`).
pub struct Automations<E> {
    /// The last listing a read answered; kept through a failed read, as
    /// Factory's query keeps its data when a refetch fails (its pane draws
    /// the error only with no automations at all, R:562963-562995).
    listed: Option<AutomationsListing>,
    /// Why the last read failed (once its tries ran out); none once one
    /// answers.
    failed: Option<String>,
    reading: Read,
    /// Pause (true) or resume (false) on its way, by automation.
    pausing: HashMap<String, bool>,
    pub watching: BTreeSet<String>,
    pub refreshing: bool,
    pub following: Vec<E>,
}

/// Where the window's read of a list is (the automations', and the
/// workstreams', droid.rs): every try has its own number, so one that gave
/// up (`READ_BOUND`) or was tried again can't land late over a newer one.
#[derive(Debug, Default)]
pub(super) struct Read {
    /// The last try's number.
    last: u64,
    /// The try on its way, or waiting to be tried again.
    on_way: Option<u64>,
    /// One more read wanted once it lands (something moved since it left).
    again: bool,
    /// How many tries of this read have failed.
    failures: u32,
}

impl Read {
    fn start(&mut self) -> u64 {
        self.last += 1;
        self.on_way = Some(self.last);
        self.last
    }

    /// A read wanted: the try to start now, or none with one on its way
    /// (one more is then read after it, and only one).
    pub(super) fn want(&mut self) -> Option<u64> {
        if self.on_way.is_some() {
            self.again = true;
            return None;
        }
        Some(self.start())
    }

    /// Whether try `ticket` is the one on its way (else it's stale).
    pub(super) fn on_way(&self, ticket: u64) -> bool {
        self.on_way == Some(ticket)
    }

    /// Whether a try is on its way (the Shared files tab's reload waits on
    /// it, shared_folder.rs `listings`).
    pub(super) fn busy(&self) -> bool {
        self.on_way.is_some()
    }

    /// Try `ticket` failed: while tries are left (`RETRIES`), the next try's
    /// ticket and the wait before it (`retry_delay`); the try again is the
    /// read anything wanted meanwhile.
    pub(super) fn retry(&mut self) -> Option<(u64, Duration)> {
        if self.failures >= RETRIES {
            return None;
        }
        let after = retry_delay(self.failures);
        self.failures += 1;
        self.again = false;
        Some((self.start(), after))
    }

    /// The read done, either way: whether to read once more now.
    pub(super) fn finish(&mut self) -> bool {
        self.on_way = None;
        self.failures = 0;
        std::mem::take(&mut self.again)
    }
}

/// What a landed try of the list leaves to do.
#[derive(Debug, PartialEq, Eq)]
pub enum Landed {
    /// Not the try on its way (one that gave up, or was tried again): nothing.
    Stale,
    /// It failed, with tries left: try again as `ticket` `after` this
    /// long; nothing published meanwhile (what was listed stays).
    Retry { ticket: u64, after: Duration },
    /// Done: publish; `again`, read once more now.
    Done { again: bool },
}

impl<E> Default for Automations<E> {
    fn default() -> Self {
        Self { listed: None, failed: None, reading: Read::default(), pausing: HashMap::new(), watching: BTreeSet::new(), refreshing: false, following: Vec::new() }
    }
}

impl<E> Automations<E> {
    /// A read wanted: the try to start now, or none with one on its way
    /// (one more is then read after it, and only one, as the workstreams'
    /// reads; Factory's refetches join the query's fetch on its way).
    pub fn read_wanted(&mut self) -> Option<u64> {
        self.reading.want()
    }

    /// Try `ticket` landed (`ListAutomations`'s answer, or why not, or
    /// `READ_BOUND` passed). A listing replaces what was listed; a failure
    /// is tried again `RETRIES` times while a page shows the list, waiting
    /// `retry_delay` between, then kept beside the last listing (Factory's
    /// query: data kept, error set once its retries ran out).
    pub fn read_answered(&mut self, ticket: u64, answer: Result<Json, String>) -> Landed {
        if !self.reading.on_way(ticket) {
            return Landed::Stale;
        }
        match answer.and_then(|v| serde_json::from_value::<AutomationsListing>(v).map_err(|e| e.to_string())) {
            Err(_) if self.reading.failures < RETRIES && !self.watching.is_empty() => {
                let (ticket, after) = self.reading.retry().expect("tries left");
                return Landed::Retry { ticket, after };
            }
            Ok(listed) => {
                self.listed = Some(listed);
                self.failed = None;
            }
            Err(why) => self.failed = Some(why),
        }
        Landed::Done { again: self.reading.finish() }
    }

    /// A pause (`Some(true)`), a resume (`Some(false)`) on its way for
    /// automation `id`, or none any more.
    pub fn set_pausing(&mut self, id: &str, pausing: Option<bool>) {
        match pausing {
            Some(p) => self.pausing.insert(id.to_string(), p),
            None => self.pausing.remove(id),
        };
    }

    /// The rows as last listed, as the rules read them (`model::rows`): the
    /// listeners' badges and their automations by session (listeners.rs).
    pub fn rows(&self) -> Vec<Row> {
        self.listed.as_ref().map(model_rows).unwrap_or_default()
    }

    /// An automation as last listed.
    pub fn listing(&self, id: &str) -> Option<&AutomationListing> {
        self.listed.as_ref()?.automations.iter().find(|l| l.id == id)
    }

    /// What the plugins hold (`plugin.<id>.droid`'s `automations`): null
    /// until a read has landed (the page's skeleton); then the rows as last
    /// listed, and why the last read failed, if it did (a page draws
    /// "Couldn't load automations" only with no rows, as Factory's pane
    /// does, R:562963-562995).
    pub fn published(&self) -> Json {
        match (&self.listed, &self.failed) {
            (None, None) => Json::Null,
            (listed, failed) => json!({ "rows": listed.as_ref().map_or(json!([]), |l| rows(l, &self.pausing)), "failed": failed }),
        }
    }

    /// Which automations a list shows (`automation_filter`), from the rows
    /// as last read, in their order:
    /// - `sessions` (the workstream tab's, `pane.rs` `mine`): only those
    ///   aimed at one of them (`target_session_id`); `total` counts these;
    /// - `statuses` (the tab's Active / Paused, `PaneStatus`; none: all),
    ///   `trigger` ("all" | "scheduled", `TriggerFilter`) and `query`
    ///   (`model::matches_search`: name, description, id, uuid, setup
    ///   session);
    /// - `sort` ("none" | "asc" | "desc", the page's Title header,
    ///   `TitleSort`): applied to what matched, before the paging;
    /// - `page_size` (Factory's automations table, 15 a page: `uLi`'s
    ///   `pageSize`, `ZD`, R:169446), `page` (from 0): the page shown.
    ///
    /// Answers `{ ids (the page's), matched, total, page, page_count,
    /// summary ("{visible} of {matched}",
    /// `automationsTable.paginationSummary`), applied (filters set: the
    /// trigger's or the statuses', for "Filter automations, 1 applied") }`.
    pub fn filtered(&self, asked: &Json) -> Json {
        let rows = self.listed.as_ref().map(model_rows).unwrap_or_default();
        let sessions: Option<Vec<&str>> = asked["sessions"].as_array().map(|a| a.iter().filter_map(Json::as_str).collect());
        let mine: Vec<&Row> = rows
            .iter()
            .filter(|r| match &sessions {
                Some(sessions) => r.listing.as_ref().and_then(|l| l.target_session_id.as_deref()).is_some_and(|s| sessions.contains(&s)),
                None => true,
            })
            .collect();
        let statuses: Vec<PaneStatus> = asked["statuses"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| match s.as_str() {
                Some("active") => Some(PaneStatus::Active),
                Some("paused") => Some(PaneStatus::Paused),
                _ => None,
            })
            .collect();
        let trigger = match asked["trigger"].as_str() {
            Some("scheduled") => TriggerFilter::Scheduled,
            _ => TriggerFilter::All,
        };
        let query = asked["query"].as_str().unwrap_or_default();
        let mut matched: Vec<&Row> = mine
            .iter()
            .copied()
            .filter(|r| statuses.is_empty() || statuses.contains(&PaneStatus::of(r)))
            .filter(|r| trigger.admits(r))
            .filter(|r| model::matches_search(r, query))
            .collect();
        // Sorted before it's paged, as `uLi` hands `ZD` the sorted list
        // (R:169449-169462).
        TitleSort::named(asked["sort"].as_str()).apply(&mut matched);
        let size = asked["page_size"].as_u64().filter(|n| *n > 0).map(|n| n as usize).unwrap_or(matched.len().max(1));
        let page_count = matched.len().div_ceil(size).max(1);
        let page = (asked["page"].as_u64().unwrap_or(0) as usize).min(page_count - 1);
        let ids: Vec<&str> = matched.iter().skip(page * size).take(size).map(|r| r.id.as_str()).collect();
        json!({
            "summary": format!("{} of {}", ids.len(), matched.len()),
            "ids": ids,
            "matched": matched.len(),
            "total": mine.len(),
            "page": page,
            "page_count": page_count,
            "applied": statuses.len() + usize::from(trigger != TriggerFilter::All),
        })
    }

    /// Whether `asked` may go ahead as the row's menu allows it (`list.rs`
    /// `Z1e`): while its setup runs, nothing but Delete; Run now not for a
    /// run delivered into a session (`run_now_unavailable`). An automation
    /// not listed (yet) is left to Droid's daemon to answer.
    pub fn guard(&self, asked: &Json) -> Result<(), String> {
        let (Some(op), Some(id)) = (asked["op"].as_str(), asked["id"].as_str()) else { return Ok(()) };
        if !op.starts_with("automation_") || matches!(op, "automation_delete" | "automation_history" | "automation_events" | "automation_visual") {
            return Ok(());
        }
        let Some(listed) = &self.listed else { return Ok(()) };
        let Some(row) = model_rows(listed).into_iter().find(|r| r.id == id) else { return Ok(()) };
        if row.pending.is_some() {
            return Err(SETUP_PENDING.into());
        }
        match row.run_now_unavailable() {
            Some(why) if op == "automation_run" => Err(why.into()),
            _ => Ok(()),
        }
    }
}

/// What pausing or resuming `asked` is: its automation, and whether a pause.
pub fn pausing(asked: &Json) -> Option<(String, bool)> {
    let pause = match asked["op"].as_str()? {
        "automation_pause" => true,
        "automation_resume" => false,
        _ => return None,
    };
    Some((asked["id"].as_str()?.to_string(), pause))
}

/// The rows a list draws, as the GPUI page's `rows` makes them (`model::rows`:
/// the setups Droid hasn't scaffolded first, then the automations by name),
/// each with what its row, its detail and the workstream tab show.
pub fn rows(listed: &AutomationsListing, pausing: &HashMap<String, bool>) -> Json {
    Json::Array(model_rows(listed).iter().map(|row| row_json(row, pausing.get(&row.id).copied())).collect())
}

/// `model::rows` over this device's listing (the device a row names is
/// never read: every one here is this machine's).
fn model_rows(listed: &AutomationsListing) -> Vec<Row> {
    let here = String::new();
    let by_device = HashMap::from([(here.clone(), (listed.automations.clone(), listed.pending_setups.clone()))]);
    model::rows(&by_device, vec![&here])
}

fn row_json(row: &Row, pausing: Option<bool>) -> Json {
    let status = Status::of(row);
    let chip = Chip::of(row);
    let pane = PaneStatus::of(row);
    let listing = row.listing.as_ref();
    let at = |f: fn(&AutomationListing) -> Option<&String>| listing.and_then(f).cloned();
    let (schedule_label, raw) = schedule_label_of(listing.and_then(|l| l.schedule.as_deref()));
    // (`dRo` over what the listing holds: its newest run and `lastRunAt`.)
    let latest: Vec<AutomationRun> = listing.and_then(|l| l.latest_run.clone()).into_iter().collect();
    let last_run = model::last_run(&latest, listing.and_then(|l| l.last_run_at.as_deref()));
    json!({
        "id": row.id,
        "name": row.name,
        "description": row.description,
        "uuid": at(|l| l.uuid.as_ref()),
        // The list's dot (`Xbr`): a spinner while a pause or resume is on
        // its way, a run is, or its setup is; its tooltip the label, or
        // "Pausing…" / "Resuming…".
        "status": status_word(status),
        "status_label": status.label(),
        "tone": tone_word(status.tone()),
        "spinner": pausing.is_some() || matches!(status, Status::Running | Status::Creating),
        "tooltip": match pausing { Some(true) => "Pausing…", Some(false) => "Resuming…", None => status.label() },
        "pausing": pausing,
        // The detail page's chip (`C_d`).
        "chip": chip_word(chip),
        "chip_label": chip.label(),
        "chip_tooltip": chip.tooltip(),
        // The workstream tab's filter (`zie`).
        "pane_status": match pane { PaneStatus::Active => "active", PaneStatus::Paused => "paused" },
        "pane_status_label": pane.label(),
        "paused": row.paused(),
        // Every automation here is scheduled (`model::TriggerFilter`).
        "trigger": "scheduled",
        "trigger_label": "Scheduled",
        "runs_on": THIS_MACHINE,
        "schedule": at(|l| l.schedule.as_ref()),
        "schedule_label": schedule_label,
        "schedule_raw": raw,
        "last_run_label": model::last_run_label(last_run),
        "model": at(|l| l.model.as_ref()),
        "reasoning_effort": at(|l| l.reasoning_effort.as_ref()),
        "prompt": at(|l| l.prompt.as_ref()),
        "working_directory": at(|l| l.working_directory.as_ref()),
        "next_run_at": at(|l| l.next_run_at.as_ref()),
        "last_run_at": at(|l| l.last_run_at.as_ref()),
        "target_session_id": at(|l| l.target_session_id.as_ref()),
        "workstream_id": at(|l| l.workstream_id.as_ref()),
        "template_id": at(|l| l.template_id.as_ref()),
        "valid": listing.is_none_or(|l| l.valid),
        // Why Run now is off, and why every action but Delete is while its
        // setup runs.
        "run_now_unavailable": if row.pending.is_some() { Some(SETUP_PENDING) } else { row.run_now_unavailable() },
        "actions_unavailable": row.pending.is_some().then_some(SETUP_PENDING),
        "pending": row.pending.as_ref().map(|p| json!({
            "session": p.session_id,
            "waiting_for_input": p.waiting_for_input,
            "failed": p.failed,
        })),
    })
}

fn status_word(status: Status) -> &'static str {
    match status {
        Status::Creating => "creating",
        Status::Running => "running",
        Status::Paused => "paused",
        Status::Degraded => "degraded",
        Status::Failed => "failed",
        Status::Active => "active",
    }
}

fn tone_word(tone: Tone) -> &'static str {
    match tone {
        Tone::Info => "info",
        Tone::Neutral => "neutral",
        Tone::Warning => "warning",
        Tone::Error => "error",
        Tone::Success => "success",
    }
}

fn chip_word(chip: Chip) -> &'static str {
    match chip {
        Chip::Active => "active",
        Chip::Paused => "paused",
        Chip::ActiveDegraded => "active_degraded",
        Chip::Creating => "creating",
    }
}

/// The Overview's SCHEDULE (`detail.rs`): the sentence, or "{cron} (UTC)"
/// (`raw`, drawn in the mono face), or "Not configured".
fn schedule_label_of(cron: Option<&str>) -> (String, bool) {
    cron.map(schedule::label).unwrap_or_else(|| ("Not configured".into(), false))
}

// ---------------------------------------------------------------------------
// One automation
// ---------------------------------------------------------------------------

/// One automation's runs (`AutomationHistory`'s answer) as its Overview and
/// Dashboard show them (`detail.rs`, `pane.rs` `render_stats`): the last run
/// over them and `last_run_at` (the listing's), the 7-day success rate, the
/// runs, the Recent runs table's ten, and the workstream tab's 14-day stats.
pub fn history(answer: Json, last_run_at: Option<&str>, now: DateTime<Utc>) -> Result<Json, String> {
    let history: AutomationHistory = serde_json::from_value(answer).map_err(|e| e.to_string())?;
    let runs = &history.runs;
    let last = model::last_run(runs, last_run_at);
    let rate = model::success_rate_7d(runs, now);
    let stats = RunStats::of(runs, now);
    Ok(json!({
        "last_run": last.map(|t| t.to_rfc3339()),
        "last_run_label": model::last_run_label(last),
        "success_rate_7d": rate,
        "success_rate_label": model::success_rate_label(rate),
        "runs": runs.iter().map(run_json).collect::<Vec<_>>(),
        "recent": runs.iter().take(RECENT_SHOWN).map(run_json).collect::<Vec<_>>(),
        "total": history.total_count,
        "stats": {
            "days": stats.days.iter().map(|d| json!({ "date": d.date.to_string(), "succeeded": d.succeeded, "failed": d.failed })).collect::<Vec<_>>(),
            "runs": stats.runs(),
            "runs_label": format!("RUNS ({}D)", model::STATS_DAYS),
            "failed": stats.failed(),
            "success_rate": stats.success_rate(),
            "success_rate_label": model::success_rate_label(stats.success_rate()),
            "average_duration_ms": stats.average_duration_ms,
            "average_duration_label": stats.average_duration_ms.map(model::duration_label).unwrap_or_else(|| "—".into()),
            "sample_label": stats.sample_label(),
        },
    }))
}

/// An automation's run page (`AutomationVisual`'s `{ exists, content }`),
/// with one change of Daemon's (deviation 131, the user's yes, 2026-11-15):
/// the placeholder Droid writes as it makes an automation, a bare
/// "No visual output yet. Run the automation to generate output." paragraph
/// with no colours (droid/packages/daemon-core/src/automations/
/// automation-loader.ts 446-457), is told as no page yet (`exists` false),
/// so the Dashboard says Factory's "No visual output available" in Zeron's
/// own text instead of black serif type on the dark panel, and Fullscreen
/// stays off. Any page a run drew comes as it is.
pub fn visual(mut answer: Json) -> Json {
    if answer["content"].as_str().is_some_and(is_placeholder) {
        answer["exists"] = json!(false);
        answer["content"] = Json::Null;
    }
    answer
}

/// Droid's placeholder page: whatever its `<head>` holds, a `<body>` with
/// that one paragraph alone.
fn is_placeholder(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    let Some(open) = lower.find("<body") else { return false };
    let Some(start) = lower[open..].find('>').map(|i| open + i + 1) else { return false };
    let Some(end) = lower.rfind("</body>") else { return false };
    end >= start && html[start..end].trim() == "<p>No visual output yet. Run the automation to generate output.</p>"
}

/// A page of the Events (`detail.rs` `render_events`): its runs, "1-10 of
/// 18", "Page N", and whether there's a next.
pub fn events(answer: Json, page: u64) -> Result<Json, String> {
    let history: AutomationHistory = serde_json::from_value(answer).map_err(|e| e.to_string())?;
    Ok(json!({
        "runs": history.runs.iter().map(run_json).collect::<Vec<_>>(),
        "total": history.total_count,
        "page": page,
        "summary": model::page_summary(page, history.runs.len(), history.total_count),
        "page_label": format!("Page {}", page + 1),
        "has_next": (page + 1) * model::EVENTS_PAGE < history.total_count,
    }))
}

fn run_json(run: &AutomationRun) -> Json {
    let outcome = Outcome::of(run);
    json!({
        "id": run.run_id,
        "kind": run.kind,
        "status": run.status,
        "outcome": match outcome {
            Outcome::Success => "success",
            Outcome::Failure => "failure",
            Outcome::InProgress => "in_progress",
            Outcome::Cancelled => "cancelled",
            Outcome::Pending => "pending",
        },
        "outcome_label": outcome.label(),
        "event_label": outcome.event_label(),
        "tone": tone_word(outcome.tone()),
        "started_at": run.started_at,
        "started_label": model::started_label(run),
        "duration_ms": run.duration_ms,
        "duration_label": run.duration_ms.map(model::duration_label).unwrap_or_else(|| "—".into()),
        "session": run.session_id,
        "error": run.error_message,
    })
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

/// What Save sends (`page.rs` `edit_update`), or none while a field doesn't
/// read: a name, a schedule that reads (sent as its cron), a prompt, a
/// description within the cap; the rest as typed, blank as none. (The
/// workstream tab's form sends the listing's own prompt, model, effort and
/// folder with its three fields: a plugin sends the whole update either way.)
fn edit_update(fields: &Json) -> Option<AutomationUpdate> {
    let name = text(fields, "name");
    let prompt = text(fields, "prompt");
    let schedule = schedule::to_cron(fields["schedule"].as_str().unwrap_or_default())?;
    let description = text(fields, "description");
    if name.is_empty() || prompt.is_empty() || description.chars().count() > DESCRIPTION_MAX {
        return None;
    }
    Some(AutomationUpdate {
        name,
        description: (!description.is_empty()).then_some(description),
        schedule,
        model: field(fields, "model"),
        reasoning_effort: field(fields, "reasoning_effort"),
        prompt,
        working_directory: field(fields, "working_directory"),
    })
}

/// The edit form's errors as it shows them (`detail.rs` `render_edit`):
/// "Enter a name", the schedule's input error once something's typed that
/// doesn't read, the description's cap.
fn edit_errors(fields: &Json) -> Json {
    let schedule = fields["schedule"].as_str().unwrap_or_default();
    json!({
        "name": text(fields, "name").is_empty().then_some("Enter a name"),
        "schedule": (!schedule.trim().is_empty() && schedule::preview(schedule).is_none()).then_some(schedule::INPUT_ERROR),
        "description": (text(fields, "description").chars().count() > DESCRIPTION_MAX).then_some("Description must be 1024 characters or fewer."),
    })
}

/// Why Save was refused: the form's first error, else what's missing.
fn edit_refused(fields: &Json) -> String {
    let errors = edit_errors(fields);
    ["name", "schedule", "description"]
        .iter()
        .find_map(|k| errors[k].as_str().map(str::to_string))
        .unwrap_or_else(|| {
            if schedule::to_cron(fields["schedule"].as_str().unwrap_or_default()).is_none() {
                schedule::INPUT_ERROR.into()
            } else {
                "Describe what Droid should do".into()
            }
        })
}

/// The edit form as it's typed: its errors, the schedule's line under the
/// input, whether Save would send (`ready`), and whether a field differs
/// from what the form opened with (`changed`; `initial`, the same fields:
/// "No changes have been made" keeps Save off until one does, `page.rs`
/// `edit_changed`).
fn check_edit(fields: &Json, initial: &Json) -> Json {
    json!({
        "errors": edit_errors(fields),
        "preview": schedule::preview(fields["schedule"].as_str().unwrap_or_default()),
        "ready": edit_update(fields).is_some(),
        "changed": initial.is_object() && edit_changed(fields, initial),
    })
}

/// Whether the form's fields differ from `initial`'s, each trimmed, blank
/// as none (`page.rs` `edit_changed`).
fn edit_changed(now: &Json, was: &Json) -> bool {
    ["name", "schedule", "prompt", "description", "working_directory", "model", "reasoning_effort"].iter().any(|k| field(now, k) != field(was, k))
}

/// The wizard's steps, in order (`page.rs` `Step::ALL`).
const STEPS: [&str; 5] = ["name", "schedule", "where", "instructions", "additional"];

/// Each wizard step's error, or none when it's complete (`page.rs`
/// `step_error`, Factory's `Ou`): Name, Schedule, Where it runs,
/// Instructions, Additional settings.
fn setup_errors(fields: &Json) -> Json {
    let name = if text(fields, "name").is_empty() {
        Some("Add a name")
    } else if text(fields, "description").chars().count() > DESCRIPTION_MAX {
        Some("Description must be 1024 characters or fewer.")
    } else {
        None
    };
    json!({
        "name": name,
        "schedule": schedule::to_cron(fields["schedule"].as_str().unwrap_or_default()).is_none().then_some("Set a valid schedule or remove the schedule trigger"),
        "where": null,
        "instructions": text(fields, "prompt").is_empty().then_some("Describe what Droid should do"),
        "additional": null,
    })
}

/// What Create with session sends (`page.rs` `create_with_session`: the
/// harness's `AutomationSetup`, camelCase on the wire), with the
/// automation's new id; a template's id unless it's the custom one.
fn setup(fields: &Json, automation_id: &str) -> Json {
    let template = field(fields, "template").filter(|t| t != templates::CUSTOM_SCHEDULED.id);
    json!({
        "automationId": automation_id,
        "name": text(fields, "name"),
        "description": field(fields, "description"),
        "schedule": schedule::to_cron(fields["schedule"].as_str().unwrap_or_default()).unwrap_or_default(),
        "prompt": text(fields, "prompt"),
        "model": field(fields, "model"),
        "reasoningEffort": field(fields, "reasoning_effort"),
        "workingDirectory": field(fields, "working_directory"),
        "visualDescription": field(fields, "visualization"),
        "memoryStrategy": field(fields, "memory"),
        "templateId": template,
    })
}

/// The schedule input as it's typed: its cron (none while it doesn't
/// read), whether it may be saved as it is (empty or reading, `Twd`), the
/// line under it, its error, and its placeholder.
fn schedule_rule(input: &str) -> Json {
    let preview = schedule::preview(input);
    json!({
        "cron": schedule::to_cron(input),
        "valid": schedule::is_valid_input(input),
        "preview": preview,
        "error": (!input.trim().is_empty() && preview.is_none()).then_some(schedule::INPUT_ERROR),
        "placeholder": schedule::INPUT_PLACEHOLDER,
    })
}

fn schedule_label(cron: Option<&str>) -> Json {
    let (label, raw) = schedule_label_of(cron.map(str::trim).filter(|c| !c.is_empty()));
    json!({ "label": label, "raw": raw })
}

/// The gallery's sections as the search leaves them (`templates::matches`).
fn templates_rule(query: &str) -> Json {
    let card = |t: &templates::Template| {
        json!({
            "id": t.id,
            "name": t.name,
            "description": t.description,
            "wizard_title": t.wizard_title,
            "schedule": t.schedule,
            "schedule_label": t.schedule.map(|c| schedule::label(c).0),
            "prompt": t.prompt,
            "memory_strategy": t.memory_strategy,
        })
    };
    let kept = |list: &[templates::Template]| list.iter().filter(|t| templates::matches(t, query)).map(card).collect::<Vec<_>>();
    json!({ "use_cases": kept(&templates::USE_CASES), "from_scratch": kept(&templates::FROM_SCRATCH) })
}

/// The welcome's three cards: each title, its body as runs of text (a
/// `<term>` span emphasised), and its eyebrow.
fn welcome_rule() -> Json {
    let cards: Vec<Json> = welcome::cards()
        .iter()
        .enumerate()
        .map(|(step, card)| {
            let runs: Vec<Json> = welcome::runs(&card.body).into_iter().map(|(text, term)| json!({ "text": text, "term": term })).collect();
            json!({ "title": card.title, "runs": runs, "eyebrow": welcome::eyebrow(step) })
        })
        .collect();
    json!({ "cards": cards })
}

/// Create with Droid's draft for the new chat's composer (`dialogs.rs`
/// `create_with_droid_draft`, Factory's `v6d`), none without a description
/// (Continue in chat stays off), and its examples (`iSd`).
fn draft_rule(asked: &Json) -> Json {
    let (name, description) = (text(asked, "name"), text(asked, "description"));
    json!({
        "draft": (!description.is_empty()).then(|| create_with_droid_draft(&name, &description)),
        "suggestions": SUGGESTIONS,
    })
}

// (Copied from crates/ui/src/automations/dialogs.rs, whose other parts draw.)
/// Create with Droid's examples (`iSd`, `constants.createWithDroidSuggestions`).
const SUGGESTIONS: [&str; 3] = [
    "Every weekday at 9am, summarize the pull requests merged yesterday and post the digest to #eng-updates.",
    "When Sentry reports a new error, find the likely cause and open a draft pull request with a fix.",
    "Every Monday, check our dependencies for security advisories and open pull requests to upgrade the affected ones.",
];

/// The new session's draft (`v6d`, `constants.createWithDroidPrompt`),
/// without Factory's "with Factory" (no Factory account here: the user's
/// decision 2026-11-15, deviation 122).
fn create_with_droid_draft(name: &str, description: &str) -> String {
    let opening = if name.is_empty() {
        "Create an automation.".to_owned()
    } else {
        format!("Create an automation named \"{name}\".")
    };
    [
        opening,
        format!("What it should do: {description}"),
        "Before you create it, ask me for anything you still need, including what should trigger it: a schedule runs the prompt on a cadence, and a webhook runs it whenever an external service POSTs to a receiver URL that is minted for the automation.".to_owned(),
    ]
    .join("\n\n")
}

// ---------------------------------------------------------------------------
// The chat a prepared run opens in
// ---------------------------------------------------------------------------

/// The calls that open `spec` (what `PrepareAutomation*` answered) as chat
/// `chat` on this device `host`, as `automation_run.rs` `open_spec` opens
/// it: made with Droid at High autonomy (full access) on the automation's
/// model, carrying its session's launch fields (`droidSession`), renamed to
/// its title, then sent its prompt (message `message`).
pub fn open_calls(spec: &AutomationRunSpec, host: &str, chat: &str, message: &str) -> [(&'static str, Json); 3] {
    use zeron_proto::{AccessMode, ChatConfig, HarnessId, RunRequest, SandboxLevel};
    let mut model_options = serde_json::Map::new();
    model_options.insert(zeron_proto::mission::DROID_SESSION_OPTION.into(), spec.session.clone());
    let config = ChatConfig {
        harness: HarnessId::Droid,
        model: spec.model.clone(),
        reasoning: None,
        model_options,
        sandbox: SandboxLevel::WorkspaceWrite,
        access: AccessMode::FullAccess,
        plan: false,
    };
    let request = RunRequest {
        mcp: None,
        extra_mcp: Vec::new(),
        prompt: spec.prompt.clone(),
        harness: Some(HarnessId::Droid),
        model: config.model.clone(),
        reasoning: None,
        model_options: config.model_options.clone(),
        cwd: spec.cwd.clone(),
        sandbox: config.sandbox,
        auto_approve: false,
        access: config.access,
        plan: false,
        resume: None,
        attachments: Vec::new(),
        worktree: None,
        env: Default::default(),
        code_mode: false,
        zeron_mcp_only: false,
        system_instructions: None,
        disable_native_subagents: false,
    };
    let config_json = serde_json::to_value(&config).unwrap_or(Json::Null);
    let request = serde_json::to_value(&request).unwrap_or(Json::Null);
    [
        (MUTATE, json!({ "op": "createChat", "chatId": chat, "deviceId": host, "cwd": spec.cwd, "config": config_json })),
        (MUTATE, json!({ "op": "renameChat", "chatId": chat, "title": spec.title })),
        (QUEUE_COMMAND, json!({ "chatId": chat, "command": { "kind": "run", "messageId": message, "request": request } })),
    ]
}

/// Mission mode's value of `missionMode` (`zeron_proto::mission::mission_mode`).
pub const MISSION_ON: &str = "on";

/// What a session opened in a new chat is to the chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bound {
    /// A run's session (or a setup's): bound as it is
    /// (`BIND_DROID_SESSION`), as the GPUI shell's `open_droid_search_hit`.
    Run,
    /// A workstream's lead with no chat yet: the chat a Missions 2.0 lead
    /// (`missionMode` "v2", "a Missions 2.0 lead comes back as one"), then
    /// resumed on the session (`RESUME_MISSION`), as the GPUI shell's
    /// `resume_mission` (crates/ui/src/shell.rs 12817-12825, 12862-12872).
    Lead,
    /// A mission (Droid 1.0) with no chat yet, from the Missions page: a
    /// chat in Mission mode (`missionMode` "on"), resumed on its
    /// orchestrator's session (`RESUME_MISSION`), as the GPUI shell's
    /// `resume_mission` for a 1.0 mission (shell.rs 12790-12885); Factory's
    /// row opens the session's own page (`G` R:918270).
    Mission,
}

/// The calls that open Droid session `session` (in folder `cwd`) as new
/// chat `chat`, as the GPUI shell's `open_droid_search_hit` (a run's) and
/// `resume_mission` (a lead's, `bound`) do: a Droid chat in that folder, in
/// project space `space` if one is there, else on this device `host`;
/// bound to the session; named `title`, if it has one. (No model: the
/// session's own, as Droid resumes it. The access a new chat has by
/// default, full, as zgx's composer starts one, `chat_new_defaults`.)
pub fn session_calls(bound: Bound, session: &str, title: Option<&str>, cwd: &str, chat: &str, host: &str, space: Option<&str>) -> Vec<(&'static str, Json)> {
    use zeron_proto::{AccessMode, ChatConfig, HarnessId, SandboxLevel};
    let mut model_options = serde_json::Map::new();
    match bound {
        Bound::Lead => {
            model_options.insert(zeron_proto::mission::MISSION_MODE_OPTION.into(), json!(zeron_proto::mission::MISSION_V2));
        }
        Bound::Mission => {
            model_options.insert(zeron_proto::mission::MISSION_MODE_OPTION.into(), json!(MISSION_ON));
        }
        Bound::Run => {}
    }
    let config = ChatConfig {
        harness: HarnessId::Droid,
        model: None,
        reasoning: None,
        model_options,
        sandbox: SandboxLevel::WorkspaceWrite,
        access: AccessMode::default(),
        plan: false,
    };
    let mut create = json!({ "op": "createChat", "chatId": chat, "cwd": cwd, "config": serde_json::to_value(&config).unwrap_or(Json::Null) });
    match space {
        Some(space) => create["spaceId"] = json!(space),
        None => create["deviceId"] = json!(host),
    }
    let bind = match bound {
        Bound::Run => BIND_DROID_SESSION,
        Bound::Lead | Bound::Mission => RESUME_MISSION,
    };
    let mut calls = vec![(MUTATE, create), (bind, json!({ "chatId": chat, "sessionId": session, "cwd": cwd }))];
    if let Some(title) = title {
        calls.push((MUTATE, json!({ "op": "renameChat", "chatId": chat, "title": title })));
    }
    calls
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn droid_s_placeholder_page_is_no_page_yet() {
        // As Droid writes it (automation-loader.ts 446-457), any title.
        let placeholder = "<!DOCTYPE html>\n<html>\n<head>\n  <meta charset=\"utf-8\">\n  <title>Nightly</title>\n</head>\n<body>\n  <p>No visual output yet. Run the automation to generate output.</p>\n</body>\n</html>";
        assert_eq!(visual(json!({ "exists": true, "content": placeholder })), json!({ "exists": false, "content": null }));
        // A page a run drew, even one that says the same and more, comes as it is.
        let drawn = "<html><body><p>No visual output yet. Run the automation to generate output.</p><table></table></body></html>";
        assert_eq!(visual(json!({ "exists": true, "content": drawn })), json!({ "exists": true, "content": drawn }));
        assert_eq!(visual(json!({ "exists": true, "content": "<html><body><h1>PRs</h1></body></html>" }))["exists"], true);
        assert_eq!(visual(json!({ "exists": false })), json!({ "exists": false }));
    }

    #[test]
    fn a_run_s_session_opens_as_the_gpui_shell_opens_it() {
        let calls = session_calls(Bound::Run, "s-1", Some("[Automation] Nightly"), "C:/work", "chat-1", "dev-1", None);
        let methods: Vec<&str> = calls.iter().map(|(m, _)| *m).collect();
        assert_eq!(methods, [MUTATE, BIND_DROID_SESSION, MUTATE]);
        let create = &calls[0].1;
        assert_eq!((&create["op"], &create["chatId"], &create["deviceId"], &create["cwd"]), (&json!("createChat"), &json!("chat-1"), &json!("dev-1"), &json!("C:/work")));
        assert_eq!((&create["config"]["harness"], &create["config"]["model"]), (&json!("acp.daemon-droid"), &Json::Null));
        assert_eq!(calls[1].1, json!({ "chatId": "chat-1", "sessionId": "s-1", "cwd": "C:/work" }));
        assert_eq!(calls[2].1, json!({ "op": "renameChat", "chatId": "chat-1", "title": "[Automation] Nightly" }));
        // In the project whose space is that folder; no title, no rename.
        let placed = session_calls(Bound::Run, "s-1", None, "C:/work", "chat-1", "dev-1", Some("space-9"));
        assert_eq!((placed.len(), &placed[0].1["spaceId"], &placed[0].1["deviceId"]), (2, &json!("space-9"), &Json::Null));
        assert_eq!(create["config"]["modelOptions"], json!({}), "a run's chat is no lead");
    }

    #[test]
    fn a_lead_with_no_chat_resumes_as_the_gpui_shell_resumes_it() {
        let calls = session_calls(Bound::Lead, "lead-1", Some("Ship the parser"), "C:/work", "chat-1", "dev-1", Some("space-9"));
        let methods: Vec<&str> = calls.iter().map(|(m, _)| *m).collect();
        assert_eq!(methods, [MUTATE, RESUME_MISSION, MUTATE], "made, resumed (not bound), renamed");
        let create = &calls[0].1;
        assert_eq!((&create["op"], &create["spaceId"], &create["deviceId"], &create["cwd"]), (&json!("createChat"), &json!("space-9"), &Json::Null, &json!("C:/work")));
        // A Missions 2.0 lead comes back as one; Droid's own model; full access.
        let config = &create["config"];
        assert_eq!((&config["harness"], &config["modelOptions"], &config["model"]), (&json!("acp.daemon-droid"), &json!({ "missionMode": "v2" }), &Json::Null));
        // (Full access is left off the wire: absent reads as full, entities.rs `ChatConfig.access`.)
        assert_eq!(config["access"], Json::Null);
        assert_eq!(calls[1].1, json!({ "chatId": "chat-1", "sessionId": "lead-1", "cwd": "C:/work" }));
        assert_eq!(calls[2].1, json!({ "op": "renameChat", "chatId": "chat-1", "title": "Ship the parser" }));
        // No space at that folder: on the device; no title: no rename.
        let bare = session_calls(Bound::Lead, "lead-1", None, "C:/work", "chat-1", "dev-1", None);
        assert_eq!((bare.len(), &bare[0].1["deviceId"], &bare[0].1["spaceId"]), (2, &json!("dev-1"), &Json::Null));
    }

    type Plain = Automations<()>;

    /// One read of `list`, started and landed with `answer`.
    fn read(list: &mut Plain, answer: Result<Json, String>) -> Landed {
        let ticket = list.read_wanted().expect("no read on its way");
        list.read_answered(ticket, answer)
    }

    fn asked(op: &str, extra: Json) -> Json {
        let mut a = json!({ "op": op });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            a[k] = v;
        }
        a
    }

    fn engine(op: &str, extra: Json) -> (&'static str, Json, Answer) {
        match call(op, &asked(op, extra)).expect("an automation op").expect("allowed") {
            Asked::Engine { method, params, answer } => (method, params, answer),
            other => panic!("{op}: {other:?}"),
        }
    }

    fn local(op: &str, extra: Json) -> Json {
        match call(op, &asked(op, extra)).expect("an automation op").expect("answered") {
            Asked::Local(v) => v,
            other => panic!("{op}: {other:?}"),
        }
    }

    #[test]
    fn each_op_asks_the_method_and_params_the_gpui_app_does() {
        let id = json!({ "id": "nightly" });
        assert_eq!(engine("automation_history", id.clone()), (HISTORY, json!({ "id": "nightly", "limit": 200, "offset": 0 }), Answer::History("nightly".into())));
        assert_eq!(engine("automation_events", json!({ "id": "nightly", "page": 2 })), (HISTORY, json!({ "id": "nightly", "limit": 10, "offset": 20 }), Answer::Events(2)));
        assert_eq!(engine("automation_visual", id.clone()), (VISUAL, json!({ "id": "nightly" }), Answer::Visual));
        assert_eq!(engine("automation_visual", json!({ "id": "nightly", "session": "s-1" })).1, json!({ "id": "nightly", "sessionId": "s-1" }));
        for (op, action) in [("automation_pause", "pause"), ("automation_resume", "resume"), ("automation_delete", "delete")] {
            assert_eq!(engine(op, id.clone()), (ACTION, json!({ "id": "nightly", "action": action }), Answer::Done { failed: None }), "{op}");
        }
        // Run now, Create with session, Review & Improve: a chat opened from
        // what the engine prepares.
        let open = |op: &str, extra: Json| match call(op, &asked(op, extra)).unwrap().unwrap() {
            Asked::Open { method, params, failed } => (method, params, failed),
            other => panic!("{other:?}"),
        };
        assert_eq!(open("automation_run", id.clone()), (PREPARE_RUN, json!({ "id": "nightly" }), "Failed to run automation"));
        assert_eq!(open("automation_review", id.clone()).1, json!({ "id": "nightly" }));
        assert_eq!(open("automation_review", json!({ "id": "nightly", "focus": "  fewer false positives " })).1, json!({ "id": "nightly", "focus": "fewer false positives" }));
        // An op needing an automation, without one.
        assert_eq!(call("automation_pause", &asked("automation_pause", json!({}))).unwrap(), Err("Which automation?".into()));
        assert!(call("missions", &json!({})).is_none(), "not an automation op");
    }

    #[test]
    fn save_sends_the_edit_form_s_update_and_refuses_one_that_doesn_t_read() {
        let update = json!({
            "name": "  Nightly ", "schedule": "every weekday at 6am UTC", "prompt": " Go ",
            "description": "", "model": "custom:m", "reasoning_effort": null, "working_directory": " ~/code ",
        });
        let (method, params, answer) = engine("automation_edit", json!({ "id": "nightly", "update": update }));
        assert_eq!((method, answer), (UPDATE, Answer::Done { failed: Some("Failed to save automation") }));
        assert_eq!(params, json!({ "id": "nightly", "update": {
            "name": "Nightly", "schedule": "0 6 * * 1-5", "model": "custom:m", "prompt": "Go", "workingDirectory": "~/code",
        } }));
        let refused = |update: Json| call("automation_edit", &json!({ "op": "automation_edit", "id": "n", "update": update })).unwrap().unwrap_err();
        assert_eq!(refused(json!({ "name": " ", "schedule": "daily", "prompt": "Go" })), "Enter a name");
        assert_eq!(refused(json!({ "name": "N", "schedule": "whenever", "prompt": "Go" })), schedule::INPUT_ERROR);
        assert_eq!(refused(json!({ "name": "N", "schedule": "", "prompt": "Go" })), schedule::INPUT_ERROR);
        assert_eq!(refused(json!({ "name": "N", "schedule": "daily", "prompt": "" })), "Describe what Droid should do");
        // As it's typed.
        let check = local("automation_check_edit", json!({ "update": { "name": "", "schedule": "every monday at 9am", "prompt": "Go" } }));
        assert_eq!(check["errors"], json!({ "name": "Enter a name", "schedule": null, "description": null }));
        assert!(check["preview"].as_str().is_some_and(|p| p.starts_with("Runs every Monday")), "{check}");
        assert_eq!(check["ready"], false);
        assert_eq!(check["changed"], false, "no initial: nothing to differ from");
        // Save stays off until a field differs from what the form opened with.
        let initial = json!({ "name": "Nightly", "schedule": "0 6 * * 1-5", "prompt": "Go", "description": null, "model": null });
        let same = json!({ "name": " Nightly ", "schedule": "0 6 * * 1-5", "prompt": "Go", "description": "", "model": "" });
        assert_eq!(local("automation_check_edit", json!({ "update": same, "initial": initial }))["changed"], false);
        let moved = json!({ "name": "Nightly", "schedule": "0 7 * * 1-5", "prompt": "Go" });
        assert_eq!(local("automation_check_edit", json!({ "update": moved, "initial": initial }))["changed"], true);
        let model = json!({ "name": "Nightly", "schedule": "0 6 * * 1-5", "prompt": "Go", "model": "custom:m" });
        assert_eq!(local("automation_check_edit", json!({ "update": model, "initial": initial }))["changed"], true);
    }

    #[test]
    fn create_with_session_sends_the_wizard_s_setup_once_every_step_reads() {
        let errors = local("automation_check_setup", json!({ "setup": { "name": "", "schedule": "nonsense" } }))["errors"].clone();
        assert_eq!(errors, json!({
            "name": "Add a name",
            "schedule": "Set a valid schedule or remove the schedule trigger",
            "where": null,
            "instructions": "Describe what Droid should do",
            "additional": null,
        }));
        assert_eq!(call("automation_setup", &json!({ "op": "automation_setup", "setup": { "name": "N" } })).unwrap().unwrap_err(), "Set a valid schedule or remove the schedule trigger");
        let fields = json!({ "name": "Code Health", "schedule": "0 6 * * 1-5", "prompt": "Fix one thing", "template": "code-health", "memory": "Keep notes", "visualization": "" });
        let Asked::Open { method, params, failed } = call("automation_setup", &json!({ "op": "automation_setup", "setup": fields })).unwrap().unwrap() else { panic!() };
        assert_eq!((method, failed), (PREPARE_SETUP, "Failed to create automation"));
        let setup = &params["setup"];
        assert_eq!(setup["automationId"].as_str().map(str::len), Some(36), "a new id: {setup}");
        assert_eq!((&setup["name"], &setup["schedule"], &setup["templateId"]), (&json!("Code Health"), &json!("0 6 * * 1-5"), &json!("code-health")));
        assert_eq!((&setup["memoryStrategy"], &setup["visualDescription"]), (&json!("Keep notes"), &Json::Null));
        // The custom template is no template.
        assert_eq!(super::setup(&json!({ "template": "scheduled" }), "x")["templateId"], Json::Null);
    }

    #[test]
    fn the_rules_are_answered_here() {
        let typed = local("schedule", json!({ "text": "every Monday at 9am PST" }));
        assert_eq!(typed["cron"], "0 17 * * 1");
        assert_eq!(typed["valid"], true);
        assert_eq!(typed["error"], Json::Null);
        assert!(typed["preview"].as_str().is_some_and(|p| p.contains("9:00 AM PST")), "{typed}");
        let bad = local("schedule", json!({ "text": "whenever" }));
        assert_eq!((&bad["cron"], &bad["valid"], &bad["error"]), (&Json::Null, &json!(false), &json!(schedule::INPUT_ERROR)));
        assert_eq!(local("schedule", json!({ "text": "" }))["valid"], true, "empty is valid input");
        assert_eq!(local("schedule_label", json!({ "cron": "0 6 * * 1-5" })), json!({ "label": "Weekdays at 6am UTC", "raw": false }));
        assert_eq!(local("schedule_label", json!({})), json!({ "label": "Not configured", "raw": false }));
        let all = local("automation_templates", json!({}));
        assert_eq!((all["use_cases"][0]["id"].as_str(), all["from_scratch"][0]["id"].as_str()), (Some("code-health"), Some("scheduled")));
        assert_eq!(all["use_cases"][0]["schedule_label"], "Weekdays at 6am UTC");
        let none = local("automation_templates", json!({ "query": "zzz" }));
        assert_eq!((none["use_cases"].as_array().map(Vec::len), none["from_scratch"].as_array().map(Vec::len)), (Some(0), Some(0)));
        let welcome = local("automation_welcome", json!({}));
        assert_eq!(welcome["cards"][1]["runs"][1], json!({ "text": "schedule", "term": true }));
        assert_eq!(welcome["cards"][2]["eyebrow"], "Automations · Welcome · 3 of 3");
        let draft = local("automation_draft", json!({ "name": "Digest", "description": "Summarize PRs" }));
        assert!(draft["draft"].as_str().is_some_and(|d| d.starts_with("Create an automation named \"Digest\".\n\nWhat it should do: Summarize PRs")), "{draft}");
        assert_eq!(local("automation_draft", json!({ "name": "Digest" }))["draft"], Json::Null);
        let unnamed = local("automation_draft", json!({ "description": "Summarize PRs" }));
        assert!(unnamed["draft"].as_str().is_some_and(|d| d.starts_with("Create an automation.\n\n")), "{unnamed}");
        assert_eq!(draft["suggestions"].as_array().map(Vec::len), Some(3));
    }

    fn listed() -> Json {
        json!({
            "automations": [
                { "id": "nightly", "name": "nightly", "path": "/a/nightly", "paused": true, "schedule": "0 6 * * 1-5" },
                { "id": "broken", "name": "Broken", "path": "/a/broken", "lastRunAt": "2026-11-04T04:06:00Z",
                  "latestRun": { "runId": "r1", "status": "failure", "startedAt": "2026-11-05T04:06:00Z" } },
                { "id": "lead-poll", "name": "Lead poll", "path": "/a/p", "targetSessionId": "lead-1", "schedule": "nonsense here" },
            ],
            "pendingSetups": [{ "automationUuid": "u-2", "sessionId": "s-2", "state": "needs_input" }],
        })
    }

    #[test]
    fn the_list_publishes_rows_ready_to_draw() {
        let mut list = Plain::default();
        assert_eq!(list.published(), Json::Null, "nothing read yet");
        assert_eq!(read(&mut list, Ok(listed())), Landed::Done { again: false });
        let published = list.published();
        assert_eq!(published["failed"], Json::Null);
        let rows = published["rows"].as_array().unwrap();
        let ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["u-2", "broken", "lead-poll", "nightly"], "the setup first, then by name");
        // A pending setup.
        let setup = &rows[0];
        assert_eq!((&setup["name"], &setup["status"], &setup["chip_label"], &setup["spinner"]), (&json!("Setting up…"), &json!("creating"), &json!("Creating"), &json!(true)));
        assert_eq!(setup["pending"], json!({ "session": "s-2", "waiting_for_input": true, "failed": false }));
        assert_eq!(setup["actions_unavailable"], SETUP_PENDING);
        assert_eq!(setup["description"], model::SETUP_IN_PROGRESS);
        // A failed last run.
        let broken = &rows[1];
        assert_eq!((&broken["status"], &broken["status_label"], &broken["tone"], &broken["chip_label"]), (&json!("failed"), &json!("Failed"), &json!("error"), &json!("Active")));
        assert_eq!(broken["last_run_label"], "Nov 5, 2026 · 04:06Z");
        assert_eq!(broken["schedule_label"], "Not configured");
        assert_eq!((&broken["trigger_label"], &broken["runs_on"], &broken["run_now_unavailable"]), (&json!("Scheduled"), &json!("This machine"), &Json::Null));
        // Delivered into a session: Run now off; a schedule that doesn't read, raw.
        let poll = &rows[2];
        assert_eq!(poll["run_now_unavailable"], "Manual runs can't be delivered into the workstream session yet");
        assert_eq!((&poll["schedule_label"], &poll["schedule_raw"]), (&json!("nonsense here (UTC)"), &json!(true)));
        // A paused one.
        let paused = &rows[3];
        assert_eq!((&paused["status"], &paused["tone"], &paused["chip"], &paused["pane_status_label"], &paused["paused"]), (&json!("paused"), &json!("neutral"), &json!("paused"), &json!("Paused"), &json!(true)));
        assert_eq!((&paused["schedule_label"], &paused["last_run_label"], &paused["tooltip"]), (&json!("Weekdays at 6am UTC"), &json!("Never"), &json!("Paused")));
        // Resuming: its dot spins, its tooltip says so.
        list.set_pausing("nightly", Some(false));
        let resuming = &list.published()["rows"][3];
        assert_eq!((&resuming["tooltip"], &resuming["spinner"], &resuming["pausing"]), (&json!("Resuming…"), &json!(true), &json!(false)));
        list.set_pausing("nightly", None);
        assert_eq!(list.published()["rows"][3]["spinner"], false);
        // A failed read (nothing showing the list: no tries again): the
        // rows as last listed stay, and why it failed (Factory's query keeps
        // its data); the next read that answers clears it.
        let rows_before = list.published()["rows"].clone();
        assert_eq!(read(&mut list, Err("offline".into())), Landed::Done { again: false });
        assert_eq!(list.published(), json!({ "rows": rows_before, "failed": "offline" }));
        read(&mut list, Ok(listed()));
        assert_eq!(list.published()["failed"], Json::Null);
        // Failed with nothing ever listed: no rows, and why.
        let mut empty = Plain::default();
        read(&mut empty, Err("offline".into()));
        assert_eq!(empty.published(), json!({ "rows": [], "failed": "offline" }));
    }

    #[test]
    fn a_read_on_its_way_never_holds_the_list_back_for_good() {
        let mut list = Plain::default();
        list.watching.insert("droid".into());
        let first = list.read_wanted().unwrap();
        // Wanted meanwhile: one more after it, and only one.
        assert_eq!((list.read_wanted(), list.read_wanted()), (None, None));
        // It never answers: `READ_BOUND` lands it as failed, and it's tried
        // again as Factory's query is (1 s, 2 s, 4 s), nothing published meanwhile.
        let Landed::Retry { ticket: second, after } = list.read_answered(first, Err("no answer".into())) else { panic!("tried again") };
        assert_eq!((after, list.published()), (Duration::from_secs(1), Json::Null), "still the skeleton");
        // Its answer coming after all, too late: dropped.
        assert_eq!(list.read_answered(first, Ok(listed())), Landed::Stale);
        let Landed::Retry { ticket: third, after } = list.read_answered(second, Err("no answer".into())) else { panic!() };
        assert_eq!(after, Duration::from_secs(2));
        let Landed::Retry { ticket: fourth, after } = list.read_answered(third, Err("no answer".into())) else { panic!() };
        assert_eq!(after, Duration::from_secs(4));
        // Out of tries: the failure is published, and the next read goes.
        assert_eq!(list.read_answered(fourth, Err("no answer".into())), Landed::Done { again: false });
        assert_eq!(list.published(), json!({ "rows": [], "failed": "no answer" }));
        let fifth = list.read_wanted().expect("a later read isn't held back");
        assert_eq!(list.read_answered(fifth, Ok(listed())), Landed::Done { again: false });
        assert_eq!(list.published()["rows"].as_array().map(Vec::len), Some(4));
        // A read wanted while one is on its way is read after it.
        let sixth = list.read_wanted().unwrap();
        assert_eq!(list.read_wanted(), None);
        assert_eq!(list.read_answered(sixth, Ok(listed())), Landed::Done { again: true });
        // Factory's delays, capped at 30 s.
        assert_eq!([0, 1, 2, 4, 5, 9].map(retry_delay), [1, 2, 4, 16, 30, 30].map(Duration::from_secs));
    }

    #[test]
    fn the_row_menu_s_guards_hold() {
        let mut list = Plain::default();
        let ask = |op: &str, id: &str| json!({ "op": op, "id": id });
        assert_eq!(list.guard(&ask("automation_run", "lead-poll")), Ok(()), "nothing listed: Droid answers");
        read(&mut list, Ok(listed()));
        assert_eq!(list.guard(&ask("automation_run", "lead-poll")), Err("Manual runs can't be delivered into the workstream session yet".into()));
        assert_eq!(list.guard(&ask("automation_pause", "lead-poll")), Ok(()));
        for op in ["automation_run", "automation_pause", "automation_edit", "automation_review"] {
            assert_eq!(list.guard(&ask(op, "u-2")), Err(SETUP_PENDING.into()), "{op}");
        }
        assert_eq!(list.guard(&ask("automation_delete", "u-2")), Ok(()), "Delete stays on");
        assert_eq!(list.guard(&ask("automation_run", "unknown")), Ok(()));
        assert_eq!(list.listing("broken").and_then(|l| l.last_run_at.as_deref()), Some("2026-11-04T04:06:00Z"));
        assert_eq!(pausing(&ask("automation_pause", "x")), Some(("x".into(), true)));
        assert_eq!(pausing(&ask("automation_resume", "x")), Some(("x".into(), false)));
        assert_eq!(pausing(&ask("automation_delete", "x")), None);
    }

    #[test]
    fn a_list_shows_what_its_search_filters_and_page_leave() {
        let mut list = Plain::default();
        let shown = |list: &Plain, asked: Json| list.filtered(&asked);
        assert_eq!(shown(&list, json!({}))["ids"], json!([]), "nothing read yet");
        read(&mut list, Ok(listed()));
        let all = shown(&list, json!({ "trigger": "all" }));
        assert_eq!(all["ids"], json!(["u-2", "broken", "lead-poll", "nightly"]));
        assert_eq!((&all["summary"], &all["applied"], &all["page_count"]), (&json!("4 of 4"), &json!(0), &json!(1)));
        // Name, description, id, uuid and setup session, any case.
        assert_eq!(shown(&list, json!({ "query": " BROK" }))["ids"], json!(["broken"]));
        assert_eq!(shown(&list, json!({ "query": "s-2" }))["ids"], json!(["u-2"]));
        assert_eq!(shown(&list, json!({ "query": "zzz" }))["summary"], "0 of 0");
        // Scheduled admits every automation here; the filter counts as applied.
        let scheduled = shown(&list, json!({ "trigger": "scheduled" }));
        assert_eq!((scheduled["ids"].as_array().map(Vec::len), &scheduled["applied"]), (Some(4), &json!(1)));
        // A page at a time.
        let second = shown(&list, json!({ "page_size": 3, "page": 1 }));
        assert_eq!((&second["ids"], &second["summary"], &second["page_count"], &second["page"]), (&json!(["nightly"]), &json!("1 of 4"), &json!(2), &json!(1)));
        assert_eq!(shown(&list, json!({ "page_size": 3, "page": 9 }))["page"], 1, "past the end: the last page");
        // The Title sort: none is the list's own order; by name, any case,
        // either way; sorted before it's paged.
        assert_eq!(shown(&list, json!({ "sort": "none" }))["ids"], all["ids"]);
        assert_eq!(shown(&list, json!({ "sort": "asc" }))["ids"], json!(["broken", "lead-poll", "nightly", "u-2"]));
        assert_eq!(shown(&list, json!({ "sort": "desc" }))["ids"], json!(["u-2", "nightly", "lead-poll", "broken"]));
        assert_eq!(shown(&list, json!({ "sort": "asc", "page_size": 3, "page": 1 }))["ids"], json!(["u-2"]));
        let mut names = ["beta", "Alpha", "alpha", "9 runs", "10 runs", "Zed", "a b", "ab"];
        names.sort_by(|a, b| model::locale_compare(a, b));
        assert_eq!(names, ["10 runs", "9 runs", "a b", "ab", "alpha", "Alpha", "beta", "Zed"], "as `localeCompare` orders them");
        // The workstream tab: aimed at its sessions, Active / Paused.
        let mine = shown(&list, json!({ "sessions": ["lead-1", "agent-9"] }));
        assert_eq!((&mine["ids"], &mine["total"]), (&json!(["lead-poll"]), &json!(1)));
        assert_eq!(shown(&list, json!({ "sessions": ["lead-1"], "statuses": ["paused"] }))["ids"], json!([]));
        let paused = shown(&list, json!({ "statuses": ["paused"] }));
        assert_eq!((&paused["ids"], &paused["applied"]), (&json!(["nightly"]), &json!(1)));
        assert_eq!(shown(&list, json!({ "sessions": [] }))["total"], 0);
        // As an op: answered from the list, a session opened.
        assert_eq!(call("automation_filter", &asked("automation_filter", json!({ "query": "x" }))).unwrap(), Ok(Asked::Listed(asked("automation_filter", json!({ "query": "x" })))));
        assert_eq!(
            call("automation_open_session", &asked("automation_open_session", json!({ "session": " s-3 ", "title": "[Automation] Nightly" }))).unwrap(),
            Ok(Asked::Session { session: "s-3".into(), title: Some("[Automation] Nightly".into()) })
        );
        assert_eq!(call("automation_open_session", &asked("automation_open_session", json!({}))).unwrap(), Err("Which session?".into()));
        let refresh = call("automations_refresh", &asked("automations_refresh", json!({}))).unwrap().unwrap();
        assert!(refresh.acts(), "Refresh reads the list again");
    }

    #[test]
    fn the_history_reads_as_the_overview_and_dashboard_show_it() {
        let now: DateTime<Utc> = "2026-11-05T10:00:00Z".parse().unwrap();
        let answer = json!({ "totalCount": 3, "runs": [
            { "runId": "r3", "kind": "run", "status": "success", "startedAt": "2026-11-05T04:06:00Z", "durationMs": 42000, "sessionId": "s3" },
            { "runId": "r2", "kind": "run", "status": "failure", "startedAt": "2026-11-02T04:06:00Z", "durationMs": 18000, "errorMessage": "boom" },
            { "runId": "r1", "kind": "create", "status": "success", "startedAt": "2026-11-01T09:00:00Z" },
        ] });
        let shown = history(answer.clone(), Some("2026-11-01T00:00:00Z"), now).unwrap();
        assert_eq!((&shown["last_run_label"], &shown["success_rate_label"], &shown["success_rate_7d"]), (&json!("Nov 5, 2026 · 04:06Z"), &json!("67%"), &json!(67)));
        assert_eq!(shown["runs"][0]["outcome_label"], "Success");
        assert_eq!((&shown["runs"][1]["event_label"], &shown["runs"][1]["duration_label"], &shown["runs"][1]["error"]), (&json!("Run failed"), &json!("18s"), &json!("boom")));
        assert_eq!((&shown["runs"][2]["started_label"], &shown["runs"][2]["duration_label"]), (&json!("2026-11-01 09:00 (create)"), &json!("—")));
        assert_eq!(shown["recent"].as_array().map(Vec::len), Some(3));
        let stats = &shown["stats"];
        assert_eq!(stats["days"].as_array().map(Vec::len), Some(14));
        assert_eq!((&stats["runs"], &stats["failed"], &stats["success_rate_label"], &stats["average_duration_label"]), (&json!(2), &json!(1), &json!("50%"), &json!("30s")));
        assert_eq!((&stats["sample_label"], &stats["runs_label"]), (&json!("Based on the latest 2 runs"), &json!("RUNS (14D)")));
        let empty = history(json!({ "runs": [], "totalCount": 0 }), None, now).unwrap();
        assert_eq!((&empty["last_run_label"], &empty["success_rate_label"], &empty["stats"]["average_duration_label"]), (&json!("Never"), &json!("—"), &json!("—")));
        assert!(history(json!({ "nonsense": 1 }), None, now).is_err());
        let page = events(json!({ "totalCount": 18, "runs": answer["runs"] }), 1).unwrap();
        assert_eq!((&page["summary"], &page["page_label"], &page["has_next"]), (&json!("11-13 of 18"), &json!("Page 2"), &json!(false)));
        assert_eq!(events(json!({ "totalCount": 18, "runs": answer["runs"] }), 0).unwrap()["has_next"], true);
    }

    #[test]
    fn a_prepared_run_opens_as_the_gpui_app_opens_it() {
        let spec = AutomationRunSpec {
            title: "[Automation] Nightly".into(),
            prompt: "<system-reminder>…</system-reminder>\nGo".into(),
            cwd: "C:/work".into(),
            model: Some("custom:m".into()),
            session: json!({ "tags": [{ "name": "automation" }] }),
        };
        let [(m1, create), (m2, rename), (m3, run)] = open_calls(&spec, "dev-1", "chat-1", "msg-1");
        assert_eq!((m1, m2, m3), (MUTATE, MUTATE, QUEUE_COMMAND));
        assert_eq!((&create["op"], &create["chatId"], &create["deviceId"], &create["cwd"]), (&json!("createChat"), &json!("chat-1"), &json!("dev-1"), &json!("C:/work")));
        let config = &create["config"];
        assert_eq!((&config["harness"], &config["model"], &config["sandbox"]), (&json!("acp.daemon-droid"), &json!("custom:m"), &json!("workspace-write")));
        assert!(config.get("access").is_none(), "full access, the default on the wire: {config}");
        assert_eq!(config["modelOptions"]["droidSession"]["tags"][0]["name"], "automation");
        assert_eq!(rename, json!({ "op": "renameChat", "chatId": "chat-1", "title": "[Automation] Nightly" }));
        assert_eq!((&run["chatId"], &run["command"]["kind"], &run["command"]["messageId"]), (&json!("chat-1"), &json!("run"), &json!("msg-1")));
        let request = &run["command"]["request"];
        assert_eq!((&request["prompt"], &request["cwd"], &request["harness"]), (&json!(spec.prompt), &json!("C:/work"), &json!("acp.daemon-droid")));
        assert_eq!(request["modelOptions"]["droidSession"]["tags"][0]["name"], "automation");
    }
}
