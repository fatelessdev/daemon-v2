//! Daemon: the Custom Models editor (findings 5.29, B26f), Factory's
//! `dEc`/`phn` (R:609486, layout; `cEc` the provider-change confirm) over
//! the rules carried in custom_model_form.rs, drawn on zgx as a Settings
//! sub page (5.29 Q7). The proxy keeps the open editor and answers with
//! what to draw, in the GPUI editor's order (crates/ui/src/harness/
//! custom_models_page.rs `render_editor`): the provider and its endpoint,
//! the authentication and its note, the model and its suggestions, the
//! rest of the Model group, "Advanced options" and what it holds, the
//! stored secrets, the first problem, the save's error.

use serde_json::{Map, Value as Json, json};

use super::custom_model_form::{self as form, Auth, Control, Field, FormState, Group, Mode, Preset, Summary};

/// A save on a revision Droid has moved past (`staleRevisionError`);
/// Droid's `CustomModelsConflictError` says it "changed on disk".
pub const STALE: &str = "Close and reopen the editor to load the latest configuration.";
/// `failedToSaveCustomModel`, when Droid gives no words (`Nxt`).
pub const SAVE_FAILED: &str = "Failed to save custom model";

pub struct Editor {
    pub form: FormState,
    /// The row edited (`rawIndex`, `model`), none for a new one.
    pub target: Option<(u64, String)>,
    pub revision: String,
    pub dirty: bool,
    pub unsaved_changes: bool,
    pub advanced: bool,
    pub show_errors: bool,
    /// A provider picked over an edited form, waiting on `cEc`'s answer.
    pub confirm: Option<&'static Preset>,
    pub suggestions: Vec<String>,
    pub suggestions_from: Option<&'static str>,
    pub save_error: Option<String>,
}

fn auth_from(value: &str) -> Option<Auth> {
    [Auth::ApiKey, Auth::Environment, Auth::Helper, Auth::None, Auth::Stored].into_iter().find(|a| format!("{a:?}") == value)
}

/// A stored secret's name (`_t`'s labels).
fn secret_label(path: &[String]) -> String {
    match path {
        [key] if key == "apiKey" => "API key".into(),
        [key] if key == "apiKeyHelper" => "Credential helper".into(),
        [key, name] if key == "extraHeaders" => format!("Header {name}"),
        [key, name] if key == "bedrock" && name == "awsAuthRefresh" => "Bedrock authentication refresh command".into(),
        [key, ..] if key == "bedrock" => "Bedrock credentials command".into(),
        other => other.join("."),
    }
}

/// What each authentication says under its choice (`Te`).
fn auth_note(auth: Auth) -> Option<&'static str> {
    match auth {
        Auth::Environment => Some("Resolved in the daemon's environment, not the browser's. This editor does not check whether the variable exists."),
        Auth::Helper => Some("Refreshes every 5 minutes by default and once after a 401. Takes precedence over apiKey when both are configured in JSON."),
        Auth::Stored => Some("The stored credential is hidden and will be kept. Choose another authentication method to replace or remove it."),
        Auth::None => Some("For local servers or gateways that do not require an API credential."),
        Auth::ApiKey => None,
    }
}

fn base_url(config: &Map<String, Json>) -> Option<&str> {
    config.get("baseUrl").and_then(Json::as_str).filter(|u| !u.is_empty())
}

impl Editor {
    /// The editor on `row` (none: a new model) at the list's `revision`;
    /// a row Droid gives no editable configuration can't be opened (`S` in
    /// `ZFo`).
    pub fn open(row: Option<&Summary>, revision: &str) -> Option<Self> {
        if row.is_some_and(|r| r.editable.is_none()) {
            return None;
        }
        let json = row.and_then(|r| r.editable.clone()).map(|c| serde_json::to_string_pretty(&Json::Object(c)).unwrap_or_default());
        let form = FormState::new(json, row.map(|r| r.redacted.clone()).unwrap_or_default());
        Some(Self {
            dirty: row.is_some() || !form.preserved.is_empty(),
            unsaved_changes: false,
            form,
            target: row.map(|r| (r.raw_index, r.model.clone())),
            revision: revision.to_owned(),
            advanced: false,
            show_errors: false,
            confirm: None,
            suggestions: Vec::new(),
            suggestions_from: None,
            save_error: None,
        })
    }

    /// One change from the page: `{field, value}`, `{preset}`,
    /// `{confirm: bool}`, `{auth}`, `{mode}`, `{json}`, `{format: true}`,
    /// `{headers: [[name, value]…]}`, `{remove_secret: path}`,
    /// `{advanced: bool}`, `{suggestion}`.
    pub fn edit(&mut self, change: &Json) {
        let text = |key: &str| change[key].as_str().unwrap_or_default().to_owned();
        if let Some(id) = change["field"].as_str() {
            // (The environment variable's field is the key's, as Factory's.)
            let id = if id == "apiKeyEnv" { "apiKey" } else { id };
            self.form.set_field(id, &text("value"));
        } else if let Some(id) = change["preset"].as_str() {
            let Some(preset) = form::PRESETS.iter().find(|p| p.id == id) else { return };
            if preset.id == self.form.preset().id {
                return;
            }
            if self.dirty {
                self.confirm = Some(preset);
                return;
            }
            self.apply(preset);
        } else if let Some(yes) = change["confirm"].as_bool() {
            match self.confirm.take() {
                Some(preset) if yes => {
                    self.apply(preset);
                    self.unsaved_changes = true;
                }
                _ => {}
            }
            return;
        } else if let Some(auth) = change["auth"].as_str().and_then(auth_from) {
            self.form.set_auth(auth);
        } else if let Some(mode) = change["mode"].as_str() {
            self.form.set_mode(if mode == "json" { Mode::Json } else { Mode::Form });
            return;
        } else if change.get("json").is_some() {
            let json = text("json");
            if json == self.form.json {
                return;
            }
            self.form.set_json(json);
        } else if change["format"] == true {
            if let Some(config) = self.form.config() {
                self.form.set_json(serde_json::to_string_pretty(&Json::Object(config)).unwrap_or_default());
            }
            return;
        } else if let Some(rows) = change["headers"].as_array() {
            let entries: Vec<(String, String)> = rows
                .iter()
                .map(|r| (r[0].as_str().unwrap_or_default().to_owned(), r[1].as_str().unwrap_or_default().to_owned()))
                .collect();
            self.form.set_headers(&entries);
        } else if let Some(path) = change["remove_secret"].as_array() {
            let path: Vec<String> = path.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect();
            self.form.remove_secret(&path);
        } else if let Some(open) = change["advanced"].as_bool() {
            self.advanced = open;
            return;
        } else if let Some(model) = change["suggestion"].as_str() {
            self.form.set_field("model", model);
        } else {
            return;
        }
        self.dirty = true;
        self.unsaved_changes = true;
    }

    /// Switch provider (`Ie`): a custom one opens Advanced so its endpoint
    /// shows.
    fn apply(&mut self, preset: &'static Preset) {
        self.form.set_preset(preset);
        if preset.id == form::CUSTOM.id {
            self.advanced = true;
        }
    }

    /// The endpoint whose models to suggest, when it changed since last
    /// asked, and the key to ask with (Daemon: an OpenCode preset's list,
    /// deviation 108).
    pub fn wants_suggestions(&mut self) -> Option<(&'static str, Option<String>)> {
        let url = self.form.preset().models_url;
        if url == self.suggestions_from && (url.is_none() || !self.suggestions.is_empty()) {
            return None;
        }
        self.suggestions_from = url;
        self.suggestions.clear();
        let key = self
            .form
            .config()
            .and_then(|c| c.get("apiKey").and_then(Json::as_str).map(str::to_owned))
            .filter(|k| !k.is_empty() && form::env_var(k).is_none());
        url.map(|url| (url, key))
    }

    fn field(&self, f: &Field, problem: Option<&(String, String)>) -> Json {
        let (kind, options, entries) = match &f.control {
            Control::Text => ("text", Json::Null, Json::Null),
            Control::Secret => ("secret", Json::Null, Json::Null),
            Control::Number => ("number", Json::Null, Json::Null),
            Control::Choice(options) => ("choice", json!(options.iter().map(|(v, l)| json!({ "value": v, "label": l })).collect::<Vec<_>>()), Json::Null),
            Control::KeyValue(rows) => ("headers", Json::Null, json!(rows.iter().map(|(n, v)| json!([n, v])).collect::<Vec<_>>())),
            Control::JsonObject => ("json", Json::Null, Json::Null),
        };
        let id = if f.id == "apiKey" && self.form.auth == Auth::Environment { "apiKeyEnv" } else { f.id };
        let error = problem.filter(|(at, _)| at == f.id && self.show_errors).map(|(_, m)| m.clone());
        let suggestions = if f.id == "model" { json!(self.suggestions) } else { json!([]) };
        json!({
            "kind": "field", "id": id, "label": f.label, "type": kind, "options": options, "entries": entries,
            "value": f.value, "helper": f.helper, "placeholder": f.placeholder, "error": error, "suggestions": suggestions,
        })
    }

    /// What the page draws.
    pub fn view(&self) -> Json {
        let state = &self.form;
        let json_mode = state.mode == Mode::Json;
        let config = state.config();
        let form_ok = form::form_supported(config.as_ref());
        let problem = form::validate(state).err();
        let mut items: Vec<Json> = Vec::new();
        let note = |text: &str| json!({ "kind": "note", "text": text });
        let confirm = self.confirm.map(|preset| {
            let before = config.clone().unwrap_or_default();
            let mut after_state = state.clone();
            after_state.set_preset(preset);
            let after = after_state.config().unwrap_or_default();
            let url = |c: &Map<String, Json>| base_url(c).unwrap_or("Not set").to_owned();
            let format = |c: &Map<String, Json>| {
                let provider = c.get("provider").and_then(Json::as_str).unwrap_or_default();
                form::API_FORMATS.iter().find(|(v, _)| *v == provider).map_or(provider.to_owned(), |(_, l)| (*l).to_owned())
            };
            json!({
                "title": format!("Change provider to {}?", preset.label),
                "endpoint": format!("Endpoint: {} → {}", url(&before), url(&after)),
                "format": format!("API format: {} → {}", format(&before), format(&after)),
                "bearer": before.contains_key("authMode") && !after.contains_key("authMode"),
            })
        });
        if confirm.is_none() && !json_mode {
            let fields = form::fields(state);
            let by = |keep: &dyn Fn(&Field) -> bool| fields.iter().filter(|f| keep(f)).map(|f| self.field(f, problem.as_ref())).collect::<Vec<_>>();
            let preset = state.preset();
            let auth = state.auth;
            items.extend(by(&|f| f.id == "preset"));
            if preset.id != form::CUSTOM.id {
                let url = config.as_ref().and_then(base_url).unwrap_or("Not set");
                items.push(note(&format!("Endpoint: {url}")));
            } else {
                items.extend(by(&|f| f.id == "baseUrl" || f.id == "provider"));
            }
            items.extend(by(&|f| f.group == Group::Authentication && (f.id != "authentication" || auth != Auth::ApiKey)));
            if let Some(text) = auth_note(auth) {
                items.push(note(text));
            }
            items.extend(by(&|f| f.id == "model"));
            items.extend(by(&|f| f.group == Group::Model && f.id != "preset" && f.id != "model"));
            items.push(json!({ "kind": "advanced", "open": self.advanced }));
            if self.advanced {
                if auth == Auth::ApiKey {
                    items.extend(by(&|f| f.id == "authentication"));
                }
                items.extend(by(&|f| f.group == Group::AuthenticationOptions));
                items.extend(by(&|f| f.group == Group::Display));
                let custom = preset.id == form::CUSTOM.id;
                items.extend(by(&|f| f.group == Group::Advanced && !(custom && (f.id == "baseUrl" || f.id == "provider"))));
            }
        }
        if confirm.is_none() {
            for path in state.retained_secrets() {
                if !json_mode && (path[0] == "apiKey" || path[0] == "apiKeyHelper") {
                    continue;
                }
                let name = secret_label(&path);
                items.push(json!({ "kind": "secret", "path": path, "text": format!("{name} is hidden and will be kept."), "action": format!("Remove stored {name}") }));
            }
        }
        let form_problem = if !json_mode && confirm.is_none() && self.show_errors { problem.as_ref().map(|(_, m)| m.clone()) } else { None };
        let editing = self.target.is_some();
        let target = self.target.as_ref().map(|(index, model)| {
            json!({ "index": index, "model": model, "revision": self.revision })
        });
        let can_test = editing && !self.unsaved_changes;
        json!({
            "title": if editing { "Edit Custom Model" } else { "Add Custom Model" },
            "save": if editing { "Save Changes" } else { "Add Model" },
            "mode": if json_mode { "json" } else { "form" },
            "form_ok": form_ok,
            "json": state.json,
            "json_hint": if json_mode { problem.as_ref().map_or("Edit one model object. Omit overrides to use Droid's defaults.".to_owned(), |(_, m)| m.clone()) } else { String::new() },
            "json_note": if json_mode && !form_ok { json!(if config.is_some() { "This configuration is edited in JSON." } else { "Fix the JSON syntax to return to Form." }) } else { Json::Null },
            "confirm": confirm,
            "items": items,
            "problem": form_problem,
            "save_error": self.save_error,
            "target": target,
            "can_test": can_test,
            "unsaved_changes": self.unsaved_changes,
        })
    }

    /// Save (`je`, then `x` in `ZFo`): the upsert's parameters, or none
    /// when the form has a problem (shown from now on, Advanced opened when
    /// it lies there).
    pub fn save(&mut self) -> Option<Json> {
        if self.confirm.is_some() {
            return None;
        }
        self.show_errors = true;
        self.save_error = None;
        let config = match form::validate(&self.form) {
            Ok(config) => config,
            Err((field, _)) => {
                if self.form.mode == Mode::Form
                    && form::fields(&self.form).iter().any(|f| f.id == field && matches!(f.group, Group::Advanced | Group::Display | Group::AuthenticationOptions))
                {
                    self.advanced = true;
                }
                return None;
            }
        };
        let mut params = json!({
            "model": config.get("model").cloned().unwrap_or_default(),
            "provider": config.get("provider").cloned().unwrap_or_default(),
            "configuration": Json::Object(config),
            "preservedSecrets": self.form.retained_secrets(),
            "expectedRevision": self.revision,
        });
        if let Some((index, model)) = &self.target {
            params["rawIndex"] = json!(index);
            params["expectedModel"] = json!(model);
        }
        Some(params)
    }

    /// A save Droid refused: its words, a stale revision's asking to reopen.
    pub fn failed(&mut self, error: &str) {
        let error = if error.trim().is_empty() { SAVE_FAILED.to_owned() } else { error.to_owned() };
        self.save_error = Some(if error.contains("changed on disk") { format!("{error}. {STALE}") } else { error });
    }
}

/// OpenCode Go's endpoints (crates/harness/src/droid/opencode.rs
/// `GO_BASE_URL`, `is_go_base_url`).
const GO_BASE_URL: &str = "https://opencode.ai/inference/go";

/// Whether a base URL is OpenCode Go's (the allowance covers only those).
pub fn is_go_base_url(url: &str) -> bool {
    let url = url.trim().trim_end_matches('/');
    url == GO_BASE_URL || url.starts_with(&format!("{GO_BASE_URL}/"))
}

/// The OpenCode Go credential Daemon keeps for the allowance, from a saved
/// configuration on Go's endpoint (`SetOpenCodeGoKey`; deviation 109).
pub fn go_key(params: &Json) -> Option<Json> {
    let config = &params["configuration"];
    if !is_go_base_url(config["baseUrl"].as_str()?) {
        return None;
    }
    let key = config["apiKey"].as_str().filter(|k| !k.is_empty())?;
    Some(match form::env_var(key) {
        Some(var) => json!({ "env": var }),
        None => json!({ "apiKey": key }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn drawn(state: &FormState) -> Vec<(&'static str, String)> {
        form::fields(state).into_iter().map(|f| (f.id, f.value)).collect()
    }

    proptest! {
        /// A model made in the form comes back as it was made: for any
        /// provider, authentication and fields that save, its configuration
        /// opened again (as Droid hands it back, or through JSON mode) draws
        /// the same fields and saves the same configuration (5.29 B26f;
        /// Factory's `Ldr` opening what `gMi` wrote).
        #[test]
        fn a_saved_form_opens_again_as_it_was(
            preset in 0..form::PRESETS.len(),
            auth in 0..4usize,
            model in "[a-z0-9][a-z0-9.-]{0,10}",
            secret in "[A-Za-z0-9_]{1,10}",
            name in prop::option::of("[A-Za-z][A-Za-z0-9 ]{0,10}"),
            tokens in prop::option::of(1u32..200_000),
            url in "https://[a-z]{1,8}[.]example/v[0-9]",
        ) {
            let mut e = Editor::open(None, "r1").unwrap();
            e.edit(&json!({ "preset": form::PRESETS[preset].id }));
            let auth = [Auth::ApiKey, Auth::Environment, Auth::Helper, Auth::None][auth];
            e.edit(&json!({ "auth": format!("{auth:?}") }));
            let fields: Vec<&str> = form::fields(&e.form).iter().map(|f| f.id).collect();
            if fields.contains(&"baseUrl") && form::PRESETS[preset].id == form::CUSTOM.id {
                e.edit(&json!({ "field": "baseUrl", "value": url }));
            }
            e.edit(&json!({ "field": "model", "value": model }));
            match auth {
                Auth::ApiKey => e.edit(&json!({ "field": "apiKey", "value": secret })),
                Auth::Environment => e.edit(&json!({ "field": "apiKeyEnv", "value": format!("${{{}}}", secret.to_uppercase()) })),
                Auth::Helper => e.edit(&json!({ "field": "apiKeyHelper", "value": format!("echo {secret}") })),
                _ => {}
            }
            if let Some(name) = &name {
                e.edit(&json!({ "field": "displayName", "value": name }));
            }
            if let Some(tokens) = tokens {
                e.edit(&json!({ "field": "maxOutputTokens", "value": tokens.to_string() }));
            }
            let Some(params) = e.save() else {
                return Err(TestCaseError::reject(format!("{:?}", form::validate(&e.form).err())));
            };
            let saved = params["configuration"].as_object().cloned().unwrap();
            let before = drawn(&e.form);

            let reopened = FormState::new(Some(serde_json::to_string_pretty(&Json::Object(saved.clone())).unwrap()), Vec::new());
            prop_assert_eq!(reopened.auth, auth);
            prop_assert_eq!(drawn(&reopened), before.clone());
            prop_assert_eq!(form::validate(&reopened).ok(), Some(saved.clone()));

            e.edit(&json!({ "mode": "json" }));
            e.edit(&json!({ "mode": "form" }));
            prop_assert_eq!(drawn(&e.form), before);
            prop_assert_eq!(e.save().map(|p| p["configuration"].clone()), Some(Json::Object(saved)));
        }
    }

    #[test]
    fn can_test_tracks_saved_target_and_unsaved_edits() {
        let new_editor = Editor::open(None, "r1").unwrap();
        let new_view = new_editor.view();
        assert_eq!(new_view["target"], Json::Null);
        assert_eq!(new_view["can_test"], false);
        assert_eq!(new_view["unsaved_changes"], false);

        let row = Summary::from_value(&json!({
            "rawIndex": 0,
            "model": "kimi-k3",
            "displayName": "Kimi",
            "provider": "generic-chat-completion-api",
            "baseUrl": "https://api.example.com/v1",
            "apiKeyMask": "••••abcd",
            "isValid": true,
            "editableConfig": {
                "model": "kimi-k3",
                "displayName": "Kimi",
                "provider": "generic-chat-completion-api",
                "baseUrl": "https://api.example.com/v1"
            },
            "redactedSecrets": [["apiKey"]]
        }))
        .unwrap();
        let mut editor = Editor::open(Some(&row), "r3").unwrap();
        let view = editor.view();
        assert_eq!(view["target"], json!({ "index": 0, "model": "kimi-k3", "revision": "r3" }));
        assert_eq!(view["can_test"], true);
        assert_eq!(view["unsaved_changes"], false);

        // Non-mutating UI toggles preserve can_test.
        editor.edit(&json!({ "advanced": true }));
        editor.edit(&json!({ "mode": "json" }));
        editor.edit(&json!({ "format": true }));
        editor.edit(&json!({ "mode": "form" }));
        assert_eq!(editor.view()["can_test"], true);

        // Editing a field marks unsaved_changes and disables testing until saved.
        editor.edit(&json!({ "field": "model", "value": "kimi-k4" }));
        let edited = editor.view();
        assert_eq!(edited["unsaved_changes"], true);
        assert_eq!(edited["can_test"], false);
    }
}
