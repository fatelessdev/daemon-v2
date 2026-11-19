//! Settings → Worktrees, the Factory desktop app's page (`Z$o`, R:1036070):
//! where worktrees go, the ephemeral limit, a project's setup profiles and the
//! worktrees Droid's daemon manages, all through its `daemon.*` calls. Rules in
//! [`super::worktree_rules`]. It only has this computer to show (deviation 92).
use std::collections::HashSet;

use gpui::{
    AnyElement, App, AppContext, ClipboardItem, Context, Entity, EventEmitter, Focusable, InteractiveElement,
    IntoElement, ParentElement, PathPromptOptions, Render, SharedString, StatefulInteractiveElement,
    Styled, Subscription, Task, Window, div, prelude::FluentBuilder, px,
};
use serde_json::{Value, json};
use zeron_rpc::methods;

use super::worktree_rules::{self as rules, Inspection, Managed, Profile, Repo};
use crate::composer::{ComposerInput, ComposerInputEvent};
use crate::icons::{self, icon};
use crate::popover::{self, Loadable};
use crate::settings::widgets;
use crate::state::AppState;
use crate::theme::Theme;

/// What the shell does for this page.
pub enum WorktreesPageEvent {
    /// A session's row was clicked: open its chat.
    OpenChat(String),
    /// A delete archived these chats' sessions (`H`, R:1055195).
    ArchiveChats(Vec<String>),
}

/// The Add, Edit or View dialog (`akc`, R:630386).
struct ProfileEditor {
    id: Option<String>,
    read_only: bool,
    name: Entity<ComposerInput>,
    script: Entity<ComposerInput>,
    prompt: Entity<ComposerInput>,
    cleanup: Entity<ComposerInput>,
    pending: bool,
}

impl ProfileEditor {
    fn title(&self) -> &'static str {
        if self.read_only {
            "Shared worktree setup profile"
        } else if self.id.is_some() {
            "Edit worktree setup profile"
        } else {
            "Add worktree setup profile"
        }
    }
}

/// The delete confirmation (`okc`, R:629830), and what `fef` keeps for it.
struct WorktreeDelete {
    path: String,
    sessions: usize,
    /// The list's branch, until the inspection names one (`N`, R:1055155).
    branch: Option<String>,
    inspecting: bool,
    found: Option<Inspection>,
    delete_local: bool,
    delete_remote: bool,
    _inspect: Task<()>,
}

pub struct WorktreesPage {
    state: Entity<AppState>,
    defaults: Loadable<Value>,
    defaults_saving: bool,
    defaults_error: Option<String>,
    directory_select: widgets::SelectState,
    limit: Entity<ComposerInput>,
    limit_watch: Option<Subscription>,
    /// `(path, name)`: this computer's projects.
    projects: Vec<(String, String)>,
    project: Option<String>,
    project_select: widgets::SelectState,
    profiles: Loadable<Vec<Profile>>,
    profile_error: Option<String>,
    editor: Option<ProfileEditor>,
    delete_profile: Option<Profile>,
    delete_profile_pending: bool,
    managed: Loadable<Vec<Repo>>,
    delete_worktree: Option<WorktreeDelete>,
    /// Worktrees being deleted (`T4e`).
    deleting: HashSet<String>,
    scroll: widgets::PageScroll,
    _read_defaults: Option<Task<()>>,
    _read_profiles: Option<Task<()>>,
    _read_managed: Option<Task<()>>,
    _limit_events: Subscription,
}

impl EventEmitter<WorktreesPageEvent> for WorktreesPage {}

fn multiline(placeholder: &str, cx: &mut Context<WorktreesPage>) -> Entity<ComposerInput> {
    let placeholder = SharedString::from(placeholder.to_owned());
    cx.new(|cx| {
        ComposerInput::new(placeholder, cx)
            .with_text_metrics(12.0, 17.0)
            .with_accessibility_role(gpui::Role::TextInput)
    })
}

impl WorktreesPage {
    /// `preferred`: the project to open on, else the first.
    pub fn new(state: Entity<AppState>, preferred: Option<String>, cx: &mut Context<Self>) -> Self {
        let projects: Vec<(String, String, String)> = {
            let read = state.read(cx);
            let local = read.local_device_id.clone();
            read.spaces
                .iter()
                .filter(|s| local.as_deref() == Some(s.device_id.as_str()))
                .map(|s| {
                    let name = s.name.clone().unwrap_or_else(|| {
                        s.path.rsplit(['/', '\\']).find(|p| !p.is_empty()).unwrap_or(&s.path).to_owned()
                    });
                    (s.id.clone(), s.path.clone(), name)
                })
                .collect()
        };
        let project = preferred
            .and_then(|id| projects.iter().find(|p| p.0 == id))
            .or(projects.first())
            .map(|p| p.1.clone());
        let limit = cx.new(|cx| {
            ComposerInput::new("", cx)
                .with_text_metrics(12.5, 17.0)
                .with_single_line()
                .with_accessibility_role(gpui::Role::TextInput)
        });
        let limit_events = cx.subscribe(&limit, |page: &mut Self, _, event, cx| match event {
            ComposerInputEvent::Submitted => page.commit_limit(cx),
            ComposerInputEvent::Edited => cx.notify(),
            _ => {}
        });
        let mut page = Self {
            state,
            defaults: Loadable::Loading,
            defaults_saving: false,
            defaults_error: None,
            directory_select: widgets::SelectState::default(),
            limit,
            limit_watch: None,
            projects: projects.into_iter().map(|(_, path, name)| (path, name)).collect(),
            project,
            project_select: widgets::SelectState::default(),
            profiles: Loadable::Idle,
            profile_error: None,
            editor: None,
            delete_profile: None,
            delete_profile_pending: false,
            managed: Loadable::Loading,
            delete_worktree: None,
            deleting: HashSet::new(),
            scroll: widgets::PageScroll::default(),
            _read_defaults: None,
            _read_profiles: None,
            _read_managed: None,
            _limit_events: limit_events,
        };
        page.read_defaults(None, cx);
        page.read_profiles(cx);
        page.read_managed(cx);
        page
    }

    /// One of Droid's `daemon.*` calls, its answer handed to `done`.
    fn call(
        &self,
        method: &'static str,
        params: Value,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self, Result<Value, String>, &mut Context<Self>) + 'static,
    ) -> Option<Task<()>> {
        let engine = self.state.read(cx).engine().cloned()?;
        Some(cx.spawn(async move |this, cx| {
            let answer = engine
                .client()
                .call(methods::DROID_DAEMON_CALL, json!({ "method": method, "params": params }))
                .await
                .map_err(|e| e.to_string());
            this.update(cx, |page, cx| {
                done(page, answer, cx);
                cx.notify();
            })
            .ok();
        }))
    }

    /// Read the defaults, or save `patch` and read them again (`V`, R:1036117).
    fn read_defaults(&mut self, patch: Option<Value>, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else {
            return;
        };
        self.defaults_error = None;
        self.defaults_saving = patch.is_some();
        self._read_defaults = Some(cx.spawn(async move |this, cx| {
            let saved = match patch {
                Some(patch) => engine
                    .client()
                    .call(methods::UPDATE_DROID_DEFAULTS, json!({ "patch": patch }))
                    .await
                    .map(drop)
                    .map_err(|e| e.to_string()),
                None => Ok(()),
            };
            let read = engine.client().call(methods::DROID_DEFAULTS, json!({})).await.map_err(|e| e.to_string());
            this.update(cx, |page, cx| {
                page.defaults_saving = false;
                page.defaults_error = saved.err();
                match read {
                    Ok(defaults) => {
                        page.show_limit(&defaults, cx);
                        page.defaults = Loadable::Ready(defaults);
                    }
                    Err(error) if matches!(page.defaults, Loadable::Ready(_)) => page.defaults_error = Some(error),
                    Err(error) => page.defaults = Loadable::Error(error),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn saved_limit(defaults: &Value) -> u64 {
        defaults["worktreeAutoDeleteLimit"].as_u64().unwrap_or(rules::LIMIT_DEFAULT)
    }

    fn show_limit(&mut self, defaults: &Value, cx: &mut Context<Self>) {
        let saved = Self::saved_limit(defaults).to_string();
        self.limit.update(cx, |input, cx| input.set_text(saved, cx));
    }

    /// Enter or leaving the field (`commit`, `ONd`, R:797610): a valid change
    /// saves, and anything else goes back to what's saved.
    fn commit_limit(&mut self, cx: &mut Context<Self>) {
        let Loadable::Ready(defaults) = &self.defaults else {
            return;
        };
        let defaults = defaults.clone();
        let saved = Self::saved_limit(&defaults);
        // A managed setting is `disabled` on Factory's input (`jm`, R:797457),
        // so nothing typed here may save.
        let locked = rules::managed_setting(&defaults, "worktreeAutoDeleteLimit");
        match rules::valid_limit(self.limit.read(cx).text()) {
            Some(limit) if limit != saved && !locked => {
                self.read_defaults(Some(json!({ "worktreeAutoDeleteLimit": limit })), cx);
            }
            _ => self.show_limit(&defaults, cx),
        }
    }

    /// `j`, R:1035050: ask for a folder and save it.
    fn browse_directory(&mut self, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: None,
        });
        cx.spawn(async move |this, cx| {
            match chosen.await {
                Ok(Ok(Some(paths))) => {
                    if let Some(path) = paths.first() {
                        let path = path.to_string_lossy().into_owned();
                        this.update(cx, |page, cx| page.read_defaults(Some(json!({ "worktreeDirectory": path })), cx)).ok();
                    }
                }
                Ok(Err(error)) => {
                    this.update(cx, |page, cx| {
                        page.defaults_error = Some(format!("Failed to open directory picker: {error}"));
                        cx.notify();
                    })
                    .ok();
                }
                _ => {}
            }
        })
        .detach();
    }

    fn read_profiles(&mut self, cx: &mut Context<Self>) {
        let Some(cwd) = self.project.clone() else {
            self.profiles = Loadable::Idle;
            return;
        };
        if !matches!(self.profiles, Loadable::Ready(_)) {
            self.profiles = Loadable::Loading;
        }
        self._read_profiles = self.call("daemon.list_worktree_setup_profiles", json!({ "cwd": cwd }), cx, |page, answer, _| {
            page.profiles = match answer {
                Ok(list) => Loadable::Ready(rules::profiles(&list)),
                Err(error) => Loadable::Error(error),
            };
        });
    }

    fn read_managed(&mut self, cx: &mut Context<Self>) {
        self._read_managed = self.call("daemon.list_managed_worktrees", json!({}), cx, |page, answer, _| {
            page.managed = match answer {
                Ok(list) => Loadable::Ready(rules::managed_repos(&list)),
                Err(error) => Loadable::Error(error),
            };
        });
    }

    /// `J` (Add) and `Y` (Edit or View), R:1036126.
    fn open_editor(&mut self, profile: Option<Profile>, window: &mut Window, cx: &mut Context<Self>) {
        self.profile_error = None;
        let name = cx.new(|cx| {
            ComposerInput::new("e.g. Node.js install", cx)
                .with_text_metrics(12.5, 17.0)
                .with_single_line()
                .with_accessibility_role(gpui::Role::TextInput)
        });
        let script = multiline("set -euo pipefail\nnpm ci\nnpm run build", cx);
        let prompt = multiline("Review the project conventions before starting.", cx);
        let cleanup = multiline("set -euo pipefail\ndocker compose down", cx);
        for input in [&name, &script, &prompt, &cleanup] {
            cx.subscribe(input, |_: &mut Self, _, event, cx| {
                if matches!(event, ComposerInputEvent::Edited) {
                    cx.notify();
                }
            })
            .detach();
        }
        let (id, read_only) = match &profile {
            Some(profile) => {
                name.update(cx, |input, cx| input.set_text(profile.name.clone(), cx));
                script.update(cx, |input, cx| input.set_text(profile.script.clone(), cx));
                prompt.update(cx, |input, cx| input.set_text(profile.initial_prompt.clone(), cx));
                cleanup.update(cx, |input, cx| input.set_text(profile.cleanup_script.clone(), cx));
                (Some(profile.id.clone()), profile.shared)
            }
            None => (None, false),
        };
        if !read_only {
            window.focus(&name.focus_handle(cx), cx);
        }
        self.editor = Some(ProfileEditor { id, read_only, name, script, prompt, cleanup, pending: false });
        cx.notify();
    }

    fn editor_contents<'a>(editor: &ProfileEditor, cx: &'a App) -> (&'a str, [&'a str; 3]) {
        (
            editor.name.read(cx).text(),
            [editor.script.read(cx).text(), editor.prompt.read(cx).text(), editor.cleanup.read(cx).text()],
        )
    }

    /// `K`, R:1036136.
    fn save_profile(&mut self, cx: &mut Context<Self>) {
        let (Some(editor), Some(cwd)) = (&self.editor, self.project.clone()) else {
            return;
        };
        let (name, contents) = Self::editor_contents(editor, cx);
        if editor.pending || rules::save_blocker(name, contents).is_some() {
            return;
        }
        let params = rules::save_params(&cwd, editor.id.as_deref(), name, contents);
        if let Some(editor) = &mut self.editor {
            editor.pending = true;
        }
        self.profile_error = None;
        if let Some(task) = self.call("daemon.save_worktree_setup_profile", params, cx, |page, answer, cx| match answer {
            Ok(_) => {
                page.editor = None;
                page.read_profiles(cx);
            }
            Err(error) => {
                if let Some(editor) = &mut page.editor {
                    editor.pending = false;
                }
                page.profile_error = Some(error);
            }
        }) {
            task.detach();
        }
        cx.notify();
    }

    /// `te`, R:1036180.
    fn confirm_delete_profile(&mut self, cx: &mut Context<Self>) {
        let (Some(profile), Some(cwd)) = (&self.delete_profile, self.project.clone()) else {
            return;
        };
        if self.delete_profile_pending {
            return;
        }
        let params = json!({ "cwd": cwd, "profileId": profile.id });
        self.delete_profile_pending = true;
        self.profile_error = None;
        if let Some(task) = self.call("daemon.delete_worktree_setup_profile", params, cx, |page, answer, cx| {
            page.delete_profile_pending = false;
            match answer {
                Ok(_) => {
                    page.delete_profile = None;
                    page.read_profiles(cx);
                }
                Err(error) => page.profile_error = Some(error),
            }
        }) {
            task.detach();
        }
        cx.notify();
    }

    /// Delete on a row: ask, naming what would be lost (`ref`, R:1054975).
    fn open_delete_worktree(&mut self, worktree: &Managed, cx: &mut Context<Self>) {
        let path = worktree.path.clone();
        let inspect = self.call("daemon.inspect_worktree_deletion", json!({ "worktreePath": path }), cx, |page, answer, _| {
            if let Some(dialog) = &mut page.delete_worktree {
                dialog.inspecting = false;
                dialog.found = answer.ok().map(|found| rules::inspection(&found));
            }
        });
        let Some(inspect) = inspect else {
            return;
        };
        self.delete_worktree = Some(WorktreeDelete {
            path,
            sessions: worktree.sessions.len(),
            branch: worktree.branch.clone(),
            inspecting: true,
            found: None,
            // `pNe`, R:1055077.
            delete_local: false,
            delete_remote: false,
            _inspect: inspect,
        });
        cx.notify();
    }

    /// `ve`, R:1055302: the dialog closes at once and the row says Deleting….
    fn confirm_delete_worktree(&mut self, cx: &mut Context<Self>) {
        let Some(dialog) = self.delete_worktree.take_if(|d| !d.inspecting) else {
            return;
        };
        let path = dialog.path.clone();
        self.deleting.insert(path.clone());
        let params = json!({
            "worktreePath": dialog.path,
            "deleteLocalBranch": dialog.delete_local,
            "deleteRemoteBranch": dialog.delete_remote,
            "force": dialog.found.is_some(),
        });
        if let Some(task) = self.call("daemon.cleanup_worktree", params, cx, move |page, answer, cx| {
            page.deleting.remove(&path);
            match answer {
                Ok(result) => {
                    if let Some(warning) = rules::cleanup_warning(&result) {
                        crate::toast::info(cx, warning);
                    }
                    let archived = rules::archived_sessions(&result);
                    let chats: Vec<String> = page
                        .state
                        .read(cx)
                        .chats
                        .iter()
                        .filter(|c| c.harness_session_id.as_ref().is_some_and(|s| archived.contains(s)))
                        .map(|c| c.id.clone())
                        .collect();
                    if !chats.is_empty() {
                        cx.emit(WorktreesPageEvent::ArchiveChats(chats));
                    }
                }
                Err(error) => crate::toast::error(cx, format!("Failed to delete worktree: {error}")),
            }
            page.read_managed(cx);
        }) {
            task.detach();
        }
        cx.notify();
    }
}

fn caption(theme: &Theme, text: impl Into<SharedString>) -> gpui::Div {
    div()
        .text_size(crate::typography::ui_rems(12.0))
        .text_color(theme.text_muted)
        .whitespace_normal()
        .child(text.into())
}

fn small_button(theme: &Theme, id: impl Into<SharedString>, label: &str, enabled: bool) -> gpui::Stateful<gpui::Div> {
    let id: SharedString = id.into();
    widgets::text_action(theme, widgets::ActionTone::Quiet, SharedString::from(label.to_owned()))
        .id(id)
        .when(!enabled, |el| el.opacity(0.5).cursor_default())
}

/// A section with its action at the right (`Ya`).
fn titled(theme: &Theme, title: &str, description: Option<&str>, action: Option<AnyElement>, body: AnyElement) -> gpui::Div {
    div()
        .mt(px(24.0))
        .flex()
        .flex_col()
        .gap(px(8.0))
        .child(
            div()
                .flex()
                .flex_row()
                .flex_wrap()
                .items_center()
                .justify_between()
                .gap(px(12.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(widgets::section_label(theme, title.to_owned()))
                        .when_some(description, |el, d| el.child(caption(theme, d.to_owned()))),
                )
                .when_some(action, |el, action| el.child(action)),
        )
        .child(body)
}

impl WorktreesPage {
    fn render_settings(&mut self, defaults: &Value, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let default_directory = rules::default_directory(defaults);
        let custom = rules::custom_directory(defaults);
        let locked_directory = self.defaults_saving || rules::managed_setting(defaults, "worktreeDirectory");
        let locked_limit = self.defaults_saving || rules::managed_setting(defaults, "worktreeAutoDeleteLimit");
        let reach: fn(&mut Self) -> &mut widgets::SelectState = |page| &mut page.directory_select;
        let directory = widgets::select("worktree-directory", "Worktree directory", theme, reach)
            .options(
                [
                    widgets::SelectOption::new(format!("Default ({default_directory})")),
                    widgets::SelectOption::new(match &custom {
                        Some(path) => format!("Custom: {path}"),
                        None => "Custom…".to_owned(),
                    }),
                ],
                usize::from(custom.is_some()),
            )
            .width(260.0)
            .on_select(move |page: &mut Self, ix, _, cx| {
                if locked_directory {
                    return;
                }
                if ix == 0 {
                    page.read_defaults(Some(json!({ "worktreeDirectory": null })), cx);
                } else {
                    page.browse_directory(cx);
                }
            })
            .render(&self.directory_select, cx);
        let draft = self.limit.read(cx).text().to_owned();
        let limit_invalid = rules::valid_limit(&draft).is_none();
        let tooltip = [
            "Factory will delete old ephemeral worktrees to stay within this limit. Worktrees will not be removed if:",
            "• They are persistent",
            "• They have a pinned session",
            "• They have an active or recently used session",
            "• They have uncommitted changes or untracked files",
            "• They have an open pull request",
            "• They have unpublished commits, unless the related pull request was merged",
            "Automatic cleanup removes only the worktree, never its local branch.",
        ]
        .join("\n");
        let card = widgets::section_card(theme)
            .child(
                widgets::card_row(theme, true)
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(12.0))
                    .child(div().flex_1().min_w_0().child(widgets::row_title(theme, "Worktree directory")))
                    .when(custom.is_some(), |el| {
                        el.child(
                            small_button(theme, "worktree-directory-browse", "Browse…", !locked_directory)
                                .tooltip(widgets::text_tooltip("Browse for worktree directory"))
                                .on_click(cx.listener(move |page, _, _, cx| {
                                    if !locked_directory {
                                        page.browse_directory(cx);
                                    }
                                })),
                        )
                    })
                    .child(directory),
            )
            .child(
                widgets::card_row(theme, false)
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .id("worktree-limit-label")
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(6.0))
                            .tooltip(widgets::text_tooltip(tooltip))
                            .child(widgets::row_title(theme, "Ephemeral worktrees limit"))
                            .child(icon(icons::INFO_CIRCLE).size(px(13.0)).text_color(theme.text_muted)),
                    )
                    .child(
                        div()
                            .w(px(88.0))
                            .h(px(32.0))
                            .px(px(10.0))
                            .flex()
                            .items_center()
                            .rounded(px(8.0))
                            .border_1()
                            .border_color(if limit_invalid { theme.danger } else { theme.border })
                            .bg(theme.input_glass_bg())
                            .cursor_text()
                            .when(locked_limit, |el| el.opacity(0.5))
                            .child(self.limit.clone()),
                    )
                    .child(caption(theme, "worktrees")),
            );
        widgets::section(
            theme,
            "Worktree Settings",
            div()
                .flex()
                .flex_col()
                .gap(px(8.0))
                .when_some(self.defaults_error.clone(), |el, error| el.child(widgets::error_strip(theme, error)))
                .child(card),
        )
        .into_any_element()
    }

    fn render_profile(&self, profile: &Profile, theme: &Theme, pending: bool, cx: &mut Context<Self>) -> AnyElement {
        let copy = profile.clone();
        let edit = profile.clone();
        let remove = profile.clone();
        let included = [
            ("Setup script", !profile.script.is_empty()),
            ("Droid prompt", !profile.initial_prompt.is_empty()),
            ("Cleanup script", !profile.cleanup_script.is_empty()),
        ];
        div()
            .p(px(12.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .border_1()
            .border_color(widgets::row_divider(theme))
            .bg(widgets::block_fill(theme))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .flex_wrap()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .child(widgets::row_title(theme, profile.name.clone()))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .gap(px(8.0))
                            .child(
                                small_button(theme, format!("worktree-profile-copy-{}", profile.id), "Copy", !pending)
                                    .on_click(cx.listener(move |page, _, _, cx| {
                                        // `ee`, R:1036155.
                                        page.profile_error = None;
                                        cx.write_to_clipboard(ClipboardItem::new_string(rules::profile_yaml(&copy)));
                                        crate::toast::success(cx, "Copied profile to clipboard");
                                    })),
                            )
                            .when(!profile.shared, |el| {
                                el.child(
                                    small_button(theme, format!("worktree-profile-delete-{}", profile.id), "Delete", !pending)
                                        .on_click(cx.listener(move |page, _, _, cx| {
                                            page.profile_error = None;
                                            page.delete_profile = Some(remove.clone());
                                            cx.notify();
                                        })),
                                )
                            })
                            .child(
                                small_button(
                                    theme,
                                    format!("worktree-profile-edit-{}", profile.id),
                                    if profile.shared { "View" } else { "Edit" },
                                    !pending,
                                )
                                .on_click(cx.listener(move |page, _, window, cx| {
                                    page.open_editor(Some(edit.clone()), window, cx);
                                })),
                            ),
                    ),
            )
            // `skc`, R:630251.
            .child(div().flex().flex_row().flex_wrap().items_center().gap(px(12.0)).children(included.map(
                |(label, on)| {
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(if on { theme.text } else { theme.text_muted })
                        .child(icon(if on { icons::CHECK } else { icons::MINUS }).size(px(12.0)).text_color(
                            if on { theme.success } else { theme.text_muted },
                        ))
                        .child(label)
                },
            )))
            .into_any_element()
    }

    fn render_profiles(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let pending = self.delete_profile_pending || self.editor.as_ref().is_some_and(|e| e.pending);
        let selected = self.project.as_ref().and_then(|p| self.projects.iter().position(|(path, _)| path == p));
        let reach: fn(&mut Self) -> &mut widgets::SelectState = |page| &mut page.project_select;
        let paths: Vec<String> = self.projects.iter().map(|(path, _)| path.clone()).collect();
        let project = widgets::select("worktree-profile-project", "Project", theme, reach)
            .options(
                self.projects.iter().map(|(path, name)| widgets::SelectOption::new(name.clone()).detail(path.clone())),
                selected.unwrap_or(0),
            )
            .width(200.0)
            .menu_width(320.0)
            .on_select(move |page: &mut Self, ix, _, cx| {
                if let Some(path) = paths.get(ix) {
                    page.project = Some(path.clone());
                    page.profiles = Loadable::Loading;
                    page.profile_error = None;
                    page.read_profiles(cx);
                    cx.notify();
                }
            })
            .render(&self.project_select, cx);
        let can_add = self.project.is_some() && !pending;
        let action = div()
            .flex()
            .flex_row()
            .flex_wrap()
            .items_center()
            .gap(px(8.0))
            .child(project)
            .child(
                popover::btn_primary(theme, "Add profile")
                    .id("worktree-profile-add")
                    .when(!can_add, |el| el.opacity(0.5))
                    .on_click(cx.listener(move |page, _, window, cx| {
                        if can_add {
                            page.open_editor(None, window, cx);
                        }
                    })),
            )
            .into_any_element();
        let mut body = div().flex().flex_col().gap(px(12.0));
        if let Some(error) = self.profile_error.clone() {
            body = body.child(widgets::error_strip(theme, error));
        }
        match &self.profiles {
            Loadable::Idle => {
                body = body.child(caption(theme, "Choose a project directory to view its setup profiles."));
            }
            Loadable::Loading => body = body.child(caption(theme, "Loading profiles…")),
            Loadable::Error(error) => body = body.child(widgets::error_strip(theme, error.clone())),
            Loadable::Ready(profiles) => {
                let profiles = profiles.clone();
                let (shared, local): (Vec<&Profile>, Vec<&Profile>) = profiles.iter().partition(|p| p.shared);
                let shared_empty = format!("No shared profiles in {} yet for this project.", rules::SHARED_DIRECTORY);
                for (title, list, empty) in [
                    ("Local", local, "No local profiles yet for this project."),
                    ("Shared", shared, shared_empty.as_str()),
                ] {
                    let mut group = div().flex().flex_col().gap(px(8.0)).child(caption(theme, title));
                    if list.is_empty() {
                        group = group.child(caption(theme, empty.to_owned()));
                    }
                    for profile in list {
                        group = group.child(self.render_profile(profile, theme, pending, cx));
                    }
                    body = body.child(group);
                }
            }
        }
        titled(
            theme,
            "Setup profiles",
            Some("Configure how new worktrees are set up for a project."),
            Some(action),
            body.into_any_element(),
        )
        .into_any_element()
    }

    fn render_managed_row(&self, worktree: &Managed, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let deleting = self.deleting.contains(&worktree.path);
        let target = worktree.clone();
        let mut about = div().flex_1().min_w_0().flex().flex_col().gap(px(8.0));
        if let Some(name) = &worktree.project_name {
            about = about.child(caption(theme, name.clone()));
        }
        about = about.child(
            div()
                .text_size(crate::typography::ui_rems(12.5))
                .whitespace_normal()
                .child(SharedString::from(worktree.path.clone())),
        );
        if worktree.sessions.is_empty() {
            about = about.child(caption(theme, "No active sessions"));
        } else {
            let mut sessions = div().flex().flex_col().gap(px(2.0));
            for (session, title) in &worktree.sessions {
                // A session started outside Daemon has no chat to open.
                let chat = self
                    .state
                    .read(cx)
                    .chats
                    .iter()
                    .find(|c| c.harness_session_id.as_deref() == Some(session.as_str()))
                    .map(|c| c.id.clone());
                sessions = sessions.child(
                    div()
                        .id(SharedString::from(format!("worktree-session-{session}")))
                        .text_size(crate::typography::ui_rems(12.0))
                        .text_color(theme.text_muted)
                        .truncate()
                        .when_some(chat, |el, chat| {
                            el.cursor_pointer()
                                .hover(|el| el.text_color(theme.text))
                                .on_click(cx.listener(move |_, _, _, cx| {
                                    cx.emit(WorktreesPageEvent::OpenChat(chat.clone()));
                                }))
                        })
                        .child(SharedString::from(title.clone())),
                );
            }
            about = about.child(sessions);
        }
        div()
            .p(px(12.0))
            .rounded(px(Theme::CONTROL_RADIUS))
            .border_1()
            .border_color(widgets::row_divider(theme))
            .flex()
            .flex_row()
            .items_start()
            .justify_between()
            .gap(px(16.0))
            .child(about)
            .child(
                popover::btn_danger(theme, if deleting { "Deleting…" } else { "Delete" })
                    .id(SharedString::from(format!("worktree-delete-{}", worktree.path)))
                    .when(deleting, |el| el.opacity(0.5))
                    .on_click(cx.listener(move |page, _, _, cx| {
                        if !page.deleting.contains(&target.path) {
                            page.open_delete_worktree(&target, cx);
                        }
                    })),
            )
            .into_any_element()
    }

    fn render_managed(&mut self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let body: AnyElement = match &self.managed {
            Loadable::Idle | Loadable::Loading => caption(theme, "Loading…").into_any_element(),
            Loadable::Error(error) => widgets::error_strip(theme, error.clone()).into_any_element(),
            Loadable::Ready(repos) if repos.is_empty() => caption(theme, "No Factory-managed worktrees.").into_any_element(),
            Loadable::Ready(repos) => {
                let repos = repos.clone();
                let mut list = div().flex().flex_col().gap(px(20.0));
                for repo in &repos {
                    let mut block = div()
                        .flex()
                        .flex_col()
                        .gap(px(16.0))
                        .child(div().text_size(crate::typography::ui_rems(12.5)).child(SharedString::from(repo.root.clone())));
                    for (label, worktrees) in [("Ephemeral", &repo.ephemeral), ("Persistent", &repo.persistent)] {
                        if worktrees.is_empty() {
                            continue;
                        }
                        let mut group = div()
                            .flex()
                            .flex_col()
                            .gap(px(8.0))
                            .child(caption(theme, format!("{label} · {}", worktrees.len())));
                        for worktree in worktrees {
                            group = group.child(self.render_managed_row(worktree, theme, cx));
                        }
                        block = block.child(group);
                    }
                    list = list.child(block);
                }
                list.into_any_element()
            }
        };
        titled(
            theme,
            "Managed worktrees",
            Some("Factory-managed worktrees on the selected computer."),
            None,
            body,
        )
        .into_any_element()
    }

    fn render_editor(&self, viewport: gpui::Size<gpui::Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let editor = self.editor.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let read_only = editor.read_only;
        let (name, contents) = Self::editor_contents(editor, cx);
        let blocker = rules::save_blocker(name, contents);
        let pending = editor.pending;
        let field = |label: &str, description: Option<&str>, input: &Entity<ComposerInput>, text: &str, single: bool| {
            let shown = if read_only {
                div()
                    .text_size(crate::typography::ui_rems(12.0))
                    .whitespace_normal()
                    .child(SharedString::from(text.to_owned()))
                    .into_any_element()
            } else {
                input.clone().into_any_element()
            };
            div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(div().text_size(crate::typography::ui_rems(12.5)).child(SharedString::from(label.to_owned())))
                .when_some(description, |el, d| el.child(caption(&theme, d.to_owned())))
                .child(
                    div()
                        .when(single, |el| el.h(px(32.0)).flex().items_center())
                        .when(!single, |el| el.min_h(px(104.0)).max_h(px(160.0)).py(px(8.0)).overflow_hidden())
                        .px(px(10.0))
                        .rounded(px(8.0))
                        .border_1()
                        .border_color(theme.border)
                        .bg(theme.input_glass_bg())
                        .when(!read_only, |el| el.cursor_text())
                        .child(shown),
                )
        };
        let card = popover::dialog_card(&theme)
            .w(px(520.0))
            .child(popover::dialog_title(&theme, editor.title()))
            .child(
                div()
                    .id("worktree-profile-fields")
                    .mt(px(12.0))
                    .max_h(viewport.height - px(180.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(12.0))
                    .child(field(
                        if read_only { "Profile name" } else { "Profile name (required)" },
                        None,
                        &editor.name,
                        name,
                        true,
                    ))
                    .child(field(
                        "Setup script",
                        Some("Runs at the root of the new worktree at creation. $REPO_ROOT_PATH holds the main checkout."),
                        &editor.script,
                        contents[0],
                        false,
                    ))
                    .child(field(
                        "Initial prompt to Droid",
                        Some("This prompt runs first. The task that starts the session is queued until it finishes."),
                        &editor.prompt,
                        contents[1],
                        false,
                    ))
                    .child(field(
                        "Cleanup script",
                        Some("Runs at the root of the worktree prior to removal."),
                        &editor.cleanup,
                        contents[2],
                        false,
                    )),
            )
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, if read_only { "Close" } else { "Cancel" }, "worktree-profile-cancel")
                            .id("worktree-profile-cancel")
                            .on_click(cx.listener(|page, _, _, cx| {
                                page.editor = None;
                                cx.notify();
                            })),
                    )
                    .when(!read_only, |el| {
                        el.child(
                            popover::btn_primary(&theme, if pending { "Saving…" } else { "Save" })
                                .id("worktree-profile-save")
                                .when(pending || blocker.is_some(), |el| el.opacity(0.5))
                                .when_some(blocker, |el, why| el.tooltip(widgets::text_tooltip(why)))
                                .on_click(cx.listener(|page, _, _, cx| page.save_profile(cx))),
                        )
                    }),
            )
            .into_any_element();
        Some(popover::modal("worktree-profile-dialog", viewport, card))
    }

    fn render_delete_profile(&self, viewport: gpui::Size<gpui::Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let profile = self.delete_profile.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let pending = self.delete_profile_pending;
        let card = popover::dialog_card(&theme)
            .child(popover::dialog_title(&theme, "Delete worktree setup profile?"))
            .child(div().mt(px(6.0)).child(popover::dialog_body(
                &theme,
                format!("Delete “{}”? New worktrees will no longer be able to use this setup script.", profile.name),
            )))
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "worktree-profile-delete-cancel")
                            .id("worktree-profile-delete-cancel")
                            .on_click(cx.listener(|page, _, _, cx| {
                                if !page.delete_profile_pending {
                                    page.delete_profile = None;
                                    cx.notify();
                                }
                            })),
                    )
                    .child(
                        popover::btn_danger(&theme, if pending { "Deleting…" } else { "Delete profile" })
                            .id("worktree-profile-delete-confirm")
                            .when(pending, |el| el.opacity(0.5))
                            .on_click(cx.listener(|page, _, _, cx| page.confirm_delete_profile(cx))),
                    ),
            )
            .into_any_element();
        Some(popover::modal("worktree-profile-delete-dialog", viewport, card))
    }

    fn render_delete_worktree(&self, viewport: gpui::Size<gpui::Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let dialog = self.delete_worktree.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let found = dialog.found.as_ref();
        let branch = found.and_then(|f| f.branch.clone()).or_else(|| dialog.branch.clone());
        let work = found.map(rules::work_lines).unwrap_or_default();
        let has_remote = found.is_none_or(|f| f.has_remote_branch);
        let pull_request = found.and_then(|f| f.pull_request.clone());
        let toggle = |id: &'static str, label: &'static str, on: bool, theme: &Theme| {
            div()
                .id(id)
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .cursor_pointer()
                .text_size(crate::typography::ui_rems(12.5))
                .child(widgets::toggle_switch(theme, on, format!("{id}-switch")))
                .child(label)
        };
        let mut body = div().mt(px(8.0)).flex().flex_col().gap(px(12.0)).child(popover::dialog_body(
            &theme,
            rules::archive_warning(dialog.sessions),
        ));
        if !work.is_empty() {
            let mut lines = div()
                .flex()
                .flex_col()
                .gap(px(4.0))
                .text_size(crate::typography::ui_rems(12.5))
                .child("Warning: this worktree has");
            for line in work {
                lines = lines.child(SharedString::from(line));
            }
            body = body.child(
                div()
                    .flex()
                    .flex_row()
                    .items_start()
                    .gap(px(6.0))
                    .child(icon(icons::DANGER_TRIANGLE).size(px(14.0)).text_color(theme.warning))
                    .child(lines),
            );
        }
        if dialog.inspecting {
            body = body.child(caption(&theme, "Checking current git status..."));
        } else if found.is_none() {
            body = body.child(
                div()
                    .flex()
                    .flex_row()
                    .items_start()
                    .gap(px(6.0))
                    .child(icon(icons::DANGER_TRIANGLE).size(px(14.0)).text_color(theme.warning))
                    .child(
                        div()
                            .text_size(crate::typography::ui_rems(12.5))
                            .whitespace_normal()
                            .child("Could not check this worktree for unsaved work. Anything it holds will be deleted with it."),
                    ),
            );
        } else if found.is_some_and(|f| f.remote_refs_stale) {
            body = body.child(caption(&theme, "Origin could not be reached, so branch details may be out of date."));
        }
        body = body.child(
            div()
                .flex()
                .flex_row()
                .items_baseline()
                .gap(px(6.0))
                .text_size(crate::typography::ui_rems(12.5))
                .child("Path:")
                .child(caption(&theme, dialog.path.clone())),
        );
        if let Some(branch) = branch {
            body = body
                .child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .text_size(crate::typography::ui_rems(12.5))
                        .child("Branch:")
                        .child(caption(&theme, branch)),
                )
                .child(toggle("worktree-delete-local", "Delete local branch", dialog.delete_local, &theme).on_click(cx.listener(
                    |page, _, _, cx| {
                        if let Some(dialog) = &mut page.delete_worktree {
                            dialog.delete_local = !dialog.delete_local;
                        }
                        cx.notify();
                    },
                )));
            if !dialog.inspecting && (has_remote || pull_request.is_some()) {
                let label = pull_request.as_deref().and_then(rules::pull_request_label);
                body = body.child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .when(has_remote, |el| {
                            el.child(
                                toggle("worktree-delete-remote", "Delete origin branch", dialog.delete_remote, &theme).on_click(
                                    cx.listener(|page, _, _, cx| {
                                        if let Some(dialog) = &mut page.delete_worktree {
                                            dialog.delete_remote = !dialog.delete_remote;
                                        }
                                        cx.notify();
                                    }),
                                ),
                            )
                        })
                        .when_some(label, |el, label| el.child(widgets::badge(&theme, label))),
                );
                if has_remote && dialog.delete_remote && pull_request.as_deref() == Some("open") {
                    body = body.child(caption(&theme, "Deleting the origin branch closes the open pull request."));
                }
            }
        }
        let inspecting = dialog.inspecting;
        let card = popover::dialog_card(&theme)
            .w(px(420.0))
            .child(popover::dialog_title(&theme, "Delete worktree"))
            .child(body)
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "worktree-delete-cancel")
                            .id("worktree-delete-cancel")
                            .on_click(cx.listener(|page, _, _, cx| {
                                page.delete_worktree = None;
                                cx.notify();
                            })),
                    )
                    .child(
                        popover::btn_danger(&theme, "Delete worktree")
                            .id("worktree-delete-confirm")
                            .when(inspecting, |el| el.opacity(0.5))
                            .on_click(cx.listener(|page, _, _, cx| page.confirm_delete_worktree(cx))),
                    ),
            )
            .into_any_element();
        Some(popover::modal("worktree-delete-dialog", viewport, card))
    }
}

impl Render for WorktreesPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.limit_watch.is_none() {
            let focus = self.limit.focus_handle(cx);
            self.limit_watch = Some(cx.on_blur(&focus, window, |page, _, cx| page.commit_limit(cx)));
        }
        let viewport = window.viewport_size();
        let theme = Theme::of(cx).for_settings_surface();
        let settings: AnyElement = match &self.defaults {
            Loadable::Idle | Loadable::Loading => caption(&theme, "Loading…").mt(px(24.0)).into_any_element(),
            Loadable::Error(error) => widgets::error_strip(&theme, error.clone()).into_any_element(),
            Loadable::Ready(defaults) => {
                let defaults = defaults.clone();
                self.render_settings(&defaults, &theme, cx)
            }
        };
        let profiles = self.render_profiles(&theme, cx);
        let managed = self.render_managed(&theme, cx);
        div()
            .id("worktrees-host")
            .relative()
            .size_full()
            .child(
                div()
                    .id("worktrees")
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll.scroll)
                    .child(
                        widgets::page_column()
                            .child(widgets::page_header(&theme, "Worktrees", None))
                            .child(settings)
                            .child(profiles)
                            .child(managed),
                    ),
            )
            .children(self.render_editor(viewport, cx))
            .children(self.render_delete_profile(viewport, cx))
            .children(self.render_delete_worktree(viewport, cx))
    }
}
