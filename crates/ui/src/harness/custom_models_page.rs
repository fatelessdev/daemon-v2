//! Settings → Custom Models, the Factory desktop app's page (`ZFo`,
//! R:951825): the models on this computer that use your own keys, with Add,
//! Edit and Remove, through Droid's daemon (`daemon.list_custom_models`,
//! `upsert_custom_model`, `delete_custom_model`, `FDo`, R:792279). The editor
//! is Factory's (`dEc`, R:609486); its rules are in
//! [`super::custom_model_form`]. Wording is Factory's.
//!
//! Daemon adds the OpenCode Go allowance under the list (deviation 109).
use std::collections::HashMap;

use gpui::{
    AnyElement, AppContext, Context, Entity, Focusable, InteractiveElement, IntoElement, ParentElement,
    Render, SharedString, StatefulInteractiveElement, Styled, Subscription, Task, Window, div,
    prelude::FluentBuilder, px,
};
use serde_json::{Value, json};
use zeron_rpc::methods;

use super::custom_model_form::{
    self as form, Auth, Control, Field, FormState, Group, Mode, PRESETS, Preset, SecretPath, Summary,
};
use crate::composer::{ComposerInput, ComposerInputEvent};
use crate::popover::{self, Loadable};
use crate::settings::widgets;
use crate::state::AppState;
use crate::theme::Theme;

/// The text fields, each one input.
const TEXT_FIELDS: [&str; 10] = [
    "model",
    "apiKeyHelper",
    "apiKeyHelperTtlMs",
    "displayName",
    "baseUrl",
    "maxOutputTokens",
    "maxContextLimit",
    "id",
    "thinkingMaxTokens",
    "extraArgs",
];

/// The list as Droid's daemon last answered it.
struct Listing {
    models: Vec<Summary>,
    revision: Option<String>,
}

/// The Add or Edit dialog (`phn` → `dEc`).
struct Editor {
    form: FormState,
    target: Option<Summary>,
    revision: Option<String>,
    inputs: HashMap<&'static str, Entity<ComposerInput>>,
    /// The key as typed (masked), and the variable naming it.
    api_key: Entity<ComposerInput>,
    api_key_env: Entity<ComposerInput>,
    json: Entity<ComposerInput>,
    headers: Vec<(Entity<ComposerInput>, Entity<ComposerInput>)>,
    selects: HashMap<&'static str, widgets::SelectState>,
    mode_select: widgets::SelectState,
    advanced: bool,
    /// After a save was tried, problems show (`he`).
    show_errors: bool,
    /// Edited since it opened: a provider change asks first (`ne`).
    dirty: bool,
    confirm_preset: Option<&'static Preset>,
    saving: bool,
    save_error: Option<String>,
    suggestions: Vec<String>,
    suggestions_from: Option<&'static str>,
    _subs: Vec<Subscription>,
    _header_subs: Vec<Subscription>,
    _suggest: Option<Task<()>>,
}

pub struct CustomModelsPage {
    state: Entity<AppState>,
    listing: Loadable<Listing>,
    editor: Option<Editor>,
    pending_delete: Option<Summary>,
    deleting: bool,
    notice: Option<String>,
    go_usage: Loadable<Value>,
    scroll: widgets::PageScroll,
    _load: Option<Task<()>>,
    _write: Option<Task<()>>,
    _usage: Option<Task<()>>,
}

fn input(placeholder: &str, single: bool, cx: &mut Context<CustomModelsPage>) -> Entity<ComposerInput> {
    let placeholder = SharedString::from(placeholder.to_owned());
    cx.new(|cx| {
        let input = ComposerInput::new(placeholder, cx)
            .with_text_metrics(12.5, 17.0)
            .with_accessibility_role(gpui::Role::TextInput);
        if single { input.with_single_line().with_tab_stop() } else { input }
    })
}

fn caption(theme: &Theme, text: impl Into<SharedString>) -> gpui::Div {
    div()
        .text_size(crate::typography::ui_rems(12.0))
        .text_color(theme.text_muted)
        .whitespace_normal()
        .child(text.into())
}

fn error_text(theme: &Theme, text: impl Into<SharedString>) -> gpui::Div {
    div()
        .text_size(crate::typography::ui_rems(12.0))
        .text_color(theme.danger)
        .whitespace_normal()
        .child(text.into())
}

fn frame(theme: &Theme, single: bool, child: AnyElement) -> gpui::Div {
    div()
        .when(single, |el| el.h(px(32.0)).flex().items_center())
        .when(!single, |el| el.min_h(px(96.0)).max_h(px(320.0)).py(px(8.0)).overflow_hidden())
        .px(px(10.0))
        .rounded(px(8.0))
        .border_1()
        .border_color(theme.border)
        .bg(theme.input_glass_bg())
        .cursor_text()
        .child(child)
}

fn label(text: impl Into<SharedString>) -> gpui::Div {
    div().text_size(crate::typography::ui_rems(12.5)).child(text.into())
}

/// A stored secret as the editor names it (`aEc`).
fn secret_label(path: &SecretPath) -> String {
    match path.as_slice() {
        [key, ..] if key == "apiKey" => "key".into(),
        [key, ..] if key == "apiKeyHelper" => "credential helper".into(),
        [key, name] if key == "extraHeaders" => format!("header {name}"),
        [key] if key == "extraHeaders" => "headers".into(),
        [key, name] if key == "bedrock" && name == "awsAuthRefresh" => "Bedrock authentication refresh command".into(),
        [key, ..] if key == "bedrock" => "Bedrock credentials command".into(),
        other => other.join("."),
    }
}

fn auth_from(value: &str) -> Option<Auth> {
    [Auth::ApiKey, Auth::Environment, Auth::Helper, Auth::None, Auth::Stored]
        .into_iter()
        .find(|a| format!("{a:?}") == value)
}

impl CustomModelsPage {
    pub fn new(state: Entity<AppState>, cx: &mut Context<Self>) -> Self {
        let mut page = Self {
            state,
            listing: Loadable::Idle,
            editor: None,
            pending_delete: None,
            deleting: false,
            notice: None,
            go_usage: Loadable::Idle,
            scroll: widgets::PageScroll::default(),
            _load: None,
            _write: None,
            _usage: None,
        };
        page.load(cx);
        page.load_usage(cx);
        page
    }

    /// The page reopened: read both again.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.load(cx);
        self.load_usage(cx);
    }

    fn daemon_call(&self, method: &'static str, params: Value, cx: &mut Context<Self>) -> Option<Task<Result<Value, String>>> {
        let engine = self.state.read(cx).engine().cloned()?;
        Some(cx.background_spawn(async move {
            engine
                .client()
                .call(methods::DROID_DAEMON_CALL, json!({ "method": method, "params": params }))
                .await
                .map_err(|e| e.to_string())
        }))
    }

    fn land(&mut self, answer: &Value) {
        let models = answer["models"].as_array().into_iter().flatten().filter_map(Summary::from_value).collect();
        let revision = answer["revision"].as_str().map(str::to_owned);
        self.listing = Loadable::Ready(Listing { models, revision });
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        let Some(call) = self.daemon_call("daemon.list_custom_models", json!({}), cx) else { return };
        if !matches!(self.listing, Loadable::Ready(_)) {
            self.listing = Loadable::Loading;
        }
        self._load = Some(cx.spawn(async move |this, cx| {
            let answer = call.await;
            this.update(cx, |page, cx| {
                match answer {
                    Ok(answer) => page.land(&answer),
                    Err(error) if matches!(page.listing, Loadable::Ready(_)) => page.notice = Some(error),
                    Err(error) => page.listing = Loadable::Error(error),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn load_usage(&mut self, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else { return };
        self._usage = Some(cx.spawn(async move |this, cx| {
            let answer = engine.client().call(methods::OPENCODE_GO_USAGE, json!({})).await;
            this.update(cx, |page, cx| {
                page.go_usage = match answer {
                    Ok(value) => Loadable::Ready(value),
                    Err(error) => Loadable::Error(error.to_string()),
                };
                cx.notify();
            })
            .ok();
        }));
    }

    // ---- the editor ----

    fn open_editor(&mut self, target: Option<Summary>, cx: &mut Context<Self>) {
        let Loadable::Ready(listing) = &self.listing else { return };
        let Some(revision) = listing.revision.clone() else { return };
        if target.as_ref().is_some_and(|t| t.editable.is_none()) {
            return;
        }
        let json = target
            .as_ref()
            .and_then(|t| t.editable.clone())
            .map(|config| serde_json::to_string_pretty(&Value::Object(config)).unwrap_or_default());
        let preserved = target.as_ref().map(|t| t.redacted.clone()).unwrap_or_default();
        let state = FormState::new(json, preserved);
        let mut subs = Vec::new();
        let mut inputs = HashMap::new();
        for id in TEXT_FIELDS {
            let field = input("", id != "extraArgs", cx);
            subs.push(cx.subscribe(&field, move |page: &mut Self, _, event: &ComposerInputEvent, cx| {
                if matches!(event, ComposerInputEvent::Edited) {
                    page.text_edited(id, cx);
                }
            }));
            inputs.insert(id, field);
        }
        let api_key = cx.new(|cx| {
            ComposerInput::new(SharedString::from(""), cx)
                .with_text_metrics(12.5, 17.0)
                .with_single_line()
                .with_tab_stop()
                .with_masked()
        });
        let api_key_env = input("MODEL_API_KEY", true, cx);
        for (field, id) in [(&api_key, "apiKey"), (&api_key_env, "apiKeyEnv")] {
            subs.push(cx.subscribe(field, move |page: &mut Self, _, event: &ComposerInputEvent, cx| {
                if matches!(event, ComposerInputEvent::Edited) {
                    page.text_edited(id, cx);
                }
            }));
        }
        let json_input = input("", false, cx);
        subs.push(cx.subscribe(&json_input, |page: &mut Self, _, event: &ComposerInputEvent, cx| {
            if matches!(event, ComposerInputEvent::Edited) {
                page.text_edited("json", cx);
            }
        }));
        let editing = target.is_some();
        self.editor = Some(Editor {
            dirty: editing || !state.preserved.is_empty(),
            form: state,
            target,
            revision: Some(revision),
            inputs,
            api_key,
            api_key_env,
            json: json_input,
            headers: Vec::new(),
            selects: HashMap::new(),
            mode_select: widgets::SelectState::default(),
            advanced: false,
            show_errors: false,
            confirm_preset: None,
            saving: false,
            save_error: None,
            suggestions: Vec::new(),
            suggestions_from: None,
            _subs: subs,
            _header_subs: Vec::new(),
            _suggest: None,
        });
        self.sync(None, cx);
        self.suggest(cx);
        cx.notify();
    }

    fn close_editor(&mut self, cx: &mut Context<Self>) {
        if self.editor.as_ref().is_some_and(|e| e.saving) {
            return;
        }
        self.editor = None;
        cx.notify();
    }

    /// Put the form's values into its inputs, all but `except` (being typed).
    fn sync(&mut self, except: Option<&'static str>, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        let fields = form::fields(&editor.form);
        let value = |id: &str| fields.iter().find(|f| f.id == id).map(|f| f.value.clone()).unwrap_or_default();
        let set = |input: &Entity<ComposerInput>, text: String, cx: &mut Context<Self>| {
            if input.read(cx).text() != text {
                input.update(cx, |input, cx| input.set_text(text, cx));
            }
        };
        for (id, field) in &editor.inputs {
            if Some(*id) != except {
                set(field, value(id), cx);
            }
        }
        // Each field's placeholder follows the provider (`ze`).
        for f in &fields {
            let placeholder = SharedString::from(f.placeholder.clone().unwrap_or_default());
            let target = match f.id {
                "apiKey" => Some(&editor.api_key),
                id => editor.inputs.get(id),
            };
            if let Some(target) = target {
                target.update(cx, |input, cx| input.set_placeholder(placeholder, cx));
            }
        }
        for f in fields.iter().filter(|f| matches!(f.control, Control::Choice(_))) {
            editor.selects.entry(f.id).or_default();
        }
        let key = value("apiKey");
        if except != Some("apiKey") && except != Some("apiKeyEnv") {
            let (shown, other) = match editor.form.auth {
                Auth::Environment => (&editor.api_key_env, &editor.api_key),
                _ => (&editor.api_key, &editor.api_key_env),
            };
            set(shown, key, cx);
            set(other, String::new(), cx);
        }
        if except != Some("json") {
            set(&editor.json, editor.form.json.clone(), cx);
        }
        // The header rows follow the form unless one is being typed.
        let entries = fields
            .iter()
            .find_map(|f| match &f.control {
                Control::KeyValue(entries) => Some(entries.clone()),
                _ => None,
            })
            .unwrap_or_default();
        let shown: Vec<(String, String)> = editor
            .headers
            .iter()
            .map(|(n, v)| (n.read(cx).text().to_owned(), v.read(cx).text().to_owned()))
            .collect();
        if except != Some("headers") && shown != entries {
            self.rebuild_headers(entries, cx);
        }
    }

    fn rebuild_headers(&mut self, entries: Vec<(String, String)>, cx: &mut Context<Self>) {
        let mut rows = Vec::new();
        let mut subs = Vec::new();
        for (name, value) in entries {
            let n = input("Name", true, cx);
            let v = input("Value", true, cx);
            n.update(cx, |input, cx| input.set_text(name, cx));
            v.update(cx, |input, cx| input.set_text(value, cx));
            for field in [&n, &v] {
                subs.push(cx.subscribe(field, |page: &mut Self, _, event: &ComposerInputEvent, cx| {
                    if matches!(event, ComposerInputEvent::Edited) {
                        page.headers_edited(cx);
                    }
                }));
            }
            rows.push((n, v));
        }
        if let Some(editor) = self.editor.as_mut() {
            editor.headers = rows;
            editor._header_subs = subs;
        }
    }

    fn header_rows(&self, cx: &gpui::App) -> Vec<(String, String)> {
        self.editor
            .as_ref()
            .map(|e| e.headers.iter().map(|(n, v)| (n.read(cx).text().to_owned(), v.read(cx).text().to_owned())).collect())
            .unwrap_or_default()
    }

    fn headers_edited(&mut self, cx: &mut Context<Self>) {
        let rows = self.header_rows(cx);
        let Some(editor) = self.editor.as_mut() else { return };
        editor.form.set_headers(&rows);
        editor.dirty = true;
        self.sync(Some("headers"), cx);
        cx.notify();
    }

    fn add_header(&mut self, cx: &mut Context<Self>) {
        let mut rows = self.header_rows(cx);
        rows.push((String::new(), String::new()));
        let Some(editor) = self.editor.as_mut() else { return };
        editor.form.set_headers(&rows);
        editor.dirty = true;
        self.rebuild_headers(rows, cx);
        self.sync(Some("headers"), cx);
        cx.notify();
    }

    fn remove_header(&mut self, ix: usize, cx: &mut Context<Self>) {
        let mut rows = self.header_rows(cx);
        if ix < rows.len() {
            rows.remove(ix);
        }
        let Some(editor) = self.editor.as_mut() else { return };
        editor.form.set_headers(&rows);
        editor.dirty = true;
        self.rebuild_headers(rows, cx);
        self.sync(Some("headers"), cx);
        cx.notify();
    }

    fn text_edited(&mut self, id: &'static str, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        if editor.saving {
            return;
        }
        let text = match id {
            "apiKey" => editor.api_key.read(cx).text().to_owned(),
            "apiKeyEnv" => editor.api_key_env.read(cx).text().to_owned(),
            "json" => editor.json.read(cx).text().to_owned(),
            other => match editor.inputs.get(other) {
                Some(input) => input.read(cx).text().to_owned(),
                None => return,
            },
        };
        match id {
            "json" => {
                if text == editor.form.json {
                    return;
                }
                editor.form.set_json(text);
            }
            "apiKey" | "apiKeyEnv" => editor.form.set_field("apiKey", &text),
            other => editor.form.set_field(other, &text),
        }
        editor.dirty = true;
        self.sync(Some(id), cx);
        cx.notify();
    }

    fn choose(&mut self, id: &'static str, value: String, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        if editor.saving {
            return;
        }
        match id {
            "preset" => {
                let Some(preset) = PRESETS.iter().find(|p| p.id == value) else { return };
                if preset.id == editor.form.preset().id {
                    return;
                }
                if editor.dirty {
                    editor.confirm_preset = Some(preset);
                } else {
                    self.apply_preset(preset, cx);
                }
                cx.notify();
                return;
            }
            "authentication" => {
                let Some(auth) = auth_from(&value) else { return };
                editor.form.set_auth(auth);
            }
            other => editor.form.set_field(other, &value),
        }
        editor.dirty = true;
        self.sync(None, cx);
        cx.notify();
    }

    /// Switch provider (`Ie`): custom opens Advanced so its endpoint shows.
    fn apply_preset(&mut self, preset: &'static Preset, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        editor.form.set_preset(preset);
        editor.confirm_preset = None;
        if preset.id == form::CUSTOM.id {
            editor.advanced = true;
        }
        self.sync(None, cx);
        self.suggest(cx);
        cx.notify();
    }

    fn set_mode(&mut self, mode: Mode, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        editor.form.set_mode(mode);
        self.sync(None, cx);
        cx.notify();
    }

    /// The Model suggestions: what an OpenCode endpoint lists (Daemon), none
    /// for Factory's presets (deviation 108).
    fn suggest(&mut self, cx: &mut Context<Self>) {
        let Some(engine) = self.state.read(cx).engine().cloned() else { return };
        let Some(editor) = self.editor.as_mut() else { return };
        let url = editor.form.preset().models_url;
        if url == editor.suggestions_from && (url.is_none() || !editor.suggestions.is_empty()) {
            return;
        }
        editor.suggestions_from = url;
        editor.suggestions.clear();
        let Some(url) = url else { return };
        let key = editor
            .form
            .config()
            .and_then(|c| c.get("apiKey").and_then(Value::as_str).map(str::to_owned))
            .filter(|k| !k.is_empty() && form::env_var(k).is_none());
        editor._suggest = Some(cx.spawn(async move |this, cx| {
            let answer = engine
                .client()
                .call(methods::LIST_PROVIDER_MODELS, json!({ "url": url, "apiKey": key }))
                .await;
            this.update(cx, |page, cx| {
                if let (Some(editor), Ok(answer)) = (page.editor.as_mut(), answer)
                    && editor.suggestions_from == Some(url)
                {
                    editor.suggestions = answer["models"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|m| m.as_str().map(str::to_owned))
                        .collect();
                    cx.notify();
                }
            })
            .ok();
        }));
    }

    fn pick_suggestion(&mut self, model: String, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        editor.form.set_field("model", &model);
        editor.dirty = true;
        self.sync(None, cx);
        cx.notify();
    }

    /// Save (`je`, then `x` in `ZFo`): the first problem shows instead.
    fn save(&mut self, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.as_mut() else { return };
        if editor.saving || editor.confirm_preset.is_some() {
            return;
        }
        editor.show_errors = true;
        let config = match form::validate(&editor.form) {
            Ok(config) => config,
            Err((field, _)) => {
                if editor.form.mode == Mode::Form
                    && form::fields(&editor.form).iter().any(|f| f.id == field && matches!(f.group, Group::Advanced | Group::Display | Group::AuthenticationOptions))
                {
                    editor.advanced = true;
                }
                cx.notify();
                return;
            }
        };
        let retained = editor.form.retained_secrets();
        let mut params = json!({
            "model": config.get("model").cloned().unwrap_or_default(),
            "provider": config.get("provider").cloned().unwrap_or_default(),
            "configuration": Value::Object(config.clone()),
            "preservedSecrets": retained,
            "expectedRevision": editor.revision,
        });
        if let Some(target) = &editor.target {
            params["rawIndex"] = json!(target.raw_index);
            params["expectedModel"] = json!(target.model);
        }
        // Daemon keeps the OpenCode Go credential for the allowance.
        let go_key = config
            .get("baseUrl")
            .and_then(Value::as_str)
            .filter(|url| zeron_harness::droid::opencode::is_go_base_url(url))
            .and_then(|_| config.get("apiKey").and_then(Value::as_str))
            .filter(|key| !key.is_empty())
            .map(|key| match form::env_var(key) {
                Some(var) => json!({ "env": var }),
                None => json!({ "apiKey": key }),
            });
        editor.saving = true;
        editor.save_error = None;
        let Some(call) = self.daemon_call("daemon.upsert_custom_model", params, cx) else { return };
        let engine = self.state.read(cx).engine().cloned();
        self._write = Some(cx.spawn(async move |this, cx| {
            let answer = call.await;
            if answer.is_ok()
                && let (Some(go_key), Some(engine)) = (go_key, engine)
            {
                engine.client().call(methods::SET_OPENCODE_GO_KEY, go_key).await.ok();
            }
            this.update(cx, |page, cx| {
                match answer {
                    Ok(answer) => {
                        page.land(&answer);
                        page.editor = None;
                        page.load_usage(cx);
                    }
                    Err(error) => {
                        if let Some(editor) = page.editor.as_mut() {
                            editor.saving = false;
                            // A conflict asks to reopen (`B` in `ZFo`); Droid's
                            // `CustomModelsConflictError` says it changed on disk.
                            editor.save_error = Some(if error.contains("changed on disk") {
                                format!("{error}. Close and reopen the editor to load the latest configuration.")
                            } else {
                                error
                            });
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn confirm_delete(&mut self, cx: &mut Context<Self>) {
        if self.deleting {
            return;
        }
        let (Some(target), Loadable::Ready(listing)) = (self.pending_delete.clone(), &self.listing) else { return };
        let params = json!({
            "rawIndex": target.raw_index,
            "expectedModel": target.model,
            "expectedRevision": listing.revision,
        });
        let Some(call) = self.daemon_call("daemon.delete_custom_model", params, cx) else { return };
        self.deleting = true;
        self._write = Some(cx.spawn(async move |this, cx| {
            let answer = call.await;
            this.update(cx, |page, cx| {
                page.deleting = false;
                page.pending_delete = None;
                match answer {
                    Ok(answer) => page.land(&answer),
                    Err(error) => page.notice = Some(error),
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    // ---- drawing ----

    fn render_row(&self, ix: usize, row: &Summary, last: bool, editable: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.deleting || self.editor.is_some();
        let can_edit = editable && row.editable.is_some() && !busy;
        let mut meta = vec![row.model.clone()];
        meta.extend(row.base_url.clone());
        meta.extend(row.api_key_mask.clone());
        let edit_row = row.clone();
        let remove_row = row.clone();
        div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .py(px(12.0))
            .when(!last, |el| el.border_b_1().border_color(widgets::row_divider(theme)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(8.0))
                            .child(div().text_size(crate::typography::ui_rems(13.0)).child(SharedString::from(row.name().to_owned())))
                            .child(caption(theme, form::provider_label(&row.provider, row.bedrock).to_owned()))
                            .when(!row.valid, |el| {
                                el.child(
                                    div()
                                        .id(("custom-model-invalid", ix))
                                        .child(error_text(theme, "Invalid"))
                                        .tooltip(widgets::text_tooltip(
                                            "This entry is incomplete or invalid and won't appear in the model picker.",
                                        )),
                                )
                            }),
                    )
                    .child(caption(theme, meta.join(" · ")).truncate()),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(8.0))
                    .child(
                        widgets::text_action(theme, widgets::ActionTone::Quiet, "Edit")
                            .id(("custom-model-edit", ix))
                            .when(!can_edit, |el| el.opacity(0.5).cursor_default())
                            .when(can_edit, |el| {
                                el.on_click(cx.listener(move |page, _, _, cx| page.open_editor(Some(edit_row.clone()), cx)))
                            }),
                    )
                    .child(
                        widgets::text_action(theme, widgets::ActionTone::Quiet, "Remove")
                            .id(("custom-model-remove", ix))
                            .when(busy, |el| el.opacity(0.5).cursor_default())
                            .when(!busy, |el| {
                                el.on_click(cx.listener(move |page, _, _, cx| {
                                    page.pending_delete = Some(remove_row.clone());
                                    cx.notify();
                                }))
                            }),
                    ),
            )
            .into_any_element()
    }

    fn render_list(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let body: AnyElement = match &self.listing {
            Loadable::Idle | Loadable::Loading => caption(theme, "Loading…").py(px(24.0)).into_any_element(),
            Loadable::Error(error) => widgets::error_strip(
                theme,
                format!("Failed to load custom models from the local Droid service. ({error})"),
            )
            .into_any_element(),
            Loadable::Ready(listing) if listing.models.is_empty() => caption(theme, "No custom models yet. Add one to use your own API keys.")
                .py(px(16.0))
                .into_any_element(),
            Loadable::Ready(listing) => {
                let editable = listing.revision.is_some();
                let count = listing.models.len();
                let rows: Vec<AnyElement> = listing
                    .models
                    .iter()
                    .enumerate()
                    .map(|(ix, row)| self.render_row(ix, row, ix + 1 == count, editable, theme, cx))
                    .collect();
                div().flex().flex_col().children(rows).into_any_element()
            }
        };
        let ready = matches!(&self.listing, Loadable::Ready(l) if l.revision.is_some());
        let busy = self.deleting || self.editor.is_some();
        div()
            .mt(px(16.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .child(caption(
                        theme,
                        "Use models with your own API keys (BYOK). Keys stay on this computer and are never sent to Factory.",
                    ))
                    .child(
                        popover::btn_primary(theme, "Add Model")
                            .id("custom-model-add")
                            .when(!ready || busy, |el| el.opacity(0.5))
                            .when(ready && !busy, |el| el.on_click(cx.listener(|page, _, _, cx| page.open_editor(None, cx)))),
                    ),
            )
            .when(matches!(&self.listing, Loadable::Ready(l) if l.revision.is_none()), |el| {
                el.child(caption(theme, "Update and restart Droid to edit complete custom model configurations."))
            })
            .children(self.notice.clone().map(|n| widgets::error_strip(theme, n)))
            .child(body)
            .into_any_element()
    }

    /// Daemon: the OpenCode Go allowance, when Go models are configured.
    fn render_go_usage(&self, theme: &Theme) -> Option<AnyElement> {
        let has_go = matches!(&self.listing, Loadable::Ready(l) if l.models.iter().any(|m| m.base_url.as_deref().is_some_and(zeron_harness::droid::opencode::is_go_base_url)));
        let usage = match &self.go_usage {
            Loadable::Ready(value) => value,
            Loadable::Error(error) if has_go => {
                return Some(self.usage_section(theme, vec![caption(theme, error.clone()).into_any_element()]));
            }
            _ => return None,
        };
        let configured = usage["configured"].as_bool().unwrap_or(false);
        if !has_go && !configured {
            return None;
        }
        let mut body: Vec<AnyElement> = Vec::new();
        if !configured {
            body.push(caption(theme, "Save an OpenCode Go model with its key to see its limits here.").into_any_element());
        } else if let Some(error) = usage["error"].as_str() {
            body.push(caption(theme, error.to_owned()).into_any_element());
        } else if usage["usage"].is_null() {
            body.push(caption(theme, "This key's OpenCode workspace has no Go subscription.").into_any_element());
        } else {
            let windows = go_windows(&usage["usage"]);
            let now = chrono::Utc::now();
            body.push(caption(theme, crate::settings::accounts::usage_resets(&windows, now)).into_any_element());
            body.extend(windows.iter().map(|w| crate::settings::accounts::render_usage_meter(w, theme)));
        }
        Some(self.usage_section(theme, body))
    }

    fn usage_section(&self, theme: &Theme, body: Vec<AnyElement>) -> AnyElement {
        div()
            .mt(px(24.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(widgets::section_label(theme, "OpenCode Go usage"))
            .child(widgets::section_card(theme).p(px(16.0)).flex().flex_col().gap(px(6.0)).children(body))
            .into_any_element()
    }

    fn render_delete(&self, viewport: gpui::Size<gpui::Pixels>, cx: &mut Context<Self>) -> Option<AnyElement> {
        let target = self.pending_delete.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let deleting = self.deleting;
        let card = popover::dialog_card(&theme)
            .child(popover::dialog_title(&theme, "Remove Custom Model"))
            .child(div().mt(px(6.0)).child(popover::dialog_body(
                &theme,
                format!(
                    "Remove {} from this computer? This deletes its entry (including the stored API key) from ~/.factory/settings.json.",
                    target.name()
                ),
            )))
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "custom-model-delete-cancel")
                            .id("custom-model-delete-cancel")
                            .on_click(cx.listener(|page, _, _, cx| {
                                if !page.deleting {
                                    page.pending_delete = None;
                                    cx.notify();
                                }
                            })),
                    )
                    .child(
                        popover::btn_danger(&theme, if deleting { "Removing..." } else { "Remove Model" })
                            .id("custom-model-delete-confirm")
                            .when(deleting, |el| el.opacity(0.5))
                            .on_click(cx.listener(|page, _, _, cx| page.confirm_delete(cx))),
                    ),
            )
            .into_any_element();
        Some(popover::modal("custom-model-delete-dialog", viewport, card))
    }

    fn render_select(&self, field: &Field, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Control::Choice(options) = &field.control else { return div().into_any_element() };
        let id = field.id;
        let selected = options.iter().position(|(v, _)| *v == field.value).unwrap_or(0);
        let values: Vec<String> = options.iter().map(|(v, _)| v.clone()).collect();
        let fallback = widgets::SelectState::default();
        let state_ref = self.editor.as_ref().and_then(|e| e.selects.get(id)).unwrap_or(&fallback);
        widgets::select(format!("custom-model-{id}"), field.label.clone(), theme, move |page: &mut Self| {
            page.editor.as_mut().expect("editor").selects.entry(id).or_default()
        })
        .options(options.iter().map(|(_, l)| widgets::SelectOption::new(l.clone())), selected)
        .width(320.0)
        .on_select(move |page, ix, _, cx| {
            if let Some(value) = values.get(ix) {
                page.choose(id, value.clone(), cx);
            }
        })
        .render(state_ref, cx)
        .into_any_element()
    }
}

/// The allowance's windows as the accounts meters draw them.
pub(crate) fn go_windows(usage: &Value) -> Vec<zeron_proto::AgentUsageWindow> {
    usage["meters"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| zeron_proto::AgentUsageWindow {
            label: m["label"].as_str().unwrap_or_default().to_owned(),
            used_fraction: (m["percent"].as_f64().unwrap_or(0.0) / 100.0) as f32,
            resets_at: m["resetsAt"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&chrono::Utc)),
        })
        .collect()
}

impl CustomModelsPage {
    fn render_field(&self, field: &Field, error: Option<&str>, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let editor = self.editor.as_ref().expect("editor");
        let control: AnyElement = match &field.control {
            Control::Choice(_) => self.render_select(field, theme, cx),
            Control::KeyValue(_) => self.render_headers(theme, cx),
            Control::Secret | Control::Text | Control::Number | Control::JsonObject => {
                let input = match field.id {
                    "apiKey" if editor.form.auth == Auth::Environment => editor.api_key_env.clone(),
                    "apiKey" => editor.api_key.clone(),
                    other => match editor.inputs.get(other) {
                        Some(input) => input.clone(),
                        None => return div().into_any_element(),
                    },
                };
                frame(theme, field.control != Control::JsonObject, input.into_any_element())
                    .when(field.control == Control::JsonObject, |el| el.font_family(theme.font_mono.clone()))
                    .into_any_element()
            }
        };
        let suggestions = (field.id == "model").then(|| self.render_suggestions(theme, window, cx)).flatten();
        div()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(label(field.label.clone()))
            .child(control)
            .children(suggestions)
            .when_some(field.helper.clone(), |el, helper| el.child(caption(theme, helper)))
            .when_some(error, |el, error| el.child(error_text(theme, error.to_owned())))
            .into_any_element()
    }

    fn render_suggestions(&self, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let editor = self.editor.as_ref()?;
        let model = editor.inputs.get("model")?;
        if !model.focus_handle(cx).is_focused(window) || editor.suggestions.is_empty() {
            return None;
        }
        let typed = model.read(cx).text().trim().to_lowercase();
        let matches: Vec<String> = editor
            .suggestions
            .iter()
            .filter(|s| typed.is_empty() || (s.to_lowercase().contains(&typed) && s.to_lowercase() != typed))
            .take(8)
            .cloned()
            .collect();
        if matches.is_empty() {
            return None;
        }
        Some(
            div()
                .flex()
                .flex_col()
                .rounded(px(8.0))
                .border_1()
                .border_color(theme.border)
                .py(px(4.0))
                .children(matches.into_iter().enumerate().map(|(ix, model)| {
                    let pick = model.clone();
                    popover::menu_row(theme, false, format!("custom-model-suggestion-{ix}"))
                        .id(("custom-model-suggestion", ix))
                        .text_size(crate::typography::ui_rems(12.5))
                        .child(SharedString::from(model))
                        .on_mouse_down(
                            gpui::MouseButton::Left,
                            cx.listener(move |page, _, _, cx| page.pick_suggestion(pick.clone(), cx)),
                        )
                }))
                .into_any_element(),
        )
    }

    fn render_headers(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let Some(editor) = self.editor.as_ref() else { return div().into_any_element() };
        let rows: Vec<AnyElement> = editor
            .headers
            .iter()
            .enumerate()
            .map(|(ix, (name, value))| {
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .child(div().flex_1().min_w_0().child(frame(theme, true, name.clone().into_any_element())))
                    .child(div().flex_1().min_w_0().child(frame(theme, true, value.clone().into_any_element())))
                    .child(
                        widgets::text_action(theme, widgets::ActionTone::Quiet, "Remove")
                            .id(("custom-model-header-remove", ix))
                            .on_click(cx.listener(move |page, _, _, cx| page.remove_header(ix, cx))),
                    )
                    .into_any_element()
            })
            .collect();
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .children(rows)
            .child(
                div().flex().child(
                    widgets::text_action(theme, widgets::ActionTone::Quiet, "Add entry")
                        .id("custom-model-header-add")
                        .on_click(cx.listener(|page, _, _, cx| page.add_header(cx))),
                ),
            )
            .into_any_element()
    }

    fn render_confirm_preset(&self, preset: &'static Preset, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let editor = self.editor.as_ref().expect("editor");
        let before = editor.form.config().unwrap_or_default();
        let mut after_state = editor.form.clone();
        after_state.set_preset(preset);
        let after = after_state.config().unwrap_or_default();
        let url = |c: &serde_json::Map<String, Value>| {
            c.get("baseUrl").and_then(Value::as_str).filter(|u| !u.is_empty()).unwrap_or("Not set").to_owned()
        };
        let format = |c: &serde_json::Map<String, Value>| {
            let provider = c.get("provider").and_then(Value::as_str).unwrap_or_default();
            form::API_FORMATS.iter().find(|(v, _)| *v == provider).map_or(provider.to_owned(), |(_, l)| (*l).to_owned())
        };
        let bearer_removed = before.contains_key("authMode") && !after.contains_key("authMode");
        div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(label(format!("Change provider to {}?", preset.label)).font_weight(gpui::FontWeight::MEDIUM))
            .child(caption(theme, format!("Endpoint: {} → {}", url(&before), url(&after))))
            .child(caption(theme, format!("API format: {} → {}", format(&before), format(&after))))
            .child(caption(
                theme,
                "Your model ID and compatible settings are retained. Transport-specific credentials and connection fields may be removed. Review the new provider before using it.",
            ))
            .when(bearer_removed, |el| {
                el.child(caption(
                    theme,
                    "Anthropic Bearer mode will be removed. The new API format uses its default authentication transport.",
                ))
            })
            .child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(theme, "Keep current provider", "custom-model-keep-provider")
                            .id("custom-model-keep-provider")
                            .on_click(cx.listener(|page, _, _, cx| {
                                if let Some(editor) = page.editor.as_mut() {
                                    editor.confirm_preset = None;
                                }
                                cx.notify();
                            })),
                    )
                    .child(
                        popover::btn_primary(theme, "Change provider")
                            .id("custom-model-change-provider")
                            .on_click(cx.listener(move |page, _, _, cx| page.apply_preset(preset, cx))),
                    ),
            )
            .into_any_element()
    }

    fn render_editor(&self, viewport: gpui::Size<gpui::Pixels>, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let editor = self.editor.as_ref()?;
        let theme = Theme::of(cx).for_popup();
        let state = &editor.form;
        let fields = form::fields(state);
        let problem = form::validate(state).err().filter(|_| editor.show_errors);
        let error_for = |id: &str| problem.as_ref().filter(|(f, _)| f == id).map(|(_, m)| m.clone());
        let preset = state.preset();
        let auth = state.auth;
        let json_mode = state.mode == Mode::Json;
        let form_ok = form::form_supported(state.config().as_ref());
        let draw = |page: &Self, f: &Field, cx: &mut Context<Self>| {
            let error = error_for(f.id);
            page.render_field(f, error.as_deref(), &theme, window, cx)
        };
        let by = |pred: &dyn Fn(&Field) -> bool| fields.iter().filter(|f| pred(f)).cloned().collect::<Vec<_>>();

        let mut body: Vec<AnyElement> = Vec::new();
        if let Some(pending) = editor.confirm_preset {
            body.push(self.render_confirm_preset(pending, &theme, cx));
        } else if json_mode {
            let config = state.config();
            body.push(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .justify_between()
                            .child(label("Model configuration"))
                            .child(
                                widgets::text_action(&theme, widgets::ActionTone::Quiet, "Format")
                                    .id("custom-model-json-format")
                                    .when(config.is_some(), |el| {
                                        el.on_click(cx.listener(|page, _, _, cx| {
                                            if let Some(editor) = page.editor.as_mut()
                                                && let Some(config) = editor.form.config()
                                            {
                                                editor.form.set_json(serde_json::to_string_pretty(&Value::Object(config)).unwrap_or_default());
                                            }
                                            page.sync(None, cx);
                                            cx.notify();
                                        }))
                                    }),
                            ),
                    )
                    .child(
                        frame(&theme, false, editor.json.clone().into_any_element())
                            .min_h(px(280.0))
                            .font_family(theme.font_mono.clone()),
                    )
                    .child(match problem.as_ref().map(|(_, m)| m.clone()) {
                        Some(message) => error_text(&theme, message).into_any_element(),
                        None => caption(&theme, "Edit one model object. Omit overrides to use Droid's defaults.").into_any_element(),
                    })
                    .when(!form_ok, |el| {
                        el.child(caption(
                            &theme,
                            if config.is_some() {
                                "This configuration is edited in JSON."
                            } else {
                                "Fix the JSON syntax to return to Form."
                            },
                        ))
                    })
                    .into_any_element(),
            );
        } else {
            // Provider, then its endpoint (`mEc`, `Te`).
            for f in by(&|f| f.id == "preset") {
                body.push(draw(self, &f, cx));
            }
            if preset.id != form::CUSTOM.id {
                let url = state.config().and_then(|c| c.get("baseUrl").and_then(Value::as_str).map(str::to_owned)).filter(|u| !u.is_empty());
                body.push(caption(&theme, format!("Endpoint: {}", url.unwrap_or_else(|| "Not set".into()))).into_any_element());
            } else {
                for f in by(&|f| f.id == "baseUrl" || f.id == "provider") {
                    body.push(draw(self, &f, cx));
                }
            }
            // Authentication; an API key's choice waits under Advanced.
            for f in by(&|f| f.group == Group::Authentication && (f.id != "authentication" || auth != Auth::ApiKey)) {
                body.push(draw(self, &f, cx));
            }
            let note = match auth {
                Auth::Environment => Some("Resolved in the daemon's environment, not the browser's. This editor does not check whether the variable exists."),
                Auth::Helper => Some("Refreshes every 5 minutes by default and once after a 401. Takes precedence over apiKey when both are configured in JSON."),
                Auth::Stored => Some("The stored credential is hidden and will be kept. Choose another authentication method to replace or remove it."),
                Auth::None => Some("For local servers or gateways that do not require an API credential."),
                Auth::ApiKey => None,
            };
            if let Some(note) = note {
                body.push(caption(&theme, note).into_any_element());
            }
            // Model, with the endpoint's suggestions.
            for f in by(&|f| f.id == "model") {
                body.push(draw(self, &f, cx));
            }
            for f in by(&|f| f.group == Group::Model && f.id != "preset" && f.id != "model") {
                body.push(draw(self, &f, cx));
            }
            let open = editor.advanced;
            body.push(
                div()
                    .flex()
                    .child(
                        widgets::text_action(&theme, widgets::ActionTone::Quiet, if open { "▾ Advanced options" } else { "▸ Advanced options" })
                            .id("custom-model-advanced")
                            .on_click(cx.listener(|page, _, _, cx| {
                                if let Some(editor) = page.editor.as_mut() {
                                    editor.advanced = !editor.advanced;
                                }
                                cx.notify();
                            })),
                    )
                    .into_any_element(),
            );
            if open {
                if auth == Auth::ApiKey {
                    for f in by(&|f| f.id == "authentication") {
                        body.push(draw(self, &f, cx));
                    }
                }
                for group in [Group::AuthenticationOptions, Group::Display] {
                    for f in by(&|f| f.group == group) {
                        body.push(draw(self, &f, cx));
                    }
                }
                let custom = preset.id == form::CUSTOM.id;
                for f in by(&|f| f.group == Group::Advanced && !(custom && (f.id == "baseUrl" || f.id == "provider"))) {
                    body.push(draw(self, &f, cx));
                }
            }
        }
        // Stored secrets (`_t`): in Form, the key's own row is the auth choice.
        if editor.confirm_preset.is_none() {
            for path in state.retained_secrets() {
                if !json_mode && (path[0] == "apiKey" || path[0] == "apiKeyHelper") {
                    continue;
                }
                let name = secret_label(&path);
                let remove = path.clone();
                body.push(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(caption(&theme, format!("{name} is hidden and will be kept.")))
                        .child(
                            widgets::text_action(&theme, widgets::ActionTone::Quiet, format!("Remove stored {name}"))
                                .id(SharedString::from(format!("custom-model-remove-secret-{}", path.join("."))))
                                .on_click(cx.listener(move |page, _, _, cx| {
                                    if let Some(editor) = page.editor.as_mut() {
                                        editor.form.remove_secret(&remove);
                                        editor.dirty = true;
                                    }
                                    page.sync(None, cx);
                                    cx.notify();
                                })),
                        )
                        .into_any_element(),
                );
            }
        }
        if !json_mode
            && editor.confirm_preset.is_none()
            && let Some((_, message)) = &problem
        {
            body.push(error_text(&theme, message.clone()).into_any_element());
        }
        if let Some(error) = &editor.save_error {
            body.push(error_text(&theme, error.clone()).into_any_element());
        }

        let saving = editor.saving;
        let editing = editor.target.is_some();
        let mode_disabled = saving || editor.confirm_preset.is_some();
        let modes = [("Form", Mode::Form, !form_ok), ("JSON", Mode::Json, false)];
        let mode_toggle = div().flex().flex_row().gap(px(4.0)).children(modes.into_iter().map(|(name, mode, off)| {
            let selected = state.mode == mode;
            let disabled = mode_disabled || off;
            widgets::section_tab(&theme, selected, if selected { 1.0 } else { 0.0 }, SharedString::from(format!("custom-model-mode-{name}")), format!("custom-model-mode-{name}"))
                .child(SharedString::from(name))
                .when(disabled && !selected, |el| el.opacity(0.5))
                .when(!disabled, |el| el.on_click(cx.listener(move |page, _, _, cx| page.set_mode(mode, cx))))
        }));
        let card = popover::dialog_card(&theme)
            .w(px(if json_mode { 640.0 } else { 540.0 }))
            .child(popover::dialog_title(&theme, if editing { "Edit Custom Model" } else { "Add Custom Model" }))
            .child(div().mt(px(4.0)).child(caption(&theme, "Configure a provider and model on this computer.")))
            .child(div().mt(px(12.0)).flex().flex_row().justify_end().child(mode_toggle))
            .child(
                div()
                    .id("custom-model-fields")
                    .mt(px(12.0))
                    .max_h(viewport.height - px(220.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(14.0))
                    .children(body),
            )
            .child(
                div()
                    .mt(px(16.0))
                    .flex()
                    .flex_row()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        popover::btn_ghost(&theme, "Cancel", "custom-model-cancel")
                            .id("custom-model-cancel")
                            .when(saving, |el| el.opacity(0.5))
                            .on_click(cx.listener(|page, _, _, cx| page.close_editor(cx))),
                    )
                    .child(
                        popover::btn_primary(&theme, if saving { "Saving..." } else if editing { "Save Changes" } else { "Add Model" })
                            .id("custom-model-save")
                            .when(saving || editor.confirm_preset.is_some(), |el| el.opacity(0.5))
                            .on_click(cx.listener(|page, _, _, cx| page.save(cx))),
                    ),
            )
            .into_any_element();
        let _ = &editor.mode_select;
        Some(popover::modal("custom-model-dialog", viewport, card))
    }
}

impl Render for CustomModelsPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let viewport = window.viewport_size();
        let theme = Theme::of(cx).for_settings_surface();
        let count = match &self.listing {
            Loadable::Ready(listing) => Some(listing.models.len()),
            _ => None,
        };
        let list = self.render_list(&theme, cx);
        let usage = self.render_go_usage(&theme);
        div()
            .id("custom-models-host")
            .relative()
            .size_full()
            .child(
                div()
                    .id("custom-models")
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll.scroll)
                    .child(
                        widgets::page_column()
                            .child(widgets::page_header(&theme, "Custom Models", count))
                            .child(list)
                            .children(usage),
                    ),
            )
            .children(self.render_editor(viewport, window, cx))
            .children(self.render_delete(viewport, cx))
    }
}
