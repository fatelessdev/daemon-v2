//! A workstream's shared folder, as the Droid proxy (droid.rs) reads it for
//! every reader of it on zgx: the listeners' configs now (listeners.rs), the
//! Ledger's report and documents next (B12). One reader of a folder, one
//! listing a folder however many read it, as Factory's readers share one
//! listing query (`bgn`, R:899153, its key `spaceDocuments(spaceId)`).
//!
//! The rules are the GPUI app's `harness/shared_files_view.rs` (505-690) and
//! Factory's behind it:
//! - the listing (`ListSharedFiles { spaceId }`) is read again every 15 s
//!   while a reader shows the folder itself and every 60 s for a reader in
//!   the background (`E8e`, R:738254: `Active` 15 s, `Background` 60 s; the
//!   GPUI app's `ACTIVE_REFRESH`, `BACKGROUND_REFRESH`, 88-89), the
//!   fastest pace any reader asks; with no reader, not at all (`Off`);
//! - a failed listing keeps what was listed (`isError && data ===
//!   undefined`);
//! - a document a reader picks is read (`ReadSharedFile { spaceId,
//!   documentId }`) only when its `(id, version)` hasn't been (`fcu`,
//!   R:901908: one query per id and version, `staleTime: Infinity`); a read
//!   that failed is tried again with the next listing (GPUI 636-638; Factory's
//!   `retry: false`).
//!
//! For the Ledger (B12) it also says how the latest listing went
//! (`listing`: waiting, failed, answered; a failure moves what readers see),
//! each document's `updatedAt`, and whether a version has been read
//! (`settled`).
//!
//! Every listing and every read has its own ticket and is bounded by the
//! bridge at `automations::READ_BOUND`, as the proxy's other reads are
//! (deviations 129, 130): one that never answers counts as failed then, so
//! it can't hold a later listing or read back, and its answer coming after
//! all is dropped.
//!
//! Pure state and rules, unit-tested here; listeners_bridge.rs spawns the
//! calls and publishes.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde_json::Value as Json;

use super::automations::Read;

/// The engine's calls (crates/rpc/src/lib.rs `methods`).
pub const LIST: &str = "ListSharedFiles";
pub const READ: &str = "ReadSharedFile";

/// How often a reader wants the listing read again (Factory's `fk`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Pace {
    /// The folder itself on show (the Files tab; `fk.Active`): 15 s.
    Shown,
    /// Read for something else on show (the listeners' badges, `pcu`'s
    /// `fk.Background`, R:901985): 60 s.
    Background,
}

impl Pace {
    pub fn every(self) -> Duration {
        match self {
            Pace::Shown => Duration::from_secs(15),
            Pace::Background => Duration::from_secs(60),
        }
    }
}

/// A document as the listing names it (`ContextDocumentMetadataSchema`,
/// crates/harness/src/droid/shared_folder.rs `SharedDocument`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    pub id: String,
    pub path: String,
    pub version: String,
    /// Retired (`retiredAt`): no longer live at its path.
    pub retired: bool,
    /// A binary upload (`file`), read as bytes rather than text.
    pub file: bool,
    /// When this version was written (`updatedAt`, RFC 3339): the Ledger's
    /// "Updated …" (B12).
    pub updated_at: Option<String>,
}

impl Document {
    fn of(v: &Json) -> Option<Document> {
        Some(Document {
            id: v["id"].as_str()?.to_string(),
            path: v["path"].as_str()?.to_string(),
            version: v["version"].as_str().map(str::to_string).or_else(|| v["version"].as_i64().map(|n| n.to_string()))?,
            retired: !v["retiredAt"].is_null(),
            file: !v["file"].is_null(),
            updated_at: v["updatedAt"].as_str().map(str::to_string),
        })
    }

    fn key(&self) -> (String, String) {
        (self.id.clone(), self.version.clone())
    }
}

/// Which documents a reader wants read whole.
pub type Picks = fn(&Document) -> bool;

/// A document read to start: its id and version, and the read's ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadTry {
    pub id: String,
    pub version: String,
    pub ticket: u64,
}

/// What a folder newly wanted asks the bridge: list it now, and start its
/// loop (none running).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Start {
    pub space: String,
    pub list_now: bool,
    pub start_loop: bool,
}

/// How a folder's latest listing went (the Ledger's states, B12: Factory's
/// report query `isPending` before any answer, `isError` after a failed
/// one, R:897720-897789).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Listing {
    /// None has answered yet.
    Waiting,
    /// The latest failed (what was listed before stays).
    Failed,
    /// The latest answered.
    Answered,
}

/// What a landed listing leaves to do.
#[derive(Debug, PartialEq, Eq)]
pub enum Listed {
    /// Not the try on its way (it gave up at the bound, or was answered).
    Stale,
    /// The documents to read now, whether what readers see moved, and
    /// whether to list once more now (wanted while it was on its way).
    Done { reads: Vec<ReadTry>, moved: bool, again: bool },
}

#[derive(Default)]
struct Folder {
    /// Who reads it: each reader's pace and picks.
    readers: HashMap<&'static str, (Pace, Picks)>,
    listing: Option<Vec<Document>>,
    /// The latest listing failed.
    failed: bool,
    truncated: bool,
    reading: Read,
    /// What each `(id, version)` read gave: its text, or none (not found,
    /// or no text).
    texts: HashMap<(String, String), Option<String>>,
    /// The reads on their way, by `(id, version)`: their tickets.
    on_way: HashMap<(String, String), u64>,
    tickets: u64,
    /// Its loop runs (listeners_bridge.rs `droid_folder_loop`).
    looping: bool,
}

impl Folder {
    fn pace(&self) -> Option<Pace> {
        self.readers.values().map(|(p, _)| *p).min()
    }
}

/// Every shared folder the window's plugins read, by space id.
#[derive(Default)]
pub struct Folders {
    spaces: HashMap<String, Folder>,
}

impl Folders {
    /// Reader `reader` reads exactly the folders `wanted` (by space, at
    /// each one's pace), picking documents with `picks`; every other folder
    /// it read, it lets go. What each folder newly wanted (or wanted
    /// faster) asks the bridge.
    pub fn read_only(&mut self, reader: &'static str, wanted: &HashMap<String, Pace>, picks: Picks) -> Vec<Start> {
        let mut starts = Vec::new();
        for (space, folder) in &mut self.spaces {
            if !wanted.contains_key(space) {
                folder.readers.remove(reader);
            }
        }
        for (space, pace) in wanted {
            let folder = self.spaces.entry(space.clone()).or_default();
            let was = folder.pace();
            let had = folder.readers.insert(reader, (*pace, picks)).map(|(p, _)| p);
            // (A reader new to it, or asking it faster: listed now.)
            let list_now = had.is_none_or(|p| *pace < p) && was.is_none_or(|p| *pace <= p);
            let start_loop = !std::mem::replace(&mut folder.looping, true);
            if list_now || start_loop {
                starts.push(Start { space: space.clone(), list_now: list_now || start_loop, start_loop });
            }
        }
        starts.sort_by(|a, b| a.space.cmp(&b.space));
        starts
    }

    /// The loop's next wait for `space`: the fastest pace its readers ask,
    /// or none with no reader left, which ends its loop. (What it last read
    /// stays, for a reader that comes back.)
    pub fn tick(&mut self, space: &str) -> Option<Duration> {
        let folder = self.spaces.get_mut(space)?;
        match folder.pace() {
            Some(pace) => Some(pace.every()),
            None => {
                folder.looping = false;
                None
            }
        }
    }

    /// A listing of `space` wanted: the try to start now, or none (nobody
    /// reads it, or one is on its way; one more is then read after it).
    pub fn list_wanted(&mut self, space: &str) -> Option<u64> {
        let folder = self.spaces.get_mut(space).filter(|f| !f.readers.is_empty())?;
        folder.reading.want()
    }

    /// Try `ticket` of `space`'s listing landed: `ListSharedFiles`'s answer
    /// (`{ documents, truncated }`), or none when it failed or the bound
    /// passed, which keeps what was listed. Then the documents its readers
    /// pick that haven't been read at their version, and aren't on their
    /// way, are read; what was read of a version no longer listed is let go.
    pub fn listed(&mut self, space: &str, ticket: u64, answer: Option<&Json>) -> Listed {
        let Some(folder) = self.spaces.get_mut(space) else { return Listed::Stale };
        if !folder.reading.on_way(ticket) {
            return Listed::Stale;
        }
        let again = folder.reading.finish();
        let documents = answer.and_then(|a| a["documents"].as_array()).map(|d| d.iter().filter_map(Document::of).collect::<Vec<_>>());
        let Some(documents) = documents else {
            let moved = !std::mem::replace(&mut folder.failed, true);
            return Listed::Done { reads: Vec::new(), moved, again };
        };
        let recovered = std::mem::replace(&mut folder.failed, false);
        let truncated = answer.is_some_and(|a| a["truncated"].as_bool() == Some(true));
        let moved = recovered || folder.listing.as_ref() != Some(&documents) || folder.truncated != truncated;
        let listed: HashSet<(String, String)> = documents.iter().map(Document::key).collect();
        folder.texts.retain(|k, _| listed.contains(k));
        let mut reads = Vec::new();
        for d in &documents {
            let key = d.key();
            if folder.texts.contains_key(&key) || folder.on_way.contains_key(&key) || !folder.readers.values().any(|(_, picks)| picks(d)) {
                continue;
            }
            folder.tickets += 1;
            folder.on_way.insert(key, folder.tickets);
            reads.push(ReadTry { id: d.id.clone(), version: d.version.clone(), ticket: folder.tickets });
        }
        folder.listing = Some(documents);
        folder.truncated = truncated;
        Listed::Done { reads, moved, again }
    }

    /// Read `ticket` of document `id` at `version` in `space` landed:
    /// `ReadSharedFile`'s answer, or none when it failed or the bound
    /// passed (tried again with the next listing). Whether what readers see
    /// moved. A read that isn't the one on its way is dropped.
    pub fn read_landed(&mut self, space: &str, id: &str, version: &str, ticket: u64, answer: Option<&Json>) -> bool {
        let Some(folder) = self.spaces.get_mut(space) else { return false };
        let key = (id.to_string(), version.to_string());
        if folder.on_way.get(&key) != Some(&ticket) {
            return false;
        }
        folder.on_way.remove(&key);
        let Some(answer) = answer else { return false };
        // (`notFound`, or a binary answer: read, with no text.)
        folder.texts.insert(key, answer["text"].as_str().map(str::to_string));
        true
    }

    /// Whether read `ticket` of document `id` at `version` is the one on its
    /// way (else it's stale).
    pub fn on_way(&self, space: &str, id: &str, version: &str, ticket: u64) -> bool {
        self.spaces.get(space).is_some_and(|f| f.on_way.get(&(id.to_string(), version.to_string())) == Some(&ticket))
    }

    /// `space`'s documents as last listed, in the listing's order (none
    /// before a listing has answered).
    pub fn documents(&self, space: &str) -> &[Document] {
        self.spaces.get(space).and_then(|f| f.listing.as_deref()).unwrap_or_default()
    }

    /// Whether more documents exist than the listing holds (`truncated`).
    #[allow(dead_code)]
    pub fn truncated(&self, space: &str) -> bool {
        self.spaces.get(space).is_some_and(|f| f.truncated)
    }

    /// Document `d`'s text as read at its version, if it has been.
    pub fn text(&self, space: &str, d: &Document) -> Option<&str> {
        self.spaces.get(space)?.texts.get(&d.key())?.as_deref()
    }

    /// Whether document `d` has been read at its version, its text or none
    /// (not found, a binary): a read on its way, or one that failed and
    /// waits for the next listing, hasn't.
    pub fn settled(&self, space: &str, d: &Document) -> bool {
        self.spaces.get(space).is_some_and(|f| f.texts.contains_key(&d.key()))
    }

    /// How `space`'s latest listing went.
    pub fn listing(&self, space: &str) -> Listing {
        match self.spaces.get(space) {
            Some(f) if f.failed => Listing::Failed,
            Some(f) if f.listing.is_some() => Listing::Answered,
            _ => Listing::Waiting,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn configs(d: &Document) -> bool {
        !d.file && d.path.ends_with("listener.json")
    }

    fn everything(_: &Document) -> bool {
        true
    }

    fn listing(docs: &[(&str, &str, &str)]) -> Json {
        json!({ "documents": docs.iter().map(|(id, path, v)| json!({ "id": id, "path": path, "version": v })).collect::<Vec<_>>(), "truncated": false })
    }

    fn want(folders: &mut Folders, spaces: &[(&str, Pace)]) -> Vec<Start> {
        folders.read_only("listeners", &spaces.iter().map(|(s, p)| (s.to_string(), *p)).collect(), configs)
    }

    fn list(folders: &mut Folders, space: &str, answer: Option<Json>) -> Listed {
        let ticket = folders.list_wanted(space).expect("a listing on its way");
        folders.listed(space, ticket, answer.as_ref())
    }

    fn reads(listed: &Listed) -> Vec<(&str, &str)> {
        match listed {
            Listed::Done { reads, .. } => reads.iter().map(|r| (r.id.as_str(), r.version.as_str())).collect(),
            Listed::Stale => panic!("stale"),
        }
    }

    #[test]
    fn only_a_new_version_of_a_picked_document_is_read() {
        let mut f = Folders::default();
        assert_eq!(want(&mut f, &[("sp", Pace::Background)]), [Start { space: "sp".into(), list_now: true, start_loop: true }]);
        let first = list(&mut f, "sp", Some(listing(&[("a", "listeners/a/listener.json", "1"), ("n", "notes.md", "1")])));
        assert_eq!(reads(&first), [("a", "1")], "only what the reader picks");
        let Listed::Done { reads: tries, moved, again } = first else { unreachable!() };
        assert!(moved && !again);
        assert!(f.read_landed("sp", "a", "1", tries[0].ticket, Some(&json!({ "text": "{}" }))));
        assert_eq!(f.text("sp", &f.documents("sp")[0].clone()), Some("{}"));
        // The same version listed again: not read again.
        let same = list(&mut f, "sp", Some(listing(&[("a", "listeners/a/listener.json", "1"), ("n", "notes.md", "1")])));
        assert_eq!(reads(&same), Vec::<(&str, &str)>::new());
        assert!(matches!(same, Listed::Done { moved: false, .. }));
        // A new version: read; the old version's text let go.
        let newer = list(&mut f, "sp", Some(listing(&[("a", "listeners/a/listener.json", "2")])));
        assert_eq!(reads(&newer), [("a", "2")]);
        assert_eq!(f.text("sp", &Document { id: "a".into(), path: String::new(), version: "1".into(), retired: false, file: false, updated_at: None }), None);
        // A binary upload isn't picked by the listeners.
        let mut bin = listing(&[("b", "listeners/b/listener.json", "1")]);
        bin["documents"][0]["file"] = json!({ "fileId": "f" });
        assert_eq!(reads(&list(&mut f, "sp", Some(bin))), Vec::<(&str, &str)>::new());
        // Another reader picking everything reads the rest.
        f.read_only("ledger", &HashMap::from([("sp".to_string(), Pace::Shown)]), everything);
        assert_eq!(reads(&list(&mut f, "sp", Some(listing(&[("n", "notes.md", "1")])))), [("n", "1")]);
    }

    #[test]
    fn a_failed_read_is_tried_again_with_the_next_listing() {
        let mut f = Folders::default();
        want(&mut f, &[("sp", Pace::Background)]);
        let docs = || Some(listing(&[("a", "listeners/a/listener.json", "1")]));
        let Listed::Done { reads, .. } = list(&mut f, "sp", docs()) else { panic!() };
        assert!(!f.read_landed("sp", "a", "1", reads[0].ticket, None), "failed: nothing to show");
        assert_eq!(super::tests::reads(&list(&mut f, "sp", docs())), [("a", "1")], "read again");
        // A failed listing keeps what was listed and reads nothing; it moves
        // what readers see once (the Ledger says so), not again.
        assert_eq!(f.listing("sp"), Listing::Answered);
        let failed = list(&mut f, "sp", None);
        assert_eq!(failed, Listed::Done { reads: vec![], moved: true, again: false });
        assert_eq!(f.documents("sp").len(), 1);
        assert_eq!(f.listing("sp"), Listing::Failed);
        assert_eq!(list(&mut f, "sp", None), Listed::Done { reads: vec![], moved: false, again: false });
        // Answered again, the same documents: it moves back.
        assert!(matches!(list(&mut f, "sp", docs()), Listed::Done { moved: true, .. }));
        assert_eq!(f.listing("sp"), Listing::Answered);
        // Not found: read, with no text, and not read again.
        let mut f = Folders::default();
        want(&mut f, &[("sp", Pace::Background)]);
        let Listed::Done { reads, .. } = list(&mut f, "sp", docs()) else { panic!() };
        assert!(f.read_landed("sp", "a", "1", reads[0].ticket, Some(&json!({ "notFound": true }))));
        assert_eq!(f.text("sp", &f.documents("sp")[0].clone()), None);
        assert_eq!(super::tests::reads(&list(&mut f, "sp", docs())), Vec::<(&str, &str)>::new());
    }

    #[test]
    fn the_pace_is_the_fastest_reader_s_and_ends_with_the_last() {
        let mut f = Folders::default();
        want(&mut f, &[("sp", Pace::Background)]);
        assert_eq!(f.tick("sp"), Some(Duration::from_secs(60)));
        // A reader showing the folder itself: 15 s, and listed now.
        let starts = f.read_only("ledger", &HashMap::from([("sp".to_string(), Pace::Shown)]), everything);
        assert_eq!(starts, [Start { space: "sp".into(), list_now: true, start_loop: false }], "its loop already runs");
        assert_eq!(f.tick("sp"), Some(Duration::from_secs(15)));
        // It goes: back to 60 s, nothing listed now.
        assert_eq!(f.read_only("ledger", &HashMap::new(), everything), []);
        assert_eq!(f.tick("sp"), Some(Duration::from_secs(60)));
        // The same reader asked again at the same pace: nothing new.
        assert_eq!(want(&mut f, &[("sp", Pace::Background)]), []);
        // The last reader goes: no listing wanted, and the loop ends.
        want(&mut f, &[]);
        assert_eq!(f.list_wanted("sp"), None);
        assert_eq!(f.tick("sp"), None);
        // Back: its loop starts again.
        assert_eq!(want(&mut f, &[("sp", Pace::Background)]), [Start { space: "sp".into(), list_now: true, start_loop: true }]);
    }

    #[test]
    fn a_hung_call_does_not_block_the_next_read() {
        let mut f = Folders::default();
        want(&mut f, &[("sp", Pace::Background)]);
        let docs = || listing(&[("a", "listeners/a/listener.json", "1")]);
        // A listing that never answers: the next is held only until its
        // bound lands it as failed.
        let hung = f.list_wanted("sp").unwrap();
        assert_eq!(f.list_wanted("sp"), None, "one on its way");
        assert_eq!(f.listing("sp"), Listing::Waiting);
        assert_eq!(f.listed("sp", hung, None), Listed::Done { reads: vec![], moved: true, again: true }, "wanted meanwhile: once more");
        let next = f.list_wanted("sp").expect("not held back");
        // Its answer coming after all: dropped.
        assert_eq!(f.listed("sp", hung, Some(&docs())), Listed::Stale);
        let Listed::Done { reads, .. } = f.listed("sp", next, Some(&docs())) else { panic!() };
        // A read that never answers holds its own version only, until its
        // bound lands it; then the next listing reads it again, and the
        // hung one's late answer is dropped.
        let hung_read = reads[0].ticket;
        assert_eq!(super::tests::reads(&list(&mut f, "sp", Some(docs()))), Vec::<(&str, &str)>::new(), "on its way");
        assert!(!f.read_landed("sp", "a", "1", hung_read, None));
        let Listed::Done { reads, .. } = list(&mut f, "sp", Some(docs())) else { panic!() };
        assert_eq!(reads.len(), 1);
        assert!(!f.read_landed("sp", "a", "1", hung_read, Some(&json!({ "text": "late" }))), "stale");
        assert!(f.read_landed("sp", "a", "1", reads[0].ticket, Some(&json!({ "text": "now" }))));
        assert_eq!(f.text("sp", &f.documents("sp")[0].clone()), Some("now"));
    }
}
