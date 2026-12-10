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

    /// Cancel any in-flight read or pending retry sleep (e.g. last watcher
    /// left, or before starting a fresh read on reconnect).
    pub(super) fn cancel(&mut self) {
        self.on_way = None;
        self.failures = 0;
        self.again = false;
    }

    /// Cancel any pending retry sleep or in-flight read and immediately start
    /// a fresh ticket.
    pub(super) fn reconnect(&mut self) -> Option<u64> {
        self.cancel();
        Some(self.start())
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

    /// Whether try `ticket` is still the active read (false if cancelled or superseded).
    pub fn on_way(&self, ticket: u64) -> bool {
        self.reading.on_way(ticket)
    }

    /// Cancel any in-flight read or pending retry timer when no page watches.
    pub fn cancel(&mut self) {
        self.reading.cancel();
    }

    /// Engine reconnected: cancel any pending retry timer and start a fresh
    /// read immediately if at least one plugin watches.
    pub fn reconnect(&mut self) -> Option<u64> {
        if self.watching.is_empty() {
            return None;
        }
        self.reading.reconnect()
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
mod tests;
