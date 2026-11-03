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
    harness::{background_tasks, cutoff::DroidCutoff, status_line::StatusLine},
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
    _watch: Task<()>,
}

impl Shell {
    /// The selected chat's Droid session, in harness mode, with the device
    /// that hosts it when that isn't this one.
    fn droid_session_target(&self, cx: &App) -> Option<(String, String, Option<String>)> {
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
        let Some((chat_id, session, device)) = self.droid_session_target(cx) else {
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
                                    let cutoff = next.cutoff_anchor.clone().map(|anchor| DroidCutoff {
                                        chat_id: chat_id.clone(),
                                        anchor,
                                    });
                                    watch.state = Some(next);
                                    shell.state.update(cx, |state, cx| {
                                        let stale = state.droid_cutoff.as_ref().is_some_and(|c| c.chat_id == chat_id);
                                        if (cutoff.is_some() || stale) && state.droid_cutoff != cutoff {
                                            state.droid_cutoff = cutoff;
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
