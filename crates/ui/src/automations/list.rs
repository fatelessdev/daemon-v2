//! The list (`automationsV2`, R:764790-766300; `automationsTable`,
//! R:169249-169835): heading with refresh and + New automation, search, the
//! trigger filter, then Title · Trigger type · Runs on with each row's status
//! dot and `···` menu. Empty, it offers Browse templates and Create with Droid.
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder as _, px,
};

use super::model::{self, Row, Status, TriggerFilter};
use super::page::{AutomationsPage, Dialog, Screen};
use super::parts;
use crate::icons::{self, icon};
use crate::popover;
use crate::settings::widgets;
use crate::theme::Theme;

/// Column widths after the title (Trigger type, Runs on, the menu).
const WIDTHS: [f32; 3] = [180.0, 180.0, 28.0];

impl AutomationsPage {
    fn runs_on(&self, row: &Row, cx: &gpui::App) -> String {
        let state = self.state.read(cx);
        if state.local_device_id.as_deref() == Some(row.device.as_str()) {
            "This machine".into()
        } else {
            state.device_name(&row.device).unwrap_or(&row.device).to_owned()
        }
    }

    pub(super) fn render_list(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let query = self.search.text(cx);
        let all = self.rows();
        let rows: Vec<Row> = all
            .iter()
            .filter(|row| self.trigger.admits(row) && model::matches_search(row, &query))
            .cloned()
            .collect();
        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(16.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(widgets::page_header(theme, "Automations", None))
                    .child(
                        div()
                            .id("automations-refresh")
                            .size(px(28.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.0))
                            .cursor_pointer()
                            .hover(|style| style.bg(crate::theme::ink(0.04)))
                            .when(self.loading, |el| el.opacity(0.5))
                            .tooltip(widgets::text_tooltip("Refresh"))
                            .on_click(cx.listener(|page, _, _, cx| page.refresh(cx)))
                            .child(icon(icons::REFRESH).size(px(16.0)).text_color(theme.text_muted)),
                    ),
            )
            .child(
                popover::btn_primary(theme, "New automation")
                    .id("automations-new")
                    .on_click(cx.listener(|page, _, _, cx| page.show(Screen::Templates, cx))),
            );
        let filter_count = usize::from(self.trigger != TriggerFilter::All);
        let popup_theme = Theme::of(cx).for_popup();
        let filter = div()
            .relative()
            .child(
                div()
                    .id("automations-filter")
                    .size(px(34.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border)
                    .cursor_pointer()
                    .when(filter_count > 0 || self.trigger_menu.is_open(), |el| el.bg(theme.glass_hover()))
                    .hover(|style| style.bg(theme.glass_hover()))
                    .tooltip(widgets::text_tooltip(if filter_count > 0 {
                        "Filter automations, 1 applied"
                    } else {
                        "Filter automations"
                    }))
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        cx.listener(|page, _, window, _| {
                            window.prevent_default();
                            page.trigger_menu.note_trigger_press();
                        }),
                    )
                    .on_click(cx.listener(|page, _, _, cx| {
                        if page.trigger_menu.take_press_was_open() {
                            page.close_trigger_menu(cx);
                        } else {
                            page.trigger_menu.open(());
                            cx.notify();
                        }
                    }))
                    .child(icon(icons::TUNING).size(px(15.0)).text_color(theme.text_muted)),
            )
            .when(self.trigger_menu.get().is_some(), |el| {
                let theme = &popup_theme;
                el.child(popover::anchored_menu_below(
                    "automations-filter-menu-layer",
                    popover::popover_card(theme)
                        .id("automations-filter-menu")
                        .w(px(200.0))
                        .p(px(6.0))
                        .child(div().px(px(8.0)).py(px(4.0)).child(parts::label("Trigger type", theme)))
                        .children(TriggerFilter::ALL.into_iter().map(|option| {
                            let picked = self.trigger == option;
                            popover::menu_row(theme, picked, format!("automations-trigger-{option:?}"))
                                .id(SharedString::from(format!("automations-trigger-{option:?}")))
                                .gap(px(8.0))
                                .when(option == TriggerFilter::Scheduled, |el| {
                                    el.child(icon(icons::CALENDAR).size(px(13.0)).text_color(theme.text_muted))
                                })
                                .child(div().flex_1().child(option.label()))
                                .when(picked, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted)))
                                .on_click(cx.listener(move |page, _, _, cx| {
                                    page.trigger = option;
                                    page.close_trigger_menu(cx);
                                }))
                        }))
                        .on_mouse_down_out(cx.listener(|page, _, _, cx| page.close_trigger_menu(cx)))
                        .into_any_element(),
                    self.trigger_menu.closing_since(),
                ))
            });
        let search = div()
            .mt(px(20.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .w(px(300.0))
                    .h(px(34.0))
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.input_glass_bg())
                    .child(icon(icons::MAGNIFER).size(px(13.0)).text_color(theme.text_faint))
                    .child(div().flex_1().min_w_0().text_size(crate::typography::ui_rems(13.0)).child(self.search.input.clone())),
            )
            .child(filter);
        let body = if all.is_empty() {
            self.render_list_empty(theme, cx)
        } else if rows.is_empty() {
            div()
                .mt(px(24.0))
                .px(px(8.0))
                .text_size(crate::typography::ui_rems(13.0))
                .text_color(theme.text_muted)
                .child("No automations match the current filters")
                .into_any_element()
        } else {
            let label = |text: &'static str| {
                div()
                    .text_size(crate::typography::ui_rems(12.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(theme.text_muted)
                    .child(text)
            };
            widgets::section_card(theme)
                .mt(px(14.0))
                .child(
                    div()
                        .px(px(16.0))
                        .h(px(36.0))
                        .flex()
                        .items_center()
                        .gap(px(Theme::SPACE_LG))
                        .child(label("Title").flex_1().min_w_0())
                        .child(label("Trigger type").w(px(WIDTHS[0])).flex_none())
                        .child(label("Runs on").w(px(WIDTHS[1])).flex_none())
                        .child(div().w(px(WIDTHS[2])).flex_none()),
                )
                .children(rows.iter().enumerate().map(|(ix, row)| self.render_row(row, ix, ix + 1 == rows.len(), theme, cx)))
                .into_any_element()
        };
        let failed: Vec<String> = {
            let state = self.state.read(cx);
            self.listed
                .iter()
                .filter(|(_, result)| result.is_err())
                .map(|(device, _)| state.device_name(device).unwrap_or(device).to_owned())
                .collect()
        };
        div()
            .child(header)
            .child(search)
            .child(body)
            .when(!failed.is_empty(), |el| {
                el.child(
                    div()
                        .mt(px(12.0))
                        .px(px(8.0))
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_faint)
                        .child(SharedString::from(format!("Couldn't load automations on {}.", failed.join(", ")))),
                )
            })
            .into_any_element()
    }

    /// `V4d`: no automations yet.
    fn render_list_empty(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        if self.loading && self.listed.is_empty() {
            return parts::muted("Loading automations…", theme).mt(px(24.0)).px(px(8.0)).into_any_element();
        }
        parts::card(theme)
            .mt(px(24.0))
            .p(px(28.0))
            .flex()
            .flex_col()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(14.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .child("No automations yet"),
            )
            .child(parts::muted("Start from a template, or describe the job and Droid sets it up with you.", theme))
            .child(
                div()
                    .mt(px(8.0))
                    .flex()
                    .gap(px(8.0))
                    .child(
                        popover::btn_primary(theme, "Browse templates")
                            .id("automations-empty-browse")
                            .on_click(cx.listener(|page, _, _, cx| page.show(Screen::Templates, cx))),
                    )
                    .child(
                        popover::btn_ghost(theme, "Create with Droid", "automations-empty-droid")
                            .id("automations-empty-droid")
                            .on_click(cx.listener(|page, _, _, cx| page.open_create_with_droid(cx))),
                    ),
            )
            .into_any_element()
    }

    fn render_row(&mut self, row: &Row, ix: usize, last: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let key = (row.device.clone(), row.id.clone());
        let status = Status::of(row);
        let pausing = self.pausing.get(&key).copied();
        let tooltip = match pausing {
            Some(true) => "Pausing…",
            Some(false) => "Resuming…",
            None => status.label(),
        };
        let indicator = div()
            .id(("automation-status", ix))
            .size(px(12.0))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .tooltip(widgets::text_tooltip(tooltip))
            .child(if pausing.is_some() || status == Status::Running || status == Status::Creating {
                crate::loaders::ring_spinner(SharedString::from(format!("automation-spinner-{ix}")), 10.0, parts::tone_color(status.tone(), theme))
                    .into_any_element()
            } else {
                parts::dot(parts::tone_color(status.tone(), theme)).into_any_element()
            });
        let menu_mounted = self.menu.get() == Some(&key);
        let menu_open = self.menu.as_open() == Some(&key);
        let open_row = row.clone();
        let menu_key = key.clone();
        let press_key = key.clone();
        let cell = |text: String, width: f32| {
            div()
                .w(px(width))
                .flex_none()
                .min_w_0()
                .truncate()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(theme.text_muted)
                .child(SharedString::from(text))
        };
        div()
            .id(("automation-row", ix))
            .relative()
            .px(px(16.0))
            .h(px(42.0))
            .border_t_1()
            .border_color(widgets::row_divider(theme))
            .when(last, |el| el.rounded_b(px(12.0)))
            .flex()
            .items_center()
            .gap(px(Theme::SPACE_LG))
            .cursor_pointer()
            .hover(|style| style.bg(theme.glass_hover()))
            .on_click(cx.listener(move |page, _, _, cx| page.open_row(&open_row, cx)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(indicator)
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(13.0))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(theme.text)
                            .child(SharedString::from(row.name.clone())),
                    ),
            )
            .child(
                div()
                    .w(px(WIDTHS[0]))
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.text_muted)
                    .child(icon(icons::CALENDAR).size(px(13.0)).text_color(theme.text_muted))
                    .child("Scheduled"),
            )
            .child(cell(self.runs_on(row, cx), WIDTHS[1]))
            .child(
                div()
                    .id(("automation-menu", ix))
                    .relative()
                    .size(px(WIDTHS[2]))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(6.0))
                    .when(menu_open, |el| el.bg(theme.glass_hover()))
                    .hover(|style| style.bg(theme.glass_hover()))
                    .tooltip(widgets::text_tooltip("Automation actions"))
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        cx.listener(move |page, _, window, _| {
                            window.prevent_default();
                            page.menu.note_trigger_press_matching(|open| *open == press_key);
                        }),
                    )
                    .on_click(cx.listener(move |page, _, _, cx| {
                        cx.stop_propagation();
                        if page.menu.take_press_was_open() {
                            page.close_row_menu(cx);
                        } else {
                            page.menu.open(menu_key.clone());
                            cx.notify();
                        }
                    }))
                    .child(icon(icons::MORE_HORIZONTAL).size(px(15.0)).text_color(theme.text_muted))
                    .when(menu_mounted, |el| el.child(self.row_menu_layer(row, cx))),
            )
            .into_any_element()
    }

    pub(super) fn close_trigger_menu(&mut self, cx: &mut Context<Self>) {
        if self.trigger_menu.begin_close() {
            popover::reap_popup(cx, |page: &mut Self| &mut page.trigger_menu);
        }
        cx.notify();
    }

    pub(super) fn close_row_menu(&mut self, cx: &mut Context<Self>) {
        if self.menu.begin_close() {
            popover::reap_popup(cx, |page: &mut Self| &mut page.menu);
        }
        cx.notify();
    }

    /// The row's menu in Zeron's floating layer, under its trigger's right
    /// edge: frosted, and above everything the page draws.
    pub(super) fn row_menu_layer(&mut self, row: &Row, cx: &mut Context<Self>) -> AnyElement {
        let closing = self.menu.closing_since();
        let theme = Theme::of(cx).for_popup();
        let menu = self.render_row_menu(row, &theme, cx);
        popover::anchored_menu_below_end("automation-row-menu-layer", menu.into_any_element(), closing)
    }

    /// The row's menu (`Z1e` with the Scheduled list `xbr`, minus Share,
    /// Fork and Connect): Run now, Edit with session, Pause / Resume, Delete.
    /// While its setup runs, all but Delete wait (`pendingTooltip`).
    fn render_row_menu(&mut self, row: &Row, theme: &Theme, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        let pending = row.pending.is_some() || row.listing.is_none();
        let item = |id: &'static str, glyph: &'static str, label: &'static str, danger: bool, disabled: bool| {
            popover::menu_row(theme, false, id)
                .id(id)
                .gap(px(10.0))
                .when(disabled, |el| el.opacity(0.45))
                .when(disabled, |el| el.tooltip(widgets::text_tooltip("Automation setup is still in progress.")))
                .child(icon(glyph).size(px(14.0)).text_color(if danger { theme.danger } else { theme.text_muted }))
                .child(div().text_color(if danger { theme.danger } else { theme.text }).child(label))
        };
        let (run_row, edit_row, pause_row, delete_row) = (row.clone(), row.clone(), row.clone(), row.clone());
        let paused = row.paused();
        popover::popover_card(theme)
            .id("automation-row-menu")
            .w(px(210.0))
            .p(px(6.0))
            .child(item("automation-run-now", icons::ACTION_PLAY, "Run now", false, pending).when(!pending, |el| {
                el.on_click(cx.listener(move |page, _, _, cx| {
                    cx.stop_propagation();
                    page.run_now(&run_row, cx)
                }))
            }))
            .child(item("automation-edit-session", icons::PEN, "Edit with session", false, pending).when(!pending, |el| {
                el.on_click(cx.listener(move |page, _, _, cx| {
                    cx.stop_propagation();
                    page.open_improve(edit_row.clone(), cx)
                }))
            }))
            .child(
                item(
                    "automation-pause",
                    if paused { icons::SUN } else { icons::MOON },
                    if paused { "Resume" } else { "Pause" },
                    false,
                    pending,
                )
                .when(!pending, |el| {
                    el.on_click(cx.listener(move |page, _, _, cx| {
                        cx.stop_propagation();
                        page.pause_or_resume(&pause_row, cx)
                    }))
                }),
            )
            .child(popover::menu_separator())
            .child(item("automation-delete", icons::TRASH_BIN_MINIMALISTIC, "Delete", true, false).on_click(cx.listener(
                move |page, _, _, cx| {
                    cx.stop_propagation();
                    page.menu = Default::default();
                    page.dialog = Some(Dialog::Delete(delete_row.clone()));
                    cx.notify();
                },
            )))
            .on_mouse_down_out(cx.listener(|page, _, _, cx| page.close_row_menu(cx)))
    }
}
