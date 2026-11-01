//! Mission Control's views, after Droid's `views/` one for one.
use gpui::{
    AnyElement, Context, InteractiveElement, IntoElement, ParentElement, SharedString,
    StatefulInteractiveElement, Styled, Window, div, prelude::FluentBuilder as _, px,
};
use zeron_doc::{MessagePart, MessageRole, SessionMessageEntry};
use zeron_proto::mission::{
    self, FeatureStatus, MissionCommand, MissionFeature, MissionModelSettings, MissionSnapshot,
    MissionState, ProgressLogEntry, WorkerPhase, WorkerSession, WorkerStatus,
};

use super::{
    FeatureFilter, MissionControl, MissionControlEvent, ModelTarget, Palette, View, WorkerFilter,
    any, chip,
};
use crate::theme::Theme;

const ROW: f32 = 22.0;
const COLLAPSED_LIST_ITEMS: usize = 3;

fn text(size: f32) -> gpui::Div {
    div().text_size(crate::typography::ui_rems(size))
}

fn label(s: impl Into<SharedString>, color: gpui::Hsla) -> gpui::Div {
    text(12.5).text_color(color).child(s.into())
}

fn section_title(s: &'static str, p: &Palette) -> gpui::Div {
    text(12.0)
        .text_color(p.emphasis)
        .font_weight(gpui::FontWeight::SEMIBOLD)
        .child(s)
}

fn rule(p: &Palette) -> gpui::Div {
    div().h(px(1.0)).w_full().bg(p.border)
}

pub(super) fn shorten_home(path: &str) -> String {
    let home =
        std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default();
    if !home.is_empty() && path.starts_with(&home) {
        format!("~{}", &path[home.len()..])
    } else {
        path.to_owned()
    }
}

pub(super) fn state_indicator(
    state: MissionState,
    resuming: bool,
    p: &Palette,
) -> (&'static str, &'static str, gpui::Hsla) {
    if resuming && state == MissionState::Paused {
        return ("◐", "RESUMING", p.active);
    }
    match state {
        MissionState::Running => ("●", "RUNNING", p.done),
        MissionState::Paused => ("⏸", "PAUSED", p.paused),
        MissionState::Completed => ("✓", "COMPLETED", p.done),
        MissionState::OrchestratorTurn => ("◆", "PLANNING", p.active),
        MissionState::Initializing => ("◐", "INITIALIZING", p.active),
        MissionState::Planning => ("○", "PLANNING", p.tertiary),
        MissionState::AwaitingInput => ("○", "AWAITING INPUT", p.tertiary),
    }
}

pub(super) fn feature_icon(status: FeatureStatus, p: &Palette) -> (&'static str, gpui::Hsla) {
    match status {
        FeatureStatus::Completed => ("✓", p.done),
        FeatureStatus::InProgress => ("●", p.active),
        FeatureStatus::Pending => ("○", p.tertiary),
        FeatureStatus::Cancelled => ("✗", p.fail),
    }
}

fn feature_status_label(status: FeatureStatus) -> &'static str {
    match status {
        FeatureStatus::Completed => "Completed",
        FeatureStatus::InProgress => "In Progress",
        FeatureStatus::Pending => "Pending",
        FeatureStatus::Cancelled => "Cancelled",
    }
}

fn worker_icon(status: WorkerStatus, p: &Palette) -> (&'static str, gpui::Hsla) {
    match status {
        WorkerStatus::Running => ("●", p.active),
        WorkerStatus::Paused => ("P", p.tertiary),
        WorkerStatus::Success => ("✓", p.done),
        WorkerStatus::Partial => ("!", p.fail),
        WorkerStatus::Failed => ("✗", p.fail),
    }
}

fn worker_status_label(status: WorkerStatus) -> &'static str {
    match status {
        WorkerStatus::Running => "Running",
        WorkerStatus::Paused => "Paused",
        WorkerStatus::Success => "Success",
        WorkerStatus::Partial => "Partial",
        WorkerStatus::Failed => "Failed",
    }
}

fn worker_status_color(status: WorkerStatus, p: &Palette) -> gpui::Hsla {
    match status {
        WorkerStatus::Running => p.active,
        WorkerStatus::Paused => p.tertiary,
        WorkerStatus::Success => p.done,
        WorkerStatus::Partial => p.paused,
        WorkerStatus::Failed => p.fail,
    }
}

/// `parseNumberedDescription`: "(1) Foo (2) Bar" as numbered items.
fn numbered(description: &str) -> Vec<(Option<String>, String)> {
    let mut items = Vec::new();
    let bytes = description.as_bytes();
    let mut starts = vec![0];
    for i in 1..bytes.len() {
        if bytes[i] == b'(' {
            let digits = bytes[i + 1..]
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if digits > 0 && bytes.get(i + 1 + digits) == Some(&b')') {
                starts.push(i);
            }
        }
    }
    starts.push(bytes.len());
    for pair in starts.windows(2) {
        let segment = description[pair[0]..pair[1]].trim();
        if segment.is_empty() {
            continue;
        }
        let digits = segment[1.min(segment.len())..]
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if segment.starts_with('(')
            && digits > 0
            && segment.as_bytes().get(1 + digits) == Some(&b')')
        {
            items.push((
                Some(segment[1..1 + digits].to_owned()),
                segment[2 + digits..].trim().to_owned(),
            ));
        } else {
            items.push((None, segment.to_owned()));
        }
    }
    items
}

pub(super) fn progress_entry(entry: &ProgressLogEntry, p: &Palette) -> Vec<(String, gpui::Hsla)> {
    let w = |id: &str| {
        (
            format!("#{}", id.chars().take(8).collect::<String>()),
            p.worker,
        )
    };
    let r = |id: &str| (format!("[{id}]"), p.tertiary);
    match entry {
        ProgressLogEntry::MissionAccepted { title, .. } => {
            vec![(format!("Mission accepted: {title}"), p.tertiary)]
        }
        ProgressLogEntry::MissionPaused { .. } => vec![("Mission paused".into(), p.tertiary)],
        ProgressLogEntry::MissionResumed { .. } => vec![("Mission resumed".into(), p.tertiary)],
        ProgressLogEntry::MissionRunStarted { message, .. } => vec![(
            message
                .as_deref()
                .map_or("Mission run started".into(), |m| {
                    format!("Run started: {m}")
                }),
            p.tertiary,
        )],
        ProgressLogEntry::WorkerStarted {
            worker_session_id,
            model_id,
            substituted_from_model_id,
            ..
        } => {
            let mut parts = vec![w(worker_session_id), (" started".into(), p.tertiary)];
            if let Some(feature) = entry.feature_id() {
                parts.push((" ".into(), p.tertiary));
                parts.push(r(feature));
            }
            if let Some(from) = substituted_from_model_id {
                parts.push((
                    format!(
                        " ⚠ org policy: {from} → {}",
                        model_id.as_deref().unwrap_or("fallback")
                    ),
                    p.paused,
                ));
            }
            parts
        }
        ProgressLogEntry::WorkerSelectedFeature {
            worker_session_id,
            feature_id,
            ..
        } => vec![
            w(worker_session_id),
            (" → ".into(), p.tertiary),
            r(feature_id),
        ],
        ProgressLogEntry::WorkerCompleted {
            worker_session_id,
            feature_id,
            success_state,
            ..
        } => {
            let (icon, color) = match success_state {
                mission::FeatureSuccessState::Success => ("✓", p.done),
                mission::FeatureSuccessState::Partial => ("!", p.paused),
                mission::FeatureSuccessState::Failure => ("✗", p.fail),
            };
            vec![
                w(worker_session_id),
                (" completed ".into(), p.tertiary),
                r(feature_id),
                (format!(" {icon}"), color),
            ]
        }
        ProgressLogEntry::WorkerFailed {
            worker_session_id,
            reason,
            ..
        } => match worker_session_id {
            Some(id) => vec![w(id), (format!(" failed: {reason}"), p.fail)],
            None => vec![(format!("Failed: {reason}"), p.fail)],
        },
        ProgressLogEntry::WorkerPaused {
            worker_session_id, ..
        } => {
            let mut parts = vec![w(worker_session_id), (" paused".into(), p.tertiary)];
            if let Some(feature) = entry.feature_id() {
                parts.push((" ".into(), p.tertiary));
                parts.push(r(feature));
            }
            parts
        }
        ProgressLogEntry::HandoffItemsDismissed { .. } => {
            vec![("Handoff items dismissed".into(), p.tertiary)]
        }
        ProgressLogEntry::MilestoneValidationTriggered { milestone, .. } => {
            vec![(format!("Milestone validation: {milestone}"), p.tertiary)]
        }
        ProgressLogEntry::Unknown => vec![("Unknown event".into(), p.tertiary)],
    }
}

pub(super) fn spans(parts: Vec<(String, gpui::Hsla)>) -> gpui::Div {
    div()
        .flex()
        .flex_row()
        .min_w_0()
        .overflow_hidden()
        .whitespace_nowrap()
        .children(
            parts
                .into_iter()
                .map(|(t, c)| div().flex_none().text_color(c).child(t)),
        )
}

// ── frame ───────────────────────────────────────────────────────────────

/// ⛬ Mission Control  ~/path              Time 1h 2m · USAGE -
pub(super) fn header(
    mc: &MissionControl,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let p = Palette::of(theme);
    let snapshot = mc.snapshot.as_ref();
    let path = snapshot
        .and_then(|s| s.working_directory.as_deref())
        .map(shorten_home)
        .unwrap_or_default();
    let elapsed = snapshot
        .and_then(|s| s.active_elapsed_ms(mission::now_ms()))
        .map(mission::format_elapsed)
        .unwrap_or_else(|| "-".into());
    div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(10.0))
        .px(px(16.0))
        .h(px(40.0))
        .border_b_1()
        .border_color(p.border)
        .child(label("⛬ Mission Control", p.active).font_weight(gpui::FontWeight::SEMIBOLD))
        .child(label(path, p.tertiary).flex_1().min_w_0().truncate())
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(4.0))
                .text_size(crate::typography::ui_rems(12.0))
                .child(div().text_color(p.tertiary).child("Time"))
                .child(div().text_color(p.emphasis).child(elapsed))
                .child(div().text_color(p.ghost).child("·"))
                // Factory credits show for enterprise accounts only; this
                // build has none, so Droid shows its usage meter, unknown here.
                .child(div().text_color(p.tertiary).child("USAGE"))
                .child(div().text_color(p.emphasis).child("-")),
        )
        .child(
            div()
                .id("mc-close")
                .cursor_pointer()
                .rounded(px(6.0))
                .p(px(4.0))
                .hover(|s| s.bg(theme.element_hover))
                .on_click(cx.listener(|_, _, _, cx| cx.emit(MissionControlEvent::Close)))
                .child(
                    crate::icons::icon(crate::icons::CLOSE)
                        .size(px(14.0))
                        .text_color(p.tertiary),
                ),
        )
        .into_any_element()
}

/// The footer's key hints (`MissionControlFooter`), each also a button.
pub(super) fn footer(
    mc: &MissionControl,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let p = Palette::of(theme);
    let view = mc.view().clone();
    type Act = fn(&mut MissionControl, &mut Context<MissionControl>);
    let mut parts: Vec<(&'static str, &'static str, Option<Act>)> = Vec::new();
    match &view {
        View::Features | View::Workers => {
            parts.extend([
                ("↑↓", "Select", None),
                ("g", "Top", None),
                ("G", "Bottom", None),
                ("Enter", "View", None),
            ]);
            parts.push(("T", "Filter", Some(|mc, cx| cycle_filter(mc, cx))));
        }
        View::FeatureDetail { .. } => parts.extend([
            ("↑↓", "Select", None),
            ("Enter", "View", None),
            ("Space", "Expand", Some(act_expand as Act)),
        ]),
        View::SessionViewer { .. } => parts.extend([
            ("↑↓", "Scroll", None),
            ("[]", "Density", None),
            ("g", "Top", None),
            ("G", "Bottom", None),
            ("s", "Interrupt/Chat", Some(act_interrupt as Act)),
            ("h", "Handoff", Some(open_handoff as Act)),
        ]),
        View::MissionModels => parts.extend([("↑↓", "Select", None), ("Enter", "Change", None)]),
        _ => {}
    }
    if view != View::Main {
        parts.push(("Esc", "Back", Some(|mc, cx| mc.back(cx))));
    }
    let hide_nav = matches!(
        view,
        View::SessionViewer { .. }
            | View::HandoffViewer { .. }
            | View::FeatureDetail { .. }
            | View::MissionModelSelector { .. }
    );
    if !hide_nav {
        if view != View::Features {
            parts.push(("F", "Features", Some(|mc, cx| mc.jump(View::Features, cx))));
        }
        if view != View::Workers {
            parts.push(("W", "Workers", Some(|mc, cx| mc.jump(View::Workers, cx))));
        }
        if view != View::MissionModels {
            parts.push((
                "M",
                "Models",
                Some(|mc, cx| mc.jump(View::MissionModels, cx)),
            ));
        }
    }
    if view.pause_resume() {
        if mc.can_pause() {
            parts.push(("P", "Pause", Some(|mc, cx| mc.pause(cx))));
        }
        if mc.can_resume() {
            parts.push(("R", "Resume", Some(|mc, cx| mc.resume(cx))));
        }
    }
    if view == View::Main && mc.mission_dir(cx).is_some() {
        parts.push(("D", "Mission Dir", Some(|mc, cx| mc.open_mission_dir(cx))));
    }
    let secondary = matches!(view, View::Features | View::Workers | View::MissionModels);
    if !secondary
        && !matches!(
            view,
            View::SessionViewer { .. } | View::FeatureDetail { .. }
        )
    {
        parts.push((
            "Ctrl+T",
            "Back To Orchestrator",
            Some(|_, cx| cx.emit(MissionControlEvent::Close)),
        ));
    }
    div()
        .flex()
        .flex_row()
        .flex_wrap()
        .items_center()
        .gap(px(10.0))
        .px(px(16.0))
        .py(px(8.0))
        .border_t_1()
        .border_color(p.border)
        .children(parts.into_iter().enumerate().map(|(ix, (key, verb, act))| {
            let hint = crate::popover::key_hint_text(theme, key, verb);
            match act {
                Some(act) => div()
                    .id(("mc-hint", ix))
                    .cursor_pointer()
                    .rounded(px(5.0))
                    .px(px(2.0))
                    .hover(|s| s.bg(theme.element_hover))
                    .on_click(cx.listener(move |mc, _, _, cx| act(mc, cx)))
                    .child(hint)
                    .into_any_element(),
                None => hint.into_any_element(),
            }
        }))
        .into_any_element()
}

fn act_expand(mc: &mut MissionControl, cx: &mut Context<MissionControl>) {
    mc.detail_expanded = !mc.detail_expanded;
    cx.notify();
}

fn act_interrupt(mc: &mut MissionControl, cx: &mut Context<MissionControl>) {
    if let View::SessionViewer { worker, .. } = mc.view().clone()
        && session_worker_running(mc, &worker)
    {
        mc.interrupt_and_chat(&worker, cx);
    }
}

pub(super) fn body(
    mc: &mut MissionControl,
    theme: &Theme,
    window: &mut Window,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let p = Palette::of(theme);
    let Some(snapshot) = mc.snapshot.clone() else {
        let message = if mc.loaded {
            // `noMissionFound`: the chat has no mission yet.
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(label("No Mission Found", p.fail))
                .child(label(
                    "No mission found for this session. Start a mission and propose a mission plan first.",
                    p.tertiary,
                ))
                .child(label("Press Ctrl+T to close.", p.tertiary))
        } else {
            div().child(label("Loading mission data...", p.tertiary))
        };
        return div().p(px(16.0)).child(message).into_any_element();
    };
    let rows = ((f32::from(window.viewport_size().height) - 140.0) / ROW).max(8.0) as usize;
    let content = match mc.view().clone() {
        View::Main => main_view(mc, &snapshot, &p, theme, rows, cx),
        View::Features => features_view(mc, &snapshot, &p, theme, rows, cx),
        View::FeatureDetail { feature_id } => {
            match snapshot.features.iter().find(|f| f.id == feature_id) {
                Some(feature) => feature_detail(mc, feature, &p, rows, cx),
                None => any(label("Feature not found", p.tertiary)),
            }
        }
        View::Workers => workers_view(mc, &snapshot, &p, theme, rows, cx),
        View::SessionViewer { worker, feature_id } => {
            session_viewer(mc, &snapshot, &worker, feature_id, &p, theme, rows, cx)
        }
        View::HandoffViewer { worker, feature_id } => {
            handoff_viewer(&snapshot, &worker, feature_id, &p)
        }
        View::MissionModels => models_view(mc, &p, theme, cx),
        View::MissionModelSelector { target } => model_selector(mc, target, &p, theme, cx),
    };
    let pad = if mc.view() == &View::Main {
        px(0.0)
    } else {
        px(16.0)
    };
    div()
        .id("mc-body")
        .size_full()
        .p(pad)
        .overflow_y_scroll()
        .child(content)
        .into_any_element()
}

// ── main ────────────────────────────────────────────────────────────────

fn main_view(
    mc: &mut MissionControl,
    snapshot: &MissionSnapshot,
    p: &Palette,
    theme: &Theme,
    rows: usize,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let (icon, state_label, state_color) = state_indicator(snapshot.state, mc.resuming, p);
    let counts = mission::progress_counts(&snapshot.features, snapshot.mission_settings.as_ref());
    let active_total = counts.total - counts.cancelled;
    let pending = active_total.saturating_sub(counts.completed);
    let display_total = counts.completed + pending + counts.estimated_validation;
    let workers = mission::worker_sessions(snapshot, mission::now_ms());
    let active_worker = mission::latest_active_worker(&workers).cloned();

    // State row with the progress bar.
    let bar = {
        let (filled, pending_cells, estimate) = mission::progress_bar_segments(
            counts.completed,
            pending,
            counts.estimated_validation,
            1000,
        );
        let bar_color = if mc.resuming && snapshot.state == MissionState::Paused {
            p.paused
        } else {
            state_color
        };
        div()
            .flex_1()
            .h(px(8.0))
            .rounded(px(4.0))
            .overflow_hidden()
            .flex()
            .flex_row()
            .bg(theme.element_hover)
            .child(
                div()
                    .h_full()
                    .flex_basis(gpui::relative(filled as f32 / 1000.0))
                    .bg(bar_color),
            )
            .when(pending_cells > 0, |b| {
                b.child(
                    div()
                        .h_full()
                        .flex_basis(gpui::relative(pending_cells as f32 / 1000.0))
                        .bg(p.paused.opacity(0.55)),
                )
            })
            .child(
                div()
                    .h_full()
                    .flex_basis(gpui::relative(estimate as f32 / 1000.0)),
            )
    };
    let state_row = div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(10.0))
        .px(px(16.0))
        .h(px(40.0))
        .child(label(icon, state_color))
        .child(label(state_label, state_color).font_weight(gpui::FontWeight::SEMIBOLD))
        .child(bar)
        .child(label(
            format!("{}/{}", counts.completed, display_total),
            state_color,
        ))
        .when(counts.estimated_validation > 0, |row| {
            row.child(label(
                format!("[+{}]", counts.estimated_validation),
                p.tertiary,
            ))
        });

    // Left: the active feature.
    let left = match snapshot.active_feature() {
        None => div().child(label(
            if snapshot.state == MissionState::Completed {
                "All features completed."
            } else {
                "No Active Feature"
            },
            p.tertiary,
        )),
        Some(feature) => active_feature_card(feature, p),
    };

    // Right: features box over the progress log.
    let top_rows = if active_worker.is_some() {
        rows * 65 / 100
    } else {
        rows
    };
    let max_features = (top_rows / 2).max(3).saturating_sub(2).max(1);
    let (shown, hidden) = mission::feature_display_list(&snapshot.features, max_features);
    let features_box = div()
        .flex()
        .flex_col()
        .gap(px(2.0))
        .child(
            div()
                .flex()
                .flex_row()
                .justify_between()
                .mb(px(6.0))
                .child(section_title("Features", p))
                .child(label(
                    format!("{}/{}", counts.completed, active_total),
                    p.tertiary,
                )),
        )
        .children(shown.into_iter().map(|f| {
            let (icon, color) = feature_icon(f.status, p);
            let active = f.status == FeatureStatus::InProgress;
            div()
                .flex()
                .flex_row()
                .gap(px(8.0))
                .px(px(6.0))
                .rounded(px(5.0))
                .when(active, |r| r.bg(theme.accent_wash))
                .child(label(icon, if active { p.active } else { color }))
                .child(
                    label(f.id.clone(), if active { p.emphasis } else { p.tertiary })
                        .flex_1()
                        .min_w_0()
                        .truncate(),
                )
        }))
        .when(hidden > 0, |b| {
            b.child(label(format!("+{hidden} more"), p.ghost))
        });
    let log: Vec<&ProgressLogEntry> = snapshot
        .progress_log
        .iter()
        .filter(|e| !matches!(e, ProgressLogEntry::WorkerSelectedFeature { .. }))
        .rev()
        .collect();
    let log_rows = top_rows.saturating_sub(max_features + 6).max(2);
    mc.progress_scroll = mc.progress_scroll.min(log.len().saturating_sub(log_rows));
    let now = mission::now_ms();
    let paging = (log.len() > log_rows).then(|| {
        format!(
            "{}-{} of {}",
            mc.progress_scroll + 1,
            (mc.progress_scroll + log_rows).min(log.len()),
            log.len()
        )
    });
    let progress_box = div()
        .flex()
        .flex_col()
        .gap(px(2.0))
        .child(
            div()
                .flex()
                .flex_row()
                .justify_between()
                .mb(px(6.0))
                .child(section_title("Progress Log", p))
                .when_some(paging, |r, s| r.child(label(s, p.tertiary))),
        )
        .when(log.is_empty(), |b| {
            b.child(label("No progress entries yet.", p.tertiary))
        })
        .children(
            log.iter()
                .skip(mc.progress_scroll)
                .take(log_rows)
                .map(|entry| {
                    let age = entry
                        .timestamp()
                        .map(|ts| mission::format_log_age(ts, now))
                        .unwrap_or_default();
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(10.0))
                        .text_size(crate::typography::ui_rems(12.0))
                        .child(div().w(px(64.0)).flex_none().text_color(p.ghost).child(age))
                        .child(spans(progress_entry(entry, p)).flex_1().min_w_0())
                }),
        );
    // One column in the right pane: the active feature, the features, the
    // log (Droid's side-by-side boxes need its full terminal width).
    let columns = div()
        .id("mc-main-column")
        .flex()
        .flex_col()
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .border_t_1()
        .border_color(p.border)
        .child(
            div()
                .min_w_0()
                .p(px(16.0))
                .border_b_1()
                .border_color(p.border)
                .child(left),
        )
        .child(
            div()
                .min_w_0()
                .p(px(16.0))
                .border_b_1()
                .border_color(p.border)
                .child(features_box),
        )
        .child(div().min_w_0().p(px(16.0)).child(progress_box));

    let worker_section =
        active_worker.map(|w| active_worker_section(mc, snapshot, &w, p, theme, rows, cx));
    div()
        .flex()
        .flex_col()
        .size_full()
        .child(state_row)
        .child(columns)
        .when_some(worker_section, |d, s| d.child(s))
        .into_any_element()
}

fn active_feature_card(feature: &MissionFeature, p: &Palette) -> gpui::Div {
    let list = |title: &'static str, items: &[String]| {
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .mt(px(10.0))
            .child(label(title, p.tertiary))
            .children(items.iter().take(COLLAPSED_LIST_ITEMS).map(|item| {
                div()
                    .flex()
                    .flex_row()
                    .gap(px(6.0))
                    .pl(px(10.0))
                    .child(label("·", p.tertiary))
                    .child(label(item.clone(), p.emphasis).flex_1().min_w_0().truncate())
            }))
            .when(items.len() > COLLAPSED_LIST_ITEMS, |d| {
                d.child(label(
                    format!("   · +{} more", items.len() - COLLAPSED_LIST_ITEMS),
                    p.ghost,
                ))
            })
    };
    div()
        .flex()
        .flex_col()
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(10.0))
                .child(section_title("Active Feature", p))
                .child(label(feature.id.clone(), p.tertiary).truncate()),
        )
        .child(
            div()
                .mt(px(8.0))
                .flex()
                .flex_row()
                .gap(px(4.0))
                .child(label("skill", p.tertiary))
                .child(label(feature.skill_name.clone(), p.paused)),
        )
        .when_some(feature.milestone.clone(), |d, m| {
            d.child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(4.0))
                    .child(label("milestone", p.tertiary))
                    .child(label(m, p.paused)),
            )
        })
        .when(!feature.preconditions.is_empty(), |d| {
            d.child(list("Preconditions", &feature.preconditions))
        })
        .when(!feature.expected_behavior.is_empty(), |d| {
            d.child(list("Expected Behavior", &feature.expected_behavior))
        })
        .when(!feature.description.is_empty(), |d| {
            d.child(
                div()
                    .mt(px(10.0))
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(label("Description", p.tertiary))
                    .children(numbered(&feature.description).into_iter().map(|(n, t)| {
                        div()
                            .flex()
                            .flex_row()
                            .gap(px(6.0))
                            .pl(px(10.0))
                            .when_some(n, |r, n| {
                                r.child(label(format!("{n}."), p.tertiary).flex_none())
                            })
                            .child(label(t, p.emphasis).flex_1().min_w_0())
                    })),
            )
        })
}

fn active_worker_section(
    mc: &MissionControl,
    snapshot: &MissionSnapshot,
    worker: &WorkerSession,
    p: &Palette,
    theme: &Theme,
    rows: usize,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let live = worker.status == WorkerStatus::Running;
    let elapsed = match (live, worker.active_duration_anchor_ms) {
        (true, Some(anchor)) => {
            mission::format_duration_compact((mission::now_ms() - anchor).max(0))
        }
        _ => worker.duration.clone(),
    };
    let doc = mission::worker_doc_id(&mc.chat_id, &worker.session_id);
    let entries: Vec<SessionMessageEntry> = mc.state.read(cx).sub_transcript(&doc).to_vec();
    let items = compact_items(&entries);
    let max_items = (rows * 35 / 100).saturating_sub(3).max(2) / 2;
    let activity = activity_line(snapshot, &worker.session_id, live, &items, p);
    div()
        .flex()
        .flex_col()
        .border_t_1()
        .border_color(p.border)
        .p(px(16.0))
        .gap(px(4.0))
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(10.0))
                .child(section_title("Active Worker", p))
                .child(label(format!("#{}", worker.worker_number), p.worker))
                .child(
                    label(worker.feature_id.clone().unwrap_or_default(), p.tertiary)
                        .flex_1()
                        .truncate(),
                )
                .child(label("Duration", p.tertiary))
                .child(label(elapsed, p.emphasis)),
        )
        .when_some(activity, |d, a| d.child(a))
        .children(
            items
                .iter()
                .rev()
                .take(max_items)
                .rev()
                .map(|item| compact_item(item, 2, p, theme)),
        )
        .when(items.is_empty() && !live, |d| {
            d.child(label("No worker activity.", p.tertiary))
        })
        .into_any_element()
}

// ── compact transcript (CompactTranscriptEntries) ──────────────────────

enum CompactItem {
    Message {
        role: MessageRole,
        text: String,
    },
    Tool {
        name: String,
        params: String,
        resolved: bool,
        error: bool,
        summary: String,
    },
}

fn compact_items(entries: &[SessionMessageEntry]) -> Vec<CompactItem> {
    let mut items = Vec::new();
    for entry in entries {
        for part in &entry.parts {
            match part {
                MessagePart::Text { text, .. } if !text.trim().is_empty() => {
                    items.push(CompactItem::Message {
                        role: entry.role,
                        text: text.clone(),
                    })
                }
                MessagePart::Tool {
                    call,
                    resolved,
                    is_error,
                    output,
                    ..
                } => {
                    let (name, params) = tool_summary(call);
                    items.push(CompactItem::Tool {
                        name,
                        params,
                        resolved: *resolved,
                        error: *is_error,
                        summary: output
                            .as_deref()
                            .and_then(|o| o.lines().find(|l| !l.trim().is_empty()))
                            .unwrap_or_default()
                            .trim()
                            .to_owned(),
                    })
                }
                _ => {}
            }
        }
    }
    items
}

/// `getCompactToolParams`: a tool's name and its one key parameter.
fn tool_summary(call: &zeron_proto::ToolCall) -> (String, String) {
    let value = serde_json::to_value(call).unwrap_or_default();
    let kind = value["kind"].as_str().unwrap_or("tool").to_owned();
    let input = if value["input"].is_object() {
        &value["input"]
    } else {
        &value
    };
    let name = value["name"]
        .as_str()
        .or(value["tool"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let mut c = kind.chars();
            c.next()
                .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
                .unwrap_or(kind)
        });
    let key = ["file_path", "filePath", "path", "folder"]
        .iter()
        .find_map(|k| input[k].as_str())
        .map(|p| p.rsplit(['/', '\\']).next().unwrap_or(p).to_owned())
        .or_else(|| input["command"].as_str().map(single_line))
        .or_else(|| input["pattern"].as_str().map(|p| format!("\"{p}\"")))
        .or_else(|| input["url"].as_str().map(str::to_owned))
        .or_else(|| input["prompt"].as_str().map(single_line))
        .or_else(|| input["query"].as_str().map(single_line))
        .unwrap_or_default();
    (name, key)
}

fn single_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn compact_item(item: &CompactItem, lines: usize, p: &Palette, theme: &Theme) -> AnyElement {
    match item {
        CompactItem::Message { role, text: body } => {
            let (marker, color) = match role {
                MessageRole::User => ("›", p.active),
                MessageRole::Assistant => ("⛬", p.emphasis),
                MessageRole::System => ("·", p.tertiary),
            };
            div()
                .flex()
                .flex_row()
                .gap(px(8.0))
                .child(label(marker, color).flex_none())
                .child(
                    text(12.5)
                        .text_color(if *role == MessageRole::Assistant {
                            p.emphasis
                        } else {
                            p.tertiary
                        })
                        .line_clamp(lines)
                        .child(body.clone()),
                )
                .into_any_element()
        }
        CompactItem::Tool {
            name,
            params,
            resolved,
            error,
            summary,
        } => {
            let (mark, color) = match (resolved, error) {
                (false, _) => ("●", p.active),
                (true, false) => ("✓", p.done),
                (true, true) => ("✗", p.fail),
            };
            div()
                .flex()
                .flex_col()
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(8.0))
                        .text_size(crate::typography::ui_rems(12.5))
                        .child(div().text_color(color).child(mark))
                        .child(
                            div()
                                .text_color(p.emphasis)
                                .font_weight(gpui::FontWeight::MEDIUM)
                                .child(name.clone()),
                        )
                        .child(
                            div()
                                .text_color(theme.code_text)
                                .font_family(theme.font_mono.clone())
                                .min_w_0()
                                .truncate()
                                .child(params.clone()),
                        ),
                )
                .when(lines > 1 && !summary.is_empty(), |d| {
                    d.child(
                        text(12.0)
                            .pl(px(18.0))
                            .text_color(p.tertiary)
                            .line_clamp(lines - 1)
                            .child(summary.clone()),
                    )
                })
                .into_any_element()
        }
    }
}

/// `MissionWorkerActivityStatus`.
fn activity_line(
    snapshot: &MissionSnapshot,
    worker: &str,
    active: bool,
    items: &[CompactItem],
    p: &Palette,
) -> Option<gpui::Div> {
    if !active {
        return None;
    }
    let activity = snapshot.worker_activity.get(worker);
    let phase = activity.map_or(WorkerPhase::Starting, |a| a.phase());
    let has_output = matches!(
        items.last(),
        Some(CompactItem::Message { role: MessageRole::Assistant, text }) if !text.trim().is_empty()
    );
    let elapsed_ms = activity.map_or(0, |a| (mission::now_ms() - a.changed_at_ms).max(0));
    let elapsed = mission::format_elapsed(elapsed_ms);
    let line = match phase {
        WorkerPhase::Starting => "Starting worker…".to_owned(),
        WorkerPhase::WaitingForModel if has_output => return None,
        WorkerPhase::WaitingForModel if elapsed_ms >= mission::WORKER_DELAYED_RESPONSE_MS => {
            format!("Model response is taking longer than usual · {elapsed}")
        }
        WorkerPhase::WaitingForModel => format!("Waiting for model output · {elapsed}"),
        WorkerPhase::RunningTool => "Running tool…".to_owned(),
        WorkerPhase::WaitingForApproval => "Waiting for approval".to_owned(),
        WorkerPhase::Compacting => "Compressing session history…".to_owned(),
    };
    Some(label(line, p.tertiary))
}

// ── features ────────────────────────────────────────────────────────────

fn filtered_features(mc: &MissionControl, snapshot: &MissionSnapshot) -> Vec<MissionFeature> {
    snapshot
        .features
        .iter()
        .filter(|f| mc.feature_filter.admits(f.status))
        .cloned()
        .collect()
}

fn filtered_workers(mc: &mut MissionControl, snapshot: &MissionSnapshot) -> Vec<WorkerSession> {
    let mut workers = mission::worker_sessions(snapshot, mission::now_ms());
    mission::order_workers_for_display(&mut workers);
    for w in &mut workers {
        // The TUI's static durations: a running worker's duration stays as
        // first shown; an ended one's settles once.
        match mc.static_durations.get(&w.session_id) {
            Some(shown) if w.status == WorkerStatus::Running => w.duration = shown.clone(),
            _ => {
                mc.static_durations
                    .insert(w.session_id.clone(), w.duration.clone());
            }
        }
    }
    workers
        .into_iter()
        .filter(|w| mc.worker_filter.admits(w.status))
        .collect()
}

fn selected_index<T>(rows: &[T], key: Option<&str>, row_key: impl Fn(&T) -> &str) -> usize {
    key.and_then(|k| rows.iter().position(|r| row_key(r) == k))
        .unwrap_or(0)
}

fn filter_tabs<F: Copy + PartialEq + 'static>(
    all: &[F],
    current: F,
    label_of: impl Fn(F) -> &'static str,
    count_of: impl Fn(F) -> usize,
    theme: &Theme,
    on_pick: impl Fn(&mut MissionControl, F, &mut Context<MissionControl>) + Copy + 'static,
    cx: &mut Context<MissionControl>,
) -> gpui::Div {
    div()
        .flex()
        .flex_row()
        .gap(px(4.0))
        .children(all.iter().enumerate().map(|(ix, f)| {
            let f = *f;
            chip(
                ("mc-filter", ix),
                format!("{} ({})", label_of(f), count_of(f)),
                f == current,
                theme,
            )
            .on_click(cx.listener(move |mc, _, _, cx| on_pick(mc, f, cx)))
        }))
}

fn features_view(
    mc: &mut MissionControl,
    snapshot: &MissionSnapshot,
    p: &Palette,
    theme: &Theme,
    rows: usize,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let features = filtered_features(mc, snapshot);
    let selected = selected_index(&features, mc.feature_selected.as_deref(), |f| &f.id);
    let count = |f: FeatureFilter| {
        snapshot
            .features
            .iter()
            .filter(|x| f.admits(x.status))
            .count()
    };
    let window = rows.saturating_sub(8).max(5);
    let start = selected.saturating_sub(window - 1);
    div()
        .flex()
        .flex_col()
        .gap(px(8.0))
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(6.0))
                .child(section_title("Features", p))
                .child(label(format!("({})", features.len()), p.tertiary)),
        )
        .child(filter_tabs(
            &FeatureFilter::ALL,
            mc.feature_filter,
            FeatureFilter::label,
            count,
            theme,
            |mc, f, cx| {
                mc.feature_filter = f;
                mc.feature_selected = None;
                cx.notify();
            },
            cx,
        ))
        .child(rule(p))
        .child(
            div()
                .flex()
                .flex_col()
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .px(px(8.0))
                        .text_size(crate::typography::ui_rems(11.5))
                        .text_color(p.tertiary)
                        .child(div().w(px(24.0)))
                        .child(div().w(px(110.0)).child("Status"))
                        .child(div().child("Milestone/ID")),
                )
                .when(features.is_empty(), |d| {
                    d.child(label("No features match the current filter.", p.tertiary))
                })
                .children(
                    features
                        .iter()
                        .enumerate()
                        .skip(start)
                        .take(window)
                        .map(|(ix, f)| {
                            let (icon, color) = feature_icon(f.status, p);
                            let is_selected = ix == selected;
                            let id = f.id.clone();
                            div()
                                .id(("mc-feature", ix))
                                .flex()
                                .flex_row()
                                .items_center()
                                .h(px(ROW + 4.0))
                                .px(px(8.0))
                                .rounded(px(6.0))
                                .cursor_pointer()
                                .when(is_selected, |r| r.bg(theme.element_active))
                                .hover(|s| s.bg(theme.element_hover))
                                .on_click(cx.listener(move |mc, _, _, cx| {
                                    mc.feature_selected = Some(id.clone());
                                    mc.push(
                                        View::FeatureDetail {
                                            feature_id: id.clone(),
                                        },
                                        Some(ix),
                                        cx,
                                    );
                                }))
                                .child(label(icon, color).w(px(24.0)))
                                .child(
                                    label(
                                        feature_status_label(f.status),
                                        if is_selected { p.emphasis } else { p.tertiary },
                                    )
                                    .w(px(110.0)),
                                )
                                .child(
                                    label(
                                        format!(
                                            "{}/{}",
                                            f.milestone.as_deref().unwrap_or("-"),
                                            f.id
                                        ),
                                        if is_selected { p.emphasis } else { p.tertiary },
                                    )
                                    .truncate(),
                                )
                        }),
                )
                .when(features.len() > window, |d| {
                    d.child(label(
                        format!(
                            " ... showing {}-{} of {}",
                            start + 1,
                            (start + window).min(features.len()),
                            features.len()
                        ),
                        p.tertiary,
                    ))
                }),
        )
        .into_any_element()
}

fn feature_detail(
    mc: &mut MissionControl,
    feature: &MissionFeature,
    p: &Palette,
    rows: usize,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let (icon, color) = feature_icon(feature.status, p);
    let workers = feature.worker_session_ids.clone().unwrap_or_default();
    mc.detail_worker = mc.detail_worker.min(workers.len().saturating_sub(1));
    let last = workers.last().cloned();
    let completed = (feature.status == FeatureStatus::Completed)
        .then(|| last.clone())
        .flatten();
    let current = (feature.status == FeatureStatus::InProgress)
        .then(|| last.clone())
        .flatten();
    let collapsed = |items: &[String]| {
        if items.len() == COLLAPSED_LIST_ITEMS + 1 {
            COLLAPSED_LIST_ITEMS + 1
        } else {
            COLLAPSED_LIST_ITEMS
        }
    };
    let long_pre = feature.preconditions.len() > collapsed(&feature.preconditions);
    let long_exp = feature.expected_behavior.len() > collapsed(&feature.expected_behavior);
    let first_truncated = if long_pre {
        Some(0)
    } else if long_exp {
        Some(1)
    } else {
        None
    };
    let expanded = mc.detail_expanded;
    let list = |title: &'static str, items: &[String], which: usize| {
        let shown = if expanded {
            items.len()
        } else {
            collapsed(items)
        };
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(label(title, p.tertiary))
            .children(items.iter().take(shown).map(|item| {
                div()
                    .flex()
                    .flex_row()
                    .gap(px(6.0))
                    .child(label("·", p.tertiary))
                    .child(label(item.clone(), p.emphasis).flex_1().min_w_0())
            }))
            .when(!expanded && items.len() > shown, |d| {
                d.child(label(
                    format!(
                        "... +{} more{}",
                        items.len() - shown,
                        if first_truncated == Some(which) {
                            "; space to expand"
                        } else {
                            ""
                        }
                    ),
                    p.tertiary,
                ))
            })
    };
    let window = (rows.saturating_sub(25) / 2).max(3);
    let start = mc.detail_worker.saturating_sub(window - 1);
    div()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .child(
            div()
                .flex()
                .flex_row()
                .flex_wrap()
                .items_baseline()
                .gap(px(6.0))
                .child(
                    text(12.0)
                        .text_color(p.emphasis)
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .child(feature.id.clone()),
                )
                .child(label("·", p.tertiary))
                .child(label(
                    format!("{icon} {}", feature_status_label(feature.status)),
                    color,
                ))
                .when_some(feature.milestone.clone(), |d, m| {
                    d.child(label("·", p.tertiary)).child(label(m, p.tertiary))
                }),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(label("Description", p.tertiary))
                .children(numbered(&feature.description).into_iter().map(|(n, t)| {
                    div()
                        .flex()
                        .flex_row()
                        .gap(px(6.0))
                        .when(n.is_some(), |d| d.mt(px(6.0)))
                        .when_some(n, |r, n| {
                            r.child(label(format!("{n}."), p.tertiary).flex_none())
                        })
                        .child(label(t, p.emphasis).flex_1().min_w_0())
                })),
        )
        .when(!feature.preconditions.is_empty(), |d| {
            d.child(list("Preconditions", &feature.preconditions, 0))
        })
        .when(!feature.expected_behavior.is_empty(), |d| {
            d.child(list("Expected Behavior", &feature.expected_behavior, 1))
        })
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(section_title("Worker Sessions", p))
                .child(rule(p))
                .when(workers.is_empty(), |d| {
                    d.child(label("No worker sessions yet.", p.tertiary))
                })
                .children(
                    workers
                        .iter()
                        .enumerate()
                        .skip(start)
                        .take(window)
                        .map(|(ix, id)| {
                            let selected = ix == mc.detail_worker;
                            let worker = id.clone();
                            let feature_id = feature.id.clone();
                            div()
                                .id(("mc-detail-worker", ix))
                                .flex()
                                .flex_row()
                                .gap(px(6.0))
                                .px(px(6.0))
                                .rounded(px(5.0))
                                .cursor_pointer()
                                .hover(|s| s.bg(p.border))
                                .on_click(cx.listener(move |mc, _, _, cx| {
                                    mc.detail_worker = ix;
                                    mc.push(
                                        View::SessionViewer {
                                            worker: worker.clone(),
                                            feature_id: Some(feature_id.clone()),
                                        },
                                        Some(ix),
                                        cx,
                                    );
                                }))
                                .child(label(
                                    if selected { ">" } else { " " },
                                    if selected { p.active } else { p.tertiary },
                                ))
                                .child(
                                    label(id.clone(), if selected { p.active } else { p.tertiary })
                                        .truncate(),
                                )
                                .when(current.as_deref() == Some(id.as_str()), |r| {
                                    r.child(label("(current)", p.active))
                                })
                                .when(completed.as_deref() == Some(id.as_str()), |r| {
                                    r.child(label("(completed)", p.done))
                                })
                        }),
                )
                .when(workers.len() > window, |d| {
                    d.child(label(
                        format!(
                            " ... showing {}-{} of {}",
                            start + 1,
                            (start + window).min(workers.len()),
                            workers.len()
                        ),
                        p.tertiary,
                    ))
                }),
        )
        .into_any_element()
}

fn workers_view(
    mc: &mut MissionControl,
    snapshot: &MissionSnapshot,
    p: &Palette,
    theme: &Theme,
    rows: usize,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let all = {
        let filter = mc.worker_filter;
        mc.worker_filter = WorkerFilter::All;
        let all = filtered_workers(mc, snapshot);
        mc.worker_filter = filter;
        all
    };
    let workers: Vec<WorkerSession> = all
        .iter()
        .filter(|w| mc.worker_filter.admits(w.status))
        .cloned()
        .collect();
    let selected = selected_index(&workers, mc.worker_selected.as_deref(), |w| &w.session_id);
    let count = |f: WorkerFilter| all.iter().filter(|w| f.admits(w.status)).count();
    let window = rows.saturating_sub(12).max(3);
    let start = selected.saturating_sub(window - 1);
    let col = |w: f32, s: String, c: gpui::Hsla| label(s, c).w(px(w)).flex_none().truncate();
    div()
        .flex()
        .flex_col()
        .gap(px(8.0))
        .child(
            div()
                .flex()
                .flex_row()
                .gap(px(6.0))
                .child(section_title("Workers", p))
                .child(label(format!("({})", workers.len()), p.tertiary)),
        )
        .child(filter_tabs(
            &WorkerFilter::ALL,
            mc.worker_filter,
            WorkerFilter::label,
            count,
            theme,
            |mc, f, cx| {
                mc.worker_filter = f;
                mc.worker_selected = None;
                cx.notify();
            },
            cx,
        ))
        .child(rule(p))
        .child(
            div()
                .flex()
                .flex_row()
                .px(px(8.0))
                .text_size(crate::typography::ui_rems(11.5))
                .text_color(p.tertiary)
                .child(div().w(px(24.0)))
                .child(div().w(px(36.0)).child("#"))
                .child(div().w(px(96.0)).child("Session"))
                .child(div().w(px(64.0)).child("Start"))
                .child(div().w(px(88.0)).child("Duration"))
                .child(div().w(px(80.0)).child("Status"))
                .child(div().child("Feature")),
        )
        .when(workers.is_empty(), |d| {
            d.child(label("No workers match the current filter.", p.tertiary))
        })
        .children(
            workers
                .iter()
                .enumerate()
                .skip(start)
                .take(window)
                .map(|(ix, w)| {
                    let (icon, color) = worker_icon(w.status, p);
                    let is_selected = ix == selected;
                    let text_color = if is_selected { p.emphasis } else { p.tertiary };
                    let worker = w.session_id.clone();
                    let feature_id = w.feature_id.clone();
                    div()
                        .id(("mc-worker", ix))
                        .flex()
                        .flex_row()
                        .items_center()
                        .h(px(ROW + 4.0))
                        .px(px(8.0))
                        .rounded(px(6.0))
                        .cursor_pointer()
                        .when(is_selected, |r| r.bg(theme.element_active))
                        .hover(|s| s.bg(theme.element_hover))
                        .on_click(cx.listener(move |mc, _, _, cx| {
                            mc.worker_selected = Some(worker.clone());
                            mc.push(
                                View::SessionViewer {
                                    worker: worker.clone(),
                                    feature_id: feature_id.clone(),
                                },
                                Some(ix),
                                cx,
                            );
                        }))
                        .child(col(24.0, icon.into(), color))
                        .child(col(36.0, w.worker_number.to_string(), text_color))
                        .child(col(96.0, w.short_id.clone(), p.worker))
                        .child(col(64.0, w.start_time.clone(), text_color))
                        .child(col(88.0, w.duration.clone(), text_color))
                        .child(col(
                            80.0,
                            worker_status_label(w.status).into(),
                            worker_status_color(w.status, p),
                        ))
                        .child(
                            label(
                                w.feature_id.clone().unwrap_or_else(|| "-".into()),
                                text_color,
                            )
                            .truncate(),
                        )
                }),
        )
        .when(workers.len() > window, |d| {
            d.child(label(
                format!(
                    " ... showing {}-{} of {}",
                    start + 1,
                    (start + window).min(workers.len()),
                    workers.len()
                ),
                p.tertiary,
            ))
        })
        .into_any_element()
}

// ── session + handoff ───────────────────────────────────────────────────

fn session_worker_running(mc: &MissionControl, worker: &str) -> bool {
    mc.workers()
        .iter()
        .any(|w| w.session_id == worker && w.status == WorkerStatus::Running)
}

fn open_handoff(mc: &mut MissionControl, cx: &mut Context<MissionControl>) {
    if let View::SessionViewer { worker, feature_id } = mc.view().clone() {
        mc.push(View::HandoffViewer { worker, feature_id }, None, cx);
    }
}

#[allow(clippy::too_many_arguments)]
fn session_viewer(
    mc: &mut MissionControl,
    snapshot: &MissionSnapshot,
    worker: &str,
    feature_id: Option<String>,
    p: &Palette,
    theme: &Theme,
    rows: usize,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let workers = mission::worker_sessions(snapshot, mission::now_ms());
    let current = workers.iter().find(|w| w.session_id == worker);
    let status = current.map(|w| w.status);
    let feature_id = current.and_then(|w| w.feature_id.clone()).or(feature_id);
    let description = current.and_then(|w| w.feature_description.clone());
    let live = status == Some(WorkerStatus::Running);
    let duration = match (live, current.and_then(|w| w.active_duration_anchor_ms)) {
        (true, Some(anchor)) => Some(mission::format_duration_compact(
            (mission::now_ms() - anchor).max(0),
        )),
        _ => current.map(|w| w.duration.clone()),
    };
    let model = snapshot
        .worker_model(worker)
        .map(|m| match &m.reasoning_effort {
            Some(effort) => format!("{} ({effort})", m.model_id),
            None => m.model_id.clone(),
        });
    let doc = mission::worker_doc_id(&mc.chat_id, worker);
    let entries: Vec<SessionMessageEntry> = mc.state.read(cx).sub_transcript(&doc).to_vec();
    let items = compact_items(&entries);
    let banner_lines = 6
        + usize::from(feature_id.is_some())
        + usize::from(description.is_some())
        + usize::from(model.is_some())
        + usize::from(live);
    let message_lines = if mc.message_mode { 4 } else { 0 };
    let available = rows.saturating_sub(banner_lines + message_lines).max(1);
    let visible = (available / mc.session_lines).max(1);
    let max_scroll = items.len().saturating_sub(visible);
    if mc.session_follow {
        mc.session_scroll = max_scroll;
    } else {
        mc.session_scroll = mc.session_scroll.min(max_scroll);
    }
    let activity = activity_line(snapshot, worker, live, &items, p);
    let field = |name: &'static str, value: String| {
        div()
            .flex()
            .flex_row()
            .child(label(name, p.tertiary))
            .child(label(value, p.emphasis).truncate())
    };
    div()
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(section_title("Worker Session", p))
        .child(field("Session: ", worker.to_owned()).mt(px(6.0)))
        .when_some(description, |d, s| d.child(label(s, p.emphasis).truncate()))
        .when_some(feature_id, |d, f| d.child(field("Feature: ", f)))
        .when_some(model, |d, m| d.child(field("Model: ", m)))
        .child(
            div()
                .flex()
                .flex_row()
                .child(label("Status: ", p.tertiary))
                .child(label(
                    status.map_or("Unknown", worker_status_label),
                    status.map_or(p.tertiary, |s| worker_status_color(s, p)),
                ))
                .when_some(duration, |d, t| d.child(label(" · Duration: ", p.tertiary)).child(label(t, p.emphasis).flex_1().min_w_0())),
        )
        .child(rule(p).mt(px(4.0)))
        .when_some(activity, |d, a| d.child(a))
        .when(items.is_empty(), |d| {
            d.child(if live {
                label("Waiting for transcript...", p.tertiary)
            } else {
                div()
                    .flex()
                    .flex_col()
                    .child(label("Transcript unavailable for this worker session.", p.tertiary))
                    .child(label(
                        "Mission Control still loaded the worker metadata above, but no local transcript file is available.",
                        p.ghost,
                    ))
            })
        })
        .children(
            items
                .iter()
                .skip(mc.session_scroll)
                .take(visible)
                .map(|item| compact_item(item, mc.session_lines, p, theme)),
        )
        .when(items.len() > visible, |d| {
            d.child(label(
                format!("{}-{} / {}", mc.session_scroll + 1, (mc.session_scroll + visible).min(items.len()), items.len()),
                p.tertiary,
            ))
        })
        .when(mc.message_mode, |d| {
            d.child(
                div()
                    .mt(px(8.0))
                    .p(px(10.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(theme.border_strong)
                    .bg(theme.input_bg)
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .when_some(mc.message_error.clone(), |d, e| d.child(label(e, p.fail)))
                    .child(if mc.message.is_empty() {
                        label("Type message to send to worker...", p.ghost)
                    } else {
                        label(format!("{}▏", mc.message), p.emphasis)
                    })
                    .child(label("Enter: send · Esc: close input", p.ghost)),
            )
        })
        .into_any_element()
}

fn handoff_viewer(
    snapshot: &MissionSnapshot,
    worker: &str,
    feature_id: Option<String>,
    p: &Palette,
) -> AnyElement {
    let banner = div()
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(section_title("Worker Handoff", p))
        .child(
            div()
                .flex()
                .flex_row()
                .mt(px(6.0))
                .child(label("Session: ", p.tertiary))
                .child(label(worker.to_owned(), p.emphasis)),
        )
        .when_some(feature_id, |d, f| {
            d.child(
                div()
                    .flex()
                    .flex_row()
                    .child(label("Feature: ", p.tertiary))
                    .child(label(f, p.emphasis)),
            )
        })
        .child(rule(p).mt(px(4.0)));
    let Some(handoff) = snapshot.handoff(worker) else {
        return div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(banner)
            .child(label("No handoff available yet.", p.tertiary))
            .into_any_element();
    };
    let section = |title: &'static str, body: Option<&str>, color: gpui::Hsla| {
        body.map(str::trim).filter(|b| !b.is_empty()).map(|b| {
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(label(title, p.tertiary))
                .child(label(b.to_owned(), color).pl(px(12.0)))
        })
    };
    let issues = &handoff.discovered_issues;
    div()
        .flex()
        .flex_col()
        .gap(px(12.0))
        .child(banner)
        .when_some(
            section("Summary", handoff.salient_summary.as_deref(), p.emphasis),
            |d, s| d.child(s),
        )
        .when_some(
            section(
                "What Was Left Undone",
                Some(&handoff.what_was_left_undone),
                p.paused,
            ),
            |d, s| d.child(s),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(label(
                    if issues.is_empty() {
                        "Discovered Issues".to_owned()
                    } else {
                        format!("Discovered Issues {}", issues.len())
                    },
                    p.tertiary,
                ))
                .when(issues.is_empty(), |d| {
                    d.child(label("(none)", p.tertiary).pl(px(12.0)))
                })
                .children(issues.iter().map(|issue| {
                    let severity = serde_json::to_value(issue.severity)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_default();
                    div()
                        .flex()
                        .flex_col()
                        .pl(px(12.0))
                        .gap(px(2.0))
                        .child(label(
                            format!("[{severity}]"),
                            if severity == "blocking" {
                                p.fail
                            } else {
                                p.tertiary
                            },
                        ))
                        .child(label(issue.description.clone(), p.emphasis))
                        .when_some(issue.suggested_fix.clone(), |d, fix| {
                            d.child(
                                div()
                                    .pl(px(12.0))
                                    .flex()
                                    .flex_col()
                                    .child(label("Suggested fix:", p.tertiary))
                                    .child(label(fix, p.paused)),
                            )
                        })
                })),
        )
        .into_any_element()
}

// ── models ──────────────────────────────────────────────────────────────

#[derive(Clone, Copy)]
enum ModelsRow {
    Model(ModelTarget),
    SkipScrutiny,
    SkipUserTesting,
}

const MODELS_ROWS: [ModelsRow; 4] = [
    ModelsRow::Model(ModelTarget::Worker),
    ModelsRow::Model(ModelTarget::Validation),
    ModelsRow::SkipScrutiny,
    ModelsRow::SkipUserTesting,
];

fn activate_models_row(mc: &mut MissionControl, row: ModelsRow, cx: &mut Context<MissionControl>) {
    match row {
        ModelsRow::Model(target) => {
            let saved = mc.models_selected;
            mc.push(View::MissionModelSelector { target }, Some(saved), cx)
        }
        ModelsRow::SkipScrutiny | ModelsRow::SkipUserTesting => {
            let current = mc.mission_settings();
            let settings = if matches!(row, ModelsRow::SkipScrutiny) {
                MissionModelSettings {
                    skip_scrutiny: Some(!current.skip_scrutiny.unwrap_or(false)),
                    ..Default::default()
                }
            } else {
                MissionModelSettings {
                    skip_user_testing: Some(!current.skip_user_testing.unwrap_or(false)),
                    ..Default::default()
                }
            };
            mc.command(MissionCommand::Settings { settings }, cx);
        }
    }
}

fn models_view(
    mc: &mut MissionControl,
    p: &Palette,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let settings = mc.mission_settings();
    let model_value = |model: &Option<String>, effort: &Option<String>| match (model, effort) {
        (Some(m), Some(e)) => format!("{} ({e})", mc.model_label(m)),
        (Some(m), None) => mc.model_label(m),
        (None, _) => "Default".to_owned(),
    };
    let row = |ix: usize,
               title: &'static str,
               description: &'static str,
               value: String,
               mission: bool,
               mc: &MissionControl,
               cx: &mut Context<MissionControl>| {
        let selected = ix == mc.models_selected;
        div()
            .id(("mc-models", ix))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .p(px(8.0))
            .rounded(px(8.0))
            .cursor_pointer()
            .when(selected, |r| r.bg(theme.element_active))
            .hover(|s| s.bg(theme.element_hover))
            .on_click(cx.listener(move |mc, _, _, cx| {
                mc.models_selected = ix;
                activate_models_row(mc, MODELS_ROWS[ix], cx);
            }))
            .child(
                div()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .child(label(title, p.emphasis))
                    .child(label(description, p.tertiary)),
            )
            .when(mission, |r| r.child(label("[mission]", p.active)))
            .child(label(value, p.emphasis))
    };
    let on_off = |on: Option<bool>| if on.unwrap_or(false) { "ON" } else { "OFF" }.to_owned();
    div()
        .flex()
        .flex_col()
        .gap(px(6.0))
        .child(section_title("Mission Models", p))
        .child(row(
            0,
            "Worker model",
            "Used for feature implementation workers",
            model_value(&settings.worker_model, &settings.worker_reasoning_effort),
            settings.worker_model.is_some(),
            mc,
            cx,
        ))
        .child(row(
            1,
            "Validator model",
            "Used for validation workers (e.g. scrutiny, user testing)",
            model_value(
                &settings.validation_worker_model,
                &settings.validation_worker_reasoning_effort,
            ),
            settings.validation_worker_model.is_some(),
            mc,
            cx,
        ))
        .child(label("Experimental", p.tertiary).mt(px(8.0)))
        .child(row(
            2,
            "Skip scrutiny",
            "Skip code review validation at milestone boundaries",
            on_off(settings.skip_scrutiny),
            false,
            mc,
            cx,
        ))
        .child(row(
            3,
            "Skip user testing",
            "Skip user testing validation at milestone boundaries",
            on_off(settings.skip_user_testing),
            false,
            mc,
            cx,
        ))
        .into_any_element()
}

/// The Droid models the selector offers (the chat's catalog).
fn droid_models(mc: &MissionControl, _cx: &Context<MissionControl>) -> Vec<zeron_proto::Model> {
    mc.models.clone()
}

fn model_selector(
    mc: &mut MissionControl,
    target: ModelTarget,
    p: &Palette,
    theme: &Theme,
    cx: &mut Context<MissionControl>,
) -> AnyElement {
    let models = droid_models(mc, cx);
    let title = match target {
        ModelTarget::Worker => "Worker model",
        ModelTarget::Validation => "Validator model",
    };
    let rows: Vec<(String, String)> = match &mc.selector_model {
        None => models
            .iter()
            .map(|m| (m.id.clone(), m.label.clone()))
            .collect(),
        Some(id) => models
            .iter()
            .find(|m| &m.id == id)
            .map(|m| {
                m.reasoning_levels
                    .iter()
                    .filter_map(|l| serde_json::to_value(l).ok()?.as_str().map(str::to_owned))
                    .map(|e| (e.clone(), e))
                    .collect()
            })
            .unwrap_or_default(),
    };
    mc.selector_selected = mc.selector_selected.min(rows.len().saturating_sub(1));
    div()
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(section_title(title, p))
        .child(label(
            if mc.selector_model.is_some() {
                "Reasoning effort"
            } else {
                "Model"
            },
            p.tertiary,
        ))
        .when(models.is_empty(), |d| {
            d.child(label("Loading model settings...", p.tertiary))
        })
        .children(rows.into_iter().enumerate().map(|(ix, (id, name))| {
            let selected = ix == mc.selector_selected;
            div()
                .id(("mc-selector", ix))
                .px(px(8.0))
                .h(px(ROW + 6.0))
                .flex()
                .items_center()
                .rounded(px(6.0))
                .cursor_pointer()
                .when(selected, |r| r.bg(theme.element_active))
                .hover(|s| s.bg(theme.element_hover))
                .on_click(cx.listener(move |mc, _, _, cx| {
                    mc.selector_selected = ix;
                    pick_selector_row(mc, target, &id, cx);
                }))
                .child(label(name, if selected { p.emphasis } else { p.tertiary }))
        }))
        .into_any_element()
}

fn pick_selector_row(
    mc: &mut MissionControl,
    target: ModelTarget,
    id: &str,
    cx: &mut Context<MissionControl>,
) {
    let models = droid_models(mc, cx);
    let (model, effort) = match mc.selector_model.clone() {
        None => {
            let levels = models
                .iter()
                .find(|m| m.id == id)
                .map(|m| m.reasoning_levels.len())
                .unwrap_or(0);
            if levels > 1 {
                mc.selector_model = Some(id.to_owned());
                mc.selector_selected = 0;
                cx.notify();
                return;
            }
            (id.to_owned(), None)
        }
        Some(model) => (model, Some(id.to_owned())),
    };
    let settings = match target {
        ModelTarget::Worker => MissionModelSettings {
            worker_model: Some(model),
            worker_reasoning_effort: effort,
            ..Default::default()
        },
        ModelTarget::Validation => MissionModelSettings {
            validation_worker_model: Some(model),
            validation_worker_reasoning_effort: effort,
            ..Default::default()
        },
    };
    mc.command(MissionCommand::Settings { settings }, cx);
    mc.back(cx);
}

// ── keys per view ───────────────────────────────────────────────────────

fn cycle_filter(mc: &mut MissionControl, cx: &mut Context<MissionControl>) {
    match mc.view() {
        View::Features => {
            mc.feature_filter = mc.feature_filter.next();
            mc.feature_selected = None;
        }
        View::Workers => {
            mc.worker_filter = mc.worker_filter.next();
            mc.worker_selected = None;
        }
        _ => {}
    }
    cx.notify();
}

#[allow(clippy::too_many_arguments)]
pub(super) fn key(
    mc: &mut MissionControl,
    view: &View,
    key: &str,
    ch: &str,
    up: bool,
    down: bool,
    _window: &mut Window,
    cx: &mut Context<MissionControl>,
) {
    let Some(snapshot) = mc.snapshot.clone() else {
        return;
    };
    match view {
        View::Main => {
            if up {
                mc.progress_scroll = mc.progress_scroll.saturating_sub(1);
            } else if down {
                mc.progress_scroll += 1;
            }
        }
        View::Features => {
            if ch.eq_ignore_ascii_case("t") {
                return cycle_filter(mc, cx);
            }
            let rows = filtered_features(mc, &snapshot);
            let ix = selected_index(&rows, mc.feature_selected.as_deref(), |f| &f.id);
            let next = list_move(ix, rows.len(), up, down, ch);
            if let Some(f) = rows.get(next) {
                mc.feature_selected = Some(f.id.clone());
            }
            if key == "enter"
                && let Some(f) = rows.get(next)
            {
                mc.push(
                    View::FeatureDetail {
                        feature_id: f.id.clone(),
                    },
                    Some(next),
                    cx,
                );
            }
        }
        View::FeatureDetail { feature_id } => {
            if ch == " " {
                mc.detail_expanded = !mc.detail_expanded;
            }
            let workers = snapshot
                .features
                .iter()
                .find(|f| &f.id == feature_id)
                .and_then(|f| f.worker_session_ids.clone())
                .unwrap_or_default();
            if up {
                mc.detail_worker = mc.detail_worker.saturating_sub(1);
            } else if down {
                mc.detail_worker = (mc.detail_worker + 1).min(workers.len().saturating_sub(1));
            } else if key == "enter"
                && let Some(worker) = workers.get(mc.detail_worker)
            {
                let saved = mc.detail_worker;
                mc.push(
                    View::SessionViewer {
                        worker: worker.clone(),
                        feature_id: Some(feature_id.clone()),
                    },
                    Some(saved),
                    cx,
                );
            }
        }
        View::Workers => {
            if ch.eq_ignore_ascii_case("t") {
                return cycle_filter(mc, cx);
            }
            let rows = filtered_workers(mc, &snapshot);
            let ix = selected_index(&rows, mc.worker_selected.as_deref(), |w| &w.session_id);
            let next = list_move(ix, rows.len(), up, down, ch);
            if let Some(w) = rows.get(next) {
                mc.worker_selected = Some(w.session_id.clone());
            }
            if key == "enter"
                && let Some(w) = rows.get(next)
            {
                mc.push(
                    View::SessionViewer {
                        worker: w.session_id.clone(),
                        feature_id: w.feature_id.clone(),
                    },
                    Some(next),
                    cx,
                );
            }
        }
        View::SessionViewer { worker, .. } => match ch {
            "]" => mc.session_lines = (mc.session_lines + 1).min(super::MAX_LINES),
            "[" => mc.session_lines = mc.session_lines.saturating_sub(1).max(super::MIN_LINES),
            "g" => {
                mc.session_follow = false;
                mc.session_scroll = 0;
            }
            "G" => mc.session_follow = true,
            "s" if session_worker_running(mc, worker) => mc.interrupt_and_chat(&worker.clone(), cx),
            "h" => open_handoff(mc, cx),
            _ if up => {
                mc.session_follow = false;
                mc.session_scroll = mc.session_scroll.saturating_sub(1);
            }
            _ if down => mc.session_scroll += 1,
            _ => {}
        },
        View::HandoffViewer { .. } => {}
        View::MissionModels => {
            if up {
                mc.models_selected = mc.models_selected.saturating_sub(1);
            } else if down {
                mc.models_selected = (mc.models_selected + 1).min(MODELS_ROWS.len() - 1);
            } else if key == "enter" {
                activate_models_row(mc, MODELS_ROWS[mc.models_selected], cx);
            }
        }
        View::MissionModelSelector { target } => {
            let models = droid_models(mc, cx);
            let count = match &mc.selector_model {
                None => models.len(),
                Some(id) => models
                    .iter()
                    .find(|m| &m.id == id)
                    .map_or(0, |m| m.reasoning_levels.len()),
            };
            if up {
                mc.selector_selected = mc.selector_selected.saturating_sub(1);
            } else if down {
                mc.selector_selected = (mc.selector_selected + 1).min(count.saturating_sub(1));
            } else if key == "enter" {
                let id = match &mc.selector_model {
                    None => models.get(mc.selector_selected).map(|m| m.id.clone()),
                    Some(id) => models
                        .iter()
                        .find(|m| &m.id == id)
                        .and_then(|m| m.reasoning_levels.get(mc.selector_selected))
                        .and_then(|l| serde_json::to_value(l).ok()?.as_str().map(str::to_owned)),
                };
                if let Some(id) = id {
                    pick_selector_row(mc, *target, &id, cx);
                }
            }
        }
    }
    cx.notify();
}

/// Arrow / j k / g G over a list of `len` rows.
fn list_move(ix: usize, len: usize, up: bool, down: bool, ch: &str) -> usize {
    if len == 0 {
        return 0;
    }
    if ch == "g" {
        0
    } else if ch == "G" {
        len - 1
    } else if up {
        ix.saturating_sub(1)
    } else if down {
        (ix + 1).min(len - 1)
    } else {
        ix
    }
}
