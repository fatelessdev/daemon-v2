//! The window's side of the shared folders (shared_folder.rs): each
//! folder's loop at its readers' pace, its listing and its documents' reads,
//! each bounded at `READ_BOUND`, for every reader (the Ledger's reports, the
//! Shared files tabs). Only spawns and publishes, as automations_bridge.rs.

use std::rc::Rc;

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::automations::READ_BOUND;
use super::shared_folder::{LIST, Listed, MISMATCH, READ, ReadTry, Start};

impl Bridge {
    /// What a reader's `Folders::read_only` asked: each folder listed now
    /// and its loop started, as `Start` says (every reader of a shared
    /// folder calls this).
    pub(super) fn droid_folders_start(self: &Rc<Self>, starts: Vec<Start>) {
        for start in starts {
            if start.list_now {
                self.droid_folder_list(&start.space);
            }
            if start.start_loop {
                self.droid_folder_loop(start.space);
            }
        }
    }

    /// Folder `space` listed again at its readers' pace, until none reads it.
    fn droid_folder_loop(self: &Rc<Self>, space: String) {
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            loop {
                let wait = {
                    let Some(b) = me.upgrade() else { return };
                    let Some(wait) = b.droid.borrow_mut().folders.tick(&space) else { return };
                    wait
                };
                zgx::timer::sleep(wait).await;
                let Some(b) = me.upgrade() else { return };
                b.droid_folder_list(&space);
            }
        });
    }

    /// Folder `space`'s listing read: one on its way at a time (at most one
    /// more wanted after it), its answer or `READ_BOUND`, whichever is first.
    pub(super) fn droid_folder_list(self: &Rc<Self>, space: &str) {
        let Some(ticket) = self.droid.borrow_mut().folders.list_wanted(space) else { return };
        let (me, at) = (Rc::downgrade(self), space.to_string());
        self.tasks.spawn(async move {
            let answer = call(LIST, json!({ "spaceId": at })).await;
            if let Some(b) = me.upgrade() {
                b.droid_folder_listed(&at, ticket, answer);
            }
        });
        let (me, at) = (Rc::downgrade(self), space.to_string());
        self.tasks.spawn(async move {
            zgx::timer::sleep(READ_BOUND).await;
            if let Some(b) = me.upgrade() {
                b.droid_folder_listed(&at, ticket, Err(format!("Droid's daemon did not answer {LIST} within {} s", READ_BOUND.as_secs())));
            }
        });
    }

    fn droid_folder_listed(self: &Rc<Self>, space: &str, ticket: u64, answer: Result<Json, String>) {
        let landed = self.droid.borrow_mut().folders.listed(space, ticket, answer.as_ref().ok());
        let Listed::Done { reads, moved, again } = landed else { return };
        if let Err(why) = &answer {
            eprintln!("zeron-zgx: plugins: shared folder {space} wasn't listed: {why}");
        }
        for read in reads {
            self.droid_folder_read(space, read);
        }
        if moved {
            self.droid_publish();
        }
        // (A Shared files tab's open file, files_bridge.rs.)
        self.droid_files_folder_listed(space);
        if again {
            self.droid_folder_list(space);
        }
    }

    /// One document of folder `space` read, its answer or `READ_BOUND`,
    /// whichever is first; a failure is tried again with the next listing.
    pub(super) fn droid_folder_read(self: &Rc<Self>, space: &str, read: ReadTry) {
        let (me, at, r) = (Rc::downgrade(self), space.to_string(), read.clone());
        self.tasks.spawn(async move {
            let answer = call(READ, json!({ "spaceId": at, "documentId": r.id })).await;
            if let Some(b) = me.upgrade() {
                b.droid_folder_read_landed(&at, &r, answer);
            }
        });
        let (me, at) = (Rc::downgrade(self), space.to_string());
        self.tasks.spawn(async move {
            zgx::timer::sleep(READ_BOUND).await;
            if let Some(b) = me.upgrade() {
                b.droid_folder_read_landed(&at, &read, Err(format!("Droid's daemon did not answer {READ} within {} s", READ_BOUND.as_secs())));
            }
        });
    }

    fn droid_folder_read_landed(&self, space: &str, read: &ReadTry, answer: Result<Json, String>) {
        let (on_way, moved) = {
            let mut d = self.droid.borrow_mut();
            let on_way = d.folders.on_way(space, &read.id, &read.version, read.ticket);
            let moved = d.folders.read_landed(space, &read.id, &read.version, read.ticket, answer.as_ref().ok());
            // (The Shared files tab doesn't read such bytes again by itself.)
            if on_way && answer.as_ref().is_err_and(|why| why.contains(MISMATCH)) {
                d.folders.mismatched(space, &read.id, &read.version);
            }
            (on_way, moved)
        };
        // (Only the read on its way: the bound passing after its answer is quiet.)
        if let (true, Err(why)) = (on_way, &answer) {
            eprintln!("zeron-zgx: plugins: shared folder {space}: {} wasn't read: {why}", read.id);
        }
        if moved {
            self.droid_publish();
        }
    }
}
