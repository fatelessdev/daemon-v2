//! Harness mode: a Droid chat's access chip is Factory's autonomy control
//! (`chat.chatComposerAutonomyMenuV3`): the chip names the level ("Medium
//! Autonomy"), its menu is "Autonomy level" with Droid's four levels, and
//! Ctrl+L cycles them. Spec stays a toggle of its own (Factory's
//! `modes.spec`). Zeron's three access modes can't say Medium, so the level
//! lives in the chat's model options ([`zeron_proto::droid_session::Autonomy`])
//! with the nearest access mode beside it for the rest of Zeron.
use gpui::{
    AnyElement, App, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder, px,
};
use zeron_proto::{HarnessId, droid_session::Autonomy};

use super::Pickers;
use crate::{popover, theme::Theme};

impl Pickers {
    /// The access chip and menu are Droid's autonomy controls.
    pub(crate) fn droid_controls(&self, cx: &App) -> bool {
        self.title.is_none()
            && self.state.read(cx).mode.is_harness()
            && self.effective_harness(cx) == Some(HarnessId::Droid)
    }

    /// The chat's level, else the draft's.
    pub(super) fn effective_autonomy(&self, cx: &App) -> Autonomy {
        match self.state.read(cx).selected_chat_row() {
            Some(chat) => chat
                .config
                .as_ref()
                .map_or(Autonomy::Off, |c| Autonomy::of(&c.model_options, c.access)),
            None => self
                .config
                .autonomy
                .unwrap_or_else(|| Autonomy::of(&Default::default(), self.effective_access(cx))),
        }
    }

    /// Rows above Spec in the access menu.
    pub(super) fn access_row_count(&self, cx: &App) -> usize {
        if self.droid_controls(cx) {
            Autonomy::ALL.len()
        } else {
            self.offered_access(cx).len()
        }
    }

    pub(super) fn pick_autonomy(&mut self, level: Autonomy, cx: &mut Context<Self>) {
        if self.state.read(cx).selected_chat.is_some() {
            self.update_chat_config(cx, move |config| {
                config.model_options.insert(
                    zeron_proto::droid_session::AUTONOMY_OPTION.into(),
                    serde_json::Value::String(level.wire().into()),
                );
                config.access = level.access();
            });
        } else {
            self.config.autonomy = Some(level);
            self.config.access = Some(level.access());
        }
        cx.notify();
    }

    /// Ctrl+L: the next level, as Factory's composer cycles it.
    pub fn cycle_autonomy(&mut self, cx: &mut Context<Self>) -> bool {
        if !self.droid_controls(cx) {
            return false;
        }
        let next = self.effective_autonomy(cx).next();
        self.pick_autonomy(next, cx);
        true
    }

    /// Shift+Tab: Spec mode on or off, as Factory's composer toggles it
    /// (`toggleSpecModeShiftTab`).
    pub fn toggle_spec(&mut self, cx: &mut Context<Self>) -> bool {
        if !self.droid_controls(cx) {
            return false;
        }
        self.toggle_plan(cx);
        true
    }

    /// The menu's four levels, Factory's heading over them.
    pub(super) fn render_autonomy_rows(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let current = self.effective_autonomy(cx);
        let active = self.active;
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(
                div()
                    .px(px(10.0))
                    .pt(px(4.0))
                    .pb(px(2.0))
                    .text_size(crate::typography::ui_rems(11.0))
                    .text_color(theme.text_muted)
                    .child(SharedString::from("Autonomy level")),
            )
            .children(Autonomy::ALL.into_iter().enumerate().map(|(ix, level)| {
                let selected = level == current;
                popover::menu_row_nav(theme, selected, ix == active, format!("autonomy-row-{ix}"))
                    .id(("autonomy-row", ix))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.pick_autonomy(level, cx);
                        this.animate_close(cx);
                    }))
                    .child(super::access_row_text(level.label(), level.description(), theme))
                    .when(selected, |row| {
                        row.child(
                            crate::icons::icon(crate::icons::CHECK)
                                .size(px(14.0))
                                .flex_none()
                                .text_color(theme.text_muted),
                        )
                    })
            }))
            .into_any_element()
    }
}

/// Ctrl+L, Factory's "Cycle autonomy level" (`cycleAutonomyLevelCtrlL`).
pub fn cycles_autonomy(keystroke: &gpui::Keystroke) -> bool {
    let m = &keystroke.modifiers;
    keystroke.key == "l" && m.control && !m.shift && !m.alt && !m.platform
}

/// Shift+Tab, Factory's "Toggle Spec mode" (`toggleSpecModeShiftTab`).
pub fn toggles_spec(keystroke: &gpui::Keystroke) -> bool {
    let m = &keystroke.modifiers;
    keystroke.key == "tab" && m.shift && !m.control && !m.alt && !m.platform
}

/// The chip's label for a level (Factory's `triggerLabel`: the level).
pub(super) fn chip_label(level: Autonomy) -> SharedString {
    SharedString::from(level.label())
}
