//! The window's side of a workstream's Shared files tab (files.rs): a
//! plugin drawing it or no longer (`droid_watch_files`), what it asks of it
//! (`droid_call`'s `files_*`), its folder read through the shared-folder
//! loop (shared_folder_bridge.rs `droid_folders_start`), the open file read on
//! demand and, opened by path, looked for (`FindSharedFile`), each bounded
//! at `READ_BOUND`. Only spawns and publishes, as progress_bridge.rs.
//!
//! What's published for each drawn tab, by its workstream's lead session
//! (`files`):
//!
//! - `key`: what the tab draws again on (everything);
//! - `space`: its shared folder, none until it has one (nothing to read, the
//!   empty state, nothing to add to);
//! - `state`: "loading" | "error" | "empty" | "ready" (the explorer's body
//!   with no document, `Ooc`: Factory's `loading`, `couldNotLoad`,
//!   `emptyTitle`; ready: rows or a no-match state);
//! - `truncated`: more than 500 documents ("Showing the first {{count}}
//!   files", count 500);
//! - `can_add`: the + menu and drop are offered (a folder; B16d adds "no
//!   addition running");
//! - `explorer`: `{ folder (shown, resolved), folder_name ("" at the root:
//!   "Shared files"), query, searching, results? (searching: "{{count}}
//!   results"), kind? (a kind key, none: All types), kinds (the Type
//!   options after All types), clear_filters, sort = { key ("name" |
//!   "modified" | "kind"), direction ("asc" | "desc") }, sorts (the menu's
//!   six, `Rqn`), expanded, active? (a row id), scroll, crumbs = [{ name,
//!   path }] (not while searching), parent? (Go to parent folder's target;
//!   none at the root or while searching), add_folder (where adds and drops
//!   go: the root while searching, 5.25 Q9), empty? ("no_matching" |
//!   "no_kind", with documents but no rows), rows = [{ id ("folder:<path>" |
//!   "file:<path>"), type ("folder" | "file"), name, path, depth, modified?
//!   (Unix ms), expanded, items (a folder's "{{count}} item(s)"), kind,
//!   folder_path (a file's folder: search rows and grid tiles), document (a
//!   file's id) }] }`; the grid's tiles are the rows of depth 0;
//! - `open` (a file open): `{ by ("id" | "path"), id?, path, name, kind,
//!   crumbs (its folders), from_tree, file_state ("present" | "deleted" |
//!   "missing"), last_version (deleted: "You're viewing its last version."
//!   else "Its contents are no longer available."), reloading, doc? }`;
//!   `doc` is for Zeron's file viewer (5.25 Q5): `{ path, state ("loading" |
//!   "ready" | "binary" | "error"), text? (ready), content_type?, size?
//!   (binary) }`, none while the banner says it all (deleted or missing,
//!   with nothing read).

use std::rc::Rc;

use serde_json::{Value as Json, json};
use zgx_script::Value;

use super::super::{Bridge, call, value_json};
use super::automations::READ_BOUND;
use super::files::{FIND, FindTry, Op};

impl Bridge {
    /// Plugin `plugin` drawing a workstream's Shared files tab (`{
    /// workstream, on }`, the workstream's lead session), or no longer.
    pub(super) fn droid_watch_files(self: &Rc<Self>, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let (Some(workstream), on) = (asked["workstream"].as_str().filter(|w| !w.is_empty()), asked["on"].as_bool() == Some(true)) else {
            return;
        };
        // (Let go of whatever the plugin, as `droid_watch`.)
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_files without \"droid\"");
        }
        self.droid.borrow_mut().files.show(plugin, workstream, on);
        // (The tab gone: a download under way goes with it, `Jru`.)
        if !self.droid.borrow().files.showing.contains_key(workstream) {
            self.droid.borrow_mut().transfers.abandon(workstream);
        }
        self.droid_files_read();
        // (Told from the plugin's script: what the window holds, published
        // after it.)
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            if let Some(b) = me.upgrade() {
                b.droid_publish();
            }
        });
    }

    /// The workstreams listed again: the tabs' folders, as the new listing
    /// leaves them (a workstream's folder made).
    pub(super) fn droid_files_listed(self: &Rc<Self>) {
        self.droid_files_read();
    }

    /// The folders the drawn tabs read, as the listing and what's drawn
    /// leave them, each listed at once when newly drawn; then what their
    /// open files ask.
    fn droid_files_read(self: &Rc<Self>) {
        let starts = self.droid.borrow_mut().read_files();
        self.droid_folders_start(starts);
        self.droid_files_sync(false, false);
    }

    /// Folder `space`'s listing landed: for a drawn tab of it, a failed read
    /// of its open file tried again and a path not found looked for again
    /// (the listing comes every 15 s while drawn), and a Reload waiting on
    /// it done.
    pub(super) fn droid_files_folder_listed(self: &Rc<Self>, space: &str) {
        if !self.droid.borrow().files_read(space) {
            return;
        }
        self.droid_files_sync(true, true);
        self.droid_publish();
    }

    /// The open files' reads and finds now due (`retry`: a failed read
    /// too; `listed`: after a listing).
    fn droid_files_sync(self: &Rc<Self>, retry: bool, listed: bool) {
        let (reads, finds) = self.droid.borrow_mut().files_due(retry, listed);
        for (space, read) in reads {
            self.droid_folder_read(&space, read);
        }
        for find in finds {
            self.droid_files_find(find);
        }
    }

    /// An opened path looked for, its answer or `READ_BOUND`, whichever is
    /// first.
    fn droid_files_find(self: &Rc<Self>, find: FindTry) {
        let (me, f) = (Rc::downgrade(self), find.clone());
        self.tasks.spawn(async move {
            let answer = call(FIND, json!({ "spaceId": f.space, "path": f.path })).await;
            if let Some(b) = me.upgrade() {
                b.droid_files_found(&f, answer);
            }
        });
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            zgx::timer::sleep(READ_BOUND).await;
            if let Some(b) = me.upgrade() {
                b.droid_files_found(&find, Err(format!("Droid's daemon did not answer {FIND} within {} s", READ_BOUND.as_secs())));
            }
        });
    }

    fn droid_files_found(self: &Rc<Self>, find: &FindTry, answer: Result<Json, String>) {
        let moved = self.droid.borrow_mut().files.found(&find.workstream, find.ticket, answer.as_ref().ok());
        if !moved {
            return;
        }
        if let Err(why) = &answer {
            eprintln!("zeron-zgx: plugins: shared folder {}: {} wasn't looked for: {why}", find.space, find.path);
        }
        // (Found: read at the version found.)
        self.droid_files_sync(false, false);
        self.droid_publish();
    }

    /// What a plugin asked of a tab (`droid_call`'s `files_*`), done, then
    /// published; answered with nothing.
    pub(super) fn droid_files_op(self: &Rc<Self>, op: Op) -> Result<Json, String> {
        let list = self.droid.borrow_mut().files_act(op);
        if let Some(space) = list {
            self.droid_folder_list(&space);
        }
        self.droid_files_sync(false, false);
        self.droid_publish();
        Ok(Json::Null)
    }
}
