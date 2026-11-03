//! The selected Droid chat's live session state (`WatchDroidSession`), as
//! the Factory desktop app keeps a store per session it shows. Harness
//! mode's pieces read it here; the chat doc is not involved.
use gpui::{AnyElement, App, Context, IntoElement, ParentElement, SharedString, Styled, Task, div, prelude::FluentBuilder, px};
use zeron_proto::droid_session::{DroidSessionAction, DroidSessionState};
use zeron_rpc::methods;

use super::Shell;
use crate::{
    harness::{cutoff::DroidCutoff, status_line::StatusLine},
    theme::Theme,
};

/// The watch of one Droid session, and what it last reported.
pub(super) struct DroidSessionWatch {
    pub session_id: String,
    pub state: Option<DroidSessionState>,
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

    /// Run one of the selected session's own actions on its daemon.
    pub(super) fn droid_session_act(&mut self, action: DroidSessionAction, cx: &mut Context<Self>) {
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
            if let Err(error) = engine.client().call(methods::DROID_SESSION_ACTION, params).await {
                cx.update(|cx| crate::toast::error(cx, format!("Droid: {error}")));
            }
        })
        .detach();
    }
}
