//! Daemon: the window's side of New Workstream (new_workstream.rs): the
//! dialog's ops answered through the engine, and each launch run in the
//! background while the window holds its chat, its step and failure
//! published as they change (`fKd` R:861432, one per launch).

use std::rc::{Rc, Weak};

use serde_json::{Value as Json, json};

use super::super::{Bridge, call};
use super::automations::MUTATE;
use super::branch_switch as bs;
use super::new_workstream::{self as nw, Form, Op, Step};

impl Bridge {
    /// A New Workstream op a plugin asked, answered.
    pub(super) async fn droid_new_workstream(me: Weak<Bridge>, op: Op) -> Result<Json, String> {
        match op {
            Op::Folders { chat } => Ok(crate::sessions::with_chats(|here, chats| {
                crate::sessions::with_spaces(|spaces| nw::folders(spaces, chats, here.unwrap_or_default(), chat.as_deref()))
            })),
            Op::Check { path } => Ok(nw::checked(call(nw::CHECK_DROID_FOLDER, json!({ "path": path })).await)),
            Op::Branches { path, origin } => {
                let cwd = json!({ "cwd": path });
                let read = |method: &'static str, params: Json| async move {
                    call(super::custom_models::DAEMON_CALL, json!({ "method": method, "params": params })).await
                };
                // (One after another: the window's tasks run on one thread,
                // and each is a quick local read.)
                let listing = read(nw::LIST_GIT_BRANCHES, json!({ "cwd": path, "includeOriginBranches": origin })).await;
                let profiles = read(nw::LIST_SETUP_PROFILES, cwd).await;
                let managed = read(nw::LIST_MANAGED_WORKTREES, json!({})).await;
                nw::branches(&path, listing, profiles, managed)
            }
            Op::BranchRule { path, title, query, mode, choice, listing } => {
                let rule = choice.rule(&listing, &path, &title, &query, mode);
                Ok(crate::sessions::with_chats(|_, chats| bs::with_go_there(rule, chats)))
            }
            Op::Checkout(switch) => {
                let busy = crate::sessions::busy_chats();
                let running = crate::sessions::with_chats(|_, chats| bs::running(chats, &busy, &switch.path));
                if let Some(ask) = switch.ask_first(running) {
                    return Ok(ask);
                }
                let reply = call(super::custom_models::DAEMON_CALL, json!({ "method": bs::CHECKOUT, "params": switch.params(), "answered": true })).await;
                Ok(crate::sessions::with_chats(|_, chats| switch.answer(reply, chats)))
            }
            Op::Start(form) => {
                let here = crate::sessions::with_chats(|here, _| here.unwrap_or_default().to_string());
                let chat = crate::sessions::new_id();
                for (method, params) in nw::chat_calls(&chat, &form, &here) {
                    call(method, params).await.map_err(|e| format!("{}: {e}", nw::START_FAILED))?;
                }
                let b = me.upgrade().ok_or("This plugin isn't on")?;
                b.droid.borrow_mut().launches.begin(&chat, form.clone());
                b.droid_publish();
                b.droid_launch(&chat, form);
                Ok(json!({ "chat": chat }))
            }
            Op::Discard { chat } => {
                {
                    let b = me.upgrade().ok_or("This plugin isn't on")?;
                    if !b.droid.borrow().launches.has(&chat) {
                        return Err("That chat isn't a pending workstream launch".into());
                    }
                }
                call(MUTATE, json!({ "op": "deleteChat", "chatId": chat })).await?;
                let b = me.upgrade().ok_or("This plugin isn't on")?;
                let form = b.droid.borrow_mut().launches.end(&chat);
                b.droid_publish();
                Ok(form.map(|f| f.json()).unwrap_or(Json::Null))
            }
            Op::Host => call(nw::DROID_DEFAULTS, json!({})).await.map(|defaults| nw::host(&defaults)),
        }
    }

    /// Launch `form`'s lead into chat `chat`: Droid's daemon reached, the
    /// lead started, its chat bound; then the launch dropped, or its failure
    /// kept for the chat to say (`uKd`'s steps; R:861498).
    fn droid_launch(self: &Rc<Self>, chat: &str, form: Form) {
        let (me, chat) = (Rc::downgrade(self), chat.to_string());
        self.tasks.spawn(async move {
            let stepped = |step: Step| {
                if let Some(b) = me.upgrade() {
                    b.droid.borrow_mut().launches.step(&chat, step);
                    b.droid_publish();
                }
            };
            let ran: Result<(), String> = async {
                let defaults = call(nw::DROID_DEFAULTS, json!({})).await?;
                if let Some(why) = nw::host_refusal(&form, &defaults) {
                    return Err(why.to_string());
                }
                stepped(Step::Start);
                let lead = call(nw::LAUNCH_DROID_WORKSTREAM, nw::launch_params(&form)).await?;
                for (method, params) in nw::started_calls(&chat, &form, &lead) {
                    call(method, params).await?;
                }
                Ok(())
            }
            .await;
            let Some(b) = me.upgrade() else { return };
            match ran {
                Ok(()) => {
                    b.droid.borrow_mut().launches.end(&chat);
                }
                Err(why) => b.droid.borrow_mut().launches.fail(&chat, &why),
            }
            b.droid_publish();
        });
    }
}
