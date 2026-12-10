//! The window's side of a mission (Droid 1.0; mission.rs decides, and
//! mission_watch.rs keeps, what's shown): a plugin showing a piece of an
//! orchestrator's mission or no longer (`droid_watch_mission { chat, on }`),
//! the `WatchMission` it spawns and tries again, what's published
//! (`mission = { [chat] = … }`), the message box's lock it sets for the
//! window (`chat.droid_locks`, read by ui/screens/chat/droid_words.luau),
//! and what a plugin asks of a mission through `droid_call`:
//!
//! - `mission_settings { chat, patch }`: this mission's models and the
//!   Experimental skip switches (`MissionCommand::Settings`, only the
//!   fields given: Factory's `F`/`j` R:868040-868135 and the TUI's Models
//!   view, which writes `update_session_settings { missionSettings }`);
//! - `mission_pause { chat }`: Factory's Pause, `interruptSession(root)`
//!   (`t2` R:905712), the chat's own interrupt (`QueueCommand`);
//! - `mission_resume { chat }`: Factory's Resume, `addUserMessage(root,
//!   "[resume the mission]")` (`vPo` R:856401), "resuming" until the newest
//!   log entry changes (`_Vd` R:856397);
//! - `mission_worker_open { chat, worker }`: a worker or validator opened
//!   (Factory's `xve`, `?worker=` R:909109): its chat under the
//!   orchestrator's, made by the engine when it has none (`OpenDroidChild`
//!   kind "worker", titled "Worker #3: Retry backoff" as GPUI's
//!   `show_mission_worker`), its unread mark cleared (`PHo`); `{ chat }`.

use std::collections::{HashMap, HashSet};
use std::rc::{Rc, Weak};
use std::time::Duration;

use serde_json::{Map, Value as Json, json};
use zeron_proto::mission::{MissionCommand, MissionModelSettings};
use zgx_script::Value;

use super::super::{Bridge, call, json_value, value_json};
use super::mission_watch::{Try, Watches};
use super::{Asked, Proxy};

/// The engine's calls.
pub const WATCH: &str = "WatchMission";
const COMMAND: &str = "MissionCommand";

/// The window's message-box locks (`{ [chat] = words }`).
const LOCKS: &str = "chat.droid_locks";

/// Factory's resume prompt (`vPo`, `zxd` R:738277).
pub const RESUME_PROMPT: &str = "[resume the mission]";

/// The ops a plugin asks of a mission.
pub const OPS: &[&str] = &["mission_settings", "mission_pause", "mission_resume", "mission_worker_open", "mission_entry"];

/// What a plugin asked of a mission.
#[derive(Debug, PartialEq)]
pub enum Op {
    Settings { chat: String, settings: MissionModelSettings },
    Pause { chat: String },
    Resume { chat: String },
    WorkerOpen { chat: String, worker: String },
    /// Entering Mission mode in `cwd`: its readiness gate (`{ gate? }`),
    /// the warning acknowledged first with `acknowledge` (Factory's
    /// `YHd`, `acknowledgeWarning` R:851742).
    Entry { cwd: String, acknowledge: bool },
}

/// `op` as asked, or why it can't be.
pub fn ask(op: &str, asked: &Json) -> Result<Asked, String> {
    if op == "mission_entry" {
        let cwd = asked["cwd"].as_str().map(str::trim).filter(|c| !c.is_empty()).ok_or("Which folder?")?.to_string();
        return Ok(Asked::Mission(Op::Entry { cwd, acknowledge: asked["acknowledge"].as_bool() == Some(true) }));
    }
    let chat = asked["chat"].as_str().map(str::trim).filter(|c| !c.is_empty()).map(str::to_string).ok_or("Which mission?")?;
    Ok(Asked::Mission(match op {
        "mission_settings" => Op::Settings { chat, settings: settings_patch(&asked["patch"])? },
        "mission_pause" => Op::Pause { chat },
        "mission_worker_open" => Op::WorkerOpen {
            chat,
            worker: asked["worker"].as_str().map(str::trim).filter(|w| !w.is_empty()).ok_or("Which worker?")?.to_string(),
        },
        _ => Op::Resume { chat },
    }))
}

/// A Model rows' or skip switch's change as `missionSettings`: only the
/// fields it names (an empty string unsets nothing: it is left out).
pub fn settings_patch(patch: &Json) -> Result<MissionModelSettings, String> {
    let text = |k: &str| patch[k].as_str().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    let s = MissionModelSettings {
        worker_model: text("worker_model"),
        worker_reasoning_effort: text("worker_effort"),
        validation_worker_model: text("validator_model"),
        validation_worker_reasoning_effort: text("validator_effort"),
        skip_scrutiny: patch["skip_scrutiny"].as_bool(),
        skip_user_testing: patch["skip_user_testing"].as_bool(),
    };
    if s == MissionModelSettings::default() {
        return Err("Nothing to change".into());
    }
    Ok(s)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl<S, W, E> Proxy<S, W, E> {
    /// Orchestrator chat `chat`'s session.
    fn mission_root(&self, chat: &str) -> Option<String> {
        self.chats.iter().find(|c| c.id == chat).and_then(|c| c.session.clone())
    }

    /// The window's chats of orchestrator `chat`'s workers, with their
    /// sessions.
    fn worker_chats(&self, chat: &str) -> Vec<(String, String)> {
        self.chats.iter().filter(|c| c.worker && c.parent.as_deref() == Some(chat)).filter_map(|c| Some((c.id.clone(), c.session.clone()?))).collect()
    }

    /// `mission`: each shown mission (mission_watch.rs `published`).
    pub fn missions_published(&self, now_ms: i64) -> Map<String, Json> {
        self.missions.published(|c| self.mission_root(c), now_ms)
    }

    /// The window's `chat.droid_locks`.
    pub fn mission_locks(&self, now_ms: i64) -> HashMap<String, String> {
        self.missions.locks(|c| self.mission_root(c), |c| self.worker_chats(c), now_ms)
    }

    /// Worker `worker` of orchestrator chat `chat`'s mission opened:
    /// `OpenDroidChild`'s params (the orchestrator's chat the parent;
    /// another device's names it, as `roster_opening`), titled as the
    /// mission names it; its unread mark cleared. Only a session the
    /// mission lists opens.
    pub fn mission_worker_opening(&mut self, chat: &str, worker: &str) -> Result<Json, String> {
        let root = self.mission_root(chat);
        let snapshot = self.missions.snapshot(chat).ok_or("The mission isn't shown")?;
        let session = super::mission::sessions(snapshot, root.as_deref(), now_ms()).into_iter().find(|s| s.session == worker).ok_or("not listed")?;
        let mut params = json!({
            "parentChatId": chat,
            "sessionId": worker,
            "kind": "worker",
            "title": super::mission::chat_title(&session),
        });
        if let Some(c) = self.chats.iter().find(|c| c.id == chat)
            && self.here.as_deref() != Some(c.device.as_str())
        {
            params["targetDeviceId"] = json!(c.device);
        }
        self.missions.read(worker);
        Ok(params)
    }

    /// Worker sessions whose chat is on show (a completion they get isn't
    /// unread; Factory's `PHo` with the window at the front).
    fn workers_on_show(&self) -> HashSet<String> {
        if !self.roster.focused {
            return HashSet::new();
        }
        self.chats.iter().filter(|c| c.worker && self.sessions.shown(&c.id)).filter_map(|c| c.session.clone()).collect()
    }
}

impl Bridge {
    /// Plugin `plugin` showing orchestrator chat `chat`'s mission (`{ chat,
    /// on }`), or no longer.
    pub(super) fn droid_watch_mission(self: &Rc<Self>, plugin: &str, asked: &Value) {
        let asked = value_json(asked);
        let (Some(chat), on) = (asked["chat"].as_str().filter(|c| !c.is_empty()), asked["on"].as_bool() == Some(true)) else {
            return;
        };
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_mission without \"droid\"");
        }
        let watches = self.droid.borrow_mut().missions.show(plugin, chat, on);
        self.droid_mission_watches(watches);
        // (Its chats: the orchestrator's session, its workers' chats.)
        self.droid_missions_follow();
        // (Told from the plugin's script: published after it.)
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            if let Some(b) = me.upgrade() {
                b.droid_publish();
            }
        });
    }

    fn droid_mission_watches(self: &Rc<Self>, watches: Watches<crate::engine::rpc::Watch>) {
        let Watches { tries, let_go } = watches;
        drop(let_go);
        for t in tries {
            self.droid_mission_start(t);
        }
    }

    fn droid_mission_start(self: &Rc<Self>, t: Try) {
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let rpc = crate::engine::get().connection(Duration::from_secs(5)).await;
            let Some(b) = me.upgrade() else { return };
            let Some(rpc) = rpc else { return b.droid_mission_ended(&t.chat, t.ticket, "no engine") };
            let (heard, ended) = (me.clone(), me.clone());
            let (chat, chat_ended, ticket) = (t.chat.clone(), t.chat.clone(), t.ticket);
            let watch = rpc.watch_ending(
                WATCH,
                t.params(),
                move |frame| {
                    if let Some(b) = heard.upgrade() {
                        b.droid_mission_heard(&chat, ticket, &frame);
                    }
                },
                move |why| {
                    if let Some(b) = ended.upgrade() {
                        b.droid_mission_ended(&chat_ended, ticket, &why);
                    }
                },
            );
            let unwanted = b.droid.borrow_mut().missions.started(&t.chat, t.ticket, watch);
            drop(unwanted);
        });
    }

    fn droid_mission_heard(self: &Rc<Self>, chat: &str, ticket: u64, frame: &Json) {
        let moved = {
            let mut d = self.droid.borrow_mut();
            let on_show = d.workers_on_show();
            d.missions.heard(chat, ticket, frame, |w| on_show.contains(w))
        };
        if moved {
            self.droid_publish();
        }
    }

    pub(super) fn droid_missions_reconnect(self: &Rc<Self>) {
        let watches = self.droid.borrow_mut().missions.reconnect();
        self.droid_mission_watches(watches);
    }

    fn droid_mission_ended(self: &Rc<Self>, chat: &str, ticket: u64, why: &str) {
        let (wait, ended) = self.droid.borrow_mut().missions.ended(chat, ticket);
        drop(ended);
        let Some(wait) = wait else { return };
        eprintln!("zeron-zgx: plugins: the mission's WatchMission on chat {chat} ended ({why}); again in {}s", wait.as_secs());
        let (me, chat) = (Rc::downgrade(self), chat.to_string());
        self.tasks.spawn(async move {
            zgx::timer::sleep(wait).await;
            let Some(b) = me.upgrade() else { return };
            let next = b.droid.borrow_mut().missions.again(&chat, ticket);
            if let Some(t) = next {
                b.droid_mission_start(t);
            }
        });
    }

    /// The window's `chat.droid_locks`, as the shown missions leave them
    /// (bridge.rs `droid_publish`).
    pub(super) fn droid_mission_locks(&self) {
        let locks = self.droid.borrow().mission_locks(now_ms());
        self.host.shared(LOCKS, json_value(&json!({}))).set(json_value(&json!(locks)));
    }

    /// What a plugin asked of a mission, done.
    pub(super) async fn droid_mission_op(me: Weak<Bridge>, op: Op) -> Result<Json, String> {
        match op {
            Op::Settings { chat, settings } => {
                let command = serde_json::to_value(MissionCommand::Settings { settings }).map_err(|e| e.to_string())?;
                let reply = call(COMMAND, json!({ "chatId": chat, "command": command })).await?;
                if reply["sent"].as_bool() == Some(false) {
                    return Err("The mission's session isn't running here".into());
                }
                Ok(json!({ "ok": true }))
            }
            Op::WorkerOpen { chat, worker } => {
                let params = {
                    let b = me.upgrade().ok_or("This plugin isn't on")?;
                    let params = b.droid.borrow_mut().mission_worker_opening(&chat, &worker)?;
                    b.droid_publish();
                    params
                };
                let opened = call("OpenDroidChild", params).await?;
                Ok(json!({ "chat": opened["id"] }))
            }
            Op::Entry { cwd, acknowledge } => call("MissionEntry", json!({ "cwd": cwd, "acknowledge": acknowledge })).await,
            Op::Pause { chat } => {
                call(super::automations::QUEUE_COMMAND, json!({ "chatId": chat, "command": { "kind": "interrupt" } })).await?;
                Ok(json!({ "ok": true }))
            }
            Op::Resume { chat } => {
                if let Some(b) = me.upgrade() {
                    b.droid.borrow_mut().missions.resume(&chat);
                    b.droid_publish();
                }
                let params = crate::sessions::with_chats(|here, chats| super::spec::session_action(chats, here, &chat, super::spec::message(RESUME_PROMPT)));
                let sent = match params {
                    Some(params) => call(super::spec::DROID_SESSION_ACTION, params).await.map(|_| ()),
                    None => Err("No Droid session".to_string()),
                };
                if let Err(why) = &sent
                    && let Some(b) = me.upgrade()
                {
                    eprintln!("zeron-zgx: plugins: the mission on chat {chat} wasn't resumed: {why}");
                    b.droid.borrow_mut().missions.resume_failed(&chat);
                    b.droid_publish();
                }
                sent.map(|()| json!({ "ok": true }))
            }
        }
    }
}
