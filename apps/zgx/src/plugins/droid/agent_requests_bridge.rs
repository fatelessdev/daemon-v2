//! The window's side of the agents' doc requests (agent_requests.rs): each
//! listed agent of a shown roster's `WatchDroidSession` spawned, tried again
//! and let go, and a lead card's Open file or Dismiss sent to Droid. Only
//! spawns, calls and publishes, as roster_bridge.rs.

use std::rc::{Rc, Weak};

use serde_json::Value as Json;

use super::super::{Bridge, call};
use super::agent_requests::{Clear, Moved, Try};
use super::session_watch::WATCH;
use super::spec::DROID_SESSION_ACTION;

impl Bridge {
    /// The agents the shown rosters list now: their watches started or let
    /// go (from `droid_publish`, after whatever moved them).
    pub(super) fn droid_agent_requests(self: &Rc<Self>) {
        let moved = {
            let mut d = self.droid.borrow_mut();
            let wanted = d.agent_requests_wanted();
            d.agent_requests.want(wanted)
        };
        let Moved { tries, let_go, publish } = moved;
        drop(let_go);
        for t in tries {
            self.droid_agent_requests_start(t);
        }
        if publish {
            let me = Rc::downgrade(self);
            self.tasks.spawn(async move {
                if let Some(b) = me.upgrade() {
                    b.droid_publish();
                }
            });
        }
    }

    fn droid_agent_requests_start(self: &Rc<Self>, t: Try) {
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let rpc = crate::engine::get().connection(std::time::Duration::from_secs(5)).await;
            let Some(b) = me.upgrade() else { return };
            let Some(rpc) = rpc else { return b.droid_agent_requests_ended(&t.session, t.ticket, "no engine") };
            let (heard, ended) = (me.clone(), me.clone());
            let (session, ticket) = (t.session.clone(), t.ticket);
            let session_ended = t.session.clone();
            let watch = rpc.watch_ending(
                WATCH,
                t.target.params(),
                move |frame| {
                    if let Some(b) = heard.upgrade() {
                        let moved = b.droid.borrow_mut().agent_requests.heard(&session, ticket, &frame);
                        if moved {
                            b.droid_publish();
                        }
                    }
                },
                move |why| {
                    if let Some(b) = ended.upgrade() {
                        b.droid_agent_requests_ended(&session_ended, ticket, &why);
                    }
                },
            );
            let unwanted = b.droid.borrow_mut().agent_requests.started(&t.session, t.ticket, watch);
            drop(unwanted);
        });
    }

    pub(super) fn droid_agent_requests_reconnect(self: &Rc<Self>) {
        let (tries, let_go) = self.droid.borrow_mut().agent_requests.reconnect();
        drop(let_go);
        for t in tries {
            self.droid_agent_requests_start(t);
        }
    }

    fn droid_agent_requests_ended(self: &Rc<Self>, session: &str, ticket: u64, why: &str) {
        let (wait, ended, publish) = self.droid.borrow_mut().agent_requests.ended(session, ticket);
        drop(ended);
        if publish {
            self.droid_publish();
        }
        let Some(wait) = wait else { return };
        eprintln!("zeron-zgx: plugins: agent {session}'s session watch ended ({why}); again in {}s", wait.as_secs());
        let (me, session) = (Rc::downgrade(self), session.to_string());
        self.tasks.spawn(async move {
            zgx::timer::sleep(wait).await;
            let Some(b) = me.upgrade() else { return };
            let next = b.droid.borrow_mut().agent_requests.again(&session, ticket);
            if let Some(t) = next {
                b.droid_agent_requests_start(t);
            }
        });
    }

    /// Open file or Dismiss on workstream `workstream`'s card: each request
    /// it names cleared in its session. As `Fas`, a failure is logged, not
    /// shown ("Failed to clear a doc request"), and the card stays until
    /// Droid says the request went.
    pub(super) async fn droid_attention_clear(me: Weak<Bridge>, workstream: String, clear: Clear) -> Result<Json, String> {
        let clears = me.upgrade().ok_or("This plugin isn't on")?.droid.borrow().attention_clears(&workstream, &clear);
        for params in clears {
            if let Err(why) = call(DROID_SESSION_ACTION, params.clone()).await {
                eprintln!("zeron-zgx: plugins: failed to clear a doc request ({params}): {why}");
            }
        }
        Ok(Json::Null)
    }
}
