//! A Ledger workstream's progress report while a plugin shows its Migration
//! tab (Factory's `Yau`, R:899429-899531, behind `mi && activeTabId ===
//! "progress"`, R:906816): which workstreams are shown, the report read from
//! their shared folders (shared_folder.rs, at the folder's own pace while
//! shown: `Wau` polls it every 15 s, `keepPolling`, R:899310, and not at all
//! once the tab is gone), each version parsed once, the last readable one
//! kept, and what's published for each: its state in `Yau`'s order and the
//! report's sections ready to draw (ledger.rs holds the rules).
//!
//! Pure state, unit-tested here; progress_bridge.rs spawns and publishes.

use std::collections::{BTreeSet, HashMap};
use std::hash::{Hash, Hasher};

use serde_json::{Value as Json, json};

use super::ledger::{self, Content, ContentInputs, Read};
use super::shared_folder::{Document, Folders, Listing, Pace};

/// The Ledger's reader of a shared folder (shared_folder.rs).
pub const READER: &str = "ledger";

/// What the Ledger reads of a folder whole: the report alone (the two
/// documents' chips need only the listing). (`Wau`'s `WXe` reads
/// `ledger/progress.json` by its path.)
pub fn report(d: &Document) -> bool {
    !d.file && d.path == ledger::PROGRESS_PATH
}

/// The live document at `path` in `space`'s listing (`WXe`'s by-path read,
/// a retired one not found).
fn live<'a>(folders: &'a Folders, space: &str, path: &str) -> Option<&'a Document> {
    folders.documents(space).iter().find(|d| d.path == path && !d.retired)
}

/// Each shown workstream's report, as read.
#[derive(Default)]
pub struct Reports {
    /// The workstreams (by their lead's session) whose Migration tab
    /// plugins show, and which plugins show each.
    pub showing: HashMap<String, BTreeSet<String>>,
    /// Per folder, the version parsed last (`Wau`'s query per id and
    /// version, `staleTime: Infinity`): its key and what it gave (none:
    /// unreadable).
    parsed: HashMap<String, ((String, String), Option<Read>)>,
    /// Per folder, the last readable report (`progressLastReadable`).
    last: HashMap<String, Read>,
    /// The 30-second clock runs (progress_bridge.rs).
    pub ticking: bool,
}

impl Reports {
    /// Plugin `plugin` showing workstream `workstream`'s tab, or no longer.
    pub fn show(&mut self, plugin: &str, workstream: &str, on: bool) {
        if on {
            self.showing.entry(workstream.to_string()).or_default().insert(plugin.to_string());
        } else if let Some(plugins) = self.showing.get_mut(workstream) {
            plugins.remove(plugin);
            if plugins.is_empty() {
                self.showing.remove(workstream);
            }
        }
    }

    /// The folders to read: each shown Ledger workstream's (its listing's
    /// `spaceId`), at the shown pace.
    pub fn wanted(&self, listing: Option<&Json>) -> HashMap<String, Pace> {
        let mut wanted = HashMap::new();
        for w in listing.and_then(Json::as_array).into_iter().flatten() {
            let (Some(lead), Some(space)) = (w["sessionId"].as_str(), w["spaceId"].as_str().filter(|s| !s.is_empty())) else { continue };
            if w["ledger"].as_bool() == Some(true) && self.showing.contains_key(lead) {
                wanted.insert(space.to_string(), Pace::Shown);
            }
        }
        wanted
    }

    /// Each wanted folder's report parsed, once per version, as its read
    /// has landed; a readable one kept as the last readable unless it's an
    /// older version of the same document (`bft`).
    pub fn sync(&mut self, folders: &Folders, wanted: &HashMap<String, Pace>) {
        for space in wanted.keys() {
            let Some(d) = live(folders, space, ledger::PROGRESS_PATH) else { continue };
            let key = (d.id.clone(), d.version.clone());
            if self.parsed.get(space).is_some_and(|(k, _)| *k == key) || !folders.settled(space, d) {
                continue;
            }
            let read = folders.text(space, d).and_then(ledger::parse_progress).map(|progress| Read {
                document_id: d.id.clone(),
                version: d.version.clone(),
                updated_at: d.updated_at.clone(),
                progress,
            });
            if let Some(read) = &read
                && ledger::replaces(read, self.last.get(space))
            {
                self.last.insert(space.clone(), read.clone());
            }
            self.parsed.insert(space.clone(), (key, read));
        }
    }

    /// What `Yau` shows for a workstream whose folder is `space` (none: not
    /// made yet).
    fn content<'a>(&'a self, folders: &Folders, space: Option<&str>) -> Content<'a> {
        // (No folder yet: Factory reads none, and on a deployment that can
        // host one, `bgn`'s `canHostSpace` (R:899213, the Prem host Daemon's
        // local folders stand for), waits: Loading, R:899472.)
        let Some(space) = space else { return Content::Loading };
        let listing = folders.listing(space);
        let Some(d) = live(folders, space, ledger::PROGRESS_PATH) else {
            // (No document is no report: the last readable isn't shown,
            // R:899378-899393.)
            return ledger::content(ContentInputs {
                read: None,
                listing_failed: listing == Listing::Failed,
                pending: listing == Listing::Waiting,
                unreadable: false,
            });
        };
        let current = self.parsed.get(space).filter(|((id, v), _)| *id == d.id && *v == d.version);
        let read = current
            .and_then(|(_, read)| read.as_ref())
            .or_else(|| self.last.get(space).filter(|last| last.document_id == d.id));
        ledger::content(ContentInputs {
            read,
            listing_failed: folders.failed(space, &d.id, &d.version),
            pending: current.is_none(),
            unreadable: current.is_some(),
        })
    }

    /// What's published for each shown Ledger workstream, by its lead's
    /// session, at `now` (the clock's, in the zone history times are read
    /// in): `{ state, key, working, documents, report? }` (progress_bridge.rs
    /// says what each holds).
    pub fn published<Tz: chrono::TimeZone>(
        &self,
        listing: Option<&Json>,
        folders: &Folders,
        live_status: &HashMap<String, &'static str>,
        now: &chrono::DateTime<Tz>,
    ) -> serde_json::Map<String, Json>
    where
        Tz::Offset: std::fmt::Display,
    {
        let mut out = serde_json::Map::new();
        for w in listing.and_then(Json::as_array).into_iter().flatten() {
            let Some(lead) = w["sessionId"].as_str().filter(|l| self.showing.contains_key(*l)) else { continue };
            if w["ledger"].as_bool() != Some(true) {
                continue;
            }
            let space = w["spaceId"].as_str().filter(|s| !s.is_empty());
            // (The roster, `Kau`'s join: each agent's name and whether it's
            // working, archived ones too; `isWorking`, the meter's tone: the
            // lead or any agent at work, R:906819.)
            let mut team: HashMap<&str, (String, bool)> = HashMap::new();
            for a in w["agents"].as_array().into_iter().flatten() {
                let Some(session) = a["sessionId"].as_str() else { continue };
                team.insert(session, (super::agent_name(a), super::agent_status(a, live_status) == "working"));
            }
            let working = live_status.get(lead) == Some(&"working") || team.values().any(|(_, w)| *w);
            let content = self.content(folders, space);
            let mut documents = Vec::new();
            for (kind, path) in [("promise", ledger::PROMISE_PATH), ("plan", ledger::PLAN_PATH)] {
                if space.is_some_and(|s| live(folders, s, path).is_some()) {
                    documents.push(chip(kind, path));
                }
            }
            let mut shown = json!({
                "state": content.key(),
                "working": working,
                "documents": documents,
            });
            if content == Content::Unreadable {
                shown["file"] = chip("report", ledger::PROGRESS_PATH);
            }
            if let Content::Ready(read) = content {
                shown["report"] = report_of(read, &team, now);
            }
            // (What the tab draws again on: everything but the clock's.)
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            let mut stable = shown.clone();
            if let Some(report) = stable.get_mut("report").and_then(Json::as_object_mut) {
                report.remove("updated");
            }
            stable.to_string().hash(&mut hasher);
            shown["key"] = json!(format!("{:x}", hasher.finish()));
            out.insert(lead.to_string(), shown);
        }
        out
    }
}

/// A document's chip (`PKe`): its path, its name and its extension apart.
fn chip(kind: &str, path: &str) -> Json {
    let (name, extension) = ledger::stem_and_extension(path);
    json!({ "kind": kind, "path": path, "name": name, "extension": extension })
}

/// The report's sections, ready to draw (`Kau`, `qsc`): prose already cut
/// down to what `K_e` lets through (`ledger::prose`), and the pull requests
/// it links to by link, with their names (`pull_requests`: the pills).
fn report_of<Tz: chrono::TimeZone>(read: &Read, team: &HashMap<&str, (String, bool)>, now: &chrono::DateTime<Tz>) -> Json
where
    Tz::Offset: std::fmt::Display,
{
    let p = &read.progress;
    let efforts: Vec<Json> = p
        .efforts
        .iter()
        .map(|e| {
            let agents: Vec<Json> = e
                .agents
                .iter()
                .map(|a| {
                    let member = team.get(a.session_id.as_str());
                    json!({
                        "session": a.session_id,
                        "name": member.map(|(name, _)| name),
                        "working": member.is_some_and(|(_, w)| *w),
                        "assignment": ledger::prose(&a.assignment),
                    })
                })
                .collect();
            let working = agents.iter().filter(|a| a["working"] == true).count();
            json!({
                "id": e.id,
                "title": e.title,
                "description": ledger::prose(&e.description),
                "working": working,
                "total": agents.len(),
                "agents": agents,
            })
        })
        .collect();
    let history: Vec<Json> = p
        .history
        .iter()
        .map(|h| {
            let at = h.recorded_at.as_deref();
            json!({
                "id": h.id,
                "title": h.title,
                "description": ledger::prose(&h.description),
                "time": at.and_then(|at| ledger::history_time(at, now)),
                "full_time": at.and_then(|at| ledger::history_full_time(at, &now.timezone())),
            })
        })
        .collect();
    let updated = match ledger::updated(read.updated_at.as_deref(), now.timestamp_millis()) {
        Some(ledger::Updated::JustNow) => json!({ "just_now": true }),
        Some(ledger::Updated::Ago(ago)) => json!({ "ago": ago }),
        None => Json::Null,
    };
    let summary = ledger::prose(&p.summary);
    let remaining = ledger::prose(&p.remaining_work);
    let mut pull_requests = serde_json::Map::new();
    {
        let mut name = |text: &str| {
            for (url, label) in ledger::pull_requests(text) {
                pull_requests.insert(url, json!(label));
            }
        };
        name(&summary);
        name(&remaining);
        for e in &efforts {
            name(e["description"].as_str().unwrap_or_default());
            for a in e["agents"].as_array().into_iter().flatten() {
                name(a["assignment"].as_str().unwrap_or_default());
            }
        }
        for h in &history {
            name(h["description"].as_str().unwrap_or_default());
        }
    }
    json!({
        "percent": p.estimate.map(ledger::estimate_percent),
        "updated": updated,
        "status": p.status,
        "summary": summary,
        "efforts": efforts,
        "remaining": remaining,
        "history": history,
        "pull_requests": pull_requests,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn listing(ledger: bool, space: Option<&str>) -> Json {
        json!([{
            "sessionId": "lead",
            "spaceId": space,
            "ledger": ledger,
            "agents": [
                { "sessionId": "a1", "title": " Builder ", "status": "idle" },
                { "sessionId": "a2", "title": "", "status": "idle" },
            ],
        }])
    }

    fn docs(list: &[(&str, &str, &str)]) -> Json {
        json!({ "documents": list.iter().map(|(id, path, v)| json!({ "id": id, "path": path, "version": v, "updatedAt": "2026-11-05T10:00:00Z" })).collect::<Vec<_>>() })
    }

    /// One listing of `space` answered (none: failed), and the reads it asks
    /// answered with `texts` (by id; missing: still on their way).
    fn list(folders: &mut Folders, space: &str, answer: Option<Json>, texts: &[(&str, Option<&str>)]) {
        let ticket = folders.list_wanted(space).expect("a listing on its way");
        if let super::super::shared_folder::Listed::Done { reads, .. } = folders.listed(space, ticket, answer.as_ref()) {
            for r in reads {
                if let Some((_, text)) = texts.iter().find(|(id, _)| *id == r.id) {
                    let body = text.map(|t| json!({ "text": t }));
                    folders.read_landed(space, &r.id, &r.version, r.ticket, body.as_ref());
                }
            }
        }
    }

    fn now() -> chrono::DateTime<chrono::Utc> {
        chrono::Utc.with_ymd_and_hms(2026, 11, 5, 10, 0, 30).unwrap()
    }

    fn state(reports: &mut Reports, folders: &Folders, listing: &Json, live: &HashMap<String, &'static str>) -> Json {
        reports.sync(folders, &reports.wanted(Some(listing)));
        reports.published(Some(listing), folders, live, &now()).remove("lead").unwrap_or(Json::Null)
    }

    const REPORT: &str = r###"{"progressEstimate": 84.6, "current": {"status": "Halfway", "summary": "## Mostly done", "efforts": [{"id": "e", "title": "Port", "agents": [{"sessionId": "a1", "assignment": "Do it"}, {"sessionId": "gone"}]}], "remainingWork": "> Review"}, "history": [{"id": "h", "title": "Began", "recordedAt": "2026-11-04T09:00:00Z"}]}"###;

    #[test]
    fn the_report_is_read_only_while_a_ledger_workstreams_tab_shows() {
        let mut r = Reports::default();
        let l = listing(true, Some("sp"));
        assert!(r.wanted(Some(&l)).is_empty(), "not shown: not read");
        r.show("droid", "lead", true);
        assert_eq!(r.wanted(Some(&l)), HashMap::from([("sp".to_string(), Pace::Shown)]), "every 15 s while shown");
        assert!(r.wanted(Some(&listing(false, Some("sp")))).is_empty(), "not on the Ledger: no tab");
        assert!(r.wanted(Some(&listing(true, None))).is_empty(), "no folder yet");
        r.show("droid", "lead", false);
        assert!(r.wanted(Some(&l)).is_empty() && r.showing.is_empty(), "gone: not read at all");
        // The folder's own pace follows: 15 s with the tab, off without.
        let mut f = Folders::default();
        r.show("droid", "lead", true);
        f.read_only(READER, &r.wanted(Some(&l)), report);
        assert_eq!(f.tick("sp"), Some(std::time::Duration::from_secs(15)));
        r.show("droid", "lead", false);
        f.read_only(READER, &r.wanted(Some(&l)), report);
        assert_eq!(f.tick("sp"), None);
    }

    #[test]
    fn the_four_states_without_a_report_come_in_yaus_order() {
        let mut r = Reports::default();
        r.show("droid", "lead", true);
        let live = HashMap::new();
        // No folder yet: loading.
        let f = Folders::default();
        assert_eq!(state(&mut r, &f, &listing(true, None), &live)["state"], "loading");
        let l = listing(true, Some("sp"));
        let mut f = Folders::default();
        f.read_only(READER, &r.wanted(Some(&l)), report);
        // Listed for the first time: loading.
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "loading");
        // The listing failed: unavailable.
        list(&mut f, "sp", None, &[]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "unavailable");
        // Listed, no report: missing; the documents there say so.
        list(&mut f, "sp", Some(docs(&[("p", "ledger/plan.md", "1")])), &[]);
        let s = state(&mut r, &f, &l, &live);
        assert_eq!(s["state"], "missing");
        assert_eq!(s["documents"], json!([{ "kind": "plan", "path": "ledger/plan.md", "name": "plan", "extension": ".md" }]));
        // A report listed, its read on its way: loading.
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "1")])), &[]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "loading");
        // Read, and not JSON: unreadable, with the file to open.
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "2")])), &[("r", Some("not json"))]);
        let s = state(&mut r, &f, &l, &live);
        assert_eq!(s["state"], "unreadable");
        assert_eq!(s["file"]["path"], "ledger/progress.json");
        // A listed report whose read failed: unavailable, then ready once a
        // retry lands.
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "3")])), &[("r", None)]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "unavailable");
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "3")])), &[("r", Some(REPORT))]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "ready");
        // A failed listing with a report listed before: it still shows (a
        // report wins, then the failure is only the document's).
        list(&mut f, "sp", None, &[]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "ready");
    }

    #[test]
    fn a_report_that_stops_parsing_keeps_the_last_readable_one() {
        let mut r = Reports::default();
        r.show("droid", "lead", true);
        let l = listing(true, Some("sp"));
        let live = HashMap::from([("a1".to_string(), "working")]);
        let mut f = Folders::default();
        f.read_only(READER, &r.wanted(Some(&l)), report);
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "1")])), &[("r", Some(REPORT))]);
        let ready = state(&mut r, &f, &l, &live);
        assert_eq!(ready["state"], "ready");
        assert_eq!(ready["working"], true, "an agent at work");
        let report = &ready["report"];
        assert_eq!(report["percent"], 85);
        assert_eq!(report["updated"], json!({ "just_now": true }));
        assert_eq!(report["summary"], "Mostly done", "prose cut down");
        assert_eq!(report["remaining"], "Review");
        assert_eq!(
            report["efforts"][0],
            json!({ "id": "e", "title": "Port", "description": "", "working": 1, "total": 2, "agents": [
                { "session": "a1", "name": "Builder", "working": true, "assignment": "Do it" },
                { "session": "gone", "name": null, "working": false, "assignment": "" },
            ] })
        );
        assert_eq!(report["history"][0]["time"], "Nov 4, 9:00 AM");
        assert_eq!(report["history"][0]["full_time"], "Nov 4, 2026, 9:00 AM");
        // A newer version that doesn't parse: the last readable stays.
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "2")])), &[("r", Some("{oops"))]);
        let kept = state(&mut r, &f, &l, &live);
        assert_eq!((kept["state"].as_str(), kept["report"]["percent"].as_i64()), (Some("ready"), Some(85)));
        assert_eq!(kept["key"], ready["key"], "nothing to draw again");
        // Another document at the path: the old one's report isn't its.
        list(&mut f, "sp", Some(docs(&[("s", "ledger/progress.json", "1")])), &[("s", Some("[]"))]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "unreadable");
        // Its version that parses: shown; an older one of it later never
        // takes the last readable's place.
        list(&mut f, "sp", Some(docs(&[("s", "ledger/progress.json", "3")])), &[("s", Some(r#"{"progressEstimate": 30}"#))]);
        assert_eq!(state(&mut r, &f, &l, &live)["report"]["percent"], 30);
        list(&mut f, "sp", Some(docs(&[("s", "ledger/progress.json", "2")])), &[("s", Some("nope"))]);
        assert_eq!(state(&mut r, &f, &l, &live)["report"]["percent"], 30);
        // The report gone from the folder: no report, the last isn't shown.
        list(&mut f, "sp", Some(docs(&[])), &[]);
        assert_eq!(state(&mut r, &f, &l, &live)["state"], "missing");
    }

    #[test]
    fn the_clock_moves_the_updated_label_alone() {
        let mut r = Reports::default();
        r.show("droid", "lead", true);
        let l = listing(true, Some("sp"));
        let mut f = Folders::default();
        f.read_only(READER, &r.wanted(Some(&l)), report);
        list(&mut f, "sp", Some(docs(&[("r", "ledger/progress.json", "1")])), &[("r", Some(REPORT))]);
        let live = HashMap::new();
        r.sync(&f, &r.wanted(Some(&l)));
        let at = |minutes: i64| {
            let now = chrono::Utc.with_ymd_and_hms(2026, 11, 5, 10, 0, 0).unwrap() + chrono::Duration::minutes(minutes);
            r.published(Some(&l), &f, &live, &now).remove("lead").unwrap()
        };
        let (soon, later) = (at(0), at(5));
        assert_eq!(soon["report"]["updated"], json!({ "just_now": true }));
        assert_eq!(later["report"]["updated"], json!({ "ago": "5 minutes ago" }));
        assert_eq!(soon["key"], later["key"]);
        assert_eq!(soon["working"], false);
    }
}
