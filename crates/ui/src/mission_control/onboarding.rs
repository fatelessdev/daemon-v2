//! Droid's `MissionOnboardingModal`: shown before a chat first becomes a
//! mission on a device, and before a mission in a folder whose readiness
//! warning was never acknowledged. Enter continues, Esc stays a normal chat.
//! With no report the gate offers to run one, on a low score to fix it
//! (desktop's modal `x4c` / `w4c`, R:791278-791318, in its words). Both send
//! Droid's command as its terminal does (`app.tsx` `onRunReport` / `onFixReport`).
use gpui::{
    Context, EventEmitter, FocusHandle, Focusable, InteractiveElement, IntoElement, KeyDownEvent,
    ParentElement, Render, StatefulInteractiveElement, Styled, Window, div,
    prelude::FluentBuilder as _, px,
};
use zeron_harness::droid::readiness::{Gate, GateState};

use super::Palette;
use crate::theme::Theme;

pub enum OnboardingEvent {
    Continue,
    Cancel,
    RunReport,
    FixReport,
}

pub struct MissionOnboarding {
    first_time: bool,
    gate: Option<Gate>,
    focus: FocusHandle,
}

impl EventEmitter<OnboardingEvent> for MissionOnboarding {}

impl Focusable for MissionOnboarding {
    fn focus_handle(&self, _: &gpui::App) -> FocusHandle {
        self.focus.clone()
    }
}

impl MissionOnboarding {
    pub fn new(first_time: bool, gate: Option<Gate>, cx: &mut Context<Self>) -> Self {
        Self {
            first_time,
            gate,
            focus: cx.focus_handle(),
        }
    }

    fn gate_state(&self) -> Option<GateState> {
        self.gate.as_ref().map(|gate| gate.state)
    }

    fn on_key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        match event.keystroke.key.as_str() {
            "enter" => cx.emit(OnboardingEvent::Continue),
            "escape" => cx.emit(OnboardingEvent::Cancel),
            "r" if self.gate_state() == Some(GateState::NoReport) => {
                cx.emit(OnboardingEvent::RunReport)
            }
            "f" if self.gate_state() == Some(GateState::LowScore) => {
                cx.emit(OnboardingEvent::FixReport)
            }
            _ => return,
        }
        cx.stop_propagation();
    }
}

impl Render for MissionOnboarding {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).for_popup();
        let p = Palette::of(&theme);
        let line = |text: &'static str, color| {
            div()
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(color)
                .child(text)
        };
        let heading = |text: &'static str| {
            div()
                .mt(px(10.0))
                .text_size(crate::typography::ui_rems(13.0))
                .font_weight(gpui::FontWeight::SEMIBOLD)
                .text_color(p.emphasis)
                .child(text)
        };
        let onboarding = self.first_time.then(|| {
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(15.0))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(p.active)
                        .child("Missions - Autonomous Multi-Agent Execution"),
                )
                .child(heading("How it works:"))
                .child(line(" 1. Describe your goal", p.emphasis))
                .child(line(" 2. Review and approve the mission plan", p.emphasis))
                .child(line(" 3. Droid executes features autonomously", p.emphasis))
                .child(line(" 4. Validation occurs at milestones", p.emphasis))
                .child(heading("Key concepts:"))
                .child(line(
                    " • Orchestrator - Plans and manages the mission",
                    p.emphasis,
                ))
                .child(line(" • Workers - Execute individual features", p.emphasis))
                .child(line(
                    " • Milestones - Groups of features with validation",
                    p.emphasis,
                ))
                .child(heading("Warnings:"))
                .child(line(
                    " • Not for simple tasks - designed for complex, multi-step work",
                    p.paused,
                ))
                .child(line(
                    " • Runs for multiple hours or days autonomously",
                    p.paused,
                ))
                .child(line(
                    " • Significantly higher usage compared to regular sessions",
                    p.paused,
                ))
        });
        let gate = self.gate.as_ref().map(|Gate { warning, .. }| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .when(self.first_time, |d| d.mt(px(14.0)))
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(14.0))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(p.paused)
                        .child("Repository not agent-ready"),
                )
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(13.0))
                        .text_color(p.emphasis)
                        .child(warning.clone()),
                )
        });
        let continue_hint = if self.gate.is_some() {
            "proceed anyway"
        } else {
            "continue"
        };
        let cancel_hint = if self.gate.is_some() && !self.first_time {
            "cancel"
        } else {
            "return to default session"
        };
        div()
            .id("mission-onboarding")
            .key_context("MissionOnboarding")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::on_key))
            .w(px(620.0))
            .max_w_full()
            .flex()
            .flex_col()
            // Zeron's dialog card (`popover::dialog_card`), wider for the copy.
            .rounded(px(16.0))
            .border_1()
            .border_color(crate::theme::hairline(0.10))
            .bg(crate::popover::surface_bg(&theme))
            .when(!theme.is_frost(), |el| el.shadow_lg())
            .p(px(20.0))
            .children(onboarding)
            .children(gate)
            .child(
                div()
                    .mt(px(18.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        super::chip(
                            "mission-onboarding-cancel",
                            format!("Esc · {cancel_hint}"),
                            false,
                            &theme,
                        )
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(OnboardingEvent::Cancel))),
                    )
                    .when(self.gate_state() == Some(GateState::NoReport), |el| {
                        el.child(
                            super::chip(
                                "mission-onboarding-run-report",
                                "R · Run agent readiness report",
                                false,
                                &theme,
                            )
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(OnboardingEvent::RunReport))),
                        )
                    })
                    .when(self.gate_state() == Some(GateState::LowScore), |el| {
                        el.child(
                            super::chip(
                                "mission-onboarding-fix-report",
                                "F · Fix agent readiness report",
                                false,
                                &theme,
                            )
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(OnboardingEvent::FixReport))),
                        )
                    })
                    .child(
                        super::chip(
                            "mission-onboarding-continue",
                            format!("Enter · {continue_hint}"),
                            true,
                            &theme,
                        )
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(OnboardingEvent::Continue))),
                    ),
            )
    }
}
