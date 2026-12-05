//! The window's side of a Ledger workstream's Migration tab (droid.rs
//! `show_progress`, progress.rs): a plugin showing it or no longer
//! (`droid_watch_progress`), its folder read through the shared-folder
//! loop (shared_folder_bridge.rs `droid_folders_start`), and the panel's clock:
//! while any plugin shows a tab, what's published is published again every
//! 30 s (`Joc`, R:558799), so "Updated …" moves on. Only spawns and
//! publishes, as shared_folder_bridge.rs.
//!
//! What's published for each shown Ledger workstream, by its lead's session
//! (`progress`):
//!
//! - `state`: "ready" | "unavailable" | "loading" | "unreadable" | "missing",
//!   in `Yau`'s order (R:899479-899488); the plugin words it (`locales/`,
//!   Factory's `missions.progress`);
//! - `key`: what the tab draws again on (everything but the clock's);
//! - `working`: the lead or any agent at work (the meter's tone, R:906819);
//! - `documents`: `ledger/promise.md` and `ledger/plan.md` when the folder
//!   has them, each `{ kind ("promise" | "plan"), path, name, extension }`;
//! - `file`: the report's own chip, when it's unreadable;
//! - `report` (ready): `{ percent? (0-100), updated? ({ just_now } | { ago
//!   }), status, summary, efforts = { { id, title, description, working,
//!   total, agents = { { session, name? (none: not in the roster), working,
//!   assignment } } } }, remaining, history = { { id, title, description,
//!   time?, full_time? } } }`, prose already cut down to what Factory's
//!   `K_e` draws.

use std::rc::Rc;

use zgx_script::Value;

use super::super::{Bridge, value_json};
use super::ledger::CLOCK;

impl Bridge {
    /// Plugin `plugin` showing a Ledger workstream's Migration tab (`{
    /// workstream, on }`, the workstream's lead session, as droid.luau's
    /// `progress(id)` counts its nodes), or no longer.
    pub(super) fn droid_watch_progress(self: &Rc<Self>, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let (Some(workstream), on) = (asked["workstream"].as_str().filter(|w| !w.is_empty()), asked["on"].as_bool() == Some(true)) else {
            return;
        };
        // (Let go of whatever the plugin, as `droid_watch`.)
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_progress without \"droid\"");
        }
        let starts = self.droid.borrow_mut().show_progress(plugin, workstream, on);
        self.droid_folders_start(starts);
        if on {
            self.droid_progress_clock();
        }
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            if let Some(b) = me.upgrade() {
                b.droid_publish();
            }
        });
    }

    /// The workstreams listed again: the Ledger's folders, as the new
    /// listing leaves them (a workstream's folder made, put on the Ledger).
    pub(super) fn droid_progress_listed(self: &Rc<Self>) {
        let starts = self.droid.borrow_mut().read_progress();
        self.droid_folders_start(starts);
    }

    /// Published again every `CLOCK` while any plugin shows a Migration
    /// tab (one loop a window, ending once none does).
    fn droid_progress_clock(self: &Rc<Self>) {
        if std::mem::replace(&mut self.droid.borrow_mut().reports.ticking, true) {
            return;
        }
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            loop {
                zgx::timer::sleep(CLOCK).await;
                let Some(b) = me.upgrade() else { return };
                {
                    let mut d = b.droid.borrow_mut();
                    if d.reports.showing.is_empty() {
                        d.reports.ticking = false;
                        return;
                    }
                }
                b.droid_publish();
            }
        });
    }
}
