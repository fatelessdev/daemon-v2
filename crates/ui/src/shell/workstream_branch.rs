//! New Workstream's branch field (`mission-branch-selector`, R:552040): the
//! folder's branches with a search, "Create branch", and "Run in a worktree"
//! with its settings. Without a worktree a pick switches the folder's real
//! checkout through Droid's daemon, warning about sessions running there and
//! asking what to do with uncommitted changes (`N`, R:844510); with one it only
//! chooses what the worktree is cut from. Rules in
//! [`crate::harness::branch_choice`].
use super::*;
use crate::harness::branch_choice::{self as choice, BranchMode, Choice, Lifecycle};

/// A switch waiting on the person.
#[derive(Debug, Clone)]
pub(super) struct PendingSwitch {
    branch: String,
    create: bool,
    /// Sessions running in the folder (`activeSessionsWarningProps`).
    sessions: usize,
    /// Uncommitted changes in the way (`branchSwitchResolutionProps`).
    changes: Option<String>,
}

/// A setup profile as the picker lists it.
#[derive(Debug, Clone)]
struct Profile {
    id: String,
    name: String,
    /// It runs a setup script: Droid gets longer to cut the worktree (`aGd`).
    script: bool,
    /// Its "Droid prompt", given the lead once the worktree is cut (R:861393).
    initial_prompt: String,
}

pub(super) struct BranchField {
    pub(super) choice: Choice,
    branches: Vec<String>,
    loading: bool,
    open: bool,
    search: Entity<ComposerInput>,
    /// The new branch's name, while "Create branch" is open.
    create: Option<Entity<ComposerInput>>,
    /// `isSwitching`: Start waits for it (`branchSwitchInProgress`).
    pub(super) switching: bool,
    pub(super) pending: Option<PendingSwitch>,
    pub(super) error: Option<SharedString>,
    profiles: Vec<Profile>,
    profiles_loading: bool,
    _search: Subscription,
    _read: Option<Task<()>>,
}

impl BranchField {
    /// Start's worktree fields, with what the chosen setup profile adds
    /// (`prepareSubmit`, R:849440-849456).
    pub(super) fn launch_fields(&self, title: &str) -> Option<serde_json::Value> {
        let mut fields = self.choice.launch_fields(title)?;
        let profile = self.choice.profile.as_ref().and_then(|id| self.profiles.iter().find(|p| &p.id == id));
        if let Some(profile) = profile {
            fields["setupScript"] = serde_json::json!(profile.script);
            if !profile.initial_prompt.is_empty() {
                fields["initialPrompt"] = serde_json::json!(profile.initial_prompt);
            }
        }
        Some(fields)
    }

    pub(super) fn new(cx: &mut Context<Shell>) -> Self {
        let search = cx.new(|cx| {
            ComposerInput::new("Search", cx)
                .with_text_metrics(12.5, 17.0)
                .with_single_line()
                .with_accessibility_role(gpui::Role::TextInput)
        });
        let subscription = cx.subscribe(&search, |_, _, _: &ComposerInputEvent, cx| cx.notify());
        Self {
            choice: Choice::default(),
            branches: Vec::new(),
            loading: false,
            open: false,
            search,
            create: None,
            switching: false,
            pending: None,
            error: None,
            profiles: Vec::new(),
            profiles_loading: false,
            _search: subscription,
            _read: None,
        }
    }
}

/// `DroidDaemonCall`: one call to Droid's daemon.
async fn daemon(engine: &crate::state::EngineHandle, method: &str, params: serde_json::Value) -> anyhow::Result<serde_json::Value> {
    let answer = engine
        .client()
        .call(methods::DROID_DAEMON_CALL, serde_json::json!({ "method": method, "params": params }))
        .await?;
    Ok(answer)
}

impl Shell {
    fn workstream_folder_path(&self) -> Option<String> {
        let form = self.new_workstream.as_ref()?;
        form.chosen().map(|f| f.path.clone())
    }

    /// The chosen folder's branches and its setup profiles.
    pub(super) fn read_workstream_branches(&mut self, cx: &mut Context<Self>) {
        let Some(path) = self.workstream_folder_path() else {
            return;
        };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let Some(form) = self.new_workstream.as_mut() else {
            return;
        };
        let field = &mut form.branch;
        field.loading = true;
        field.profiles_loading = true;
        field.error = None;
        field._read = Some(cx.spawn(async move |this, cx| {
            let params = serde_json::json!({ "cwd": path });
            let (branches, profiles) = futures::join!(
                daemon(&engine, "daemon.list_git_branches", params.clone()),
                daemon(&engine, "daemon.list_worktree_setup_profiles", params),
            );
            this.update(cx, |shell, cx| {
                let Some(form) = shell.new_workstream.as_mut() else {
                    return;
                };
                if form.chosen().map(|f| f.path.as_str()) != Some(path.as_str()) {
                    return;
                }
                let field = &mut form.branch;
                field.loading = false;
                field.profiles_loading = false;
                if let Ok(value) = &branches {
                    let listing = choice::listing(value);
                    field.branches = listing.branches;
                    field.choice.current = listing.current;
                }
                if let Ok(value) = &profiles {
                    field.profiles = value["profiles"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|p| {
                            Some(Profile {
                                id: p["id"].as_str()?.to_owned(),
                                name: p["name"].as_str()?.to_owned(),
                                script: p["script"].as_str().is_some_and(|s| !s.trim().is_empty()),
                                initial_prompt: p["initialPrompt"].as_str().unwrap_or_default().trim().to_owned(),
                            })
                        })
                        .collect();
                    // `lastUsedProfileId` picks for the person, when it still exists.
                    field.choice.profile = value["lastUsedProfileId"]
                        .as_str()
                        .filter(|id| field.profiles.iter().any(|p| p.id == *id))
                        .map(str::to_owned);
                }
                cx.notify();
            })
            .ok();
        }));
    }

    /// Sessions running in the folder (`countActiveSessionsForCwd`).
    fn active_sessions_in(&self, path: &str, cx: &App) -> usize {
        let norm = |p: &str| p.trim_end_matches(['/', '\\']).replace('\\', "/").to_lowercase();
        let path = norm(path);
        let state = self.state.read(cx);
        let now = Utc::now();
        // Every chat, workstream leads too: the sidebar's own list leaves them out.
        state
            .visible_chats()
            .filter(|chat| {
                chat.cwd.as_deref().map(norm).as_deref() == Some(path.as_str())
                    && matches!(
                        state.display_status_for(chat, now),
                        zeron_proto::ChatIndicator::Working | zeron_proto::ChatIndicator::AwaitingInput
                    )
            })
            .count()
    }

    /// A branch from the list: chosen for a worktree, else switched to.
    fn pick_workstream_branch(&mut self, branch: String, cx: &mut Context<Self>) {
        let Some(form) = self.new_workstream.as_mut() else {
            return;
        };
        form.branch.open = false;
        if form.branch.choice.worktree {
            form.branch.choice.base = Some(branch);
            form.branch.choice.new_branch = None;
            cx.notify();
            return;
        }
        if form.branch.choice.current.as_deref() != Some(branch.as_str()) {
            self.switch_workstream_branch(branch, false, None, false, cx);
        }
        cx.notify();
    }

    /// "Create branch": named for the worktree, else made and switched to.
    fn create_workstream_branch(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.new_workstream.as_mut() else {
            return;
        };
        let Some(input) = form.branch.create.clone() else {
            return;
        };
        let name = input.read(cx).text().trim().to_owned();
        if name.is_empty() {
            return;
        }
        form.branch.create = None;
        form.branch.open = false;
        if form.branch.choice.worktree {
            form.branch.choice.new_branch = Some(name);
            form.branch.choice.mode = BranchMode::Copy;
            cx.notify();
            return;
        }
        self.switch_workstream_branch(name, true, None, false, cx);
    }

    /// `N` (R:844510): warn about running sessions first, then ask Droid's
    /// daemon to switch; uncommitted changes in the way come back as a question.
    fn switch_workstream_branch(
        &mut self,
        branch: String,
        create: bool,
        resolution: Option<&'static str>,
        skip_check: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(path) = self.workstream_folder_path() else {
            return;
        };
        let sessions = if skip_check { 0 } else { self.active_sessions_in(&path, cx) };
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        let Some(form) = self.new_workstream.as_mut() else {
            return;
        };
        let field = &mut form.branch;
        field.error = None;
        if sessions > 0 {
            field.pending = Some(PendingSwitch { branch, create, sessions, changes: None });
            cx.notify();
            return;
        }
        field.pending = None;
        field.switching = true;
        cx.notify();
        let mut params = serde_json::json!({ "cwd": path, "branch": branch });
        if create {
            params["create"] = serde_json::json!(true);
        }
        if let Some(resolution) = resolution {
            params["resolution"] = serde_json::json!(resolution);
        }
        cx.spawn(async move |this, cx| {
            let answer = daemon(&engine, "daemon.checkout_git_branch", params).await;
            this.update(cx, |shell, cx| {
                let Some(form) = shell.new_workstream.as_mut() else {
                    return;
                };
                let field = &mut form.branch;
                field.switching = false;
                match answer {
                    Ok(value) if value["status"] == "needs_resolution" => {
                        field.pending = Some(PendingSwitch {
                            branch,
                            create,
                            sessions: 0,
                            changes: Some(choice::change_counts(
                                value["changedFiles"].as_u64().unwrap_or_default(),
                                value["untrackedFiles"].as_u64().unwrap_or_default(),
                            )),
                        });
                    }
                    Ok(value) => {
                        field.choice.current = value["currentBranch"].as_str().map(str::to_owned);
                        shell.read_workstream_branches(cx);
                    }
                    Err(error) => field.error = Some(choice::failure_message(&error.to_string()).into()),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Going on from a pending switch: past the sessions warning, or with
    /// the chosen way of handling the changes.
    fn continue_workstream_switch(&mut self, resolution: Option<&'static str>, cx: &mut Context<Self>) {
        let Some(pending) = self.new_workstream.as_mut().and_then(|f| f.branch.pending.take()) else {
            return;
        };
        self.switch_workstream_branch(pending.branch, pending.create, resolution, true, cx);
    }

    /// The dialog for a pending switch, drawn in the form's place.
    pub(super) fn workstream_switch_dialog(&self, pending: &PendingSwitch, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        let theme = Theme::of(cx).for_popup();
        let (title, body) = match &pending.changes {
            Some(counts) => (
                "Uncommitted changes on current branch",
                format!("{counts}. Please choose how to handle them before switching to {}.", pending.branch),
            ),
            None => (
                "Active sessions in this project",
                format!("{} Would you like to continue?", choice::sessions_warning(pending.sessions, &pending.branch)),
            ),
        };
        let cancel = popover::btn_ghost(&theme, "Cancel", "workstream-switch-cancel")
            .id("workstream-switch-cancel")
            .on_click(cx.listener(|this, _, _, cx| {
                if let Some(form) = this.new_workstream.as_mut() {
                    form.branch.pending = None;
                }
                cx.notify();
            }));
        let mut actions = div().flex().justify_end().gap(px(8.0)).child(cancel);
        if pending.changes.is_some() {
            actions = actions
                .child(
                    popover::btn_ghost(&theme, "Commit as WIP", "workstream-switch-commit")
                        .id("workstream-switch-commit")
                        .on_click(cx.listener(|this, _, _, cx| this.continue_workstream_switch(Some("commit"), cx))),
                )
                .child(
                    popover::btn_primary(&theme, "Stash changes")
                        .id("workstream-switch-stash")
                        .on_click(cx.listener(|this, _, _, cx| this.continue_workstream_switch(Some("stash"), cx))),
                );
        } else {
            actions = actions.child(
                popover::btn_primary(&theme, "Continue")
                    .id("workstream-switch-continue")
                    .on_click(cx.listener(|this, _, _, cx| this.continue_workstream_switch(None, cx))),
            );
        }
        popover::popover_card(&theme)
            .id("workstream-switch")
            .w(px(440.0))
            .p(px(20.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .text_size(crate::typography::ui_rems(14.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(
                div()
                    .whitespace_normal()
                    .text_size(crate::typography::ui_rems(12.5))
                    .text_color(theme.text_muted)
                    .child(SharedString::from(body)),
            )
            .child(actions)
    }

    /// The field: its trigger, its note, and the list while open.
    pub(super) fn render_workstream_branch(
        &self,
        title: &str,
        starting: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Div> {
        let form = self.new_workstream.as_ref()?;
        let folder = form.chosen()?;
        let field = &form.branch;
        let c = &field.choice;
        let row_text = |text: SharedString, color: gpui::Hsla| {
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(crate::typography::ui_rems(12.5))
                .text_color(color)
                .child(text)
        };
        let usable = folder.git && !starting && !field.switching;
        let trigger = div()
            .id("new-workstream-branch")
            .role(gpui::Role::Button)
            .aria_label("Branch")
            .h(px(36.0))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(if field.open { theme.accent.opacity(0.6) } else { theme.border })
            .bg(theme.input_glass_bg())
            .text_size(crate::typography::ui_rems(13.0))
            .when(!usable, |el| el.opacity(0.5))
            .when(usable, |el| {
                el.cursor_pointer().on_click(cx.listener(|this, _, _, cx| {
                    if let Some(form) = this.new_workstream.as_mut() {
                        form.branch.open = !form.branch.open;
                    }
                    cx.notify();
                }))
            })
            .child(
                icon(if c.worktree { icons::WORKTREE } else { icons::GIT_BRANCH })
                    .size(px(14.0))
                    .text_color(theme.text_muted),
            )
            .child(div().flex_1().min_w_0().truncate().child(SharedString::from(c.label().unwrap_or("Branch").to_owned())))
            .when(c.worktree, |el| {
                el.child(
                    div()
                        .flex_none()
                        .text_size(crate::typography::ui_rems(11.5))
                        .text_color(theme.text_muted)
                        .child("worktree"),
                )
            })
            .when(field.switching, |el| el.child(crate::loaders::ring_spinner("new-workstream-branch-switching", 12.0, theme.accent)))
            .child(icon(icons::ALT_ARROW_DOWN).size(px(12.0)).text_color(theme.text_muted));

        let mut list = div().flex().flex_col().gap(px(2.0));
        if field.open {
            let search = field.search.read(cx).text().to_owned();
            list = list.child(
                div()
                    .h(px(30.0))
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(icon(icons::MAGNIFER).size(px(13.0)).text_color(theme.text_muted))
                    .child(div().flex_1().min_w_0().cursor_text().child(field.search.clone())),
            );
            let matches = choice::filtered(&field.branches, &search);
            let mut rows = div().id("new-workstream-branches").max_h(px(180.0)).overflow_y_scroll().flex().flex_col().gap(px(2.0));
            let chosen = c.label().map(str::to_owned);
            for (ix, branch) in matches.iter().enumerate() {
                let name = (*branch).to_owned();
                let lit = chosen.as_deref() == Some(*branch);
                rows = rows.child(
                    div()
                        .id(("new-workstream-branch-row", ix))
                        .h(px(30.0))
                        .px(px(10.0))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .rounded(px(6.0))
                        .cursor_pointer()
                        .hover(|el| el.bg(theme.glass_hover()))
                        .on_click(cx.listener(move |this, _, _, cx| this.pick_workstream_branch(name.clone(), cx)))
                        .child(row_text(SharedString::from((*branch).to_owned()), theme.text))
                        .when(lit, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted))),
                );
            }
            if matches.is_empty() && !field.loading {
                rows = rows.child(
                    div()
                        .px(px(10.0))
                        .py(px(6.0))
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .child("No branches match your search"),
                );
            }
            list = list.child(rows);
            list = list.child(self.render_workstream_create_branch(theme, cx));
            list = list.child(self.render_workstream_worktree_toggle(theme, cx));
            if c.worktree {
                list = list.child(self.render_workstream_worktree_settings(theme, cx));
            }
        }
        let note = c.location_note(&folder.path, title);
        let refusal = c.refusal();
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(
                    div()
                        .text_size(crate::typography::ui_rems(12.0))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(theme.text_muted)
                        .child("Branch"),
                )
                .child(trigger)
                .child(list)
                .child(
                    div()
                        .whitespace_normal()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .child(SharedString::from(note)),
                )
                .children(field.error.clone().or(refusal.map(SharedString::from)).map(|error| {
                    div()
                        .whitespace_normal()
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.danger)
                        .child(error)
                })),
        )
    }

    /// "Create branch", as a row until it's chosen, then a name to enter.
    fn render_workstream_create_branch(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let field = &self.new_workstream.as_ref().expect("the form is open").branch;
        let Some(input) = &field.create else {
            return div()
                .id("new-workstream-create-branch")
                .h(px(30.0))
                .px(px(10.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.5))
                .hover(|el| el.bg(theme.glass_hover()))
                .on_click(cx.listener(|this, _, window, cx| {
                    let input = cx.new(|cx| {
                        ComposerInput::new("new-branch-name", cx)
                            .with_text_metrics(12.5, 17.0)
                            .with_single_line()
                            .with_accessibility_role(gpui::Role::TextInput)
                    });
                    window.focus(&input.focus_handle(cx), cx);
                    cx.subscribe(&input, |this: &mut Shell, _, event, cx| match event {
                        ComposerInputEvent::Submitted => this.create_workstream_branch(cx),
                        _ => cx.notify(),
                    })
                    .detach();
                    if let Some(form) = this.new_workstream.as_mut() {
                        form.branch.create = Some(input);
                    }
                    cx.notify();
                }))
                .child(icon(icons::PLUS).size(px(13.0)).text_color(theme.text_muted))
                .child("Create branch")
                .into_any_element();
        };
        let base = field.choice.label().map(str::to_owned);
        let mut card = div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .px(px(10.0))
            .py(px(6.0))
            .text_size(crate::typography::ui_rems(12.0))
            .text_color(theme.text_muted)
            .child(match base {
                Some(base) => SharedString::from(format!("Base branch: {base}")),
                None => SharedString::from("Base branch: Current commit (detached HEAD)"),
            });
        if field.choice.worktree {
            card = card.child(
                div()
                    .whitespace_normal()
                    .child("The branch is created in the new worktree when the session starts. Your current checkout stays on its branch."),
            );
        }
        card.child(
            div()
                .h(px(32.0))
                .px(px(10.0))
                .flex()
                .items_center()
                .rounded(px(8.0))
                .border_1()
                .border_color(theme.border)
                .bg(theme.input_glass_bg())
                .cursor_text()
                .child(input.clone()),
        )
        .child(
            div()
                .flex()
                .justify_end()
                .gap(px(8.0))
                .child(
                    popover::btn_ghost(theme, "Cancel", "new-workstream-create-cancel")
                        .id("new-workstream-create-cancel")
                        .on_click(cx.listener(|this, _, _, cx| {
                            if let Some(form) = this.new_workstream.as_mut() {
                                form.branch.create = None;
                            }
                            cx.notify();
                        })),
                )
                .child(
                    popover::btn_primary(theme, "Create")
                        .id("new-workstream-create-confirm")
                        .on_click(cx.listener(|this, _, _, cx| this.create_workstream_branch(cx))),
                ),
        )
        .into_any_element()
    }

    /// "Run in a worktree": a change starts the pick over (`j`, R:849289).
    fn render_workstream_worktree_toggle(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let on = self.new_workstream.as_ref().is_some_and(|f| f.branch.choice.worktree);
        div()
            .id("new-workstream-worktree")
            .h(px(30.0))
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .text_size(crate::typography::ui_rems(12.5))
            .hover(|el| el.bg(theme.glass_hover()))
            .on_click(cx.listener(move |this, _, _, cx| {
                if let Some(form) = this.new_workstream.as_mut() {
                    form.branch.choice.set_worktree(!on);
                    form.branch.pending = None;
                }
                cx.notify();
            }))
            .child(icon(icons::WORKTREE).size(px(13.0)).text_color(theme.text_muted))
            .child(div().flex_1().child("Run in a worktree"))
            .when(on, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted)))
            .into_any_element()
    }

    /// "Worktree settings" (`xAo`, R:552330): the branch's use, the lifecycle
    /// and the setup profile.
    fn render_workstream_worktree_settings(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let field = &self.new_workstream.as_ref().expect("the form is open").branch;
        let heading = |text: &'static str| {
            div()
                .px(px(10.0))
                .pt(px(6.0))
                .text_size(crate::typography::ui_rems(11.5))
                .font_weight(gpui::FontWeight::MEDIUM)
                .text_color(theme.text_muted)
                .child(text)
        };
        let option = |id: SharedString, lit: bool, label: SharedString| {
            div()
                .id(id)
                .h(px(28.0))
                .px(px(10.0))
                .flex()
                .items_center()
                .gap(px(8.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.5))
                .hover(|el| el.bg(theme.glass_hover()))
                .child(div().flex_1().min_w_0().truncate().child(label))
                .when(lit, |el| el.child(icon(icons::CHECK).size(px(12.0)).text_color(theme.text_muted)))
        };
        let mut panel = div().flex().flex_col().gap(px(2.0)).child(heading("Worktree branch"));
        for mode in BranchMode::ALL {
            panel = panel.child(
                option(format!("new-workstream-mode-{mode:?}").into(), field.choice.mode == mode, mode.label().into())
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(form) = this.new_workstream.as_mut() {
                            form.branch.choice.mode = mode;
                        }
                        cx.notify();
                    })),
            );
        }
        panel = panel.child(heading("Lifecycle"));
        for lifecycle in Lifecycle::ALL {
            panel = panel.child(
                option(
                    format!("new-workstream-lifecycle-{lifecycle:?}").into(),
                    field.choice.lifecycle == lifecycle,
                    lifecycle.label().into(),
                )
                .tooltip(crate::settings::widgets::text_tooltip(lifecycle.tooltip()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(form) = this.new_workstream.as_mut() {
                        form.branch.choice.lifecycle = lifecycle;
                    }
                    cx.notify();
                })),
            );
        }
        panel = panel.child(heading("Setup profile"));
        if field.profiles_loading {
            panel = panel.child(option("new-workstream-profiles-loading".into(), false, "Loading profiles…".into()));
        } else {
            panel = panel.child(
                option("new-workstream-profile-none".into(), field.choice.profile.is_none(), "Start without setup profile".into())
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(form) = this.new_workstream.as_mut() {
                            form.branch.choice.profile = None;
                        }
                        cx.notify();
                    })),
            );
            for profile in &field.profiles {
                let id = profile.id.clone();
                panel = panel.child(
                    option(
                        format!("new-workstream-profile-{}", profile.id).into(),
                        field.choice.profile.as_deref() == Some(profile.id.as_str()),
                        profile.name.clone().into(),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(form) = this.new_workstream.as_mut() {
                            form.branch.choice.profile = Some(id.clone());
                        }
                        cx.notify();
                    })),
                );
            }
        }
        panel = panel.child(
            option("new-workstream-worktree-setup".into(), false, "Worktree Setup Settings".into()).on_click(cx.listener(
                |this, _, _, cx| {
                    this.new_workstream = None;
                    this.open_settings(SettingsSection::Worktrees, cx);
                },
            )),
        );
        panel.into_any_element()
    }
}
