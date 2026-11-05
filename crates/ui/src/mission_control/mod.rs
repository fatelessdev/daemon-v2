//! Mission Control: Droid's mission dashboard for a mission orchestrator
//! chat, drawn with Zeron's components over the chat's column.
//!
//! - 1:1 with Droid's TUI Mission Control (`droid/src/components/
//!   mission-control/`) in substance: the same views (Main, Features,
//!   Feature detail, Workers, Session viewer, Handoff viewer, Mission models,
//!   Model selector), fields, states, controls and navigation — a view stack
//!   Esc pops, F/W/M jump, Tab cycles the top-level views, P/R pause and
//!   resume, D opens the mission directory, Ctrl+T closes. Every key also has
//!   a click.
//! - Data: the chat doc's mission ([`zeron_proto::mission::MissionSnapshot`],
//!   `WatchMission`) and each worker's doc (`worker_doc_id`).
//! - Controls reach the orchestrator through the chat (Stop = Droid's pause,
//!   a "Resume the mission" prompt) and `MissionCommand` (workers, models).
pub mod page;
pub mod onboarding;
pub(crate) mod panel;
#[cfg(test)]
mod tests;
mod views;

use std::collections::HashMap;

use gpui::{
    AnyElement, App, Context, Entity, EventEmitter, FocusHandle, Focusable, InteractiveElement,
    IntoElement, KeyDownEvent, ParentElement, Render, SharedString, Styled, Task, Window, div,
    prelude::FluentBuilder as _, px,
};
use zeron_proto::mission::{
    self, FeatureStatus, MissionCommand, MissionModelSettings, MissionSnapshot, MissionState,
    WorkerSession, WorkerStatus,
};
use zeron_rpc::methods;

use crate::{state::AppState, theme::Theme};

gpui::actions!(mission_control, [ToggleMissionControl]);

/// Ctrl+T, as in Droid (the literal control key on every platform).
pub(crate) fn bind_keys(cx: &mut App) {
    cx.bind_keys([gpui::KeyBinding::new("ctrl-t", ToggleMissionControl, None)]);
}

/// What R sends the orchestrator (Droid's `resumeTheMission`).
pub(crate) const RESUME_PROMPT: &str = "[resume the mission]";

/// Whether `chat_id` is a Droid mission orchestrator chat: in Mission mode.
pub(crate) fn is_mission_chat(state: &AppState, chat_id: &str) -> bool {
    state.chats.iter().any(|chat| {
        chat.id == chat_id
            && chat.config.as_ref().is_some_and(|c| {
                c.harness == zeron_proto::HarnessId::Droid
                    && mission::mission_mode(&c.model_options)
            })
    })
}

/// The views of Droid's `MissionControlView`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum View {
    Main,
    Features,
    FeatureDetail {
        feature_id: String,
    },
    Workers,
    SessionViewer {
        worker: String,
        feature_id: Option<String>,
    },
    HandoffViewer {
        worker: String,
        feature_id: Option<String>,
    },
    MissionModels,
    MissionModelSelector {
        target: ModelTarget,
    },
}

/// Which mission model slot the selector edits (`MissionModelTarget`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelTarget {
    Worker,
    Validation,
}

impl View {
    fn top_level(&self) -> bool {
        matches!(
            self,
            View::Main | View::Features | View::Workers | View::MissionModels
        )
    }

    /// Where P/R work (`supportsPauseResumeShortcuts`).
    fn pause_resume(&self) -> bool {
        matches!(self, View::Main | View::MissionModelSelector { .. })
    }
}

/// One view on the stack, with the selection it had when another view was
/// pushed over it (restored on Esc).
struct StackEntry {
    view: View,
    saved: Option<usize>,
}

/// The feature filter (`FeatureFilter`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FeatureFilter {
    #[default]
    All,
    Pending,
    InProgress,
    Completed,
    Cancelled,
}

impl FeatureFilter {
    const ALL: [Self; 5] = [
        Self::All,
        Self::Pending,
        Self::InProgress,
        Self::Completed,
        Self::Cancelled,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Pending => "Pending",
            Self::InProgress => "In Progress",
            Self::Completed => "Completed",
            Self::Cancelled => "Cancelled",
        }
    }

    fn admits(self, status: FeatureStatus) -> bool {
        match self {
            Self::All => true,
            Self::Pending => status == FeatureStatus::Pending,
            Self::InProgress => status == FeatureStatus::InProgress,
            Self::Completed => status == FeatureStatus::Completed,
            Self::Cancelled => status == FeatureStatus::Cancelled,
        }
    }

    fn next(self) -> Self {
        let ix = Self::ALL.iter().position(|f| *f == self).unwrap_or(0);
        Self::ALL[(ix + 1) % Self::ALL.len()]
    }
}

/// The worker filter (`WorkerFilter`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WorkerFilter {
    #[default]
    All,
    Active,
    Completed,
    Failed,
}

impl WorkerFilter {
    const ALL: [Self; 4] = [Self::All, Self::Active, Self::Completed, Self::Failed];

    fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Active => "Active",
            Self::Completed => "Completed",
            Self::Failed => "Failed",
        }
    }

    fn admits(self, status: WorkerStatus) -> bool {
        match self {
            Self::All => true,
            Self::Active => status.is_active(),
            Self::Completed => matches!(status, WorkerStatus::Success | WorkerStatus::Partial),
            Self::Failed => status == WorkerStatus::Failed,
        }
    }

    fn next(self) -> Self {
        let ix = Self::ALL.iter().position(|f| *f == self).unwrap_or(0);
        Self::ALL[(ix + 1) % Self::ALL.len()]
    }
}

/// What Mission Control asks of the shell.
pub enum MissionControlEvent {
    /// Ctrl+T / the close button / an auto-exit: back to the orchestrator.
    Close,
    /// P: Droid's pause is the orchestrator's interrupt.
    Pause,
    /// R: the TUI resumes with a prompt to the orchestrator.
    Resume,
    /// The panel's feature row: the feature's page in the conversation column.
    OpenFeature(String),
    /// A progress log entry: its worker's transcript.
    OpenWorker(String),
}

/// Lines per entry in the session viewer (`[` `]`).
const MIN_LINES: usize = 1;
const MAX_LINES: usize = 5;
const DEFAULT_LINES: usize = 4;

pub struct MissionControl {
    state: Entity<AppState>,
    chat_id: String,
    snapshot: Option<MissionSnapshot>,
    loaded: bool,
    _watch: Task<()>,
    _tick: Option<Task<()>>,
    focus: FocusHandle,
    stack: Vec<StackEntry>,
    /// Main: the progress log's scroll offset (newest first).
    progress_scroll: usize,
    feature_filter: FeatureFilter,
    feature_selected: Option<String>,
    worker_filter: WorkerFilter,
    worker_selected: Option<String>,
    /// Workers view: a duration once shown stays until the worker ends
    /// (the TUI's static durations).
    static_durations: HashMap<String, String>,
    detail_expanded: bool,
    detail_worker: usize,
    session_lines: usize,
    session_scroll: usize,
    session_follow: bool,
    /// The session viewer's message input is open (`s`).
    message_mode: bool,
    message: String,
    message_error: Option<SharedString>,
    models_selected: usize,
    selector_selected: usize,
    /// The selector's second step: the effort for this picked model.
    selector_model: Option<String>,
    /// P pressed while paused: shows RESUMING until the state moves.
    resuming: bool,
    /// The newest pause when Mission Control opened (`None` before the first
    /// snapshot): only a later automatic pause closes it.
    baseline_pause: Option<Option<String>>,
    auto_exited: bool,
    /// Droid's models on the chat's device, for the model selector.
    models: Vec<zeron_proto::Model>,
    _models: Task<()>,
}

impl EventEmitter<MissionControlEvent> for MissionControl {}

impl Focusable for MissionControl {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl MissionControl {
    pub fn new(state: Entity<AppState>, chat_id: String, cx: &mut Context<Self>) -> Self {
        let watch = spawn_mission_watch(cx, state.clone(), chat_id.clone());
        let models = spawn_models_load(cx, state.clone(), chat_id.clone());
        Self {
            state,
            chat_id,
            snapshot: None,
            loaded: false,
            _watch: watch,
            _tick: None,
            focus: cx.focus_handle(),
            stack: vec![StackEntry {
                view: View::Main,
                saved: None,
            }],
            progress_scroll: 0,
            feature_filter: FeatureFilter::All,
            feature_selected: None,
            worker_filter: WorkerFilter::All,
            worker_selected: None,
            static_durations: HashMap::new(),
            detail_expanded: false,
            detail_worker: 0,
            session_lines: DEFAULT_LINES,
            session_scroll: 0,
            session_follow: true,
            message_mode: false,
            message: String::new(),
            message_error: None,
            models_selected: 0,
            selector_selected: 0,
            selector_model: None,
            resuming: false,
            baseline_pause: None,
            auto_exited: false,
            models: Vec::new(),
            _models: models,
        }
    }

    pub fn chat_id(&self) -> &str {
        &self.chat_id
    }

    /// The mission as last watched (`None` until its first frame).
    pub fn snapshot(&self) -> Option<&MissionSnapshot> {
        self.snapshot.as_ref()
    }

    /// A model id as the picker names it: the catalog's label, else the id
    /// tidied ([`fallback_model_name`]) while the catalog loads.
    fn model_label(&self, id: &str) -> String {
        self.models
            .iter()
            .find(|model| model.id == id)
            .map_or_else(|| fallback_model_name(id), |model| model.label.clone())
    }

    fn view(&self) -> &View {
        &self.stack.last().expect("stack never empty").view
    }

    fn set_snapshot(&mut self, snapshot: Option<MissionSnapshot>, cx: &mut Context<Self>) {
        self.loaded = true;
        if let Some(snapshot) = &snapshot {
            if snapshot.state != MissionState::Paused {
                self.resuming = false;
            }
            // Auto-exit on a fresh automatic pause (`onAutoExit`).
            let latest = snapshot.latest_pause();
            let stamp = latest.map(|(ts, _)| ts.to_owned());
            match &self.baseline_pause {
                None => self.baseline_pause = Some(stamp),
                Some(baseline) if !self.auto_exited && *baseline != stamp => {
                    if latest.is_some_and(|(_, reason)| {
                        reason.is_some_and(|r| r.exits_mission_control())
                    }) {
                        self.auto_exited = true;
                        cx.emit(MissionControlEvent::Close);
                    }
                }
                _ => {}
            }
        }
        self.snapshot = snapshot;
        self.watch_workers(cx);
        self.arm_tick(cx);
        cx.notify();
    }

    /// The live timers (mission clock, worker durations, activity line)
    /// tick once a second while something runs.
    fn arm_tick(&mut self, cx: &mut Context<Self>) {
        let live = self.snapshot.as_ref().is_some_and(|s| {
            s.state.timing_active()
                || mission::worker_sessions(s, mission::now_ms())
                    .iter()
                    .any(|w| w.status == WorkerStatus::Running)
        });
        if !live {
            self._tick = None;
            return;
        }
        if self._tick.is_some() {
            return;
        }
        self._tick = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(std::time::Duration::from_secs(1))
                    .await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    return;
                }
            }
        }));
    }

    /// Workers whose transcript a view shows stream from their docs.
    fn watch_workers(&mut self, cx: &mut Context<Self>) {
        let mut wanted: Vec<String> = Vec::new();
        if let Some(active) = self.workers().iter().find(|w| w.status.is_active()) {
            wanted.push(active.session_id.clone());
        }
        if let View::SessionViewer { worker, .. } = self.view() {
            wanted.push(worker.clone());
        }
        let chat = self.chat_id.clone();
        self.state.update(cx, |state, cx| {
            for worker in wanted {
                state.watch_subagent_doc(mission::worker_doc_id(&chat, &worker), cx);
            }
        });
    }

    fn workers(&self) -> Vec<WorkerSession> {
        self.snapshot
            .as_ref()
            .map(|s| mission::worker_sessions(s, mission::now_ms()))
            .unwrap_or_default()
    }

    // ── navigation ──────────────────────────────────────────────────────

    fn push(&mut self, view: View, saved: Option<usize>, cx: &mut Context<Self>) {
        if let Some(top) = self.stack.last_mut() {
            top.saved = saved;
        }
        if matches!(view, View::SessionViewer { .. }) {
            self.session_scroll = 0;
            self.session_follow = true;
            self.message_mode = false;
            self.message.clear();
            self.message_error = None;
        }
        if matches!(view, View::FeatureDetail { .. }) {
            self.detail_expanded = false;
            self.detail_worker = 0;
        }
        if matches!(view, View::MissionModelSelector { .. }) {
            self.selector_model = None;
            self.selector_selected = 0;
        }
        self.stack.push(StackEntry { view, saved: None });
        self.watch_workers(cx);
        cx.notify();
    }

    /// Esc: pop one view; at Main nothing (Ctrl+T closes).
    fn back(&mut self, cx: &mut Context<Self>) {
        if self.message_mode {
            self.message_mode = false;
            self.message.clear();
            self.message_error = None;
        } else if self.stack.len() > 1 {
            self.stack.pop();
            if let Some(saved) = self.stack.last().and_then(|e| e.saved) {
                match self.view().clone() {
                    View::FeatureDetail { .. } => self.detail_worker = saved,
                    View::MissionModels => self.models_selected = saved,
                    _ => {}
                }
            }
        }
        cx.notify();
    }

    /// F/W/M and the tabs: a top-level view over Main.
    fn jump(&mut self, view: View, cx: &mut Context<Self>) {
        self.stack.truncate(1);
        if view != View::Main {
            self.stack.push(StackEntry { view, saved: None });
        }
        cx.notify();
    }

    fn cycle(&mut self, back: bool, cx: &mut Context<Self>) {
        const ORDER: [View; 4] = [
            View::Main,
            View::Features,
            View::Workers,
            View::MissionModels,
        ];
        let ix = ORDER.iter().position(|v| v == self.view()).unwrap_or(0);
        let next = if back {
            (ix + ORDER.len() - 1) % ORDER.len()
        } else {
            (ix + 1) % ORDER.len()
        };
        self.jump(ORDER[next].clone(), cx);
    }

    // ── controls ────────────────────────────────────────────────────────

    fn state(&self) -> Option<MissionState> {
        self.snapshot.as_ref().map(|s| s.state)
    }

    fn can_pause(&self) -> bool {
        matches!(
            self.state(),
            Some(MissionState::Running | MissionState::OrchestratorTurn)
        )
    }

    fn can_resume(&self) -> bool {
        matches!(
            self.state(),
            Some(MissionState::Paused | MissionState::OrchestratorTurn)
        )
    }

    fn pause(&mut self, cx: &mut Context<Self>) {
        if self.can_pause() {
            self.resuming = false;
            cx.emit(MissionControlEvent::Pause);
        }
    }

    fn resume(&mut self, cx: &mut Context<Self>) {
        if self.can_resume() {
            self.resuming = true;
            cx.emit(MissionControlEvent::Resume);
            cx.notify();
        }
    }

    /// D: the mission directory in the system file browser.
    fn open_mission_dir(&self, cx: &mut Context<Self>) {
        if let Some(dir) = self.mission_dir(cx) {
            cx.open_with_system(&dir);
        }
    }

    /// `~/.factory/missions/<orchestrator session>` (the TUI's
    /// `getMissionDir`), when the chat runs on this device and it exists.
    pub(crate) fn mission_dir(&self, cx: &App) -> Option<std::path::PathBuf> {
        let state = self.state.read(cx);
        let chat = state.chats.iter().find(|c| c.id == self.chat_id)?;
        if state.local_device_id.as_deref() != Some(chat.device_id.as_str()) {
            return None;
        }
        let session = chat
            .harness_session_id
            .as_deref()
            .filter(|s| !s.is_empty())?;
        let home = std::env::var_os("FACTORY_HOME_OVERRIDE")
            .filter(|p| !p.is_empty())
            .or_else(|| std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }))?;
        let dir = std::path::PathBuf::from(home)
            .join(".factory")
            .join("missions")
            .join(session);
        dir.is_dir().then_some(dir)
    }

    pub(crate) fn command(&self, command: MissionCommand, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let params = serde_json::json!({ "chatId": self.chat_id, "command": command });
        cx.background_executor()
            .spawn(async move {
                if let Err(err) = engine.client().call(methods::MISSION_COMMAND, params).await {
                    tracing::warn!(error = %err, "mission command failed");
                }
            })
            .detach();
    }

    fn mission_settings(&self) -> MissionModelSettings {
        self.snapshot
            .as_ref()
            .and_then(|s| s.mission_settings.clone())
            .unwrap_or_default()
    }

    // ── keys ────────────────────────────────────────────────────────────

    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        let mods = &event.keystroke.modifiers;
        let ch = event.keystroke.key_char.as_deref().unwrap_or("");
        if mods.control && key == "t" {
            cx.emit(MissionControlEvent::Close);
            cx.stop_propagation();
            return;
        }
        if self.message_mode {
            self.message_key(event, cx);
            cx.stop_propagation();
            return;
        }
        if mods.control || mods.alt || mods.platform {
            return;
        }
        cx.stop_propagation();
        if key == "escape" {
            self.back(cx);
            return;
        }
        if self.snapshot.is_none() {
            return;
        }
        let view = self.view().clone();
        if view.top_level() {
            match ch.to_ascii_lowercase().as_str() {
                "f" => return self.jump(View::Features, cx),
                "w" => return self.jump(View::Workers, cx),
                "m" => return self.jump(View::MissionModels, cx),
                _ => {}
            }
            if key == "tab" {
                return self.cycle(mods.shift, cx);
            }
        }
        if view.pause_resume() {
            match ch.to_ascii_lowercase().as_str() {
                "p" => return self.pause(cx),
                "r" => return self.resume(cx),
                _ => {}
            }
        }
        if view == View::Main && ch.eq_ignore_ascii_case("d") {
            return self.open_mission_dir(cx);
        }
        let up = key == "up" || ch == "k";
        let down = key == "down" || ch == "j";
        views::key(self, &view, key, ch, up, down, window, cx);
    }

    fn message_key(&mut self, event: &KeyDownEvent, cx: &mut Context<Self>) {
        let key = event.keystroke.key.as_str();
        match key {
            "escape" => {
                self.message_mode = false;
                self.message.clear();
                self.message_error = None;
            }
            "enter" if !event.keystroke.modifiers.shift => self.send_worker_message(cx),
            "enter" => self.message.push('\n'),
            "backspace" => {
                self.message.pop();
            }
            _ => {
                if let Some(text) = event.keystroke.key_char.as_deref() {
                    self.message.push_str(text);
                }
            }
        }
        cx.notify();
    }

    /// `s`: stop the running worker and open the message input.
    fn interrupt_and_chat(&mut self, worker: &str, cx: &mut Context<Self>) {
        self.message_mode = true;
        self.message.clear();
        self.message_error = None;
        self.command(
            MissionCommand::InterruptWorker {
                worker_session_id: worker.to_owned(),
            },
            cx,
        );
        cx.notify();
    }

    fn send_worker_message(&mut self, cx: &mut Context<Self>) {
        let text = self.message.trim().to_owned();
        let View::SessionViewer { worker, .. } = self.view().clone() else {
            return;
        };
        if text.is_empty() {
            return;
        }
        self.command(
            MissionCommand::MessageWorker {
                worker_session_id: worker,
                text,
            },
            cx,
        );
        self.message_mode = false;
        self.message.clear();
        self.session_follow = true;
    }
}

/// The chat doc's mission, straight off its host (`WatchMission`), retried
/// like the transcript watch.
fn spawn_mission_watch(
    cx: &mut Context<MissionControl>,
    state: Entity<AppState>,
    chat_id: String,
) -> Task<()> {
    cx.spawn(async move |this, cx| {
        const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
        loop {
            let Some(engine) = state.read_with(cx, |state, _| state.engine().cloned()) else {
                return;
            };
            let params = serde_json::json!({ "chatId": chat_id });
            if let Ok(mut rx) = engine
                .client()
                .subscribe_checked(methods::WATCH_MISSION, params)
                .await
            {
                while let Some(value) = rx.recv().await {
                    let snapshot: Option<MissionSnapshot> = match serde_json::from_value(value) {
                        Ok(snapshot) => snapshot,
                        Err(err) => {
                            tracing::warn!(error = %err, "dropping malformed mission frame");
                            continue;
                        }
                    };
                    if this
                        .update(cx, |mc, cx| mc.set_snapshot(snapshot, cx))
                        .is_err()
                    {
                        return;
                    }
                }
            }
            if this.update(cx, |_, _| {}).is_err() {
                return;
            }
            cx.background_executor().timer(RETRY_DELAY).await;
        }
    })
}

/// `custom:Gemini-3.8-Flash-2` → `Gemini 3.8 Flash`: Droid ids a custom model
/// by its display name and its place in the settings list, so the trailing
/// number is the list index, not part of the name.
fn fallback_model_name(id: &str) -> String {
    let name = id.strip_prefix("custom:").unwrap_or(id);
    let name = match name.rsplit_once('-') {
        Some((head, index)) if id.starts_with("custom:") && index.parse::<usize>().is_ok() => head,
        _ => name,
    };
    name.replace('-', " ")
}

/// Droid's model catalog on the chat's device (`ListModels`).
fn spawn_models_load(
    cx: &mut Context<MissionControl>,
    state: Entity<AppState>,
    chat_id: String,
) -> Task<()> {
    cx.spawn(async move |this, cx| {
        let (Some(engine), target) = state.read_with(cx, |state, _| {
            let target = state
                .chats
                .iter()
                .find(|c| c.id == chat_id)
                .map(|c| c.device_id.clone())
                .filter(|device| state.local_device_id.as_deref() != Some(device.as_str()));
            (state.engine().cloned(), target)
        }) else {
            return;
        };
        let mut params =
            serde_json::json!({ "harness": zeron_proto::HarnessId::Droid, "force": false });
        if let Some(target) = target {
            params["targetDeviceId"] = serde_json::Value::String(target);
        }
        let Ok(value) = engine.client().call(methods::LIST_MODELS, params).await else {
            return;
        };
        let models: Vec<zeron_proto::Model> = serde_json::from_value(value).unwrap_or_default();
        this.update(cx, |mc, cx| {
            mc.models = models;
            cx.notify();
        })
        .ok();
    })
}

impl MissionControl {
    /// The mission's header (folder, title, time, progress, usage, its
    /// state bar with pause and resume), drawn by the shell across the
    /// mission's content as Factory draws it (shot `07`); `None` before the
    /// mission is read.
    /// The header across the mission's content. Before the mission's data
    /// arrives it reads as Factory's does while loading (`Z1`, R:878393):
    /// Planning, the session's title (else "Mission"), nothing counted yet,
    /// so the view doesn't jump when the data lands.
    pub(crate) fn render_header(&mut self, session_title: Option<String>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let theme = Theme::of(cx).clone();
        let snapshot = self.snapshot.clone().unwrap_or_else(|| MissionSnapshot {
            state: MissionState::Planning,
            title: session_title,
            ..MissionSnapshot::default()
        });
        let palette = Palette::of(&theme);
        Some(
            panel::header(self, &snapshot, &palette, &theme, cx)
                .px(px(24.0))
                .py(px(10.0))
                .into_any_element(),
        )
    }
}

impl Render for MissionControl {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::of(cx).clone();
        let root = div()
            .id("mission-control")
            .key_context("MissionControl")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::on_key))
            .size_full()
            .flex()
            .flex_col();
        // Main is Factory's mission panel, all clicks; the views it opens
        // (feature detail, models, workers) keep Droid's frame and keys.
        if *self.view() == View::Main {
            return root.child(panel::panel(self, &theme, cx));
        }
        let body = views::body(self, &theme, window, cx);
        root.child(views::header(self, &theme, cx))
            .child(div().flex_1().min_h_0().child(body))
            .child(views::footer(self, &theme, cx))
    }
}

/// The frame's palette, after Droid's `MC_COLORS`, in the theme's tokens.
pub(crate) struct Palette {
    pub done: gpui::Hsla,
    pub active: gpui::Hsla,
    pub fail: gpui::Hsla,
    pub paused: gpui::Hsla,
    pub emphasis: gpui::Hsla,
    pub tertiary: gpui::Hsla,
    pub ghost: gpui::Hsla,
    pub border: gpui::Hsla,
    pub worker: gpui::Hsla,
}

impl Palette {
    pub fn of(theme: &Theme) -> Self {
        Self {
            done: theme.success,
            active: theme.accent,
            fail: theme.danger,
            paused: theme.warning,
            emphasis: theme.text,
            tertiary: theme.text_muted,
            ghost: theme.text_faint,
            border: theme.border,
            worker: theme.code_text,
        }
    }
}

/// A clickable chip used for tabs and buttons in the frame.
pub(crate) fn chip(
    id: impl Into<gpui::ElementId>,
    label: impl Into<SharedString>,
    selected: bool,
    theme: &Theme,
) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .px(px(8.0))
        .py(px(3.0))
        .rounded(px(6.0))
        .text_size(crate::typography::ui_rems(12.0))
        .cursor_pointer()
        .when(selected, |d| {
            d.bg(theme.element_active).text_color(theme.text)
        })
        .when(!selected, |d| {
            d.text_color(theme.text_muted)
                .hover(|s| s.bg(theme.element_hover))
        })
        .child(label.into())
}

pub(crate) fn any(element: impl IntoElement) -> AnyElement {
    element.into_any_element()
}
