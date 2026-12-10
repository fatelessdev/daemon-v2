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
fn the_opencode_go_preset_sets_its_endpoint_and_no_session_header() {
    let mut state = state();
    state.set_preset(&OPENCODE_GO);
    let config = state.config().unwrap();
    assert_eq!(config["provider"], CHAT_COMPLETIONS);
    assert_eq!(config["baseUrl"], OPENCODE_GO.base_url);
    // Droid adds `x-opencode-session` itself, only when the model sets no
    // such header (droid `provider/opencode/index.ts`): a preset header
    // would replace the session id with its own text.
    assert!(config.get("extraHeaders").is_none());
    assert_eq!(state.preset().id, "opencode-go");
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
