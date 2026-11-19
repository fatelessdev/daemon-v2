//! The New Workstream form (rank 39, brief §3), as the Factory desktop app's
//! (`newMissionDialog`, I:1733-1790, 16308-16316; shot `13`): the
//! workstream's name (required, 120 characters at most), its working
//! directory, and whether it runs in a worktree, with Factory's note saying
//! where the orchestrator starts. No machine choice: other machines are
//! Factory computers (rank 47). Droid's daemon checks the folder when it is
//! picked ("Checking the folder…", `validateCwd` R:845523). Start (or ↵)
//! initializes the lead's Droid session at once, Droid's daemon cutting the
//! worktree when asked (R:861300-861400), then makes the lead's chat on that
//! session and opens it.
use super::*;
use crate::harness::workstream_symbol as symbols;
use crate::harness::workstreams as words;

/// `newMissionDialog.checkingWorkingDirectory` (R:1056749).
const CHECKING_FOLDER: &str = "Checking the folder…";
/// Droid's daemon didn't answer the check (`cwdValidation.daemonNotConnected`,
/// worded for Daemon: deviation 80).
const DAEMON_NOT_CONNECTED: &str = "Not connected to Droid's daemon.";

/// Factory's longest workstream name (`titleCount`).
const MAX_NAME: usize = 120;

/// Factory's launch steps for a local workstream (`missionLaunch.step`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Connect,
    Start,
}

impl Step {
    fn label(self) -> &'static str {
        match self {
            Step::Connect => "Connecting to this computer",
            Step::Start => "Starting your workstream",
        }
    }
}

/// One folder the workstream can start in: a project on this device.
#[derive(Debug, Clone)]
pub(super) struct Folder {
    space_id: String,
    name: String,
    pub(super) path: String,
    pub(super) git: bool,
}

pub(super) struct NewWorkstreamForm {
    name: Entity<ComposerInput>,
    folders: Vec<Folder>,
    folder: usize,
    folders_open: bool,
    /// The branch field (`workstream_branch`).
    pub(super) branch: super::workstream_branch::BranchField,
    /// Factory's name for the chosen symbol (`u`, R:1057179).
    symbol: &'static str,
    symbols_open: bool,
    /// Droid's daemon is checking the folder (`isValidatingCwd`).
    checking: bool,
    /// Why the folder can't be used (`cwdValidationError`).
    folder_error: Option<SharedString>,
    _check: Option<Task<()>>,
    step: Option<Step>,
    error: Option<SharedString>,
    _events: Subscription,
}

impl NewWorkstreamForm {
    /// The folder chosen now.
    pub(super) fn chosen(&self) -> Option<&Folder> {
        self.folders.get(self.folder)
    }
}

impl Shell {
    /// Open the form (the Workstreams section's +).
    pub(super) fn open_new_workstream(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (folders, preferred) = {
            let state = self.state.read(cx);
            let local = state.local_device_id.clone();
            let folders: Vec<Folder> = state
                .spaces
                .iter()
                .filter(|s| local.as_deref() == Some(s.device_id.as_str()))
                .map(|s| Folder {
                    space_id: s.id.clone(),
                    name: s.name.clone().unwrap_or_else(|| {
                        s.path.rsplit(['/', '\\']).find(|p| !p.is_empty()).unwrap_or(&s.path).to_owned()
                    }),
                    path: s.path.clone(),
                    git: s.git_detected,
                })
                .collect();
            // The project the sidebar is filtered to, else the open chat's.
            let preferred = self
                .settings
                .space_filter
                .clone()
                .or_else(|| state.selected_chat_row().and_then(|c| c.space_id.clone()));
            (folders, preferred)
        };
        if folders.is_empty() {
            crate::toast::info(cx, "Add a project on this computer first: a workstream starts in one of its folders.");
            return;
        }
        let folder = preferred
            .and_then(|id| folders.iter().position(|f| f.space_id == id))
            .unwrap_or(0);
        let name = cx.new(|cx| {
            ComposerInput::new("What should this workstream accomplish?", cx)
                .with_text_metrics(13.0, 18.0)
                .with_accessibility_role(gpui::Role::TextInput)
        });
        let events = cx.subscribe(&name, |this: &mut Shell, input, event, cx| match event {
            ComposerInputEvent::Submitted => this.start_new_workstream(cx),
            _ => {
                // Factory's counter stops at 120.
                let text = input.read(cx).text().to_string();
                if text.chars().count() > MAX_NAME {
                    let cut: String = text.chars().take(MAX_NAME).collect();
                    input.update(cx, |input, cx| input.set_text(cut, cx));
                }
                if let Some(form) = this.new_workstream.as_mut() {
                    form.error = None;
                }
                cx.notify();
            }
        });
        window.focus(&name.focus_handle(cx), cx);
        let branch = super::workstream_branch::BranchField::new(cx);
        self.new_workstream = Some(NewWorkstreamForm {
            name,
            folders,
            folder,
            folders_open: false,
            branch,
            symbol: crate::harness::workstream_symbol::DEFAULT,
            symbols_open: false,
            checking: false,
            folder_error: None,
            _check: None,
            step: None,
            error: None,
            _events: events,
        });
        self.check_workstream_folder(cx);
        cx.notify();
    }

    fn close_new_workstream(&mut self, cx: &mut Context<Self>) {
        if self.new_workstream.as_ref().is_some_and(|f| f.step.is_some()) {
            return;
        }
        self.new_workstream = None;
        cx.notify();
    }

    /// Droid's daemon checks the chosen folder, as Factory's `validateCwd`
    /// does: whether it can be used, and whether it is a git repository (a
    /// worktree needs one). Then its branches are read.
    fn check_workstream_folder(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.new_workstream.as_mut() else {
            return;
        };
        let Some(folder) = form.folders.get(form.folder).cloned() else {
            return;
        };
        form.checking = true;
        form.folder_error = None;
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            form.checking = false;
            form.folder_error = Some(DAEMON_NOT_CONNECTED.into());
            return;
        };
        let task = cx.spawn(async move |this, cx| {
            let check = engine
                .client()
                .call(methods::CHECK_DROID_FOLDER, serde_json::json!({ "path": folder.path }))
                .await;
            this.update(cx, |shell, cx| {
                let Some(form) = shell.new_workstream.as_mut() else {
                    return;
                };
                let Some(ix) = form.folders.iter().position(|f| f.path == folder.path).filter(|ix| *ix == form.folder)
                else {
                    return;
                };
                form.checking = false;
                match check {
                    Ok(check) => {
                        form.folder_error = check["error"].as_str().map(|e| SharedString::from(e.to_owned()));
                        form.folders[ix].git = check["isGitRepository"] == true;
                    }
                    Err(_) => form.folder_error = Some(DAEMON_NOT_CONNECTED.into()),
                }
                if form.folders[ix].git {
                    shell.read_workstream_branches(cx);
                } else {
                    form.branch.choice.set_worktree(false);
                    form.branch.choice.current = None;
                }
                cx.notify();
            })
            .ok();
        });
        if let Some(form) = self.new_workstream.as_mut() {
            form._check = Some(task);
        }
    }

    fn pick_workstream_folder(&mut self, ix: usize, cx: &mut Context<Self>) {
        if let Some(form) = self.new_workstream.as_mut() {
            form.folder = ix;
            form.folders_open = false;
            form.branch.choice.set_worktree(false);
        }
        self.check_workstream_folder(cx);
        cx.notify();
    }

    /// Start, as Factory's (R:861300-861400): the lead's Droid session is
    /// initialized now, in a worktree Droid's daemon cuts when asked; then
    /// its chat is made on that session, named, and opened. Refused while the
    /// folder is being checked or can't be used (R:1056797), or while it is
    /// switching branches (R:1056947).
    fn start_new_workstream(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self
            .new_workstream
            .as_ref()
            .filter(|f| f.step.is_none() && !f.checking && f.folder_error.is_none() && f.branch.choice.refusal().is_none())
        else {
            return;
        };
        let title = form.name.read(cx).text().trim().to_owned();
        if title.is_empty() {
            return;
        }
        let Some(folder) = form.folders.get(form.folder).cloned() else {
            return;
        };
        if form.branch.switching {
            if let Some(form) = self.new_workstream.as_mut() {
                form.error = Some("The folder is still switching branches. Try again once it has finished.".into());
            }
            cx.notify();
            return;
        }
        let symbol = form.symbol;
        let worktree = if folder.git { form.branch.launch_fields(&title) } else { None };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            if let Some(form) = self.new_workstream.as_mut() {
                form.error = Some("The workstream could not start.".into());
            }
            cx.notify();
            return;
        };
        // The lead: a Droid chat in workstream mode, on the composer's
        // current model. Its autonomy is Droid's default, not the composer's
        // (`gko` with nothing current or explicit, R:861347): the launch
        // reports it and the chat takes it.
        let mut config = self.composer.read(cx).pickers().read(cx).resolved(cx).chat_config();
        if let Some(config) = config.as_mut() {
            config.harness = zeron_proto::HarnessId::Droid;
            config.plan = false;
            config.model_options.insert(
                zeron_proto::mission::MISSION_MODE_OPTION.into(),
                zeron_proto::mission::MISSION_V2.into(),
            );
        }
        if let Some(form) = self.new_workstream.as_mut() {
            form.step = Some(Step::Connect);
            form.error = None;
        }
        cx.notify();
        let chat_id = uuid::Uuid::new_v4().to_string();
        cx.spawn(async move |this, cx| {
            this.update(cx, |shell, cx| {
                if let Some(form) = shell.new_workstream.as_mut() {
                    form.step = Some(Step::Start);
                }
                cx.notify();
            })
            .ok();
            // Once Droid's daemon has started the lead, the workstream exists
            // (Factory's sidebar shows it from then on, R:861375): a failure
            // after that says where to find it, not to start it again.
            let mut started = false;
            let made: anyhow::Result<()> = async {
                let mut launch = serde_json::json!({
                    "cwd": folder.path,
                    "title": title,
                    "config": config,
                    "symbol": symbol,
                });
                if let Some(worktree) = worktree {
                    launch["worktree"] = worktree;
                }
                let lead = engine.client().call(methods::LAUNCH_DROID_WORKSTREAM, launch).await?;
                started = true;
                let session = lead["sessionId"].as_str().unwrap_or_default().to_owned();
                let cwd = lead["cwd"].as_str().unwrap_or(&folder.path).to_owned();
                let mut config = config;
                if let (Some(config), Some(level)) = (
                    config.as_mut(),
                    lead["autonomyLevel"].as_str().and_then(zeron_proto::droid_session::Autonomy::from_wire),
                ) {
                    config.model_options.insert(
                        zeron_proto::droid_session::AUTONOMY_OPTION.into(),
                        serde_json::json!(level.wire()),
                    );
                    config.access = level.access();
                }
                let mut create = serde_json::json!({
                    "op": "createChat",
                    "chatId": chat_id,
                    "spaceId": folder.space_id,
                    "config": config,
                    "cwd": cwd,
                });
                if let Some(branch) = lead["branch"].as_str() {
                    create["branch"] = serde_json::json!(branch);
                }
                engine.client().call(methods::MUTATE, create).await?;
                engine
                    .client()
                    .call(
                        methods::BIND_DROID_SESSION,
                        serde_json::json!({ "chatId": chat_id, "sessionId": session, "cwd": cwd }),
                    )
                    .await?;
                engine
                    .client()
                    .call(
                        methods::MUTATE,
                        serde_json::json!({ "op": "renameChat", "chatId": chat_id, "title": title }),
                    )
                    .await?;
                Ok(())
            }
            .await;
            this.update(cx, |shell, cx| {
                match made {
                    Ok(()) => {
                        shell.new_workstream = None;
                        shell.open_chat(chat_id, cx);
                    }
                    Err(error) if started => {
                        if let Some(form) = shell.new_workstream.as_mut() {
                            form.step = None;
                            form.error = Some(
                                format!(
                                    "The workstream started, but its chat could not open ({error}). Open it from Workstreams in the sidebar."
                                )
                                .into(),
                            );
                        }
                        if let Some(read) = shell.read_workstreams(cx) {
                            read.detach();
                        }
                    }
                    Err(error) => {
                        if let Some(form) = shell.new_workstream.as_mut() {
                            form.step = None;
                            let text = error.to_string();
                            form.error = Some(if text.is_empty() {
                                "The workstream could not start.".into()
                            } else {
                                text.into()
                            });
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn new_workstream_overlay(
        &self,
        viewport: gpui::Size<Pixels>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let form = self.new_workstream.as_ref()?;
        // A pending branch switch asks in the form's place (R:1057100-1057110).
        if let Some(pending) = form.branch.pending.clone() {
            let dialog = self.workstream_switch_dialog(&pending, cx);
            return Some(popover::modal("new-workstream-overlay", viewport, dialog.into_any_element()));
        }
        let theme = Theme::of(cx).for_popup();
        let name = form.name.read(cx).text().to_string();
        let named = !name.trim().is_empty();
        let starting = form.step.is_some();
        let startable = named
            && !starting
            && !form.checking
            && form.folder_error.is_none()
            && !form.branch.switching
            && form.branch.choice.refusal().is_none();
        let folder = form.folders.get(form.folder).cloned();
        let label = |text: &'static str| {
            div()
                .text_size(crate::typography::ui_rems(12.0))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text_muted)
                .child(text)
        };
        let field = |active: bool| {
            div()
                .h(px(36.0))
                .px(px(10.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .rounded(px(8.0))
                .border_1()
                .border_color(if active { theme.accent.opacity(0.6) } else { theme.border })
                .bg(theme.input_glass_bg())
                .text_size(crate::typography::ui_rems(13.0))
        };
        let mut folders = div().flex().flex_col().gap(px(2.0));
        if form.folders_open {
            for (ix, f) in form.folders.iter().enumerate() {
                folders = folders.child(
                    div()
                        .id(("new-workstream-folder", ix))
                        .h(px(30.0))
                        .px(px(10.0))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .rounded(px(6.0))
                        .cursor_pointer()
                        .text_size(crate::typography::ui_rems(12.5))
                        .when(ix == form.folder, |el| el.bg(theme.glass_hover()))
                        .hover(|el| el.bg(theme.glass_hover()))
                        .on_click(cx.listener(move |this, _, _, cx| this.pick_workstream_folder(ix, cx)))
                        .child(div().flex_none().child(SharedString::from(f.name.clone())))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_color(theme.text_muted)
                                .child(SharedString::from(f.path.clone())),
                        ),
                );
            }
        }
        let steps = form.step.map(|current| {
            div().flex().flex_col().gap(px(6.0)).children([Step::Connect, Step::Start].into_iter().map(|step| {
                let done = current == Step::Start && step == Step::Connect;
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(if step == current { theme.text } else { theme.text_muted })
                    .child(if done {
                        icon(icons::CHECK).size(px(12.0)).text_color(theme.success).into_any_element()
                    } else if step == current {
                        crate::loaders::ring_spinner("new-workstream-step", 12.0, theme.accent).into_any_element()
                    } else {
                        div().size(px(12.0)).into_any_element()
                    })
                    .child(step.label())
            }))
        });
        let card = popover::popover_card(&theme)
            .id("new-workstream")
            .w(px(560.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(label("Beta").text_color(theme.accent))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(16.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child(words::NEW),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(label("Workstream name *"))
                    .child(
                        field(true)
                            .child(
                                div()
                                    .id("new-workstream-symbol")
                                    .flex_none()
                                    .role(gpui::Role::Button)
                                    .aria_label(SharedString::from(symbols::trigger_label(Some(form.symbol))))
                                    .size(px(22.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .rounded(px(4.0))
                                    .cursor_pointer()
                                    .when(form.symbols_open, |el| el.bg(theme.glass_hover()))
                                    .hover(|el| el.bg(theme.glass_hover()))
                                    .tooltip(crate::settings::widgets::text_tooltip(symbols::LABEL))
                                    .when(!starting, |el| {
                                        el.on_click(cx.listener(|this, _, _, cx| {
                                            if let Some(form) = this.new_workstream.as_mut() {
                                                form.symbols_open = !form.symbols_open;
                                            }
                                            cx.notify();
                                        }))
                                    })
                                    .child(
                                        icon(symbols::of(Some(form.symbol)).glyph)
                                            .size(px(14.0))
                                            .text_color(theme.text_muted),
                                    ),
                            )
                            .child(div().flex_1().min_w_0().cursor_text().child(form.name.clone()))
                            .child(
                                div()
                                    .flex_none()
                                    .text_size(crate::typography::ui_rems(11.0))
                                    .text_color(theme.text_muted)
                                    .child(SharedString::from(format!("{}/{MAX_NAME}", name.chars().count()))),
                            ),
                    )
                    .when(form.symbols_open, |el| {
                        el.child(super::workstream_symbol::symbol_grid(
                            Some(form.symbol),
                            &theme,
                            |ix| ("new-workstream-symbol-choice", ix).into(),
                            |value, cell| {
                                cell.on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(form) = this.new_workstream.as_mut() {
                                        form.symbol = value;
                                        form.symbols_open = false;
                                    }
                                    cx.notify();
                                }))
                            },
                        ))
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(label("Working directory"))
                    .child(
                        field(form.folders_open)
                            .id("new-workstream-folder-field")
                            .cursor_pointer()
                            // Disabled while Droid's daemon checks it (R:1056730).
                            .when(form.checking, |el| el.opacity(0.5))
                            .when(!starting && !form.checking, |el| {
                                el.on_click(cx.listener(|this, _, _, cx| {
                                    if let Some(form) = this.new_workstream.as_mut() {
                                        form.folders_open = !form.folders_open;
                                    }
                                    cx.notify();
                                }))
                            })
                            .child(icon(icons::FOLDER).size(px(14.0)).text_color(theme.text_muted))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .child(SharedString::from(folder.as_ref().map(|f| f.path.clone()).unwrap_or_default())),
                            )
                            .child(icon(icons::ALT_ARROW_DOWN).size(px(12.0)).text_color(theme.text_muted)),
                    )
                    .child(folders)
                    // Its error, else "Checking the folder…" (R:1056744-1056750).
                    .children(match (&form.folder_error, form.checking) {
                        (Some(error), _) => Some(
                            div()
                                .whitespace_normal()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.danger)
                                .child(error.clone()),
                        ),
                        (None, true) => Some(
                            div()
                                .text_size(crate::typography::ui_rems(12.0))
                                .text_color(theme.text_muted)
                                .child(CHECKING_FOLDER),
                        ),
                        (None, false) => None,
                    }),
            )
            .children(self.render_workstream_branch(&name, starting, &theme, cx))
            .children(steps)
            .children(form.error.clone().map(|error| {
                div()
                    .whitespace_normal()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.danger)
                    .child(error)
            }))
            .child(
                div()
                    .pt(px(4.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .text_size(crate::typography::ui_rems(11.5))
                            .text_color(theme.text_muted)
                            .child("↵ to start"),
                    )
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "new-workstream-cancel")
                            .id("new-workstream-cancel")
                            .when(starting, |el| el.opacity(0.5))
                            .on_click(cx.listener(|this, _, _, cx| this.close_new_workstream(cx))),
                    )
                    .child(
                        popover::btn_primary(&theme, "Start")
                            .id("new-workstream-start")
                            .when(!startable, |el| el.opacity(0.5))
                            .when(startable, |el| {
                                el.on_click(cx.listener(|this, _, _, cx| this.start_new_workstream(cx)))
                            }),
                    ),
            )
            .on_key_down(cx.listener(|this, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    this.close_new_workstream(cx);
                    window.prevent_default();
                    cx.stop_propagation();
                }
            }))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.close_new_workstream(cx)));
        Some(popover::modal("new-workstream-overlay", viewport, card.into_any_element()))
    }
}
