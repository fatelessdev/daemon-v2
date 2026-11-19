//! Reopening a closed harness tab: the right pane's `+` menu and empty state
//! offer the session kind's tabs, as Factory's launcher does (R:784890-784909,
//! labels `l6u` I:3697). Factory's order is Agents, PRs, then the common
//! surfaces, then Automations.
use super::*;
use crate::harness::tabs::{HarnessTab, LauncherRow};

/// A launcher row's name, with its description beneath when it has one.
pub(super) fn launcher_label(title: &'static str, description: Option<&'static str>, theme: &Theme) -> gpui::Div {
    div()
        .min_w_0()
        .flex()
        .flex_col()
        .child(SharedString::from(title))
        .when_some(description, |el, line| {
            el.child(
                div()
                    .text_size(crate::typography::ui_rems(11.5))
                    .text_color(theme.text_muted)
                    .child(SharedString::from(line)),
            )
        })
}

impl Shell {
    /// The tabs this session kind offers, `Automations` last among them.
    pub(super) fn harness_launcher_tabs(&self, cx: &App) -> Vec<HarnessTab> {
        if let Some(chat) = self.mission_v2_chat(cx) {
            // A Ledger workstream's Migration tab comes first (`l2`, R:906508).
            let ledger = self
                .mission_v2
                .as_ref()
                .filter(|view| view.chat_id == chat)
                .and_then(|view| view.listing.as_ref())
                .is_some_and(|listing| listing.ledger);
            return ledger
                .then_some(HarnessTab::Progress)
                .into_iter()
                .chain(HarnessTab::WORKSTREAM)
                .collect();
        }
        let state = self.state.read(cx);
        let mission = self.mission_chat(cx).is_some()
            || state
                .selected_chat
                .as_deref()
                .is_some_and(|chat| crate::mission_control::is_mission_chat(&state, chat));
        if mission {
            return vec![HarnessTab::Mission];
        }
        if self.droid_subagents_tab(cx) {
            return vec![HarnessTab::Subagents];
        }
        Vec::new()
    }

    /// The line under each launcher row: Factory's in harness mode, none in
    /// Zeron mode ([`crate::harness::tabs::launcher_description`]).
    pub(super) fn launcher_describer(&self, cx: &App) -> impl Fn(LauncherRow) -> Option<&'static str> + use<> {
        let harness = self.state.read(cx).mode.is_harness();
        let workstream = self.mission_v2_chat(cx).is_some();
        move |row| harness.then(|| crate::harness::tabs::launcher_description(row, workstream)).flatten()
    }

    /// Show `tab`, adding it back if it was closed.
    pub(super) fn open_harness_tab(&mut self, tab: HarnessTab, window: &mut Window, cx: &mut Context<Self>) {
        if tab == HarnessTab::Mission {
            let selected = self.state.read(cx).selected_chat.clone();
            if let Some(chat) = self.mission_chat(cx).or(selected) {
                self.open_mission_control(chat, window, cx);
            }
            return;
        }
        if let Some(chat) = self.mission_v2_chat(cx) {
            self.ensure_mission_v2(&chat, cx);
        }
        self.set_surfaces_open(true, cx);
        let key = self.panel_key(cx);
        push_unique_right_surface(self.right_tabs.entry(key).or_default(), RightSurface::Harness(tab));
        self.set_right_active(RightSurface::Harness(tab), cx);
        cx.notify();
    }

    /// `tab`'s row in the `+` menu.
    pub(super) fn harness_plus_row(
        &mut self,
        tab: HarnessTab,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        popover::menu_row(theme, false, tab.id())
            .id(tab.id())
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_harness_tab(tab, window, cx);
                this.close_right_plus(cx);
            }))
            .child(icon(tab.icon()).size(px(13.0)).text_color(theme.text_muted))
            .child(launcher_label(tab.label(), self.launcher_describer(cx)(LauncherRow::Harness(tab)), theme))
    }
}
