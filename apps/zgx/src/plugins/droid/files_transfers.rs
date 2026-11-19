//! Daemon: adding files to a workstream's shared folder and downloading from
//! it (B16d), as the Factory desktop app runs them (`Sau`, R:898153; the
//! folder download `Jru`, R:897353-897520; the statuses `Doc` and `evo`,
//! R:555090-555328), carried from the frozen GPUI app's
//! crates/ui/src/harness/shared_transfers.rs. The rules of an addition are
//! shared_upload.rs's; Droid's daemon stores the files.
//!
//! This holds each workstream's two transfers, what a plugin asks of them
//! and how they're published (`files[workstream].transfer`); the bridge
//! (files_transfers_bridge.rs) runs them. One addition and one download run
//! at a time a tab; a new download replaces the one running, and leaving
//! the tab abandons it ("Switching tabs cancels the download.").
//!
//! Downloads go straight to the Downloads folder, no dialog (5.25 Q14, the
//! user's; row 87 closed): a name taken there gets Chromium's numbered
//! suffix, `name (1).ext`, as Factory's browser download does.

use std::cell::Cell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use serde_json::{Value as Json, json};
use tokio::sync::oneshot;

use super::shared_upload::{self, BatchFailure, Skipped};

/// The asks (`droid_call`'s ops).
pub const OPS: &[&str] = &["files_add", "files_answer", "files_cancel", "files_dismiss", "files_download"];

/// `Lxd`, `Rii`: what one zip can hold.
pub const ZIP_FILES: usize = 65535;
pub const ZIP_BYTES: u64 = 1024 * 1024 * 1024;

// `add`, `download` (I:16188-16268).
const REPLACE_TITLE: &str = "Replace existing files?";
const TAB_SWITCH_CANCELS: &str = "Switching tabs cancels the download.";

/// Where an addition's files come from: the + menu's pickers ("Upload
/// files…", "Upload folder…"), or paths dropped or pasted.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Pick {
    Files,
    Folder,
}

/// The Replace question's answer (`_`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Confirm {
    Cancel,
    Skip,
    Replace,
}

/// What's downloaded: a file (`downloadFile`) or a folder as a zip
/// (`downloadFolder`).
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    File { id: String },
    Folder { folder: String },
}

/// One ask of a workstream's transfers.
#[derive(Debug, Clone, PartialEq)]
pub enum Ask {
    /// Add to `folder` (the explorer's `add_folder`): picked, or `paths`.
    Add { workstream: String, folder: String, pick: Option<Pick>, paths: Vec<PathBuf> },
    /// The Replace question answered.
    Answer { workstream: String, answer: Confirm },
    /// The running addition's Cancel.
    Cancel { workstream: String },
    /// A bar let go: the addition's (finished or failed), or the
    /// download's (its Cancel while it runs, its Dismiss once failed).
    Dismiss { workstream: String, download: bool },
    Download { workstream: String, target: Target },
}

/// What plugin ask `op` is, when it's one of these.
pub fn call(op: &str, asked: &Json) -> Option<Result<Ask, String>> {
    if !OPS.contains(&op) {
        return None;
    }
    let Some(workstream) = asked["workstream"].as_str().filter(|w| !w.is_empty()).map(str::to_string) else {
        return Some(Err("Which workstream?".into()));
    };
    let text = |key: &str| asked[key].as_str().map(str::to_string);
    Some(match op {
        "files_add" => {
            let pick = match asked["pick"].as_str() {
                Some("files") => Some(Pick::Files),
                Some("folder") => Some(Pick::Folder),
                _ => None,
            };
            let paths: Vec<PathBuf> = asked["paths"].as_array().map(|p| p.iter().filter_map(Json::as_str).map(PathBuf::from).collect()).unwrap_or_default();
            if pick.is_none() && paths.is_empty() {
                Err("Which files?".into())
            } else {
                Ok(Ask::Add { workstream, folder: text("folder").unwrap_or_default().trim_matches('/').to_string(), pick, paths })
            }
        }
        "files_answer" => match asked["answer"].as_str() {
            Some("replace") => Ok(Ask::Answer { workstream, answer: Confirm::Replace }),
            Some("skip") => Ok(Ask::Answer { workstream, answer: Confirm::Skip }),
            Some("cancel") => Ok(Ask::Answer { workstream, answer: Confirm::Cancel }),
            _ => Err("Replace, skip or cancel?".into()),
        },
        "files_cancel" => Ok(Ask::Cancel { workstream }),
        "files_dismiss" => Ok(Ask::Dismiss { workstream, download: asked["which"].as_str() == Some("download") }),
        _ => match (text("id").filter(|i| !i.is_empty()), text("folder")) {
            (Some(id), _) => Ok(Ask::Download { workstream, target: Target::File { id } }),
            (None, Some(folder)) if !folder.trim_matches('/').is_empty() => Ok(Ask::Download { workstream, target: Target::Folder { folder: folder.trim_matches('/').to_string() } }),
            _ => Err("Which file or folder?".into()),
        },
    })
}

/// An addition's state (`Sau`'s phases).
#[derive(Debug, Clone)]
pub enum AddStatus {
    Preparing { total: usize },
    Confirming { paths: Vec<String> },
    Running { done: usize, total: usize },
    Finished { added: usize, skipped: Vec<Skipped> },
    Failed(BatchFailure),
}

/// A download's state (`evo`).
#[derive(Debug, Clone, PartialEq)]
pub enum DownloadStatus {
    Listing { name: String },
    Running { name: String, done: usize, total: usize },
    ReadFailed { name: String },
    TooLarge { name: String },
}

#[derive(Default)]
struct Transfer {
    add: Option<AddStatus>,
    download: Option<DownloadStatus>,
    cancelled: Rc<Cell<bool>>,
    confirm: Option<oneshot::Sender<Confirm>>,
    /// Which download is the tab's: one replaced or abandoned stops counting.
    download_run: u64,
}

/// Every workstream's transfers.
#[derive(Default)]
pub struct Transfers {
    tabs: HashMap<String, Transfer>,
}

impl Transfers {
    fn tab(&mut self, workstream: &str) -> &mut Transfer {
        self.tabs.entry(workstream.to_string()).or_default()
    }

    /// `JAo`: an addition hasn't ended (and nothing more is added meanwhile:
    /// `Ye`, the + menu and drop are off).
    pub fn adding(&self, workstream: &str) -> bool {
        self.tabs.get(workstream).is_some_and(|t| matches!(t.add, Some(AddStatus::Preparing { .. } | AddStatus::Confirming { .. } | AddStatus::Running { .. })))
    }

    /// An addition begun, unless one is under way: its cancel flag.
    pub fn start_add(&mut self, workstream: &str) -> Option<Rc<Cell<bool>>> {
        if self.adding(workstream) {
            return None;
        }
        let tab = self.tab(workstream);
        tab.cancelled = Rc::new(Cell::new(false));
        tab.add = Some(AddStatus::Preparing { total: 0 });
        Some(tab.cancelled.clone())
    }

    pub fn set_add(&mut self, workstream: &str, status: Option<AddStatus>) {
        self.tab(workstream).add = status;
    }

    /// The Replace question put, its answer to come.
    pub fn confirm(&mut self, workstream: &str, paths: Vec<String>) -> oneshot::Receiver<Confirm> {
        let (answer, answered) = oneshot::channel();
        let tab = self.tab(workstream);
        tab.confirm = Some(answer);
        tab.add = Some(AddStatus::Confirming { paths });
        answered
    }

    pub fn answer(&mut self, workstream: &str, answer: Confirm) {
        if let Some(sender) = self.tab(workstream).confirm.take() {
            sender.send(answer).ok();
        }
    }

    /// The running addition's Cancel: the files not yet sent aren't.
    pub fn cancel(&mut self, workstream: &str) {
        self.tab(workstream).cancelled.set(true);
        self.answer(workstream, Confirm::Cancel);
    }

    /// A bar let go (`onDismiss`, `abandon`).
    pub fn dismiss(&mut self, workstream: &str, download: bool) {
        let tab = self.tab(workstream);
        if download {
            tab.download_run += 1;
            tab.download = None;
        } else if matches!(tab.add, Some(AddStatus::Finished { .. } | AddStatus::Failed(_))) {
            tab.add = None;
        }
    }

    /// A download begun, replacing any: its run.
    pub fn start_download(&mut self, workstream: &str, status: Option<DownloadStatus>) -> u64 {
        let tab = self.tab(workstream);
        tab.download_run += 1;
        tab.download = status;
        tab.download_run
    }

    /// Download `run`'s state, if it's still the tab's.
    pub fn set_download(&mut self, workstream: &str, run: u64, status: Option<DownloadStatus>) -> bool {
        let tab = self.tab(workstream);
        if tab.download_run != run {
            return false;
        }
        tab.download = status;
        true
    }

    pub fn download_current(&self, workstream: &str, run: u64) -> bool {
        self.tabs.get(workstream).is_some_and(|t| t.download_run == run)
    }

    /// The tab left: a download under way is abandoned (`Jru`'s unmount);
    /// a failed one's bar goes too.
    pub fn abandon(&mut self, workstream: &str) {
        if let Some(tab) = self.tabs.get_mut(workstream) {
            tab.download_run += 1;
            tab.download = None;
        }
    }

    /// What the tab draws (`transfer`): each bar's state and Factory's
    /// words, none when there's none.
    pub fn view(&self, workstream: &str) -> Json {
        let tab = self.tabs.get(workstream);
        let add = tab.and_then(|t| t.add.as_ref()).map(|status| match status {
            AddStatus::Preparing { total } => json!({ "state": "preparing", "text": shared_upload::preparing_text(*total) }),
            AddStatus::Confirming { paths } => {
                let shown: Vec<&String> = paths.iter().take(shared_upload::CONFIRM_SHOWN).collect();
                let more = paths.len().saturating_sub(shown.len());
                json!({
                    "state": "confirming",
                    "title": REPLACE_TITLE,
                    "text": shared_upload::replace_text(paths.len()),
                    "paths": shown,
                    "more": (more > 0).then(|| shared_upload::and_more(more)),
                })
            }
            AddStatus::Running { done, total } => json!({ "state": "running", "text": shared_upload::adding_text(*done, *total) }),
            AddStatus::Finished { added, skipped } => {
                let shown: Vec<String> = skipped.iter().take(shared_upload::DETAILS_SHOWN).map(|s| format!("{}: {}", s.path, s.reason.text())).collect();
                let more = skipped.len().saturating_sub(shown.len());
                json!({
                    "state": "finished",
                    "text": shared_upload::finished_text(*added, skipped.len()),
                    "details": shown,
                    "more": (more > 0).then(|| shared_upload::and_more(more)),
                })
            }
            AddStatus::Failed(failure) => json!({ "state": "failed", "text": failure.text() }),
        });
        let download = tab.and_then(|t| t.download.as_ref()).map(|status| match status {
            DownloadStatus::Listing { name } => json!({ "state": "listing", "text": format!("Preparing {name}.zip…") }),
            DownloadStatus::Running { name, done, total } => {
                let files = if *total == 1 { "file" } else { "files" };
                json!({ "state": "running", "text": format!("Downloading {name}: {done} of {total} {files}"), "note": TAB_SWITCH_CANCELS })
            }
            DownloadStatus::ReadFailed { name } => json!({ "state": "failed", "text": format!("Couldn't download {name}. Try again.") }),
            DownloadStatus::TooLarge { name } => json!({ "state": "failed", "text": format!("{name} is too large to download at once") }),
        });
        json!({ "adding": self.adding(workstream), "add": add, "download": download })
    }
}

/// The user's Downloads folder.
pub fn downloads_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|home| PathBuf::from(home).join("Downloads"))
        .unwrap_or_else(std::env::temp_dir)
}

/// Where `name` is saved in `dir`: as it is, else Chromium's numbered
/// suffix before the extension, `name (1).ext`, `name (2).ext`, …
/// (`DownloadPathReservationTracker`'s uniquifier; a dotfile has no
/// extension).
pub fn saved_path(dir: &Path, name: &str, taken: impl Fn(&Path) -> bool) -> PathBuf {
    let name = sanitized(name);
    let first = dir.join(&name);
    if !taken(&first) {
        return first;
    }
    let (stem, ext) = match name.rfind('.').filter(|&i| i > 0) {
        Some(i) => (&name[..i], &name[i..]),
        None => (name.as_str(), ""),
    };
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !taken(p))
        .expect("an unused name")
}

/// A name the file system takes: separators and Windows' reserved
/// characters as `_`, never empty.
fn sanitized(name: &str) -> String {
    let clean: String = name.chars().map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { '_' } else { c }).collect();
    let clean = clean.trim().trim_end_matches('.').to_string();
    if clean.is_empty() { "download".into() } else { clean }
}

/// Files zipped, each `(path in the zip, bytes, worth compressing)`
/// (crates/harness `zip_files`).
pub fn zip_files(files: Vec<(String, Vec<u8>, bool)>) -> Result<Vec<u8>, String> {
    use std::io::Write as _;
    use zip::write::SimpleFileOptions;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (path, bytes, compress) in files {
        let method = if compress { zip::CompressionMethod::Deflated } else { zip::CompressionMethod::Stored };
        let options = SimpleFileOptions::default().compression_method(method).large_file(bytes.len() > u32::MAX as usize);
        zip.start_file(path, options).map_err(|e| e.to_string())?;
        zip.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::collections::HashSet;

    proptest! {
        /// Saving never lands on a taken name, keeps the name's extension,
        /// and takes the name itself when it's free.
        #[test]
        fn a_download_never_overwrites_and_keeps_its_extension(
            stem in "[A-Za-z0-9 ._-]{0,12}",
            ext in prop::option::of("[a-z]{1,4}"),
            taken_n in 0usize..5,
        ) {
            let name = match &ext { Some(e) => format!("{stem}.{e}"), None => stem.clone() };
            let dir = Path::new("D");
            let free = saved_path(dir, &name, |_| false);
            let mut taken: HashSet<PathBuf> = HashSet::new();
            taken.insert(free.clone());
            let mut last = free.clone();
            for _ in 0..taken_n {
                last = saved_path(dir, &name, |p| taken.contains(p));
                prop_assert!(!taken.contains(&last));
                taken.insert(last.clone());
            }
            let file = last.file_name().unwrap().to_string_lossy().into_owned();
            let first = free.file_name().unwrap().to_string_lossy().into_owned();
            if let Some(i) = first.rfind('.').filter(|&i| i > 0) {
                prop_assert!(file.ends_with(&first[i..]), "{file} keeps {first}'s extension");
            }
            prop_assert!(!file.contains('/') && !file.contains('\\'));
        }
    }
}
