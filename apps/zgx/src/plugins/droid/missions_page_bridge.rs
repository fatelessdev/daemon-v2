//! The window's side of the Missions page (missions_page.rs decides): a
//! plugin's page showing it or no longer (`droid_watch_missions`), the
//! `ListMissions` read as it shows and as the window comes to the front
//! (Factory's `refetchOnWindowFocus`, `Xfu` R:917589), bounded at
//! `READ_BOUND` and tried again as Factory's query client tries; a pressed
//! row (`mission_open`); and the window's chats followed while the page or
//! any mission shows (a row's chat, an orchestrator's session, its workers'
//! chats), as droid_follow follows them for the workstreams.

use std::rc::{Rc, Weak};

use serde_json::{Value as Json, json};
use zgx_script::Value;

use super::super::{Bridge, call};
use super::automations::{Bound, Landed, READ_BOUND};
use super::automations_bridge::resume;
use super::missions_page::{LIST, Op};
use super::Opening;

impl Bridge {
    /// Plugin `plugin`'s Missions page showing, or gone: what it follows
    /// held while any shows it; each showing reads the list again (Factory's
    /// query refetches on mount).
    pub(super) fn droid_watch_missions(self: &Rc<Self>, plugin: &str, on: bool) {
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_missions without \"droid\"");
        }
        let (first, let_go) = {
            let mut d = self.droid.borrow_mut();
            let page = &mut d.missions_page;
            let was = page.watching.is_empty();
            if on {
                page.watching.insert(plugin.to_string());
            } else {
                page.watching.remove(plugin);
            }
            if page.watching.is_empty() {
                page.cancel();
                (false, std::mem::take(&mut page.following))
            } else {
                (was, Vec::new())
            }
        };
        drop(let_go);
        if first {
            self.droid_missions_front();
        }
        self.droid_missions_follow();
        if on {
            // (Told from the plugin's script: published after it.)
            let me = Rc::downgrade(self);
            self.tasks.spawn(async move {
                if let Some(b) = me.upgrade() {
                    b.droid_publish();
                }
            });
            self.droid_missions_list();
        }
    }

    /// While the page shows: the window coming back to the front reads the
    /// list again.
    fn droid_missions_front(self: &Rc<Self>) {
        let Some(ui) = self.ui.upgrade() else { return };
        let active = ui.observe_window_active();
        let mut was = active.with_untracked(|a| *a);
        let me = Rc::downgrade(self);
        let front = ui.runtime.effect(move || {
            let now = active.get();
            if now && !was && let Some(b) = me.upgrade() {
                b.droid_missions_list();
            }
            was = now;
        });
        let mut d = self.droid.borrow_mut();
        if d.missions_page.watching.is_empty() {
            return;
        }
        d.missions_page.following = vec![front];
    }

    /// The window's chats followed while the Missions page or a mission
    /// shows (published when one moved), let go once neither does.
    pub(super) fn droid_missions_follow(self: &Rc<Self>) {
        let (wanted, held) = {
            let d = self.droid.borrow();
            (!d.missions_page.watching.is_empty() || d.missions.chats().next().is_some(), !d.mission_follow.is_empty())
        };
        if !wanted {
            let let_go = std::mem::take(&mut self.droid.borrow_mut().mission_follow);
            drop(let_go);
            return;
        }
        if held {
            return;
        }
        let Some(ui) = self.ui.upgrade() else { return };
        let sessions = self.host.shared("sessions", Value::Nil).signal();
        let runtime = ui.runtime.clone();
        let me = Rc::downgrade(self);
        // (Runs at once: the chats read before the first frame lands.)
        let chats = ui.runtime.effect(move || {
            sessions.with(|_| ());
            if let Some(b) = me.upgrade() {
                runtime.untracked(|| {
                    let moved = crate::sessions::with_chats(|here, chats| b.droid.borrow_mut().chats_read(here, chats));
                    if moved {
                        b.droid_publish();
                    }
                });
            }
        });
        self.droid.borrow_mut().mission_follow = vec![chats];
    }

    /// The list read again while the page shows: one read on its way at a
    /// time, at most one more wanted after it.
    fn droid_missions_list(self: &Rc<Self>) {
        let ticket = {
            let mut d = self.droid.borrow_mut();
            if d.missions_page.watching.is_empty() {
                return;
            }
            match d.missions_page.read_wanted() {
                Some(ticket) => ticket,
                None => return,
            }
        };
        self.droid_missions_try(ticket);
    }

    /// Engine reconnected: cancel any pending retry sleep and start a fresh
    /// `ListMissions` read if any page is watching.
    pub(super) fn droid_missions_page_reconnect(self: &Rc<Self>) {
        let ticket = self.droid.borrow_mut().missions_page.reconnect();
        if let Some(ticket) = ticket {
            self.droid_missions_try(ticket);
        }
    }

    /// One try (`ticket`): its answer, or a failure once `READ_BOUND`
    /// passes with none, whichever lands first.
    fn droid_missions_try(self: &Rc<Self>, ticket: u64) {
        {
            let d = self.droid.borrow();
            if d.missions_page.watching.is_empty() || !d.missions_page.on_way(ticket) {
                return;
            }
        }
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let answer = call(LIST, json!({})).await;
            if let Some(b) = me.upgrade() {
                b.droid_missions_landed(ticket, answer);
            }
        });
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            zgx::timer::sleep(READ_BOUND).await;
            if let Some(b) = me.upgrade() {
                b.droid_missions_landed(ticket, Err(format!("Droid's daemon did not answer {LIST} within {} s", READ_BOUND.as_secs())));
            }
        });
    }

    fn droid_missions_landed(self: &Rc<Self>, ticket: u64, answer: Result<Json, String>) {
        let why = answer.as_ref().err().cloned();
        let landed = self.droid.borrow_mut().missions_page.read_answered(ticket, answer);
        match landed {
            Landed::Stale => {}
            Landed::Retry { ticket, after } => {
                let me = Rc::downgrade(self);
                self.tasks.spawn(async move {
                    zgx::timer::sleep(after).await;
                    if let Some(b) = me.upgrade() {
                        b.droid_missions_try(ticket);
                    }
                });
            }
            Landed::Done { again } => {
                if let Some(why) = why {
                    eprintln!("zeron-zgx: plugins: the missions weren't read: {why}");
                }
                self.droid_publish();
                if again {
                    self.droid_missions_list();
                }
            }
        }
    }

    /// A pressed row: `{ chat }`, the chat to open (the bare reason when it
    /// can't: the plugin says it as `workstreams.resume_failed`).
    pub(super) async fn droid_missions_op(me: Weak<Bridge>, op: Op) -> Result<Json, String> {
        match op {
            Op::Open { id } => {
                let opening = {
                    let b = me.upgrade().ok_or("This plugin isn't on")?;
                    let d = b.droid.borrow();
                    d.missions_page.opening(&id, &d.chats, d.here.as_deref())?
                };
                match opening {
                    Opening::Held(chat) => Ok(json!({ "chat": chat })),
                    Opening::Resume { session, cwd, title } => resume(Bound::Mission, &session, &cwd, title.as_deref()).await.map(|chat| json!({ "chat": chat })),
                }
            }
        }
    }
}
