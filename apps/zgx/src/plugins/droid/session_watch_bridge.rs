//! The window's side of a Droid chat's live session state
//! (session_watch.rs): a plugin showing a chat or no longer
//! (`droid_watch_session`), the watches it spawns and tries again, the
//! window's chats followed while any chat is shown, and what a plugin says
//! in a chat's turn's working word's place (`droid_turn_word`), held in the
//! window's `chat.turn_word` for Zeron's turn foot (ui/screens/chat/
//! turn_glue.luau). Only spawns and publishes, as automations_bridge.rs.

use std::{rc::Rc, time::Duration};

use serde_json::{Value as Json, json};
use zgx_script::Value;

use super::super::{Bridge, json_value, value_json};
use super::session_watch::{Moved, Try, WATCH, word_of};

/// The window's shared state Zeron's turn foot reads: by chat, what a
/// plugin says in its working word's place.
pub const TURN_WORD: &str = "chat.turn_word";

impl Bridge {
    /// Plugin `plugin` showing a chat (`{ chat, on }`, as droid.luau's
    /// `session(chat)` counts its nodes), or no longer.
    pub(super) fn droid_watch_session(self: &Rc<Self>, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let (Some(chat), on) = (asked["chat"].as_str().filter(|c| !c.is_empty()), asked["on"].as_bool() == Some(true)) else {
            return;
        };
        // (Let go of whatever the plugin, as `droid_watch`.)
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_session without \"droid\"");
        }
        let moved = crate::sessions::with_chats(|here, chats| self.droid.borrow_mut().sessions.show(plugin, chat, on, here, chats));
        self.droid_sessions_moved(moved);
        if on {
            // (Told from the plugin's script: what the window holds,
            // published after it.)
            let me = Rc::downgrade(self);
            self.tasks.spawn(async move {
                if let Some(b) = me.upgrade() {
                    b.droid_publish();
                }
            });
        }
    }

    /// What a change asks: watches dropped and started, the chats followed
    /// or let go, published.
    fn droid_sessions_moved(self: &Rc<Self>, moved: Moved<crate::engine::rpc::Watch>) {
        let Moved { tries, let_go, publish, follow, unfollow } = moved;
        // (Dropped with no borrow held.)
        drop(let_go);
        if unfollow {
            let following = std::mem::take(&mut self.droid.borrow_mut().sessions.following);
            drop(following);
        }
        if follow {
            self.droid_sessions_follow();
        }
        for t in tries {
            self.droid_session_start(t);
        }
        if publish {
            self.droid_publish();
            self.droid_turn_words();
        }
    }

    /// While any chat is shown: the window's chats as they change (a chat
    /// getting its Droid session, moving devices), read again.
    fn droid_sessions_follow(self: &Rc<Self>) {
        let Some(ui) = self.ui.upgrade() else { return };
        let sessions = self.host.shared("sessions", Value::Nil).signal();
        let runtime = ui.runtime.clone();
        let me = Rc::downgrade(self);
        let chats = ui.runtime.effect(move || {
            sessions.with(|_| ());
            if let Some(b) = me.upgrade() {
                runtime.untracked(|| {
                    let moved = crate::sessions::with_chats(|here, chats| b.droid.borrow_mut().sessions.chats_read(here, chats));
                    b.droid_sessions_moved(moved);
                });
            }
        });
        let mut d = self.droid.borrow_mut();
        // (The last chat went while it was set up.)
        if d.sessions.showing().next().is_none() {
            return;
        }
        d.sessions.following = vec![chats];
    }

    /// Try `t`'s watch: `WatchDroidSession` at its target, each frame heard,
    /// its end (or no engine) tried again after its wait while still wanted.
    fn droid_session_start(self: &Rc<Self>, t: Try) {
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let rpc = crate::engine::get().connection(Duration::from_secs(5)).await;
            let Some(b) = me.upgrade() else { return };
            let Some(rpc) = rpc else { return b.droid_session_ended(&t.chat, t.ticket, "no engine") };
            let (heard, ended) = (me.clone(), me.clone());
            let (chat, ticket) = (t.chat.clone(), t.ticket);
            let (chat_ended, ticket_ended) = (t.chat.clone(), t.ticket);
            let watch = rpc.watch_ending(
                WATCH,
                t.target.params(),
                move |frame| {
                    if let Some(b) = heard.upgrade() {
                        b.droid_session_heard(&chat, ticket, &frame);
                    }
                },
                move |why| {
                    if let Some(b) = ended.upgrade() {
                        b.droid_session_ended(&chat_ended, ticket_ended, &why);
                    }
                },
            );
            let unwanted = b.droid.borrow_mut().sessions.started(&t.chat, t.ticket, watch);
            drop(unwanted);
        });
    }

    fn droid_session_heard(self: &Rc<Self>, chat: &str, ticket: u64, frame: &Json) {
        if self.droid.borrow_mut().sessions.heard(chat, ticket, frame) {
            self.droid_publish();
        }
        // Daemon: an app command the driver ran, finished (session_actions.rs).
        self.droid_take_app_command(chat);
    }

    pub(super) fn droid_sessions_reconnect(self: &Rc<Self>) {
        let (tries, let_go) = self.droid.borrow_mut().sessions.reconnect();
        drop(let_go);
        for t in tries {
            self.droid_session_start(t);
        }
    }

    fn droid_session_ended(self: &Rc<Self>, chat: &str, ticket: u64, why: &str) {
        let (wait, ended, publish) = self.droid.borrow_mut().sessions.ended(chat, ticket);
        drop(ended);
        if publish {
            self.droid_publish();
        }
        let Some(wait) = wait else { return };
        eprintln!("zeron-zgx: plugins: Droid session watch for chat {chat} ended ({why}); again in {}s", wait.as_secs());
        let (me, chat) = (Rc::downgrade(self), chat.to_string());
        self.tasks.spawn(async move {
            zgx::timer::sleep(wait).await;
            let Some(b) = me.upgrade() else { return };
            let next = b.droid.borrow_mut().sessions.again(&chat, ticket);
            if let Some(t) = next {
                b.droid_session_start(t);
            }
        });
    }

    /// Plugin `plugin` says `{ chat, text?, spinner }` in a chat's turn's
    /// working word's place (no `text`: nothing now), while it shows the
    /// chat and may "droid".
    pub(super) fn droid_turn_word(&self, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let Some(chat) = asked["chat"].as_str() else { return };
        if !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_turn_word without \"droid\"");
        }
        if self.droid.borrow_mut().sessions.say(plugin, chat, word_of(&asked)) {
            self.droid_turn_words();
        }
    }

    /// The window's `chat.turn_word`, from the plugins that may say it.
    fn droid_turn_words(&self) {
        let words = self.droid.borrow().sessions.words(|p| self.item(p).is_some_and(|i| i.may("droid")));
        // (Set with no borrow held: the turn foot's effects run at once.)
        self.host.shared(TURN_WORD, json_value(&json!({}))).set(json_value(&words));
    }
}
