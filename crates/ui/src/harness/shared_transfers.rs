//! Adding files to a workstream's shared folder and downloading from it, as
//! the Factory desktop app runs them (`Sau`, R:898153; the folder download at
//! R:897440; statuses `Doc`, R:555090-555290). The rules are in
//! [`super::shared_upload`]; Droid's daemon stores the files.
//!
//! A status bar under the explorer says how each stands. One addition and one
//! download run at a time; a new download replaces the one running.
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use base64::Engine as _;
use futures::StreamExt as _;
use futures::channel::oneshot;
use gpui::{
    AnyElement, Context, Entity, EventEmitter, InteractiveElement, IntoElement, ParentElement, Render,
    SharedString, StatefulInteractiveElement, Styled, Task, Window, div, prelude::FluentBuilder, px,
};
use serde_json::{Value, json};
use zeron_harness::droid::{SharedDocument, SharedListing, SharedRefusal, SharedReplace, zip_files};
use zeron_rpc::methods;

use super::shared_files;
use super::shared_upload::{self, BatchFailure, Candidate, Contents, Ready, SkipReason, Skipped};
use crate::state::{AppState, EngineHandle};
use crate::theme::Theme;

// `add`, `download` (I:16188-16268).
const CANCEL: &str = "Cancel";
const DISMISS: &str = "Dismiss";
const SHOW_DETAILS: &str = "Details";
const HIDE_DETAILS: &str = "Hide details";
const REPLACE_TITLE: &str = "Replace existing files?";
const REPLACE: &str = "Replace";
const SKIP_THESE: &str = "Skip these";
const TAB_SWITCH_CANCELS: &str = "Switching tabs cancels the download.";

/// `kii`, `Mxd`: text files and binary ones sent at once.
const TEXT_AT_ONCE: usize = 4;
const BINARY_AT_ONCE: usize = 2;
/// `Oxd`, `Pxd`: the same, read for a download.
const TEXT_READS: usize = 4;
const BINARY_READS: usize = 2;
/// `Lxd`, `Rii`: what one zip can hold.
const ZIP_FILES: usize = 65535;
const ZIP_BYTES: u64 = 1024 * 1024 * 1024;

/// What was added (`onAdded`).
pub struct FilesAdded {
    pub folder: String,
    pub paths: Vec<String>,
    /// The first file already shows in the fresh listing (`listed`).
    pub listed: bool,
    pub listing: Option<SharedListing>,
}

#[derive(Clone, Copy)]
enum Confirm {
    Cancel,
    Skip,
    Replace,
}

enum AddStatus {
    Preparing { total: usize },
    Confirming { paths: Vec<String> },
    Running { done: usize, total: usize },
    Finished { added: usize, skipped: Vec<Skipped> },
    Failed(BatchFailure),
}

enum DownloadStatus {
    Listing { name: String },
    Running { name: String, done: usize, total: usize },
    ReadFailed { name: String },
    TooLarge { name: String },
}

pub struct SharedTransfers {
    state: Entity<AppState>,
    add: Option<AddStatus>,
    details_open: bool,
    confirm: Option<oneshot::Sender<Confirm>>,
    cancelled: Arc<AtomicBool>,
    download: Option<DownloadStatus>,
    _add: Option<Task<()>>,
    _download: Option<Task<()>>,
}

impl EventEmitter<FilesAdded> for SharedTransfers {}

/// `Xru`, `Zru`: text first, then binaries, each at its own pace.
fn split_by_kind(documents: Vec<SharedDocument>) -> (Vec<SharedDocument>, Vec<SharedDocument>) {
    documents.into_iter().partition(|document| document.file.is_none())
}

/// A read document's bytes, and whether they're worth compressing.
async fn read_bytes(engine: EngineHandle, params: Value, id: String) -> Option<(Vec<u8>, bool)> {
    let mut params = params;
    params["documentId"] = Value::String(id);
    let answer = engine.client().call(methods::READ_SHARED_FILE, params).await.ok()?;
    if answer["notFound"] == true {
        return None;
    }
    if let Some(text) = answer["text"].as_str() {
        return Some((text.as_bytes().to_vec(), true));
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(answer["base64"].as_str()?).ok()?;
    Some((bytes, false))
}

async fn list_all(engine: &EngineHandle, params: &Value) -> Option<SharedListing> {
    let mut params = params.clone();
    params["all"] = Value::Bool(true);
    let answer = engine.client().call(methods::LIST_SHARED_FILES, params).await.ok()?;
    serde_json::from_value(answer).ok()
}

/// The file live at `path`, if any. `Err`: the folder couldn't say, which isn't
/// the same as nothing being there.
async fn find(engine: &EngineHandle, params: &Value, path: &str) -> Result<Option<SharedDocument>, String> {
    let mut params = params.clone();
    params["path"] = Value::String(path.to_owned());
    let answer = engine.client().call(methods::FIND_SHARED_FILE, params).await.map_err(|error| error.to_string())?;
    serde_json::from_value(answer["document"].clone()).map_err(|error| error.to_string())
}

/// One file's way in: added, or why not (`ye`, `Ee`).
async fn send(
    engine: EngineHandle,
    params: Value,
    ready: Ready,
    replace: Option<SharedReplace>,
) -> Result<String, Skipped> {
    let Ready { path, contents } = ready;
    let mut request = params.clone();
    request["path"] = Value::String(path.clone());
    let replacing = replace.is_some();
    if let Some(replace) = replace {
        request["replace"] = json!(replace);
    }
    match contents {
        Contents::Text(text) => request["text"] = Value::String(text),
        Contents::Binary { content_type, bytes } => {
            request["contentType"] = Value::String(content_type.to_owned());
            request["base64"] = Value::String(base64::engine::general_purpose::STANDARD.encode(bytes));
        }
    }
    let answer = engine.client().call(methods::ADD_SHARED_FILE, request).await;
    let refusal = match answer {
        Ok(answer) if answer["added"] == true => return Ok(path),
        Ok(answer) => serde_json::from_value::<SharedRefusal>(answer["refused"].clone())
            .unwrap_or(SharedRefusal { status: 0, code: None }),
        Err(_) => SharedRefusal { status: 0, code: None },
    };
    let mut reason = SkipReason::of_refusal(refusal.code.as_deref(), refusal.status, replacing);
    // A path that's taken with nothing live on it holds a deleted file.
    if !replacing && reason == SkipReason::AlreadyExists && matches!(find(&engine, &params, &path).await, Ok(None)) {
        reason = SkipReason::DeletedAtPath;
    }
    tracing::warn!(path, ?refusal, "a file could not join the shared folder");
    Err(Skipped { path, reason })
}

impl SharedTransfers {
    pub fn new(state: Entity<AppState>, _: &mut Context<Self>) -> Self {
        Self {
            state,
            add: None,
            details_open: false,
            confirm: None,
            cancelled: Arc::new(AtomicBool::new(false)),
            download: None,
            _add: None,
            _download: None,
        }
    }

    /// `JAo`: an addition hasn't ended.
    fn adding(&self) -> bool {
        matches!(
            self.add,
            Some(AddStatus::Preparing { .. } | AddStatus::Confirming { .. } | AddStatus::Running { .. })
        )
    }

    /// `N`, `M`: add `paths` to `folder`, unless an addition is under way.
    pub fn add(&mut self, paths: Vec<PathBuf>, folder: String, params: Value, cx: &mut Context<Self>) {
        if self.adding() {
            return;
        }
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        self.cancelled = cancelled.clone();
        self.details_open = false;
        let executor = cx.background_executor().clone();
        self._add = Some(cx.spawn(async move |this, cx| {
            let collecting = executor.spawn(async move { shared_upload::collect(&paths) });
            let candidates: Vec<Candidate> = collecting.await;
            let total = match shared_upload::check_batch(&candidates) {
                Ok(total) => total,
                Err(failure) => {
                    this.update(cx, |view, cx| view.set_add(Some(AddStatus::Failed(failure)), cx)).ok();
                    return;
                }
            };
            this.update(cx, |view, cx| view.set_add(Some(AddStatus::Preparing { total }), cx)).ok();
            let target = folder.clone();
            let (mut ready, mut skipped) =
                executor.spawn(async move { shared_upload::prepare(&target, &candidates) }).await;
            if ready.is_empty() {
                this.update(cx, |view, cx| view.finish(0, skipped, cx)).ok();
                return;
            }

            // `D`: what's already there, by path.
            let wanted: HashSet<String> = ready.iter().map(|file| file.path.clone()).collect();
            let listing = engine
                .client()
                .call(methods::LIST_SHARED_FILES, params.clone())
                .await
                .ok()
                .and_then(|answer| serde_json::from_value::<SharedListing>(answer).ok());
            let Some(listing) = listing else {
                this.update(cx, |view, cx| view.set_add(Some(AddStatus::Failed(BatchFailure::Unknown)), cx)).ok();
                return;
            };
            let mut existing: HashMap<String, SharedDocument> = listing
                .documents
                .iter()
                .filter(|document| wanted.contains(&document.path) && document.retired_at.is_none())
                .map(|document| (document.path.clone(), document.clone()))
                .collect();
            if listing.truncated || listing.documents.len() >= zeron_harness::droid::FILES_TAB_CAP {
                let unknown: Vec<String> = wanted.iter().filter(|path| !existing.contains_key(*path)).cloned().collect();
                let found: Vec<Option<SharedDocument>> = futures::stream::iter(unknown)
                    .map(|path| {
                        let (engine, params) = (engine.clone(), params.clone());
                        // Unknown stays unknown: the add itself refuses a taken path.
                        async move { find(&engine, &params, &path).await.ok().flatten() }
                    })
                    .buffer_unordered(TEXT_AT_ONCE)
                    .collect()
                    .await;
                existing.extend(found.into_iter().flatten().map(|document| (document.path.clone(), document)));
            }

            // `_`: replacing asks first.
            if !existing.is_empty() {
                let paths: Vec<String> =
                    ready.iter().map(|file| file.path.clone()).filter(|path| existing.contains_key(path)).collect();
                let (answer, answered) = oneshot::channel();
                this.update(cx, |view, cx| {
                    view.confirm = Some(answer);
                    view.set_add(Some(AddStatus::Confirming { paths }), cx);
                })
                .ok();
                match answered.await.unwrap_or(Confirm::Cancel) {
                    Confirm::Cancel => {
                        this.update(cx, |view, cx| view.set_add(None, cx)).ok();
                        return;
                    }
                    Confirm::Skip => {
                        ready.retain(|file| {
                            let exists = existing.contains_key(&file.path);
                            if exists {
                                skipped.push(Skipped { path: file.path.clone(), reason: SkipReason::AlreadyExists });
                            }
                            !exists
                        });
                    }
                    Confirm::Replace => {}
                }
            }

            // `le`, `ye`: text first, then binaries.
            let total = ready.len();
            let mut done = 0;
            this.update(cx, |view, cx| view.set_add(Some(AddStatus::Running { done, total }), cx)).ok();
            let (text, binary): (Vec<Ready>, Vec<Ready>) =
                ready.into_iter().partition(|file| matches!(file.contents, Contents::Text(_)));
            let mut added: Vec<String> = Vec::new();
            for (files, at_once) in [(text, TEXT_AT_ONCE), (binary, BINARY_AT_ONCE)] {
                let mut sending = futures::stream::iter(files)
                    .map(|file| {
                        let (engine, params, cancelled) = (engine.clone(), params.clone(), cancelled.clone());
                        let replace = existing.get(&file.path).map(|document| SharedReplace {
                            document_id: document.id.clone(),
                            expected_version: document.version.clone(),
                        });
                        async move {
                            if cancelled.load(Ordering::Relaxed) {
                                return None;
                            }
                            Some(send(engine, params, file, replace).await)
                        }
                    })
                    .buffer_unordered(at_once);
                while let Some(sent) = sending.next().await {
                    let Some(sent) = sent else { continue };
                    match sent {
                        Ok(path) => added.push(path),
                        Err(skip) => skipped.push(skip),
                    }
                    done += 1;
                    this.update(cx, |view, cx| view.set_add(Some(AddStatus::Running { done, total }), cx)).ok();
                }
            }

            // `be`: the listing again, so the new files show.
            if !added.is_empty() {
                added.sort();
                let answer = engine.client().call(methods::LIST_SHARED_FILES, params.clone()).await.ok();
                let listing = answer.and_then(|answer| serde_json::from_value::<SharedListing>(answer).ok());
                let first = added.first().cloned();
                let listed = match (&listing, &first) {
                    (Some(listing), Some(first)) => listing.documents.iter().any(|d| &d.path == first),
                    _ => first.is_none(),
                };
                let paths = added.clone();
                this.update(cx, |_, cx| cx.emit(FilesAdded { folder, paths, listed, listing })).ok();
            }
            let count = added.len();
            this.update(cx, |view, cx| view.finish(count, skipped, cx)).ok();
        }));
    }

    fn set_add(&mut self, status: Option<AddStatus>, cx: &mut Context<Self>) {
        self.add = status;
        cx.notify();
    }

    fn finish(&mut self, added: usize, skipped: Vec<Skipped>, cx: &mut Context<Self>) {
        self.set_add(Some(AddStatus::Finished { added, skipped }), cx);
    }

    fn answer(&mut self, answer: Confirm) {
        if let Some(sender) = self.confirm.take() {
            sender.send(answer).ok();
        }
    }

    /// `downloadFile`: one file, saved where the person says.
    pub fn download_file(&mut self, document: SharedDocument, params: Value, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let name = shared_files::file_name(&document.path).to_owned();
        self.download = None;
        self._download = Some(cx.spawn(async move |this, cx| {
            match read_bytes(engine, params, document.id).await {
                Some((bytes, _)) => {
                    this.update(cx, |view, cx| view.save(name, bytes, cx)).ok();
                }
                None => {
                    this.update(cx, |view, cx| view.set_download(Some(DownloadStatus::ReadFailed { name }), cx)).ok();
                }
            }
        }));
        cx.notify();
    }

    /// `downloadFolder`: a folder, as `{name}.zip`.
    pub fn download_folder(&mut self, folder: String, params: Value, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let name = shared_files::file_name(&folder).to_owned();
        self.download = Some(DownloadStatus::Listing { name: name.clone() });
        let executor = cx.background_executor().clone();
        self._download = Some(cx.spawn(async move |this, cx| {
            let fail = |status: DownloadStatus, this: &gpui::WeakEntity<Self>, cx: &mut gpui::AsyncApp| {
                this.update(cx, |view, cx| view.set_download(Some(status), cx)).ok();
            };
            let Some(listing) = list_all(&engine, &params).await else {
                fail(DownloadStatus::ReadFailed { name }, &this, cx);
                return;
            };
            let prefix = format!("{folder}/");
            let documents: Vec<SharedDocument> = listing
                .documents
                .into_iter()
                .filter(|d| d.path.starts_with(&prefix) && d.path != super::ledger::PROGRESS_PATH && d.retired_at.is_none())
                .collect();
            let listed_bytes: u64 = documents.iter().filter_map(|d| d.file.as_ref()).map(|file| file.size_bytes).sum();
            if documents.len() > ZIP_FILES || listed_bytes > ZIP_BYTES {
                fail(DownloadStatus::TooLarge { name }, &this, cx);
                return;
            }
            let total = documents.len();
            let mut done = 0;
            let mut read_total: u64 = 0;
            let mut files = Vec::with_capacity(total);
            let running = |done: usize| DownloadStatus::Running { name: name.clone(), done, total };
            this.update(cx, |view, cx| view.set_download(Some(running(done)), cx)).ok();
            let (text, binary) = split_by_kind(documents);
            for (documents, at_once) in [(text, TEXT_READS), (binary, BINARY_READS)] {
                let mut reading = futures::stream::iter(documents)
                    .map(|document| {
                        let (engine, params) = (engine.clone(), params.clone());
                        async move {
                            let read = read_bytes(engine, params, document.id).await;
                            (document.path, read)
                        }
                    })
                    .buffer_unordered(at_once);
                while let Some((path, read)) = reading.next().await {
                    let Some((bytes, compress)) = read else {
                        fail(DownloadStatus::ReadFailed { name: name.clone() }, &this, cx);
                        return;
                    };
                    read_total += bytes.len() as u64;
                    if read_total > ZIP_BYTES {
                        fail(DownloadStatus::TooLarge { name: name.clone() }, &this, cx);
                        return;
                    }
                    files.push((path[prefix.len()..].to_owned(), bytes, compress));
                    done += 1;
                    this.update(cx, |view, cx| view.set_download(Some(running(done)), cx)).ok();
                }
            }
            match executor.spawn(async move { zip_files(files) }).await {
                Ok(bytes) => {
                    let file_name = format!("{name}.zip");
                    this.update(cx, |view, cx| {
                        view.set_download(None, cx);
                        view.save(file_name, bytes, cx);
                    })
                    .ok();
                }
                Err(error) => {
                    tracing::warn!(%error, "a shared folder could not be zipped");
                    fail(DownloadStatus::ReadFailed { name: name.clone() }, &this, cx);
                }
            }
        }));
        cx.notify();
    }

    fn set_download(&mut self, status: Option<DownloadStatus>, cx: &mut Context<Self>) {
        self.download = status;
        cx.notify();
    }

    /// Ask where it goes, then write it (Factory's browser download saves to
    /// the download folder; a desktop app asks).
    fn save(&mut self, name: String, bytes: Vec<u8>, cx: &mut Context<Self>) {
        let downloads = super::shared_files_view::dirs_downloads();
        let chosen = cx.prompt_for_new_path(&downloads, Some(&name));
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(path))) = chosen.await else {
                return;
            };
            // Up to 1 GB: not on the foreground.
            let written = cx.background_executor().spawn(async move { std::fs::write(&path, bytes) }).await;
            if let Err(error) = written {
                tracing::warn!(?error, "could not save a shared file");
                this.update(cx, |view, cx| view.set_download(Some(DownloadStatus::ReadFailed { name }), cx)).ok();
            }
        })
        .detach();
    }

    /// `abandon`: stop a download under way.
    pub fn abandon_download(&mut self, cx: &mut Context<Self>) {
        if matches!(self.download, Some(DownloadStatus::Listing { .. } | DownloadStatus::Running { .. })) {
            self._download = None;
            self.set_download(None, cx);
        }
    }

    fn text_button(
        id: &'static str,
        label: &'static str,
        primary: bool,
        theme: &Theme,
    ) -> gpui::Stateful<gpui::Div> {
        div()
            .id(id)
            .h(px(26.0))
            .px(px(8.0))
            .flex()
            .flex_none()
            .items_center()
            .rounded(px(Theme::CONTROL_RADIUS))
            .cursor_pointer()
            .text_size(crate::typography::ui_rems(12.0))
            .map(|el| {
                if primary {
                    el.bg(theme.accent).text_color(theme.on_accent)
                } else {
                    el.text_color(theme.text_muted).hover(|el| el.bg(theme.glass_hover()))
                }
            })
            .child(label)
    }

    fn bar(theme: &Theme) -> gpui::Div {
        div()
            .mx(px(12.0))
            .mb(px(8.0))
            .px(px(10.0))
            .py(px(6.0))
            .flex()
            .flex_col()
            .gap(px(4.0))
            .rounded(px(8.0))
            .bg(theme.wash(0.06))
            .text_size(crate::typography::ui_rems(12.5))
    }

    fn line(text: String, button: Option<AnyElement>) -> gpui::Div {
        div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(div().flex_1().min_w_0().child(SharedString::from(text)))
            .children(button)
    }

    fn path_list(paths: Vec<String>, more: usize, theme: &Theme) -> gpui::Div {
        div()
            .flex()
            .flex_col()
            .text_size(crate::typography::ui_rems(11.5))
            .text_color(theme.text_muted)
            .children(paths.into_iter().map(|path| div().truncate().child(SharedString::from(path))))
            .when(more > 0, |el| {
                el.child(div().text_color(theme.text_faint).child(SharedString::from(shared_upload::and_more(more))))
            })
    }

    fn add_bar(&self, status: &AddStatus, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let dismiss = |cx: &mut Context<Self>| {
            Self::text_button("shared-add-dismiss", DISMISS, false, theme)
                .on_click(cx.listener(|view, _, _, cx| view.set_add(None, cx)))
                .into_any_element()
        };
        match status {
            AddStatus::Preparing { total } => {
                Self::bar(theme).child(Self::line(shared_upload::preparing_text(*total), None)).into_any_element()
            }
            AddStatus::Confirming { paths } => {
                let shown: Vec<String> = paths.iter().take(shared_upload::CONFIRM_SHOWN).cloned().collect();
                let more = paths.len().saturating_sub(shown.len());
                Self::bar(theme)
                    .child(div().font_weight(gpui::FontWeight::MEDIUM).child(REPLACE_TITLE))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(theme.text_muted)
                            .child(SharedString::from(shared_upload::replace_text(paths.len()))),
                    )
                    .child(Self::path_list(shown, more, theme))
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap(px(6.0))
                            .child(Self::text_button("shared-add-cancel", CANCEL, false, theme).on_click(cx.listener(
                                |view, _, _, _| view.answer(Confirm::Cancel),
                            )))
                            .child(Self::text_button("shared-add-skip", SKIP_THESE, false, theme).on_click(cx.listener(
                                |view, _, _, _| view.answer(Confirm::Skip),
                            )))
                            .child(Self::text_button("shared-add-replace", REPLACE, true, theme).on_click(cx.listener(
                                |view, _, _, _| view.answer(Confirm::Replace),
                            ))),
                    )
                    .into_any_element()
            }
            AddStatus::Running { done, total } => {
                let cancelled = self.cancelled.clone();
                let cancel = Self::text_button("shared-add-stop", CANCEL, false, theme)
                    .on_click(move |_, _, _| cancelled.store(true, Ordering::Relaxed))
                    .into_any_element();
                Self::bar(theme).child(Self::line(shared_upload::adding_text(*done, *total), Some(cancel))).into_any_element()
            }
            AddStatus::Finished { added, skipped } => {
                let open = self.details_open;
                let details = (!skipped.is_empty()).then(|| {
                    Self::text_button("shared-add-details", if open { HIDE_DETAILS } else { SHOW_DETAILS }, false, theme)
                        .on_click(cx.listener(|view, _, _, cx| {
                            view.details_open = !view.details_open;
                            cx.notify();
                        }))
                });
                let shown: Vec<String> = skipped
                    .iter()
                    .take(shared_upload::DETAILS_SHOWN)
                    .map(|skip| format!("{}: {}", skip.path, skip.reason.text()))
                    .collect();
                let more = skipped.len().saturating_sub(shown.len());
                Self::bar(theme)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .child(div().flex_1().min_w_0().child(SharedString::from(shared_upload::finished_text(*added, skipped.len()))))
                            .children(details)
                            .child(dismiss(cx)),
                    )
                    .when(open, |el| el.child(Self::path_list(shown, more, theme)))
                    .into_any_element()
            }
            AddStatus::Failed(failure) => {
                Self::bar(theme).child(Self::line(failure.text(), Some(dismiss(cx)))).into_any_element()
            }
        }
    }

    fn download_bar(status: &DownloadStatus, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let button = |id: &'static str, label: &'static str, cx: &mut Context<Self>| {
            Self::text_button(id, label, false, theme)
                .on_click(cx.listener(|view, _, _, cx| {
                    view._download = None;
                    view.set_download(None, cx);
                }))
                .into_any_element()
        };
        match status {
            DownloadStatus::Listing { name } => Self::bar(theme)
                .child(Self::line(format!("Preparing {name}.zip…"), Some(button("shared-download-cancel", CANCEL, cx))))
                .into_any_element(),
            DownloadStatus::Running { name, done, total } => {
                let files = if *total == 1 { "file" } else { "files" };
                Self::bar(theme)
                    .child(Self::line(
                        format!("Downloading {name}: {done} of {total} {files}"),
                        Some(button("shared-download-cancel", CANCEL, cx)),
                    ))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(11.5))
                            .text_color(theme.text_muted)
                            .child(TAB_SWITCH_CANCELS),
                    )
                    .into_any_element()
            }
            DownloadStatus::ReadFailed { name } => Self::bar(theme)
                .child(Self::line(format!("Couldn't download {name}. Try again."), Some(button("shared-download-dismiss", DISMISS, cx))))
                .into_any_element(),
            DownloadStatus::TooLarge { name } => Self::bar(theme)
                .child(Self::line(format!("{name} is too large to download at once"), Some(button("shared-download-dismiss", DISMISS, cx))))
                .into_any_element(),
        }
    }
}

impl Render for SharedTransfers {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).clone();
        let add = self.add.take();
        let add_bar = add.as_ref().map(|status| self.add_bar(status, &theme, cx));
        self.add = add;
        let download = self.download.take();
        let download_bar = download.as_ref().map(|status| Self::download_bar(status, &theme, cx));
        self.download = download;
        div().flex_none().flex().flex_col().children(add_bar).children(download_bar)
    }
}
