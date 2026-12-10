//! The window's side of a workstream's roster (roster.rs,
//! roster_proxy.rs): a plugin showing it or no longer
//! (`droid_watch_roster`), the lead's `WatchMission` it spawns and tries
//! again, the window coming to the front, and an agent opened from it
//! (`droid_call`'s `roster_open`). Only spawns and publishes, as
//! session_watch_bridge.rs.

use std::{rc::Rc, time::Duration};

use serde_json::{Value as Json, json};
use zgx_script::Value;

use super::super::{Bridge, call, value_json};
use super::roster::{MISSION, Try, Watches};

/// Now, in Unix ms.
fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Bridge {
    /// Plugin `plugin` showing workstream `workstream`'s roster (`{
    /// workstream, on }`, as droid.luau counts its nodes), or no longer:
    /// the lead's `WatchMission`, and the broadcast, the chats and the
    /// listing every `PACE` held for it (bridge.rs `droid_held`).
    pub(super) fn droid_watch_roster(self: &Rc<Self>, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let (Some(workstream), on) = (asked["workstream"].as_str().filter(|w| !w.is_empty()), asked["on"].as_bool() == Some(true)) else {
            return;
        };
        // (Let go of whatever the plugin, as `droid_watch`.)
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_roster without \"droid\"");
        }
        let (was, watches) = {
            let mut d = self.droid.borrow_mut();
            let was = d.held();
            (was, d.roster_show(plugin, workstream, on))
        };
        self.droid_roster_watches(watches);
        // (Its agents' doc requests watched while it shows:
        // agent_requests_bridge.rs.)
        self.droid_agent_requests();
        self.droid_held(was, on);
        if on {
            // (Told from the plugin's script: published after it.)
            let me = Rc::downgrade(self);
            self.tasks.spawn(async move {
                if let Some(b) = me.upgrade() {
                    b.droid_publish();
                }
            });
        }
    }

    /// What a change asks: watches dropped (with no borrow held) and
    /// started.
    pub(super) fn droid_roster_watches(self: &Rc<Self>, watches: Watches<crate::engine::rpc::Watch>) {
        let Watches { tries, let_go } = watches;
        drop(let_go);
        for t in tries {
            self.droid_roster_start(t);
        }
    }

    /// Try `t`: the lead's `WatchMission` with its spawns, each frame heard,
    /// its end (or no engine) tried again after `AGAIN` while still shown.
    fn droid_roster_start(self: &Rc<Self>, t: Try) {
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let rpc = crate::engine::get().connection(Duration::from_secs(5)).await;
            let Some(b) = me.upgrade() else { return };
            let Some(rpc) = rpc else { return b.droid_roster_ended(&t.workstream, t.ticket, "no engine") };
            let (heard, ended) = (me.clone(), me.clone());
            let (workstream, ticket) = (t.workstream.clone(), t.ticket);
            let workstream_ended = t.workstream.clone();
            let watch = rpc.watch_ending(
                MISSION,
                t.params(),
                move |frame| {
                    if let Some(b) = heard.upgrade() {
                        b.droid_roster_heard(&workstream, ticket, &frame);
                    }
                },
                move |why| {
                    if let Some(b) = ended.upgrade() {
                        b.droid_roster_ended(&workstream_ended, ticket, &why);
                    }
                },
            );
            let unwanted = b.droid.borrow_mut().roster.started(&t.workstream, t.ticket, watch);
            drop(unwanted);
        });
    }

    fn droid_roster_heard(self: &Rc<Self>, workstream: &str, ticket: u64, frame: &Json) {
        let heard = self.droid.borrow_mut().roster_heard(workstream, ticket, frame, now_ms());
        if heard.moved {
            self.droid_publish();
        }
        // (An agent the listing doesn't have yet: read it again, Q7.)
        if heard.read {
            self.droid_list();
        }
    }

    pub(super) fn droid_roster_reconnect(self: &Rc<Self>) {
        let watches = self.droid.borrow_mut().roster.reconnect();
        self.droid_roster_watches(watches);
    }

    fn droid_roster_ended(self: &Rc<Self>, workstream: &str, ticket: u64, why: &str) {
        let (wait, ended) = self.droid.borrow_mut().roster.ended(workstream, ticket);
        drop(ended);
        let Some(wait) = wait else { return };
        eprintln!("zeron-zgx: plugins: the roster's WatchMission for workstream {workstream} ended ({why}); again in {}s", wait.as_secs());
        let (me, workstream) = (Rc::downgrade(self), workstream.to_string());
        self.tasks.spawn(async move {
            zgx::timer::sleep(wait).await;
            let Some(b) = me.upgrade() else { return };
            let next = b.droid.borrow_mut().roster.again(&workstream, ticket);
            if let Some(t) = next {
                b.droid_roster_start(t);
            }
        });
    }

    /// The window's chats read again (bridge.rs `droid_chats`): each shown
    /// roster's lead chat as it is now, and which chats wait on the
    /// person's answer (the sidebar's "input", the lead's
    /// `isAskUserWaitingOnUser` for the activity line, `IYd`): whether
    /// those moved.
    pub(super) fn droid_roster_chats(self: &Rc<Self>) -> bool {
        if !self.droid.borrow().roster.wanted() {
            return false;
        }
        let sessions = value_json(&self.host.shared("sessions", Value::Nil).signal().with_untracked(Value::clone));
        let asking: std::collections::HashSet<String> = sessions["chats"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|c| c["status"].as_str() == Some("input"))
            .filter_map(|c| c["id"].as_str().map(str::to_string))
            .collect();
        let (moved, watches) = {
            let mut d = self.droid.borrow_mut();
            let moved = d.roster.asking != asking;
            d.roster.asking = asking;
            (moved, d.roster_chats_read())
        };
        self.droid_roster_watches(watches);
        // (The listing or a lead's device moved: the agents watched.)
        self.droid_agent_requests();
        moved
    }

    /// The window came to the front or went from it (`document.hasFocus()`,
    /// `PHo`): an agent's chat on show is seen only at the front.
    pub(super) fn droid_roster_focused(&self, focused: bool) {
        let moved = {
            let mut d = self.droid.borrow_mut();
            let was = std::mem::replace(&mut d.roster.focused, focused);
            was != focused && d.roster.wanted()
        };
        if moved {
            self.droid_publish();
        }
    }

    /// Agent `session` of workstream `workstream` opened from its roster
    /// (`roster_open`): its chat under the lead's, made by the engine when
    /// it has none (`OpenDroidChild`, as the GPUI view's
    /// `open_mission_v2_agent`), answered with it; its unread mark cleared.
    pub(super) async fn droid_roster_open(me: std::rc::Weak<Bridge>, workstream: String, session: String) -> Result<Json, String> {
        let params = {
            let b = me.upgrade().ok_or("This plugin isn't on")?;
            let params = b.droid.borrow_mut().roster_opening(&workstream, &session)?;
            b.droid_publish();
            params
        };
        let chat = call("OpenDroidChild", params).await?;
        Ok(json!({ "chat": chat["id"] }))
    }
}
