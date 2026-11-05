//! A workstream's Migration tab: the Ledger's progress report, as the Factory
//! desktop app's panel shows it (`Yau`, R:899429; `Ksc`, `qsc`, `$sc`, `Qsc`,
//! `Gsc`, `Wsc`, R:557905-558984; words `missions.progress`, I:16368-16400),
//! drawn in Zeron's language. What it says is decided in [`super::ledger`].
//!
//! The report is `ledger/progress.json` in the workstream's shared folder: it
//! is read when the listing shows a new version, and the last readable one of
//! the same document stays on show if a newer one doesn't parse (`Wau`).
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use chrono::Utc;
use gpui::{
    AnyElement, App, Context, Entity, Hsla, InteractiveElement, IntoElement, ParentElement, Render,
    ScrollHandle, SharedString, StatefulInteractiveElement, Styled, Task, Window, div, prelude::FluentBuilder, px,
    relative,
};
use zeron_rpc::methods;

use super::ledger::{self, Content, ContentInputs, Effort, EffortAgent, HistoryEntry, Progress};
use super::shared_files_view::SharedFilesView;
use crate::icons::{self, icon};
use crate::markdown::render::{self, LinkOutcome, LinkUi, RenderOptions};
use crate::markdown::{BlockTree, links::LinkActivation};
use crate::settings::widgets;
use crate::state::AppState;
use crate::theme::Theme;

// `missions.progress` (I:16368-16400).
const ESTIMATE_LABEL: &str = "Estimated progress";
const ESTIMATE_DESCRIPTION: &str = "Agent estimate of progress";
const NOW: &str = "Now";
const ACTIVE: &str = "Active";
const REMAINING: &str = "Up next";
const WORKING: &str = "Working";
const IDLE: &str = "Idle";
const AGENT_UNAVAILABLE: &str = "Agent unavailable";
const LOADING: &str = "Loading progress…";

type Open = Rc<dyn Fn(String, &mut Window, &mut App)>;

/// Where the report's references lead (`onOpenAgent`, `onOpenFile`,
/// `onOpenPullRequest`, R:906823-906829).
#[derive(Clone)]
pub struct ProgressActions {
    pub open_agent: Open,
    pub open_file: Open,
    pub open_pull_request: Open,
}

/// What the workstream says about one agent (`Kau`'s join).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamMember {
    pub name: String,
    pub working: bool,
}

pub struct ProgressView {
    state: Entity<AppState>,
    files: Entity<SharedFilesView>,
    actions: ProgressActions,
    title: String,
    /// The lead or any agent is working (R:906819).
    is_working: bool,
    team: HashMap<String, TeamMember>,
    /// The last readable report (`progressLastReadable`).
    read: Option<ledger::Read>,
    /// The document and version read to the end, readable or not.
    settled: Option<(String, String)>,
    reading: Option<(String, String)>,
    open_efforts: HashSet<String>,
    open_history: HashSet<String>,
    trees: HashMap<String, Rc<BlockTree>>,
    scroll: ScrollHandle,
    /// The timeline stays on "Now" until the person scrolls or clicks.
    pinned: bool,
    _files: gpui::Subscription,
    _clock: Task<()>,
    _read: Option<Task<()>>,
}

impl ProgressView {
    pub fn new(
        state: Entity<AppState>,
        files: Entity<SharedFilesView>,
        actions: ProgressActions,
        cx: &mut Context<Self>,
    ) -> Self {
        let observe = cx.observe(&files, |view, _, cx| view.sync(cx));
        // `Joc`: the "Updated …" line moves on its own.
        let clock = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(ledger::CLOCK_MS)).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    return;
                }
            }
        });
        let mut view = Self {
            state,
            files,
            actions,
            title: String::new(),
            is_working: false,
            team: HashMap::new(),
            read: None,
            settled: None,
            reading: None,
            open_efforts: HashSet::new(),
            open_history: HashSet::new(),
            trees: HashMap::new(),
            scroll: ScrollHandle::new(),
            pinned: true,
            _files: observe,
            _clock: clock,
            _read: None,
        };
        view.sync(cx);
        view
    }

    /// What the workstream says now: its title and who is working.
    pub fn set_team(
        &mut self,
        title: String,
        is_working: bool,
        team: HashMap<String, TeamMember>,
        cx: &mut Context<Self>,
    ) {
        if self.title != title || self.is_working != is_working || self.team != team {
            self.title = title;
            self.is_working = is_working;
            self.team = team;
            cx.notify();
        }
    }

    /// Read the report when the listing shows a version not read yet. A call
    /// that fails is tried again with the next listing.
    fn sync(&mut self, cx: &mut Context<Self>) {
        let files = self.files.read(cx);
        let Some(document) = files.document_at(ledger::PROGRESS_PATH) else {
            cx.notify();
            return;
        };
        let key = (document.id.clone(), document.version.clone());
        let updated_at = document.updated_at.clone();
        let params = files.read_params(&document.id);
        if self.settled.as_ref() == Some(&key) || self.reading.as_ref() == Some(&key) {
            cx.notify();
            return;
        }
        let (Some(params), Some(engine)) = (params, self.state.read(cx).engine().cloned()) else {
            return;
        };
        self.reading = Some(key.clone());
        self._read = Some(cx.spawn(async move |this, cx| {
            let answer = engine.client().call(methods::READ_SHARED_FILE, params).await.ok();
            this.update(cx, |view, cx| {
                view.reading = None;
                if let Some(answer) = answer {
                    let parsed = answer["text"].as_str().and_then(ledger::parse_progress);
                    view.settled = Some(key.clone());
                    if let Some(progress) = parsed {
                        let (document_id, version) = key;
                        view.trees.clear();
                        view.read = Some(ledger::Read { document_id, version, updated_at, progress });
                    }
                }
                cx.notify();
            })
            .ok();
        }));
    }

    fn tree(&mut self, source: &str) -> Rc<BlockTree> {
        self.trees
            .entry(source.to_owned())
            .or_insert_with(|| Rc::new(ledger::prose_tree(source)))
            .clone()
    }

    fn link_ui(&self) -> LinkUi {
        let actions = self.actions.clone();
        LinkUi {
            source_session: None,
            source_local: true,
            file_roots: None,
            // `K_e`'s `a`, `lon`: a shared file, a pull request, a web page.
            handler: Rc::new(move |activation: &LinkActivation, window, cx| {
                let target = &activation.target.original;
                if let Some(path) = ledger::file_target(target) {
                    (actions.open_file)(path, window, cx);
                    return LinkOutcome::Internal;
                }
                if ledger::is_pull_request(target) {
                    (actions.open_pull_request)(target.clone(), window, cx);
                    return LinkOutcome::Internal;
                }
                activation.web_outcome(false)
            }),
        }
    }

    /// The report's Markdown (`K_e`), in `tone`.
    fn prose(&mut self, key: String, source: &str, tone: Hsla, theme: &Theme, window: &Window, cx: &App) -> AnyElement {
        let tree = self.tree(source);
        let options = RenderOptions {
            tasks: None,
            media: None,
            row_key: key.into(),
            veil: None,
            cache: None,
            now: Instant::now(),
            copy: None,
            link: Some(self.link_ui()),
            workspace_root: None,
            code: None,
            math: crate::settings::math_style(cx),
        };
        div()
            .min_w_0()
            .text_size(crate::typography::ui_rems(12.5))
            .text_color(tone)
            .child(render::render_tree(&tree, &options, theme, window, &|_| None))
            .into_any_element()
    }

    /// A document's chip (`PKe`): its name, opening it in the Files tab.
    fn document_chip(&self, id: &'static str, path: &str, theme: &Theme) -> AnyElement {
        let (stem, extension) = ledger::stem_and_extension(path);
        let open = self.actions.open_file.clone();
        let target = path.to_owned();
        let glyph = if extension == ".json" { icons::FILE_CODE } else { icons::FILE_MARKDOWN };
        div()
            .id(id)
            .h(px(24.0))
            .px(px(8.0))
            .flex()
            .items_center()
            .gap(px(5.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .border_1()
            .border_color(theme.border)
            .cursor_pointer()
            .hover(|el| el.bg(theme.glass_hover()))
            .tooltip(widgets::text_tooltip(path.to_owned()))
            .on_click(move |_, window, cx| open(target.clone(), window, cx))
            .child(icon(glyph).size(px(12.0)).text_color(theme.text_muted))
            .child(
                div()
                    .flex()
                    .text_size(crate::typography::ui_rems(11.5))
                    .child(SharedString::from(stem.to_owned()))
                    .child(div().text_color(theme.text_faint).child(SharedString::from(extension.to_owned()))),
            )
            .into_any_element()
    }

    /// The header (`Ksc`): the workstream, its documents, the estimate.
    fn header(&self, estimate: Option<f64>, theme: &Theme, cx: &App) -> AnyElement {
        let files = self.files.read(cx);
        let promise = files.document_at(ledger::PROMISE_PATH).map(|d| d.path.clone());
        let plan = files.document_at(ledger::PLAN_PATH).map(|d| d.path.clone());
        let has_documents = promise.is_some() || plan.is_some();
        let meter = estimate.map(ledger::estimate_percent).map(|percent| {
            let lit = percent == 100 || self.is_working;
            div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .child(
                    div()
                        .id("ledger-estimate")
                        .flex_1()
                        .h(px(4.0))
                        .rounded_full()
                        .bg(theme.wash(0.08))
                        .tooltip(widgets::text_tooltip(format!("{ESTIMATE_LABEL}: about {percent}%")))
                        .child(
                            div()
                                .h_full()
                                .rounded_full()
                                .w(relative(f32::from(percent) / 100.0))
                                .bg(if lit { theme.success } else { theme.text_muted }),
                        ),
                )
                .child(
                    div()
                        .id("ledger-estimate-about")
                        .tooltip(widgets::text_tooltip(ESTIMATE_DESCRIPTION))
                        .child(icon(icons::INFO_CIRCLE).size(px(12.0)).text_color(theme.text_faint)),
                )
        });
        div()
            .px(px(16.0))
            .pt(px(14.0))
            .pb(px(10.0))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .min_w_0()
                    .child(icon(icons::CHECKLIST).size(px(16.0)).text_color(theme.text))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(16.0))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(SharedString::from(self.title.clone())),
                    ),
            )
            .when(has_documents, |el| {
                el.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(8.0))
                        .children(promise.map(|path| self.document_chip("ledger-promise", &path, theme)))
                        .children(plan.map(|path| self.document_chip("ledger-plan", &path, theme))),
                )
            })
            .children(meter)
            .into_any_element()
    }

    /// One entry of the history (`Gsc`): its time and title, opening to its
    /// description when it has one.
    fn history_row(&mut self, entry: &HistoryEntry, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let open = self.open_history.contains(&entry.id);
        let has_description = !entry.description.is_empty();
        let now = chrono::Local::now();
        let time = entry.recorded_at.as_deref().and_then(|at| ledger::history_time(at, now));
        let full_time = entry.recorded_at.as_deref().and_then(ledger::history_full_time);
        let id = entry.id.clone();
        let description = (open && has_description).then(|| {
            self.prose(format!("ledger-history-{}", entry.id), &entry.description, theme.text_muted, theme, window, cx)
        });
        div()
            .py(px(6.0))
            .flex()
            .flex_col()
            .gap(px(2.0))
            .children(time.map(|time| {
                div()
                    .id(SharedString::from(format!("ledger-history-time-{}", entry.id)))
                    .text_size(crate::typography::ui_rems(11.0))
                    .text_color(theme.text_faint)
                    .when_some(full_time, |el, full| el.tooltip(widgets::text_tooltip(full)))
                    .child(SharedString::from(time))
            }))
            .child(
                div()
                    .id(SharedString::from(format!("ledger-history-{}", entry.id)))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .min_w_0()
                    .text_size(crate::typography::ui_rems(12.5))
                    .when(has_description, |el| {
                        el.cursor_pointer().on_click(cx.listener(move |view, _, _, cx| {
                            if !view.open_history.remove(&id) {
                                view.open_history.insert(id.clone());
                            }
                            cx.notify();
                        }))
                    })
                    .child(div().min_w_0().child(SharedString::from(entry.title.clone())))
                    .when(has_description, |el| {
                        el.child(
                            icon(if open { icons::ALT_ARROW_DOWN } else { icons::ALT_ARROW_RIGHT })
                                .size(px(10.0))
                                .text_color(theme.text_faint),
                        )
                    }),
            )
            .children(description)
            .into_any_element()
    }

    /// An agent or effort's mark (`avo`): a spinner while working, else a bot.
    fn activity_mark(&self, key: String, working: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let entity = cx.entity_id();
        div()
            .flex_none()
            .size(px(14.0))
            .flex()
            .items_center()
            .justify_center()
            .map(|el| {
                if working {
                    el.child(crate::loaders::mini_mono_spinner(key, 2.0, theme.success, entity, cx))
                } else {
                    el.child(icon(icons::BOT).size(px(12.0)).text_color(theme.text_faint))
                }
            })
            .into_any_element()
    }

    /// An effort's agent (`Qsc`): it opens its session; its assignment shows
    /// on hover. One no longer in the workstream can't open.
    fn agent_row(&self, effort: &str, agent: &EffortAgent, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let member = self.team.get(&agent.session_id);
        let working = member.is_some_and(|m| m.working);
        let name = member.map_or(AGENT_UNAVAILABLE.to_owned(), |m| m.name.clone());
        let session = agent.session_id.clone();
        let open = self.actions.open_agent.clone();
        let mark = self.activity_mark(format!("ledger-agent-mark-{effort}-{session}"), working, theme, cx);
        div()
            .id(SharedString::from(format!("ledger-agent-{effort}-{session}")))
            .h(px(26.0))
            .px(px(6.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .when(member.is_some(), |el| {
                el.cursor_pointer()
                    .hover(|el| el.bg(theme.glass_hover()))
                    .on_click(move |_, window, cx| open(session.clone(), window, cx))
            })
            .when(!agent.assignment.is_empty(), |el| el.tooltip(widgets::text_tooltip(agent.assignment.clone())))
            .child(mark)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(crate::typography::ui_rems(12.0))
                    .text_color(if member.is_some() { theme.text } else { theme.text_faint })
                    .child(SharedString::from(name)),
            )
            .child(
                div()
                    .flex_none()
                    .text_size(crate::typography::ui_rems(10.5))
                    .text_color(if working { theme.success } else { theme.text_faint })
                    .child(if working { WORKING } else { IDLE }),
            )
            .into_any_element()
    }

    /// An effort under "Active" (`$sc`): opens to its description and agents.
    fn effort_row(&mut self, effort: &Effort, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let working = effort.agents.iter().filter(|a| self.team.get(&a.session_id).is_some_and(|m| m.working)).count();
        let has_agents = !effort.agents.is_empty();
        let expandable = !effort.description.is_empty() || has_agents;
        let open = self.open_efforts.contains(&effort.id);
        let id = effort.id.clone();
        let mark = self.activity_mark(format!("ledger-effort-mark-{}", effort.id), working > 0, theme, cx);
        let description = (open && !effort.description.is_empty()).then(|| {
            self.prose(format!("ledger-effort-{}", effort.id), &effort.description, theme.text_muted, theme, window, cx)
        });
        let agents: Vec<AnyElement> = if open {
            effort.agents.iter().map(|agent| self.agent_row(&effort.id, agent, theme, cx)).collect()
        } else {
            Vec::new()
        };
        div()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                div()
                    .id(SharedString::from(format!("ledger-effort-{}", effort.id)))
                    .min_h(px(26.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .rounded(px(Theme::CONTROL_RADIUS))
                    .when(expandable, |el| {
                        el.cursor_pointer().hover(|el| el.bg(theme.glass_hover())).on_click(cx.listener(move |view, _, _, cx| {
                            if !view.open_efforts.remove(&id) {
                                view.open_efforts.insert(id.clone());
                            }
                            cx.notify();
                        }))
                    })
                    .child(mark)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(crate::typography::ui_rems(12.5))
                            .child(SharedString::from(effort.title.clone())),
                    )
                    .when(has_agents, |el| {
                        el.child(
                            div()
                                .flex_none()
                                .text_size(crate::typography::ui_rems(10.5))
                                .text_color(if working > 0 { theme.success } else { theme.text_faint })
                                .child(SharedString::from(ledger::working_count(working).unwrap_or_else(|| IDLE.to_owned()))),
                        )
                    })
                    .when(expandable, |el| {
                        el.child(
                            icon(if open { icons::ALT_ARROW_DOWN } else { icons::ALT_ARROW_RIGHT })
                                .size(px(10.0))
                                .text_color(theme.text_faint),
                        )
                    }),
            )
            .when(open && expandable, |el| {
                el.child(
                    div()
                        .pl(px(20.0))
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .children(description)
                        .children(agents),
                )
            })
            .into_any_element()
    }

    /// The timeline (`qsc`): the history, then "Now" with its status, efforts
    /// and what's next. It opens on the latest entry and stays there until
    /// the person scrolls or clicks.
    fn timeline(
        &mut self,
        progress: &Progress,
        updated_at: Option<&str>,
        theme: &Theme,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let section_title = |text: &'static str| {
            div()
                .text_size(crate::typography::ui_rems(11.0))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text_muted)
                .child(text)
        };
        let now_ms = Utc::now().timestamp_millis();
        let updated = ledger::updated_label(updated_at, now_ms, |at| {
            chrono::DateTime::from_timestamp_millis(at)
                .map(|at| crate::pull_requests::relative_time(at, Utc::now()))
                .unwrap_or_default()
        });
        let history: Vec<AnyElement> =
            progress.history.iter().map(|entry| self.history_row(entry, theme, window, cx)).collect();
        let summary = (!progress.summary.is_empty())
            .then(|| self.prose("ledger-summary".to_owned(), &progress.summary, theme.text, theme, window, cx));
        let efforts: Vec<AnyElement> =
            progress.efforts.iter().map(|effort| self.effort_row(effort, theme, window, cx)).collect();
        let remaining = (!progress.remaining_work.is_empty()).then(|| {
            self.prose("ledger-remaining".to_owned(), &progress.remaining_work, theme.text_muted, theme, window, cx)
        });
        if self.pinned {
            self.scroll.scroll_to_top_of_item(history.len().saturating_sub(1));
        }
        let has_status = !progress.status.is_empty() || summary.is_some();
        let now_section = div()
            .pt(px(8.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(section_title(NOW))
                    .child(div().flex_1().h(px(1.0)).bg(theme.border))
                    .children(updated.map(|updated| {
                        div()
                            .flex_none()
                            .text_size(crate::typography::ui_rems(10.5))
                            .text_color(theme.text_faint)
                            .child(SharedString::from(updated))
                    })),
            )
            .when(has_status, |el| {
                el.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .when(!progress.status.is_empty(), |el| {
                            el.child(
                                div()
                                    .text_size(crate::typography::ui_rems(14.0))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .child(SharedString::from(progress.status.clone())),
                            )
                        })
                        .children(summary),
                )
            })
            .when(!efforts.is_empty(), |el| {
                el.child(div().flex().flex_col().gap(px(4.0)).child(section_title(ACTIVE)).children(efforts))
            })
            .when_some(remaining, |el, remaining| {
                el.child(div().flex().flex_col().gap(px(4.0)).child(section_title(REMAINING)).child(remaining))
            });
        div()
            .id("ledger-timeline")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .px(px(16.0))
            .pb(px(16.0))
            .on_scroll_wheel(cx.listener(|view, _, _, _| view.pinned = false))
            .on_mouse_down(gpui::MouseButton::Left, cx.listener(|view, _, _, _| view.pinned = false))
            .children(history)
            .child(now_section)
            .into_any_element()
    }

    /// What shows without a report (`Wsc`).
    fn empty_body(&self, content: Content<'_>, theme: &Theme) -> AnyElement {
        let body = div().px(px(16.0)).pt(px(16.0)).flex().flex_col().gap(px(6.0)).text_size(crate::typography::ui_rems(12.5));
        let Some((title, description)) = ledger::empty_words(content) else {
            return body.text_color(theme.text_faint).child(LOADING).into_any_element();
        };
        body.child(div().child(title))
            .child(div().text_color(theme.text_muted).child(description))
            .when(content == Content::Unreadable, |el| {
                el.child(div().pt(px(4.0)).flex().child(self.document_chip("ledger-report", ledger::PROGRESS_PATH, theme)))
            })
            .into_any_element()
    }
}

impl Render for ProgressView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).clone();
        // The report keeps polling while it's on show (`keepPolling`).
        self.files.update(cx, |files, _| files.keep_fresh());
        let files = self.files.read(cx);
        let (listing_failed, listing_pending) = (files.listing_failed(), files.listing_pending());
        let current = files.document_at(ledger::PROGRESS_PATH).map(|d| (d.id.clone(), d.version.clone()));
        // `Wau`: no document is no report; a document shows its last readable
        // one; the rest depends on whether the latest was read to the end.
        let read = self.read.clone().filter(|read| current.as_ref().is_some_and(|(id, _)| *id == read.document_id));
        let settled = current.is_some() && self.settled == current;
        let content = ledger::content(ContentInputs {
            read: read.as_ref(),
            listing_failed: current.is_none() && listing_failed,
            pending: if current.is_some() { !settled } else { listing_pending },
            unreadable: current.is_some() && settled,
        });
        let estimate = read.as_ref().and_then(|read| read.progress.estimate);
        let header = self.header(estimate, &theme, cx);
        let body = match content {
            Content::Ready(read) => {
                let (progress, updated_at) = (read.progress.clone(), read.updated_at.clone());
                self.timeline(&progress, updated_at.as_deref(), &theme, window, cx)
            }
            other => self.empty_body(other, &theme),
        };
        div().size_full().flex().flex_col().child(header).child(body)
    }
}
