//! The window's side of a workstream's transfers (files_transfers.rs): an
//! addition (`Sau`, R:898153) and a download (`Jru`, R:897353), run here
//! against Droid's shared folder through the engine (`ListSharedFiles`,
//! `FindSharedFile`, `ReadSharedFile`, `AddSharedFile`), each step
//! published as the tab's `transfer`. Carried from the frozen GPUI app's
//! crates/ui/src/harness/shared_transfers.rs.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::rc::Rc;

use base64::Engine as _;
use serde_json::{Value as Json, json};
use tokio::sync::oneshot;

use super::super::{Bridge, call};
use super::files::FIND;
use super::files_transfers::{self, AddStatus, Ask, Confirm, DownloadStatus, Pick, Target};
use super::ledger::PROGRESS_PATH;
use super::shared_files::file_name;
use super::shared_folder::{LIST, READ};
use super::shared_upload::{self, BatchFailure, Contents, Ready, SkipReason, Skipped};

const ADD: &str = "AddSharedFile";
/// `kii`, `Mxd`: text files and binary ones sent at once.
const TEXT_AT_ONCE: usize = 4;
const BINARY_AT_ONCE: usize = 2;
/// `Oxd`, `Pxd`: the same, read for a download.
const TEXT_READS: usize = 4;
const BINARY_READS: usize = 2;
/// The folder's listing cap (`o8o`): past it, a path not listed is looked for.
const TAB_CAP: usize = 500;

/// `work` run on each of `items`, `at_once` at a time; `each` hears every
/// result as it lands and says whether to go on (false: the rest are
/// dropped, as a cancelled addition's are). Done once every worker is.
async fn pooled<T: 'static, R: 'static, F: Future<Output = R> + 'static>(
    b: &Rc<Bridge>,
    items: Vec<T>,
    at_once: usize,
    work: impl Fn(T) -> F + 'static,
    each: impl FnMut(R) -> bool + 'static,
) {
    let queue = Rc::new(RefCell::new(items.into_iter().collect::<VecDeque<T>>()));
    let (work, each) = (Rc::new(work), Rc::new(RefCell::new(each)));
    let mut done = Vec::new();
    for _ in 0..at_once.max(1) {
        let (tx, rx) = oneshot::channel::<()>();
        done.push(rx);
        let (queue, work, each) = (queue.clone(), work.clone(), each.clone());
        b.tasks.spawn(async move {
            loop {
                let Some(item) = queue.borrow_mut().pop_front() else { break };
                let result = work(item).await;
                if !(each.borrow_mut())(result) {
                    queue.borrow_mut().clear();
                }
            }
            tx.send(()).ok();
        });
    }
    for rx in done {
        rx.await.ok();
    }
}

/// `work` on a thread of its own (a batch's files read, a zip made, a
/// file written: up to 1 GB, never on the window's thread).
async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, mut rx) = zgx::task::latest();
    std::thread::spawn(move || {
        tx.send(work());
    });
    rx.recv().await
}

/// A read document's bytes, and whether they're worth compressing.
pub(super) async fn read_bytes_with<F, Fut>(space: String, id: String, rpc: &F) -> Option<(Vec<u8>, bool)>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let answer = match rpc(READ, json!({ "spaceId": space, "documentId": id })).await {
        Ok(answer) => answer,
        Err(e) => {
            eprintln!("zeron-zgx: plugins: shared folder {space}: {READ} ({id}) failed: {e}");
            return None;
        }
    };
    if answer["notFound"] == true {
        return None;
    }
    if let Some(text) = answer["text"].as_str() {
        return Some((text.as_bytes().to_vec(), true));
    }
    let Some(encoded) = answer["base64"].as_str() else {
        eprintln!("zeron-zgx: plugins: shared folder {space}: {READ} ({id}) missing text and base64 payload");
        return None;
    };
    match base64::engine::general_purpose::STANDARD.decode(encoded) {
        Ok(bytes) => Some((bytes, false)),
        Err(e) => {
            eprintln!("zeron-zgx: plugins: shared folder {space}: {READ} ({id}) base64 decode failed: {e}");
            None
        }
    }
}

async fn read_bytes(space: String, id: String) -> Option<(Vec<u8>, bool)> {
    read_bytes_with(space, id, &call).await
}

/// The live document at `path`, if any; `Err`: the folder couldn't say.
async fn find_with<F, Fut>(space: &str, path: &str, rpc: &F) -> Result<Option<Json>, String>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let answer = rpc(FIND, json!({ "spaceId": space, "path": path })).await?;
    Ok(Some(answer["document"].clone()).filter(|d| d.is_object()))
}

async fn find(space: &str, path: &str) -> Result<Option<Json>, String> {
    find_with(space, path, &call).await
}

/// One file's way in: added, or why not (`ye`, `Ee`).
pub(super) async fn send_with<F, Fut>(space: String, ready: Ready, replace: Option<Json>, rpc: &F) -> Result<String, Skipped>
where
    F: Fn(&'static str, Json) -> Fut,
    Fut: Future<Output = Result<Json, String>>,
{
    let Ready { path, contents } = ready;
    let mut request = json!({ "spaceId": space, "path": path });
    let replacing = replace.is_some();
    if let Some(replace) = replace {
        request["replace"] = replace;
    }
    match contents {
        Contents::Text(text) => request["text"] = Json::String(text),
        Contents::Binary { content_type, bytes } => {
            request["contentType"] = Json::String(content_type.to_owned());
            request["base64"] = Json::String(base64::engine::general_purpose::STANDARD.encode(bytes));
        }
    }
    let refusal = match rpc(ADD, request).await {
        Ok(answer) if answer["added"] == true => return Ok(path),
        Ok(answer) => answer["refused"].clone(),
        Err(e) => {
            eprintln!("zeron-zgx: plugins: shared folder {space}: {path} could not join it ({e})");
            return Err(Skipped { path, reason: SkipReason::Failed });
        }
    };
    let status = refusal["status"].as_u64().unwrap_or(0) as u16;
    let mut reason = SkipReason::of_refusal(refusal["code"].as_str(), status, replacing);
    // A path that's taken with nothing live on it holds a deleted file.
    if !replacing && reason == SkipReason::AlreadyExists && matches!(find_with(&space, &path, rpc).await, Ok(None)) {
        reason = SkipReason::DeletedAtPath;
    }
    eprintln!("zeron-zgx: plugins: shared folder {space}: {path} could not join it ({refusal})");
    Err(Skipped { path, reason })
}

async fn send(space: String, ready: Ready, replace: Option<Json>) -> Result<String, Skipped> {
    send_with(space, ready, replace, &call).await
}

pub(super) fn resolve_pick(space: &str, picked: Result<Option<Vec<PathBuf>>, String>) -> Result<Option<Vec<PathBuf>>, BatchFailure> {
    match picked {
        Ok(Some(paths)) if !paths.is_empty() => Ok(Some(paths)),
        Ok(_) => Ok(None),
        Err(e) => {
            eprintln!("zeron-zgx: plugins: shared folder {space}: file picker failed: {e}");
            Err(BatchFailure::Unknown)
        }
    }
}

pub(super) async fn collect_batch(
    space: &str,
    work: impl FnOnce() -> Vec<shared_upload::Candidate> + Send + 'static,
) -> Result<(Vec<shared_upload::Candidate>, usize), BatchFailure> {
    let Some(candidates) = off_thread(work).await else {
        eprintln!("zeron-zgx: plugins: shared folder {space}: upload collect worker panicked");
        return Err(BatchFailure::Unknown);
    };
    let total = shared_upload::check_batch(&candidates)?;
    Ok((candidates, total))
}

pub(super) async fn prepare_batch(
    space: &str,
    work: impl FnOnce() -> (Vec<Ready>, Vec<Skipped>) + Send + 'static,
) -> Result<(Vec<Ready>, Vec<Skipped>), BatchFailure> {
    let Some(prepared) = off_thread(work).await else {
        eprintln!("zeron-zgx: plugins: shared folder {space}: upload prepare worker panicked");
        return Err(BatchFailure::Unknown);
    };
    Ok(prepared)
}

/// The live (not retired) documents of a listing answer.
fn live(listing: &Json) -> Vec<Json> {
    listing["documents"].as_array().map(|d| d.iter().filter(|d| d["retiredAt"].is_null()).cloned().collect()).unwrap_or_default()
}

impl Bridge {
    fn droid_space_of(&self, workstream: &str) -> Option<String> {
        super::files::space_of(self.droid.borrow().listing.as_ref(), workstream)
    }

    /// A transfer asked of a tab: begun (it runs on), or answered, then
    /// published; answered with nothing.
    pub(super) fn droid_transfer(self: &Rc<Self>, ask: Ask) -> Result<Json, String> {
        match ask {
            Ask::Add { workstream, folder, pick, paths } => {
                let space = self.droid_space_of(&workstream).ok_or("This workstream has no shared folder yet")?;
                let me = self.clone();
                self.tasks.spawn(async move {
                    let paths = match pick {
                        None => paths,
                        Some(pick) => match resolve_pick(&space, me.droid_pick(pick).await) {
                            Ok(Some(paths)) => paths,
                            Ok(None) => return,
                            Err(failure) => {
                                me.droid_set_add(&workstream, Some(AddStatus::Failed(failure)));
                                return;
                            }
                        },
                    };
                    me.droid_add(workstream, space, folder, paths).await;
                });
            }
            Ask::Answer { workstream, answer } => self.droid.borrow_mut().transfers.answer(&workstream, answer),
            Ask::Cancel { workstream } => self.droid.borrow_mut().transfers.cancel(&workstream),
            Ask::Dismiss { workstream, download } => self.droid.borrow_mut().transfers.dismiss(&workstream, download),
            Ask::Download { workstream, target } => {
                let space = self.droid_space_of(&workstream).ok_or("This workstream has no shared folder yet")?;
                let me = self.clone();
                match target {
                    Target::File { id } => {
                        let run = self.droid.borrow_mut().transfers.start_download(&workstream, None);
                        let name = self.droid_file_name(&workstream, &id);
                        self.tasks.spawn(async move { me.droid_download_file(workstream, space, id, name, run).await });
                    }
                    Target::Folder { folder } => {
                        let name = file_name(&folder).to_string();
                        let run = self.droid.borrow_mut().transfers.start_download(&workstream, Some(DownloadStatus::Listing { name: name.clone() }));
                        self.tasks.spawn(async move { me.droid_download_folder(workstream, space, folder, name, run).await });
                    }
                }
            }
        }
        self.droid_publish();
        Ok(Json::Null)
    }

    /// The + menu's pickers ("Upload files…", "Upload folder…").
    async fn droid_pick(&self, pick: Pick) -> Result<Option<Vec<PathBuf>>, String> {
        let dialogs = self.dialogs.clone();
        let chosen = match pick {
            Pick::Files => dialogs.open_files(zgx_desktop::FileDialogOptions::new("Upload files")).await,
            Pick::Folder => dialogs.open_folders(zgx_desktop::FileDialogOptions::new("Upload folder")).await,
        };
        chosen.map_err(|e| e.to_string())
    }

    /// A listed file's name, by its id (its path's last part).
    fn droid_file_name(&self, workstream: &str, id: &str) -> String {
        let d = self.droid.borrow();
        let space = super::files::space_of(d.listing.as_ref(), workstream);
        space
            .and_then(|s| super::files::live(&d.folders, &s).into_iter().find(|doc| doc.id == id))
            .map(|doc| file_name(&doc.path).to_string())
            .unwrap_or_else(|| "download".into())
    }

    fn droid_set_add(&self, workstream: &str, status: Option<AddStatus>) {
        self.droid.borrow_mut().transfers.set_add(workstream, status);
        self.droid_publish();
    }

    /// `N`, `M`: `paths` added to `folder`, unless an addition is under way.
    async fn droid_add(self: Rc<Self>, workstream: String, space: String, folder: String, paths: Vec<PathBuf>) {
        let Some(cancelled) = self.droid.borrow_mut().transfers.start_add(&workstream) else { return };
        let ws = workstream.as_str();
        let (candidates, total) = match collect_batch(&space, {
            let paths = paths.clone();
            move || shared_upload::collect(&paths)
        })
        .await
        {
            Ok(ok) => ok,
            Err(failure) => return self.droid_set_add(ws, Some(AddStatus::Failed(failure))),
        };
        self.droid_set_add(ws, Some(AddStatus::Preparing { total }));
        let (mut ready, mut skipped) = match prepare_batch(&space, {
            let folder = folder.clone();
            move || shared_upload::prepare(&folder, &candidates)
        })
        .await
        {
            Ok(ok) => ok,
            Err(failure) => return self.droid_set_add(ws, Some(AddStatus::Failed(failure))),
        };
        if ready.is_empty() {
            return self.droid_set_add(ws, Some(AddStatus::Finished { added: 0, skipped }));
        }

        // `D`: what's already there, by path.
        let wanted: HashSet<String> = ready.iter().map(|f| f.path.clone()).collect();
        let Ok(listing) = call(LIST, json!({ "spaceId": space })).await else {
            return self.droid_set_add(ws, Some(AddStatus::Failed(BatchFailure::Unknown)));
        };
        let documents = live(&listing);
        let mut existing: HashMap<String, Json> = documents.iter().filter(|d| d["path"].as_str().is_some_and(|p| wanted.contains(p))).map(|d| (d["path"].as_str().unwrap_or_default().to_string(), d.clone())).collect();
        if listing["truncated"] == true || listing["documents"].as_array().is_some_and(|d| d.len() >= TAB_CAP) {
            let unknown: Vec<String> = wanted.iter().filter(|p| !existing.contains_key(*p)).cloned().collect();
            for path in &unknown {
                // (Unknown stays unknown: the add itself refuses a taken path.)
                if let Ok(Some(d)) = find(&space, path).await {
                    existing.insert(path.clone(), d);
                }
            }
        }

        // `_`: replacing asks first.
        if !existing.is_empty() {
            let paths: Vec<String> = ready.iter().map(|f| f.path.clone()).filter(|p| existing.contains_key(p)).collect();
            let answered = self.droid.borrow_mut().transfers.confirm(ws, paths);
            self.droid_publish();
            match answered.await.unwrap_or(Confirm::Cancel) {
                Confirm::Cancel => return self.droid_set_add(ws, None),
                Confirm::Skip => ready.retain(|f| {
                    let exists = existing.contains_key(&f.path);
                    if exists {
                        skipped.push(Skipped { path: f.path.clone(), reason: SkipReason::AlreadyExists });
                    }
                    !exists
                }),
                Confirm::Replace => {}
            }
        }

        // `le`, `ye`: text first, then binaries.
        let total = ready.len();
        self.droid_set_add(ws, Some(AddStatus::Running { done: 0, total }));
        let (text, binary): (Vec<Ready>, Vec<Ready>) = ready.into_iter().partition(|f| matches!(f.contents, Contents::Text(_)));
        let landed: Rc<RefCell<(usize, Vec<String>, Vec<Skipped>)>> = Rc::new(RefCell::new((0, Vec::new(), std::mem::take(&mut skipped))));
        let replaces: Rc<HashMap<String, Json>> = Rc::new(existing.iter().map(|(p, d)| (p.clone(), json!({ "documentId": d["id"], "expectedVersion": d["version"] }))).collect());
        for (files, at_once) in [(text, TEXT_AT_ONCE), (binary, BINARY_AT_ONCE)] {
            let (space, replaces, cancelled) = (space.clone(), replaces.clone(), cancelled.clone());
            let (me, landed, w) = (self.clone(), landed.clone(), workstream.clone());
            pooled(
                &self,
                files,
                at_once,
                move |file: Ready| {
                    let (space, replace, cancelled) = (space.clone(), replaces.get(&file.path).cloned(), cancelled.clone());
                    async move { if cancelled.get() { None } else { Some(send(space, file, replace).await) } }
                },
                move |sent| {
                    let Some(sent) = sent else { return false };
                    let done = {
                        let mut l = landed.borrow_mut();
                        match sent {
                            Ok(path) => l.1.push(path),
                            Err(skip) => l.2.push(skip),
                        }
                        l.0 += 1;
                        l.0
                    };
                    me.droid_set_add(&w, Some(AddStatus::Running { done, total }));
                    true
                },
            )
            .await;
        }

        // `be`: the listing again, so the new files show, and the first
        // revealed (`m`).
        // (Taken, not unwrapped: a worker's future may outlive its last result.)
        let (_, mut added, skipped) = std::mem::take(&mut *landed.borrow_mut());
        if !added.is_empty() {
            added.sort();
            self.droid.borrow_mut().files.reveal(ws, &folder, &added[0]);
            self.droid_folder_list(&space);
        }
        self.droid_set_add(ws, Some(AddStatus::Finished { added: added.len(), skipped }));
    }

    /// `downloadFile`: one file, saved in Downloads.
    async fn droid_download_file(self: Rc<Self>, workstream: String, space: String, id: String, name: String, run: u64) {
        match read_bytes(space, id).await {
            Some((bytes, _)) => self.droid_save(&workstream, run, name, bytes).await,
            None => {
                self.droid.borrow_mut().transfers.set_download(&workstream, run, Some(DownloadStatus::ReadFailed { name }));
                self.droid_publish();
            }
        }
    }

    /// `downloadFolder`: a folder, as `{name}.zip` (`GV`).
    async fn droid_download_folder(self: Rc<Self>, workstream: String, space: String, folder: String, name: String, run: u64) {
        let ws = workstream.as_str();
        let fail = |me: &Bridge, status: DownloadStatus| {
            if me.droid.borrow_mut().transfers.set_download(ws, run, Some(status)) {
                me.droid_publish();
            }
        };
        let Ok(listing) = call(LIST, json!({ "spaceId": space, "all": true })).await else {
            return fail(&self, DownloadStatus::ReadFailed { name });
        };
        let prefix = format!("{folder}/");
        let documents: Vec<Json> = live(&listing).into_iter().filter(|d| d["path"].as_str().is_some_and(|p| p.starts_with(&prefix) && p != PROGRESS_PATH)).collect();
        let listed_bytes: u64 = documents.iter().filter_map(|d| d["file"]["sizeBytes"].as_u64()).sum();
        if documents.len() > files_transfers::ZIP_FILES || listed_bytes > files_transfers::ZIP_BYTES {
            return fail(&self, DownloadStatus::TooLarge { name });
        }
        let total = documents.len();
        let set = |me: &Bridge, done: usize| {
            if me.droid.borrow_mut().transfers.set_download(ws, run, Some(DownloadStatus::Running { name: name.clone(), done, total })) {
                me.droid_publish();
            }
        };
        set(&self, 0);
        // `Xru`, `Zru`: text first, then binaries, each at its own pace.
        let (text, binary): (Vec<Json>, Vec<Json>) = documents.into_iter().partition(|d| d["file"].is_null());
        // (done, bytes read, files, why it stopped)
        let read: Rc<RefCell<(usize, u64, Vec<(String, Vec<u8>, bool)>, Option<DownloadStatus>)>> = Rc::new(RefCell::new((0, 0, Vec::new(), None)));
        for (docs, at_once) in [(text, TEXT_READS), (binary, BINARY_READS)] {
            if read.borrow().3.is_some() || !self.droid.borrow().transfers.download_current(ws, run) {
                break;
            }
            let (space, me, read, w, n, p) = (space.clone(), self.clone(), read.clone(), workstream.clone(), name.clone(), prefix.clone());
            pooled(
                &self,
                docs,
                at_once,
                move |d: Json| {
                    let (space, id, path) = (space.clone(), d["id"].as_str().unwrap_or_default().to_string(), d["path"].as_str().unwrap_or_default().to_string());
                    async move { (path, read_bytes(space, id).await) }
                },
                move |(path, got)| {
                    if !me.droid.borrow().transfers.download_current(&w, run) {
                        return false;
                    }
                    let mut r = read.borrow_mut();
                    let Some((bytes, compress)) = got else {
                        r.3 = Some(DownloadStatus::ReadFailed { name: n.clone() });
                        return false;
                    };
                    r.1 += bytes.len() as u64;
                    if r.1 > files_transfers::ZIP_BYTES {
                        r.3 = Some(DownloadStatus::TooLarge { name: n.clone() });
                        return false;
                    }
                    r.2.push((path[p.len()..].to_string(), bytes, compress));
                    r.0 += 1;
                    let done = r.0;
                    drop(r);
                    if me.droid.borrow_mut().transfers.set_download(&w, run, Some(DownloadStatus::Running { name: n.clone(), done, total })) {
                        me.droid_publish();
                    }
                    true
                },
            )
            .await;
        }
        let (_, _, files, stopped) = std::mem::take(&mut *read.borrow_mut());
        if let Some(status) = stopped {
            return fail(&self, status);
        }
        if !self.droid.borrow().transfers.download_current(ws, run) {
            return;
        }
        match off_thread(move || files_transfers::zip_files(files)).await {
            Some(Ok(bytes)) => self.droid_save(ws, run, format!("{name}.zip"), bytes).await,
            _ => fail(&self, DownloadStatus::ReadFailed { name }),
        }
    }

    /// Written to the Downloads folder (5.25 Q14), under a name not taken.
    async fn droid_save(&self, workstream: &str, run: u64, name: String, bytes: Vec<u8>) {
        if !self.droid.borrow().transfers.download_current(workstream, run) {
            return;
        }
        let shown = name.trim_end_matches(".zip").to_string();
        let written = off_thread(move || {
            let dir = files_transfers::downloads_dir();
            std::fs::create_dir_all(&dir)?;
            let path = files_transfers::saved_path(&dir, &name, |p| p.exists());
            std::fs::write(&path, bytes).map(|()| path)
        })
        .await;
        if let Some(Err(e)) = &written {
            eprintln!("zeron-zgx: plugins: a shared file couldn't be saved: {e}");
        }
        let status = (!matches!(written, Some(Ok(_)))).then(|| DownloadStatus::ReadFailed { name: shown });
        if self.droid.borrow_mut().transfers.set_download(workstream, run, status) {
            self.droid_publish();
        }
    }
}
