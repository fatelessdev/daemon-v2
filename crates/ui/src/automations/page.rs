//! The Automations page's state and actions: every Droid automation on every
//! device with projects, read through each device's Droid daemon, and the
//! screens Factory's area moves between (list, an automation, templates,
//! the wizard) with its dialogs. The screens draw in `list`, `detail`,
//! `gallery` and `dialogs`.
use std::collections::{HashMap, HashSet};

use gpui::{App, AppContext as _, Context, Entity, EventEmitter, Subscription, Task, Window};
use zeron_proto::automation::{
    AutomationHistory, AutomationListing, AutomationPendingSetup, AutomationUpdate, AutomationVisual,
    AutomationsListing,
};
use zeron_rpc::methods;

use super::model::{self, Row, TriggerFilter};
use super::templates::Template;
use crate::composer::{ComposerInput, ComposerInputEvent};
use crate::settings::widgets;
use crate::state::AppState;

/// What the page asks the shell for.
pub enum AutomationsPageEvent {
    /// Open this chat.
    OpenChat(String),
    /// Open this Droid session (the chat holding it, else a new one).
    OpenSession { session_id: String, title: Option<String> },
    /// Create with Droid: a new Droid session with the composer filled.
    NewChatWithDraft(String),
}

/// Which screen of Factory's area shows.
#[derive(Debug, Clone, PartialEq)]
pub enum Screen {
    List,
    /// One automation, by device and id.
    Detail { device: String, id: String, tab: DetailTab },
    Templates,
    /// The wizard, started from a template.
    New(Template),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetailTab {
    Overview,
    Dashboard,
}

/// A dialog over the page.
#[derive(Debug, Clone, PartialEq)]
pub enum Dialog {
    Delete(Row),
    /// A setup that needs the person (`automationsListModalsV2.attention`).
    Attention(Row),
    CreateWithDroid,
    /// Edit with session's Review & Improve.
    Improve(Row),
    /// The welcome cards, at this step (0-based).
    Welcome(usize),
}

/// One labelled text field.
pub struct Field {
    pub input: Entity<ComposerInput>,
    _events: Subscription,
}

impl Field {
    /// A text field that re-renders its view as it changes.
    pub fn new<V: 'static>(placeholder: &str, cx: &mut Context<V>) -> Self {
        let input = cx.new(|cx| ComposerInput::new(placeholder.to_owned(), cx).with_text_metrics(13.0, 18.0));
        let events = cx.subscribe(&input, |_: &mut V, _, event, cx| {
            if !matches!(event, ComposerInputEvent::CursorMoved | ComposerInputEvent::ViewportChanged) {
                cx.notify();
            }
        });
        Field { input, _events: events }
    }

    pub fn text(&self, cx: &App) -> String {
        self.input.read(cx).text().to_string()
    }
}

/// The edit form's fields, filled from the automation (`Jdt`).
pub struct EditForm {
    pub name: Field,
    pub schedule: Field,
    pub prompt: Field,
    pub description: Field,
    pub working_directory: Field,
    pub model: Option<String>,
    pub reasoning: Option<String>,
    /// Which picker is open.
    pub open_select: Option<Select>,
    pub initial: AutomationUpdate,
    pub saving: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Select {
    Model,
    Reasoning,
}

/// The wizard's steps (`cl`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Step {
    Name,
    Schedule,
    Where,
    Instructions,
    Additional,
}

impl Step {
    pub const ALL: [Step; 5] = [Step::Name, Step::Schedule, Step::Where, Step::Instructions, Step::Additional];

    pub fn label(self) -> &'static str {
        match self {
            Step::Name => "Name",
            Step::Schedule => "Schedule",
            Step::Where => "Where it runs",
            Step::Instructions => "Instructions",
            Step::Additional => "Additional settings",
        }
    }

    pub fn index(self) -> usize {
        Step::ALL.iter().position(|s| *s == self).unwrap_or(0)
    }
}

pub struct Wizard {
    pub step: Step,
    pub name: Field,
    pub description: Field,
    pub schedule: Field,
    pub prompt: Field,
    pub working_directory: Field,
    pub visualization: Field,
    pub memory: Field,
    pub model: Option<String>,
    pub reasoning: Option<String>,
    pub open_select: Option<Select>,
    /// Show the current step's error (after Next was pressed on it).
    pub tried: bool,
    pub creating: bool,
}

/// Create with Droid's fields.
pub struct DroidForm {
    pub name: Field,
    pub description: Field,
}

/// Review & Improve's focus.
pub struct ImproveForm {
    pub focus: Field,
    pub starting: bool,
}

/// An automation's runs, a page at a time.
#[derive(Default)]
pub struct Runs {
    pub page: u64,
    pub history: Option<Result<AutomationHistory, String>>,
    /// The last 14 days' runs, for the overview's success rate and the
    /// pane's stats.
    pub recent: Vec<zeron_proto::automation::AutomationRun>,
    pub visual: Option<Result<AutomationVisual, String>>,
    /// The visual, drawn inline (Windows).
    pub visual_page: Option<Entity<crate::browser::InlinePage>>,
    pub _load: Option<Task<()>>,
    pub _visual: Option<Task<()>>,
}

pub struct AutomationsPage {
    pub(super) state: Entity<AppState>,
    pub(super) scroll: widgets::PageScroll,
    pub(super) screen: Screen,
    /// Per device: its automations and setups, or why they couldn't be read.
    pub(super) listed: HashMap<String, Result<(Vec<AutomationListing>, Vec<AutomationPendingSetup>), String>>,
    pub(super) loading: bool,
    pub(super) search: Field,
    pub(super) template_search: Field,
    pub(super) trigger: TriggerFilter,
    pub(super) trigger_menu: crate::popover::Popup<()>,
    /// The row whose `···` menu is open, by device and id.
    pub(super) menu: crate::popover::Popup<(String, String)>,
    /// Pauses and resumes on their way (the row's spinner).
    pub(super) pausing: HashMap<(String, String), bool>,
    pub(super) busy: HashSet<(String, String)>,
    pub(super) dialog: Option<Dialog>,
    pub(super) runs: Runs,
    pub(super) edit: Option<EditForm>,
    pub(super) wizard: Option<Wizard>,
    pub(super) droid: Option<DroidForm>,
    pub(super) improve: Option<ImproveForm>,
    /// Droid's models, for the pickers.
    pub(super) models: Vec<zeron_proto::Model>,
    pub(super) error: Option<String>,
    /// The welcome cards were seen (`factory:automations:welcome-seen:v1`).
    pub(super) welcome_seen: bool,
    /// Where the welcome's "seen" mark is kept.
    pub(super) data_dir: std::path::PathBuf,
    /// The browser environment the visual's page lives in.
    pub(super) browser: crate::browser::BrowserContext,
    _poll: Task<()>,
    pub(super) _load: Option<Task<()>>,
    pub(super) _models: Option<Task<()>>,
    pub(super) _action: Option<Task<()>>,
}

impl EventEmitter<AutomationsPageEvent> for AutomationsPage {}

impl AutomationsPage {
    pub fn new(
        state: Entity<AppState>,
        data_dir: std::path::PathBuf,
        browser: crate::browser::BrowserContext,
        cx: &mut Context<Self>,
    ) -> Self {
        let search = Self::field("Search automations", cx);
        let template_search = Self::field("Search templates", cx);
        let welcome_seen = super::welcome::seen(&data_dir);
        let mut page = Self {
            state,
            scroll: widgets::PageScroll::default(),
            screen: Screen::List,
            listed: HashMap::new(),
            loading: false,
            search,
            template_search,
            trigger: TriggerFilter::All,
            trigger_menu: Default::default(),
            menu: Default::default(),
            pausing: HashMap::new(),
            busy: HashSet::new(),
            dialog: (!welcome_seen).then_some(Dialog::Welcome(0)),
            runs: Runs::default(),
            edit: None,
            wizard: None,
            droid: None,
            improve: None,
            models: Vec::new(),
            error: None,
            welcome_seen,
            data_dir,
            browser,
            _poll: Self::poll(cx),
            _load: None,
            _models: None,
            _action: None,
        };
        page.refresh(cx);
        page
    }

    /// A text field that re-renders the page as it changes.
    pub(super) fn field(placeholder: &str, cx: &mut Context<Self>) -> Field {
        Field::new(placeholder, cx)
    }

    pub(super) fn filled(placeholder: &str, text: &str, cx: &mut Context<Self>) -> Field {
        let field = Self::field(placeholder, cx);
        let text = text.to_owned();
        field.input.update(cx, |input, cx| input.set_text(text, cx));
        field
    }

    /// The devices to read: this one and every device with a project.
    fn devices(state: &AppState) -> Vec<String> {
        let mut devices: Vec<String> = state.local_device_id.iter().cloned().collect();
        for space in &state.spaces {
            if !devices.contains(&space.device_id) {
                devices.push(space.device_id.clone());
            }
        }
        devices
    }

    pub(super) fn target(&self, device: &str, cx: &App) -> Option<String> {
        let local = self.state.read(cx).local_device_id.clone();
        (local.as_deref() != Some(device)).then(|| device.to_owned())
    }

    pub(super) fn params(&self, device: &str, mut params: serde_json::Value, cx: &App) -> serde_json::Value {
        if let Some(target) = self.target(device, cx) {
            params["targetDeviceId"] = serde_json::Value::String(target);
        }
        params
    }

    /// Re-read every device's automations (the page shows; something changed).
    /// Factory refetches the automations list every 30 seconds (`m7o`, `U5d`),
    /// so one a session just made shows up without reopening the page.
    fn poll(cx: &mut Context<Self>) -> Task<()> {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(std::time::Duration::from_secs(30)).await;
                if this.update(cx, |page, cx| page.refresh(cx)).is_err() {
                    break;
                }
            }
        })
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        let state = self.state.read(cx);
        let Some(engine) = state.engine().cloned() else {
            return;
        };
        let local = state.local_device_id.clone();
        let devices = Self::devices(state);
        self.loading = true;
        self._load = Some(cx.spawn(async move |this, cx| {
            let reads = devices.into_iter().map(|device| {
                let engine = engine.clone();
                let local = local.clone();
                async move {
                    let mut params = serde_json::json!({});
                    if local.as_deref() != Some(device.as_str()) {
                        params["targetDeviceId"] = serde_json::Value::String(device.clone());
                    }
                    let result = engine
                        .client()
                        .call(methods::LIST_AUTOMATIONS, params)
                        .await
                        .map_err(|err| err.to_string())
                        .and_then(|value| {
                            serde_json::from_value::<AutomationsListing>(value).map_err(|err| err.to_string())
                        })
                        .map(|listed| (listed.automations, listed.pending_setups));
                    (device, result)
                }
            });
            let results = futures::future::join_all(reads).await;
            this.update(cx, |page, cx| {
                page.listed = results.into_iter().collect();
                page.loading = false;
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    /// Every row, across devices.
    pub fn rows(&self) -> Vec<Row> {
        let ok: HashMap<String, (Vec<AutomationListing>, Vec<AutomationPendingSetup>)> = self
            .listed
            .iter()
            .filter_map(|(device, result)| Some((device.clone(), result.as_ref().ok()?.clone())))
            .collect();
        model::rows(&ok, ok.keys().collect())
    }

    pub(super) fn row(&self, device: &str, id: &str) -> Option<Row> {
        self.rows().into_iter().find(|r| r.device == device && r.id == id)
    }

    // ---------------------------------------------------------------------
    // Navigation
    // ---------------------------------------------------------------------

    pub(super) fn show(&mut self, screen: Screen, cx: &mut Context<Self>) {
        self.menu = Default::default();
        self.trigger_menu = Default::default();
        if let Screen::Detail { device, id, .. } = &screen {
            let same = matches!(&self.screen, Screen::Detail { device: d, id: i, .. } if d == device && i == id);
            if !same {
                self.edit = None;
                self.runs = Runs::default();
                self.load_runs(device.clone(), id.clone(), cx);
            }
        } else {
            self.edit = None;
        }
        self.screen = screen;
        cx.notify();
    }

    /// The page's own back: from an automation or templates to the list.
    pub fn back_to_list(&mut self, cx: &mut Context<Self>) {
        self.wizard = None;
        self.show(Screen::List, cx);
        self.refresh(cx);
    }

    pub(super) fn open_row(&mut self, row: &Row, cx: &mut Context<Self>) {
        if row.pending.as_ref().is_some_and(|p| p.waiting_for_input) {
            // The setup asks the person something (`automationsListModalsV2`).
            self.dialog = Some(Dialog::Attention(row.clone()));
            cx.notify();
            return;
        }
        if row.listing.is_none() {
            // Only a setup so far: its session is where it's happening.
            if let Some(session) = row.pending.as_ref().and_then(|p| p.session_id.clone()) {
                cx.emit(AutomationsPageEvent::OpenSession { session_id: session, title: None });
            }
            return;
        }
        self.show(
            Screen::Detail { device: row.device.clone(), id: row.id.clone(), tab: DetailTab::Overview },
            cx,
        );
    }

    // ---------------------------------------------------------------------
    // Runs and visual
    // ---------------------------------------------------------------------

    /// The events page, and the last 14 days for the stats.
    pub(super) fn load_runs(&mut self, device: String, id: String, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let page = self.runs.page;
        let page_params = self.params(
            &device,
            serde_json::json!({"id": id, "limit": model::EVENTS_PAGE, "offset": page * model::EVENTS_PAGE}),
            cx,
        );
        let recent_params = self.params(&device, serde_json::json!({"id": id, "limit": 200, "offset": 0}), cx);
        let visual_params = self.params(&device, serde_json::json!({"id": id}), cx);
        let visual_engine = engine.clone();
        self.runs._load = Some(cx.spawn(async move |this, cx| {
            let read = |params: serde_json::Value| {
                let engine = engine.clone();
                async move {
                    engine
                        .client()
                        .call(methods::AUTOMATION_HISTORY, params)
                        .await
                        .map_err(|e| e.to_string())
                        .and_then(|v| serde_json::from_value::<AutomationHistory>(v).map_err(|e| e.to_string()))
                }
            };
            let (history, recent) = futures::future::join(read(page_params), read(recent_params)).await;
            this.update(cx, |page, cx| {
                page.runs.history = Some(history);
                page.runs.recent = recent.map(|h| h.runs).unwrap_or_default();
                cx.notify();
            })
            .ok();
        }));
        self.runs._visual = Some(cx.spawn(async move |this, cx| {
            let visual = visual_engine
                .client()
                .call(methods::AUTOMATION_VISUAL, visual_params)
                .await
                .map_err(|e| e.to_string())
                .and_then(|v| serde_json::from_value::<AutomationVisual>(v).map_err(|e| e.to_string()));
            this.update(cx, |page, cx| {
                page.runs.visual = Some(visual);
                cx.notify();
            })
            .ok();
        }));
    }

    pub(super) fn events_page(&mut self, page: u64, cx: &mut Context<Self>) {
        let Screen::Detail { device, id, .. } = self.screen.clone() else {
            return;
        };
        self.runs.page = page;
        self.runs.history = None;
        self.load_runs(device, id, cx);
    }

    /// Droid's models on this device, once, for the pickers.
    pub(super) fn ensure_models(&mut self, cx: &mut Context<Self>) {
        if !self.models.is_empty() || self._models.is_some() {
            return;
        }
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        self._models = Some(cx.spawn(async move |this, cx| {
            let models: Vec<zeron_proto::Model> = engine
                .client()
                .call(
                    methods::LIST_MODELS,
                    serde_json::json!({"harness": zeron_proto::HarnessId::Droid, "force": false}),
                )
                .await
                .ok()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            this.update(cx, |page, cx| {
                page.models = models;
                cx.notify();
            })
            .ok();
        }));
    }

    // ---------------------------------------------------------------------
    // Actions (the row menu, `Z1e`)
    // ---------------------------------------------------------------------

    fn host_device(&self, cx: &App) -> Option<String> {
        self.state.read(cx).local_device_id.clone()
    }

    /// Run now: Droid builds the run, it opens as a chat (deviation 7).
    pub(super) fn run_now(&mut self, row: &Row, cx: &mut Context<Self>) {
        self.menu = Default::default();
        let (Some(engine), Some(host)) = (self.state.read(cx).engine().cloned(), self.host_device(cx)) else {
            return;
        };
        let target = self.target(&row.device, cx);
        let id = row.id.clone();
        let key = (row.device.clone(), row.id.clone());
        self.busy.insert(key.clone());
        self._action = Some(cx.spawn(async move |this, cx| {
            let opened = crate::harness::automation_run::run_now(&engine, &id, target.as_deref(), &host).await;
            this.update(cx, |page, cx| {
                page.busy.remove(&key);
                match opened {
                    Ok(chat) => cx.emit(AutomationsPageEvent::OpenChat(chat)),
                    Err(error) => page.error = Some(format!("Failed to run automation: {error}")),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    /// Pause or resume (`pause_automation` / `resume_automation`), with the
    /// row's spinner while it's on its way.
    pub(super) fn pause_or_resume(&mut self, row: &Row, cx: &mut Context<Self>) {
        self.menu = Default::default();
        let action = if row.paused() { "resume" } else { "pause" };
        self.act(row, action, cx);
    }

    pub(super) fn delete(&mut self, row: &Row, cx: &mut Context<Self>) {
        self.dialog = None;
        self.act(row, "delete", cx);
    }

    fn act(&mut self, row: &Row, action: &'static str, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let key = (row.device.clone(), row.id.clone());
        if action != "delete" {
            self.pausing.insert(key.clone(), action == "pause");
        }
        self.busy.insert(key.clone());
        let params = self.params(&row.device, serde_json::json!({"id": row.id, "action": action}), cx);
        let leave = action == "delete" && matches!(&self.screen, Screen::Detail { device, id, .. } if *device == key.0 && *id == key.1);
        self._action = Some(cx.spawn(async move |this, cx| {
            let done = engine.client().call(methods::AUTOMATION_ACTION, params).await;
            this.update(cx, |page, cx| {
                page.busy.remove(&key);
                page.pausing.remove(&key);
                if let Err(error) = done {
                    page.error = Some(error.to_string());
                }
                if leave {
                    page.show(Screen::List, cx);
                }
                page.refresh(cx);
            })
            .ok();
        }));
        cx.notify();
    }

    /// Open the chat a run happened in.
    pub(super) fn go_to_session(&mut self, session: String, title: Option<String>, cx: &mut Context<Self>) {
        cx.emit(AutomationsPageEvent::OpenSession { session_id: session, title });
    }

    // ---------------------------------------------------------------------
    // Edit (`V_d`)
    // ---------------------------------------------------------------------

    pub(super) fn start_edit(&mut self, row: &Row, cx: &mut Context<Self>) {
        let Some(listing) = row.listing.clone() else {
            return;
        };
        self.ensure_models(cx);
        let initial = AutomationUpdate {
            name: listing.name.clone(),
            description: listing.description.clone(),
            schedule: listing.schedule.clone().unwrap_or_default(),
            model: listing.model.clone(),
            reasoning_effort: listing.reasoning_effort.clone(),
            prompt: listing.prompt.clone().unwrap_or_default(),
            working_directory: listing.working_directory.clone(),
        };
        self.edit = Some(EditForm {
            name: Self::filled("Name this automation", &initial.name, cx),
            schedule: Self::filled(super::schedule::INPUT_PLACEHOLDER, &initial.schedule, cx),
            prompt: Self::filled(
                "Describe what Droid should do each time this automation runs...",
                &initial.prompt,
                cx,
            ),
            description: Self::filled(
                "Short summary shown in the automation list",
                initial.description.as_deref().unwrap_or_default(),
                cx,
            ),
            working_directory: Self::filled(
                "Absolute path the run executes in, e.g. ~/code/my-repo",
                initial.working_directory.as_deref().unwrap_or_default(),
                cx,
            ),
            model: initial.model.clone(),
            reasoning: initial.reasoning_effort.clone(),
            open_select: None,
            initial,
            saving: false,
        });
        cx.notify();
    }

    /// The form as Save would send it; `None` while a field doesn't read.
    pub(super) fn edit_update(&self, cx: &App) -> Option<AutomationUpdate> {
        let form = self.edit.as_ref()?;
        let name = form.name.text(cx).trim().to_owned();
        let prompt = form.prompt.text(cx).trim().to_owned();
        let schedule_text = form.schedule.text(cx);
        let schedule = super::schedule::to_cron(&schedule_text)?;
        let description = form.description.text(cx).trim().to_owned();
        let dir = form.working_directory.text(cx).trim().to_owned();
        if name.is_empty() || prompt.is_empty() || description.chars().count() > DESCRIPTION_MAX {
            return None;
        }
        Some(AutomationUpdate {
            name,
            description: (!description.is_empty()).then_some(description),
            schedule,
            model: form.model.clone(),
            reasoning_effort: form.reasoning.clone(),
            prompt,
            working_directory: (!dir.is_empty()).then_some(dir),
        })
    }

    /// "No changes have been made" keeps Save off.
    pub(super) fn edit_changed(&self, cx: &App) -> bool {
        let Some(form) = self.edit.as_ref() else {
            return false;
        };
        let now = (
            form.name.text(cx).trim().to_owned(),
            form.schedule.text(cx).trim().to_owned(),
            form.prompt.text(cx).trim().to_owned(),
            form.description.text(cx).trim().to_owned(),
            form.working_directory.text(cx).trim().to_owned(),
            form.model.clone(),
            form.reasoning.clone(),
        );
        let was = &form.initial;
        now != (
            was.name.trim().to_owned(),
            was.schedule.trim().to_owned(),
            was.prompt.trim().to_owned(),
            was.description.clone().unwrap_or_default().trim().to_owned(),
            was.working_directory.clone().unwrap_or_default().trim().to_owned(),
            was.model.clone(),
            was.reasoning_effort.clone(),
        )
    }

    pub(super) fn save_edit(&mut self, cx: &mut Context<Self>) {
        let Screen::Detail { device, id, .. } = self.screen.clone() else {
            return;
        };
        let Some(update) = self.edit_update(cx) else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        if let Some(form) = self.edit.as_mut() {
            form.saving = true;
        }
        let params = self.params(&device, serde_json::json!({"id": id, "update": update}), cx);
        self._action = Some(cx.spawn(async move |this, cx| {
            let saved = engine.client().call(methods::UPDATE_AUTOMATION, params).await;
            this.update(cx, |page, cx| {
                match saved {
                    Ok(_) => page.edit = None,
                    Err(error) => {
                        page.error = Some(format!("Failed to save automation: {error}"));
                        if let Some(form) = page.edit.as_mut() {
                            form.saving = false;
                        }
                    }
                }
                page.refresh(cx);
            })
            .ok();
        }));
        cx.notify();
    }

    // ---------------------------------------------------------------------
    // The wizard (`createAutomationCoreV2`)
    // ---------------------------------------------------------------------

    pub(super) fn start_wizard(&mut self, template: Template, cx: &mut Context<Self>) {
        self.ensure_models(cx);
        let name = if template.id == super::templates::CUSTOM_SCHEDULED.id { "" } else { template.name };
        self.wizard = Some(Wizard {
            step: Step::Name,
            name: Self::filled("Automation name", name, cx),
            description: Self::filled(
                "Short summary shown in the automation list",
                if template.id == super::templates::CUSTOM_SCHEDULED.id { "" } else { template.description },
                cx,
            ),
            schedule: Self::filled(super::schedule::INPUT_PLACEHOLDER, template.schedule.unwrap_or_default(), cx),
            prompt: Self::filled(
                "Describe what Droid should do each time this automation runs...",
                template.prompt,
                cx,
            ),
            working_directory: Self::field("Absolute path the run executes in, e.g. ~/code/my-repo", cx),
            visualization: Self::field(
                "What should the dashboard display? e.g. a table of open issues, a chart of trends over time…",
                cx,
            ),
            memory: Self::filled(
                "How should this automation improve over time? What should it remember between runs?",
                template.memory_strategy.unwrap_or_default(),
                cx,
            ),
            model: None,
            reasoning: None,
            open_select: None,
            tried: false,
            creating: false,
        });
        self.show(Screen::New(template), cx);
    }

    /// The step's error, or `None` when it's complete (`Ou`).
    pub(super) fn step_error(&self, step: Step, cx: &App) -> Option<&'static str> {
        let wizard = self.wizard.as_ref()?;
        match step {
            Step::Name => {
                if wizard.name.text(cx).trim().is_empty() {
                    Some("Add a name")
                } else if wizard.description.text(cx).trim().chars().count() > DESCRIPTION_MAX {
                    Some("Description must be 1024 characters or fewer.")
                } else {
                    None
                }
            }
            Step::Schedule => super::schedule::to_cron(&wizard.schedule.text(cx))
                .is_none()
                .then_some("Set a valid schedule or remove the schedule trigger"),
            Step::Where => None,
            Step::Instructions => wizard
                .prompt
                .text(cx)
                .trim()
                .is_empty()
                .then_some("Describe what Droid should do"),
            Step::Additional => None,
        }
    }

    pub(super) fn wizard_next(&mut self, cx: &mut Context<Self>) {
        let Some(step) = self.wizard.as_ref().map(|w| w.step) else {
            return;
        };
        if self.step_error(step, cx).is_some() {
            if let Some(wizard) = self.wizard.as_mut() {
                wizard.tried = true;
            }
            cx.notify();
            return;
        }
        let next = Step::ALL.get(step.index() + 1).copied();
        match next {
            Some(next) => {
                if let Some(wizard) = self.wizard.as_mut() {
                    wizard.step = next;
                    wizard.tried = false;
                    wizard.open_select = None;
                }
                cx.notify();
            }
            None => self.create_with_session(cx),
        }
    }

    pub(super) fn wizard_back(&mut self, cx: &mut Context<Self>) {
        if let Some(wizard) = self.wizard.as_mut() {
            if let Some(previous) = wizard.step.index().checked_sub(1).and_then(|i| Step::ALL.get(i)) {
                wizard.step = *previous;
                wizard.tried = false;
            }
        }
        cx.notify();
    }

    /// Create with session (`M`, R:780355): Droid's setup session in the
    /// home folder, sent Factory's setup instructions; the automation lists
    /// as Creating until Droid has written its files.
    fn create_with_session(&mut self, cx: &mut Context<Self>) {
        if Step::ALL.iter().any(|s| self.step_error(*s, cx).is_some()) {
            return;
        }
        let Screen::New(template) = self.screen.clone() else {
            return;
        };
        let (Some(engine), Some(host)) = (self.state.read(cx).engine().cloned(), self.host_device(cx)) else {
            return;
        };
        let Some(wizard) = self.wizard.as_mut() else {
            return;
        };
        wizard.creating = true;
        let text = |field: &Field| {
            let value = field.text(cx).trim().to_owned();
            (!value.is_empty()).then_some(value)
        };
        let setup = zeron_harness::droid::automation_prompts::AutomationSetup {
            automation_id: uuid::Uuid::new_v4().to_string(),
            name: wizard.name.text(cx).trim().to_owned(),
            description: text(&wizard.description),
            schedule: super::schedule::to_cron(&wizard.schedule.text(cx)).unwrap_or_default(),
            prompt: wizard.prompt.text(cx).trim().to_owned(),
            model: wizard.model.clone(),
            reasoning_effort: wizard.reasoning.clone(),
            working_directory: text(&wizard.working_directory),
            visual_description: text(&wizard.visualization),
            memory_strategy: text(&wizard.memory),
            template_id: (template.id != super::templates::CUSTOM_SCHEDULED.id).then(|| template.id.to_owned()),
        };
        self._action = Some(cx.spawn(async move |this, cx| {
            let opened = crate::harness::automation_run::open_setup(&engine, &setup, &host).await;
            this.update(cx, |page, cx| {
                page.wizard = None;
                match opened {
                    Ok(chat) => {
                        page.show(Screen::List, cx);
                        page.refresh(cx);
                        cx.emit(AutomationsPageEvent::OpenChat(chat));
                    }
                    Err(error) => page.error = Some(format!("Failed to create automation: {error}")),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    // ---------------------------------------------------------------------
    // Dialogs
    // ---------------------------------------------------------------------

    pub(super) fn open_create_with_droid(&mut self, cx: &mut Context<Self>) {
        self.droid = Some(DroidForm {
            name: Self::field("e.g. Morning PR digest", cx),
            description: Self::field(
                "e.g. Every weekday at 9am, summarize my open pull requests and assigned tickets, and DM me the list on Slack.",
                cx,
            ),
        });
        self.dialog = Some(Dialog::CreateWithDroid);
        cx.notify();
    }

    pub(super) fn fill_droid_example(&mut self, text: &str, cx: &mut Context<Self>) {
        if let Some(form) = self.droid.as_ref() {
            let text = text.to_owned();
            form.description.input.update(cx, |input, cx| input.set_text(text, cx));
        }
    }

    /// Continue in chat (`Q7o`): a new session, composer filled with `v6d`.
    pub(super) fn continue_in_chat(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.droid.as_ref() else {
            return;
        };
        let name = form.name.text(cx).trim().to_owned();
        let description = form.description.text(cx).trim().to_owned();
        if description.is_empty() {
            return;
        }
        let draft = super::dialogs::create_with_droid_draft(&name, &description);
        self.droid = None;
        self.dialog = None;
        cx.emit(AutomationsPageEvent::NewChatWithDraft(draft));
        cx.notify();
    }

    pub(super) fn open_improve(&mut self, row: Row, cx: &mut Context<Self>) {
        self.menu = Default::default();
        self.improve = Some(ImproveForm {
            focus: Self::field(
                "e.g. improve the visualization, reduce false positives, make reports more actionable...",
                cx,
            ),
            starting: false,
        });
        self.dialog = Some(Dialog::Improve(row));
        cx.notify();
    }

    /// Start session (`l7o`, `g7o`): a review session in its folder.
    pub(super) fn start_improve(&mut self, row: Row, cx: &mut Context<Self>) {
        let (Some(engine), Some(host)) = (self.state.read(cx).engine().cloned(), self.host_device(cx)) else {
            return;
        };
        let Some(form) = self.improve.as_mut() else {
            return;
        };
        form.starting = true;
        let focus = form.focus.text(cx).trim().to_owned();
        let target = self.target(&row.device, cx);
        self._action = Some(cx.spawn(async move |this, cx| {
            let opened = crate::harness::automation_run::open_review(
                &engine,
                &row.id,
                (!focus.is_empty()).then_some(focus.as_str()),
                target.as_deref(),
                &host,
            )
            .await;
            this.update(cx, |page, cx| {
                page.improve = None;
                page.dialog = None;
                match opened {
                    Ok(chat) => cx.emit(AutomationsPageEvent::OpenChat(chat)),
                    Err(error) => page.error = Some(format!("Failed to start the session: {error}")),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    pub(super) fn close_dialog(&mut self, cx: &mut Context<Self>) {
        if let Some(Dialog::Welcome(_)) = self.dialog {
            self.mark_welcome_seen();
        }
        if self.improve.as_ref().is_some_and(|f| f.starting) {
            return;
        }
        self.dialog = None;
        self.droid = None;
        self.improve = None;
        cx.notify();
    }

    pub(super) fn mark_welcome_seen(&mut self) {
        if !self.welcome_seen {
            self.welcome_seen = true;
            super::welcome::mark_seen(&self.data_dir);
        }
    }

    /// The Dashboard's visual as an inline page, made once its content is in.
    pub(super) fn ensure_visual_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let on_dashboard = matches!(self.screen, Screen::Detail { tab: DetailTab::Dashboard, .. }) && self.edit.is_none();
        let html = match &self.runs.visual {
            Some(Ok(visual)) if visual.exists => visual.content.clone(),
            _ => None,
        };
        match (on_dashboard, html) {
            (true, Some(html)) => {
                let dark = crate::theme::Theme::of(cx).appearance.is_dark();
                match &self.runs.visual_page {
                    Some(page) => page.update(cx, |page, cx| page.set_html(html, cx)),
                    None => {
                        let browser = self.browser.clone();
                        self.runs.visual_page =
                            Some(cx.new(|cx| crate::browser::InlinePage::new(browser, html, dark, window, cx)));
                    }
                }
            }
            _ => self.hide_visual(cx),
        }
    }

    /// Hide the visual's native page (another tab, screen or route).
    pub fn hide_visual(&mut self, cx: &mut Context<Self>) {
        if let Some(page) = &self.runs.visual_page {
            page.update(cx, |page, _| page.hide());
        }
    }

    pub(super) fn on_scroll_hovered(&mut self, hovered: &bool, _: &mut Window, cx: &mut Context<Self>) {
        if self.scroll.set_list_hovered(*hovered) {
            cx.notify();
        }
    }
}

/// Factory's description cap (`A8`).
pub const DESCRIPTION_MAX: usize = 1024;

impl crate::popover::ScrollRailHost for AutomationsPage {
    fn rail_bar(&mut self) -> &mut crate::popover::MenuScrollbarState {
        self.scroll.rail_bar()
    }

    fn rail_scroll(&self) -> Option<gpui::ScrollHandle> {
        self.scroll.rail_scroll()
    }
}
