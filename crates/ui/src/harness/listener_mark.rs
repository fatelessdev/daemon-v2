//! A listener's mark, as the Factory desktop app draws it: the small glyph on
//! an agent's or a pull request's row (`s1o`), the card it shows on hover
//! (`o1o`), and the line above an agent's composer saying what started it
//! (`CFl`). What they say is decided in [`super::listeners`].
use std::rc::Rc;

use chrono::Utc;
use gpui::{
    AnyElement, App, AppContext as _, Context, InteractiveElement, IntoElement, ParentElement, Render, SharedString,
    StatefulInteractiveElement, Styled, Svg, Window, div, prelude::FluentBuilder as _, px,
};

use super::listeners::{self, Mark};
use crate::icons::{self, icon};
use crate::theme::Theme;

/// `layout.missionAgentAutomation.filterAgents`.
pub const FILTER_AGENTS: &str = "Show only this automation's agents";
/// `layout.missionAgentAutomation.filterPullRequests`.
pub const FILTER_PULL_REQUESTS: &str = "Show only this automation's pull requests";

pub type Action = Rc<dyn Fn(&mut App)>;

/// What a mark can do (`automation.onOpen`, `filter`).
#[derive(Clone, Default)]
pub struct MarkActions {
    pub open_automation: Option<Action>,
    pub filter: Option<(&'static str, Action)>,
}

/// A source's glyph. Factory draws its connector's logo (`n1o`); Daemon has
/// GitHub's and a generic mark for the rest (deviation 82).
pub fn source_glyph(key: &str) -> Svg {
    icon(if key == "github" { icons::GITHUB_MARK } else { icons::BELL })
}

/// The glyph (`Msn`): a listener's Repeat, or the source of what it was
/// started for.
fn glyph(mark: &Mark) -> Svg {
    match (&mark.signal, mark.is_listener) {
        (Some(signal), false) => source_glyph(&signal.source.key),
        _ => icon(icons::RESTART),
    }
}

/// The hover card (`o1o`).
struct MarkCard {
    mark: Mark,
    actions: MarkActions,
}

impl Render for MarkCard {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).for_popup();
        let mark = &self.mark;
        let paused = mark.automation.as_ref().is_some_and(|a| a.paused);
        let row = |id: &'static str, glyph: Svg, text: SharedString, action: Action| {
            div()
                .id(id)
                .px(px(6.0))
                .py(px(4.0))
                .flex()
                .items_center()
                .gap(px(6.0))
                .rounded(px(Theme::CONTROL_RADIUS))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.5))
                .hover(|style| style.bg(theme.glass_hover()))
                .on_click(move |_, _, cx| action(cx))
                .child(glyph.size(px(12.0)).text_color(theme.text_muted))
                .child(div().min_w_0().truncate().child(text))
        };
        // A listener's own mark says when it runs; another's, what it was
        // started for.
        let line = if mark.is_listener {
            mark.automation
                .as_ref()
                .and_then(|a| listeners::schedule_line(a, Utc::now().timestamp_millis()))
                .map(|schedule| {
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_faint)
                        .child(icon(icons::CLOCK_CIRCLE).size(px(12.0)).text_color(theme.text_faint))
                        .child(div().min_w_0().truncate().child(SharedString::from(schedule)))
                        .into_any_element()
                })
        } else {
            mark.signal.as_ref().map(|signal| match &signal.url {
                // `gFl`: the item opens where it came from.
                Some(url) => {
                    let url = url.clone();
                    row(
                        "listener-mark-signal",
                        source_glyph(&signal.source.key),
                        SharedString::from(signal.title.clone()),
                        Rc::new(move |cx: &mut App| cx.open_url(&url)),
                    )
                    .tooltip(crate::settings::widgets::text_tooltip(format!(
                        "Open {} in {}",
                        signal.title, signal.source.label
                    )))
                    .into_any_element()
                }
                None => div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(theme.text_muted)
                    .child(source_glyph(&signal.source.key).size(px(12.0)).text_color(theme.text_muted))
                    .child(div().min_w_0().truncate().child(SharedString::from(signal.title.clone())))
                    .child(
                        div()
                            .flex_none()
                            .text_color(theme.text_faint)
                            .child(SharedString::from(signal.label.clone().unwrap_or_else(|| signal.source.label.clone()))),
                    )
                    .into_any_element(),
            })
        };
        let has_actions = self.actions.open_automation.is_some() || self.actions.filter.is_some();
        crate::popover::popover_card(&theme)
            .w(px(280.0))
            .p(px(10.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(13.0))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(SharedString::from(mark.name.clone())),
                    )
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(crate::typography::ui_rems(11.5))
                            .text_color(theme.text_muted)
                            .child(div().size(px(6.0)).rounded_full().bg(if paused { theme.text_faint } else { theme.success }))
                            .child(if paused { "Paused" } else { "Active" }),
                    ),
            )
            .when_some(mark.description.clone(), |el, description| {
                el.child(
                    div()
                        .whitespace_normal()
                        .line_clamp(3)
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .child(SharedString::from(description)),
                )
            })
            .children(line)
            .when(has_actions, |el| {
                el.child(div().h(px(1.0)).bg(theme.border)).child(
                    div()
                        .flex()
                        .flex_col()
                        .when_some(self.actions.open_automation.clone(), |el, open| {
                            el.child(row("listener-mark-open", icon(icons::RESTART), "Open automation".into(), open))
                        })
                        .when_some(self.actions.filter.clone(), |el, (label, filter)| {
                            el.child(row("listener-mark-filter", icon(icons::TUNING), label.into(), filter))
                        }),
                )
            })
    }
}

fn hover_card(mark: Mark, actions: MarkActions) -> impl Fn(&mut Window, &mut App) -> gpui::AnyView + 'static {
    move |_, cx| {
        let (mark, actions) = (mark.clone(), actions.clone());
        cx.new(|_| MarkCard { mark, actions }).into()
    }
}

/// The glyph on a row (`s1o`): hovering shows the card; clicking opens the
/// automation when there is one.
pub fn row_mark(id: impl Into<SharedString>, mark: Mark, actions: MarkActions, theme: &Theme) -> AnyElement {
    let glyph = glyph(&mark);
    let open = actions.open_automation.clone();
    div()
        .id(id.into())
        .flex_none()
        .size(px(18.0))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(4.0))
        .hover(|el| el.bg(theme.glass_hover()))
        .hoverable_tooltip(hover_card(mark, actions))
        .on_click(move |_, _, cx| {
            cx.stop_propagation();
            if let Some(open) = &open {
                open(cx);
            }
        })
        .child(glyph.size(px(12.0)).text_color(theme.text_muted))
        .into_any_element()
}

/// The line above an agent's composer (`CFl`): a listener says "{name}" and
/// its next run, what it started says "Started in response to {item}" or
/// "Started by {name}".
pub fn origin_line(mark: Mark, actions: MarkActions, theme: &Theme) -> AnyElement {
    let text = |t: &'static str| div().flex_none().child(t);
    let line = div()
        .id("mission-agent-origin")
        .flex()
        .items_center()
        .gap(px(4.0))
        .min_w_0()
        .mb(px(8.0))
        .whitespace_nowrap()
        .text_size(crate::typography::ui_rems(12.0))
        .text_color(theme.text_faint);
    let chip = |id: &'static str, glyph: Svg, label: String, open: Option<Action>| {
        div()
            .id(id)
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(4.0))
            .text_color(theme.text_muted)
            .when(open.is_some(), |el| el.cursor_pointer().hover(|style| style.text_color(theme.text)))
            .hoverable_tooltip(hover_card(mark.clone(), MarkActions { filter: None, ..actions.clone() }))
            .when_some(open, |el, open| el.on_click(move |_, _, cx| open(cx)))
            .child(glyph.size(px(12.0)).text_color(theme.text_muted))
            .child(div().min_w_0().truncate().child(SharedString::from(label)))
    };
    let automation = chip("mission-agent-origin-automation", icon(icons::RESTART), mark.name.clone(), actions.open_automation.clone());
    if mark.is_listener {
        let next = mark
            .automation
            .as_ref()
            .and_then(|a| a.next_run_at.as_deref())
            .and_then(|at| listeners::next_run_label(at, Utc::now().timestamp_millis()));
        return line
            .child(automation)
            .when_some(next, |el, next| {
                el.child(div().flex_none().ml(px(4.0)).child(SharedString::from(format!("Next run {next}"))))
            })
            .into_any_element();
    }
    match &mark.signal {
        None => line.child(text("Started by")).child(automation).into_any_element(),
        Some(signal) => {
            let open: Option<Action> = signal.url.clone().map(|url| Rc::new(move |cx: &mut App| cx.open_url(&url)) as Action);
            line.child(text("Started in response to"))
                .child(chip(
                    "mission-agent-origin-signal",
                    source_glyph(&signal.source.key),
                    listeners::short_title(&signal.title),
                    open,
                ))
                .into_any_element()
        }
    }
}
