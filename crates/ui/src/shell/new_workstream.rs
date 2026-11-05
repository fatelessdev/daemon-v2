//! The New Workstream form (rank 39, brief §3), as the Factory desktop app's
//! (`newMissionDialog`, I:1733-1790, 16308-16316; shot `13`): the
//! workstream's name (required, 120 characters at most), its working
//! directory, and whether it runs in a worktree, with Factory's note saying
//! where the orchestrator starts. No machine choice: other machines are
//! Factory computers (rank 47). Start (or ↵) makes the lead's chat, in a new
//! worktree cut on `droid/<title>` when asked, and opens it; the lead's
//! Droid session starts with its first message (Factory starts it at once,
//! deviation 54). The steps show where the composer goes while it starts.
use super::*;
use crate::harness::workstreams as words;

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
struct Folder {
    space_id: String,
    name: String,
    path: String,
    git: bool,
}

pub(super) struct NewWorkstreamForm {
    name: Entity<ComposerInput>,
    folders: Vec<Folder>,
    folder: usize,
    folders_open: bool,
    worktree: bool,
    /// The branch a worktree is cut from (the folder's default), once read.
    base: Option<String>,
    step: Option<Step>,
    error: Option<SharedString>,
    _events: Subscription,
    _base: Option<Task<()>>,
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
        self.new_workstream = Some(NewWorkstreamForm {
            name,
            folders,
            folder,
            folders_open: false,
            worktree: false,
            base: None,
            step: None,
            error: None,
            _events: events,
            _base: None,
        });
        self.read_workstream_base(cx);
        cx.notify();
    }

    fn close_new_workstream(&mut self, cx: &mut Context<Self>) {
        if self.new_workstream.as_ref().is_some_and(|f| f.step.is_some()) {
            return;
        }
        self.new_workstream = None;
        cx.notify();
    }

    /// The chosen folder's default branch, which a worktree is cut from.
    fn read_workstream_base(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.new_workstream.as_mut() else {
            return;
        };
        form.base = None;
        let Some(folder) = form.folders.get(form.folder).filter(|f| f.git).cloned() else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let task = cx.spawn(async move |this, cx| {
            let branches = engine
                .client()
                .call(methods::LIST_BRANCHES, serde_json::json!({ "repoPath": folder.path }))
                .await
                .ok()
                .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
                .unwrap_or_default();
            let base = crate::changes::default_base_ref(&branches, None);
            this.update(cx, |shell, cx| {
                if let Some(form) = shell.new_workstream.as_mut()
                    && form.folders.get(form.folder).is_some_and(|f| f.path == folder.path)
                {
                    form.base = base;
                    cx.notify();
                }
            })
            .ok();
        });
        if let Some(form) = self.new_workstream.as_mut() {
            form._base = Some(task);
        }
    }

    fn pick_workstream_folder(&mut self, ix: usize, cx: &mut Context<Self>) {
        if let Some(form) = self.new_workstream.as_mut() {
            form.folder = ix;
            form.folders_open = false;
            if !form.folders.get(ix).is_some_and(|f| f.git) {
                form.worktree = false;
            }
        }
        self.read_workstream_base(cx);
        cx.notify();
    }

    /// Start: the lead's chat, in a new worktree when asked, then open it.
    fn start_new_workstream(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.new_workstream.as_ref().filter(|f| f.step.is_none()) else {
            return;
        };
        let title = form.name.read(cx).text().trim().to_owned();
        if title.is_empty() {
            return;
        }
        let Some(folder) = form.folders.get(form.folder).cloned() else {
            return;
        };
        let worktree = form.worktree.then(|| form.base.clone()).flatten();
        let wants_worktree = form.worktree;
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            if let Some(form) = self.new_workstream.as_mut() {
                form.error = Some("The workstream could not start.".into());
            }
            cx.notify();
            return;
        };
        if wants_worktree && worktree.is_none() {
            if let Some(form) = self.new_workstream.as_mut() {
                form.error = Some("The folder's branches couldn't be read, so no worktree can be cut yet.".into());
            }
            cx.notify();
            return;
        }
        // The lead: a Droid chat in workstream mode, on the composer's
        // current model and settings.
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
            let made: anyhow::Result<()> = async {
                let (cwd, branch) = match &worktree {
                    Some(base) => {
                        let made = engine
                            .client()
                            .call(
                                methods::CREATE_WORKTREE,
                                serde_json::json!({
                                    "repoPath": folder.path,
                                    "branch": base,
                                    "spaceId": folder.space_id,
                                    "newBranch": words::worktree_branch(&title),
                                }),
                            )
                            .await?;
                        (
                            made["path"].as_str().map(str::to_owned),
                            made["branch"].as_str().map(str::to_owned),
                        )
                    }
                    None => (None, None),
                };
                let mut create = serde_json::json!({
                    "op": "createChat",
                    "chatId": chat_id,
                    "spaceId": folder.space_id,
                    "config": config,
                });
                if let Some(cwd) = cwd {
                    create["cwd"] = serde_json::json!(cwd);
                }
                if let Some(branch) = branch {
                    create["branch"] = serde_json::json!(branch);
                }
                engine.client().call(methods::MUTATE, create).await?;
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
        let theme = Theme::of(cx).for_popup();
        let name = form.name.read(cx).text().to_string();
        let named = !name.trim().is_empty();
        let starting = form.step.is_some();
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
        let note = folder.as_ref().map(|f| {
            words::location_note(&f.path, None, form.worktree.then(|| form.base.as_deref().unwrap_or("its default branch")), &name)
        });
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
        let git = folder.as_ref().is_some_and(|f| f.git);
        let toggle = div()
            .id("new-workstream-worktree")
            .flex()
            .items_center()
            .gap(px(8.0))
            .cursor_pointer()
            .when(!git, |el| el.opacity(0.5))
            .when(git && !starting, |el| {
                el.on_click(cx.listener(|this, _, _, cx| {
                    if let Some(form) = this.new_workstream.as_mut() {
                        form.worktree = !form.worktree;
                    }
                    cx.notify();
                }))
            })
            .child(
                div()
                    .size(px(16.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(theme.border)
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(form.worktree, |el| {
                        el.bg(theme.accent).child(icon(icons::CHECK).size(px(11.0)).text_color(theme.on_accent))
                    }),
            )
            .child(
                div()
                    .text_size(crate::typography::ui_rems(13.0))
                    .child("Run in a worktree"),
            );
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
                            .child(icon(icons::USERS_GROUP_ROUNDED).size(px(14.0)).text_color(theme.text_muted))
                            .child(div().flex_1().min_w_0().cursor_text().child(form.name.clone()))
                            .child(
                                div()
                                    .flex_none()
                                    .text_size(crate::typography::ui_rems(11.0))
                                    .text_color(theme.text_muted)
                                    .child(SharedString::from(format!("{}/{MAX_NAME}", name.chars().count()))),
                            ),
                    ),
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
                            .when(!starting, |el| {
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
                    .child(folders),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(label("Branch"))
                    .child(toggle)
                    .children(note.map(|note| {
                        div()
                            .whitespace_normal()
                            .text_size(crate::typography::ui_rems(12.0))
                            .text_color(theme.text_muted)
                            .child(SharedString::from(note))
                    })),
            )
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
                            .when(!named || starting, |el| el.opacity(0.5))
                            .when(named && !starting, |el| {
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
