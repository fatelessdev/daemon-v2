//! `/rewind-conversation` in a Droid chat, as the Factory desktop app's
//! rewind modal works (`fWd` R:858840-859020, its action `LZd`
//! R:867180-867215, words `rewindConversationModal`):
//!
//! - Only while Droid is idle ("Rewind is only available while Droid is
//!   idle.").
//! - Pick one of the person's messages (newest first, 160 characters), then
//!   confirm: changed files are not reverted.
//! - Droid forks the session to just before it (`execute_rewind`, no files);
//!   a new chat opens on the fork with the message back in the composer, and
//!   the old chat is archived.
use super::*;
use zeron_proto::droid_session::{DroidSessionAction, RewindPoint};

const PICK: &str = "Pick a message to rewind to. The conversation is restored to just before it.";
const NONE_YET: &str = "No messages to rewind to yet.";
const CONFIRM: &str = "Are you sure you want to rewind to this message? Changed files will not be reverted.";
const TITLE: &str = "Rewind Conversation";
const FAILED: &str = "Failed to rewind conversation";
const ONLY_IDLE: &str = "Rewind is only available while Droid is idle.";

pub(super) enum RewindModal {
    Loading,
    Select(Vec<RewindPoint>),
    Confirm { points: Vec<RewindPoint>, picked: RewindPoint, working: bool },
}

impl Shell {
    pub(super) fn open_droid_rewind(&mut self, cx: &mut Context<Self>) {
        self.open_droid_rewind_at(None, cx);
    }

    /// The modal, at its confirm step for the message reading `text` when
    /// given (a message's own rewind, `initialMessageId`), else at the list.
    pub(super) fn open_droid_rewind_at(&mut self, text: Option<String>, cx: &mut Context<Self>) {
        if self.droid_session_state().is_some_and(|s| s.working()) {
            crate::toast::error(cx, ONLY_IDLE);
            return;
        }
        let Some((_, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let Some(watch) = self.droid_session.as_mut() else {
            return;
        };
        watch.rewind = Some(RewindModal::Loading);
        cx.notify();
        let mut params = serde_json::json!({ "sessionId": session, "action": DroidSessionAction::RewindPoints });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        cx.spawn(async move |this, cx| {
            let points = engine.client().call(methods::DROID_SESSION_ACTION, params).await;
            this.update(cx, |shell, cx| {
                let Some(watch) = shell.droid_session.as_mut().filter(|w| w.session_id == session) else {
                    return;
                };
                match points.map(|v| serde_json::from_value::<Vec<RewindPoint>>(v).unwrap_or_default()) {
                    Ok(points) => {
                        let picked = text
                            .as_deref()
                            .and_then(|text| points.iter().find(|p| p.text.trim() == text.trim()).cloned());
                        watch.rewind = Some(match picked {
                            Some(picked) => RewindModal::Confirm { points, picked, working: false },
                            None => RewindModal::Select(points),
                        });
                    }
                    Err(error) => {
                        watch.rewind = None;
                        crate::toast::error(cx, format!("{FAILED}: {error}"));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn close_droid_rewind(&mut self, cx: &mut Context<Self>) {
        if let Some(watch) = self.droid_session.as_mut() {
            watch.rewind = None;
        }
        cx.notify();
    }

    fn set_droid_rewind(&mut self, modal: RewindModal, cx: &mut Context<Self>) {
        if let Some(watch) = self.droid_session.as_mut() {
            watch.rewind = Some(modal);
        }
        cx.notify();
    }

    /// The confirmed rewind (`LZd`): fork, open the fork with the message in
    /// the composer, archive the old chat.
    fn execute_droid_rewind(&mut self, picked: RewindPoint, cx: &mut Context<Self>) {
        let Some(chat) = self.state.read(cx).selected_chat_row().cloned() else {
            return;
        };
        let Some((_, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(Some(RewindModal::Confirm { working, .. })) = self.droid_session.as_mut().map(|w| w.rewind.as_mut()) {
            *working = true;
        }
        cx.notify();
        let title = chat.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "Untitled".into());
        let target = move |mut params: serde_json::Value| {
            if let Some(device) = &device {
                params["targetDeviceId"] = serde_json::json!(device);
            }
            params
        };
        let rewind = target(serde_json::json!({
            "sessionId": session,
            "action": DroidSessionAction::Rewind { message_id: picked.message_id.clone(), fork_title: title.clone() },
        }));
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
        let old = chat.id.clone();
        let old_id = old.clone();
        let picked_text = picked.text.clone();
        let pinned = self.raw_sidebar_pins(cx).contains(&old);
        cx.spawn(async move |this, cx| {
            let made = async {
                let forked = engine.client().call(methods::DROID_SESSION_ACTION, rewind).await?;
                let new_session = forked["newSessionId"].as_str().unwrap_or_default().to_owned();
                engine.client().call(methods::MUTATE, create).await?;
                engine
                    .client()
                    .call(
                        methods::BIND_DROID_SESSION,
                        target(serde_json::json!({ "chatId": chat_id, "sessionId": new_session, "cwd": cwd })),
                    )
                    .await?;
                // The fork's conversation, up to the message rewound to.
                engine
                    .client()
                    .call(
                        methods::COPY_DROID_HISTORY,
                        target(serde_json::json!({ "sourceChatId": old_id, "chatId": chat_id, "before": picked_text })),
                    )
                    .await?;
                engine
                    .client()
                    .call(
                        methods::MUTATE,
                        serde_json::json!({ "op": "renameChat", "chatId": chat_id, "title": title }),
                    )
                    .await
            }
            .await;
            this.update(cx, |shell, cx| {
                match made {
                    Ok(_) => {
                        shell.close_droid_rewind(cx);
                        // A pinned session's rewind stays pinned (`LZd`).
                        if pinned {
                            shell.set_chat_pinned(old.clone(), false, cx);
                            shell.set_chat_pinned(chat_id.clone(), true, cx);
                        }
                        shell.set_chat_archived(old, true, cx);
                        shell.open_chat(chat_id, cx);
                        let input = shell.composer.read(cx).input.clone();
                        input.update(cx, |input, cx| input.set_text(picked.text.clone(), cx));
                    }
                    Err(error) => {
                        if let Some(Some(RewindModal::Confirm { working, .. })) =
                            shell.droid_session.as_mut().map(|w| w.rewind.as_mut())
                        {
                            *working = false;
                        }
                        crate::toast::error(cx, format!("{FAILED}: {error}"));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn droid_rewind_overlay(&self, viewport: gpui::Size<Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let modal = self.droid_session.as_ref()?.rewind.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let text = |s: &str, muted: bool| {
            div()
                .whitespace_normal()
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(if muted { theme.text_muted } else { theme.text })
                .child(SharedString::from(s.to_owned()))
        };
        let mut card = popover::popover_card(&theme)
            .id("droid-rewind")
            .w(px(520.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(15.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(TITLE),
            );
        let footer = div().pt(px(6.0)).flex().justify_end().gap(px(8.0));
        match modal {
            RewindModal::Loading => {
                card = card.child(text("Loading…", true));
            }
            RewindModal::Select(points) => {
                card = card.child(text(PICK, true));
                if points.is_empty() {
                    card = card.child(text(NONE_YET, true));
                } else {
                    let list = div()
                        .id("droid-rewind-points")
                        .max_h(px(320.0))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .children(points.iter().enumerate().map(|(ix, point)| {
                            let picked = point.clone();
                            let points = points.clone();
                            div()
                                .id(("droid-rewind-point", ix))
                                .px(px(10.0))
                                .py(px(8.0))
                                .rounded(px(8.0))
                                .cursor_pointer()
                                .hover(|style| style.bg(theme.glass_hover()))
                                .text_size(crate::typography::ui_rems(13.0))
                                .child(SharedString::from(point.preview()))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.set_droid_rewind(
                                        RewindModal::Confirm {
                                            points: points.clone(),
                                            picked: picked.clone(),
                                            working: false,
                                        },
                                        cx,
                                    )
                                }))
                        }));
                    card = card.child(list);
                }
                card = card.child(
                    footer.child(
                        popover::btn_ghost(&theme, "Cancel", "droid-rewind-cancel")
                            .id("droid-rewind-cancel")
                            .on_click(cx.listener(|this, _, _, cx| this.close_droid_rewind(cx))),
                    ),
                );
            }
            RewindModal::Confirm { points, picked, working } => {
                let back = points.clone();
                let go = picked.clone();
                let working = *working;
                card = card
                    .child(text(CONFIRM, true))
                    .child(
                        div()
                            .px(px(10.0))
                            .py(px(8.0))
                            .rounded(px(8.0))
                            .bg(theme.glass_hover())
                            .text_size(crate::typography::ui_rems(13.0))
                            .child(SharedString::from(picked.preview())),
                    )
                    .child(
                        footer
                            .child(
                                popover::btn_ghost(&theme, "Cancel", "droid-rewind-cancel")
                                    .id("droid-rewind-cancel")
                                    .on_click(cx.listener(|this, _, _, cx| this.close_droid_rewind(cx))),
                            )
                            .child(
                                popover::btn_ghost(&theme, "Back", "droid-rewind-back")
                                    .id("droid-rewind-back")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.set_droid_rewind(RewindModal::Select(back.clone()), cx)
                                    })),
                            )
                            .child(
                                popover::btn_primary(&theme, TITLE)
                                    .id("droid-rewind-confirm")
                                    .when(working, |el| el.opacity(0.5))
                                    .when(!working, |el| {
                                        el.on_click(cx.listener(move |this, _, _, cx| {
                                            this.execute_droid_rewind(go.clone(), cx)
                                        }))
                                    }),
                            ),
                    );
            }
        }
        let card = card.on_mouse_down_out(cx.listener(|this, _, _, cx| this.close_droid_rewind(cx)));
        Some(popover::modal("droid-rewind-overlay", viewport, card.into_any_element()))
    }
}
