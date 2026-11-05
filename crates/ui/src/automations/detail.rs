//! One automation (`automationScheduleDetailPage`, R:748507-750000): the
//! breadcrumb, Edit and `···`; its title, calendar mark and chip; Overview
//! (Triggers, Configuration, Events) and Dashboard (the run's page, Recent
//! runs). Edit turns the page into Factory's form (`V_d`, R:746742).
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder as _, px,
};
use zeron_proto::automation::AutomationRun;

use super::model::{self, Chip, Outcome, Row};
use super::page::{AutomationsPage, DetailTab, Screen, Select};
use super::{parts, schedule};
use crate::icons::{self, icon};
use crate::popover;
use crate::settings::widgets;
use crate::theme::Theme;

impl AutomationsPage {
    pub(super) fn render_detail(
        &mut self,
        device: &str,
        id: &str,
        tab: DetailTab,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(row) = self.row(device, id) else {
            return div()
                .child(self.render_crumbs(&[("Automations", true)], "Automation", theme, cx))
                .child(parts::muted(if self.loading { "Loading…" } else { "This automation is gone." }, theme).mt(px(24.0)))
                .into_any_element();
        };
        let editing = self.edit.is_some();
        let chip = Chip::of(&row);
        let chip_color = match chip {
            Chip::Active => theme.success,
            Chip::Paused => theme.text_faint,
            Chip::ActiveDegraded => theme.warning,
            Chip::Creating => theme.accent,
        };
        let changed = self.edit_changed(cx);
        let valid = self.edit_update(cx).is_some();
        let saving = self.edit.as_ref().is_some_and(|f| f.saving);
        let actions = if editing {
            div()
                .flex()
                .gap(px(8.0))
                .child(
                    popover::btn_ghost(theme, "Cancel", "automation-edit-cancel")
                        .id("automation-edit-cancel")
                        .on_click(cx.listener(|page, _, _, cx| {
                            page.edit = None;
                            cx.notify();
                        })),
                )
                .child(
                    popover::btn_primary(theme, if saving { "Saving..." } else { "Save" })
                        .id("automation-edit-save")
                        .when(!changed || !valid || saving, |el| el.opacity(0.5))
                        .when(!changed, |el| el.tooltip(widgets::text_tooltip("No changes have been made")))
                        .when(changed && valid && !saving, |el| {
                            el.on_click(cx.listener(|page, _, _, cx| page.save_edit(cx)))
                        }),
                )
                .into_any_element()
        } else {
            let edit_row = row.clone();
            popover::btn_ghost(theme, "Edit", "automation-edit")
                .id("automation-edit")
                .when(row.listing.is_none(), |el| el.opacity(0.5))
                .on_click(cx.listener(move |page, _, _, cx| page.start_edit(&edit_row, cx)))
                .into_any_element()
        };
        let key = (row.device.clone(), row.id.clone());
        let menu_mounted = self.menu.get() == Some(&key);
        let press_key = key.clone();
        let more = div()
            .relative()
            .child(
                div()
                    .id("automation-detail-menu")
                    .relative()
                    .size(px(30.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border)
                    .cursor_pointer()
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
                        if page.menu.take_press_was_open() {
                            page.close_row_menu(cx);
                        } else {
                            page.menu.open(key.clone());
                            cx.notify();
                        }
                    }))
                    .child(icon(icons::MORE_HORIZONTAL).size(px(15.0)).text_color(theme.text_muted))
                    .when(menu_mounted, |el| el.child(self.row_menu_layer(&row, cx))),
            );
        let title_row = div()
            .mt(px(18.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .child(
                div()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(22.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child(SharedString::from(row.name.clone())),
                    )
                    .child(
                        div()
                            .size(px(26.0))
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.0))
                            .bg(theme.glass_hover())
                            .child(icon(icons::CALENDAR).size(px(14.0)).text_color(theme.text_muted)),
                    )
                    .child(
                        div()
                            .id("automation-chip")
                            .when_some(chip.tooltip(), |el, tip| el.tooltip(widgets::text_tooltip(tip)))
                            .child(parts::chip(chip.label(), chip_color)),
                    ),
            )
            .when(!editing, |el| el.child(more));
        let body = if editing {
            self.render_edit(theme, cx)
        } else {
            let tabs = div()
                .mt(px(18.0))
                .flex()
                .gap(px(20.0))
                .border_b_1()
                .border_color(theme.border)
                .children([(DetailTab::Overview, "Overview"), (DetailTab::Dashboard, "Dashboard")].into_iter().map(
                    |(which, label)| {
                        let on = which == tab;
                        let (device, id) = (row.device.clone(), row.id.clone());
                        div()
                            .id(SharedString::from(format!("automation-tab-{label}")))
                            .pb(px(10.0))
                            .cursor_pointer()
                            .text_size(crate::typography::ui_rems(13.0))
                            .text_color(if on { theme.text } else { theme.text_muted })
                            .when(on, |el| el.border_b_2().border_color(theme.accent))
                            .on_click(cx.listener(move |page, _, _, cx| {
                                page.show(Screen::Detail { device: device.clone(), id: id.clone(), tab: which }, cx)
                            }))
                            .child(label)
                    },
                ));
            let content = match tab {
                DetailTab::Overview => self.render_overview(&row, theme, cx),
                DetailTab::Dashboard => self.render_dashboard(&row, theme, cx),
            };
            div().child(tabs).child(content).into_any_element()
        };
        div()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(self.render_crumbs(&[("Automations", true)], &row.name, theme, cx))
                    .child(actions),
            )
            .child(title_row)
            .child(body)
            .into_any_element()
    }

    /// "Automations › …" (`automationBreadcrumbV2`); a linked crumb goes back.
    pub(super) fn render_crumbs(
        &self,
        links: &[(&'static str, bool)],
        last: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let mut row = div().flex().items_center().gap(px(8.0)).text_size(crate::typography::ui_rems(12.5));
        for (label, _) in links {
            let target = *label;
            row = row
                .child(
                    div()
                        .id(SharedString::from(format!("automation-crumb-{target}")))
                        .cursor_pointer()
                        .text_color(theme.text_muted)
                        .hover(|style| style.text_color(theme.text))
                        .on_click(cx.listener(move |page, _, _, cx| match target {
                            "Templates" => {
                                page.wizard = None;
                                page.show(Screen::Templates, cx)
                            }
                            _ => page.back_to_list(cx),
                        }))
                        .child(target),
                )
                .child(icon(icons::ALT_ARROW_RIGHT).size(px(10.0)).text_color(theme.text_faint));
        }
        row.child(
            div()
                .min_w_0()
                .truncate()
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text)
                .child(SharedString::from(last.to_owned())),
        )
    }

    fn kv(label: &'static str, value: AnyElement, theme: &Theme) -> gpui::Div {
        div()
            .h(px(44.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(24.0))
            .border_b_1()
            .border_color(widgets::row_divider(theme))
            .child(parts::label(label, theme).flex_none())
            .child(div().min_w_0().flex().justify_end().child(value))
    }

    fn value(text: impl Into<SharedString>, theme: &Theme) -> AnyElement {
        div()
            .min_w_0()
            .truncate()
            .text_size(crate::typography::ui_rems(13.0))
            .text_color(theme.text)
            .child(text.into())
            .into_any_element()
    }

    /// Overview: Triggers, Configuration (`dRo`, `cRo`), Events.
    fn render_overview(&mut self, row: &Row, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let listing = row.listing.clone();
        let (schedule_label, raw) = listing
            .as_ref()
            .and_then(|l| l.schedule.as_deref())
            .map(schedule::label)
            .unwrap_or_else(|| ("Not configured".into(), false));
        let model_label = listing
            .as_ref()
            .and_then(|l| l.model.clone())
            .map(|id| self.models.iter().find(|m| m.id == id).map_or(id, |m| m.label.clone()))
            .unwrap_or_else(|| "Default".into());
        let recent = self.runs.recent.clone();
        let last = model::last_run(&recent, listing.as_ref().and_then(|l| l.last_run_at.as_deref()));
        let rate = model::success_rate_7d(&recent, chrono::Utc::now());
        let section = |title: &'static str| {
            div()
                .mt(px(22.0))
                .mb(px(4.0))
                .text_size(crate::typography::ui_rems(13.5))
                .font_weight(gpui::FontWeight::MEDIUM)
                .child(title)
        };
        let left = div()
            .flex_1()
            .min_w_0()
            .child(section("Triggers"))
            .child(Self::kv(
                "Schedule",
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(crate::typography::ui_rems(13.0))
                    .when(raw, |el| el.font_family(theme.font_mono.clone()))
                    .child(SharedString::from(schedule_label))
                    .into_any_element(),
                theme,
            ))
            .child(Self::kv("Runs on", Self::value(self.runs_on_label(row, cx), theme), theme))
            .child(section("Configuration").mt(px(28.0)))
            .child(Self::kv("Model", Self::value(model_label, theme), theme))
            .child(Self::kv("Last run", Self::value(model::last_run_label(last), theme), theme))
            .child(Self::kv("Success rate (7d)", Self::value(model::success_rate_label(rate), theme), theme))
            .child(
                Self::kv(
                    "Prompt",
                    Self::value(
                        listing
                            .as_ref()
                            .and_then(|l| l.prompt.clone())
                            .map(|p| crate::transcript::single_line(&p))
                            .unwrap_or_default(),
                        theme,
                    ),
                    theme,
                )
                .border_b_0(),
            );
        div()
            .flex()
            .items_start()
            .gap(px(48.0))
            .child(left)
            .child(div().w(px(600.0)).flex_none().child(section("Events")).child(self.render_events(theme, cx)))
            .into_any_element()
    }

    fn runs_on_label(&self, row: &Row, cx: &gpui::App) -> String {
        let state = self.state.read(cx);
        if state.local_device_id.as_deref() == Some(row.device.as_str()) {
            "This machine".into()
        } else {
            state.device_name(&row.device).unwrap_or(&row.device).to_owned()
        }
    }

    fn outcome_chip(outcome: Outcome, event: bool, theme: &Theme) -> gpui::Div {
        let color = parts::tone_color(outcome.tone(), theme);
        parts::chip(if event { outcome.event_label() } else { outcome.label() }, color)
    }

    /// The Events table (`automationEventsTableV2`): ten runs a page; a row
    /// opens its run's page, its link the session.
    fn render_events(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let page = self.runs.page;
        let header = div()
            .px(px(16.0))
            .h(px(36.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(parts::label("Timestamp (UTC)", theme).w(px(150.0)).flex_none())
            .child(parts::label("Event", theme).flex_1())
            .child(parts::label("Duration", theme).w(px(70.0)).flex_none())
            .child(parts::label("Session", theme).w(px(56.0)).flex_none());
        let history = match &self.runs.history {
            None => return parts::muted("Loading events...", theme).into_any_element(),
            Some(Err(error)) => {
                return parts::muted(format!("Unable to load runs: {error}"), theme).into_any_element();
            }
            Some(Ok(history)) => history.clone(),
        };
        if history.runs.is_empty() && page == 0 {
            return parts::card(theme).child(header).child(
                div().px(px(16.0)).py(px(14.0)).child(parts::muted("No runs yet", theme)),
            ).into_any_element();
        }
        let rows: Vec<AnyElement> = history
            .runs
            .iter()
            .enumerate()
            .map(|(ix, run)| self.render_event(run, ix, theme, cx))
            .collect();
        let has_next = (page + 1) * model::EVENTS_PAGE < history.total_count;
        let pager = div()
            .mt(px(10.0))
            .flex()
            .items_center()
            .justify_between()
            .text_size(crate::typography::ui_rems(12.0))
            .text_color(theme.text_faint)
            .child(SharedString::from(model::page_summary(page, history.runs.len(), history.total_count)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .child(
                        div()
                            .id("automation-events-prev")
                            .cursor_pointer()
                            .when(page == 0, |el| el.opacity(0.4))
                            .when(page > 0, |el| el.on_click(cx.listener(move |p, _, _, cx| p.events_page(page - 1, cx))))
                            .child(icon(icons::ALT_ARROW_LEFT).size(px(12.0)).text_color(theme.text_muted)),
                    )
                    .child(div().text_color(theme.text).child(SharedString::from(format!("Page {}", page + 1))))
                    .child(
                        div()
                            .id("automation-events-next")
                            .cursor_pointer()
                            .when(!has_next, |el| el.opacity(0.4))
                            .when(has_next, |el| el.on_click(cx.listener(move |p, _, _, cx| p.events_page(page + 1, cx))))
                            .child(icon(icons::ALT_ARROW_RIGHT).size(px(12.0)).text_color(theme.text_muted)),
                    ),
            );
        div()
            .child(parts::card(theme).child(header).children(rows))
            .child(pager)
            .into_any_element()
    }

    fn render_event(&mut self, run: &AutomationRun, ix: usize, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let session = run.session_id.clone();
        let duration = run.duration_ms.map(model::duration_label).unwrap_or_else(|| "—".into());
        let screen = self.screen.clone();
        div()
            .id(("automation-event", ix))
            .px(px(16.0))
            .h(px(44.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .border_t_1()
            .border_color(widgets::row_divider(theme))
            .cursor_pointer()
            .hover(|style| style.bg(theme.glass_hover()))
            .on_click(cx.listener(move |page, _, _, cx| {
                // A row opens its run's page (`XY.Visual`).
                if let Screen::Detail { device, id, .. } = &screen {
                    page.show(Screen::Detail { device: device.clone(), id: id.clone(), tab: DetailTab::Dashboard }, cx);
                }
            }))
            .child(
                div()
                    .w(px(150.0))
                    .flex_none()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_muted)
                    .child(SharedString::from(model::started_label(run))),
            )
            .child(div().flex_1().min_w_0().child(Self::outcome_chip(Outcome::of(run), true, theme)))
            .child(
                div()
                    .w(px(70.0))
                    .flex_none()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.text)
                    .child(SharedString::from(duration)),
            )
            .child(
                div()
                    .id(("automation-event-session", ix))
                    .w(px(56.0))
                    .flex_none()
                    .flex()
                    .justify_end()
                    .when_some(session, |el, session| {
                        el.cursor_pointer()
                            .tooltip(widgets::text_tooltip("Go to Session"))
                            .on_click(cx.listener(move |page, _, _, cx| {
                                cx.stop_propagation();
                                page.go_to_session(session.clone(), None, cx)
                            }))
                            .child(icon(icons::ARROW_UP_RIGHT).size(px(13.0)).text_color(theme.text_muted))
                    }),
            )
            .into_any_element()
    }

    /// Dashboard: the run's page above Recent runs (`automationRunHistoryTableV2`).
    fn render_dashboard(&mut self, _row: &Row, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let visual = self.render_visual(theme, cx);
        let runs = self.runs.recent.iter().take(10).cloned().collect::<Vec<_>>();
        let header = div()
            .px(px(16.0))
            .h(px(36.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .child(parts::label("Started (UTC)", theme).w(px(170.0)).flex_none())
            .child(parts::label("Outcome", theme).flex_1())
            .child(parts::label("Duration", theme).w(px(80.0)).flex_none())
            .child(div().w(px(110.0)).flex_none());
        let table = if runs.is_empty() {
            div().px(px(16.0)).py(px(14.0)).child(parts::muted("No runs yet", theme)).into_any_element()
        } else {
            div()
                .children(runs.iter().enumerate().map(|(ix, run)| {
                    let session = run.session_id.clone();
                    div()
                        .px(px(16.0))
                        .h(px(42.0))
                        .flex()
                        .items_center()
                        .gap(px(12.0))
                        .border_t_1()
                        .border_color(widgets::row_divider(theme))
                        .child(
                            div()
                                .w(px(170.0))
                                .flex_none()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .child(SharedString::from(model::started_label(run))),
                        )
                        .child(div().flex_1().child(Self::outcome_chip(Outcome::of(run), false, theme)))
                        .child(
                            div()
                                .w(px(80.0))
                                .flex_none()
                                .text_size(crate::typography::ui_rems(12.5))
                                .child(SharedString::from(run.duration_ms.map(model::duration_label).unwrap_or_else(|| "—".into()))),
                        )
                        .child(
                            div()
                                .id(("automation-recent-session", ix))
                                .w(px(110.0))
                                .flex_none()
                                .flex()
                                .justify_end()
                                .text_size(crate::typography::ui_rems(12.5))
                                .text_color(theme.text_muted)
                                .when_some(session, |el, session| {
                                    el.cursor_pointer()
                                        .hover(|style| style.text_color(theme.text))
                                        .on_click(cx.listener(move |page, _, _, cx| page.go_to_session(session.clone(), None, cx)))
                                        .child("Go to Session")
                                }),
                        )
                }))
                .into_any_element()
        };
        div()
            .mt(px(22.0))
            .child(visual)
            .child(
                div()
                    .mt(px(22.0))
                    .mb(px(6.0))
                    .text_size(crate::typography::ui_rems(13.5))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .child("Recent runs"),
            )
            .child(parts::card(theme).child(header).child(table))
            .into_any_element()
    }

    /// Edit (`V_d`): Name; Schedule; Instructions (model, reasoning, the
    /// prompt); Optional settings (Description, Working directory); Delete.
    fn render_edit(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(form) = self.edit.as_ref() else {
            return div().into_any_element();
        };
        let schedule_text = form.schedule.text(cx);
        let preview = schedule::preview(&schedule_text);
        let schedule_error = (!schedule_text.trim().is_empty() && preview.is_none()).then_some(schedule::INPUT_ERROR);
        let name_error = form.name.text(cx).trim().is_empty().then_some("Enter a name");
        let description_long = form.description.text(cx).trim().chars().count() > super::page::DESCRIPTION_MAX;
        let (model, reasoning, open) = (form.model.clone(), form.reasoning.clone(), form.open_select);
        let models = self.models.clone();
        let section = |title: &'static str, about: Option<&'static str>, glyph: Option<&'static str>| {
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .text_size(crate::typography::ui_rems(13.5))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .children(glyph.map(|g| icon(g).size(px(14.0)).text_color(theme.text_muted)))
                        .child(title),
                )
                .children(about.map(|about| parts::muted(about, theme)))
        };
        let model_picker = self.picker("automation-edit-model", Select::Model, open == Some(Select::Model), parts::model_choices(&models), model.clone(), theme, cx);
        let reasoning_picker = self.picker(
            "automation-edit-reasoning",
            Select::Reasoning,
            open == Some(Select::Reasoning),
            parts::reasoning_choices(&models, model.as_deref()),
            reasoning,
            theme,
            cx,
        );
        let Some(form) = self.edit.as_ref() else {
            return div().into_any_element();
        };
        let delete_row = self.current_row();
        div()
            .mt(px(20.0))
            .max_w(px(860.0))
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(parts::labelled("Name", &form.name, false, None, name_error, theme))
            .child(
                parts::card(theme)
                    .p(px(16.0))
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(section("Schedule", Some("When this automation runs. Use plain words or a cron expression."), Some(icons::CALENDAR)))
                    .child(parts::labelled("Frequency", &form.schedule, false, preview.map(SharedString::from), schedule_error, theme)),
            )
            .child(
                parts::card(theme)
                    .p(px(16.0))
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(section("Instructions", Some("What Droid does each time this automation runs."), Some(icons::DOCUMENT)))
                    .child(div().flex().items_start().gap(px(12.0)).child(model_picker).child(reasoning_picker))
                    .child(parts::input(&form.prompt, true, theme)),
            )
            .child(
                parts::card(theme)
                    .p(px(16.0))
                    .flex()
                    .flex_col()
                    .gap(px(12.0))
                    .child(section("Optional settings", None, None))
                    .child(parts::labelled(
                        "Description",
                        &form.description,
                        false,
                        Some("Short summary shown in the automation list".into()),
                        description_long.then_some("Description must be 1024 characters or fewer."),
                        theme,
                    ))
                    .child(parts::labelled(
                        "Working directory",
                        &form.working_directory,
                        false,
                        Some("When set, scheduled runs execute from this directory so they can use that project's skills, repo, and relative paths. Leave blank to run from Droid's default automation folder.".into()),
                        None,
                        theme,
                    )),
            )
            .child(
                parts::card(theme)
                    .p(px(16.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(16.0))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(div().text_size(crate::typography::ui_rems(13.0)).font_weight(gpui::FontWeight::MEDIUM).child("Delete automation"))
                            .child(parts::muted("Permanently removes this automation. Past run history is kept.", theme)),
                    )
                    .child(
                        popover::btn_danger(theme, "Delete")
                            .id("automation-edit-delete")
                            .when_some(delete_row, |el, row| {
                                el.on_click(cx.listener(move |page, _, _, cx| {
                                    page.dialog = Some(super::page::Dialog::Delete(row.clone()));
                                    cx.notify();
                                }))
                            }),
                    ),
            )
            .into_any_element()
    }

    pub(super) fn current_row(&self) -> Option<Row> {
        match &self.screen {
            Screen::Detail { device, id, .. } => self.row(device, id),
            _ => None,
        }
    }
}
