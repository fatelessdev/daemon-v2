//! The selected Droid chat's live session state (`WatchDroidSession`), as
//! the Factory desktop app keeps a store per session it shows. Harness
//! mode's pieces read it here; the chat doc is not involved.
use gpui::{
    AnyElement, App, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, Task, div, prelude::FluentBuilder, px,
};
use zeron_proto::droid_session::{DroidSessionAction, DroidSessionState};
use zeron_rpc::methods;

use super::Shell;
use crate::{
    harness::{background_tasks, commands::DroidCommand, live::DroidLive, status_line::StatusLine},
    popover,
    theme::Theme,
};

/// The watch of one Droid session, and what it last reported.
pub(super) struct DroidSessionWatch {
    pub session_id: String,
    pub state: Option<DroidSessionState>,
    /// The background tasks list is open above the status strip.
    tasks_open: bool,
    /// The process whose latest output shows, with what was last read.
    detail: Option<(String, Vec<String>)>,
    _detail_poll: Option<Task<()>>,
    /// `/context`'s card: `Some(None)` while it loads.
    context: Option<Option<serde_json::Value>>,
    /// The scheduled loops list is open ([`crate::harness::loops`]).
    pub(super) loops_open: bool,
    /// Loops with a pause, resume or stop on its way (`pendingLoopIds`).
    pub(super) pending_loops: Vec<String>,
    /// `/rewind-conversation`'s modal, while open.
    pub(super) rewind: Option<super::droid_rewind::RewindModal>,
    /// `/create-skill`'s dialog, while open.
    pub(super) create_skill: Option<super::droid_create_skill::CreateSkillModal>,
    _watch: Task<()>,
}

impl Shell {
    /// The selected chat's Droid session, in harness mode, with the device
    /// that hosts it when that isn't this one.
    pub(super) fn droid_session_target(&self, cx: &App) -> Option<(String, String, Option<String>)> {
        let state = self.state.read(cx);
        if !state.mode.is_harness() {
            return None;
        }
        let chat = state.selected_chat_row()?;
        let droid = chat
            .config
            .as_ref()
            .is_some_and(|c| c.harness == zeron_proto::HarnessId::Droid);
        let session = chat.harness_session_id.clone().filter(|s| droid && !s.is_empty())?;
        let remote = (state.local_device_id.as_deref() != Some(chat.device_id.as_str()))
            .then(|| chat.device_id.clone());
        Some((chat.id.clone(), session, remote))
    }

    /// Watch the selected chat's Droid session (once per session); called
    /// each frame the chat column draws.
    pub(super) fn prepare_droid_session(&mut self, cx: &mut Context<Self>) {
        let target = self.droid_session_target(cx);
        let rewind = target.is_some();
        self.transcript.update(cx, |t, cx| t.set_droid_rewind(rewind, cx));
        let Some((chat_id, session, device)) = target else {
            self.droid_session = None;
            return;
        };
        if self.droid_session.as_ref().is_some_and(|w| w.session_id == session) {
            return;
        }
        let state = self.state.clone();
        let watched = session.clone();
        let watch = cx.spawn(async move |this, cx| {
            const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
            loop {
                let Some(engine) = state.read_with(cx, |state, _| state.engine().cloned()) else {
                    return;
                };
                let mut params = serde_json::json!({ "sessionId": watched });
                if let Some(device) = &device {
                    params["targetDeviceId"] = serde_json::json!(device);
                }
                match engine
                    .client()
                    .subscribe_checked(methods::WATCH_DROID_SESSION, params)
                    .await
                {
                    Ok(mut rx) => {
                        while let Some(value) = rx.recv().await {
                            let Ok(next) = serde_json::from_value::<DroidSessionState>(value) else {
                                continue;
                            };
                            let alive = this
                                .update(cx, |shell, cx| {
                                    let Some(watch) = shell
                                        .droid_session
                                        .as_mut()
                                        .filter(|w| w.session_id == watched)
                                    else {
                                        return false;
                                    };
                                    let live = DroidLive::of(&chat_id, &next);
                                    watch.state = Some(next);
                                    shell.state.update(cx, |state, cx| {
                                        let stale = state.droid_live.as_ref().is_some_and(|l| l.chat_id == chat_id);
                                        if (live.is_some() || stale) && state.droid_live != live {
                                            state.droid_live = live;
                                            cx.notify();
                                        }
                                    });
                                    cx.notify();
                                    true
                                })
                                .unwrap_or(false);
                            if !alive {
                                return;
                            }
                        }
                    }
                    Err(error) => {
                        tracing::warn!(session = %watched, %error, "Droid session watch failed; retrying");
                    }
                }
                let alive = this
                    .update(cx, |shell, _| {
                        shell.droid_session.as_ref().is_some_and(|w| w.session_id == watched)
                    })
                    .unwrap_or(false);
                if !alive {
                    return;
                }
                cx.background_executor().timer(RETRY_DELAY).await;
            }
        });
        self.droid_session = Some(DroidSessionWatch {
            session_id: session,
            state: None,
            tasks_open: false,
            detail: None,
            _detail_poll: None,
            context: None,
            loops_open: false,
            pending_loops: Vec::new(),
            rewind: None,
            create_skill: None,
            _watch: watch,
        });
    }

    /// The selected Droid chat's session state, once the daemon reported it.
    pub(super) fn droid_session_state(&self) -> Option<&DroidSessionState> {
        self.droid_session.as_ref()?.state.as_ref()
    }

    /// The status strip's line for the selected Droid chat
    /// ([`crate::harness::status_line`]), in the strip's own type.
    pub(super) fn droid_status_line(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let line = StatusLine::of(self.droid_session_state()?)?;
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(Theme::SPACE_SM))
                .when(line.spins(), |el| {
                    el.child(crate::loaders::gradient_spinner(
                        "droid-status-spinner",
                        theme,
                        2.5,
                        cx.entity_id(),
                        cx,
                    ))
                })
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .child(SharedString::from(line.text())),
                )
                .into_any_element(),
        )
    }

    /// Run one of the selected session's own actions on its daemon; `done`
    /// is said once it went through.
    pub(super) fn droid_session_act(
        &mut self,
        action: DroidSessionAction,
        done: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Some((_, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let mut params = serde_json::json!({ "sessionId": session, "action": action });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        cx.spawn(async move |_, cx| {
            match engine.client().call(methods::DROID_SESSION_ACTION, params).await {
                Ok(_) => {
                    if let Some(done) = done {
                        cx.update(|cx| crate::toast::success(cx, done));
                    }
                }
                Err(error) => {
                    cx.update(|cx| crate::toast::error(cx, format!("Droid: {error}")));
                }
            }
        })
        .detach();
    }
}

impl Shell {
    /// The selected session's background processes, as the TUI's panel
    /// shows them ([`crate::harness::background_tasks`]): the collapsed line
    /// at the strip's right, opening the list above it.
    pub(super) fn droid_background_tasks(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let mono = crate::typography::code_effective_family_name(cx);
        let watch = self.droid_session.as_mut()?;
        let processes = watch
            .state
            .as_ref()
            .map(|s| s.background_processes.clone())
            .unwrap_or_default();
        if processes.is_empty() {
            watch.tasks_open = false;
            watch.detail = None;
            watch._detail_poll = None;
            return None;
        }
        let open = watch.tasks_open;
        let detail = watch.detail.clone();
        let now = chrono::Utc::now().timestamp_millis();
        let trigger = div()
            .id("droid-background-tasks")
            .cursor_pointer()
            .text_color(if open { theme.text } else { theme.text_muted })
            .hover(|style| style.text_color(theme.text))
            .child(SharedString::from(background_tasks::collapsed(processes.len())))
            .on_click(cx.listener(|this, _, _, cx| {
                if let Some(watch) = this.droid_session.as_mut() {
                    watch.tasks_open = !watch.tasks_open;
                    if !watch.tasks_open {
                        watch.detail = None;
                        watch._detail_poll = None;
                    }
                }
                cx.notify();
            }));
        let mut root = div().relative().child(trigger);
        if open {
            let rows: Vec<_> = processes
                .into_iter()
                .map(|process| {
                    let id = process.id.clone();
                    let shown = detail.as_ref().filter(|(p, _)| *p == id).map(|(_, lines)| lines.clone());
                    let kill = process.clone();
                    let summary = format!(
                        "{} · {}",
                        background_tasks::pid_label(process.pid),
                        background_tasks::started_ago(process.started_at_ms, now),
                    );
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .px(px(8.0))
                        .py(px(6.0))
                        .rounded(px(8.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .child(
                                    div()
                                        .id(SharedString::from(format!("droid-bg-{id}")))
                                        .flex_1()
                                        .min_w_0()
                                        .cursor_pointer()
                                        .flex()
                                        .flex_col()
                                        .gap(px(2.0))
                                        .child(
                                            div()
                                                .truncate()
                                                .font_family(mono.clone())
                                                .text_size(crate::typography::ui_rems(12.0))
                                                .child(SharedString::from(process.command.clone())),
                                        )
                                        .child(
                                            div()
                                                .text_size(crate::typography::ui_rems(11.0))
                                                .text_color(theme.text_muted)
                                                .child(SharedString::from(summary)),
                                        )
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.toggle_droid_task_detail(&process, cx)
                                        })),
                                )
                                .child(
                                    popover::btn_danger(theme, "Kill")
                                        .id(SharedString::from(format!("droid-bg-kill-{id}")))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            let done = background_tasks::stopped(&kill);
                                            this.droid_session_act(
                                                DroidSessionAction::KillBackgroundProcess {
                                                    process_id: kill.id.clone(),
                                                },
                                                Some(done),
                                                cx,
                                            );
                                        })),
                                ),
                        )
                        .when_some(shown, |el, lines| {
                            el.child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.0))
                                    .px(px(8.0))
                                    .py(px(6.0))
                                    .rounded(px(6.0))
                                    .bg(theme.glass_hover())
                                    .font_family(mono.clone())
                                    .text_size(crate::typography::ui_rems(11.0))
                                    .text_color(theme.text_muted)
                                    .child(SharedString::from("--- Latest output ---"))
                                    .children(
                                        lines
                                            .into_iter()
                                            .map(|line| div().truncate().child(SharedString::from(line))),
                                    ),
                            )
                        })
                })
                .collect();
            let card = popover::popover_card(theme)
                .id("droid-background-tasks-card")
                .w(px(380.0))
                .flex()
                .flex_col()
                .children(rows)
                .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                    if let Some(watch) = this.droid_session.as_mut() {
                        watch.tasks_open = false;
                        watch.detail = None;
                        watch._detail_poll = None;
                    }
                    cx.notify();
                }));
            root = root.child(popover::anchored_menu_above(
                "droid-background-tasks-menu",
                card.into_any_element(),
                None,
            ));
        }
        Some(root.into_any_element())
    }

    /// Show or hide one process's latest output, read from its output file
    /// every 2 s while shown, as the TUI's detail view polls it.
    fn toggle_droid_task_detail(
        &mut self,
        process: &zeron_proto::droid_session::BackgroundProcess,
        cx: &mut Context<Self>,
    ) {
        let Some(watch) = self.droid_session.as_mut() else {
            return;
        };
        if watch.detail.as_ref().is_some_and(|(id, _)| *id == process.id) {
            watch.detail = None;
            watch._detail_poll = None;
            cx.notify();
            return;
        }
        watch.detail = Some((process.id.clone(), Vec::new()));
        let id = process.id.clone();
        let file = process.output_file.clone();
        let poll = file.map(|file| {
            cx.spawn(async move |this, cx| {
                loop {
                    let path = file.clone();
                    let lines = cx
                        .background_executor()
                        .spawn(async move { background_tasks::latest_output(&path) })
                        .await;
                    let alive = this
                        .update(cx, |shell, cx| {
                            let Some((shown, kept)) =
                                shell.droid_session.as_mut().and_then(|w| w.detail.as_mut())
                            else {
                                return false;
                            };
                            if *shown != id {
                                return false;
                            }
                            if *kept != lines {
                                *kept = lines;
                                cx.notify();
                            }
                            true
                        })
                        .unwrap_or(false);
                    if !alive {
                        return;
                    }
                    cx.background_executor()
                        .timer(std::time::Duration::from_secs(2))
                        .await;
                }
            })
        });
        if let Some(watch) = self.droid_session.as_mut() {
            watch._detail_poll = poll;
        }
        cx.notify();
    }
}

impl Shell {
    /// Run one of Factory's app commands in the selected Droid chat
    /// ([`crate::harness::commands`]).
    pub(super) fn run_droid_command(
        &mut self,
        command: DroidCommand,
        window: &mut gpui::Window,
        cx: &mut Context<Self>,
    ) {
        let chat = self.state.read(cx).selected_chat_row().cloned();
        match command {
            DroidCommand::Compress(instructions) => self.droid_session_act(
                DroidSessionAction::Compact { instructions, handoff: false },
                None,
                cx,
            ),
            DroidCommand::Handoff => {
                if let Some(chat) = chat {
                    self.droid_handoff(chat, cx);
                }
            }
            DroidCommand::Fork => {
                if let Some(chat) = chat {
                    let parent = chat.parent_chat_id.clone().unwrap_or_else(|| chat.id.clone());
                    self.fork_chat(chat, parent, cx);
                }
            }
            DroidCommand::Rename(Some(title)) => {
                if let Some(chat) = chat {
                    self.mutate(
                        serde_json::json!({ "op": "renameChat", "chatId": chat.id, "title": title }),
                        cx,
                    );
                }
            }
            DroidCommand::Rename(None) => {
                if let Some(chat) = chat {
                    self.open_rename_chat(chat.id, cx);
                }
            }
            DroidCommand::Rewind => self.open_droid_rewind(cx),
            DroidCommand::Pin => {
                if let Some(chat) = chat {
                    let pinned = self.raw_sidebar_pins(cx).contains(&chat.id);
                    self.set_chat_pinned(chat.id, !pinned, cx);
                }
            }
            DroidCommand::Btw(question) => {
                // Factory opens the side chat panel and asks there; Zeron's
                // side chat forks the conversation, so the question waits in
                // its composer.
                self.create_side_chat(cx);
                if let Some(question) = question {
                    let key = self.panel_key(cx);
                    let tab = match self.panels.get(&key).right_active {
                        super::RightSurface::SideChat(id) => Some(id),
                        _ => None,
                    };
                    if let Some(tab) = tab.and_then(|id| self.side_chats.get(&id)) {
                        let input = tab.composer.read(cx).input.clone();
                        input.update(cx, |input, cx| input.set_text(question, cx));
                    }
                }
            }
            DroidCommand::New => self.open_new_session(None, cx),
            DroidCommand::Model => self.composer.update(cx, |c, cx| c.open_model_menu(window, cx)),
            DroidCommand::Settings => self.open_last_settings(cx),
            DroidCommand::Help => self.open_settings(super::SettingsSection::Shortcuts, cx),
            DroidCommand::Copy => {
                let text = last_reply_text(&self.state.read(cx).transcript);
                match text {
                    Some(text) => {
                        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
                        crate::toast::success(cx, "Copied the last message");
                    }
                    None => crate::toast::error(cx, "No assistant message to copy"),
                }
            }
            DroidCommand::Context => self.open_droid_context(cx),
            // Factory's Session Details (`N6l`): Zeron's session card holds
            // the same details and Droid's token usage; Factory's credits
            // section has no counterpart here (deviation 33).
            DroidCommand::Cost => self.show_session_info(cx),
            DroidCommand::CreateSkill(description) => self.open_droid_create_skill(description, window, cx),
        }
    }

    /// `/handoff`: Droid summarizes the session into a new one
    /// (`compact_session`, `mode: "handoff"`), and a new chat opens on it.
    fn droid_handoff(&mut self, chat: zeron_proto::Chat, cx: &mut Context<Self>) {
        let Some(session) = chat.harness_session_id.clone() else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let local = self.state.read(cx).local_device_id.clone();
        let target = (local.as_deref() != Some(chat.device_id.as_str())).then(|| chat.device_id.clone());
        cx.spawn(async move |this, cx| {
            let target_device = |mut params: serde_json::Value| {
                if let Some(device) = &target {
                    params["targetDeviceId"] = serde_json::json!(device);
                }
                params
            };
            let compacted = engine
                .client()
                .call(
                    methods::DROID_SESSION_ACTION,
                    target_device(serde_json::json!({
                        "sessionId": session,
                        "action": DroidSessionAction::Compact { instructions: None, handoff: true },
                    })),
                )
                .await;
            let new_session = match compacted {
                Ok(result) => result["newSessionId"].as_str().unwrap_or_default().to_owned(),
                Err(error) => {
                    cx.update(|cx| crate::toast::error(cx, format!("Droid: {error}")));
                    return;
                }
            };
            let chat_id = uuid::Uuid::new_v4().to_string();
            let cwd = chat.cwd.clone().unwrap_or_default();
            let mut create = serde_json::json!({
                "op": "createChat",
                "chatId": chat_id,
                "cwd": cwd,
                "config": chat.config,
            });
            match &chat.space_id {
                Some(space) => create["spaceId"] = serde_json::json!(space),
                None => create["deviceId"] = serde_json::json!(chat.device_id),
            }
            let bind = target_device(serde_json::json!({
                "chatId": chat_id,
                "sessionId": new_session,
                "cwd": cwd,
            }));
            let made = async {
                engine.client().call(methods::MUTATE, create).await?;
                engine.client().call(methods::BIND_DROID_SESSION, bind).await
            }
            .await;
            match made {
                Ok(_) => {
                    this.update(cx, |shell, cx| shell.open_chat(chat_id, cx)).ok();
                }
                Err(error) => {
                    cx.update(|cx| crate::toast::error(cx, format!("Couldn't open the handoff: {error}")));
                }
            }
        })
        .detach();
    }

    /// `/context`: read the session's context breakdown and show it.
    fn open_droid_context(&mut self, cx: &mut Context<Self>) {
        let Some((_, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(watch) = self.droid_session.as_mut() {
            watch.context = Some(None);
        }
        let mut params = serde_json::json!({ "sessionId": session, "action": DroidSessionAction::ContextBreakdown });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        cx.spawn(async move |this, cx| {
            let result = engine.client().call(methods::DROID_SESSION_ACTION, params).await;
            this.update(cx, |shell, cx| {
                let Some(watch) = shell.droid_session.as_mut() else {
                    return;
                };
                match result {
                    Ok(breakdown) => watch.context = Some(Some(breakdown)),
                    Err(error) => {
                        watch.context = None;
                        // Factory's words (`contextWindowModal.failedToLoadContextBreakdown`).
                        crate::toast::error(cx, format!("Failed to load context breakdown. ({error})"));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// The `/context` card, as Factory's context window modal words it
    /// (`contextWindowModal`), above the status strip.
    pub(super) fn droid_context_card(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let shown = self.droid_session.as_ref()?.context.clone()?;
        let body: AnyElement = match shown {
            None => div()
                .text_color(theme.text_muted)
                .child(SharedString::from("Loading context breakdown..."))
                .into_any_element(),
            Some(breakdown) => {
                let used = breakdown["usedTokens"].as_f64().unwrap_or(0.0);
                let budget = breakdown["contextBudget"].as_f64().unwrap_or(0.0);
                let free = breakdown["freeTokens"].as_f64().unwrap_or((budget - used).max(0.0));
                let percent = |n: f64| if budget > 0.0 { format!("{:.0}%", n / budget * 100.0) } else { "—".into() };
                let tokens = |n: f64| format_tokens(n);
                let mut rows: Vec<(String, f64)> = breakdown["categories"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| Some((c["name"].as_str()?.to_owned(), c["tokens"].as_f64()?)))
                    .collect();
                rows.push(("Free Space".into(), free));
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .text_color(theme.text_muted)
                            .child(SharedString::from(breakdown["modelDisplayName"].as_str().unwrap_or_default().to_owned())),
                    )
                    .child(SharedString::from(format!(
                        "{}/{} tokens ({})",
                        tokens(used),
                        tokens(budget),
                        percent(used)
                    )))
                    .children(rows.into_iter().map(|(name, n)| {
                        div()
                            .flex()
                            .justify_between()
                            .gap(px(12.0))
                            .child(div().text_color(theme.text_muted).child(SharedString::from(name)))
                            .child(SharedString::from(format!("{} tokens ({})", tokens(n), percent(n))))
                    }))
                    // Factory's closing line ("…not Factory Standard Credits")
                    // is left out: Daemon has no Factory credits (deviation 33).
                    .into_any_element()
            }
        };
        let card = popover::popover_card(theme)
            .id("droid-context-card")
            .w(px(360.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(SharedString::from("Context Usage")),
            )
            .child(body)
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if let Some(watch) = this.droid_session.as_mut() {
                    watch.context = None;
                }
                cx.notify();
            }));
        Some(
            div()
                .relative()
                .child(popover::anchored_menu_above("droid-context-menu", card.into_any_element(), None))
                .into_any_element(),
        )
    }
}

/// The text of the transcript's last assistant message.
fn last_reply_text(entries: &[zeron_doc::SessionMessageEntry]) -> Option<String> {
    let entry = entries
        .iter()
        .rev()
        .find(|e| e.role == zeron_doc::MessageRole::Assistant)?;
    let text: Vec<&str> = entry
        .parts
        .iter()
        .filter_map(|p| match p {
            zeron_doc::MessagePart::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let text = text.join("\n\n");
    (!text.trim().is_empty()).then_some(text)
}

fn format_tokens(n: f64) -> String {
    if n >= 1000.0 {
        format!("{:.1}k", n / 1000.0)
    } else {
        format!("{n:.0}")
    }
}

impl Shell {
    /// "Trust this folder?" for a new Droid chat's send, worded as Factory's.
    pub(super) fn droid_trust_overlay(
        &self,
        viewport: gpui::Size<gpui::Pixels>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        use crate::harness::folder_trust as trust;
        let ask = self.droid_trust.clone()?;
        let theme = Theme::of(cx).for_popup();
        let answer = |trusted: bool| {
            let ask = ask.clone();
            cx.listener(move |this: &mut Self, _: &gpui::ClickEvent, _, cx| {
                this.droid_trust = None;
                this.composer.update(cx, |composer, cx| composer.droid_trust_answered(&ask, trusted, cx));
                cx.notify();
            })
        };
        let card = popover::popover_card(&theme)
            .w(px(440.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(15.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(SharedString::from(trust::TITLE)),
            )
            .child(
                div()
                    .font_family(crate::typography::code_effective_family_name(cx))
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_muted)
                    .child(SharedString::from(ask.root.clone())),
            )
            .child(
                div()
                    .text_color(theme.text_muted)
                    .whitespace_normal()
                    .child(SharedString::from(trust::BODY)),
            )
            .child(
                div()
                    .pt(px(6.0))
                    .flex()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, trust::DONT_TRUST, "droid-trust-decline")
                            .id("droid-trust-decline")
                            .on_click(answer(false)),
                    )
                    .child(
                        popover::btn_primary(&theme, trust::TRUST)
                            .id("droid-trust-accept")
                            .on_click(answer(true)),
                    ),
            );
        Some(popover::modal("droid-trust-overlay", viewport, card.into_any_element()))
    }
}
