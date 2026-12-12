//! A workstream's tasks (Droid's `WorkstreamTasks`, pinned with D4), as the
//! Factory desktop app 1.28.0 reads and lays them out (`R28:n` is a line of
//! `factory-re/extracted/pretty-1.28.0/renderer-index.js`):
//!
//! - Where: one `tasks/<id>/task.json` per task in the workstream's shared
//!   folder (`f4h` R28:397512; Droid's `TASKS_DIRECTORY`, `TASK_FILE`), read
//!   with the folder's other readers (shared_folder.rs). A body that isn't a
//!   task, or whose `id` isn't its folder's, is unreadable (`p4h`).
//! - A task (`B4h` R28:397600): its file's `updatedAt`, not the body's
//!   `updated_at`; its links (`x4h`): an agent session (named and with its
//!   activity from the roster, `E4h`/`u4h`), a pull request (an http(s) URL
//!   that names one, labelled "{repo} #n" / "{project} !n", `oBt`; any other
//!   http(s) URL a page), a document, a page; anything else dropped.
//! - Its group (`UF` R28:118878): Waiting on you while not Done or Canceled
//!   and one of its agents waits on you (`Meo`), else by status (`Ope`), an
//!   unknown status Other.
//! - The view (`jeo`, `Y$l`, `J$l` R28:118965-118985): search over id, title
//!   and notes (`Neo`, lower-cased), status and agent filters (`W$l`), the
//!   sort (`q$l`: its key and direction, then newest updated, then id),
//!   then the List's groups in `E8e` order (only those with tasks; open while
//!   filtering or when kept open, by default all but Done and Canceled) or
//!   the Board's columns (`k$l`, Other only when a task is Other or it is
//!   filtered on).
//!
//! Pure: the proxy reads and publishes.

use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap, HashSet};

use serde_json::{Map, Value as Json, json};

use super::shared_folder::{Document, Folders, Listing, Pace};

/// The Tasks tab's reader of a shared folder (shared_folder.rs).
pub const READER: &str = "tasks";

/// What it reads whole: each live `tasks/<id>/task.json` (`C4h`).
pub fn picks(d: &Document) -> bool {
    !d.file && !d.retired && task_id(&d.path).is_some()
}

/// Droid's `TASKS_DIRECTORY` and `TASK_FILE`.
pub const DIR: &str = "tasks";
pub const FILE: &str = "task.json";

/// The groups, in the app's order (`E8e`).
pub const GROUPS: [&str; 7] = ["waiting_on_you", "in_review", "in_progress", "todo", "other", "done", "canceled"];
/// The List's groups open by default (`x$l`).
pub const OPEN: [&str; 5] = ["waiting_on_you", "in_review", "in_progress", "todo", "other"];
/// The Board's columns, Other aside (`k$l`).
const COLUMNS: [&str; 6] = ["waiting_on_you", "in_review", "in_progress", "todo", "done", "canceled"];
/// Droid's `WorkstreamTaskStatus` (`dL`, `F$l`).
const STATUSES: [&str; 5] = ["todo", "in_progress", "in_review", "done", "canceled"];
/// The agent filter's "Unassigned" (`THe`).
pub const UNASSIGNED: &str = "_none";

/// What a session link's agent is doing (`wL`, from the roster's status by
/// `u4h`: Archived is Idle).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Activity {
    Working,
    WaitingOnYou,
    Idle,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Link {
    Session { session: String, name: Option<String>, activity: Option<Activity> },
    PullRequest { url: String, label: String },
    Document { path: String, label: Option<String> },
    Url { url: String, label: Option<String> },
}

impl Link {
    /// What a link is deduplicated by (`EMn`'s `target`).
    fn target(&self) -> &str {
        match self {
            Link::Session { session, .. } => session,
            Link::PullRequest { url, .. } | Link::Url { url, .. } => url,
            Link::Document { path, .. } => path,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Task {
    pub id: String,
    pub title: String,
    pub notes: Option<String>,
    /// As written: one of Droid's statuses, or anything a person typed.
    pub status: String,
    pub created_at: String,
    /// The file's `updatedAt`.
    pub updated_at: Option<String>,
    pub links: Vec<Link>,
}

/// The task id a shared-folder path names (`f4h`): `tasks/<id>/task.json`,
/// leading slashes ignored.
pub fn task_id(path: &str) -> Option<&str> {
    let mut parts = path.trim_start_matches('/').split('/');
    let (dir, id, file) = (parts.next()?, parts.next()?, parts.next()?);
    (parts.next().is_none() && dir == DIR && file == FILE && !id.is_empty()).then_some(id)
}

/// What the roster says of a session: its name and status
/// (`roster::Status::key`), the lead first (`sessions` in `J4h`).
pub type Sessions = HashMap<String, (Option<String>, Option<&'static str>)>;

/// `IH`: a non-empty string.
fn text(v: &Json) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

/// Task `id`'s file, its body and its `updatedAt` (`p4h`, `B4h`): none when
/// unreadable.
pub fn parse(id: &str, body: &str, updated_at: Option<&str>, sessions: &Sessions) -> Option<Task> {
    parse_raw(id, body, updated_at).map(|t| with_sessions(&t, sessions))
}

/// Parses a task document independent of live session names/activities so the
/// result can be cached by `(document id, version)`.
fn parse_raw(id: &str, body: &str, updated_at: Option<&str>) -> Option<Task> {
    let v: Json = serde_json::from_str(body).ok()?;
    if text(&v["id"]) != Some(id) {
        return None;
    }
    let title = v["title"].as_str().map(str::trim).filter(|t| !t.is_empty())?;
    let status = text(&v["status"])?;
    let created_at = text(&v["created_at"])?;
    // (`updated_at` and `created_by_session_id`, when present, must be what
    // the schema says, or the task doesn't read.)
    if !(v["updated_at"].is_null() || text(&v["updated_at"]).is_some()) || !(v["created_by_session_id"].is_null() || text(&v["created_by_session_id"]).is_some()) {
        return None;
    }
    if !(v["notes"].is_null() || v["notes"].is_string()) {
        return None;
    }
    let links = match &v["links"] {
        Json::Null => Vec::new(),
        Json::Array(list) if list.iter().all(Json::is_object) => list.iter().filter_map(link_raw).collect(),
        _ => return None,
    };
    Some(Task {
        id: id.to_string(),
        title: title.to_string(),
        notes: v["notes"].as_str().map(str::to_string),
        status: status.to_string(),
        created_at: created_at.to_string(),
        updated_at: updated_at.map(str::to_string),
        links,
    })
}

/// Applies current roster session names and activities to a parsed task.
fn with_sessions(task: &Task, sessions: &Sessions) -> Task {
    let mut out = task.clone();
    for l in &mut out.links {
        if let Link::Session { session, name, activity } = l {
            let (n, status) = sessions.get(session).cloned().unwrap_or((None, None));
            *name = n;
            *activity = status.map(|s| match s {
                "waiting_on_you" => Activity::WaitingOnYou,
                "working" => Activity::Working,
                _ => Activity::Idle,
            });
        }
    }
    out
}

/// `x4h`: a link the app shows, or none (session links resolved in `with_sessions`).
fn link_raw(l: &Json) -> Option<Link> {
    if let Some(session) = text(&l["session_id"]) {
        return Some(Link::Session { session: session.to_string(), name: None, activity: None });
    }
    if let Some(url) = text(&l["pr_url"]) {
        if !web(url) {
            return None;
        }
        return Some(match pull_request_label(url) {
            Some(label) => Link::PullRequest { url: url.to_string(), label },
            None => Link::Url { url: url.to_string(), label: None },
        });
    }
    let label = |o: &Json| text(&o["label"]).map(str::to_string);
    if l["document"].is_object()
        && let Some(path) = text(&l["document"]["path"])
    {
        return Some(Link::Document { path: path.to_string(), label: label(&l["document"]) });
    }
    if l["url"].is_object()
        && let Some(url) = text(&l["url"]["url"]).filter(|u| web(u))
    {
        return Some(Link::Url { url: url.to_string(), label: label(&l["url"]) });
    }
    None
}

/// `Cue`: an http(s) URL.
fn web(s: &str) -> bool {
    url::Url::parse(s).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

/// `oBt`: "{repo} #n" for a GitHub pull request on github.com, "{project}
/// !n" for a GitLab merge request on any host (`l7`, `ojs`, `Tza`); none for
/// any other URL.
pub fn pull_request_label(raw: &str) -> Option<String> {
    let u = url::Url::parse(raw.trim()).ok()?;
    let host = u.host_str()?.to_ascii_lowercase();
    let parts: Vec<&str> = u.path().split('/').filter(|p| !p.is_empty()).collect();
    let safe = |s: &&str| s.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-');
    let number = |s: Option<&&str>| s.and_then(|n| n.parse::<u64>().ok()).filter(|n| *n <= (1 << 53) - 1);
    if host == "github.com" {
        let at = parts.iter().rposition(|p| *p == "pull")?;
        let repo = &parts[..at];
        let n = number(parts.get(at + 1))?;
        return (repo.len() == 2 && repo.iter().all(safe)).then(|| format!("{} #{n}", repo[1]));
    }
    let at = parts.iter().rposition(|p| *p == "merge_requests")?;
    if at < 1 || parts[at - 1] != "-" {
        return None;
    }
    let repo = &parts[..at - 1];
    let n = number(parts.get(at + 1))?;
    (repo.len() >= 2 && repo.iter().all(safe) && !repo.contains(&"-")).then(|| format!("{} !{n}", repo[repo.len() - 1]))
}

/// A status's group (`Ope`): Droid's own, else Other.
pub fn status_group(status: &str) -> &'static str {
    STATUSES.iter().find(|s| **s == status).copied().unwrap_or("other")
}

/// Its session links, each once (`dQ`).
fn sessions_of(t: &Task) -> Vec<&Link> {
    let mut seen = Vec::new();
    t.links.iter().filter(|l| matches!(l, Link::Session { .. }) && !seen.contains(&l.target()) && { seen.push(l.target()); true }).collect()
}

/// `Deo`: not Done or Canceled, and one of its agents waits on you.
pub fn waiting(t: &Task) -> bool {
    !matches!(status_group(&t.status), "done" | "canceled")
        && sessions_of(t).iter().any(|l| matches!(l, Link::Session { activity: Some(Activity::WaitingOnYou), .. }))
}

/// `UF`: the group a task shows in.
pub fn group(t: &Task) -> &'static str {
    if waiting(t) { "waiting_on_you" } else { status_group(&t.status) }
}

/// `xMn`: in progress and one of its agents works.
pub fn working(t: &Task) -> bool {
    group(t) == "in_progress" && sessions_of(t).iter().any(|l| matches!(l, Link::Session { activity: Some(Activity::Working), .. }))
}

/// The view's settings (`X0e`, kept as `workstream-task-display-v2`).
#[derive(Debug, Clone, PartialEq)]
pub struct Ui {
    pub statuses: Vec<String>,
    pub agents: Vec<String>,
    pub open: Vec<String>,
    /// `created` or `updated`.
    pub sort: String,
    pub descending: bool,
}

impl Default for Ui {
    fn default() -> Self {
        Self { statuses: Vec::new(), agents: Vec::new(), open: OPEN.map(str::to_string).to_vec(), sort: "updated".into(), descending: true }
    }
}

/// `Wwi`: an ISO time in ms, none when it doesn't parse.
fn millis(s: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s?).ok().map(|t| t.timestamp_millis())
}

/// `qIe`.
fn sort_time(t: &Task, key: &str) -> Option<i64> {
    if key == "created" { millis(Some(&t.created_at)) } else { millis(t.updated_at.as_deref().or(Some(&t.created_at))) }
}

/// `Kwi`: a missing time sorts last either way.
fn by_time(a: Option<i64>, b: Option<i64>, descending: bool) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) if descending => b.cmp(&a),
        (Some(a), Some(b)) => a.cmp(&b),
        (None, None) => Ordering::Equal,
        (None, _) => Ordering::Greater,
        (_, None) => Ordering::Less,
    }
}

/// `q$l`: the sort's key and direction, then newest updated, then id.
pub fn order(a: &Task, b: &Task, ui: &Ui) -> Ordering {
    by_time(sort_time(a, &ui.sort), sort_time(b, &ui.sort), ui.descending)
        .then_with(|| by_time(sort_time(a, "updated"), sort_time(b, "updated"), true))
        .then_with(|| a.id.cmp(&b.id))
}

/// `Neo`: the query (trimmed, lower-cased, final sigma as sigma) in its id,
/// title or notes.
fn matches(t: &Task, query: &str) -> bool {
    let fold = |s: &str| s.to_lowercase().replace('ς', "σ");
    let q = fold(query.trim());
    q.is_empty() || [t.id.as_str(), t.title.as_str(), t.notes.as_deref().unwrap_or("")].iter().any(|s| fold(s).contains(&q))
}

/// `W$l`.
fn kept(t: &Task, ui: &Ui) -> bool {
    if !ui.statuses.is_empty() && !ui.statuses.iter().any(|s| s == status_group(&t.status)) {
        return false;
    }
    if ui.agents.is_empty() {
        return true;
    }
    let agents = sessions_of(t);
    if agents.is_empty() {
        return ui.agents.iter().any(|a| a == UNASSIGNED);
    }
    agents.iter().any(|l| ui.agents.iter().any(|a| a == l.target()))
}

/// One group of the List or column of the Board.
#[derive(Debug, Clone, PartialEq)]
pub struct Group<'a> {
    pub group: &'static str,
    pub open: bool,
    pub tasks: Vec<&'a Task>,
}

/// `jeo`: whether it's filtering, and the tasks kept, sorted, by group.
fn grouped<'a>(tasks: &'a [Task], query: &str, ui: &Ui) -> (bool, HashMap<&'static str, Vec<&'a Task>>) {
    let filtering = !ui.statuses.is_empty() || !ui.agents.is_empty() || !query.trim().is_empty();
    let mut kept: Vec<&Task> = tasks.iter().filter(|t| matches(t, query) && self::kept(t, ui)).collect();
    kept.sort_by(|a, b| order(a, b, ui));
    let mut by: HashMap<&'static str, Vec<&Task>> = HashMap::new();
    for t in kept {
        by.entry(group(t)).or_default().push(t);
    }
    (filtering, by)
}

/// The List (`Y$l`): its groups, and whether a filter matched nothing.
pub fn list<'a>(tasks: &'a [Task], query: &str, ui: &Ui) -> (Vec<Group<'a>>, bool) {
    let (filtering, mut by) = grouped(tasks, query, ui);
    if filtering && !tasks.is_empty() && by.is_empty() {
        return (Vec::new(), true);
    }
    let groups = GROUPS
        .iter()
        .filter_map(|g| Some(Group { group: g, open: filtering || ui.open.iter().any(|o| o == g), tasks: by.remove(g)? }))
        .collect();
    (groups, false)
}

/// The Board (`J$l`): its columns, empty ones too.
pub fn board<'a>(tasks: &'a [Task], query: &str, ui: &Ui) -> Vec<Group<'a>> {
    let (_, mut by) = grouped(tasks, query, ui);
    let other = tasks.iter().any(|t| group(t) == "other");
    let waits = by.contains_key("waiting_on_you");
    GROUPS
        .iter()
        .filter(|g| COLUMNS.contains(g) || (**g == "other" && (other || ui.statuses.iter().any(|s| s == "other"))))
        .filter(|g| ui.statuses.is_empty() || ui.statuses.iter().any(|s| s == *g) || (**g == "waiting_on_you" && waits))
        .map(|g| Group { group: g, open: true, tasks: by.remove(g).unwrap_or_default() })
        .collect()
}

/// Its status as words (`H$l`): `{ key }` for one the tab words (a
/// group's, or in progress with or without an agent at work), `{ raw }`
/// for a status of its own.
fn state(t: &Task) -> Json {
    if group(t) == "in_progress" {
        return json!({ "key": if working(t) { "in_progress_working" } else { "in_progress_idle" } });
    }
    match status_group(&t.status) {
        "other" => json!({ "raw": t.status }),
        g => json!({ "key": g }),
    }
}

/// The row's line under its title (`Beo`: `z$l`, then `Q$l` taking the
/// title off its front): a status of its own, or "Droid is waiting on you"
/// on a waiting task in review, in progress or to do; none else.
fn line(t: &Task) -> Option<Json> {
    match status_group(&t.status) {
        "other" => {
            let (title, said) = (t.title.trim(), t.status.trim());
            let head = said.get(..title.len()).filter(|h| !title.is_empty() && h.to_lowercase() == title.to_lowercase());
            let rest = head.map(|_| &said[title.len()..]);
            Some(json!({ "raw": match rest {
                Some(rest) if !rest.chars().next().is_some_and(char::is_alphanumeric) => rest.trim_start_matches(|c: char| c.is_whitespace() || ":;,.|/–—-".contains(c)),
                _ => t.status.as_str(),
            } }))
        }
        "in_review" | "in_progress" | "todo" if waiting(t) => Some(json!({ "key": "agent_waiting" })),
        _ => None,
    }
}

/// A task as a row draws it.
pub fn row(t: &Task) -> Json {
    let links: Vec<Json> = t
        .links
        .iter()
        .map(|l| match l {
            Link::Session { session, name, activity } => json!({
                "kind": "session", "session": session, "name": name,
                "activity": activity.map(|a| match a { Activity::Working => "working", Activity::WaitingOnYou => "waiting_on_you", Activity::Idle => "idle" }),
            }),
            Link::PullRequest { url, label } => json!({ "kind": "pull_request", "url": url, "label": label }),
            Link::Document { path, label } => json!({ "kind": "document", "path": path, "label": label }),
            Link::Url { url, label } => json!({ "kind": "url", "url": url, "label": label }),
        })
        .collect();
    json!({
        "id": t.id,
        "title": t.title,
        "notes": t.notes,
        "status": t.status,
        "group": group(t),
        "working": working(t),
        "state": state(t),
        "line": line(t),
        "created_at": t.created_at,
        "updated_at": t.updated_at,
        "links": links,
    })
}

/// The workstreams whose Tasks tab plugins show, and each one's view: its
/// layout (`list` or `board`), search, filters, sort and open groups
/// (`J4h`'s state; Factory keeps layout, sort and statuses as
/// `workstream-task-display-v2`, the rest per workstream).
#[derive(Default)]
pub struct Shown {
    pub showing: HashMap<String, BTreeSet<String>>,
    views: HashMap<String, (String, String, Ui)>,
    /// Per folder, each task document parsed once per `(document id, version)`
    /// (none: unreadable); dropped when its document leaves the listing.
    parsed: RefCell<HashMap<String, HashMap<(String, String), Option<Task>>>>,
}

impl Shown {
    /// Plugin `plugin` showing workstream `workstream`'s Tasks tab, or no
    /// longer; its search cleared once none does (`J4h`: a closed tab
    /// starts a new search).
    pub fn show(&mut self, plugin: &str, workstream: &str, on: bool) {
        if on {
            self.showing.entry(workstream.to_string()).or_default().insert(plugin.to_string());
        } else if let Some(plugins) = self.showing.get_mut(workstream) {
            plugins.remove(plugin);
            if plugins.is_empty() {
                self.showing.remove(workstream);
                if let Some(v) = self.views.get_mut(workstream) {
                    v.1.clear();
                }
            }
        }
    }

    /// Workstream `workstream`'s view as the tab set it (`{ layout?, query?,
    /// statuses?, agents?, open?, sort?, descending? }`); an unknown value
    /// is refused.
    pub fn set(&mut self, workstream: &str, asked: &Json) -> Result<(), String> {
        let (layout, query, ui) = self.views.entry(workstream.to_string()).or_insert_with(|| ("list".into(), String::new(), Ui::default()));
        let strings = |v: &Json| v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect::<Vec<_>>());
        if let Some(l) = asked["layout"].as_str() {
            if l != "list" && l != "board" {
                return Err(format!("Not a layout: {l}"));
            }
            *layout = l.to_string();
        }
        if let Some(q) = asked["query"].as_str() {
            *query = q.to_string();
        }
        if let Some(v) = strings(&asked["statuses"]) {
            if let Some(bad) = v.iter().find(|s| !GROUPS.contains(&s.as_str()) || *s == "waiting_on_you") {
                return Err(format!("Not a status: {bad}"));
            }
            ui.statuses = v;
        }
        if let Some(v) = strings(&asked["agents"]) {
            ui.agents = v;
        }
        if let Some(v) = strings(&asked["open"]) {
            ui.open = v;
        }
        if let Some(k) = asked["sort"].as_str() {
            if k != "created" && k != "updated" {
                return Err(format!("Not a sort: {k}"));
            }
            ui.sort = k.to_string();
        }
        if let Some(d) = asked["descending"].as_bool() {
            ui.descending = d;
        }
        Ok(())
    }

    /// The folders to read: each shown workstream's (its listing's
    /// `spaceId`), at the shown pace.
    pub fn wanted(&self, listing: Option<&Json>) -> HashMap<String, Pace> {
        let mut wanted = HashMap::new();
        for w in listing.and_then(Json::as_array).into_iter().flatten() {
            let (Some(lead), Some(space)) = (w["sessionId"].as_str(), w["spaceId"].as_str().filter(|s| !s.is_empty())) else { continue };
            if self.showing.contains_key(lead) {
                wanted.insert(space.to_string(), Pace::Shown);
            }
        }
        wanted
    }

    /// `tasks = { [workstream] = { state, layout, query, ui, truncated,
    /// unreadable, count, none?, groups } }`: `state` "unavailable" (no
    /// folder), "loading" (no listing yet, or a task not read yet),
    /// "failed" (the listing failed with nothing listed) or "ready";
    /// `groups` the List's groups or the Board's columns, each `{ group,
    /// open, tasks = { row } }`; `none` when a filter matched nothing;
    /// `statuses`/`agents` the filters' choices with their counts (`X$l`).
    pub fn published(&self, listing: Option<&Json>, folders: &Folders, sessions: impl Fn(&str) -> Sessions) -> Map<String, Json> {
        let mut out = Map::new();
        let mut active_spaces = HashSet::new();
        for workstream in self.showing.keys() {
            let space = listing
                .and_then(Json::as_array)
                .into_iter()
                .flatten()
                .find(|w| w["sessionId"].as_str() == Some(workstream))
                .and_then(|w| w["spaceId"].as_str().filter(|s| !s.is_empty()));
            let default = ("list".to_string(), String::new(), Ui::default());
            let (layout, query, ui) = self.views.get(workstream).unwrap_or(&default);
            let mut entry = json!({ "layout": layout, "query": query, "ui": { "statuses": ui.statuses, "agents": ui.agents, "open": ui.open, "sort": ui.sort, "descending": ui.descending } });
            let Some(space) = space else {
                entry["state"] = json!("unavailable");
                out.insert(workstream.clone(), entry);
                continue;
            };
            active_spaces.insert(space.to_string());
            let sessions = sessions(workstream);
            let (mut tasks, mut unreadable, mut pending) = (Vec::new(), 0, false);
            {
                let mut parsed = self.parsed.borrow_mut();
                let cache = parsed.entry(space.to_string()).or_default();
                let mut listed = HashSet::new();
                for d in folders.documents(space).iter().filter(|d| picks(d)) {
                    let key = (d.id.clone(), d.version.clone());
                    listed.insert(key.clone());
                    if let Some(cached) = cache.get(&key) {
                        match cached {
                            Some(raw) => tasks.push(with_sessions(raw, &sessions)),
                            None => unreadable += 1,
                        }
                        continue;
                    }
                    let id = task_id(&d.path).unwrap_or_default();
                    match folders.text(space, d) {
                        Some(body) => {
                            let raw = parse_raw(id, body, d.updated_at.as_deref());
                            match &raw {
                                Some(t) => tasks.push(with_sessions(t, &sessions)),
                                None => unreadable += 1,
                            }
                            cache.insert(key, raw);
                        }
                        None if folders.settled(space, d) => unreadable += 1,
                        None => pending = true,
                    }
                }
                cache.retain(|k, _| listed.contains(k));
            }
            let state = match folders.listing(space) {
                Listing::Waiting => "loading",
                Listing::Failed if folders.documents(space).is_empty() => "failed",
                _ if pending && tasks.is_empty() => "loading",
                _ => "ready",
            };
            let (groups, none) = if layout == "board" { (board(&tasks, query, ui), false) } else { list(&tasks, query, ui) };
            let groups: Vec<Json> = groups
                .iter()
                .map(|g| json!({ "group": g.group, "open": g.open, "tasks": g.tasks.iter().map(|t| row(t)).collect::<Vec<_>>() }))
                .collect();
            entry["state"] = json!(state);
            entry["truncated"] = json!(folders.truncated(space));
            entry["unreadable"] = json!(unreadable);
            entry["count"] = json!(tasks.len());
            entry["none"] = json!(none);
            entry["groups"] = json!(groups);
            entry["statuses"] = json!(GROUPS.iter().filter(|g| **g != "waiting_on_you").filter_map(|g| {
                let n = tasks.iter().filter(|t| status_group(&t.status) == *g).count();
                (n > 0 || *g != "other" || ui.statuses.iter().any(|s| s == "other")).then(|| json!({ "value": g, "count": n }))
            }).collect::<Vec<_>>());
            let mut agents: Vec<(String, Option<String>, usize)> = Vec::new();
            let mut unassigned = 0;
            for t in &tasks {
                let linked = sessions_of(t);
                if linked.is_empty() {
                    unassigned += 1;
                }
                for l in linked {
                    if let Link::Session { session, name, .. } = l {
                        match agents.iter_mut().find(|a| &a.0 == session) {
                            Some(a) => a.2 += 1,
                            None => agents.push((session.clone(), name.clone(), 1)),
                        }
                    }
                }
            }
            for selected in &ui.agents {
                if selected != UNASSIGNED && !agents.iter().any(|a| &a.0 == selected) {
                    let name = sessions.get(selected).and_then(|(n, _)| n.clone());
                    agents.push((selected.clone(), name, 0));
                }
            }
            let mut agents: Vec<(String, String, usize)> = agents
                .into_iter()
                .map(|(s, n, c)| {
                    let label = n.unwrap_or_else(|| s.clone());
                    (s, label, c)
                })
                .collect();
            agents.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()).then_with(|| a.1.cmp(&b.1)).then_with(|| a.0.cmp(&b.0)));
            let mut agents: Vec<Json> = agents.into_iter().map(|(s, label, c)| json!({ "value": s, "label": label, "count": c })).collect();
            agents.push(json!({ "value": UNASSIGNED, "count": unassigned }));
            entry["agents"] = json!(agents);
            out.insert(workstream.clone(), entry);
        }
        self.parsed.borrow_mut().retain(|s, _| active_spaces.contains(s));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn task() -> impl Strategy<Value = Task> {
        let status = prop_oneof![Just("todo"), Just("in_progress"), Just("in_review"), Just("done"), Just("canceled"), Just("blocked")];
        let activity = prop_oneof![Just(None), Just(Some(Activity::Working)), Just(Some(Activity::WaitingOnYou)), Just(Some(Activity::Idle))];
        let session = (0..4u8, activity).prop_map(|(s, activity)| Link::Session { session: format!("s{s}"), name: None, activity });
        let time = prop_oneof![Just(None), (0..5i64).prop_map(|d| Some(format!("2026-12-0{}T00:00:00Z", d + 1)))];
        (0..1000u32, status, prop::collection::vec(session, 0..3), time.clone(), time, "[a-c]{0,2}").prop_map(|(id, status, links, created, updated, title)| Task {
            id: format!("T{id}"),
            title: if title.is_empty() { "x".into() } else { title },
            notes: None,
            status: status.into(),
            created_at: created.unwrap_or_else(|| "bad".into()),
            updated_at: updated,
            links,
        })
    }

    fn ui() -> impl Strategy<Value = Ui> {
        let groups = prop::sample::subsequence(GROUPS.to_vec(), 0..3);
        let agents = prop::sample::subsequence(vec!["s0", "s1", UNASSIGNED], 0..2);
        (groups, agents, any::<bool>(), any::<bool>()).prop_map(|(statuses, agents, created, descending)| Ui {
            statuses: statuses.into_iter().map(str::to_string).collect(),
            agents: agents.into_iter().map(str::to_string).collect(),
            sort: if created { "created".into() } else { "updated".into() },
            descending,
            ..Ui::default()
        })
    }

    proptest! {
        /// For every set of tasks and every view: each task the filters keep
        /// shows exactly once, in the group `UF` gives it, the groups in
        /// `E8e` order and each sorted by `q$l`; a task waits on you only
        /// while open with a waiting agent; and with nothing filtered, every
        /// task shows, open groups as kept.
        #[test]
        fn every_kept_task_shows_once_in_its_group_in_factorys_order(mut tasks in prop::collection::vec(task(), 0..12), ui in ui(), query in "[a-cT0-9]{0,2}") {
            tasks.sort_by(|a, b| a.id.cmp(&b.id));
            tasks.dedup_by(|a, b| a.id == b.id);
            let (groups, none) = list(&tasks, &query, &ui);
            let shown: Vec<&str> = groups.iter().flat_map(|g| g.tasks.iter().map(|t| t.id.as_str())).collect();
            let expect: Vec<&Task> = tasks.iter().filter(|t| matches(t, &query) && kept(t, &ui)).collect();
            prop_assert_eq!(shown.len(), expect.len());
            let filtering = !ui.statuses.is_empty() || !ui.agents.is_empty() || !query.trim().is_empty();
            prop_assert_eq!(none, filtering && !tasks.is_empty() && expect.is_empty());
            let order_of = |g: &str| GROUPS.iter().position(|x| *x == g).unwrap();
            prop_assert!(groups.windows(2).all(|w| order_of(w[0].group) < order_of(w[1].group)));
            for g in &groups {
                prop_assert!(!g.tasks.is_empty());
                prop_assert!(g.tasks.iter().all(|t| group(t) == g.group));
                // (`q$l` as a key: the sort's time, missing last, in its
                // direction; then newest updated, missing last; then id.)
                let ms = |s: Option<&str>| s.and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|t| t.timestamp_millis());
                let key = |t: &Task| {
                    let updated = ms(t.updated_at.as_deref().or(Some(&t.created_at)));
                    let primary = if ui.sort == "created" { ms(Some(&t.created_at)) } else { updated };
                    let signed = primary.map(|p| if ui.descending { -p } else { p });
                    (signed.is_none(), signed, updated.is_none(), updated.map(|u| -u), t.id.clone())
                };
                let mut expected = g.tasks.clone();
                expected.sort_by_key(|t| key(t));
                prop_assert_eq!(g.tasks.iter().map(|t| &t.id).collect::<Vec<_>>(), expected.iter().map(|t| &t.id).collect::<Vec<_>>());
            }
            for t in &tasks {
                let open = !matches!(t.status.as_str(), "done" | "canceled");
                // (Each session counted by its first link only: `dQ`.)
                let mut seen = std::collections::HashSet::new();
                let agent_waits = t.links.iter().filter(|l| seen.insert(l.target().to_string())).any(|l| matches!(l, Link::Session { activity: Some(Activity::WaitingOnYou), .. }));
                prop_assert_eq!(group(t) == "waiting_on_you", open && agent_waits);
            }
            let plain = Ui { sort: ui.sort.clone(), descending: ui.descending, ..Ui::default() };
            let (all, _) = list(&tasks, "", &plain);
            prop_assert_eq!(all.iter().map(|g| g.tasks.len()).sum::<usize>(), tasks.len());
            prop_assert!(all.iter().all(|g| g.open == OPEN.contains(&g.group)));
            // The Board holds the same tasks in its columns.
            let cols = board(&tasks, &query, &ui);
            let on_board: usize = cols.iter().map(|c| c.tasks.len()).sum();
            prop_assert!(on_board <= shown.len());
        }
    }

    /// Files Droid writes and people type, read as the app reads them.
    #[test]
    fn a_task_file_reads_as_factorys_reader() {
        let sessions: Sessions = HashMap::from([("a1".to_string(), (Some("Parser".to_string()), Some("waiting_on_you")))]);
        let body = json!({ "id": "TASK-1", "title": " Port ", "status": "in_progress", "created_at": "2026-12-01T00:00:00Z", "links": [
            { "session_id": "a1" }, { "pr_url": "https://github.com/acme/api/pull/7" }, { "pr_url": "https://git.acme.io/g/p/-/merge_requests/3" },
            { "pr_url": "javascript:alert(1)" }, { "document": { "path": "plan.md" } }, { "url": { "url": "https://x.dev", "label": "X" } }, { "experiment": { "path": "e.json" } },
        ] }).to_string();
        let t = parse("TASK-1", &body, Some("2026-12-02T00:00:00Z"), &sessions).unwrap();
        assert_eq!(t.title, "Port");
        assert_eq!(t.links, [
            Link::Session { session: "a1".into(), name: Some("Parser".into()), activity: Some(Activity::WaitingOnYou) },
            Link::PullRequest { url: "https://github.com/acme/api/pull/7".into(), label: "api #7".into() },
            Link::PullRequest { url: "https://git.acme.io/g/p/-/merge_requests/3".into(), label: "p !3".into() },
            Link::Document { path: "plan.md".into(), label: None },
            Link::Url { url: "https://x.dev".into(), label: Some("X".into()) },
        ]);
        assert_eq!(group(&t), "waiting_on_you");
        assert_eq!(parse("TASK-2", &body, None, &sessions), None, "its id isn't its folder's");
        assert_eq!(parse("TASK-1", "{", None, &sessions), None);
        assert_eq!(task_id("/tasks/TASK-1/task.json"), Some("TASK-1"));
        assert_eq!(task_id("tasks/TASK-1/notes.md"), None);
    }
}
