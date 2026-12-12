//! A workstream's Shared files tab, as the Droid proxy keeps it (B16a; the
//! tab itself is the Droid plugin's, B16b and B16c): which workstreams'
//! tabs plugins draw, each workstream's explorer and open file (Factory keeps
//! them per mission, `tgn`, R:882825, and 5.25 Q11 keeps them here), the
//! folder read through the shared-folder reader (shared_folder.rs) and the
//! rows, crumbs and states ready to draw (shared_files.rs holds the rules).
//!
//! - Pace (5.25 Q8, deviation row): the folder is listed every 15 s while a
//!   plugin draws the tab (Factory's `fk.Active`), not at all otherwise, and
//!   at once when it is drawn again. Factory's 60 s while open behind
//!   another tab is left out: a plugin learns only that its tab is drawn.
//! - The listing: at most 500 documents (`o8o`; the engine's
//!   `ListSharedFiles` caps it), "Showing the first 500" when there are more
//!   (`truncated`); a failed listing keeps the last (`isError && data ===
//!   undefined`, `bgn` R:899153); `ledger/progress.json` hidden from the
//!   explorer (`VNo`); a retired document counts as absent (Droid's daemon
//!   lists only live ones, `context-store/store.ts` `listDocuments`; 5.25
//!   Q10).
//! - The open file (`Nau` R:898692): opened by id from a row, or by path
//!   (`openPath` R:901831, `WXe` R:897720, through `FindSharedFile`); Present,
//!   Deleted (by id: listed, not truncated, and absent; by path: found
//!   before, not now) or Missing (by path: never found, the listing in); its
//!   read whole on demand (`want`), at the version listed or found, the last
//!   read standing in until a newer one lands (`spaceDocumentLastRead`), a
//!   failed one tried again with each 15 s listing (`iau`, `Lau`), a path not
//!   found looked for again with each (`WXe`'s `refetchInterval`).
//!
//! Pure state, unit-tested here; files_bridge.rs spawns and publishes.

use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeSet, HashMap};
use std::hash::{Hash, Hasher};

use serde_json::{Value as Json, json};

use super::ledger::PROGRESS_PATH;
use super::shared_files::{
    self, Explorer, FileKind, FolderNode, Languages, Row, RowItem, Sort, SortKey, crumbs, file_name, folder_id, parent,
};
use super::shared_folder::{Contents, Document, Folders, Key, Listing, Pace};

/// The Shared files tab's reader of a shared folder (shared_folder.rs).
pub const READER: &str = "files";

/// What the tab reads of a folder by its listing alone: nothing (what it
/// reads whole, it asks for on demand).
fn picks(_: &Document) -> bool {
    false
}

/// The engine's call that finds the live document at a path.
pub const FIND: &str = "FindSharedFile";

/// The asks a plugin makes of the tab (`droid_call`).
pub const OPS: &[&str] = &[
    "files_set",
    "files_toggle",
    "files_folder",
    "files_parent",
    "files_open",
    "files_open_path",
    "files_open_folder",
    "files_back",
    "files_reload",
    "files_languages",
];

/// What a plugin asked of a workstream's tab.
#[derive(Debug, Clone, PartialEq)]
pub enum Act {
    /// The explorer's own fields, each only when given: the search (`Ie({
    /// query })`), the type filter (`kind`, none for "All types" or Clear
    /// filters), a sort of the menu's (`Rqn`), a column header's click
    /// (`Qic`), the active row, the list's scroll offset (`HXe`).
    Set { query: Option<String>, kind: Option<Option<FileKind>>, sort: Option<Sort>, column: Option<SortKey>, active: Option<Option<String>>, scroll: Option<f64> },
    /// A folder row expanded or collapsed (`De`).
    Toggle { folder: String },
    /// A folder entered: a crumb of the path row, a grid tile (`Me`).
    Folder { folder: String },
    /// Up a folder (`qe`).
    Parent,
    /// A file row opened (`u`), or a file in the tree beside the open one.
    Open { id: String, from_tree: bool },
    /// A path opened (`openPath`): a folder shown, else the file at it.
    OpenPath { path: String },
    /// A folder crumb of the open file's header (`g`).
    OpenFolder { folder: String },
    /// Back from the open file (`p`), the explorer drawn as a grid or not.
    Back { grid: bool },
    /// The open file's Reload (`v`).
    Reload,
}

/// One ask: the workstream (its lead's session) and what of it, or the
/// highlighter's extensions (5.25 Q7), which are the window's.
#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    Tab { workstream: String, act: Act },
    Languages(Languages),
}

/// What plugin ask `op` is, when it's one of the tab's.
pub fn call(op: &str, asked: &Json) -> Option<Result<Op, String>> {
    if !OPS.contains(&op) {
        return None;
    }
    if op == "files_languages" {
        let extensions = asked["extensions"].as_array().map(|e| e.iter().filter_map(Json::as_str).map(|e| e.trim_start_matches('.').to_lowercase()).collect());
        return Some(extensions.map(Op::Languages).ok_or_else(|| "Which extensions?".to_string()));
    }
    let Some(workstream) = asked["workstream"].as_str().filter(|w| !w.is_empty()) else {
        return Some(Err("Which workstream?".into()));
    };
    let text = |key: &str| asked[key].as_str().map(str::to_string);
    let act = match op {
        "files_set" => Ok(Act::Set {
            query: text("query"),
            kind: asked.get("kind").map(|k| k.as_str().and_then(FileKind::of_key)),
            sort: asked.get("sort").and_then(|s| Sort::of_keys(s["key"].as_str().unwrap_or_default(), s["direction"].as_str().unwrap_or_default())),
            column: asked["column"].as_str().and_then(SortKey::of_key),
            // (A plugin's table can't hold nil: "" is no row.)
            active: asked.get("active").map(|a| a.as_str().filter(|a| !a.is_empty()).map(str::to_string)),
            scroll: asked["scroll"].as_f64(),
        }),
        "files_toggle" => text("folder").map(|folder| Act::Toggle { folder }).ok_or("Which folder?"),
        "files_folder" => text("folder").map(|folder| Act::Folder { folder }).ok_or("Which folder?"),
        "files_parent" => Ok(Act::Parent),
        "files_open" => text("id").filter(|id| !id.is_empty()).map(|id| Act::Open { id, from_tree: asked["from_tree"].as_bool() == Some(true) }).ok_or("Which file?"),
        "files_open_path" => text("path").map(|path| Act::OpenPath { path: path.trim_matches('/').to_string() }).ok_or("Which path?"),
        "files_open_folder" => text("folder").map(|folder| Act::OpenFolder { folder }).ok_or("Which folder?"),
        "files_back" => Ok(Act::Back { grid: asked["view"].as_str() == Some("grid") }),
        _ => Ok(Act::Reload),
    };
    Some(act.map(|act| Op::Tab { workstream: workstream.to_string(), act }).map_err(str::to_string))
}

/// How the open file was opened (Factory's `openFile`).
#[derive(Debug, Clone, PartialEq)]
enum Opened {
    /// From a row: its document (`documentId`) at its path.
    Id { id: String, path: String, from_tree: bool },
    /// By its path alone, found through `FindSharedFile` (`WXe`).
    Path { path: String, find: Find },
}

/// Where looking for an opened path is (`WXe`'s query).
#[derive(Debug, Clone, PartialEq, Default)]
struct Find {
    /// Its last try's ticket (0: never asked) and whether it is on its way.
    ticket: u64,
    on_way: bool,
    /// The listed version at the path it was asked at (`listedVersion`).
    listed: Option<String>,
    /// An answer has landed.
    answered: bool,
    /// The latest try failed.
    failed: bool,
    /// The live document at the path, as last found.
    found: Option<Document>,
    /// The document last found there (`previous`).
    previous: Option<Document>,
    /// Look again with the next listing (Reload, the tab drawn again).
    again: bool,
}

/// A path to look for: the workstream whose tab asks, the folder, the
/// path, the try's ticket.
#[derive(Debug, Clone, PartialEq)]
pub struct FindTry {
    pub workstream: String,
    pub space: String,
    pub path: String,
    pub ticket: u64,
}

/// A workstream's tab (`Xnu`'s `{ explorer, openFile, restore }`).
#[derive(Debug, Clone, Default)]
struct Tab {
    explorer: Explorer,
    open: Option<Opened>,
    /// The list's scroll offset to restore (`restore.scrollOffset`).
    scroll: f64,
    /// Revealed after an addition while a file was open: back shows it
    /// as revealed (`restore.pendingReveal`).
    pending_reveal: bool,
    /// A Reload waits for the listing that lands as this many have.
    reload: Option<u64>,
}

/// Every workstream's tab, and which plugins draw each.
#[derive(Default)]
pub struct Files {
    /// The workstreams (by their lead's session) whose tab plugins draw, and
    /// which plugins draw each.
    pub showing: HashMap<String, BTreeSet<String>>,
    tabs: HashMap<String, Tab>,
    /// What the highlighter knows (5.25 Q7), as the plugin sent it.
    languages: Languages,
    finds: u64,
    /// Temp-file paths written for binary documents, cached by `(id, version)`
    /// so `shown_file` hashes bytes once per document version instead of on
    /// every publish.
    shown: RefCell<HashMap<(String, String), String>>,
}

/// The shared folder of workstream `workstream` (its lead's session), from
/// the workstreams' listing (`spaceId`): none until it has one.
pub fn space_of(listing: Option<&Json>, workstream: &str) -> Option<String> {
    listing?
        .as_array()?
        .iter()
        .find(|w| w["sessionId"].as_str() == Some(workstream))?["spaceId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The live documents of `space` as last listed (a retired one counts as
/// absent, 5.25 Q10).
pub(super) fn live(folders: &Folders, space: &str) -> Vec<Document> {
    folders.documents(space).iter().filter(|d| !d.retired).cloned().collect()
}

impl Files {
    /// Plugin `plugin` drawing workstream `workstream`'s tab, or no longer.
    /// Drawn again, a path opened is looked for again (`WXe`'s `staleTime:
    /// 0`).
    pub fn show(&mut self, plugin: &str, workstream: &str, on: bool) {
        if on {
            let plugins = self.showing.entry(workstream.to_string()).or_default();
            if plugins.is_empty()
                && let Some(Opened::Path { find, .. }) = self.tabs.get_mut(workstream).and_then(|t| t.open.as_mut())
            {
                find.again = true;
            }
            plugins.insert(plugin.to_string());
        } else if let Some(plugins) = self.showing.get_mut(workstream) {
            plugins.remove(plugin);
            if plugins.is_empty() {
                self.showing.remove(workstream);
            }
        }
    }

    /// The folders to read: each drawn tab's, at the shown pace (none
    /// otherwise: 5.25 Q8).
    pub fn wanted(&self, listing: Option<&Json>) -> HashMap<String, Pace> {
        self.showing.keys().filter_map(|w| space_of(listing, w)).map(|space| (space, Pace::Shown)).collect()
    }

    /// What reads the tab's reader of a folder.
    pub fn picks() -> super::shared_folder::Picks {
        picks
    }

    /// The highlighter's extensions, as the plugin sent them.
    pub fn set_languages(&mut self, languages: Languages) -> bool {
        std::mem::replace(&mut self.languages, languages) != self.languages
    }

    /// The documents each drawn tab's open file asks to have read whole, by
    /// folder: by id, its listed version (none while it isn't listed:
    /// `tau` reads only with a version); by path, the version found.
    pub fn demands(&self, listing: Option<&Json>, folders: &Folders) -> HashMap<String, Vec<Key>> {
        let mut out: HashMap<String, Vec<Key>> = HashMap::new();
        for workstream in self.showing.keys() {
            let Some(space) = space_of(listing, workstream) else { continue };
            let keys = out.entry(space.clone()).or_default();
            let key = match self.tabs.get(workstream).and_then(|t| t.open.as_ref()) {
                Some(Opened::Id { id, .. }) => live(folders, &space).into_iter().find(|d| d.id == *id).map(|d| (d.id, d.version)),
                Some(Opened::Path { find, .. }) => find.found.as_ref().map(|d| (d.id.clone(), d.version.clone())),
                None => None,
            };
            keys.extend(key);
        }
        out
    }

    /// The paths to look for now, each drawn tab's opened by path: never
    /// asked, its listed version moved (`listedVersion` in `WXe`'s key), or
    /// asked again (Reload, drawn again); after a listing (`listed`), also
    /// one not found or failed (`refetchInterval` 15 s while not found).
    pub fn finds_due(&mut self, listing: Option<&Json>, folders: &Folders, listed: bool) -> Vec<FindTry> {
        let mut out = Vec::new();
        for workstream in self.showing.keys() {
            let Some(space) = space_of(listing, workstream) else { continue };
            let Some(Some(Opened::Path { path, find })) = self.tabs.get_mut(workstream).map(|t| t.open.as_mut()) else { continue };
            if find.on_way {
                continue;
            }
            let version = live(folders, &space).into_iter().find(|d| d.path == *path).map(|d| d.version);
            let due = find.ticket == 0 || find.again || version != find.listed || (listed && (find.found.is_none() || find.failed));
            if !due {
                continue;
            }
            self.finds += 1;
            *find = Find { ticket: self.finds, on_way: true, listed: version, again: false, ..find.clone() };
            out.push(FindTry { workstream: workstream.clone(), space, path: path.clone(), ticket: self.finds });
        }
        out.sort_by(|a, b| a.workstream.cmp(&b.workstream));
        out
    }

    /// Find `ticket` of workstream `workstream`'s opened path landed:
    /// `FindSharedFile`'s answer (`{ document }`), or none when it failed or
    /// the bound passed. Whether what's shown moved (a stale try: no).
    pub fn found(&mut self, workstream: &str, ticket: u64, answer: Option<&Json>) -> bool {
        let Some(Some(Opened::Path { find, .. })) = self.tabs.get_mut(workstream).map(|t| t.open.as_mut()) else { return false };
        if !find.on_way || find.ticket != ticket {
            return false;
        }
        find.on_way = false;
        match answer {
            Some(answer) => {
                let found = Document::of(&answer["document"]).filter(|d| !d.retired);
                find.answered = true;
                find.failed = false;
                if found.is_some() {
                    find.previous = found.clone();
                }
                find.found = found;
            }
            None => find.failed = true,
        }
        true
    }

    /// What workstream `workstream`'s tab was asked; `listing` and `folders`
    /// as now. Whether the folder is to be listed now (Factory refreshes it
    /// as a path is opened and reloads it with Reload).
    pub fn act(&mut self, workstream: &str, act: Act, listing: Option<&Json>, folders: &Folders) -> bool {
        let space = space_of(listing, workstream);
        let docs = space.as_deref().map(|s| live(folders, s)).unwrap_or_default();
        let explorer_docs: Vec<Document> = docs.iter().filter(|d| d.path != PROGRESS_PATH).cloned().collect();
        let languages = self.languages.clone();
        let tab = self.tabs.entry(workstream.to_string()).or_default();
        let at = || FolderNode::tree(&explorer_docs, &languages).resolve(&tab.explorer.folder).path.clone();
        match act {
            Act::Set { query, kind, sort, column, active, scroll } => {
                let e = &mut tab.explorer;
                if let Some(query) = query {
                    e.query = query;
                    tab.scroll = 0.0;
                }
                if let Some(kind) = kind {
                    e.kind = kind;
                    tab.scroll = 0.0;
                }
                if let Some(sort) = sort {
                    e.sort = sort;
                }
                if let Some(column) = column {
                    e.sort = e.sort.toggled(column);
                }
                if let Some(active) = active {
                    e.active = active;
                }
                if let Some(scroll) = scroll {
                    tab.scroll = scroll;
                }
                false
            }
            Act::Toggle { folder } => {
                let e = &mut tab.explorer;
                if !e.expanded.remove(&folder) {
                    e.expanded.insert(folder.clone());
                }
                e.active = Some(folder_id(&folder));
                false
            }
            Act::Folder { folder } => {
                // (`XAo`'s `onOpenFolder`: the crumb's child on the way to
                // the folder on show made active; entering a child, none.)
                let from = at();
                tab.explorer = tab.explorer.entered(&folder, shared_files::toward(&folder, &from));
                tab.scroll = 0.0;
                false
            }
            Act::Parent => {
                let from = at();
                if !tab.explorer.query.trim().is_empty() || from.is_empty() {
                    return false;
                }
                tab.explorer = tab.explorer.entered(parent(&from), Some(folder_id(&from)));
                tab.scroll = 0.0;
                false
            }
            Act::Open { id, from_tree } => {
                let Some(d) = docs.iter().find(|d| d.id == id) else { return false };
                tab.open = Some(Opened::Id { id, path: d.path.clone(), from_tree });
                false
            }
            Act::OpenPath { path } => {
                if shared_files::is_folder(&docs, &path) {
                    tab.explorer = tab.explorer.moved_to(&path, &path);
                    tab.open = None;
                    tab.pending_reveal = false;
                    tab.scroll = 0.0;
                } else {
                    tab.open = Some(Opened::Path { path, find: Find::default() });
                }
                true
            }
            Act::OpenFolder { folder } => {
                let from = tab.open.as_ref().map(|o| o.path().to_string()).unwrap_or_default();
                tab.explorer = tab.explorer.moved_to(&folder, &from);
                tab.open = None;
                tab.pending_reveal = false;
                tab.scroll = 0.0;
                false
            }
            Act::Back { grid } => {
                let Some(open) = tab.open.take() else { return false };
                if std::mem::take(&mut tab.pending_reveal) {
                    tab.scroll = 0.0;
                    return false;
                }
                let back = tab.explorer.back_from(open.path(), grid, &languages);
                let same = back.folder == tab.explorer.folder && back.query == tab.explorer.query && back.kind == tab.explorer.kind;
                if !same {
                    tab.scroll = 0.0;
                }
                tab.explorer = back;
                false
            }
            Act::Reload => {
                let Some(space) = &space else { return false };
                // (Done once a listing asked now has landed: the one on its
                // way, if any, left before this.)
                let (landed, busy) = folders.listings(space);
                tab.reload = Some(landed + if busy { 2 } else { 1 });
                if let Some(Opened::Path { find, .. }) = tab.open.as_mut() {
                    find.again = true;
                }
                true
            }
        }
    }

    /// An addition's files revealed (`m`, for B16d): `folder` on show from
    /// `path` with no type filter, and, with a file open, shown so once it's
    /// left (`pendingReveal`).
    pub fn reveal(&mut self, workstream: &str, folder: &str, path: &str) {
        let tab = self.tabs.entry(workstream.to_string()).or_default();
        tab.explorer = Explorer { kind: None, ..tab.explorer.clone() }.moved_to(folder, path);
        tab.scroll = 0.0;
        tab.pending_reveal = tab.open.is_some();
    }

    /// What's published for each drawn tab, by its workstream: `{ key,
    /// space?, state, truncated, can_add, explorer, open? }`
    /// (files_bridge.rs says what each holds).
    pub fn published(&self, listing: Option<&Json>, folders: &Folders) -> serde_json::Map<String, Json> {
        let mut out = serde_json::Map::new();
        for workstream in self.showing.keys() {
            let default = Tab::default();
            let tab = self.tabs.get(workstream).unwrap_or(&default);
            let mut view = self.view(tab, space_of(listing, workstream).as_deref(), folders);
            let mut hasher = DefaultHasher::new();
            view.to_string().hash(&mut hasher);
            view["key"] = json!(format!("{:x}", hasher.finish()));
            out.insert(workstream.clone(), view);
        }
        out
    }

    fn view(&self, tab: &Tab, space: Option<&str>, folders: &Folders) -> Json {
        let docs = space.map(|s| live(folders, s)).unwrap_or_default();
        // (No folder yet: nothing listed, nothing pending, `bgn` R:899190.)
        let listed = space.is_some_and(|s| folders.has_listing(s));
        let failed = space.is_some_and(|s| folders.listing(s) == Listing::Failed);
        let pending = space.is_some() && !listed && !failed;
        let error = failed && !listed;
        let truncated = space.is_some_and(|s| folders.truncated(s));
        let explorer_docs: Vec<Document> = docs.iter().filter(|d| d.path != PROGRESS_PATH).cloned().collect();
        let state = if !explorer_docs.is_empty() {
            "ready"
        } else if pending {
            "loading"
        } else if error {
            "error"
        } else {
            "empty"
        };
        let open = tab.open.as_ref().map(|open| {
            let folder = Folder { space: space.unwrap_or_default(), docs: &docs, pending, error, truncated };
            open_view(open, &folder, folders, &self.languages, &self.shown, tab.reload.is_some_and(|r| space.is_some_and(|s| folders.listings(s).0 < r)))
        });
        json!({
            "space": space,
            "state": state,
            "truncated": truncated,
            // (`onAddFiles` is offered with a folder, `Uau`; B16d adds
            // whether an addition is running.)
            "can_add": space.is_some(),
            "explorer": explorer_view(tab, &explorer_docs, &self.languages),
            "open": open,
        })
    }
}

impl Opened {
    fn path(&self) -> &str {
        match self {
            Opened::Id { path, .. } | Opened::Path { path, .. } => path,
        }
    }
}

/// The explorer as drawn (`Ooc` R:555457).
fn explorer_view(tab: &Tab, docs: &[Document], languages: &Languages) -> Json {
    let e = &tab.explorer;
    let root = FolderNode::tree(docs, languages);
    let folder = root.resolve(&e.folder);
    let searching = !e.query.trim().is_empty();
    let rows = if searching { shared_files::search_rows(&root, &e.query, e.kind, e.sort) } else { shared_files::folder_rows(folder, &e.expanded, e.kind, e.sort) };
    let empty = (!docs.is_empty() && rows.is_empty()).then_some(if searching { "no_matching" } else { "no_kind" });
    // (No path row while searching: the results' count instead.)
    let path_crumbs: Vec<Json> =
        if searching { Vec::new() } else { crumbs(&folder.path).into_iter().map(|(name, path)| json!({ "name": name, "path": path })).collect() };
    let add_folder = if searching { "" } else { folder.path.as_str() };
    json!({
        "folder": folder.path,
        "folder_name": folder.name,
        "query": e.query,
        "searching": searching,
        "results": searching.then_some(rows.len()),
        "kind": e.kind.map(FileKind::key),
        "kinds": shared_files::kind_options(&root, e.kind).into_iter().map(FileKind::key).collect::<Vec<_>>(),
        "clear_filters": e.kind.is_some(),
        "sort": sort_json(e.sort),
        "sorts": Sort::OPTIONS.into_iter().map(sort_json).collect::<Vec<_>>(),
        "expanded": e.expanded,
        "active": e.active,
        "scroll": tab.scroll,
        "crumbs": path_crumbs,
        "parent": (!searching && !folder.path.is_empty()).then(|| parent(&folder.path)),
        "add_folder": add_folder,
        "empty": empty,
        "rows": rows.iter().map(row_json).collect::<Vec<_>>(),
    })
}

fn sort_json(sort: Sort) -> Json {
    json!({ "key": sort.key.key(), "direction": sort.direction.key() })
}

/// A row of the list (a tile of the grid: the rows of depth 0), as `$ic`'s
/// and `zAo`'s rows hold it.
fn row_json(row: &Row) -> Json {
    let modified = (row.updated_ms > 0).then_some(row.updated_ms);
    match &row.item {
        RowItem::Folder { expanded, item_count } => json!({
            "id": row.id(), "type": "folder", "name": row.name, "path": row.path, "depth": row.depth,
            "modified": modified, "expanded": expanded, "items": item_count,
        }),
        RowItem::File { document, kind } => json!({
            "id": row.id(), "type": "file", "name": row.name, "path": row.path, "depth": row.depth,
            "modified": modified, "kind": kind.key(), "folder_path": parent(&row.path), "document": document.id,
        }),
    }
}

/// A folder as the open file reads it.
struct Folder<'a> {
    space: &'a str,
    docs: &'a [Document],
    pending: bool,
    error: bool,
    truncated: bool,
}

/// The open file as drawn (`Nau`, `zoc` R:556283): how it was opened, its
/// state (`fileState`), whether a Deleted one still shows its last version,
/// whether it is reloading, and the document for Zeron's file viewer (5.25
/// Q5: its states and words), none while a banner says it all.
fn open_view<'a>(
    open: &'a Opened,
    folder: &'a Folder<'a>,
    folders: &'a Folders,
    languages: &Languages,
    shown: &RefCell<HashMap<(String, String), String>>,
    reloading: bool,
) -> Json {
    let space = folder.space;
    let read_of = |d: &'a Document| folders.contents(space, &d.id, &d.version).map(|c| (d.id.as_str(), d.version.as_str(), c));
    let last_of = |id: &str| folders.last_read(space).filter(|(last, _, _)| *last == id);
    let (state, by, id, path, read, failed, reading) = match open {
        Opened::Id { id, path, .. } => {
            let d = folder.docs.iter().find(|d| d.id == *id);
            let read = d.and_then(read_of).or_else(|| last_of(id));
            // (`C`: listed in full, and not in it.)
            let deleted = !folder.pending && !folder.error && !folder.truncated && d.is_none();
            // (`S`: not listed, the listing short of it, nothing read.)
            let unlisted = d.is_none() && !folder.pending && !deleted && read.is_none();
            let failed = d.is_some_and(|d| folders.failed(space, &d.id, &d.version)) || unlisted;
            let reading = d.is_some_and(|d| folders.reading(space, &d.id, &d.version));
            let state = if deleted { "deleted" } else { "present" };
            (state, "id", Some(id.as_str()), d.map_or(path.as_str(), |d| d.path.as_str()), read, failed, reading)
        }
        Opened::Path { path, find } => {
            let shown = find.found.as_ref().or(find.previous.as_ref());
            let read = shown.and_then(|d| find.found.as_ref().and_then(read_of).or_else(|| last_of(&d.id)));
            let state = if find.found.is_some() || find.failed || !find.answered {
                "present"
            } else if find.previous.is_some() {
                "deleted"
            } else if folder.pending {
                "present"
            } else {
                "missing"
            };
            let failed = find.failed || find.found.as_ref().is_some_and(|d| folders.failed(space, &d.id, &d.version));
            let reading = find.on_way || find.found.as_ref().is_some_and(|d| folders.reading(space, &d.id, &d.version));
            // (Its id once found, for Download: `downloadFile`.)
            (state, "path", shown.map(|d| d.id.as_str()), path.as_str(), read, failed, reading)
        }
    };
    let banner = state != "present";
    let doc = match read {
        Some((_, _, Some(Contents::Text(text)))) => Some(json!({ "path": path, "state": "ready", "text": text })),
        Some((doc_id, doc_version, Some(Contents::Bytes { content_type, bytes }))) => Some(json!({
            "path": path,
            "state": "binary",
            "content_type": content_type,
            "size": bytes.len(),
            "file": shown_file(shown, doc_id, doc_version, content_type, bytes),
        })),
        // (Read, and nothing there: as Factory's 404 read, an error.)
        Some((_, _, None)) => Some(json!({ "path": path, "state": "error" })),
        None if banner => None,
        None if failed => Some(json!({ "path": path, "state": "error" })),
        None => Some(json!({ "path": path, "state": "loading" })),
    };
    let from_tree = matches!(open, Opened::Id { from_tree: true, .. });
    json!({
        "by": by,
        "id": id,
        "path": path,
        "name": file_name(path),
        "kind": FileKind::of(path, languages).key(),
        "crumbs": crumbs(parent(path)).into_iter().map(|(name, path)| json!({ "name": name, "path": path })).collect::<Vec<_>>(),
        "from_tree": from_tree,
        "file_state": state,
        // (Deleted: "You're viewing its last version." with something to
        // show, else "Its contents are no longer available.")
        "last_version": state == "deleted" && matches!(read, Some((_, _, Some(_)))),
        "reloading": reloading || reading,
        "doc": doc,
        // The tree beside the file (`Goc`): every file of the folder, by
        // path, and its id to open it by.
        "tree": folder.docs.iter().filter(|d| d.path != PROGRESS_PATH).map(|d| json!({ "path": d.path, "id": d.id })).collect::<Vec<_>>(),
    })
}

/// Where an image's or a PDF's bytes are shown from (B16c): a file of its
/// own in the temp folder, named by its bytes, so Zeron's image view and
/// the plugin's web view read it as Factory's `Foc` and `Uoc` read a blob.
/// Written once and cached by `(id, version)`; none for any other kind
/// (`$oc`: "Could not show this file").
fn shown_file(cache: &RefCell<HashMap<(String, String), String>>, id: &str, version: &str, content_type: &str, bytes: &[u8]) -> Option<String> {
    let ext = match content_type {
        "application/pdf" => "pdf",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/bmp" => "bmp",
        _ => return None,
    };
    let key = (id.to_string(), version.to_string());
    if let Some(path) = cache.borrow().get(&key).filter(|p| std::path::Path::new(p.as_str()).is_file()) {
        return Some(path.clone());
    }
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    let dir = std::env::temp_dir().join("zeron-droid-files");
    let file = dir.join(format!("{:016x}-{}.{ext}", hasher.finish(), bytes.len()));
    if !file.exists() {
        std::fs::create_dir_all(&dir).ok()?;
        std::fs::write(&file, bytes).ok()?;
    }
    let path = file.to_string_lossy().into_owned();
    cache.borrow_mut().insert(key, path.clone());
    Some(path)
}

#[cfg(test)]
mod tests;
