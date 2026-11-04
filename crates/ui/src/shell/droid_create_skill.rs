//! `/create-skill` in a Droid chat, as the Factory desktop app's Create
//! Skill dialog works (`Cdc` R:568241, started by `HZd` R:867461; words and
//! prompt in [`crate::harness::create_skill`]):
//!
//! - Not while a mission is running (Factory unmounts the command then).
//! - The person describes the workflow (or takes an example); an empty
//!   field says so instead of starting.
//! - Droid forks the session under "[skill-creation] Skill Creation: …"; a
//!   new chat opens on the fork in Spec mode and sends Factory's
//!   skill-creation message, naming the skills the session already has. The
//!   current chat stays as it is.
//! - A failure shows in the dialog, which stays open.
use super::*;
use crate::harness::create_skill as words;
use zeron_proto::droid_session::DroidSessionAction;

pub(super) struct CreateSkillModal {
    input: Entity<ComposerInput>,
    error: Option<SharedString>,
    working: bool,
    _events: Subscription,
}

impl Shell {
    /// Open the dialog, its field holding `description` when given.
    pub(super) fn open_droid_create_skill(
        &mut self,
        description: Option<String>,
        window: &mut gpui::Window,
        cx: &mut Context<Self>,
    ) {
        let Some(chat) = self.state.read(cx).selected_chat_row().cloned() else {
            return;
        };
        // Factory's `Am`: a mission that is running.
        let mission = chat.config.as_ref().is_some_and(|config| {
            zeron_proto::mission::mission_mode(&config.model_options)
                || zeron_proto::mission::mission_v2(&config.model_options)
        });
        if mission && self.droid_session_state().is_some_and(|s| s.working()) {
            crate::toast::error(cx, words::UNAVAILABLE);
            return;
        }
        if self.droid_session_target(cx).is_none() || self.droid_session.is_none() {
            return;
        }
        let input = cx.new(|cx| {
            ComposerInput::new(words::FIELD_PLACEHOLDER, cx)
                .with_text_metrics(13.0, 18.0)
                .with_accessibility_role(gpui::Role::TextInput)
        });
        if let Some(description) = description {
            input.update(cx, |input, cx| input.set_text(description, cx));
        }
        let events = cx.subscribe(&input, |this: &mut Shell, _, event, cx| match event {
            ComposerInputEvent::Submitted => this.start_droid_skill_creation(cx),
            _ => {
                if let Some(modal) = this.droid_create_skill_mut().filter(|m| m.error.is_some()) {
                    modal.error = None;
                    cx.notify();
                }
            }
        });
        self.composer.update(cx, |composer, _| composer.focus_pending = false);
        window.focus(&input.focus_handle(cx), cx);
        if let Some(watch) = self.droid_session.as_mut() {
            watch.create_skill = Some(CreateSkillModal { input, error: None, working: false, _events: events });
        }
        cx.notify();
    }

    fn droid_create_skill_mut(&mut self) -> Option<&mut CreateSkillModal> {
        self.droid_session.as_mut()?.create_skill.as_mut()
    }

    fn close_droid_create_skill(&mut self, cx: &mut Context<Self>) {
        if self.droid_create_skill_mut().is_some_and(|m| m.working) {
            return;
        }
        if let Some(watch) = self.droid_session.as_mut() {
            watch.create_skill = None;
        }
        cx.notify();
    }

    fn use_droid_skill_example(&mut self, example: &'static str, cx: &mut Context<Self>) {
        let Some(modal) = self.droid_create_skill_mut().filter(|m| !m.working) else {
            return;
        };
        modal.error = None;
        let input = modal.input.clone();
        input.update(cx, |input, cx| input.set_text(example, cx));
        cx.notify();
    }

    /// Start skill creation (`HZd`): fork, a new chat on the fork in Spec
    /// mode, Factory's message sent there.
    fn start_droid_skill_creation(&mut self, cx: &mut Context<Self>) {
        let Some(modal) = self.droid_create_skill_mut().filter(|m| !m.working) else {
            return;
        };
        let description = modal.input.read(cx).text().trim().to_owned();
        if description.is_empty() {
            modal.error = Some(words::EMPTY_ERROR.into());
            cx.notify();
            return;
        }
        let Some(chat) = self.state.read(cx).selected_chat_row().cloned() else {
            return;
        };
        let Some((_, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(modal) = self.droid_create_skill_mut() {
            modal.working = true;
            modal.error = None;
        }
        cx.notify();
        // Factory names the folders on the session's machine; this device's
        // home when it hosts the chat, else `~` as Factory falls back.
        let home = device
            .is_none()
            .then(|| std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).ok())
            .flatten();
        let title = words::fork_title(chat.title.as_deref());
        let target = move |mut params: serde_json::Value| {
            if let Some(device) = &device {
                params["targetDeviceId"] = serde_json::json!(device);
            }
            params
        };
        let skills = target(serde_json::json!({ "sessionId": session, "action": DroidSessionAction::Skills }));
        let fork = target(serde_json::json!({
            "sessionId": session,
            "action": DroidSessionAction::Fork { title: title.clone() },
        }));
        let chat_id = uuid::Uuid::new_v4().to_string();
        let source_id = chat.id.clone();
        let cwd = chat.cwd.clone().unwrap_or_default();
        // The fork works in Spec mode (`interactionMode: spec`), never as a
        // mission.
        let config = chat.config.clone().map(|mut config| {
            config.plan = true;
            config.model_options.remove(zeron_proto::mission::MISSION_MODE_OPTION);
            config
        });
        let mut create = serde_json::json!({ "op": "createChat", "chatId": chat_id, "cwd": cwd, "config": config });
        match &chat.space_id {
            Some(space) => create["spaceId"] = serde_json::json!(space),
            None => create["deviceId"] = serde_json::json!(chat.device_id),
        }
        cx.spawn(async move |this, cx| {
            let made = async {
                // Factory lists the fork's skills once it loads; the fork
                // works in the source's folder, so the source's list is
                // the same one.
                let skills = engine.client().call(methods::DROID_SESSION_ACTION, skills).await?;
                let skills: Vec<String> = serde_json::from_value(skills).unwrap_or_default();
                let forked = engine.client().call(methods::DROID_SESSION_ACTION, fork).await?;
                let new_session = forked["newSessionId"].as_str().unwrap_or_default().to_owned();
                engine.client().call(methods::MUTATE, create).await?;
                engine
                    .client()
                    .call(
                        methods::BIND_DROID_SESSION,
                        target(serde_json::json!({ "chatId": chat_id, "sessionId": new_session, "cwd": cwd })),
                    )
                    .await?;
                // The fork carries the whole conversation (`HZd` forks it).
                engine
                    .client()
                    .call(
                        methods::COPY_DROID_HISTORY,
                        target(serde_json::json!({ "sourceChatId": source_id, "chatId": chat_id })),
                    )
                    .await?;
                let renamed = engine
                    .client()
                    .call(
                        methods::MUTATE,
                        serde_json::json!({ "op": "renameChat", "chatId": chat_id, "title": title }),
                    )
                    .await;
                renamed.map(|_| words::first_message(&description, home.as_deref(), &skills))
            }
            .await;
            this.update(cx, |shell, cx| {
                match made {
                    Ok(message) => {
                        if let Some(modal) = shell.droid_create_skill_mut() {
                            modal.working = false;
                        }
                        shell.close_droid_create_skill(cx);
                        shell.open_chat(chat_id, cx);
                        shell.composer.update(cx, |composer, cx| composer.send_prompt(message, cx));
                    }
                    Err(error) => {
                        if let Some(modal) = shell.droid_create_skill_mut() {
                            modal.working = false;
                            let text = error.to_string();
                            modal.error =
                                Some(if text.is_empty() { words::GENERIC_ERROR.into() } else { text.into() });
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn droid_create_skill_overlay(
        &self,
        viewport: gpui::Size<Pixels>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let modal = self.droid_session.as_ref()?.create_skill.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let working = modal.working;
        let caption = |s: &str| {
            div()
                .whitespace_normal()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(theme.text_muted)
                .child(SharedString::from(s.to_owned()))
        };
        let field = div()
            .px(px(10.0))
            .py(px(8.0))
            .min_h(px(64.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(if modal.error.is_some() { theme.danger } else { theme.border })
            .bg(theme.input_glass_bg())
            .text_color(theme.text)
            .cursor_text()
            .child(modal.input.clone());
        let below = match &modal.error {
            Some(error) => div()
                .whitespace_normal()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(theme.danger)
                .child(error.clone()),
            None => caption(words::FIELD_HELPER),
        };
        let examples = div().flex().flex_col().gap(px(6.0)).children(words::EXAMPLES.iter().enumerate().map(
            |(ix, example)| {
                let example: &'static str = example;
                div()
                    .flex()
                    .items_start()
                    .justify_between()
                    .gap(px(8.0))
                    .child(caption(example).flex_1().min_w_0())
                    .child(
                        popover::btn_ghost(&theme, words::USE, format!("droid-skill-use-{ix}"))
                            .id(("droid-skill-use", ix))
                            .flex_none()
                            .when(working, |el| el.opacity(0.5))
                            .when(!working, |el| {
                                el.on_click(cx.listener(move |this, _, _, cx| {
                                    this.use_droid_skill_example(example, cx)
                                }))
                            }),
                    )
            },
        ));
        let card = popover::popover_card(&theme)
            .id("droid-create-skill")
            .w(px(560.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(15.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child(words::TITLE),
                    )
                    .child(caption(words::DESCRIPTION)),
            )
            .child(div().flex().flex_col().gap(px(4.0)).children(words::HOW_IT_WORKS.iter().map(|line| caption(line))))
            .child(div().h(px(1.0)).w_full().bg(theme.border))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(13.0))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(words::FIELD_LABEL),
                    )
                    .child(field)
                    .child(below),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(theme.text_muted)
                            .child(words::EXAMPLES_LABEL),
                    )
                    .child(examples),
            )
            .child(
                div()
                    .pt(px(6.0))
                    .flex()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, words::CANCEL, "droid-skill-cancel")
                            .id("droid-skill-cancel")
                            .when(working, |el| el.opacity(0.5))
                            .on_click(cx.listener(|this, _, _, cx| this.close_droid_create_skill(cx))),
                    )
                    .child(
                        popover::btn_primary(&theme, if working { words::STARTING } else { words::START })
                            .id("droid-skill-start")
                            .when(working, |el| el.opacity(0.5))
                            .when(!working, |el| {
                                el.on_click(cx.listener(|this, _, _, cx| this.start_droid_skill_creation(cx)))
                            }),
                    ),
            )
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    this.close_droid_create_skill(cx);
                    window.prevent_default();
                    cx.stop_propagation();
                }
            }))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.close_droid_create_skill(cx)));
        Some(popover::modal("droid-create-skill-overlay", viewport, card.into_any_element()))
    }
}
