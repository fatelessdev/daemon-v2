//! The Mission tab's main view, laid out as Factory's desktop mission panel
//! and drawn in Zeron's: the mission header (folder, title, time, progress,
//! usage, state with its bar and pause/resume), the mission's models, the
//! features grouped by milestone and the progress log. Everything is a
//! click; Droid's keyed views open from it for detail and selection.
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, div, prelude::FluentBuilder as _, px,
};
use zeron_proto::mission::{self, FeatureStatus, MissionFeature, MissionSnapshot, MissionState};

use super::views::{feature_icon, progress_entry, shorten_home, spans, state_indicator};
use super::{MissionControl, MissionControlEvent, ModelTarget, Palette, View};
use crate::theme::Theme;

/// `calculator-css-themes-and-styling` → `Calculator css themes and styling`
/// (Factory's feature and worker titles).
pub(crate) fn humanize(id: &str) -> String {
    let words = id.replace(['-', '_'], " ");
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// Milestones in plan order with their features.
pub(crate) fn milestones(features: &[MissionFeature]) -> Vec<(String, Vec<&MissionFeature>)> {
    let mut groups: Vec<(String, Vec<&MissionFeature>)> = Vec::new();
    for feature in features {
        let milestone = feature.milestone.clone().unwrap_or_default();
        match groups.iter_mut().find(|(name, _)| *name == milestone) {
            Some((_, list)) => list.push(feature),
            None => groups.push((milestone, vec![feature])),
        }
    }
    groups
}

/// `Milestone 2: Ui And Theme`.
pub(crate) fn milestone_title(index: usize, id: &str) -> String {
    let name: Vec<String> = id
        .split(['-', '_'])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().chain(c).collect())
                .unwrap_or_default()
        })
        .collect();
    format!("Milestone {}: {}", index + 1, name.join(" "))
}

/// `custom:Gemini-3.8-Flash-2` → `Gemini 3.8 Flash 2`.
fn model_name(id: &str) -> String {
    id.strip_prefix("custom:").unwrap_or(id).replace('-', " ")
}

/// The mission's tokens across its orchestrator and workers, as Droid
/// reports them per session (`—` until it has). Factory shows credits here;
/// a proxy model has none, so tokens are what can be shown honestly.
fn usage(snapshot: &MissionSnapshot) -> String {
    let total: f64 = snapshot
        .token_usage_by_session_id
        .values()
        .map(|u| u.input_tokens + u.output_tokens + u.cache_creation_tokens + u.cache_read_tokens)
        .sum();
    if total > 0.0 {
        format!("{} tok", mission::format_token_count(total))
    } else {
        "—".into()
    }
}

fn caption(text: &'static str, theme: &Theme) -> gpui::Div {
    div()
        .text_size(crate::typography::ui_rems(11.0))
        .text_color(theme.text_muted)
        .child(text)
}

fn section(theme: &Theme) -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .gap(px(6.0))
        .px(px(16.0))
        .py(px(14.0))
        .border_b_1()
        .border_color(theme.border)
}

fn section_head(title: &'static str, trailing: Option<String>, theme: &Theme) -> gpui::Div {
    div()
        .flex()
        .items_center()
        .justify_between()
        .mb(px(2.0))
        .child(
            div()
                .text_size(crate::typography::ui_rems(12.0))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text_muted)
                .child(title),
        )
        .children(trailing.map(|t| {
            div()
                .text_size(crate::typography::ui_rems(12.0))
                .text_color(theme.text_muted)
                .child(t)
        }))
}

fn row(id: impl Into<gpui::ElementId>, theme: &Theme) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(8.0))
        .min_h(px(28.0))
        .px(px(6.0))
        .mx(px(-6.0))
        .rounded(px(6.0))
        .cursor_pointer()
        .hover(|s| s.bg(theme.element_hover))
        .text_size(crate::typography::ui_rems(13.0))
}

pub(super) fn panel(
    mc: &mut MissionControl,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let p = Palette::of(theme);
    let Some(snapshot) = mc.snapshot.clone() else {
        return div()
            .p(px(16.0))
            .text_size(crate::typography::ui_rems(13.0))
            .text_color(theme.text_muted)
            .child(if mc.loaded {
                "No mission data yet."
            } else {
                "Loading mission data…"
            })
            .into_any_element();
    };
    // Header and models stay; the features and the log share the rest,
    // each scrolling on its own (Factory's panel).
    div()
        .id("mission-panel")
        .size_full()
        .flex()
        .flex_col()
        .child(header(mc, &snapshot, &p, theme, cx))
        .child(models(mc, &snapshot, theme, cx))
        .child(
            div()
                .id("mission-features-scroll")
                .flex_1()
                .min_h(px(120.0))
                .overflow_y_scroll()
                .child(features(&snapshot, &p, theme, cx)),
        )
        .child(
            div()
                .id("mission-log-scroll")
                .flex_1()
                .min_h(px(120.0))
                .overflow_y_scroll()
                .child(progress_log(&snapshot, theme, cx)),
        )
        .into_any_element()
}

fn header(
    mc: &MissionControl,
    snapshot: &MissionSnapshot,
    p: &Palette,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> gpui::Div {
    let (_, state_label, state_color) = state_indicator(snapshot.state, mc.resuming, p);
    let counts = mission::progress_counts(&snapshot.features, snapshot.mission_settings.as_ref());
    let active_total = counts.total - counts.cancelled;
    let fraction = if active_total == 0 {
        0.0
    } else {
        counts.completed as f32 / active_total as f32
    };
    let elapsed = snapshot
        .active_elapsed_ms(mission::now_ms())
        .map(mission::format_elapsed)
        .unwrap_or_else(|| "-".into());
    let path = snapshot
        .working_directory
        .as_deref()
        .map(shorten_home)
        .unwrap_or_default();
    let metric = |name: &'static str, value: String| {
        div()
            .flex()
            .flex_col()
            .items_end()
            .child(caption(name, theme))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(15.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(theme.text)
                    .child(value),
            )
    };
    let paused = snapshot.state == MissionState::Paused;
    let can_toggle = !matches!(snapshot.state, MissionState::Completed);
    section(theme)
        .gap(px(10.0))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .min_w_0()
                .child(caption("MISSION", theme).flex_none())
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(crate::typography::ui_rems(11.0))
                        .text_color(theme.text_faint)
                        .child(path),
                ),
        )
        .child(
            div()
                .flex()
                .items_start()
                .gap(px(16.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(crate::typography::ui_rems(15.0))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(theme.text)
                        .child(
                            snapshot
                                .title
                                .clone()
                                .unwrap_or_else(|| "Untitled mission".into()),
                        ),
                )
                .child(metric("TIME", elapsed))
                .child(metric(
                    "PROGRESS",
                    format!("{}/{}", counts.completed, active_total),
                ))
                .child(metric("USAGE", usage(snapshot))),
        )
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .flex_none()
                        .text_size(crate::typography::ui_rems(11.5))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(state_color)
                        .child(format!("● {state_label}")),
                )
                .child(
                    div()
                        .flex_1()
                        .h(px(6.0))
                        .rounded_full()
                        .bg(crate::theme::wash(0.10))
                        .child(
                            div()
                                .h_full()
                                .rounded_full()
                                .w(gpui::relative(fraction))
                                .bg(state_color),
                        ),
                )
                .when(can_toggle, |el| {
                    el.child(
                        div()
                            .id("mission-pause-resume")
                            .flex_none()
                            .size(px(24.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.0))
                            .cursor_pointer()
                            .hover(|s| s.bg(theme.element_hover))
                            .tooltip(crate::settings::widgets::text_tooltip(if paused {
                                "Resume the mission"
                            } else {
                                "Pause the mission"
                            }))
                            .on_click(cx.listener(move |mc, _, _, cx| {
                                if paused {
                                    mc.resuming = true;
                                    cx.emit(MissionControlEvent::Resume);
                                } else {
                                    cx.emit(MissionControlEvent::Pause);
                                }
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(theme.text)
                                    .child(if paused { "▶" } else { "❚❚" }),
                            ),
                    )
                }),
        )
}

fn models(
    mc: &MissionControl,
    snapshot: &MissionSnapshot,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> gpui::Div {
    let settings = snapshot.mission_settings.clone().unwrap_or_default();
    let orchestrator = mc
        .state
        .read(cx)
        .chats
        .iter()
        .find(|chat| chat.id == mc.chat_id)
        .and_then(|chat| chat.config.as_ref())
        .and_then(|config| config.model.clone());
    let entry = |id: &'static str,
                 role: &'static str,
                 model: Option<String>,
                 effort: Option<String>,
                 target: Option<ModelTarget>,
                 cx: &mut Context<MissionControl>| {
        row(id, theme)
            .justify_between()
            .child(div().text_color(theme.text).child(role))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .min_w_0()
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_color(theme.text)
                            .child(model.as_deref().map_or("Default".into(), model_name)),
                    )
                    .children(effort.map(|e| {
                        div()
                            .flex_none()
                            .text_size(crate::typography::ui_rems(11.5))
                            .text_color(theme.text_muted)
                            .child(e)
                    })),
            )
            .on_click(cx.listener(move |mc, _, _, cx| match target {
                Some(target) => mc.push(View::MissionModelSelector { target }, None, cx),
                None => mc.push(View::MissionModels, None, cx),
            }))
    };
    section(theme)
        .child(section_head("Model", None, theme))
        .child(entry("mission-model-orchestrator", "Orchestrator", orchestrator, None, None, cx))
        .child(entry(
            "mission-model-worker",
            "Worker",
            settings.worker_model.clone(),
            settings.worker_reasoning_effort.clone(),
            Some(ModelTarget::Worker),
            cx,
        ))
        .child(entry(
            "mission-model-validator",
            "Validator",
            settings.validation_worker_model.clone(),
            settings.validation_worker_reasoning_effort.clone(),
            Some(ModelTarget::Validation),
            cx,
        ))
}

fn features(
    snapshot: &MissionSnapshot,
    p: &Palette,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> gpui::Div {
    let counts = mission::progress_counts(&snapshot.features, snapshot.mission_settings.as_ref());
    let mut list = section(theme).child(section_head(
        "Features",
        Some(format!(
            "{}/{}",
            counts.completed,
            counts.total - counts.cancelled
        )),
        theme,
    ));
    if snapshot.features.is_empty() {
        return list.child(caption("No features yet.", theme));
    }
    let mut ix = 0usize;
    for (m, (milestone, features)) in milestones(&snapshot.features).into_iter().enumerate() {
        if !milestone.is_empty() {
            list = list.child(
                div()
                    .mt(px(if m == 0 { 0.0 } else { 6.0 }))
                    .text_size(crate::typography::ui_rems(12.5))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(theme.text)
                    .child(milestone_title(m, &milestone)),
            );
        }
        for feature in features {
            let (icon, color) = feature_icon(feature.status, p);
            let id = feature.id.clone();
            let done = feature.status == FeatureStatus::Completed;
            list = list.child(
                row(("mission-feature", ix), theme)
                    .child(div().flex_none().w(px(14.0)).text_color(color).child(icon))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_color(if done || feature.status == FeatureStatus::InProgress {
                                theme.text
                            } else {
                                theme.text_muted
                            })
                            .child(humanize(&feature.id)),
                    )
                    .on_click(cx.listener(move |mc, _, _, cx| {
                        mc.feature_selected = Some(id.clone());
                        cx.emit(MissionControlEvent::OpenFeature(id.clone()));
                    })),
            );
            ix += 1;
        }
    }
    list
}

fn progress_log(
    snapshot: &MissionSnapshot,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> gpui::Div {
    let p = Palette::of(theme);
    let now = mission::now_ms();
    let entries: Vec<_> = snapshot
        .progress_log
        .iter()
        .filter(|e| !matches!(e, mission::ProgressLogEntry::WorkerSelectedFeature { .. }))
        .rev()
        .collect();
    section(theme)
        .border_b_0()
        .child(section_head("Progress Log", None, theme))
        .when(entries.is_empty(), |el| {
            el.child(caption("No progress entries yet.", theme))
        })
        .children(entries.into_iter().enumerate().map(|(ix, entry)| {
            let age = entry
                .timestamp()
                .map(|ts| mission::format_log_age(ts, now))
                .unwrap_or_default();
            let worker = entry.worker_session_id().map(str::to_owned);
            row(("mission-log", ix), theme)
                .gap(px(10.0))
                .min_h(px(24.0))
                .text_size(crate::typography::ui_rems(12.5))
                .when(worker.is_none(), |el| el.cursor_default())
                .on_click(cx.listener(move |_, _, _, cx| {
                    if let Some(worker) = worker.clone() {
                        cx.emit(MissionControlEvent::OpenWorker(worker));
                    }
                }))
                .child(spans(progress_entry(entry, &p)).flex_1().min_w_0())
                .child(
                    div()
                        .flex_none()
                        .text_color(theme.text_faint)
                        .child(SharedString::from(age)),
                )
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_read_like_factorys() {
        assert_eq!(
            humanize("calculator-css-themes-and-styling"),
            "Calculator css themes and styling"
        );
        assert_eq!(milestone_title(1, "ui-and-theme"), "Milestone 2: Ui And Theme");
        assert_eq!(model_name("custom:Gemini-3.8-Flash-2"), "Gemini 3.8 Flash 2");
    }
}
