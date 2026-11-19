//! What a workstream's Shared files tab shows of its shared folder, decided
//! as the Factory desktop app's explorer decides it (`renderer-index.js`,
//! R:552740-553270): the folder tree built from document paths (`Nic`), the
//! kind of each file (`dRe`), the rows of a folder with its expanded folders
//! (`$ic`) or of a search (`Hic`), the sort (`HAo`, `Qic`, `Rqn`), the folder
//! path (`Uic`, `Hie`), and where the explorer goes when a folder or a file
//! is left or entered (`OKe`, `Jic`, `$Ao`). Carried from the frozen GPUI
//! app's `crates/ui/src/harness/shared_files.rs` with its tests (B16a), with
//! what GPUI left out of Factory's (5.25 Q9): a file row's folder path for
//! search rows and grid tiles, and the explorer's moves. Pure rules: files.rs
//! keeps the state and publishes.
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashSet};

use super::shared_folder::Document;

/// The extensions zgx's highlighter knows (`ds/syntax`), lowercase, as the
/// plugin sends them once (5.25 Q7): a file is Code when its extension is
/// one (Factory asks highlight.js, `vY`).
pub type Languages = HashSet<String>;

/// A file's kind, in the order the type filter and the Kind sort use (`yrn`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum FileKind {
    Markdown,
    Text,
    Data,
    Code,
    Image,
    Pdf,
    Other,
}

impl FileKind {
    pub const ALL: [FileKind; 7] =
        [FileKind::Markdown, FileKind::Text, FileKind::Data, FileKind::Code, FileKind::Image, FileKind::Pdf, FileKind::Other];

    /// `dRe`: Markdown by extension (`AY`); an image or PDF by its file
    /// type's extensions (`fic`, `hic`), only with a dot in the name
    /// (`Pic`); then plain text (`pic`), data (`gic`), code (an extension
    /// the highlighter knows), else other. The extension is the lowercase
    /// name after its last dot, or the whole name without one (`QAo`).
    pub fn of(path: &str, languages: &Languages) -> Self {
        let name = file_name(path);
        let lower = name.to_ascii_lowercase();
        if ["md", "mdx", "markdown"].iter().any(|ext| lower.ends_with(&format!(".{ext}"))) {
            return FileKind::Markdown;
        }
        let ext = lower.rsplit('.').next().unwrap_or_default();
        if name.contains('.') {
            if matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp") {
                return FileKind::Image;
            }
            if ext == "pdf" {
                return FileKind::Pdf;
            }
        }
        if matches!(ext, "log" | "text" | "txt") {
            FileKind::Text
        } else if matches!(ext, "csv" | "ini" | "json" | "jsonl" | "ndjson" | "toml" | "tsv" | "xml" | "yaml" | "yml") {
            FileKind::Data
        } else if languages.contains(ext) {
            FileKind::Code
        } else {
            FileKind::Other
        }
    }

    /// Its key, as the plugin words it (`missionFilesExplorer.kinds.<key>`,
    /// `Crn`) and as a filter names it.
    pub fn key(self) -> &'static str {
        match self {
            FileKind::Markdown => "markdown",
            FileKind::Text => "text",
            FileKind::Data => "data",
            FileKind::Code => "code",
            FileKind::Image => "image",
            FileKind::Pdf => "pdf",
            FileKind::Other => "other",
        }
    }

    /// The kind a filter's key names (`Moc`): none for "all" or anything
    /// else.
    pub fn of_key(key: &str) -> Option<FileKind> {
        Self::ALL.into_iter().find(|k| k.key() == key)
    }

    fn rank(self) -> i32 {
        Self::ALL.iter().position(|k| *k == self).unwrap_or_default() as i32
    }
}

/// What a sort orders by (`Fb`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortKey {
    Name,
    Modified,
    Kind,
}

impl SortKey {
    pub fn key(self) -> &'static str {
        match self {
            SortKey::Name => "name",
            SortKey::Modified => "modified",
            SortKey::Kind => "kind",
        }
    }

    pub fn of_key(key: &str) -> Option<SortKey> {
        [SortKey::Name, SortKey::Modified, SortKey::Kind].into_iter().find(|k| k.key() == key)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Asc,
    Desc,
}

impl Direction {
    pub fn key(self) -> &'static str {
        match self {
            Direction::Asc => "asc",
            Direction::Desc => "desc",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sort {
    pub key: SortKey,
    pub direction: Direction,
}

impl Default for Sort {
    /// `dic.sort`: Name A–Z.
    fn default() -> Self {
        Sort { key: SortKey::Name, direction: Direction::Asc }
    }
}

impl Sort {
    /// The sort menu, in its order (`Rqn`): Name A–Z, Name Z–A, Newest
    /// first, Oldest first, Kind, Kind reversed.
    pub const OPTIONS: [Sort; 6] = [
        Sort { key: SortKey::Name, direction: Direction::Asc },
        Sort { key: SortKey::Name, direction: Direction::Desc },
        Sort { key: SortKey::Modified, direction: Direction::Desc },
        Sort { key: SortKey::Modified, direction: Direction::Asc },
        Sort { key: SortKey::Kind, direction: Direction::Asc },
        Sort { key: SortKey::Kind, direction: Direction::Desc },
    ];

    /// A column header's click (`Qic`): another column starts in its own
    /// direction (`uic`: newest first for Modified), the same one flips.
    pub fn toggled(self, key: SortKey) -> Sort {
        if self.key != key {
            let direction = if key == SortKey::Modified { Direction::Desc } else { Direction::Asc };
            Sort { key, direction }
        } else {
            let direction = if self.direction == Direction::Asc { Direction::Desc } else { Direction::Asc };
            Sort { key, direction }
        }
    }

    /// One of the menu's six by its key and direction (`o3t`'s value);
    /// none for any other.
    pub fn of_keys(key: &str, direction: &str) -> Option<Sort> {
        Self::OPTIONS.into_iter().find(|s| s.key.key() == key && s.direction.key() == direction)
    }
}

/// A file in the tree.
#[derive(Debug, Clone, PartialEq)]
pub struct FileNode {
    pub document: Document,
    pub kind: FileKind,
    pub name: String,
    pub updated_ms: i64,
}

/// A folder: its own files and folders, the kinds anywhere under it, and
/// its newest change (`Bqn`, `Dqn`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct FolderNode {
    pub name: String,
    pub path: String,
    pub files: Vec<FileNode>,
    pub folders: BTreeMap<String, FolderNode>,
    pub kinds: BTreeSet<FileKind>,
    pub updated_ms: i64,
}

impl FolderNode {
    fn new(path: &str) -> Self {
        FolderNode { name: file_name(path).to_owned(), path: path.to_owned(), ..Default::default() }
    }

    fn note(&mut self, file: &FileNode) {
        self.kinds.insert(file.kind);
        self.updated_ms = self.updated_ms.max(file.updated_ms);
    }

    /// The tree of `documents` (`Nic`).
    pub fn tree(documents: &[Document], languages: &Languages) -> FolderNode {
        let mut root = FolderNode::new("");
        for document in documents {
            let file = FileNode {
                kind: FileKind::of(&document.path, languages),
                name: file_name(&document.path).to_owned(),
                updated_ms: document.updated_at.as_deref().and_then(parse_ms).unwrap_or_default(),
                document: document.clone(),
            };
            let mut folder = &mut root;
            folder.note(&file);
            let segments: Vec<&str> = document.path.split('/').collect();
            for segment in &segments[..segments.len() - 1] {
                let path = if folder.path.is_empty() { (*segment).to_owned() } else { format!("{}/{segment}", folder.path) };
                folder = folder.folders.entry((*segment).to_owned()).or_insert_with(|| FolderNode::new(&path));
                folder.note(&file);
            }
            folder.files.push(file);
        }
        root
    }

    /// The folder at `path`, or the deepest one of it that still exists
    /// (`Fic`): a folder whose files went away falls back to its parent.
    pub fn resolve(&self, path: &str) -> &FolderNode {
        let mut folder = self;
        for segment in path.split('/').filter(|s| !s.is_empty()) {
            match folder.folders.get(segment) {
                Some(next) => folder = next,
                None => break,
            }
        }
        folder
    }

    fn shown_folders(&self, kind: Option<FileKind>) -> Vec<&FolderNode> {
        self.folders.values().filter(|f| kind.is_none_or(|k| f.kinds.contains(&k))).collect()
    }

    fn shown_files(&self, kind: Option<FileKind>) -> Vec<&FileNode> {
        self.files.iter().filter(|f| kind.is_none_or(|k| f.kind == k)).collect()
    }

    /// The items a folder row or tile counts (`itemCount`).
    pub fn item_count(&self, kind: Option<FileKind>) -> usize {
        self.shown_folders(kind).len() + self.shown_files(kind).len()
    }

    fn all_files<'a>(&'a self, out: &mut Vec<&'a FileNode>) {
        out.extend(self.files.iter());
        for folder in self.folders.values() {
            folder.all_files(out);
        }
    }
}

/// A row of the list or a tile of the grid.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub depth: usize,
    pub name: String,
    pub path: String,
    pub updated_ms: i64,
    pub item: RowItem,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RowItem {
    Folder { expanded: bool, item_count: usize },
    File { document: Document, kind: FileKind },
}

impl Row {
    /// The row's id (`aW`): its type and path.
    pub fn id(&self) -> String {
        match self.item {
            RowItem::Folder { .. } => folder_id(&self.path),
            RowItem::File { .. } => file_id(&self.path),
        }
    }
}

/// A folder row's id (`aW(Gv.Folder, path)`).
pub fn folder_id(path: &str) -> String {
    format!("folder:{path}")
}

/// A file row's id (`aW(Gv.File, path)`).
pub fn file_id(path: &str) -> String {
    format!("file:{path}")
}

/// What `HAo` compares: folders rank before every kind.
struct SortItem<'a> {
    name: &'a str,
    path: &'a str,
    updated_ms: i64,
    kind_rank: i32,
}

fn compare(sort: Sort, a: &SortItem, b: &SortItem) -> Ordering {
    let by_name = natural_cmp(a.name, b.name);
    let primary = match sort.key {
        SortKey::Modified => a.updated_ms.cmp(&b.updated_ms),
        SortKey::Kind => a.kind_rank.cmp(&b.kind_rank),
        SortKey::Name => by_name,
    };
    if primary != Ordering::Equal {
        return if sort.direction == Direction::Asc { primary } else { primary.reverse() };
    }
    by_name.then_with(|| a.path.cmp(b.path))
}

fn folder_item(f: &FolderNode) -> SortItem<'_> {
    SortItem { name: &f.name, path: &f.path, updated_ms: f.updated_ms, kind_rank: -1 }
}

fn file_item(f: &FileNode) -> SortItem<'_> {
    SortItem { name: &f.name, path: &f.document.path, updated_ms: f.updated_ms, kind_rank: f.kind.rank() }
}

fn file_row(file: &FileNode, depth: usize) -> Row {
    Row {
        depth,
        name: file.name.clone(),
        path: file.document.path.clone(),
        updated_ms: file.updated_ms,
        item: RowItem::File { document: file.document.clone(), kind: file.kind },
    }
}

/// A folder's rows (`$ic`): its folders, then its files, each sorted; an
/// expanded folder's rows follow it one level deeper. The grid expands
/// nothing (`expandedFolders: Grid ? []`), so its tiles are the rows of
/// depth 0.
pub fn folder_rows(folder: &FolderNode, expanded: &BTreeSet<String>, kind: Option<FileKind>, sort: Sort) -> Vec<Row> {
    fn walk(folder: &FolderNode, depth: usize, expanded: &BTreeSet<String>, kind: Option<FileKind>, sort: Sort, out: &mut Vec<Row>) {
        let mut folders = folder.shown_folders(kind);
        folders.sort_by(|a, b| compare(sort, &folder_item(a), &folder_item(b)));
        let mut files = folder.shown_files(kind);
        files.sort_by(|a, b| compare(sort, &file_item(a), &file_item(b)));
        for sub in folders {
            let open = expanded.contains(&sub.path);
            out.push(Row {
                depth,
                name: sub.name.clone(),
                path: sub.path.clone(),
                updated_ms: sub.updated_ms,
                item: RowItem::Folder { expanded: open, item_count: sub.item_count(kind) },
            });
            if open {
                walk(sub, depth + 1, expanded, kind, sort, out);
            }
        }
        out.extend(files.into_iter().map(|f| file_row(f, depth)));
    }
    let mut rows = Vec::new();
    walk(folder, 0, expanded, kind, sort, &mut rows);
    rows
}

/// A search's rows (`Hic`): every file whose path holds the query, any case.
pub fn search_rows(root: &FolderNode, query: &str, kind: Option<FileKind>, sort: Sort) -> Vec<Row> {
    let needle = query.trim().to_lowercase();
    let mut files = Vec::new();
    root.all_files(&mut files);
    files.retain(|f| kind.is_none_or(|k| f.kind == k) && f.document.path.to_lowercase().contains(&needle));
    files.sort_by(|a, b| compare(sort, &file_item(a), &file_item(b)));
    files.into_iter().map(|f| file_row(f, 0)).collect()
}

/// The type filter's choices after "All types" (`We`): the kinds present,
/// and the one chosen even when none is left.
pub fn kind_options(root: &FolderNode, chosen: Option<FileKind>) -> Vec<FileKind> {
    FileKind::ALL.into_iter().filter(|k| root.kinds.contains(k) || Some(*k) == chosen).collect()
}

/// The folder path's crumbs (`Uic`): each segment with the path up to it.
pub fn crumbs(path: &str) -> Vec<(String, String)> {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    (0..segments.len()).map(|i| (segments[i].to_owned(), segments[..=i].join("/"))).collect()
}

/// A path's folder (`Hie`).
pub fn parent(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// A path's last segment (`Elt`).
pub fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The folder row in `folder` on the way to `path` (`aW(Gv.Folder,
/// WAo(folder, path))`): a crumb's active row. None when `path` isn't
/// deeper than `folder`.
pub fn toward(folder: &str, path: &str) -> Option<String> {
    child_toward(folder, path).map(|child| folder_id(&child))
}

/// The child of `folder` on the way to `path` (`WAo`): none when `path`
/// isn't deeper than `folder`.
fn child_toward(folder: &str, path: &str) -> Option<String> {
    let depth = if folder.is_empty() { 0 } else { folder.split('/').count() };
    let segments: Vec<&str> = if path.is_empty() { Vec::new() } else { path.split('/').collect() };
    (segments.len() > depth).then(|| segments[..=depth].join("/"))
}

/// The explorer's own state (`dic`), kept per workstream (`tgn`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Explorer {
    pub folder: String,
    pub expanded: BTreeSet<String>,
    pub query: String,
    pub kind: Option<FileKind>,
    pub sort: Sort,
    pub active: Option<String>,
}

impl Explorer {
    /// Folder `folder` on show, coming from `from` (`OKe`): the search
    /// cleared, and the active row the file `from` names when it lies right
    /// in `folder`, else the folder in `folder` on the way to `from`, else
    /// none.
    pub fn moved_to(&self, folder: &str, from: &str) -> Explorer {
        let active = if from != folder && parent(from) == folder {
            Some(file_id(from))
        } else {
            child_toward(folder, from).map(|child| folder_id(&child))
        };
        Explorer { active, folder: folder.to_owned(), query: String::new(), ..self.clone() }
    }

    /// Folder `folder` entered with row `active` active (`Me`): a crumb, a
    /// grid tile, the parent. The search is left as it is.
    pub fn entered(&self, folder: &str, active: Option<String>) -> Explorer {
        Explorer { active, folder: folder.to_owned(), ..self.clone() }
    }

    /// Whether the file at `path` is among the rows this state shows (`Yic`),
    /// the grid expanding no folder.
    pub fn shows(&self, path: &str, grid: bool, languages: &Languages) -> bool {
        if self.kind.is_some_and(|k| k != FileKind::of(path, languages)) {
            return false;
        }
        let query = self.query.trim().to_lowercase();
        if !query.is_empty() {
            return path.to_lowercase().contains(&query);
        }
        if !self.folder.is_empty() && !path.starts_with(&format!("{}/", self.folder)) {
            return false;
        }
        let mut at = parent(path);
        while at != self.folder {
            if grid || !self.expanded.contains(at) {
                return false;
            }
            at = parent(at);
        }
        true
    }

    /// The explorer back from the file at `path` (`Jic`): its row active,
    /// and, when the explorer as it was doesn't show it, its folder on show,
    /// the search cleared, and the type filter kept only if the file is of
    /// that kind.
    pub fn back_from(&self, path: &str, grid: bool, languages: &Languages) -> Explorer {
        let active = Some(file_id(path));
        if self.shows(path, grid, languages) {
            return Explorer { active, ..self.clone() };
        }
        let kind = self.kind.filter(|k| *k == FileKind::of(path, languages));
        Explorer { active, folder: parent(path).to_owned(), kind, query: String::new(), ..self.clone() }
    }
}

/// Whether `path` names a folder of `documents` (`$Ao`): the root, or a
/// path no document has that some document lies under.
pub fn is_folder(documents: &[Document], path: &str) -> bool {
    path.is_empty() || (!documents.iter().any(|d| d.path == path) && documents.iter().any(|d| d.path.starts_with(&format!("{path}/"))))
}

fn parse_ms(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|t| t.timestamp_millis())
}

/// `Intl.Collator(locale, {numeric: true, sensitivity: "base"})`: case
/// ignored, runs of digits compared as numbers.
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let take = |it: &mut std::iter::Peekable<std::str::Chars>| {
                    let mut digits = String::new();
                    while let Some(c) = it.peek().copied().filter(char::is_ascii_digit) {
                        digits.push(c);
                        it.next();
                    }
                    digits
                };
                let (da, db) = (take(&mut a), take(&mut b));
                let (ta, tb) = (da.trim_start_matches('0'), db.trim_start_matches('0'));
                let order = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb));
                if order != Ordering::Equal {
                    return order;
                }
            }
            (Some(x), Some(y)) => {
                let order = x.to_lowercase().cmp(y.to_lowercase());
                if order != Ordering::Equal {
                    return order;
                }
                a.next();
                b.next();
            }
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn doc(path: &str, updated: &str) -> Document {
        Document {
            id: format!("id-{path}"),
            path: path.into(),
            version: "1".into(),
            retired: false,
            file: false,
            updated_at: Some(updated.into()),
        }
    }

    /// What zgx's highlighter knows, as far as these tests need.
    pub fn languages() -> Languages {
        ["rs", "luau", "ts", "py"].into_iter().map(str::to_string).collect()
    }

    fn names(rows: &[Row]) -> Vec<String> {
        rows.iter().map(|r| format!("{}{}", "  ".repeat(r.depth), r.name)).collect()
    }

    pub fn sample_docs() -> Vec<Document> {
        vec![
            doc("notes/plan.md", "2026-11-01T10:00:00Z"),
            doc("notes/day10.txt", "2026-11-03T10:00:00Z"),
            doc("notes/day9.txt", "2026-11-02T10:00:00Z"),
            doc("README.md", "2026-10-30T10:00:00Z"),
            doc("shots/home.png", "2026-11-04T10:00:00Z"),
            doc("data/rows.csv", "2026-10-29T10:00:00Z"),
        ]
    }

    fn sample() -> FolderNode {
        FolderNode::tree(&sample_docs(), &languages())
    }

    #[test]
    fn kinds_follow_the_desktop_explorers_rules() {
        let l = languages();
        assert_eq!(FileKind::of("a/b.MD", &l), FileKind::Markdown);
        assert_eq!(FileKind::of("x.jpeg", &l), FileKind::Image);
        assert_eq!(FileKind::of("spec.pdf", &l), FileKind::Pdf);
        assert_eq!(FileKind::of("run.log", &l), FileKind::Text);
        assert_eq!(FileKind::of("config.yaml", &l), FileKind::Data);
        assert_eq!(FileKind::of("Cargo.toml", &l), FileKind::Data, "data is checked before code");
        assert_eq!(FileKind::of("main.rs", &l), FileKind::Code);
        assert_eq!(FileKind::of("LICENSE", &l), FileKind::Other);
        assert_eq!(FileKind::of("png", &l), FileKind::Other, "an image needs a dot");
    }

    #[test]
    fn code_is_what_the_highlighter_the_plugin_named_knows() {
        // Before the plugin has sent its languages, nothing is Code.
        assert_eq!(FileKind::of("main.rs", &Languages::new()), FileKind::Other);
        // `QAo`: a name without a dot is its own extension.
        assert_eq!(FileKind::of("src/rs", &languages()), FileKind::Code);
        assert_eq!(FileKind::of("lib.RS", &languages()), FileKind::Code, "any case");
    }

    #[test]
    fn a_folder_lists_its_folders_first_then_its_files_by_name() {
        let root = sample();
        let rows = folder_rows(&root, &BTreeSet::new(), None, Sort::default());
        assert_eq!(names(&rows), ["data", "notes", "shots", "README.md"]);
        let RowItem::Folder { item_count, expanded } = rows[1].item else { panic!() };
        assert_eq!((item_count, expanded), (3, false));
    }

    #[test]
    fn an_expanded_folder_shows_its_rows_under_it_with_numbers_in_order() {
        let root = sample();
        let expanded = BTreeSet::from(["notes".to_owned()]);
        let rows = folder_rows(&root, &expanded, None, Sort::default());
        assert_eq!(names(&rows), ["data", "notes", "  day9.txt", "  day10.txt", "  plan.md", "shots", "README.md"]);
    }

    #[test]
    fn newest_first_orders_folders_by_their_newest_file() {
        let root = sample();
        let newest = Sort { key: SortKey::Modified, direction: Direction::Desc };
        let rows = folder_rows(&root, &BTreeSet::new(), None, newest);
        assert_eq!(names(&rows), ["shots", "notes", "data", "README.md"]);
    }

    #[test]
    fn a_type_filter_keeps_only_folders_holding_that_kind() {
        let root = sample();
        let rows = folder_rows(&root, &BTreeSet::new(), Some(FileKind::Markdown), Sort::default());
        assert_eq!(names(&rows), ["notes", "README.md"]);
        assert_eq!(kind_options(&root, None), [FileKind::Markdown, FileKind::Text, FileKind::Data, FileKind::Image]);
        assert!(kind_options(&root, Some(FileKind::Pdf)).contains(&FileKind::Pdf));
    }

    #[test]
    fn a_search_matches_whole_paths_flat() {
        let root = sample();
        let rows = search_rows(&root, " NOTES/day ", None, Sort::default());
        assert_eq!(names(&rows), ["day9.txt", "day10.txt"]);
        assert!(rows.iter().all(|r| r.depth == 0));
    }

    #[test]
    fn a_folder_that_went_away_falls_back_to_what_is_left() {
        let root = sample();
        assert_eq!(root.resolve("notes").path, "notes");
        assert_eq!(root.resolve("notes/gone/deeper").path, "notes");
        assert_eq!(root.resolve("").path, "");
    }

    #[test]
    fn column_clicks_sort_as_factorys_headers_do() {
        let name = Sort::default();
        assert_eq!(name.toggled(SortKey::Name).direction, Direction::Desc);
        assert_eq!(name.toggled(SortKey::Modified), Sort { key: SortKey::Modified, direction: Direction::Desc });
        assert_eq!(name.toggled(SortKey::Kind), Sort { key: SortKey::Kind, direction: Direction::Asc });
        assert_eq!(Sort::of_keys("modified", "asc"), Some(Sort { key: SortKey::Modified, direction: Direction::Asc }));
        assert_eq!(Sort::of_keys("size", "asc"), None);
    }

    #[test]
    fn the_folder_path_reads_as_crumbs() {
        assert_eq!(crumbs("a/b/c"), [("a".to_owned(), "a".to_owned()), ("b".into(), "a/b".into()), ("c".into(), "a/b/c".into())]);
        assert_eq!(parent("a/b/c.md"), "a/b");
        assert_eq!(parent("c.md"), "");
    }

    #[test]
    fn moving_to_a_folder_makes_the_way_back_active() {
        let state = Explorer { query: "x".into(), ..Default::default() };
        // A file right in the folder: its row.
        let at = state.moved_to("notes", "notes/plan.md");
        assert_eq!((at.folder.as_str(), at.query.as_str(), at.active.as_deref()), ("notes", "", Some("file:notes/plan.md")));
        // A file deeper: the folder on the way.
        assert_eq!(state.moved_to("", "notes/deep/plan.md").active.as_deref(), Some("folder:notes"));
        // Up from a folder: that folder.
        assert_eq!(state.moved_to("a", "a/b/c").active.as_deref(), Some("folder:a/b"));
        // The folder itself (a link to it): none.
        assert_eq!(state.moved_to("notes", "notes").active, None);
    }

    #[test]
    fn back_from_a_file_keeps_the_explorer_when_it_shows_the_file() {
        let l = languages();
        let open = Explorer { expanded: BTreeSet::from(["notes".to_owned()]), ..Default::default() };
        let back = open.back_from("notes/plan.md", false, &l);
        assert_eq!((back.folder.as_str(), back.active.as_deref()), ("", Some("file:notes/plan.md")));
        // The grid expands nothing: the file's own folder.
        let back = open.back_from("notes/plan.md", true, &l);
        assert_eq!(back.folder, "notes");
        // A search that shows it is kept; one that doesn't is cleared, and a
        // type filter of another kind is let go.
        let searching = Explorer { query: "PLAN".into(), kind: Some(FileKind::Markdown), ..Default::default() };
        assert_eq!(searching.back_from("notes/plan.md", false, &l).query, "PLAN");
        let back = searching.back_from("notes/day9.txt", false, &l);
        assert_eq!((back.folder.as_str(), back.query.as_str(), back.kind), ("notes", "", None));
    }

    #[test]
    fn a_path_is_a_folder_when_documents_lie_under_it_and_none_is_at_it() {
        let docs = sample_docs();
        assert!(is_folder(&docs, ""));
        assert!(is_folder(&docs, "notes"));
        assert!(!is_folder(&docs, "notes/plan.md"));
        assert!(!is_folder(&docs, "note"), "a prefix of a folder's name isn't it");
        assert!(!is_folder(&docs, "gone"));
    }
}
