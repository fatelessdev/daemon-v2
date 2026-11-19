//! The custom model editor's rules, apart from drawing: the provider presets,
//! the authentication choice, the form's fields and what an edit does to the
//! model's configuration. Mirrors the Factory desktop app's editor
//! (`RQ`, `pMi`, `gMi`, `Ldr`, `uMi`, `VIe`, `Mdr`, R:138540-139550), whose
//! state is the model's JSON object; the drawing is `custom_models_page`.
//!
//! Daemon adds two presets, OpenCode Go and OpenCode Zen (deviation 106),
//! and leaves AWS Bedrock to JSON mode (deviation 107).
//!
//! Carried whole from the GPUI harness (crates/ui/src/harness/
//! custom_model_form.rs, frozen; findings 5.29 section 5): zgx's proxy
//! can't use crates/ui. The Custom Models page's list (B26e) uses its
//! `Summary` and `provider_label`; the editor (B26f) the rest.
use serde_json::{Map, Value, json};

pub const ANTHROPIC: &str = "anthropic";
pub const OPENAI: &str = "openai";
pub const CHAT_COMPLETIONS: &str = "generic-chat-completion-api";
const BEDROCK_CONVERSE: &str = "bedrock-converse";

/// The value of a choice that leaves the setting out (`CR`).
pub const USE_DEFAULT: &str = "__use-default__";

/// What OpenCode's gateway wants per conversation, filled by Droid with its
/// session id (`customModelHeaders.ts`).
pub const OPENCODE_SESSION_HEADER: &str = "x-opencode-session";
pub const SESSION_ID_PLACEHOLDER: &str = "{sessionId}";

/// One entry of the editor's Provider menu (`RQ`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Preset {
    pub id: &'static str,
    pub label: &'static str,
    pub provider: &'static str,
    pub base_url: &'static str,
    pub model_placeholder: &'static str,
    pub api_key_placeholder: &'static str,
    /// Set up with no credential (`isKeyless`).
    pub keyless: bool,
    /// Daemon: the provider's model list, for the Model suggestions.
    pub models_url: Option<&'static str>,
    /// Daemon: send OpenCode's session header (`{sessionId}`).
    pub session_header: bool,
}

pub const CUSTOM: Preset = Preset {
    id: "custom",
    label: "Other provider",
    provider: CHAT_COMPLETIONS,
    base_url: "",
    model_placeholder: "model-id",
    api_key_placeholder: "Your provider API key",
    keyless: false,
    models_url: None,
    session_header: false,
};

pub const OPENCODE_GO: Preset = Preset {
    id: "opencode-go",
    label: "OpenCode Go",
    provider: CHAT_COMPLETIONS,
    base_url: "https://opencode.ai/inference/go/openai/v1",
    model_placeholder: "deepseek-v4.1-flash",
    api_key_placeholder: "oc_sk_...",
    keyless: false,
    models_url: Some("https://opencode.ai/inference/go/v1/models"),
    session_header: true,
};

pub const PRESETS: [Preset; 7] = [
    Preset {
        id: "anthropic",
        label: "Anthropic",
        provider: ANTHROPIC,
        base_url: "https://api.anthropic.com",
        model_placeholder: "claude-sonnet-4-5",
        api_key_placeholder: "sk-ant-...",
        keyless: false,
        models_url: None,
        session_header: false,
    },
    Preset {
        id: "openai",
        label: "OpenAI",
        provider: OPENAI,
        base_url: "https://api.openai.com/v1",
        model_placeholder: "gpt-5-codex",
        api_key_placeholder: "sk-...",
        keyless: false,
        models_url: None,
        session_header: false,
    },
    Preset {
        id: "openrouter",
        label: "OpenRouter",
        provider: CHAT_COMPLETIONS,
        base_url: "https://openrouter.ai/api/v1",
        model_placeholder: "qwen/qwen3-coder",
        api_key_placeholder: "sk-or-...",
        keyless: false,
        models_url: None,
        session_header: false,
    },
    Preset {
        id: "ollama",
        label: "Ollama",
        provider: CHAT_COMPLETIONS,
        base_url: "http://localhost:11434/v1",
        model_placeholder: "qwen3:32b",
        api_key_placeholder: "Optional server credential",
        keyless: true,
        models_url: None,
        session_header: false,
    },
    OPENCODE_GO,
    Preset {
        id: "opencode-zen",
        label: "OpenCode Zen",
        provider: CHAT_COMPLETIONS,
        base_url: "https://opencode.ai/inference/openai/v1",
        model_placeholder: "deepseek-v4.1-flash",
        api_key_placeholder: "oc_sk_...",
        keyless: false,
        models_url: Some("https://opencode.ai/inference/v1/models"),
        session_header: true,
    },
    CUSTOM,
];

/// The API formats a form-edited model can speak (`_pe`).
pub const API_FORMATS: [(&str, &str); 3] = [
    (ANTHROPIC, "Anthropic Messages API"),
    (OPENAI, "OpenAI Responses API"),
    (CHAT_COMPLETIONS, "OpenAI-compatible (Chat Completions)"),
];

/// A row's provider as the list names it (`J3o`, `uci`).
pub fn provider_label(provider: &str, bedrock: bool) -> &str {
    if bedrock {
        return "AWS Bedrock";
    }
    match provider {
        ANTHROPIC => "Anthropic",
        OPENAI => "OpenAI",
        CHAT_COMPLETIONS => "OpenAI-compatible",
        BEDROCK_CONVERSE => "AWS Bedrock",
        other => other,
    }
}

/// Where the model's credential comes from (`Ff`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Auth {
    ApiKey,
    Environment,
    Helper,
    None,
    /// The saved credential, hidden by Droid, is kept.
    Stored,
}

impl Auth {
    pub fn label(self) -> &'static str {
        match self {
            Auth::ApiKey => "API key",
            Auth::Environment => "Environment variable",
            Auth::Helper => "Credential helper",
            Auth::None => "No API credential",
            Auth::Stored => "Keep stored credential",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Form,
    Json,
}

/// The form's sections (`kp`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Group {
    Model,
    Authentication,
    AuthenticationOptions,
    Display,
    Advanced,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Control {
    Text,
    Secret,
    Number,
    /// `(value, label)` options.
    Choice(Vec<(String, String)>),
    KeyValue(Vec<(String, String)>),
    JsonObject,
}

/// One control the form draws.
#[derive(Debug, Clone, PartialEq)]
pub struct Field {
    pub id: &'static str,
    pub group: Group,
    pub label: String,
    pub control: Control,
    pub helper: Option<String>,
    pub placeholder: Option<String>,
    pub value: String,
}

/// A redacted secret by its path in the configuration
/// (`CustomModelSecretPathSchema`).
pub type SecretPath = Vec<String>;

/// The editor's state (`Ldr` and `gMi`'s `t`): the configuration as JSON
/// text, how it is edited, and what Droid keeps hidden.
#[derive(Debug, Clone, PartialEq)]
pub struct FormState {
    pub json: String,
    pub mode: Mode,
    pub auth: Auth,
    pub auth_touched: bool,
    pub preserved: Vec<SecretPath>,
    pub editing: bool,
    /// The draft of the extra-arguments field while it isn't valid JSON yet.
    pub extra_args_draft: Option<String>,
}

fn pretty(config: &Map<String, Value>) -> String {
    serde_json::to_string_pretty(&Value::Object(config.clone())).unwrap_or_default()
}

/// A new model's configuration: the first preset's (`Nqt`).
pub fn default_json() -> String {
    let preset = &PRESETS[0];
    pretty(
        json!({"model": "", "provider": preset.provider, "baseUrl": preset.base_url, "apiKey": ""})
            .as_object()
            .expect("an object"),
    )
}

/// The configuration, when the text is a JSON object (`ZN`).
pub fn parse(json: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(json).ok()? {
        Value::Object(config) => Some(config),
        _ => None,
    }
}

fn str_of<'a>(config: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    config.get(key).and_then(Value::as_str)
}

/// The preset a configuration matches (`YTe`): same format and base URL, else
/// Other provider.
pub fn preset_of(config: Option<&Map<String, Value>>) -> &'static Preset {
    let provider = config.and_then(|c| str_of(c, "provider"));
    let base_url = config.and_then(|c| str_of(c, "baseUrl"));
    PRESETS
        .iter()
        .find(|p| p.id != CUSTOM.id && Some(p.provider) == provider && Some(p.base_url) == base_url)
        .unwrap_or(&CUSTOM)
}

fn env_reference(value: &str) -> Option<&str> {
    let name = value.strip_prefix("${")?.strip_suffix('}')?;
    let mut chars = name.chars();
    let first = chars.next()?;
    ((first.is_ascii_alphabetic() || first == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .then_some(name)
}

/// The variable a `${VAR}` value names (`lMi`).
pub fn env_var(value: &str) -> Option<&str> {
    env_reference(value)
}

/// How a configuration authenticates (`uMi`).
pub fn auth_of(config: Option<&Map<String, Value>>, preserved: &[SecretPath]) -> Auth {
    let config = config.cloned().unwrap_or_default();
    if config.contains_key("apiKeyHelper") {
        Auth::Helper
    } else if let Some(key) = str_of(&config, "apiKey") {
        if !key.is_empty() && env_reference(key).is_some() { Auth::Environment } else { Auth::ApiKey }
    } else if preserved.iter().any(|p| p.first().is_some_and(|k| k == "apiKey" || k == "apiKeyHelper")) {
        Auth::Stored
    } else {
        Auth::None
    }
}

/// Whether the form can edit this configuration (`VIe` for a model): an HTTP
/// format, string fields and headers; anything else stays in JSON.
pub fn form_supported(config: Option<&Map<String, Value>>) -> bool {
    let Some(config) = config else { return false };
    if config.contains_key("bedrock") {
        return false;
    }
    let format_ok = str_of(config, "provider").is_some_and(|p| API_FORMATS.iter().any(|(v, _)| *v == p));
    let headers_ok = match config.get("extraHeaders") {
        None => true,
        Some(Value::Object(h)) => h.values().all(Value::is_string),
        Some(_) => false,
    };
    let strings_ok = ["model", "displayName", "apiKey", "apiKeyHelper", "baseUrl", "id"]
        .iter()
        .all(|k| config.get(*k).is_none_or(Value::is_string));
    format_ok && headers_ok && strings_ok
}

impl FormState {
    /// Open the editor on `json`, a model's editable configuration or a new
    /// one's (`Ldr`, `V` in `dEc`).
    pub fn new(json: Option<String>, preserved: Vec<SecretPath>) -> Self {
        let editing = json.is_some();
        let json = json.unwrap_or_else(default_json);
        let config = parse(&json);
        Self {
            mode: if form_supported(config.as_ref()) { Mode::Form } else { Mode::Json },
            auth: auth_of(config.as_ref(), &preserved),
            auth_touched: false,
            preserved,
            editing,
            extra_args_draft: None,
            json,
        }
    }

    pub fn config(&self) -> Option<Map<String, Value>> {
        parse(&self.json)
    }

    pub fn preset(&self) -> &'static Preset {
        preset_of(self.config().as_ref())
    }

    /// The secrets still kept: those the configuration doesn't set again
    /// (`pze`, `Pdr`).
    pub fn retained_secrets(&self) -> Vec<SecretPath> {
        let Some(config) = self.config() else { return self.preserved.clone() };
        self.preserved
            .iter()
            .filter(|path| match path.as_slice() {
                [key] => !config.contains_key(key),
                [key, name] => match config.get(key) {
                    Some(Value::Object(inner)) if key == "extraHeaders" => {
                        !inner.keys().any(|k| k.eq_ignore_ascii_case(name))
                    }
                    Some(Value::Object(inner)) => !inner.contains_key(name),
                    _ => true,
                },
                _ => true,
            })
            .cloned()
            .collect()
    }

    fn write(&mut self, config: &Map<String, Value>, changes: Vec<(&str, Option<Value>)>) {
        let mut next = config.clone();
        for (key, value) in changes {
            match value {
                Some(value) => {
                    next.insert(key.to_owned(), value);
                }
                None => {
                    next.remove(key);
                }
            }
        }
        self.json = pretty(&next);
    }

    /// The JSON text was edited.
    pub fn set_json(&mut self, json: String) {
        self.json = json;
        self.mode = Mode::Json;
        self.extra_args_draft = None;
    }

    /// Switch between Form and JSON (`mode`); Form only when it can edit it.
    pub fn set_mode(&mut self, mode: Mode) {
        let config = self.config();
        if mode == Mode::Form && !form_supported(config.as_ref()) {
            return;
        }
        if mode == Mode::Form {
            self.auth_touched = true;
            self.auth = auth_of(config.as_ref(), &self.retained_secrets());
        } else {
            self.extra_args_draft = None;
        }
        self.mode = mode;
    }

    /// Remove a stored secret instead of keeping it (`remove-secret`).
    pub fn remove_secret(&mut self, path: &SecretPath) {
        if path.first().is_some_and(|k| k == "apiKey" || k == "apiKeyHelper") && self.auth == Auth::Stored {
            self.auth = Auth::None;
        }
        self.preserved.retain(|p| p != path);
    }

    /// Choose a provider preset (`gMi` "preset").
    pub fn set_preset(&mut self, preset: &Preset) {
        let Some(config) = self.config() else { return };
        let fresh = !self.editing
            && !self.auth_touched
            && str_of(&config, "apiKey").is_none_or(str::is_empty)
            && !config.contains_key("apiKeyHelper")
            && !self.retained_secrets().iter().any(|p| p[0] == "apiKey" || p[0] == "apiKeyHelper");
        let mut changes: Vec<(&str, Option<Value>)> = vec![
            ("provider", Some(json!(preset.provider))),
            ("bedrock", None),
            ("baseUrl", Some(json!(preset.base_url))),
        ];
        if preset.provider != ANTHROPIC && str_of(&config, "authMode") == Some("bearer") {
            changes.push(("authMode", None));
        }
        if fresh {
            changes.push(("apiKey", (!preset.keyless).then(|| json!(""))));
            self.auth = if preset.keyless { Auth::None } else { Auth::ApiKey };
        }
        // Daemon: OpenCode's session header comes and goes with its presets.
        let mut headers = match config.get("extraHeaders") {
            Some(Value::Object(h)) => h.clone(),
            _ => Map::new(),
        };
        let had = headers.len();
        headers.retain(|name, value| {
            !(name.eq_ignore_ascii_case(OPENCODE_SESSION_HEADER) && value == SESSION_ID_PLACEHOLDER)
        });
        if preset.session_header && !headers.keys().any(|k| k.eq_ignore_ascii_case(OPENCODE_SESSION_HEADER)) {
            headers.insert(OPENCODE_SESSION_HEADER.into(), json!(SESSION_ID_PLACEHOLDER));
        }
        if headers.len() != had || preset.session_header {
            changes.push(("extraHeaders", (!headers.is_empty()).then(|| Value::Object(headers))));
        }
        self.write(&config, changes);
    }

    /// Choose how the model authenticates (`gMi` "authentication").
    pub fn set_auth(&mut self, auth: Auth) {
        let Some(config) = self.config() else { return };
        self.auth_touched = true;
        if auth == self.auth {
            return;
        }
        self.auth = auth;
        if auth != Auth::Stored {
            self.preserved.retain(|p| p[0] != "apiKey" && p[0] != "apiKeyHelper");
        }
        self.write(
            &config,
            vec![
                ("apiKey", matches!(auth, Auth::ApiKey | Auth::Environment).then(|| json!(""))),
                ("apiKeyHelper", (auth == Auth::Helper).then(|| json!(""))),
                ("apiKeyHelperTtlMs", None),
            ],
        );
    }

    /// A field's new text or choice (`gMi` "field").
    pub fn set_field(&mut self, id: &str, value: &str) {
        let Some(config) = self.config() else { return };
        let Some(field) = fields(self).into_iter().find(|f| f.id == id) else { return };
        if let Control::Choice(options) = &field.control
            && !options.iter().any(|(v, _)| v == value)
        {
            return;
        }
        let change: Option<Value> = match id {
            "apiKey" => {
                self.auth_touched = true;
                self.preserved.retain(|p| p[0] != "apiKey" && p[0] != "apiKeyHelper");
                Some(json!(if self.auth == Auth::Environment && !value.is_empty() && !value.starts_with("${") {
                    format!("${{{value}}}")
                } else {
                    value.to_owned()
                }))
            }
            "provider" => {
                let mut changes = vec![("provider", Some(json!(value)))];
                if value != ANTHROPIC && str_of(&config, "authMode") == Some("bearer") {
                    changes.push(("authMode", None));
                }
                self.write(&config, changes);
                return;
            }
            "authMode" => (value != "provider-default").then(|| json!(value)),
            "extraArgs" => {
                self.extra_args_draft = Some(value.to_owned());
                (!value.is_empty()).then(|| serde_json::from_str(value).unwrap_or_else(|_| json!(value)))
            }
            _ if value.is_empty() => None,
            _ if matches!(field.control, Control::Choice(_)) && value == USE_DEFAULT => None,
            "enableThinking" | "noImageSupport" => Some(json!(value == "true")),
            _ if field.control == Control::Number && value.chars().all(|c| c.is_ascii_digit()) => {
                Some(value.parse::<u64>().map(Value::from).unwrap_or_else(|_| json!(value)))
            }
            _ => Some(json!(value)),
        };
        self.write(&config, vec![(id, change)]);
    }

    /// The headers' rows were edited (`gMi` "entries").
    pub fn set_headers(&mut self, entries: &[(String, String)]) {
        let Some(config) = self.config() else { return };
        let incomplete = entries.iter().enumerate().any(|(ix, (name, value))| {
            name.trim().is_empty()
                || value.is_empty()
                || entries[..ix].iter().any(|(other, _)| other.eq_ignore_ascii_case(name))
        });
        let value = if entries.is_empty() {
            None
        } else if incomplete {
            // Kept as rows until they are whole, so nothing typed is lost.
            Some(Value::Array(entries.iter().map(|(n, v)| json!({"name": n, "value": v})).collect()))
        } else {
            Some(Value::Object(entries.iter().map(|(n, v)| (n.clone(), json!(v))).collect()))
        };
        self.write(&config, vec![("extraHeaders", value)]);
    }
}

fn header_entries(value: Option<&Value>) -> Vec<(String, String)> {
    match value {
        Some(Value::Object(h)) => h.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned())).collect(),
        Some(Value::Array(rows)) => rows
            .iter()
            .map(|r| (r["name"].as_str().unwrap_or_default().to_owned(), r["value"].as_str().unwrap_or_default().to_owned()))
            .collect(),
        _ => Vec::new(),
    }
}

fn text_of(config: &Map<String, Value>, key: &str) -> String {
    match config.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn choice(options: &[(&str, &str)]) -> Control {
    Control::Choice(options.iter().map(|(v, l)| ((*v).to_owned(), (*l).to_owned())).collect())
}

fn default_or(config: &Map<String, Value>, key: &str) -> String {
    config.get(key).map_or_else(|| USE_DEFAULT.to_owned(), |_| text_of(config, key))
}

/// The form's fields, in Factory's order (`pMi` for a model): Provider, then
/// Authentication when the model has a credential choice, then the fields
/// `l6t` groups.
pub fn fields(state: &FormState) -> Vec<Field> {
    let Some(config) = state.config() else { return Vec::new() };
    if !form_supported(Some(&config)) {
        return Vec::new();
    }
    let preset = preset_of(Some(&config));
    let env = state.auth == Auth::Environment;
    let field = |id, group, label: &str, control, helper: Option<&str>, placeholder: Option<&str>, value| Field {
        id,
        group,
        label: label.to_owned(),
        control,
        helper: helper.map(str::to_owned),
        placeholder: placeholder.map(str::to_owned),
        value,
    };
    let mut out = vec![field(
        "preset",
        Group::Model,
        "Provider",
        Control::Choice(PRESETS.iter().map(|p| (p.id.to_owned(), p.label.to_owned())).collect()),
        None,
        None,
        preset.id.to_owned(),
    )];
    let mut auth_options: Vec<(String, String)> = [Auth::ApiKey, Auth::Environment, Auth::Helper, Auth::None]
        .iter()
        .map(|a| (format!("{a:?}"), a.label().to_owned()))
        .collect();
    if state.retained_secrets().iter().any(|p| p[0] == "apiKey" || p[0] == "apiKeyHelper") {
        auth_options.push((format!("{:?}", Auth::Stored), Auth::Stored.label().to_owned()));
    }
    out.push(field(
        "authentication",
        Group::Authentication,
        "Authentication",
        Control::Choice(auth_options),
        None,
        None,
        format!("{:?}", state.auth),
    ));
    let key = text_of(&config, "apiKey");
    if env || state.auth == Auth::ApiKey {
        out.push(field(
            "apiKey",
            Group::Authentication,
            if env { "Environment variable" } else { "API key" },
            if env { Control::Text } else { Control::Secret },
            Some(if env {
                "Resolved from the environment when Droid uses this model."
            } else {
                "Stored locally on this computer and never sent to Factory."
            }),
            Some(if env { "MODEL_API_KEY" } else { preset.api_key_placeholder }),
            if env { env_reference(&key).map_or(key.clone(), str::to_owned) } else { key },
        ));
    }
    if state.auth == Auth::Helper {
        out.push(field(
            "apiKeyHelper",
            Group::Authentication,
            "Credential helper command",
            Control::Text,
            Some("Runs on the computer using this model. Prints a token to stdout. Only use a command you trust."),
            Some("/usr/local/bin/mint-model-token"),
            text_of(&config, "apiKeyHelper"),
        ));
    }
    // The Model combobox (`dEc`): any id, the endpoint's list as suggestions.
    out.push(field(
        "model",
        Group::Model,
        "Model",
        Control::Text,
        Some("Use any model ID. Suggestions are not verified for your account."),
        Some("Search models or enter a model ID"),
        text_of(&config, "model"),
    ));
    if str_of(&config, "provider") == Some(ANTHROPIC) {
        out.push(field(
            "authMode",
            Group::AuthenticationOptions,
            "Send credential as",
            choice(&[("provider-default", "x-api-key (default)"), ("bearer", "Authorization: Bearer")]),
            None,
            None,
            str_of(&config, "authMode").unwrap_or("provider-default").to_owned(),
        ));
    }
    if state.auth == Auth::Helper {
        out.push(field(
            "apiKeyHelperTtlMs",
            Group::AuthenticationOptions,
            "Credential refresh interval (ms)",
            Control::Number,
            Some("Defaults to 300000 ms (5 minutes). FACTORY_API_KEY_HELPER_TTL_MS takes precedence."),
            Some("Use default"),
            text_of(&config, "apiKeyHelperTtlMs"),
        ));
    }
    out.push(field(
        "displayName",
        Group::Display,
        "Display name (optional)",
        Control::Text,
        None,
        Some("How this model appears in the model picker"),
        text_of(&config, "displayName"),
    ));
    out.push(field(
        "provider",
        Group::Advanced,
        "API format",
        choice(&API_FORMATS),
        None,
        None,
        text_of(&config, "provider"),
    ));
    out.push(field(
        "baseUrl",
        Group::Advanced,
        "Base URL",
        Control::Text,
        None,
        Some("https://api.provider.com/v1"),
        text_of(&config, "baseUrl"),
    ));
    out.push(field(
        "maxOutputTokens",
        Group::Advanced,
        "Max output tokens (optional)",
        Control::Number,
        Some("Maximum number of tokens in a model response. Leave blank to use the default."),
        Some("Use default"),
        text_of(&config, "maxOutputTokens"),
    ));
    out.push(field(
        "maxContextLimit",
        Group::Advanced,
        "Max context limit (optional)",
        Control::Number,
        Some("Input-token limit used to determine when Droid compacts the conversation."),
        Some("Use default"),
        text_of(&config, "maxContextLimit"),
    ));
    out.push(field(
        "id",
        Group::Advanced,
        "Custom model ID (optional)",
        Control::Text,
        Some("Identifier for programmatic access in Droid. Useful when configurations share the same provider Model ID."),
        Some("Use default"),
        text_of(&config, "id"),
    ));
    out.push(field(
        "enableThinking",
        Group::Advanced,
        "Thinking",
        choice(&[(USE_DEFAULT, "Use default"), ("true", "Enabled"), ("false", "Disabled")]),
        None,
        None,
        default_or(&config, "enableThinking"),
    ));
    out.push(field(
        "thinkingMaxTokens",
        Group::Advanced,
        "Thinking max tokens (optional)",
        Control::Number,
        None,
        Some("Use default"),
        text_of(&config, "thinkingMaxTokens"),
    ));
    out.push(field(
        "reasoningEffort",
        Group::Advanced,
        "Reasoning effort",
        choice(&[
            (USE_DEFAULT, "Use default"),
            ("none", "None"),
            ("dynamic", "Dynamic"),
            ("off", "Off"),
            ("minimal", "Minimal"),
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "Extra High"),
            ("max", "Max"),
        ]),
        None,
        None,
        default_or(&config, "reasoningEffort"),
    ));
    out.push(field(
        "noImageSupport",
        Group::Advanced,
        "Image support override",
        choice(&[(USE_DEFAULT, "Use default"), ("false", "Images supported"), ("true", "Images not supported")]),
        None,
        None,
        default_or(&config, "noImageSupport"),
    ));
    // Droid's daemon doesn't serve its model registry, so the menu has
    // Auto-detect and the saved choice only (deviation 108).
    let base = str_of(&config, "baseModelId").map(str::to_owned);
    let mut base_options = vec![(USE_DEFAULT.to_owned(), "Auto-detect".to_owned())];
    if let Some(base) = &base {
        base_options.push((base.clone(), base.clone()));
    }
    out.push(field(
        "baseModelId",
        Group::Model,
        "Behaves like",
        Control::Choice(base_options),
        Some("Built-in model whose tools, prompts, reasoning settings, and Script mode this model uses."),
        None,
        base.unwrap_or_else(|| USE_DEFAULT.to_owned()),
    ));
    out.push(field(
        "extraHeaders",
        Group::Advanced,
        "Extra request headers",
        Control::KeyValue(header_entries(config.get("extraHeaders"))),
        Some("Headers sent with requests to this model."),
        None,
        String::new(),
    ));
    out.push(field(
        "extraArgs",
        Group::Advanced,
        "Extra request arguments (JSON object)",
        Control::JsonObject,
        Some("Provider-specific request options. Nested JSON values are supported."),
        None,
        state.extra_args_draft.clone().unwrap_or_else(|| match config.get("extraArgs") {
            None => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(other) => other.to_string(),
        }),
    ));
    out
}

/// Why the configuration can't be saved yet, by field (`Mdr`, `Odr`); `""`
/// is the configuration as a whole.
pub fn validate(state: &FormState) -> Result<Map<String, Value>, (String, String)> {
    let err = |field: &str, message: &str| Err((field.to_owned(), message.to_owned()));
    let Some(config) = state.config() else {
        return err("", "Fix the JSON syntax to return to Form.");
    };
    if state.mode == Mode::Form {
        match state.auth {
            Auth::Helper if str_of(&config, "apiKeyHelper").is_none_or(str::is_empty) => {
                return err("apiKeyHelper", "Enter a credential helper command.");
            }
            Auth::Environment if str_of(&config, "apiKey").is_none_or(str::is_empty) => {
                return err("apiKey", "Enter an environment variable name.");
            }
            Auth::ApiKey if str_of(&config, "apiKey").is_none_or(str::is_empty) => {
                return err("apiKey", "Enter an API key or choose another authentication method.");
            }
            Auth::Environment if str_of(&config, "apiKey").is_some_and(|k| env_reference(k).is_none()) => {
                return err("apiKey", "Use an environment variable, not a literal API key.");
            }
            _ => {}
        }
    }
    if str_of(&config, "model").is_none_or(|m| m.trim().is_empty()) {
        return err("model", "Enter a model ID.");
    }
    if !config.contains_key("bedrock") {
        match str_of(&config, "baseUrl").map(str::trim) {
            None | Some("") => return err("baseUrl", "Enter a valid value."),
            Some(url) if !(url.starts_with("http://") || url.starts_with("https://")) || url::Url::parse(url).is_err() => {
                return err("baseUrl", "Enter a valid HTTP or HTTPS base URL.");
            }
            _ => {}
        }
    }
    if str_of(&config, "apiKey") == Some("") && state.mode == Mode::Json {
        return err("apiKey", "Omit apiKey for a keyless endpoint.");
    }
    for key in ["maxContextLimit", "maxOutputTokens", "thinkingMaxTokens", "apiKeyHelperTtlMs"] {
        if config.get(key).is_some_and(|v| v.as_u64().is_none_or(|n| n == 0)) {
            return err(key, "Enter a valid value.");
        }
    }
    match config.get("extraHeaders") {
        None => {}
        Some(Value::Object(headers)) => {
            let names: Vec<&String> = headers.keys().collect();
            if names.iter().any(|n| n.trim().is_empty()) || !headers.values().all(Value::is_string) {
                return err("extraHeaders", "Enter a valid value.");
            }
            if names.iter().enumerate().any(|(i, n)| names[..i].iter().any(|o| o.eq_ignore_ascii_case(n))) {
                return err("extraHeaders", "Header names must be unique regardless of case.");
            }
        }
        Some(_) => return err("extraHeaders", "Enter a valid value."),
    }
    if config.get("extraArgs").is_some_and(|v| !v.is_object()) {
        return err("extraArgs", "Enter a valid value.");
    }
    Ok(config)
}

/// What a row of Droid's `list_custom_models` says about itself.
#[derive(Debug, Clone, PartialEq)]
pub struct Summary {
    pub raw_index: u64,
    pub model: String,
    pub display_name: Option<String>,
    pub provider: String,
    pub base_url: Option<String>,
    pub api_key_mask: Option<String>,
    pub bedrock: bool,
    pub valid: bool,
    pub editable: Option<Map<String, Value>>,
    pub redacted: Vec<SecretPath>,
}

impl Summary {
    pub fn from_value(row: &Value) -> Option<Self> {
        Some(Self {
            raw_index: row["rawIndex"].as_u64()?,
            model: row["model"].as_str()?.to_owned(),
            display_name: row["displayName"].as_str().map(str::to_owned),
            provider: row["provider"].as_str().unwrap_or_default().to_owned(),
            base_url: row["baseUrl"].as_str().map(str::to_owned),
            api_key_mask: row["apiKeyMask"].as_str().map(str::to_owned),
            bedrock: row["hasBedrockConfig"].as_bool().unwrap_or(false),
            valid: row["isValid"].as_bool().unwrap_or(true),
            editable: row["editableConfig"].as_object().cloned(),
            redacted: row["redactedSecrets"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| p.as_array().map(|p| p.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()))
                .collect(),
        })
    }

    pub fn name(&self) -> &str {
        self.display_name.as_deref().unwrap_or(&self.model)
    }
}

/// The ids Droid's model picker gives these rows, in order
/// (`buildCustomModelId`, `getStableCustomModelEntries`): `custom:<name>-<n>`
/// with `n` counting earlier rows of the same name, or `custom:<id>` for a
/// row that names its own.
pub fn picker_ids(rows: &[Summary]) -> Vec<String> {
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    rows.iter()
        .map(|row| {
            let key = row.name().split_whitespace().collect::<Vec<_>>().join("-");
            let count = seen.entry(key.clone()).or_default();
            let index = *count;
            *count += 1;
            match row.editable.as_ref().and_then(|c| str_of(c, "id")).filter(|id| !id.is_empty()) {
                Some(id) if id.starts_with("custom:") => id.to_owned(),
                Some(id) => format!("custom:{id}"),
                None => format!("custom:{key}-{index}"),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> FormState {
        FormState::new(None, Vec::new())
    }

    #[test]
    fn a_new_model_starts_on_anthropic_with_a_key() {
        let state = state();
        assert_eq!(state.mode, Mode::Form);
        assert_eq!(state.auth, Auth::ApiKey);
        assert_eq!(state.preset().id, "anthropic");
        assert!(!state.editing);
    }

    #[test]
    fn the_opencode_go_preset_sets_its_endpoint_and_session_header() {
        let mut state = state();
        state.set_preset(&OPENCODE_GO);
        let config = state.config().unwrap();
        assert_eq!(config["provider"], CHAT_COMPLETIONS);
        assert_eq!(config["baseUrl"], OPENCODE_GO.base_url);
        assert_eq!(config["extraHeaders"][OPENCODE_SESSION_HEADER], SESSION_ID_PLACEHOLDER);
        assert_eq!(state.preset().id, "opencode-go");
        // Leaving OpenCode takes the header with it.
        state.set_preset(&PRESETS[1]);
        assert!(state.config().unwrap().get("extraHeaders").is_none());
    }

    #[test]
    fn a_keyless_preset_drops_the_key_until_touched() {
        let mut state = state();
        state.set_preset(PRESETS.iter().find(|p| p.keyless).unwrap());
        assert_eq!(state.auth, Auth::None);
        assert!(state.config().unwrap().get("apiKey").is_none());
        state.set_auth(Auth::ApiKey);
        state.set_field("apiKey", "sk-1");
        state.set_preset(&PRESETS[0]);
        assert_eq!(state.config().unwrap()["apiKey"], "sk-1");
    }

    #[test]
    fn an_environment_variable_is_saved_as_a_reference() {
        let mut state = state();
        state.set_auth(Auth::Environment);
        state.set_field("apiKey", "OPENCODE_API_KEY");
        assert_eq!(state.config().unwrap()["apiKey"], "${OPENCODE_API_KEY}");
        let key = fields(&state).into_iter().find(|f| f.id == "apiKey").unwrap();
        assert_eq!(key.value, "OPENCODE_API_KEY");
        assert_eq!(auth_of(state.config().as_ref(), &[]), Auth::Environment);
    }

    #[test]
    fn choices_numbers_and_defaults_write_like_factorys() {
        let mut state = state();
        state.set_field("maxOutputTokens", "32000");
        state.set_field("enableThinking", "true");
        state.set_field("reasoningEffort", "xhigh");
        state.set_field("reasoningEffort", "bogus");
        let config = state.config().unwrap();
        assert_eq!(config["maxOutputTokens"], 32000);
        assert_eq!(config["enableThinking"], true);
        assert_eq!(config["reasoningEffort"], "xhigh");
        state.set_field("reasoningEffort", USE_DEFAULT);
        state.set_field("maxOutputTokens", "");
        let config = state.config().unwrap();
        assert!(!config.contains_key("reasoningEffort") && !config.contains_key("maxOutputTokens"));
    }

    #[test]
    fn validation_names_the_first_problem() {
        let mut state = state();
        assert_eq!(validate(&state).unwrap_err().0, "apiKey");
        state.set_field("apiKey", "sk-1");
        assert_eq!(validate(&state).unwrap_err(), ("model".into(), "Enter a model ID.".into()));
        state.set_field("model", "claude-sonnet-4-5");
        assert!(validate(&state).is_ok());
        state.set_headers(&[("X-A".into(), "1".into()), ("x-a".into(), "2".into())]);
        assert_eq!(validate(&state).unwrap_err().0, "extraHeaders");
    }

    #[test]
    fn stored_secrets_are_kept_until_replaced_or_removed() {
        let json = r#"{"model":"m","provider":"generic-chat-completion-api","baseUrl":"https://x.test/v1"}"#;
        let mut state = FormState::new(Some(json.into()), vec![vec!["apiKey".into()]]);
        assert_eq!(state.auth, Auth::Stored);
        assert!(validate(&state).is_ok());
        state.set_auth(Auth::ApiKey);
        assert!(state.retained_secrets().is_empty());
        let mut kept = FormState::new(Some(json.into()), vec![vec!["extraHeaders".into(), "x-opencode-session".into()]]);
        assert_eq!(kept.retained_secrets().len(), 1);
        kept.set_headers(&[("X-OpenCode-Session".into(), "{sessionId}".into())]);
        assert!(kept.retained_secrets().is_empty());
    }

    #[test]
    fn bedrock_stays_in_json() {
        let state = FormState::new(Some(r#"{"model":"m","provider":"anthropic","bedrock":{}}"#.into()), Vec::new());
        assert_eq!(state.mode, Mode::Json);
        assert!(fields(&state).is_empty());
    }

    #[test]
    fn picker_ids_follow_droids_naming() {
        let row = |name: Option<&str>, model: &str, id: Option<&str>| Summary {
            raw_index: 0,
            model: model.into(),
            display_name: name.map(str::to_owned),
            provider: CHAT_COMPLETIONS.into(),
            base_url: None,
            api_key_mask: None,
            bedrock: false,
            valid: true,
            editable: id.map(|id| json!({"id": id}).as_object().unwrap().clone()),
            redacted: Vec::new(),
        };
        let rows = [
            row(Some("DeepSeek V4.1 Flash"), "deepseek-v4.1-flash", None),
            row(None, "glm-5.3", None),
            row(Some("DeepSeek V4.1 Flash"), "deepseek-v4.1-flash", None),
            row(None, "x", Some("mine")),
        ];
        assert_eq!(
            picker_ids(&rows),
            ["custom:DeepSeek-V4.1-Flash-0", "custom:glm-5.3-0", "custom:DeepSeek-V4.1-Flash-1", "custom:mine"]
        );
    }
}
