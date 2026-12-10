//! The window's side of a plugin's Droid automations (automations.rs), and
//! what every ask a plugin makes (`droid_call`, `droid_rule`) comes to: the
//! one list every plugin and page reads, read again every `REFRESH` while
//! any page shows it, as the window comes to the front, and after each
//! action, as the GPUI store is (crates/ui/src/automations/store.rs) and as
//! Factory's `ZY` refetches (R:729815); the actions; and the chat a prepared
//! run opens in (crates/ui/src/harness/automation_run.rs).

use std::rc::{Rc, Weak};

use serde_json::{Value as Json, json};
use zeron_proto::automation::AutomationRunSpec;
use zgx_script::Value;

use super::super::{Bridge, call, json_value, value_json};
use super::{Answer, Asked, REFRESH, automations};
use automations::{Bound, DROID_SESSION_CWD};

impl Bridge {
    /// What plugin `plugin` asked (`droid_call`), answered: here, by the
    /// engine (shaped), or by the chat it opened. An action reads the
    /// automations again for every page, either way it went.
    pub(super) async fn droid_answer(me: Weak<Bridge>, plugin: String, asked: Value) -> Result<Value, String> {
        let asked = value_json(&asked);
        let item = me.upgrade().and_then(|b| b.item(&plugin));
        let answered = super::call(&asked, |p| item.as_ref().is_some_and(|i| i.may(p)))?;
        {
            let b = me.upgrade().ok_or("This plugin isn't on")?;
            b.droid.borrow().automations.guard(&asked)?;
        }
        let acts = answered.acts();
        // (A pause or resume on its way: its row's dot spins.)
        let pausing = automations::pausing(&asked);
        if let (Some((id, pause)), Some(b)) = (&pausing, me.upgrade()) {
            b.droid.borrow_mut().automations.set_pausing(id, Some(*pause));
            b.droid_publish();
        }
        // (A loop's Pause, Resume or Stop on its way: its row waits, as
        // Factory's `Btu` holds `pendingLoopIds`; loops.rs.)
        let looping = super::loops::busy_of(&asked);
        if let (Some((chat, cron)), Some(b)) = (&looping, me.upgrade()) {
            let moved = b.droid.borrow_mut().sessions.loop_busy(chat, cron, true);
            if moved {
                b.droid_publish();
            }
        }
        let answer = match answered {
            Asked::Local(value) => Ok(value),
            Asked::Listed(asked) => me.upgrade().map(|b| b.droid.borrow().automations.filtered(&asked)).ok_or_else(|| "This plugin isn't on".to_string()),
            Asked::Refresh => Ok(Json::Null),
            Asked::Folder { title } => {
                let dialogs = me.upgrade().map(|b| b.dialogs.clone()).ok_or("This plugin isn't on")?;
                let chosen = dialogs.open_folder(zgx_desktop::FileDialogOptions::new(title)).await.map_err(|e| e.to_string())?;
                Ok(chosen.map(|p| Json::String(p.to_string_lossy().to_string())).unwrap_or(Json::Null))
            }
            Asked::Session { session, title } => open_session(&session, title.as_deref())
                .await
                .map(|chat| json!({ "chat": chat }))
                .map_err(|e| format!("Couldn't open the Droid session: {e}")),
            // (The bare reason: the plugin says it in its words,
            // `workstreams.resume_failed`.)
            Asked::Workstream { id } => {
                let opening = me.upgrade().ok_or("This plugin isn't on")?.droid.borrow().opening(&id)?;
                match opening {
                    super::Opening::Held(chat) => Ok(json!({ "chat": chat })),
                    super::Opening::Resume { session, cwd, title } => resume(Bound::Lead, &session, &cwd, title.as_deref()).await.map(|chat| json!({ "chat": chat })),
                }
            }
            // A roster's agent (roster_bridge.rs).
            Asked::RosterOpen { workstream, session } => Bridge::droid_roster_open(me.clone(), workstream, session).await,
            // A doc request cleared from the lead's card (agent_requests_bridge.rs).
            Asked::Attention { workstream, clear } => Bridge::droid_attention_clear(me.clone(), workstream, clear).await,
            // A Tasks tab's view (tasks.rs).
            Asked::TasksView { workstream, view } => {
                let b = me.upgrade().ok_or("This plugin isn't on")?;
                b.droid.borrow_mut().tasks.set(&workstream, &view)?;
                b.droid_publish();
                Ok(Json::Null)
            }
            Asked::Engine { method, params, answer } => {
                let reply = call(method, params).await;
                match answer {
                    Answer::Workstreams => {
                        let b = me.upgrade().ok_or("This plugin isn't on")?;
                        let rows = b.droid.borrow().rows_of(&reply?);
                        Ok(rows)
                    }
                    Answer::History(id) => {
                        let at = me.upgrade().and_then(|b| {
                            let d = b.droid.borrow();
                            d.automations.listing(&id).and_then(|l| l.last_run_at.clone())
                        });
                        reply.and_then(|r| automations::history(r, at.as_deref(), chrono::Utc::now()))
                    }
                    Answer::Events(page) => reply.and_then(|r| automations::events(r, page)),
                    Answer::Visual => reply.map(automations::visual),
                    Answer::Search => reply.map(|hits| crate::sessions::with_chats(|here, chats| super::session_search::rows(&hits, chats, here))),
                    Answer::Done { failed } => reply.map(|_| Json::Null).map_err(|e| match failed {
                        Some(failed) => format!("{failed}: {e}"),
                        None => e,
                    }),
                }
            }
            Asked::Open { method, params, failed } => open(method, params).await.map(|chat| json!({ "chat": chat })).map_err(|e| format!("{failed}: {e}")),
            // Daemon: a review's (spec_bridge.rs).
            Asked::Review(op) => Bridge::droid_review(me.clone(), op).await,
            // Daemon: a chat's session actions (session_actions_bridge.rs).
            Asked::SessionOp(op) => Bridge::droid_session_op(op).await,
            // A workstream's Shared files tab (files_bridge.rs).
            Asked::Files(op) => me.upgrade().ok_or("This plugin isn't on")?.droid_files_op(op),
            Asked::Transfer(ask) => me.upgrade().ok_or("This plugin isn't on")?.droid_transfer(ask),
            // Daemon: New Workstream (new_workstream_bridge.rs).
            Asked::NewWorkstream(op) => Bridge::droid_new_workstream(me.clone(), op).await,
            Asked::WorkstreamSettings(op) => Bridge::droid_workstream_settings(me.clone(), op).await,
            Asked::SessionDefaults(op) => Bridge::droid_session_defaults(op).await,
            Asked::CustomModels(op) => Bridge::droid_custom_models(op).await,
            Asked::Worktrees(op) => Bridge::droid_worktrees(op).await,
            Asked::ModeDefaults(op) => Bridge::droid_mode_defaults(op).await,
            // Daemon: a mission's (mission_bridge.rs).
            Asked::Mission(op) => Bridge::droid_mission_op(me.clone(), op).await,
            // The Missions page's row (missions_page_bridge.rs).
            Asked::MissionsPage(op) => Bridge::droid_missions_op(me.clone(), op).await,
        };
        if let Some(b) = me.upgrade() {
            if let Some((id, _)) = &pausing {
                b.droid.borrow_mut().automations.set_pausing(id, None);
                b.droid_publish();
            }
            if let Some((chat, cron)) = &looping {
                let moved = b.droid.borrow_mut().sessions.loop_busy(chat, cron, false);
                if moved {
                    b.droid_publish();
                }
            }
            if acts {
                b.droid_automations_list();
            }
        }
        answer.map(|v| json_value(&v))
    }

    /// A rule a form asks as it types (`droid_rule`), answered now with no
    /// engine call; `{ error }` for an ask that isn't one, or not allowed.
    pub(super) fn droid_rule(me: &Weak<Bridge>, plugin: &str, asked: &Value) -> Value {
        let item = me.upgrade().and_then(|b| b.item(plugin));
        let answer = match super::call(&value_json(asked), |p| item.as_ref().is_some_and(|i| i.may(p))) {
            Ok(Asked::Local(value)) => value,
            Ok(Asked::Listed(asked)) => match me.upgrade() {
                Some(b) => b.droid.borrow().automations.filtered(&asked),
                None => json!({ "error": "This plugin isn't on" }),
            },
            Ok(_) => json!({ "error": "Not a rule: ask it with droid_call" }),
            Err(why) => json!({ "error": why }),
        };
        json_value(&answer)
    }

    /// A plugin's page showing the automations, or gone: the window's
    /// re-read and what it follows held while any shows them, let go when
    /// none does. Each showing gets what the window holds at once and reads
    /// them again behind it: Factory's query with no `staleTime` draws its
    /// cached data and refetches on mount (`kun`, R:729148; the GPUI
    /// store's `global`, "each surface reads it as it opens"). Publishing
    /// reaches only the plugins showing them, so without this a page shown
    /// again kept what it held when it went (nothing, if the first read
    /// landed after it went) until the next read answered.
    pub(super) fn droid_watch_automations(self: &Rc<Self>, plugin: &str, on: bool) {
        if on && !self.item(plugin).is_some_and(|i| i.may("droid")) {
            return eprintln!("zeron-zgx: plugins: {plugin}: droid_watch_automations without \"droid\"");
        }
        let (first, let_go) = {
            let mut d = self.droid.borrow_mut();
            let a = &mut d.automations;
            let was = a.watching.is_empty();
            if on {
                a.watching.insert(plugin.to_string());
            } else {
                a.watching.remove(plugin);
            }
            if a.watching.is_empty() { (false, std::mem::take(&mut a.following)) } else { (was, Vec::new()) }
        };
        // (Dropped with no borrow held.)
        drop(let_go);
        if first {
            self.droid_automations_follow();
            self.droid_automations_refresh();
        }
        if on {
            // (Told from the plugin's script: published after it.)
            let me = Rc::downgrade(self);
            self.tasks.spawn(async move {
                if let Some(b) = me.upgrade() {
                    b.droid_publish();
                }
            });
            self.droid_automations_list();
        }
    }

    /// While a page shows the automations: the window coming back to the
    /// front reads them again (Factory's `refetchOnWindowFocus`, R:729148;
    /// the GPUI app's `harness_refocus`).
    fn droid_automations_follow(self: &Rc<Self>) {
        let Some(ui) = self.ui.upgrade() else { return };
        let active = ui.observe_window_active();
        let mut was = active.with_untracked(|a| *a);
        let me = Rc::downgrade(self);
        let front = ui.runtime.effect(move || {
            let now = active.get();
            if now && !was && let Some(b) = me.upgrade() {
                b.droid_automations_list();
            }
            was = now;
        });
        let mut d = self.droid.borrow_mut();
        if d.automations.watching.is_empty() {
            return;
        }
        d.automations.following = vec![front];
    }

    /// The automations read every `REFRESH` while a page shows them (one
    /// loop a window, ending once none does), as the GPUI pane polls.
    fn droid_automations_refresh(self: &Rc<Self>) {
        if std::mem::replace(&mut self.droid.borrow_mut().automations.refreshing, true) {
            return;
        }
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            loop {
                zgx::timer::sleep(REFRESH).await;
                let Some(b) = me.upgrade() else { return };
                {
                    let mut d = b.droid.borrow_mut();
                    if d.automations.watching.is_empty() {
                        d.automations.refreshing = false;
                        return;
                    }
                }
                b.droid_automations_list();
            }
        });
    }

    /// This device's automations read again (`ListAutomations`, no
    /// `targetDeviceId`: deviation 69), then published to every plugin that
    /// shows them: one read on its way at a time, at most one more wanted
    /// after it; none while no page shows them (the next showing reads).
    pub(super) fn droid_automations_list(self: &Rc<Self>) {
        let ticket = {
            let mut d = self.droid.borrow_mut();
            if d.automations.watching.is_empty() {
                return;
            }
            match d.automations.read_wanted() {
                Some(ticket) => ticket,
                None => return,
            }
        };
        self.droid_automations_try(ticket);
    }

    /// One try (`ticket`) of the read: its answer, or a failure once
    /// `READ_BOUND` passes with none, whichever lands first; the other is
    /// then stale.
    fn droid_automations_try(self: &Rc<Self>, ticket: u64) {
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            let answer = call(automations::LIST, json!({})).await;
            if let Some(b) = me.upgrade() {
                b.droid_automations_landed(ticket, answer);
            }
        });
        let me = Rc::downgrade(self);
        self.tasks.spawn(async move {
            zgx::timer::sleep(automations::READ_BOUND).await;
            if let Some(b) = me.upgrade() {
                let why = format!("Droid's daemon did not answer {} within {} s", automations::LIST, automations::READ_BOUND.as_secs());
                b.droid_automations_landed(ticket, Err(why));
            }
        });
    }

    /// Try `ticket` landed: tried again after a while, or published (and
    /// read once more if something moved meanwhile).
    fn droid_automations_landed(self: &Rc<Self>, ticket: u64, answer: Result<Json, String>) {
        let why = answer.as_ref().err().cloned();
        let landed = self.droid.borrow_mut().automations.read_answered(ticket, answer);
        match landed {
            automations::Landed::Stale => {}
            automations::Landed::Retry { ticket, after } => {
                eprintln!("zeron-zgx: plugins: the automations weren't read ({}); again in {} ms", why.as_deref().unwrap_or("an answer that doesn't read"), after.as_millis());
                let me = Rc::downgrade(self);
                self.tasks.spawn(async move {
                    zgx::timer::sleep(after).await;
                    if let Some(b) = me.upgrade() {
                        b.droid_automations_try(ticket);
                    }
                });
            }
            automations::Landed::Done { again } => {
                if let Some(why) = why {
                    eprintln!("zeron-zgx: plugins: the automations weren't read: {why}");
                }
                self.droid_publish();
                if again {
                    self.droid_automations_list();
                }
            }
        }
    }
}

/// What a `PrepareAutomation*` call prepares (`method`), opened as a chat on
/// this device, as `automation_run.rs` `open_spec` opens it: its id.
async fn open(method: &str, params: Json) -> Result<String, String> {
    let spec: AutomationRunSpec = serde_json::from_value(call(method, params).await?).map_err(|e| e.to_string())?;
    let host = crate::sessions::with_chats(|here, _| here.map(str::to_string)).ok_or_else(|| "offline".to_string())?;
    let chat = crate::sessions::new_id();
    for (method, params) in automations::open_calls(&spec, &host, &chat, &crate::sessions::new_id()) {
        call(method, params).await?;
    }
    Ok(chat)
}

/// Active chat on `here` holding Droid session `session`, skipping archived
/// chats so automation clicks never route into an archived duplicate.
fn held_session_chat(chats: &Json, here: Option<&str>, session: &str) -> Option<String> {
    chats
        .as_array()
        .into_iter()
        .flatten()
        .find(|c| {
            c["harnessSessionId"].as_str() == Some(session)
                && c["deviceId"].as_str() == here
                && c["archived"].as_bool() != Some(true)
        })
        .and_then(|c| c["id"].as_str().map(str::to_string))
}

/// Droid session `session` opened as a chat on this device, as the GPUI
/// shell opens a run's (`open_droid_search_hit`, the page's
/// `AutomationsPageEvent::OpenSession`): the chat that holds it, else a new
/// Droid chat in the session's folder (in the project whose space is that
/// folder, on this device, if one is), bound to the session and named
/// `title`. Its id.
async fn open_session(session: &str, title: Option<&str>) -> Result<String, String> {
    let (here, held) = crate::sessions::with_chats(|here, chats| (here.map(str::to_string), held_session_chat(chats, here, session)));
    if let Some(chat) = held {
        return Ok(chat);
    }
    let here = here.ok_or_else(|| "offline".to_string())?;
    let cwd = call(DROID_SESSION_CWD, json!({ "sessionId": session }))
        .await
        .ok()
        .and_then(|v| v["cwd"].as_str().map(str::to_string))
        .unwrap_or_default();
    let space = space_at(&cwd, &here);
    let chat = crate::sessions::new_id();
    for (method, params) in automations::session_calls(Bound::Run, session, title, &cwd, &chat, &here, space.as_deref()) {
        call(method, params).await?;
    }
    Ok(chat)
}

/// Workstream lead `session` (or a 1.0 mission's orchestrator, `bound`),
/// which no chat holds, resumed into a new chat on this device, as the GPUI
/// shell's `resume_mission` (shell.rs 12780-12885): a Droid chat that is a
/// Missions 2.0 lead (or in Mission mode), in the listing's
/// folder `cwd` (in the project whose space is that folder, on this device,
/// if one is), resumed on the session, named `title`. A failed make or
/// resume fails it; a failed rename is let go, as there. Its id.
pub(super) async fn resume(bound: Bound, session: &str, cwd: &str, title: Option<&str>) -> Result<String, String> {
    let here = crate::sessions::with_chats(|here, _| here.map(str::to_string)).ok_or_else(|| "offline".to_string())?;
    let space = space_at(cwd, &here);
    let chat = crate::sessions::new_id();
    for (method, params) in automations::session_calls(bound, session, title, cwd, &chat, &here, space.as_deref()) {
        let renaming = params["op"] == "renameChat";
        match call(method, params).await {
            Err(why) if renaming => eprintln!("zeron-zgx: plugins: a resumed lead's chat wasn't renamed: {why}"),
            done => {
                done?;
            }
        }
    }
    Ok(chat)
}

/// This device's space (a project's folder) at `cwd`, as the GPUI shell
/// matches it: the same path, any case, without a trailing separator.
fn space_at(cwd: &str, here: &str) -> Option<String> {
    let wanted = cwd.trim_end_matches(['/', '\\']).to_lowercase();
    crate::sessions::with_spaces(|spaces| {
        spaces
            .as_array()
            .into_iter()
            .flatten()
            .filter(|s| s["deviceId"].as_str() == Some(here))
            .find(|s| s["path"].as_str().is_some_and(|p| p.trim_end_matches(['/', '\\']).to_lowercase() == wanted))
            .and_then(|s| s["id"].as_str().map(str::to_string))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn held_session_chat_skips_archived_chats_and_selects_active_ones() {
        let only_archived = json!([
            { "id": "c-old", "deviceId": "d", "harnessSessionId": "s1", "archived": true },
            { "id": "c-far", "deviceId": "other", "harnessSessionId": "s1", "archived": false },
        ]);
        assert_eq!(held_session_chat(&only_archived, Some("d"), "s1"), None);

        let archived_before_active = json!([
            { "id": "c-old", "deviceId": "d", "harnessSessionId": "s1", "archived": true },
            { "id": "c-active", "deviceId": "d", "harnessSessionId": "s1", "archived": false },
        ]);
        assert_eq!(held_session_chat(&archived_before_active, Some("d"), "s1").as_deref(), Some("c-active"));
    }
}
