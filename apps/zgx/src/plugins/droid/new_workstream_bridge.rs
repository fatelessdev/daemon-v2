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
                discard_launch(
                    || {
                        let b = me.upgrade().ok_or("This plugin isn't on")?;
                        Ok(b.droid.borrow().launches.contains(&chat))
                    },
                    || call(MUTATE, json!({ "op": "deleteChat", "chatId": chat })),
                    || {
                        let b = me.upgrade().ok_or("This plugin isn't on")?;
                        let form = b.droid.borrow_mut().launches.end(&chat);
                        b.droid_publish();
                        Ok(form)
                    },
                )
                .await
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

async fn discard_launch<C, D, Fut, E>(has_launch: C, delete: D, end_launch: E) -> Result<Json, String>
where
    C: FnOnce() -> Result<bool, String>,
    D: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Json, String>>,
    E: FnOnce() -> Result<Option<Form>, String>,
{
    if !has_launch()? {
        return Err("That chat isn't a pending workstream launch".into());
    }
    delete().await?;
    let form = end_launch()?;
    Ok(form.map(|f| f.json()).unwrap_or(Json::Null))
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use super::*;

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(future)
    }

    fn sample_form() -> Form {
        Form {
            title: "Kestrel".into(),
            symbol: None,
            path: "/work".into(),
            space: None,
            choice: Default::default(),
            listing: Default::default(),
            hackbot: false,
        }
    }

    #[test]
    fn discard_refuses_unknown_chat_without_deleting_and_allows_pending_launches() {
        let launches = RefCell::new(nw::Launches::default());
        let deleted = Cell::new(false);

        let err = block_on(discard_launch(
            || Ok(launches.borrow().contains("c-other")),
            || {
                deleted.set(true);
                async { Ok(Json::Null) }
            },
            || Ok(launches.borrow_mut().end("c-other")),
        ));
        assert!(err.is_err(), "unknown chat must be rejected: {err:?}");
        assert!(!deleted.get(), "deleteChat must not be called for non-launch chat");

        // Active and failed pending launches can be discarded and return their form.
        for (chat, fail) in [("c-active", false), ("c-failed", true)] {
            launches.borrow_mut().begin(chat, sample_form());
            if fail {
                launches.borrow_mut().fail(chat, "boom");
            }
            deleted.set(false);
            let ok = block_on(discard_launch(
                || Ok(launches.borrow().contains(chat)),
                || {
                    deleted.set(true);
                    async { Ok(Json::Null) }
                },
                || Ok(launches.borrow_mut().end(chat)),
            ))
            .unwrap();
            assert!(deleted.get(), "deleteChat must be called for {chat}");
            assert_eq!(ok["title"], "Kestrel");
            assert!(!launches.borrow().contains(chat));
        }
    }
}
