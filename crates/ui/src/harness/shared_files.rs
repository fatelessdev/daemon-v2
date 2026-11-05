//! What a workstream's Files tab shows of its shared folder, decided as the
//! Factory desktop app's explorer decides it (`renderer-index.js`,
//! R:552740-553130): the folder tree built from document paths (`Nic`), the
//! kind of each file (`dRe`), the rows of a folder with its expanded folders
//! (`$ic`) or of a search (`Hic`), the sort (`HAo`, `Qic`, `Rqn`), and the
//! folder path (`Uic`, `Hie`). The view draws these; it decides nothing.
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use zeron_harness::droid::SharedDocument;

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
    pub const ALL: [FileKind; 7] = [
        FileKind::Markdown,
        FileKind::Text,
        FileKind::Data,
        FileKind::Code,
        FileKind::Image,
        FileKind::Pdf,
        FileKind::Other,
    ];

    /// `dRe`: Markdown by extension; an image or PDF by its file type's
    /// extensions (`Arn`); then plain text, data, code (a language the
    /// highlighter knows: Factory asks highlight.js, Daemon its own
    /// highlighter), else other.
    pub fn of(path: &str) -> Self {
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
        } else if zeron_syntax::language_for_path(&lower).is_some() {
            FileKind::Code
        } else {
            FileKind::Other
        }
    }

    /// `missionFilesExplorer.kinds`.
    pub fn label(self) -> &'static str {
        match self {
            FileKind::Markdown => "Markdown",
            FileKind::Text => "Text",
            FileKind::Data => "Data",
            FileKind::Code => "Code",
            FileKind::Image => "Image",
            FileKind::Pdf => "PDF",
            FileKind::Other => "Other",
        }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Asc,
    Desc,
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
    /// The sort menu, in its order (`Rqn`).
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

    /// `missionFilesExplorer.sort`.
    pub fn label(self) -> &'static str {
        match (self.key, self.direction) {
            (SortKey::Name, Direction::Asc) => "Name A–Z",
            (SortKey::Name, Direction::Desc) => "Name Z–A",
            (SortKey::Modified, Direction::Desc) => "Newest first",
            (SortKey::Modified, Direction::Asc) => "Oldest first",
            (SortKey::Kind, Direction::Asc) => "Kind",
            (SortKey::Kind, Direction::Desc) => "Kind, reversed",
        }
    }
}

/// A file in the tree.
#[derive(Debug, Clone, PartialEq)]
pub struct FileNode {
    pub document: SharedDocument,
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
    pub fn tree(documents: &[SharedDocument]) -> FolderNode {
        let mut root = FolderNode::new("");
        for document in documents {
            let file = FileNode {
                kind: FileKind::of(&document.path),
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

    /// The items a folder tile counts (`itemCount`).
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
    File { document: SharedDocument, kind: FileKind },
}

impl Row {
    /// The row's id (`aW`): its type and path.
    pub fn id(&self) -> String {
        match self.item {
            RowItem::Folder { .. } => format!("folder:{}", self.path),
            RowItem::File { .. } => format!("file:{}", self.path),
        }
    }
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
/// nothing.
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

/// The type filter's choices after "All types": the kinds present, and the
/// one chosen even when none is left.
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
mod tests {
    use super::*;

    fn doc(path: &str, updated: &str) -> SharedDocument {
        SharedDocument {
            id: format!("id-{path}"),
            path: path.into(),
            version: "1".into(),
            updated_at: Some(updated.into()),
            retired_at: None,
            file: None,
        }
    }

    fn names(rows: &[Row]) -> Vec<String> {
        rows.iter().map(|r| format!("{}{}", "  ".repeat(r.depth), r.name)).collect()
    }

    fn sample() -> FolderNode {
        FolderNode::tree(&[
            doc("notes/plan.md", "2026-11-01T10:00:00Z"),
            doc("notes/day10.txt", "2026-11-03T10:00:00Z"),
            doc("notes/day9.txt", "2026-11-02T10:00:00Z"),
            doc("README.md", "2026-10-30T10:00:00Z"),
            doc("shots/home.png", "2026-11-04T10:00:00Z"),
            doc("data/rows.csv", "2026-10-29T10:00:00Z"),
        ])
    }

    #[test]
    fn kinds_follow_the_desktop_explorers_rules() {
        assert_eq!(FileKind::of("a/b.MD"), FileKind::Markdown);
        assert_eq!(FileKind::of("x.jpeg"), FileKind::Image);
        assert_eq!(FileKind::of("spec.pdf"), FileKind::Pdf);
        assert_eq!(FileKind::of("run.log"), FileKind::Text);
        assert_eq!(FileKind::of("config.yaml"), FileKind::Data);
        assert_eq!(FileKind::of("Cargo.toml"), FileKind::Data, "data is checked before code");
        assert_eq!(FileKind::of("main.rs"), FileKind::Code);
        assert_eq!(FileKind::of("LICENSE"), FileKind::Other);
        assert_eq!(FileKind::of("png"), FileKind::Other, "an image needs a dot");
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
        assert_eq!(
            names(&rows),
            ["data", "notes", "  day9.txt", "  day10.txt", "  plan.md", "shots", "README.md"]
        );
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
    }

    #[test]
    fn the_folder_path_reads_as_crumbs() {
        assert_eq!(
            crumbs("a/b/c"),
            [("a".to_owned(), "a".to_owned()), ("b".into(), "a/b".into()), ("c".into(), "a/b/c".into())]
        );
        assert_eq!(parent("a/b/c.md"), "a/b");
        assert_eq!(parent("c.md"), "");
    }
}
