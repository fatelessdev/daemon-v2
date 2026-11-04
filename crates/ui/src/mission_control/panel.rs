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

use super::views::{feature_icon, progress_entry, shorten_home, spans};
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

/// Milestones with their features, ordered as Factory's `eLo` orders them
/// (R:862053): finished milestones first, then those under way, then those
/// not started, each by its first implementation feature's place in the
/// plan. A feature without one is "Unassigned" (`ZPo`).
pub(crate) fn milestones(features: &[MissionFeature]) -> Vec<(String, Vec<&MissionFeature>)> {
    let mut groups: Vec<(String, Vec<&MissionFeature>, usize, Option<usize>)> = Vec::new();
    for (ix, feature) in features.iter().enumerate() {
        let milestone = feature
            .milestone
            .clone()
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| "Unassigned".to_owned());
        let validator = mission::VALIDATION_SKILL_NAMES.contains(&feature.skill_name.as_str());
        match groups.iter_mut().find(|(name, ..)| *name == milestone) {
            Some((_, list, _, first_work)) => {
                list.push(feature);
                if !validator && first_work.is_none() {
                    *first_work = Some(ix);
                }
            }
            None => groups.push((milestone, vec![feature], ix, (!validator).then_some(ix))),
        }
    }
    // `Nri`.
    let rank = |list: &[&MissionFeature]| {
        let has = |s: FeatureStatus| list.iter().any(|f| f.status == s);
        let (done, doing, todo) = (
            has(FeatureStatus::Completed),
            has(FeatureStatus::InProgress),
            has(FeatureStatus::Pending),
        );
        if done && !doing && !todo {
            0
        } else if done || doing {
            1
        } else if todo {
            2
        } else {
            3
        }
    };
    groups.sort_by_key(|(_, list, first, first_work)| (rank(list), first_work.unwrap_or(*first)));
    groups.into_iter().map(|(name, list, ..)| (name, list)).collect()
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

/// The header's state word (`NKd`, `missionStatus.*`), upper-cased as
/// `zKd` shows it; "RESUMING" while a resume is under way.
pub(crate) fn header_state(state: MissionState, resuming: bool) -> &'static str {
    if resuming && state == MissionState::Paused {
        return "RESUMING";
    }
    match state {
        MissionState::Planning => "PLANNING",
        MissionState::AwaitingInput => "AWAITING INPUT",
        MissionState::Initializing => "INITIALIZING",
        MissionState::Running => "RUNNING",
        MissionState::Paused => "PAUSED",
        MissionState::OrchestratorTurn => "ORCHESTRATOR TURN",
        MissionState::Completed => "COMPLETED",
    }
}

/// `e3r`: the Time metric, `HH:MM:SS`.
pub(crate) fn clock(ms: i64) -> String {
    let secs = ms.max(0) / 1000;
    format!("{:02}:{:02}:{:02}", secs / 3600, (secs / 60) % 60, secs % 60)
}

/// `jri`: an average, `12.5m` or `1.3h`.
fn average(minutes: f64) -> String {
    if minutes >= 60.0 {
        format!("{:.1}h", minutes / 60.0)
    } else {
        format!("{minutes:.1}m")
    }
}

/// `OKd`: completed features, all features, distinct milestones.
pub(crate) fn header_counts(features: &[MissionFeature]) -> (usize, usize, usize) {
    let completed = features.iter().filter(|f| f.status == FeatureStatus::Completed).count();
    let milestones: std::collections::HashSet<&str> = features
        .iter()
        .map(|f| f.milestone.as_deref().filter(|m| !m.is_empty()).unwrap_or("Unassigned"))
        .collect();
    (completed, features.len(), milestones.len())
}

/// The mission header, as the desktop app's (`oLo`/`GKd`/`zKd`,
/// R:863187-863960, words `missionHeader`): "⛬ MISSION" and the folder,
/// the title, then Time (with its averages on hover), Progress and Usage;
/// under them the state, the progress bar and Pause or Resume.
pub(super) fn header(
    mc: &MissionControl,
    snapshot: &MissionSnapshot,
    p: &Palette,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> gpui::Div {
    let state = snapshot.state;
    let resuming = mc.resuming && state == MissionState::Paused;
    // `nLo`/`UKd`: the state's tone; a resume reads as running.
    let tone = match (resuming, state) {
        (true, _) => p.active,
        (_, MissionState::Completed) => p.done,
        (_, MissionState::Paused) => p.paused,
        (_, MissionState::AwaitingInput) => theme.warning,
        _ => p.active,
    };
    let (completed, total, milestones) = header_counts(&snapshot.features);
    let fraction = if total == 0 { 0.0 } else { (completed as f32 / total as f32).clamp(0.0, 1.0) };
    let elapsed_ms = snapshot.active_elapsed_ms(mission::now_ms());
    // `$Kd`: the Time metric's hover.
    let time_tip = elapsed_ms.map(|ms| {
        let minutes = ms as f64 / 60_000.0;
        let mut lines = vec![format!("Active time: {}", mission::format_elapsed(ms))];
        if milestones > 0 {
            lines.push(format!("Avg per milestone: {}", average(minutes / milestones as f64)));
        }
        if completed > 0 {
            lines.push(format!("Avg per feature: {}", average(minutes / completed as f64)));
        }
        lines.join("\n")
    });
    let path = snapshot
        .working_directory
        .as_deref()
        .map(shorten_home)
        .unwrap_or_default();
    let metric = |id: &'static str, name: &'static str, value: String, tip: Option<String>| {
        div()
            .id(id)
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
            .when_some(tip, |el, tip| el.tooltip(crate::settings::widgets::text_tooltip(tip)))
    };
    // `HKd`: Pause while it runs, Resume while paused, "Resuming" while a
    // resume is under way.
    let action: Option<(&'static str, &'static str, bool)> = match state {
        MissionState::Running | MissionState::OrchestratorTurn => Some(("Pause", "❚❚", true)),
        MissionState::Paused if resuming => Some(("Resuming", "◐", false)),
        MissionState::Paused => Some(("Resume", "▶", true)),
        _ => None,
    };
    let paused = state == MissionState::Paused;
    section(theme)
        .gap(px(10.0))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .min_w_0()
                .child(caption("⛬ MISSION", theme).flex_none())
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
                        .truncate()
                        .text_size(crate::typography::ui_rems(15.0))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(theme.text)
                        .child(snapshot.title.clone().unwrap_or_else(|| "Mission".into())),
                )
                .child(metric(
                    "mission-time",
                    "TIME",
                    elapsed_ms.map_or_else(|| "—".into(), clock),
                    time_tip,
                ))
                .child(metric("mission-progress", "PROGRESS", format!("{completed}/{total}"), None))
                .child(metric("mission-usage", "USAGE", usage(snapshot), None)),
        )
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .flex_none()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(div().size(px(6.0)).rounded_full().bg(tone))
                        .child(
                            div()
                                .text_size(crate::typography::ui_rems(11.5))
                                .font_weight(gpui::FontWeight::MEDIUM)
                                .text_color(tone)
                                .child(header_state(state, resuming)),
                        ),
                )
                .child(
                    div()
                        .flex_1()
                        .h(px(6.0))
                        .rounded_full()
                        .bg(crate::theme::wash(0.10))
                        .child(div().h_full().rounded_full().w(gpui::relative(fraction)).bg(tone)),
                )
                .when_some(action, |el, (label, glyph, enabled)| {
                    el.child(
                        div()
                            .id("mission-pause-resume")
                            .flex_none()
                            .size(px(24.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.0))
                            .tooltip(crate::settings::widgets::text_tooltip(label))
                            .when(enabled, |el| {
                                el.cursor_pointer()
                                    .hover(|s| s.bg(theme.element_hover))
                                    .on_click(cx.listener(move |mc, _, _, cx| {
                                        if paused {
                                            mc.resuming = true;
                                            cx.emit(MissionControlEvent::Resume);
                                        } else {
                                            cx.emit(MissionControlEvent::Pause);
                                        }
                                        cx.notify();
                                    }))
                            })
                            .child(
                                div()
                                    .text_size(crate::typography::ui_rems(12.0))
                                    .text_color(if enabled { theme.text } else { theme.text_muted })
                                    .child(glyph),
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
                        div().min_w_0().truncate().text_color(theme.text).child(
                            model
                                .as_deref()
                                .map_or("Default".into(), |id| mc.model_label(id)),
                        ),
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
    // `CKd`: completed of all features.
    let (completed, total, _) = header_counts(&snapshot.features);
    let mut list = section(theme).child(section_head("Features", Some(format!("{completed}/{total}")), theme));
    if snapshot.features.is_empty() {
        return list.child(caption("No features defined yet", theme));
    }
    let mut ix = 0usize;
    for (m, (milestone, mut features)) in milestones(&snapshot.features).into_iter().enumerate() {
        // `bKd`: completed, in progress, pending, then cancelled.
        features.sort_by_key(|f| match f.status {
            FeatureStatus::Completed => 0,
            FeatureStatus::InProgress => 1,
            FeatureStatus::Pending => 2,
            FeatureStatus::Cancelled => 3,
        });
        {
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
            el.child(caption("No progress entries yet", theme))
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
    }

    #[test]
    fn the_header_reads_as_the_desktop_apps() {
        assert_eq!(clock(3_909_000), "01:05:09");
        assert_eq!(header_state(MissionState::OrchestratorTurn, false), "ORCHESTRATOR TURN");
        assert_eq!(header_state(MissionState::Paused, true), "RESUMING");
        assert_eq!(average(90.0), "1.5h");
        assert_eq!(average(12.0), "12.0m");
    }
}
