//! A workstream's Files tab: its shared folder, as the Factory desktop app's
//! files explorer shows it (`Ooc`, R:555450-556100; words
//! `missionFilesExplorer`, I:16123-16240), drawn in Zeron's language. The
//! folder is read from the Context API Droid's daemon serves (`ListSharedFiles`,
//! `ReadSharedFile`); what the explorer shows is decided in
//! [`super::shared_files`].
//!
//! - The listing is read when the tab opens, then every 15 seconds while
//!   it's on show and every minute while it isn't (`bgn`'s `E8e`).
//! - List view: folders expand in place; grid view: a folder opens. A search
//!   lists matching files across the whole folder.
//! - A file opens in place of the explorer ("Back to files"): Markdown, text,
//!   data and code through Zeron's Markdown preview (code fenced in its
//!   language), images through Zeron's media; a PDF or other binary file
//!   opens in the system viewer (deviation 81).
//! - The listeners' configs it lists (`listeners/<slug>/listener.json`) are
//!   read once per version and parsed (`fcu`), for the badges
//!   [`super::listeners`] builds.
//! - Files join through [`super::shared_transfers`]: the add button, a drop, or
//!   a paste. A row's menu downloads it; a folder downloads as a zip.
//! - An open file shows the folder's tree beside it (`zoc`), when there's room.
//! - Keys follow [`super::shared_files_keys`].
use std::cell::Cell;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::rc::Rc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use gpui::{
    AnyElement, AppContext as _, ClipboardEntry, ClipboardItem, Context, Entity, FocusHandle, InteractiveElement,
    IntoElement, ParentElement, PathPromptOptions, Pixels, Point, Render, ScrollHandle, SharedString,
    StatefulInteractiveElement, Styled, Task, Window, div, prelude::FluentBuilder, px,
};
use zeron_harness::droid::{SharedDocument, SharedListing};
use zeron_rpc::methods;

use super::listeners;
use super::shared_files::{self, Direction, FileKind, FolderNode, Row, RowItem, Sort, SortKey};
use super::shared_files_keys::{self, KeyAction, Pressed};
use super::shared_transfers::{FilesAdded, SharedTransfers};
use crate::composer::{ComposerInput, ComposerInputEvent};
use crate::files::markdown_preview::MarkdownPreview;
use crate::icons::{self, icon};
use crate::image_media::{self, MediaImage};
use crate::settings::widgets;
use crate::state::AppState;
use crate::theme::Theme;

// `missionFilesExplorer` (I:16123-16240).
const ROOT_FOLDER: &str = "Shared files";
const SEARCH_FILES: &str = "Search files";
const ALL_TYPES: &str = "All types";
const GO_TO_PARENT: &str = "Go to parent folder";
const LOADING: &str = "Loading shared files…";
const COULD_NOT_LOAD: &str = "Could not load shared files";
const EMPTY_TITLE: &str = "No shared files yet";
const EMPTY_DESCRIPTION: &str = "Files the workstream's agents save to its shared folder show up here.";
const NO_MATCHING_FILES: &str = "No matching files";
const NO_FILES_OF_TYPE: &str = "No files of this type here";
const LIST_VIEW: &str = "List view";
const GRID_VIEW: &str = "Grid view";
const BACK_TO_FILES: &str = "Back to files";
const LOADING_FILE: &str = "Loading file…";
const COULD_NOT_LOAD_FILE: &str = "Could not load this file";
const COULD_NOT_SHOW_FILE: &str = "Could not show this file";
const EMPTY_FILE: &str = "This file is empty";
const FILE_DELETED_TITLE: &str = "This file was deleted";
const FILE_DELETED_DESCRIPTION: &str = "You're viewing its last version.";
const FILE_MISSING_TITLE: &str = "Not in the shared folder";
const FILE_MISSING_DESCRIPTION: &str =
    "No file at this path has been published to the shared folder yet. It shows up here once it is.";
const RELOAD_FILE: &str = "Reload file";
const DOWNLOAD_FILE: &str = "Download file";
const COPY_CONTENTS: &str = "Copy contents";
const COPIED_CONTENTS: &str = "Copied";
const ADD_TO_FOLDER: &str = "Add to shared folder";
const UPLOAD_FILES: &str = "Upload files…";
const UPLOAD_FOLDER: &str = "Upload folder…";
const MENU_DOWNLOAD: &str = "Download";
const MENU_DOWNLOAD_FOLDER: &str = "Download folder";
const SHOW_FILE_TREE: &str = "Show file tree";
const HIDE_FILE_TREE: &str = "Hide file tree";
/// Daemon's words for a file it opens outside (deviation 81).
const OPEN_IN_VIEWER: &str = "Open in your system's viewer";

/// `E8e`: the listing's refresh while the tab is on show, and while not.
const ACTIVE_REFRESH: Duration = Duration::from_secs(15);
const BACKGROUND_REFRESH: Duration = Duration::from_secs(60);

/// `Uje`, `U9i`, `Eze`: the tree's default, least and most width. `_ic`, `Tic`:
/// the room left for the file and the resize line.
const TREE_WIDTH: f32 = 240.0;
const TREE_MIN_WIDTH: f32 = 160.0;
const TREE_MAX_WIDTH: f32 = 480.0;
const TREE_LEAVES: f32 = 322.0;
/// `PAo`, `K9t`: a tile's width and the gap between tiles.
const TILE_WIDTH: f32 = 112.0;
const TILE_GAP: f32 = 8.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ViewMode {
    List,
    Grid,
}

/// The explorer's state (`dic`).
struct Explorer {
    folder: String,
    expanded: BTreeSet<String>,
    kind: Option<FileKind>,
    sort: Sort,
    mode: ViewMode,
}

/// An open file and what it shows.
struct OpenFile {
    document: SharedDocument,
    contents: Contents,
    copied: bool,
}

enum Contents {
    Loading,
    Failed,
    /// No document by this id any more (`uL.Missing`).
    Missing,
    Text { text: String, preview: Entity<MarkdownPreview> },
    Image { bytes: Vec<u8>, image: MediaImage },
    /// Bytes Daemon can't draw (a PDF, or an image it couldn't decode).
    Binary { bytes: Vec<u8> },
}

/// The listeners' configs changed: their badges are due again.
pub struct ListenerConfigsChanged;

/// A row's menu, where it was asked for.
struct RowMenu {
    item: RowItem,
    path: String,
    at: Point<Pixels>,
}

pub struct SharedFilesView {
    state: Entity<AppState>,
    transfers: Entity<SharedTransfers>,
    focus: FocusHandle,
    active_row: Option<String>,
    /// What the keys move through, as last drawn.
    shown_rows: Vec<Row>,
    body_scroll: ScrollHandle,
    add_menu_open: bool,
    row_menu: Option<RowMenu>,
    /// The tab's width, as last painted.
    width: Rc<Cell<f32>>,
    tree_visible: bool,
    /// The tree over a file with no room beside it (`Q`).
    tree_overlay: bool,
    tree_width: f32,
    tree_expanded: BTreeSet<String>,
    resizing_tree: bool,
    /// Where the tab starts, as last painted.
    tree_left: Rc<Cell<f32>>,
    _transfer_events: gpui::Subscription,
    target_device: Option<String>,
    space_id: Option<String>,
    listing: Option<SharedListing>,
    reading: bool,
    failed: bool,
    explorer: Explorer,
    search: Entity<ComposerInput>,
    kind_select: widgets::SelectState,
    sort_select: widgets::SelectState,
    open: Option<OpenFile>,
    last_shown: Instant,
    last_read: Option<Instant>,
    _search_edits: gpui::Subscription,
    _refresh: Task<()>,
    _read: Option<Task<()>>,
    _file: Option<Task<()>>,
    /// Listener configs by document and version, `None` when one didn't
    /// parse (`staleTime: Infinity`, `retry: false`).
    config_cache: HashMap<(String, String), Option<listeners::Config>>,
    /// The parsed ones, in listing order, with their slugs.
    configs: Vec<(String, listeners::Config)>,
    _configs: Option<Task<()>>,
}

impl gpui::EventEmitter<ListenerConfigsChanged> for SharedFilesView {}

impl SharedFilesView {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let search = cx.new(|cx| ComposerInput::with_context(SEARCH_FILES, "PaletteSearch", cx));
        let search_edits = cx.subscribe(&search, |_, _, event, cx| {
            if matches!(event, ComposerInputEvent::Edited) {
                cx.notify();
            }
        });
        let refresh = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                let alive = this
                    .update(cx, |view, cx| {
                        let shown = view.last_shown.elapsed() < Duration::from_secs(2);
                        let due = if shown { ACTIVE_REFRESH } else { BACKGROUND_REFRESH };
                        if view.last_read.is_none_or(|at| at.elapsed() >= due) {
                            view.read_listing(cx);
                        }
                    })
                    .is_ok();
                if !alive {
                    return;
                }
            }
        });
        let transfers = cx.new({
            let state = state.clone();
            move |cx| SharedTransfers::new(state, cx)
        });
        let transfer_events = cx.subscribe(&transfers, |view, _, added: &FilesAdded, cx| view.on_files_added(added, cx));
        Self {
            transfers,
            focus: cx.focus_handle(),
            active_row: None,
            shown_rows: Vec::new(),
            body_scroll: ScrollHandle::new(),
            add_menu_open: false,
            row_menu: None,
            width: Rc::new(Cell::new(0.0)),
            tree_visible: true,
            tree_overlay: false,
            tree_width: TREE_WIDTH,
            tree_expanded: BTreeSet::new(),
            resizing_tree: false,
            tree_left: Rc::new(Cell::new(0.0)),
            _transfer_events: transfer_events,
            state,
            target_device: None,
            space_id: None,
            listing: None,
            reading: false,
            failed: false,
            explorer: Explorer {
                folder: String::new(),
                expanded: BTreeSet::new(),
                kind: None,
                sort: Sort::default(),
                mode: ViewMode::List,
            },
            search,
            kind_select: Default::default(),
            sort_select: Default::default(),
            open: None,
            last_shown: Instant::now(),
            last_read: None,
            _search_edits: search_edits,
            _refresh: refresh,
            _read: None,
            _file: None,
            config_cache: HashMap::new(),
            configs: Vec::new(),
            _configs: None,
        }
    }

    /// The workstream's shared folder, once its lead recorded one, and the
    /// device its Droid runs on.
    pub fn set_space(&mut self, space_id: Option<String>, target_device: Option<String>, cx: &mut Context<Self>) {
        if self.space_id == space_id && self.target_device == target_device {
            return;
        }
        self.space_id = space_id;
        self.target_device = target_device;
        self.listing = None;
        self.open = None;
        self.active_row = None;
        self.row_menu = None;
        self.tree_expanded.clear();
        self.failed = false;
        self.config_cache.clear();
        self._configs = None;
        if !self.configs.is_empty() {
            self.configs.clear();
            cx.emit(ListenerConfigsChanged);
        }
        self.read_listing(cx);
        cx.notify();
    }

    /// `onAdded`: show what joined.
    fn on_files_added(&mut self, added: &FilesAdded, cx: &mut Context<Self>) {
        if let Some(listing) = &added.listing {
            self.listing = Some(listing.clone());
            self.last_read = Some(Instant::now());
            self.read_configs(cx);
        }
        match added.paths.first() {
            Some(first) if !added.listed && self.open.is_none() => self.open_path(first, cx),
            Some(first) => self.reveal(&added.folder, first, cx),
            None => {}
        }
        cx.notify();
    }

    /// `reveal`: the folder on show, and the path's row active.
    /// `O`: the tree fits beside the file.
    fn tree_has_room(&self) -> bool {
        let width = self.width.get();
        width == 0.0 || TREE_MAX_WIDTH.min(width - TREE_LEAVES) >= TREE_WIDTH
    }

    fn reveal(&mut self, folder: &str, path: &str, cx: &mut Context<Self>) {
        self.explorer.folder = folder.to_owned();
        self.search.update(cx, |search, cx| search.set_text("", cx));
        let mut parent = shared_files::parent(path);
        while !parent.is_empty() && parent != folder {
            self.explorer.expanded.insert(parent.to_owned());
            parent = shared_files::parent(parent);
        }
        self.active_row = Some(format!("file:{path}"));
    }

    /// `abandon`: the tab went away while a download ran.
    pub fn abandon_download(&mut self, cx: &mut Context<Self>) {
        self.transfers.update(cx, |transfers, cx| transfers.abandon_download(cx));
    }

    /// The Add button's choices (`Kic`).
    fn pick_to_add(&mut self, folders: bool, cx: &mut Context<Self>) {
        self.add_menu_open = false;
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: !folders,
            directories: folders,
            multiple: true,
            prompt: None,
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = chosen.await {
                this.update(cx, |view, cx| view.add_paths(paths, cx)).ok();
            }
        })
        .detach();
        cx.notify();
    }

    /// Add these to the folder on show (`Ze`).
    fn add_paths(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let Some(params) = self.params() else {
            return;
        };
        let folder = self.explorer.folder.clone();
        self.transfers.update(cx, |transfers, cx| transfers.add(paths, folder, params, cx));
    }

    /// `At`: what's on the clipboard joins. An image held only in memory
    /// goes through a temporary file, named as a browser's paste names it.
    fn paste(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(item) = cx.read_from_clipboard() else {
            return false;
        };
        let mut paths: Vec<PathBuf> = Vec::new();
        for entry in item.entries() {
            match entry {
                ClipboardEntry::ExternalPaths(files) => paths.extend(files.paths().iter().cloned()),
                ClipboardEntry::Image(image) => {
                    let extension = match image.format {
                        gpui::ImageFormat::Png => "png",
                        gpui::ImageFormat::Jpeg => "jpg",
                        gpui::ImageFormat::Gif => "gif",
                        gpui::ImageFormat::Webp => "webp",
                        _ => continue,
                    };
                    let dir = std::env::temp_dir().join("daemon-shared-paste").join(uuid::Uuid::new_v4().to_string());
                    let path = dir.join(format!("image.{extension}"));
                    if std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&path, &image.bytes)).is_ok() {
                        paths.push(path);
                    }
                }
                ClipboardEntry::String(_) => {}
            }
        }
        if paths.is_empty() {
            return false;
        }
        self.add_paths(paths, cx);
        true
    }

    fn open_row_menu(&mut self, item: RowItem, path: String, at: Point<Pixels>, cx: &mut Context<Self>) {
        self.add_menu_open = false;
        self.row_menu = Some(RowMenu { item, path, at });
        cx.notify();
    }

    /// `onSelect`: a file downloads; a folder, as a zip.
    fn download_row(&mut self, item: RowItem, path: String, cx: &mut Context<Self>) {
        self.row_menu = None;
        let Some(params) = self.params() else {
            return;
        };
        self.transfers.update(cx, |transfers, cx| match item {
            RowItem::Folder { .. } => transfers.download_folder(path, params, cx),
            RowItem::File { document, .. } => transfers.download_file(document, params, cx),
        });
        cx.notify();
    }

    /// `De`, `Me`: a row's own action.
    fn open_row(&mut self, row: &Row, cx: &mut Context<Self>) {
        match &row.item {
            RowItem::Folder { .. } if self.explorer.mode == ViewMode::Grid => {
                self.explorer.folder = row.path.clone();
                self.search.update(cx, |search, cx| search.set_text("", cx));
            }
            RowItem::Folder { .. } => {
                if !self.explorer.expanded.remove(&row.path) {
                    self.explorer.expanded.insert(row.path.clone());
                }
            }
            RowItem::File { document, .. } => self.open_file(document.clone(), cx),
        }
        cx.notify();
    }

    /// `qe`: up a folder, the row left active.
    fn go_to_parent(&mut self, cx: &mut Context<Self>) {
        let from = self.explorer.folder.clone();
        self.explorer.folder = shared_files::parent(&from).to_owned();
        self.active_row = Some(format!("folder:{from}"));
        cx.notify();
    }

    /// The keys, while the explorer holds focus (`oe`, `ne`).
    fn explorer_key(&mut self, event: &gpui::KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus.is_focused(window) {
            return;
        }
        let modifiers = event.keystroke.modifiers;
        if event.keystroke.key == "v" && modifiers.secondary() && self.paste(cx) {
            cx.stop_propagation();
            return;
        }
        let pressed = Pressed {
            key: &event.keystroke.key,
            alt: modifiers.alt,
            ctrl: modifiers.control,
            meta: modifiers.platform,
            shift: modifiers.shift,
        };
        let searching = !self.search.read(cx).text().trim().is_empty();
        let has_parent = !searching && !self.explorer.folder.is_empty();
        let rows = std::mem::take(&mut self.shown_rows);
        let active = self.active_row.as_ref().and_then(|id| rows.iter().position(|row| &row.id() == id));
        let grid = self.explorer.mode == ViewMode::Grid;
        let action = if grid {
            let width = self.width.get();
            let columns = (((width - 32.0 + TILE_GAP) / (TILE_WIDTH + TILE_GAP)).floor() as usize).max(1);
            shared_files_keys::grid_key(rows.len(), columns, active, has_parent, pressed)
        } else {
            shared_files_keys::list_key(&rows, active, has_parent, pressed)
        };
        // The list's first child is its column headers.
        let scroll_index = |ix: usize| if grid { ix } else { ix + 1 };
        match action {
            KeyAction::None => {
                self.shown_rows = rows;
                return;
            }
            KeyAction::Move(ix) => {
                self.active_row = Some(rows[ix].id());
                self.body_scroll.scroll_to_item(scroll_index(ix));
            }
            KeyAction::Toggle(path) => {
                if !self.explorer.expanded.remove(&path) {
                    self.explorer.expanded.insert(path);
                }
            }
            KeyAction::Open(ix) => self.open_row(&rows[ix], cx),
            KeyAction::Parent => self.go_to_parent(cx),
            KeyAction::Menu(ix) => {
                let row = &rows[ix];
                self.active_row = Some(row.id());
                let at = self
                    .body_scroll
                    .bounds_for_item(scroll_index(ix))
                    .map_or_else(|| window.mouse_position(), |bounds| bounds.bottom_left());
                self.open_row_menu(row.item.clone(), row.path.clone(), at, cx);
            }
        }
        self.shown_rows = rows;
        cx.stop_propagation();
        cx.notify();
    }

    /// Leaving a file (`Hoc`): back to its row.
    fn close_file(&mut self, cx: &mut Context<Self>) {
        if let Some(open) = self.open.take() {
            self.active_row = Some(format!("file:{}", open.document.path));
        }
        self._file = None;
        self.tree_overlay = false;
        cx.notify();
    }

    fn params(&self) -> Option<serde_json::Value> {
        let mut params = serde_json::json!({ "spaceId": self.space_id.clone()? });
        if let Some(target) = &self.target_device {
            params["targetDeviceId"] = serde_json::Value::String(target.clone());
        }
        Some(params)
    }

    fn read_listing(&mut self, cx: &mut Context<Self>) {
        if self.reading {
            return;
        }
        let (Some(params), Some(engine)) = (self.params(), self.state.read(cx).engine().cloned()) else {
            return;
        };
        self.reading = true;
        self.last_read = Some(Instant::now());
        self._read = Some(cx.spawn(async move |this, cx| {
            let read = engine
                .client()
                .call(methods::LIST_SHARED_FILES, params)
                .await
                .ok()
                .and_then(|v| serde_json::from_value::<SharedListing>(v).ok());
            this.update(cx, |view, cx| {
                view.reading = false;
                // A failed refresh keeps what was read before (`isError &&
                // data === undefined`).
                view.failed = read.is_none() && view.listing.is_none();
                if read.is_some() {
                    view.listing = read;
                    view.read_configs(cx);
                }
                cx.notify();
            })
            .ok();
        }));
    }

    /// The listeners' configs, with their slugs.
    pub fn listener_configs(&self) -> &[(String, listeners::Config)] {
        &self.configs
    }

    /// The live document at `path`, in the listing read last.
    pub fn document_at(&self, path: &str) -> Option<&SharedDocument> {
        self.listing.as_ref()?.documents.iter().find(|d| d.path == path && d.retired_at.is_none())
    }

    /// The parameters that read the document `id`.
    pub fn read_params(&self, id: &str) -> Option<serde_json::Value> {
        let mut params = self.params()?;
        params["documentId"] = serde_json::Value::String(id.to_owned());
        Some(params)
    }

    /// The folder couldn't be listed and nothing was read before.
    pub fn listing_failed(&self) -> bool {
        self.failed
    }

    /// The folder hasn't been listed yet.
    pub fn listing_pending(&self) -> bool {
        self.listing.is_none() && !self.failed
    }

    /// Another view is reading the folder: keep its active refresh going.
    pub fn keep_fresh(&mut self) {
        self.last_shown = Instant::now();
    }

    /// Show the file at `path` (`Mg.openPath`): one not published yet says so
    /// (`uL.Missing`).
    pub fn open_path(&mut self, path: &str, cx: &mut Context<Self>) {
        if let Some(document) = self.document_at(path).cloned() {
            self.open_file(document, cx);
            return;
        }
        self._file = None;
        self.open = Some(OpenFile {
            document: SharedDocument {
                id: String::new(),
                path: path.to_owned(),
                version: String::new(),
                updated_at: None,
                retired_at: None,
                file: None,
            },
            contents: Contents::Missing,
            copied: false,
        });
        cx.notify();
    }

    /// Show this folder ("Open skills": `openFolder`), closing any open file.
    pub fn open_folder(&mut self, folder: &str, cx: &mut Context<Self>) {
        self.open = None;
        self.explorer.folder = folder.to_owned();
        self.search.update(cx, |search, cx| search.set_text("", cx));
        cx.notify();
    }

    /// Read the config files the listing names that aren't read at their
    /// version yet, then publish the parsed ones.
    fn read_configs(&mut self, cx: &mut Context<Self>) {
        if self._configs.is_some() {
            return;
        }
        let documents: Vec<SharedDocument> = self
            .listing
            .iter()
            .flat_map(|l| &l.documents)
            .filter(|d| d.file.is_none() && listeners::config_slug(&d.path).is_some())
            .cloned()
            .collect();
        let unread: Vec<SharedDocument> = documents
            .iter()
            .filter(|d| !self.config_cache.contains_key(&(d.id.clone(), d.version.clone())))
            .cloned()
            .collect();
        if unread.is_empty() {
            self.publish_configs(&documents, cx);
            return;
        }
        let (Some(params), Some(engine)) = (self.params(), self.state.read(cx).engine().cloned()) else {
            return;
        };
        self._configs = Some(cx.spawn(async move |this, cx| {
            let mut read = Vec::new();
            for document in unread {
                let mut params = params.clone();
                params["documentId"] = serde_json::Value::String(document.id.clone());
                let answer = engine.client().call(methods::READ_SHARED_FILE, params).await.ok();
                // A call that failed is tried again with the next listing.
                let Some(answer) = answer else { continue };
                let config = answer["text"].as_str().and_then(listeners::parse_config);
                read.push(((document.id, document.version), config));
            }
            this.update(cx, |view, cx| {
                view._configs = None;
                view.config_cache.extend(read);
                view.publish_configs(&documents, cx);
            })
            .ok();
        }));
    }

    fn publish_configs(&mut self, documents: &[SharedDocument], cx: &mut Context<Self>) {
        let configs: Vec<(String, listeners::Config)> = documents
            .iter()
            .filter_map(|d| {
                let config = self.config_cache.get(&(d.id.clone(), d.version.clone()))?.clone()?;
                Some((listeners::config_slug(&d.path)?.to_owned(), config))
            })
            .collect();
        if configs != self.configs {
            self.configs = configs;
            cx.emit(ListenerConfigsChanged);
        }
    }

    fn open_file(&mut self, document: SharedDocument, cx: &mut Context<Self>) {
        let Some(mut params) = self.params() else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        params["documentId"] = serde_json::Value::String(document.id.clone());
        let path = document.path.clone();
        let mut parent = shared_files::parent(&path);
        while !parent.is_empty() {
            self.tree_expanded.insert(parent.to_owned());
            parent = shared_files::parent(parent);
        }
        self.tree_overlay = false;
        self.open = Some(OpenFile { document, contents: Contents::Loading, copied: false });
        self._file = Some(cx.spawn(async move |this, cx| {
            let answer = engine.client().call(methods::READ_SHARED_FILE, params).await.ok();
            this.update(cx, |view, cx| {
                let Some(open) = view.open.as_mut().filter(|o| o.document.path == path) else {
                    return;
                };
                open.contents = match answer {
                    None => Contents::Failed,
                    Some(answer) if answer["notFound"] == true => Contents::Missing,
                    Some(answer) => {
                        if let Ok(document) = serde_json::from_value::<SharedDocument>(answer["document"].clone()) {
                            open.document = document;
                        }
                        contents_of(&open.document.path, &answer, cx)
                    }
                };
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn download(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &self.open else {
            return;
        };
        let bytes = match &open.contents {
            Contents::Text { text, .. } => text.clone().into_bytes(),
            Contents::Image { bytes, .. } | Contents::Binary { bytes } => bytes.clone(),
            _ => return,
        };
        let name = shared_files::file_name(&open.document.path).to_owned();
        let downloads = dirs_downloads();
        let chosen = cx.prompt_for_new_path(&downloads, Some(&name));
        // Off the UI thread: a shared file can be large.
        cx.background_executor().spawn(async move {
            if let Ok(Ok(Some(path))) = chosen.await
                && let Err(error) = std::fs::write(&path, bytes)
            {
                tracing::warn!(?error, "could not save a shared file");
            }
        })
        .detach();
    }

    /// A file Daemon can't draw opens in the system's viewer, from a copy.
    fn open_outside(&self, cx: &mut Context<Self>) {
        let Some(open) = &self.open else {
            return;
        };
        let (Contents::Binary { bytes } | Contents::Image { bytes, .. }) = &open.contents else {
            return;
        };
        let dir = std::env::temp_dir().join("daemon-shared-files").join(&open.document.id);
        let path = dir.join(shared_files::file_name(&open.document.path));
        if std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&path, bytes)).is_ok() {
            cx.open_with_system(&path);
        }
    }

    /// `VNo`: the Ledger's report shows in the Migration tab, not here.
    fn visible_documents(&self) -> Vec<SharedDocument> {
        self.listing
            .iter()
            .flat_map(|l| &l.documents)
            .filter(|d| d.path != super::ledger::PROGRESS_PATH)
            .cloned()
            .collect()
    }

    fn render_explorer(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let documents = self.visible_documents();
        let root = FolderNode::tree(&documents);
        let folder = root.resolve(&self.explorer.folder).clone();
        let query = self.search.read(cx).text().trim().to_owned();
        let searching = !query.is_empty();
        let kind = self.explorer.kind;
        let sort = self.explorer.sort;
        let grid = self.explorer.mode == ViewMode::Grid;
        let rows = if searching {
            shared_files::search_rows(&root, &query, kind, sort)
        } else {
            let expanded = if grid { BTreeSet::new() } else { self.explorer.expanded.clone() };
            shared_files::folder_rows(&folder, &expanded, kind, sort)
        };
        self.shown_rows = rows.clone();

        // The folder path: the root, then each folder, the last one current.
        let mut path_bar = div().flex().items_center().gap(px(2.0)).min_w_0().text_size(crate::typography::ui_rems(12.5));
        if !searching && !folder.path.is_empty() {
            path_bar = path_bar.child(
                div()
                    .id("shared-files-parent")
                    .size(px(22.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(Theme::CONTROL_RADIUS))
                    .cursor_pointer()
                    .hover(|el| el.bg(theme.glass_hover()))
                    .tooltip(widgets::text_tooltip(GO_TO_PARENT))
                    .on_click(cx.listener(move |view, _, _, cx| {
                        view.go_to_parent(cx);
                    }))
                    .child(icon(icons::ARROW_LEFT).size(px(13.0)).text_color(theme.text_muted)),
            );
        }
        let crumbs = if searching { Vec::new() } else { shared_files::crumbs(&folder.path) };
        let last = crumbs.len();
        path_bar = path_bar.child(self.crumb("shared-files-crumb-root", ROOT_FOLDER, String::new(), last == 0, theme, cx));
        for (ix, (name, path)) in crumbs.into_iter().enumerate() {
            path_bar = path_bar
                .child(div().text_color(theme.text_faint).child("/"))
                .child(self.crumb(format!("shared-files-crumb-{ix}"), &name, path, ix + 1 == last, theme, cx));
        }

        let kinds = shared_files::kind_options(&root, kind);
        let mut kind_options = vec![widgets::SelectOption::new(ALL_TYPES)];
        kind_options.extend(kinds.iter().map(|k| widgets::SelectOption::new(k.label())));
        let kind_selected = kind.and_then(|k| kinds.iter().position(|o| *o == k)).map_or(0, |ix| ix + 1);
        let kind_select = widgets::select("shared-files-kind", "Type", theme, |v: &mut Self| &mut v.kind_select)
            .options(kind_options, kind_selected)
            .width(120.0)
            .on_select(move |view: &mut Self, ix, _, cx| {
                view.explorer.kind = ix.checked_sub(1).and_then(|ix| kinds.get(ix).copied());
                cx.notify();
            })
            .render(&self.kind_select, cx);
        let sort_options: Vec<_> = Sort::OPTIONS.iter().map(|s| widgets::SelectOption::new(s.label())).collect();
        let sort_selected = Sort::OPTIONS.iter().position(|s| *s == sort).unwrap_or(0);
        let sort_select = widgets::select("shared-files-sort", "Sort by", theme, |v: &mut Self| &mut v.sort_select)
            .options(sort_options, sort_selected)
            .width(130.0)
            .on_select(|view: &mut Self, ix, _, cx| {
                view.explorer.sort = Sort::OPTIONS[ix];
                cx.notify();
            })
            .render(&self.sort_select, cx);
        let mode_button = |id: &'static str, mode: ViewMode, glyph: &'static str, label: &'static str| {
            let on = self.explorer.mode == mode;
            div()
                .id(id)
                .size(px(26.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(Theme::CONTROL_RADIUS))
                .cursor_pointer()
                .when(on, |el| el.bg(theme.glass_hover()))
                .hover(|el| el.bg(theme.glass_hover()))
                .tooltip(widgets::text_tooltip(label))
                .on_click(cx.listener(move |view, _, _, cx| {
                    view.explorer.mode = mode;
                    cx.notify();
                }))
                .child(icon(glyph).size(px(14.0)).text_color(if on { theme.text } else { theme.text_muted }))
        };
        let search_field = div()
            .flex_1()
            .min_w(px(120.0))
            .h(px(30.0))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .border_1()
            .border_color(theme.border)
            .text_size(crate::typography::ui_rems(12.5))
            .child(icon(icons::MAGNIFER).size(px(13.0)).text_color(theme.text_faint))
            .child(div().flex_1().min_w_0().child(self.search.clone()));
        let toolbar = div()
            .px(px(16.0))
            .pt(px(10.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(search_field)
                    .child(kind_select)
                    .child(sort_select)
                    .child(mode_button("shared-files-list", ViewMode::List, icons::LIST, LIST_VIEW))
                    .child(mode_button("shared-files-grid", ViewMode::Grid, icons::WIDGET, GRID_VIEW))
                    .when(self.space_id.is_some(), |el| {
                        el.child(
                            div()
                                .id("shared-files-add")
                                .size(px(26.0))
                                .flex()
                                .flex_none()
                                .items_center()
                                .justify_center()
                                .rounded(px(Theme::CONTROL_RADIUS))
                                .cursor_pointer()
                                .hover(|el| el.bg(theme.glass_hover()))
                                .tooltip(widgets::text_tooltip(ADD_TO_FOLDER))
                                .on_click(cx.listener(|view, _, _, cx| {
                                    view.add_menu_open = !view.add_menu_open;
                                    view.row_menu = None;
                                    cx.notify();
                                }))
                                .child(icon(icons::PLUS).size(px(14.0)).text_color(theme.text_muted)),
                        )
                    }),
            )
            .child(path_bar);

        let empty_state = |title: &'static str, detail: Option<&'static str>| {
            div()
                .pt(px(48.0))
                .px(px(24.0))
                .flex()
                .flex_col()
                .items_center()
                .gap(px(4.0))
                .text_center()
                .child(div().text_size(crate::typography::ui_rems(13.0)).font_weight(gpui::FontWeight::MEDIUM).child(title))
                .children(detail.map(|d| div().text_size(crate::typography::ui_rems(12.0)).text_color(theme.text_muted).child(d)))
        };
        let mut body = div()
            .id("shared-files-body")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.body_scroll)
            .px(px(8.0))
            .pb(px(12.0))
            .pt(px(6.0));
        if documents.is_empty() {
            let loading = self.listing.is_none() && (self.reading || (self.space_id.is_some() && !self.failed));
            body = body.child(if loading {
                empty_state(LOADING, None)
            } else if self.failed {
                empty_state(COULD_NOT_LOAD, None)
            } else {
                empty_state(EMPTY_TITLE, Some(EMPTY_DESCRIPTION))
            });
        } else if rows.is_empty() {
            body = body.child(empty_state(if searching { NO_MATCHING_FILES } else { NO_FILES_OF_TYPE }, None));
        } else if grid {
            // Each tile a direct child, so the keys can scroll to it.
            body = body
                .flex()
                .flex_wrap()
                .content_start()
                .gap(px(TILE_GAP))
                .children(rows.into_iter().map(|row| self.tile(row, theme, cx)));
        } else {
            body = body.child(self.columns(theme, cx)).children(rows.into_iter().map(|row| self.list_row(row, theme, cx)));
        }
        if self.listing.as_ref().is_some_and(|l| l.truncated) {
            body = body.child(
                div()
                    .px(px(10.0))
                    .pt(px(8.0))
                    .text_size(crate::typography::ui_rems(11.5))
                    .text_color(theme.text_faint)
                    .child(SharedString::from(format!(
                        "Showing the first {} files",
                        zeron_harness::droid::FILES_TAB_CAP
                    ))),
            );
        }
        let width = self.width.clone();
        let add_menu = self.add_menu_open.then(|| {
            let row = |id: &'static str, label: &'static str, folders: bool, cx: &mut Context<Self>| {
                crate::popover::menu_row(theme, false, id)
                    .id(id)
                    .on_click(cx.listener(move |view, _, _, cx| view.pick_to_add(folders, cx)))
                    .child(label)
            };
            crate::popover::popover_card(theme)
                .absolute()
                .top(px(44.0))
                .right(px(16.0))
                .w(px(180.0))
                .p(px(4.0))
                .flex()
                .flex_col()
                .on_mouse_down_out(cx.listener(|view, _, _, cx| {
                    view.add_menu_open = false;
                    cx.notify();
                }))
                .child(row("shared-add-files", UPLOAD_FILES, false, cx))
                .child(row("shared-add-folder", UPLOAD_FOLDER, true, cx))
        });
        let folder_name = if folder.path.is_empty() { ROOT_FOLDER.to_owned() } else { folder.name.clone() };
        let can_add = self.space_id.is_some();
        div()
            .id("shared-files-explorer")
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|view, event, window, cx| view.explorer_key(event, window, cx)))
            .when(can_add, |el| {
                el.on_drop(cx.listener(|view, paths: &gpui::ExternalPaths, _, cx| {
                    view.add_paths(paths.paths().to_vec(), cx);
                }))
            })
            .child(
                gpui::canvas(move |bounds, _, _| width.set(f32::from(bounds.size.width)), |_, _, _, _| {})
                    .absolute()
                    .size_full(),
            )
            .child(toolbar)
            .child(body)
            .child(self.transfers.clone())
            .children(add_menu)
            .children(self.row_menu_element(theme, cx))
            .when(can_add, |el| {
                el.child(
                    div()
                        .id("shared-files-drop")
                        .absolute()
                        .inset_0()
                        .opacity(0.0)
                        .bg(theme.scrim().opacity(0.4 / 0.6))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(crate::typography::ui_rems(13.0))
                        .text_color(theme.text)
                        .drag_over::<gpui::ExternalPaths>(|style, _, _, _| style.opacity(1.0))
                        .child(SharedString::from(format!("Drop to add to {folder_name}"))),
                )
            })
            .into_any_element()
    }

    /// A row's right-click menu (`a`, R:555385).
    fn row_menu_element(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let menu = self.row_menu.as_ref()?;
        let (item, path) = (menu.item.clone(), menu.path.clone());
        let label = if matches!(item, RowItem::Folder { .. }) { MENU_DOWNLOAD_FOLDER } else { MENU_DOWNLOAD };
        Some(
            gpui::deferred(
                gpui::anchored().position(menu.at).child(
                    crate::popover::popover_card(theme)
                        .w(px(170.0))
                        .p(px(4.0))
                        .on_mouse_down_out(cx.listener(|view, _, _, cx| {
                            view.row_menu = None;
                            cx.notify();
                        }))
                        .child(
                            crate::popover::menu_row(theme, false, "shared-row-download")
                                .id("shared-row-download")
                                .on_click(cx.listener(move |view, _, _, cx| view.download_row(item.clone(), path.clone(), cx)))
                                .child(icon(icons::ARCHIVE_UP_MINIMALISTIC).size(px(13.0)).text_color(theme.text_muted))
                                .child(label),
                        ),
                ),
            )
            .with_priority(1)
            .into_any_element(),
        )
    }

    /// The list's column headers (`columns`): a click sorts by the column,
    /// again flips it (`Qic`).
    fn columns(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let sort = self.explorer.sort;
        let header = |id: &'static str, label: &'static str, key: SortKey| {
            let arrow = (sort.key == key).then(|| if sort.direction == Direction::Asc { icons::ALT_ARROW_UP } else { icons::ALT_ARROW_DOWN });
            div()
                .id(id)
                .flex()
                .items_center()
                .gap(px(2.0))
                .cursor_pointer()
                .hover(|el| el.text_color(theme.text))
                .on_click(cx.listener(move |view, _, _, cx| {
                    view.explorer.sort = view.explorer.sort.toggled(key);
                    cx.notify();
                }))
                .child(label)
                .children(arrow.map(|a| icon(a).size(px(9.0)).text_color(theme.text_faint)))
        };
        div()
            .h(px(24.0))
            .pl(px(36.0))
            .pr(px(10.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(crate::typography::ui_rems(11.0))
            .text_color(theme.text_faint)
            .child(header("shared-files-col-name", "Name", SortKey::Name).flex_1())
            .child(header("shared-files-col-kind", "Kind", SortKey::Kind).w(px(64.0)).flex_none())
            .child(header("shared-files-col-modified", "Modified", SortKey::Modified).w(px(56.0)).flex_none().justify_end())
            .into_any_element()
    }

    fn crumb(
        &self,
        id: impl Into<gpui::ElementId>,
        name: &str,
        path: String,
        current: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .id(id)
            .px(px(4.0))
            .rounded(px(4.0))
            .truncate()
            .text_color(if current { theme.text } else { theme.text_muted })
            .when(!current, |el| {
                el.cursor_pointer().hover(|el| el.bg(theme.glass_hover())).on_click(cx.listener(move |view, _, _, cx| {
                    view.search.update(cx, |search, cx| search.set_text("", cx));
                    view.explorer.folder = path.clone();
                    cx.notify();
                }))
            })
            .child(SharedString::from(name.to_owned()))
            .into_any_element()
    }

    fn row_icon(row: &Row, theme: &Theme) -> AnyElement {
        match &row.item {
            RowItem::Folder { expanded, .. } => crate::file_icons::icon(
                crate::file_icons::FileIconIdentity::directory(&row.name, *expanded),
                theme.appearance,
            )
            .size(px(14.0))
            .flex_none()
            .into_any_element(),
            RowItem::File { .. } => {
                crate::file_icons::icon(crate::file_icons::FileIconIdentity::file(&row.name), theme.appearance)
                    .size(px(14.0))
                    .flex_none()
                    .into_any_element()
            }
        }
    }

    fn list_row(&self, row: Row, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let age = modified(row.updated_ms);
        let (chevron, detail) = match &row.item {
            RowItem::Folder { expanded, item_count } => (
                Some(if *expanded { icons::ALT_ARROW_DOWN } else { icons::ALT_ARROW_RIGHT }),
                items(*item_count),
            ),
            RowItem::File { kind, .. } => (None, kind.label().to_owned()),
        };
        let active = self.active_row.as_deref() == Some(row.id().as_str());
        let open_row = row.clone();
        let (menu_item, menu_path) = (row.item.clone(), row.path.clone());
        div()
            .id(SharedString::from(format!("shared-files-{}", row.id())))
            .h(px(30.0))
            .pl(px(10.0 + row.depth as f32 * 16.0))
            .pr(px(10.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .cursor_pointer()
            .when(active, |el| el.bg(crate::theme::card_selected_bg()))
            .hover(|el| el.bg(theme.glass_hover()))
            .on_click(cx.listener(move |view, _, _, cx| {
                // `De`: a list row expands or folds in place.
                view.active_row = Some(open_row.id());
                view.open_row(&open_row, cx);
            }))
            .on_mouse_down(
                gpui::MouseButton::Right,
                cx.listener(move |view, event: &gpui::MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    view.open_row_menu(menu_item.clone(), menu_path.clone(), event.position, cx);
                }),
            )
            .child(
                div()
                    .w(px(10.0))
                    .flex_none()
                    .children(chevron.map(|c| icon(c).size(px(10.0)).text_color(theme.text_faint))),
            )
            .child(Self::row_icon(&row, theme))
            .child(div().flex_1().min_w_0().truncate().text_size(crate::typography::ui_rems(12.5)).child(SharedString::from(row.name.clone())))
            .child(
                div()
                    .flex_none()
                    .w(px(64.0))
                    .truncate()
                    .text_size(crate::typography::ui_rems(11.5))
                    .text_color(theme.text_faint)
                    .child(SharedString::from(detail)),
            )
            .child(
                div()
                    .flex_none()
                    .w(px(56.0))
                    .text_right()
                    .text_size(crate::typography::ui_rems(11.5))
                    .text_color(theme.text_faint)
                    .child(SharedString::from(age)),
            )
            .into_any_element()
    }

    fn tile(&self, row: Row, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let active = self.active_row.as_deref() == Some(row.id().as_str());
        let open_row = row.clone();
        let (menu_item, menu_path) = (row.item.clone(), row.path.clone());
        let detail = match &row.item {
            RowItem::Folder { item_count, .. } => items(*item_count),
            RowItem::File { kind, .. } => kind.label().to_owned(),
        };
        div()
            .id(SharedString::from(format!("shared-files-tile-{}", row.id())))
            .w(px(TILE_WIDTH))
            .p(px(8.0))
            .flex()
            .flex_col()
            .items_center()
            .gap(px(6.0))
            .rounded(px(8.0))
            .cursor_pointer()
            .when(active, |el| el.bg(crate::theme::card_selected_bg()))
            .hover(|el| el.bg(theme.glass_hover()))
            .on_click(cx.listener(move |view, _, _, cx| {
                // `Me`: a folder tile opens the folder.
                view.active_row = Some(open_row.id());
                view.open_row(&open_row, cx);
            }))
            .on_mouse_down(
                gpui::MouseButton::Right,
                cx.listener(move |view, event: &gpui::MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    view.open_row_menu(menu_item.clone(), menu_path.clone(), event.position, cx);
                }),
            )
            .child(
                div()
                    .size(px(48.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(8.0))
                    .bg(crate::file_icons::well_bg(theme))
                    .child(Self::row_icon(&row, theme)),
            )
            .child(
                div()
                    .w_full()
                    .text_center()
                    .truncate()
                    .text_size(crate::typography::ui_rems(12.0))
                    .child(SharedString::from(row.name.clone())),
            )
            .child(
                div()
                    .text_size(crate::typography::ui_rems(11.0))
                    .text_color(theme.text_faint)
                    .child(SharedString::from(detail)),
            )
            .into_any_element()
    }

    fn render_file(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let open = self.open.as_ref().expect("a file is open");
        let name = shared_files::file_name(&open.document.path).to_owned();
        let folder = shared_files::parent(&open.document.path).to_owned();
        let deleted = open.document.retired_at.is_some();
        let has_bytes = matches!(open.contents, Contents::Text { .. } | Contents::Image { .. } | Contents::Binary { .. });
        let text = match &open.contents {
            Contents::Text { text, .. } => Some(text.clone()),
            _ => None,
        };
        let copied = open.copied;
        // `O`, `$`, `G`: the tree needs its least width beside the file.
        let width = self.width.get();
        let most = TREE_MAX_WIDTH.min(width - TREE_LEAVES);
        let has_room = self.tree_has_room();
        let tree_beside = has_room && self.tree_visible;
        let tree_over = !has_room && self.tree_overlay;
        let tree_shown = tree_beside || tree_over;
        let tree_width = self.tree_width.clamp(TREE_MIN_WIDTH, most.max(TREE_MIN_WIDTH));
        let action = |id: &'static str, glyph: &'static str, label: &'static str| {
            div()
                .id(id)
                .size(px(26.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(Theme::CONTROL_RADIUS))
                .cursor_pointer()
                .hover(|el| el.bg(theme.glass_hover()))
                .tooltip(widgets::text_tooltip(label))
                .child(icon(glyph).size(px(14.0)).text_color(theme.text_muted))
        };
        let header = div()
            .px(px(12.0))
            .pt(px(10.0))
            .pb(px(6.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(
                action("shared-file-back", icons::ARROW_LEFT, BACK_TO_FILES)
                    .on_click(cx.listener(|view, _, _, cx| view.close_file(cx))),
            )
            .child(
                action("shared-file-tree", icons::FOLDER, if tree_shown { HIDE_FILE_TREE } else { SHOW_FILE_TREE }).on_click(
                    cx.listener(move |view, _, _, cx| {
                        // `Y`: beside the file when there's room, over it when not.
                        if has_room {
                            view.tree_visible = !view.tree_visible;
                        } else {
                            view.tree_overlay = !view.tree_overlay;
                        }
                        cx.notify();
                    }),
                ),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().truncate().text_size(crate::typography::ui_rems(13.0)).font_weight(gpui::FontWeight::MEDIUM).child(SharedString::from(name)))
                    .when(!folder.is_empty(), |el| {
                        el.child(
                            div()
                                .truncate()
                                .text_size(crate::typography::ui_rems(11.5))
                                .text_color(theme.text_faint)
                                .child(SharedString::from(folder)),
                        )
                    }),
            )
            .child(action("shared-file-reload", icons::REFRESH, RELOAD_FILE).on_click(cx.listener(|view, _, _, cx| {
                if let Some(document) = view.open.as_ref().map(|o| o.document.clone()) {
                    view.open_file(document, cx);
                }
            })))
            .when_some(text, |el, text| {
                el.child(
                    action("shared-file-copy", if copied { icons::CHECK } else { icons::COPY }, if copied { COPIED_CONTENTS } else { COPY_CONTENTS })
                        .on_click(cx.listener(move |view, _, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                            if let Some(open) = view.open.as_mut() {
                                open.copied = true;
                            }
                            cx.notify();
                        })),
                )
            })
            .when(has_bytes, |el| {
                el.child(action("shared-file-download", icons::ARCHIVE_UP_MINIMALISTIC, DOWNLOAD_FILE).on_click(
                    cx.listener(|view, _, _, cx| view.download(cx)),
                ))
            });
        let banner = |title: &'static str, description: &'static str, warning: bool| {
            div()
                .mx(px(12.0))
                .mb(px(8.0))
                .px(px(10.0))
                .py(px(8.0))
                .rounded(px(8.0))
                .bg(theme.wash(0.06))
                .flex()
                .gap(px(8.0))
                .child(
                    icon(if warning { icons::DANGER_TRIANGLE } else { icons::INFO_CIRCLE })
                        .size(px(14.0))
                        .text_color(if warning { theme.warning } else { theme.text_muted }),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(div().text_size(crate::typography::ui_rems(12.5)).font_weight(gpui::FontWeight::MEDIUM).child(title))
                        .child(div().text_size(crate::typography::ui_rems(12.0)).text_color(theme.text_muted).child(description)),
                )
        };
        let note = |text: &'static str| {
            div()
                .pt(px(48.0))
                .flex()
                .justify_center()
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(theme.text_muted)
                .child(text)
        };
        let body: AnyElement = match &open.contents {
            Contents::Loading => note(LOADING_FILE).into_any_element(),
            Contents::Failed => note(COULD_NOT_LOAD_FILE).into_any_element(),
            Contents::Missing => banner(FILE_MISSING_TITLE, FILE_MISSING_DESCRIPTION, false).into_any_element(),
            Contents::Text { text, .. } if text.is_empty() => note(EMPTY_FILE).into_any_element(),
            Contents::Text { preview, .. } => div().flex_1().min_h_0().child(preview.clone()).into_any_element(),
            Contents::Image { image, .. } => div()
                .id("shared-file-image")
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .p(px(16.0))
                .child(image_media::preview_element(image, "shared-file-image-preview".into(), |_, _| {}))
                .into_any_element(),
            Contents::Binary { .. } => div()
                .pt(px(48.0))
                .flex()
                .flex_col()
                .items_center()
                .gap(px(10.0))
                .child(div().text_size(crate::typography::ui_rems(13.0)).text_color(theme.text_muted).child(COULD_NOT_SHOW_FILE))
                .child(
                    div()
                        .id("shared-file-open-outside")
                        .px(px(12.0))
                        .h(px(28.0))
                        .flex()
                        .items_center()
                        .rounded(px(Theme::CONTROL_RADIUS))
                        .bg(theme.wash(0.08))
                        .cursor_pointer()
                        .hover(|el| el.bg(theme.glass_hover()))
                        .text_size(crate::typography::ui_rems(12.5))
                        .on_click(cx.listener(|view, _, _, cx| view.open_outside(cx)))
                        .child(OPEN_IN_VIEWER),
                )
                .into_any_element(),
        };
        let file_column = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(header)
            .when(deleted, |el| el.child(banner(FILE_DELETED_TITLE, FILE_DELETED_DESCRIPTION, true)))
            .child(body);
        let current = open.document.path.clone();
        let tree = tree_shown.then(|| self.file_tree(&current, theme, cx));
        let measured = self.width.clone();
        div()
            .id("shared-file-root")
            .relative()
            .size_full()
            .flex()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, _, cx| {
                let modifiers = event.keystroke.modifiers;
                let pressed = Pressed {
                    key: &event.keystroke.key,
                    alt: modifiers.alt,
                    ctrl: modifiers.control,
                    meta: modifiers.platform,
                    shift: modifiers.shift,
                };
                // `zoc`: Escape closes the tree over the file before the file.
                if pressed.key == "escape" && view.tree_overlay && !view.tree_has_room() {
                    view.tree_overlay = false;
                    cx.notify();
                    cx.stop_propagation();
                } else if shared_files_keys::leaves_file(pressed) {
                    view.close_file(cx);
                    cx.stop_propagation();
                }
            }))
            .on_mouse_move(cx.listener(|view, event: &gpui::MouseMoveEvent, _, cx| {
                if view.resizing_tree {
                    view.tree_width = f32::from(event.position.x) - view.tree_left.get();
                    cx.notify();
                }
            }))
            .on_mouse_up(
                gpui::MouseButton::Left,
                cx.listener(|view, _, _, cx| {
                    view.resizing_tree = false;
                    cx.notify();
                }),
            )
            .child(
                gpui::canvas(
                    {
                        let left = self.tree_left.clone();
                        move |bounds, _, _| {
                            measured.set(f32::from(bounds.size.width));
                            left.set(f32::from(bounds.origin.x));
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
            .when_some(tree.filter(|_| tree_beside), |el, tree| {
                el.child(div().w(px(tree_width)).flex_none().h_full().child(tree)).child(
                    div()
                        .id("shared-file-tree-resize")
                        .w(px(2.0))
                        .flex_none()
                        .h_full()
                        .bg(theme.border)
                        .cursor_col_resize()
                        .on_mouse_down(
                            gpui::MouseButton::Left,
                            cx.listener(|view, _, _, cx| {
                                view.resizing_tree = true;
                                cx.stop_propagation();
                                cx.notify();
                            }),
                        ),
                )
            })
            .child(file_column)
            .when(tree_over, |el| {
                let current = open.document.path.clone();
                el.child(
                    div()
                        .absolute()
                        .left_0()
                        .top_0()
                        .bottom_0()
                        .w(px(TREE_WIDTH))
                        .bg(theme.composer_surface_bg())
                        .border_r_1()
                        .border_color(theme.border)
                        .child(self.file_tree(&current, theme, cx)),
                )
            })
            .children(self.row_menu_element(theme, cx))
            .into_any_element()
    }

    /// `fileTree`: the folder's files beside the one open (`qnt`).
    fn file_tree(&self, current: &str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let documents = self.visible_documents();
        let root = FolderNode::tree(&documents);
        let rows = shared_files::folder_rows(&root, &self.tree_expanded, None, Sort::default());
        div()
            .id("shared-file-tree")
            .size_full()
            .overflow_y_scroll()
            .px(px(6.0))
            .py(px(8.0))
            .children(rows.into_iter().map(|row| {
                let current_file = row.path == current && matches!(row.item, RowItem::File { .. });
                let chevron = match row.item {
                    RowItem::Folder { expanded: true, .. } => Some(icons::ALT_ARROW_DOWN),
                    RowItem::Folder { expanded: false, .. } => Some(icons::ALT_ARROW_RIGHT),
                    RowItem::File { .. } => None,
                };
                let open_row = row.clone();
                let (menu_item, menu_path) = (row.item.clone(), row.path.clone());
                div()
                    .id(SharedString::from(format!("shared-tree-{}", row.id())))
                    .h(px(26.0))
                    .pl(px(4.0 + row.depth as f32 * 12.0))
                    .pr(px(4.0))
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .rounded(px(5.0))
                    .cursor_pointer()
                    .when(current_file, |el| el.bg(crate::theme::card_selected_bg()))
                    .hover(|el| el.bg(theme.glass_hover()))
                    .on_click(cx.listener(move |view, _, _, cx| match &open_row.item {
                        RowItem::Folder { .. } => {
                            if !view.tree_expanded.remove(&open_row.path) {
                                view.tree_expanded.insert(open_row.path.clone());
                            }
                            cx.notify();
                        }
                        RowItem::File { document, .. } => view.open_file(document.clone(), cx),
                    }))
                    .on_mouse_down(
                        gpui::MouseButton::Right,
                        cx.listener(move |view, event: &gpui::MouseDownEvent, _, cx| {
                            cx.stop_propagation();
                            view.open_row_menu(menu_item.clone(), menu_path.clone(), event.position, cx);
                        }),
                    )
                    .child(
                        div()
                            .w(px(10.0))
                            .flex_none()
                            .children(chevron.map(|c| icon(c).size(px(9.0)).text_color(theme.text_faint))),
                    )
                    .child(Self::row_icon(&row, theme))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(12.0))
                            .child(SharedString::from(row.name.clone())),
                    )
            }))
            .into_any_element()
    }
}

impl Render for SharedFilesView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.last_shown = Instant::now();
        let theme = Theme::of(cx).clone();
        if self.open.is_some() {
            self.render_file(&theme, cx)
        } else {
            self.render_explorer(&theme, cx)
        }
    }
}

/// What a read file shows: its text through Zeron's Markdown preview (code
/// and data fenced in their language), an image decoded, else its bytes.
fn contents_of(path: &str, answer: &serde_json::Value, cx: &mut Context<SharedFilesView>) -> Contents {
    if let Some(text) = answer["text"].as_str() {
        let text = text.to_owned();
        let source = match FileKind::of(path) {
            FileKind::Markdown => text.clone(),
            _ => {
                let language = path.rsplit('.').next().filter(|_| path.contains('.')).unwrap_or("text");
                let fence = if text.contains("```") { "````" } else { "```" };
                format!("{fence}{language}\n{text}\n{fence}\n")
            }
        };
        let open: Rc<dyn Fn(String, &mut gpui::App)> = Rc::new(|_, _| {});
        let preview = cx.new(|cx| {
            let mut preview = MarkdownPreview::new(path.to_owned(), open, cx);
            preview.set_source(source, false, cx);
            preview
        });
        return Contents::Text { text, preview };
    }
    let Some(bytes) = answer["base64"].as_str().and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
    else {
        return Contents::Failed;
    };
    let content_type = answer["contentType"].as_str().unwrap_or_default();
    if content_type.starts_with("image/")
        && let Ok(image) = image_media::decode_image(content_type, bytes.clone())
    {
        return Contents::Image { bytes, image };
    }
    Contents::Binary { bytes }
}

/// `itemCount`.
fn items(count: usize) -> String {
    if count == 1 { "1 item".to_owned() } else { format!("{count} items") }
}

/// A row's modified time, as the roster shows ages.
fn modified(updated_ms: i64) -> String {
    if updated_ms <= 0 {
        return String::new();
    }
    chrono::DateTime::from_timestamp_millis(updated_ms)
        .map(|at| crate::pull_requests::relative_time(at, chrono::Utc::now()))
        .unwrap_or_default()
}

pub(super) fn dirs_downloads() -> std::path::PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|home| std::path::PathBuf::from(home).join("Downloads"))
        .unwrap_or_else(std::env::temp_dir)
}
