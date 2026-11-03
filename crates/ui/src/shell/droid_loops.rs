//! The selected Droid chat's scheduled loops above its composer, as the
//! Factory desktop app's loop indicator shows them (`Kyl`/`qyl`; decided in
//! [`crate::harness::loops`]): a pill at the right, opening the list.
use gpui::{
    AnimationExt, AnyElement, Context, Hsla, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder, px,
};
use zeron_proto::droid_session::{DroidSessionAction, SessionLoop};
use zeron_rpc::methods;

use super::Shell;
use crate::{
    harness::loops::{self, TextTone, Tone},
    icons::{self, icon},
    popover,
    theme::Theme,
};

/// A list row's height (`Jdo`).
const ROW_HEIGHT: f32 = 44.0;

/// The loop dot (`Xdo`): 6 px, its tone's colour, pulsing while a loop
/// runs (`Qyl`: opacity 1 → 0.3 → 1 every 1.4 s; still under reduced motion).
fn loop_dot(id: SharedString, color: Hsla, pulsing: bool, reduced_motion: bool) -> AnyElement {
    let dot = div().flex_none().size(px(6.0)).rounded_full().bg(color);
    if !pulsing || reduced_motion {
        return dot.into_any_element();
    }
    dot.with_animation(
        id,
        gpui::Animation::new(std::time::Duration::from_millis(1400)).repeat(),
        |el, t| el.opacity(0.3 + 0.7 * (std::f32::consts::TAU * t).cos().mul_add(0.5, 0.5)),
    )
    .into_any_element()
}

fn dot(theme: &Theme, tone: Tone) -> Hsla {
    match tone {
        Tone::Live => theme.accent,
        Tone::Idle => theme.text_faint,
        Tone::Error => theme.danger,
    }
}

impl Shell {
    /// The pill and, while open, its list; nothing when the session has no
    /// loops.
    pub(super) fn droid_loops(&mut self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let watch = self.droid_session.as_mut()?;
        let state = watch.state.as_ref()?;
        let Some(label) = loops::label(&state.loops) else {
            watch.loops_open = false;
            return None;
        };
        let (tone, pulsing) = loops::pill_tone(&state.loops);
        let rows = loops::sorted(&state.loops);
        let stale = state.loops_stale;
        let open = watch.loops_open;
        let pending = watch.pending_loops.clone();
        let pill = div()
            .id("loop-indicator")
            .flex()
            .items_center()
            .gap(px(6.0))
            .h(px(24.0))
            .px(px(10.0))
            .rounded_full()
            .border_1()
            .border_color(theme.border)
            .bg(theme.surface_raised)
            .cursor_pointer()
            .hover(|style| style.bg(theme.glass_hover()))
            .child(loop_dot("loop-indicator-dot".into(), dot(theme, tone), pulsing, self.reduced_motion))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text)
                    .child(SharedString::from(label)),
            )
            .on_click(cx.listener(|this, _, _, cx| {
                if let Some(watch) = this.droid_session.as_mut() {
                    watch.loops_open = !watch.loops_open;
                }
                cx.notify();
            }));
        let mut root = div().relative().flex().justify_end().child(pill);
        if open {
            let header = div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .px(px(8.0))
                .py(px(4.0))
                .text_size(crate::typography::ui_rems(11.5))
                .child(
                    div()
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(theme.text_faint)
                        .child(SharedString::from(loops::SCHEDULED_LOOPS.to_uppercase())),
                )
                .child(
                    div()
                        .text_color(if stale { theme.danger } else { theme.text_faint })
                        .child(SharedString::from(if stale {
                            loops::COULD_NOT_REFRESH.to_owned()
                        } else {
                            rows.len().to_string()
                        })),
                );
            let visible = rows.len().min(loops::VISIBLE_ROWS) as f32;
            let list = div()
                .id("loop-indicator-rows")
                .max_h(px(visible * ROW_HEIGHT))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .children(rows.into_iter().map(|l| {
                    let busy = pending.contains(&l.id);
                    self.render_loop_row(l, busy, theme, cx)
                }));
            let card = popover::popover_card(theme)
                .id("loop-indicator-card")
                .w(px(340.0))
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(header)
                .child(list)
                .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                    if let Some(watch) = this.droid_session.as_mut() {
                        watch.loops_open = false;
                    }
                    cx.notify();
                }));
            root = root.child(popover::anchored_menu_above_end(
                "loop-indicator-menu",
                card.into_any_element(),
                None,
            ));
        }
        Some(root.into_any_element())
    }

    fn render_loop_row(&self, l: SessionLoop, busy: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (status, text_tone) = loops::status(&l);
        let paused = l.status == "paused";
        let id = l.id.clone();
        let toggle_id = l.id.clone();
        let button = |key: String, tooltip: &'static str| {
            div()
                .id(SharedString::from(key))
                .size(px(26.0))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.0))
                .when(busy, |el| el.opacity(0.4))
                .when(!busy, |el| el.cursor_pointer().hover(|style| style.bg(theme.glass_hover())))
                .tooltip(crate::settings::widgets::text_tooltip_above(tooltip))
        };
        // Factory's Pause glyph: two bars.
        let pause_glyph = div()
            .flex()
            .gap(px(3.0))
            .child(div().w(px(3.0)).h(px(10.0)).rounded(px(1.0)).bg(theme.text_muted))
            .child(div().w(px(3.0)).h(px(10.0)).rounded(px(1.0)).bg(theme.text_muted));
        let toggle = if paused {
            button(format!("loop-resume-{}", l.id), loops::RESUME_LOOP)
                .child(icon(icons::ACTION_PLAY).size(px(14.0)).text_color(theme.text_muted))
        } else {
            button(format!("loop-pause-{}", l.id), loops::PAUSE_LOOP).child(pause_glyph)
        }
        .when(!busy, |el| {
            el.on_click(cx.listener(move |this, _, _, cx| {
                let cron_id = toggle_id.clone();
                let action = if paused {
                    DroidSessionAction::ResumeLoop { cron_id }
                } else {
                    DroidSessionAction::PauseLoop { cron_id }
                };
                this.update_droid_loop(toggle_id.clone(), action, cx);
            }))
        });
        let stop = button(format!("loop-stop-{}", l.id), loops::STOP_LOOP)
            .child(icon(icons::TRASH_BIN_MINIMALISTIC).size(px(14.0)).text_color(theme.text_muted))
            .when(!busy, |el| {
                el.on_click(cx.listener(move |this, _, _, cx| {
                    this.update_droid_loop(id.clone(), DroidSessionAction::StopLoop { cron_id: id.clone() }, cx);
                }))
            });
        div()
            .h(px(ROW_HEIGHT))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(8.0))
            .px(px(8.0))
            .rounded(px(8.0))
            .hover(|style| style.bg(theme.glass_hover()))
            .child(loop_dot(
                SharedString::from(format!("loop-dot-{}", l.id)),
                dot(theme, loops::tone(&l)),
                l.status == "running",
                self.reduced_motion,
            ))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(
                        div()
                            .truncate()
                            .text_size(crate::typography::ui_rems(12.5))
                            .text_color(theme.text)
                            .child(SharedString::from(loops::title(&l))),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(crate::typography::ui_rems(11.5))
                            .text_color(match text_tone {
                                TextTone::Accent => theme.accent,
                                TextTone::Muted => theme.text_muted,
                                TextTone::Error => theme.danger,
                            })
                            .child(SharedString::from(status)),
                    ),
            )
            .child(div().flex_none().flex().gap(px(2.0)).child(toggle).child(stop))
            .into_any_element()
    }

    /// Pause, resume or stop a loop on the session's daemon; its row waits
    /// until the daemon answers, and a refusal shows (`Btu`'s `p`).
    fn update_droid_loop(&mut self, cron_id: String, action: DroidSessionAction, cx: &mut Context<Self>) {
        let Some((_, session, device)) = self.droid_session_target(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(watch) = self.droid_session.as_mut() {
            watch.pending_loops.push(cron_id.clone());
        }
        cx.notify();
        let mut params = serde_json::json!({ "sessionId": session, "action": action });
        if let Some(device) = device {
            params["targetDeviceId"] = serde_json::json!(device);
        }
        cx.spawn(async move |this, cx| {
            let done = engine.client().call(methods::DROID_SESSION_ACTION, params).await;
            this.update(cx, |shell, cx| {
                if let Some(watch) = shell.droid_session.as_mut() {
                    watch.pending_loops.retain(|id| *id != cron_id);
                }
                if let Err(error) = done {
                    crate::toast::error(cx, format!("Droid: {error}"));
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}
