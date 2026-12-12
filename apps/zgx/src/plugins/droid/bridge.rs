//! The window's side of a plugin's Droid (droid.rs): each plugin's
//! `plugin.<id>.droid` and its actions, and what they share while any
//! page shows the workstreams: the one broadcast watch, the read every
//! `REFRESH` and as the window comes to the front, and the window's chats
//! (sessions.rs `with_chats`) as they change. The automations' side is
//! automations_bridge.rs. Bridge methods of Daemon's own, kept out of mod.rs
//! (which calls `droid_expose` once per plugin, beside its GitHub).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::{rc::Rc, time::Duration};

use serde_json::{Value as Json, json};
use zgx_script::{ScriptHost, Shared, Value};

use super::super::{Bridge, call, json_value};
use super::automations::{Landed, READ_BOUND};
use super::{Heard, PictureState, WORKING_STATES, WORKSTREAMS};

/// The window's lead chats, for the message box's words in them
/// (ui/screens/chat/droid_words, H4).
const LEADS: &str = "chat.droid_leads";
/// Those chats' workstreams and spaces, for file links into a shared folder
/// (ui/screens/chat/droid_links, B16e).
const SPACES: &str = "chat.droid_spaces";
/// Daemon: the lead chats whose launch runs or failed (new_workstream.rs).
const LAUNCHES: &str = "chat.droid_launches";

impl Bridge {
    /// Plugin `id`'s Droid: its `plugin.<id>.droid`, what it asks
    /// (`droid_call`; a rule a form asks as it types, now: `droid_rule`), and
    /// whether it wants the workstreams or the automations kept up to date
    /// (`droid_watch`, `droid_watch_automations`, true while its page shows),
    /// a chat's session watched (`droid_watch_session`, session_watch_bridge.rs),
    /// what it says in a chat's working word's place (`droid_turn_word`), a
    /// Ledger workstream's progress report read
    /// (`droid_watch_progress`, progress_bridge.rs), a workstream's Shared
    /// files tab drawn (`droid_watch_files`, files_bridge.rs) and a
    /// workstream's roster shown (`droid_watch_roster`, roster_bridge.rs).
    pub(in crate::plugins) fn droid_expose(&self, id: &str) {
        let host = &self.host;
        let shared = host.shared(&format!("plugin.{id}.droid"), json_value(&json!({})));
        let first = {
            let mut d = self.droid.borrow_mut();
            let first = d.shared.is_empty();
            d.shared.insert(id.to_string(), shared);
            first
        };
        if first {
            let weak = Rc::downgrade(&self.me());
            crate::engine::get().on_connect(move |_| {
                if let Some(b) = weak.upgrade() {
                    b.droid_connected();
                }
            });
        }
        // (The OpenCode Go allowance, for the chip's ring: go_usage.rs.)
        self.me().droid_go_usage();
        let me = Rc::downgrade(&self.me());
        let plugin = id.to_string();
        host.async_action(format!("plugin.{id}.droid_call"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked| {
                let (me, plugin) = (me.clone(), plugin.clone());
                // (Answered in automations_bridge.rs. The workstreams asked
                // this way are rows of this reply, which isn't kept: what the
                // pages show is the window's one read's (`droid_list`), so an
                // answer landing late never overwrites a newer listing.)
                async move { Bridge::droid_answer(me, plugin, asked).await }
            }
        });
        host.function(format!("plugin.{id}.droid_rule"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked| Bridge::droid_rule(&me, &plugin, &asked)
        });
        host.action(format!("plugin.{id}.droid_watch_automations"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |on: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_automations(&plugin, on.truthy());
                }
            }
        });
        host.action(format!("plugin.{id}.droid_watch_session"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_session(&plugin, &asked);
                }
            }
        });
        host.action(format!("plugin.{id}.droid_watch_progress"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_progress(&plugin, &asked);
                }
            }
        });
        // A workstream's Tasks tab drawn (tasks_bridge.rs).
        host.action(format!("plugin.{id}.droid_watch_tasks"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_tasks(&plugin, &asked);
                }
            }
        });
        // A workstream's Shared files tab drawn (files_bridge.rs).
        host.action(format!("plugin.{id}.droid_watch_files"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_files(&plugin, &asked);
                }
            }
        });
        // The Missions page shown (missions_page_bridge.rs).
        host.action(format!("plugin.{id}.droid_watch_missions"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |on: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_missions(&plugin, on.truthy());
                }
            }
        });
        // Daemon: a mission shown (mission_bridge.rs).
        host.action(format!("plugin.{id}.droid_watch_mission"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_mission(&plugin, &asked);
                }
            }
        });
        // A workstream's roster shown (roster_bridge.rs).
        host.action(format!("plugin.{id}.droid_watch_roster"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_roster(&plugin, &asked);
                }
            }
        });
        // Daemon: the reviews the chats wait on (spec_bridge.rs).
        host.action(format!("plugin.{id}.droid_watch_reviews"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |on: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_watch_reviews(&plugin, on.truthy());
                }
            }
        });
        host.action(format!("plugin.{id}.droid_turn_word"), {
            let (me, plugin) = (me.clone(), plugin.clone());
            move |asked: Value| {
                if let Some(b) = me.upgrade() {
                    b.droid_turn_word(&plugin, &asked);
                }
            }
        });
        host.action(format!("plugin.{id}.droid_watch"), move |on: Value| {
            if let Some(b) = me.upgrade() {
                b.droid_watch(&plugin, on.truthy());
            }
        });
    }

    /// Tear down every Droid surface `plugin` still holds when it goes away,
    /// delegating to the existing off paths and republishing `chat.turn_word`.
    pub(in crate::plugins) fn droid_forget(self: &Rc<Self>, plugin: &str) {
        let keys = self.droid.borrow().keys_of(plugin);
        if keys.workstreams {
            self.droid_watch(plugin, false);
        }
        if keys.automations {
            self.droid_watch_automations(plugin, false);
        }
        if keys.reviews {
            self.droid_watch_reviews(plugin, false);
        }
        if keys.missions_page {
            self.droid_watch_missions(plugin, false);
        }
        for chat in keys.sessions {
            self.droid_watch_session(plugin, &json_value(&json!({ "chat": chat, "on": false })));
        }
        for workstream in keys.progress {
            self.droid_watch_progress(plugin, &json_value(&json!({ "workstream": workstream, "on": false })));
        }
        for workstream in keys.tasks {
            self.droid_watch_tasks(plugin, &json_value(&json!({ "workstream": workstream, "on": false })));
        }
        for workstream in keys.files {
            self.droid_watch_files(plugin, &json_value(&json!({ "workstream": workstream, "on": false })));
        }
        for workstream in keys.roster {
            self.droid_watch_roster(plugin, &json_value(&json!({ "workstream": workstream, "on": false })));
        }
        for chat in keys.missions {
            self.droid_watch_mission(plugin, &json_value(&json!({ "chat": chat, "on": false })));
        }
        self.droid_turn_words();
    }

    /// A plugin's page showing the workstreams, or gone: the window's watch
    /// and what it follows held while any shows them, let go when none
    /// does. Each showing reads the listing again.
    fn droid_watch(self: &Rc<Self>, plugin: &str, on: bool) {
        // (Let go of whatever the plugin: one turned off or removed as its
        // page goes still lets go.)
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch without \"droid\"");
        }
        let was = {
            let mut d = self.droid.borrow_mut();
            let was = d.held();
            if on {
                d.watching.insert(plugin.to_string());
            } else {
                d.watching.remove(plugin);
            }
            was
        };
        self.droid_held(was, on);
    }

    /// The watch, the chats and the read held (`held`, once `was` not: a
    /// page's or a roster's), or let go once nothing holds them; `on`, a
    /// showing, which reads the listing again.
    pub(super) fn droid_held(self: &Rc<Self>, was: bool, on: bool) {
        let (first, let_go) = {
            let mut d = self.droid.borrow_mut();
            if !d.held() {
                d.watch = None;
                d.stale();
                d.retry.heard();
                (false, std::mem::take(&mut d.following))
            } else {
                (!was, Vec::new())
            }
        };
        // (Dropped with no borrow held.)
        drop(let_go);
        if first {
            self.droid_follow();
            self.droid_refresh();
        }
        if on {
            self.droid_start();
            self.droid_list();
        }
    }

    /// The engine reconnected: reset backoff and wake every Droid watch
    /// waiting in backoff, and re-read active list pages if idle.
    fn droid_connected(self: &Rc<Self>) {
        let held = {
            let mut d = self.droid.borrow_mut();
            d.retry.heard();
            d.held()
        };
        if held {
            self.droid_start();
            self.droid_list();
        }
        self.droid_sessions_reconnect();
        self.droid_agent_requests_reconnect();
        self.droid_missions_list();
        self.droid_automations_list();
    }

    /// While a page shows the workstreams: the window's chats as they change
    /// (the window's `sessions` moving, sessions.rs publishing what it
    /// heard), and the window coming back to the front, which reads them
    /// again, as the GPUI app's `harness_refocus` does.
    fn droid_follow(self: &Rc<Self>) {
        let Some(ui) = self.ui.upgrade() else { return };
        let sessions = self.host.shared("sessions", Value::Nil).signal();
        let runtime = ui.runtime.clone();
        let me = Rc::downgrade(self);
        // (Runs at once: the chats read before the first listing lands.)
        let chats = ui.runtime.effect(move || {
            sessions.with(|_| ());
            if let Some(b) = me.upgrade() {
                runtime.untracked(|| b.droid_chats());
            }
        });
        let active = ui.observe_window_active();
        let mut was = active.with_untracked(|a| *a);
        let runtime_front = ui.runtime.clone();
        let me = Rc::downgrade(self);
        let front = ui.runtime.effect(move || {
            let now = active.get();
            if now && !was && let Some(b) = me.upgrade() {
                b.droid_list();
            }
            // (A roster's unread marks: an agent is seen only at the front.)
            if let Some(b) = me.upgrade() {
                runtime_front.untracked(|| b.droid_roster_focused(now));
            }
            was = now;
        });
        let mut d = self.droid.borrow_mut();
        if !d.held() {
            return;
        }
        d.following = vec![chats, front];
    }

    /// The window's chats read again: published when a row may have moved.
    fn droid_chats(self: &Rc<Self>) {
        let moved = crate::sessions::with_chats(|here, chats| self.droid.borrow_mut().chats_read(here, chats));
        // (A roster's lead chat, and who waits on you.)
        let asking = self.droid_roster_chats();
        if moved || asking {
            self.droid_publish();
        }
    }

    /// The workstreams read every `REFRESH` while a page shows them, every
    /// `PACE` while a roster does (`pace`; one loop a window, ending once
    /// nothing holds them).
    fn droid_refresh(self: &Rc<Self>) {
        if std::mem::replace(&mut self.droid.borrow_mut().refreshing, true) {
            return;
        }
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            loop {
                let Some(pace) = me.upgrade().map(|b| b.droid.borrow().pace()) else { return };
                zgx::timer::sleep(pace).await;
                let Some(b) = me.upgrade() else { return };
                {
                    let mut d = b.droid.borrow_mut();
                    if !d.held() {
                        d.refreshing = false;
                        return;
                    }
                }
                b.droid_list();
            }
        });
    }

    /// The broadcast watch started, unless it's held or on its way.
    fn droid_start(self: &Rc<Self>) {
        {
            let mut d = self.droid.borrow_mut();
            if d.watch.is_some() || d.starting || !d.held() {
                return;
            }
            d.starting = true;
        }
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let rpc = crate::engine::get().connection(Duration::from_secs(5)).await;
            let Some(b) = me.upgrade() else { return };
            b.droid.borrow_mut().starting = false;
            let Some(rpc) = rpc else { return b.droid_ended("no engine") };
            if !b.droid.borrow().held() {
                return;
            }
            let (heard, ended) = (me.clone(), me.clone());
            let watch = rpc.watch_ending(
                WORKING_STATES,
                json!({}),
                move |broadcast| {
                    if let Some(b) = heard.upgrade() {
                        b.droid_heard(&broadcast);
                    }
                },
                move |why| {
                    if let Some(b) = ended.upgrade() {
                        b.droid_ended(&why);
                    }
                },
            );
            b.droid.borrow_mut().watch = Some(watch);
        });
    }

    /// The workstreams read again, then published: one read on its way at
    /// a time, and at most one more wanted after it. A read that failed, or
    /// had no answer within `READ_BOUND` (deviation 130), keeps what was
    /// last listed (with nothing listed, the page shows what the chats alone
    /// give); the next is the next `REFRESH`'s, as the GPUI section's.
    pub(super) fn droid_list(self: &Rc<Self>) {
        let Some(ticket) = self.droid.borrow_mut().read_wanted() else { return };
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let answer = call(WORKSTREAMS, json!({})).await;
            if let Some(b) = me.upgrade() {
                b.droid_listed(ticket, answer);
            }
        });
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            zgx::timer::sleep(READ_BOUND).await;
            if let Some(b) = me.upgrade() {
                b.droid_listed(ticket, Err(format!("Droid's daemon did not answer {WORKSTREAMS} within {} s", READ_BOUND.as_secs())));
            }
        });
    }

    /// Try `ticket` of the workstreams' read landed (its answer, or the
    /// bound passing, whichever is first; the other is then stale).
    fn droid_listed(self: &Rc<Self>, ticket: u64, answer: Result<Json, String>) {
        let why = answer.as_ref().err().cloned();
        let landed = self.droid.borrow_mut().read_answered(ticket, answer.ok());
        let Landed::Done { again } = landed else { return };
        if let Some(why) = why {
            eprintln!("zeron-zgx: plugins: the workstreams weren't read: {why}");
        }
        // (The chats as they are now, with the listing: a lead's chat can
        // get its session without the window's `sessions` moving, and its
        // row would be listed twice, by session and by chat.)
        crate::sessions::with_chats(|here, chats| self.droid.borrow_mut().chats_read(here, chats));
        self.droid_roster_chats();
        self.droid_publish();
        // (The Ledger's and the Shared files tabs' folders, as the listing
        // leaves them.)
        self.droid_progress_listed();
        let starts = self.droid.borrow_mut().read_tasks();
        self.droid_folders_start(starts);
        self.droid_files_listed();
        if again {
            self.droid_list();
        }
    }

    fn droid_heard(self: &Rc<Self>, broadcast: &Json) {
        let heard = {
            let mut d = self.droid.borrow_mut();
            d.retry.heard();
            d.heard(broadcast)
        };
        match heard {
            Heard::Same => {}
            Heard::Moved => self.droid_publish(),
            Heard::Unlisted => self.droid_list(),
        }
    }

    /// The watch ended of itself (Droid's daemon or the engine gone): what it
    /// said is stale, and it's started again after its wait.
    fn droid_ended(self: &Rc<Self>, why: &str) {
        let wait = {
            let mut d = self.droid.borrow_mut();
            d.watch = None;
            if !d.held() {
                return;
            }
            d.stale();
            d.retry.ended()
        };
        self.droid_publish();
        eprintln!("zeron-zgx: plugins: Droid's working states ended ({why}); again in {}s", wait.as_secs());
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            zgx::timer::sleep(wait).await;
            if let Some(b) = me.upgrade() {
                b.droid_start();
                b.droid_list();
            }
        });
    }

    /// What the window holds, to each plugin that shows it and may.
    pub(super) fn droid_publish(&self) {
        let to_load = publish(&self.host, &self.droid, |p| self.item(p).is_some_and(|i| i.may("droid")));
        for (key, file) in to_load {
            let me = Rc::downgrade(&self.me());
            self.tasks.spawn(async move {
                let outcome = load_picture(file.clone()).await;
                let Some(b) = me.upgrade() else { return };
                let republish = {
                    let mut d = b.droid.borrow_mut();
                    picture_loaded(&b.host, &mut d.lent_images, &key, &file, outcome)
                };
                if republish {
                    b.droid_publish();
                }
            });
        }
    }
}

/// Core of `Bridge::droid_publish`: updates the host's Droid shared values
/// and each showing plugin's `plugin.<id>.droid`, returning any newly opened
/// shared pictures for the caller to decode off-thread.
pub(super) fn publish<W, E>(
    host: &ScriptHost,
    droid: &RefCell<super::Proxy<Shared, W, E>>,
    may: impl Fn(&str) -> bool,
) -> Vec<(String, String)> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    // (The Ledger's reports read since, parsed once a version; the
    // rosters' unread marks brought up to date.)
    droid.borrow_mut().sync_progress();
    let (_, teams) = droid.borrow_mut().roster_settle_teams(now_ms);
    // (The lead's agent tool rows name agents as the roster does.)
    crate::droid_agent_group::set_peers(droid.borrow().peers());
    // (The message box's words in a lead's chat: H4.)
    let leads = droid.borrow().lead_chats();
    host.shared(LEADS, json_value(&json!([]))).set(json_value(&json!(leads)));
    // (A launching lead's message box holds its Send: hook C1.)
    let launches = droid.borrow().launches.published();
    host.shared(LAUNCHES, json_value(&json!({}))).set(json_value(&launches));
    // (A mission chat's message box holds its Send: `dYd`.)
    let mission_sessions = droid.borrow().mission_sessions(now_ms);
    let locks = droid.borrow().mission_locks_with(&mission_sessions);
    host.shared(super::mission_bridge::LOCKS, json_value(&json!({}))).set(json_value(&json!(locks)));
    let spaces = droid.borrow().lead_spaces();
    host.shared(SPACES, json_value(&json!({}))).set(json_value(&spaces));
    let (value, to, to_load): (Option<Value>, Vec<Shared>, Vec<(String, String)>) = {
        let mut d = droid.borrow_mut();
        let to: Vec<Shared> = d
            .showing()
            .into_iter()
            .filter(|p| may(p))
            .filter_map(|p| d.shared.get(p).cloned())
            .collect();
        if to.is_empty() {
            (None, to, Vec::new())
        } else {
            let mut published = d.published_with(now_ms, launches, Some(&teams), &mission_sessions);
            let to_load = host_pictures(host, &mut d.lent_images, &mut published);
            (Some(json_value(&published)), to, to_load)
        }
    };
    // (Set with no borrow held: the plugins' effects run at once.)
    if let Some(value) = value {
        for shared in to {
            shared.set(value.clone());
        }
    }
    to_load
}

/// Result of reading and decoding a shared picture off the UI thread.
pub(super) enum PictureOutcome {
    Ready(Arc<zgx::image::ImageData>),
    ReadFailed(String),
    DecodeFailed(String),
}

/// Reads and decodes `file` off the UI thread.
pub(super) async fn load_picture(file: String) -> PictureOutcome {
    super::files_transfers_bridge::off_thread(move || match std::fs::read(&file) {
        Err(e) => PictureOutcome::ReadFailed(e.to_string()),
        Ok(bytes) => match zgx_gpu::assets::decode_image(&bytes) {
            Ok(image) => PictureOutcome::Ready(image),
            Err(e) => PictureOutcome::DecodeFailed(e.to_string()),
        },
    })
    .await
    .unwrap_or_else(|| PictureOutcome::ReadFailed("worker exited".into()))
}

/// Applies an off-thread picture load result on the UI thread. Returns `true`
/// when the picture became `Ready` and callers should re-publish.
pub(super) fn picture_loaded(
    host: &ScriptHost,
    lent_images: &mut HashMap<String, PictureState>,
    key: &str,
    file: &str,
    outcome: PictureOutcome,
) -> bool {
    thread_local! {
        static LOGGED: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    }
    if lent_images.get(key) != Some(&PictureState::Loading) {
        return false;
    }
    match outcome {
        PictureOutcome::Ready(image) => {
            host.image(key, Some(image));
            lent_images.insert(key.to_string(), PictureState::Ready);
            true
        }
        PictureOutcome::ReadFailed(e) => {
            lent_images.remove(key);
            if LOGGED.with_borrow_mut(|logged| logged.insert(key.to_string())) {
                eprintln!("zeron-zgx: plugins: shared picture {file}: read failed: {e}");
            }
            false
        }
        PictureOutcome::DecodeFailed(e) => {
            lent_images.insert(key.to_string(), PictureState::Failed);
            if LOGGED.with_borrow_mut(|logged| logged.insert(key.to_string())) {
                eprintln!("zeron-zgx: plugins: shared picture {file}: decode failed: {e}");
            }
            false
        }
    }
}

/// An open shared file that is a picture, as a plugin may show it (B16c):
/// its bytes, kept as a file by the proxy (files.rs `shown_file`), decoded
/// off-thread once and lent as the host's image (`host:<key>`; a plugin's own
/// images come only from its folder). `doc.image` names it once ready; a
/// picture that is still loading or won't decode has none (Factory's `Foc`
/// falls back to "Could not show this file"). Pictures no longer open in any
/// tab are evicted from `host` and `lent_images`. Returns `(key, file)` pairs
/// newly marked `Loading` for the caller to decode off-thread.
pub(super) fn host_pictures(host: &ScriptHost, lent_images: &mut HashMap<String, PictureState>, published: &mut Json) -> Vec<(String, String)> {
    let mut open = HashSet::new();
    let mut to_load = Vec::new();
    if let Some(files) = published.get_mut("files").and_then(Json::as_object_mut) {
        for tab in files.values_mut() {
            // (`get_mut`: indexing would make an `open` where none is.)
            let Some(doc) = tab.get_mut("open").and_then(|o| o.get_mut("doc")).filter(|d| d.is_object()) else { continue };
            let picture = doc["content_type"].as_str().is_some_and(|t| t.starts_with("image/"));
            let Some(file) = doc["file"].as_str().filter(|_| picture).map(str::to_owned) else { continue };
            let key = format!("droid-file-{}", std::path::Path::new(&file).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default());
            open.insert(key.clone());
            match lent_images.get(&key).copied() {
                Some(PictureState::Ready) => {
                    doc["image"] = json!(format!("host:{key}"));
                }
                Some(PictureState::Loading | PictureState::Failed) => {}
                None => {
                    lent_images.insert(key.clone(), PictureState::Loading);
                    to_load.push((key, file));
                }
            }
        }
    }
    lent_images.retain(|key, _| {
        if open.contains(key) {
            return true;
        }
        host.image(key, None);
        false
    });
    to_load
}
