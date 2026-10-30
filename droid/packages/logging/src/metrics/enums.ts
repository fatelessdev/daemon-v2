// Make sure to prefix related metrics with the same prefix.

/**
 * Instrument kind for a metric emission, derived from which Metrics facade
 * method was called (addToCounter / setGauge / recordHistogram).
 */
export enum AggregatedMetricKind {
  Counter = 'counter',
  Gauge = 'gauge',
  Histogram = 'histogram',
}

export enum AuthCallbackMetricKind {
  CodeMissingVerifier = 'code_missing_verifier',
  CodeWithVerifier = 'code_with_verifier',
  Empty = 'empty',
  Error = 'error',
  NotCallback = 'not_callback',
  StateOnly = 'state_only',
}

export enum AuthCallbackNavigationType {
  BackForward = 'back_forward',
  Navigate = 'navigate',
  Prerender = 'prerender',
  Reload = 'reload',
  Unknown = 'unknown',
}

export enum AuthCallbackReferrerHostKind {
  External = 'external',
  FactoryAuth = 'factory_auth',
  Invalid = 'invalid',
  None = 'none',
  SameOrigin = 'same_origin',
  Workos = 'workos',
}

export enum Metric {
  /** Counters */
  DAEMON_SECURE_CHANNEL_FAILURE_COUNT = 'daemon_secure_channel_failure_count',
  DAEMON_SECURE_CHANNEL_HANDSHAKE_OUTCOME_COUNT = 'daemon_secure_channel_handshake_outcome_count',

  GOOGLE_DRIVE_REFRESH_TOKEN_SUCCESS_COUNT = 'google_drive_refresh_token_success_count',
  GOOGLE_DRIVE_REFRESH_TOKEN_FAILURE_COUNT = 'google_drive_refresh_token_failure_count',

  AUTHENTICATED_PAGE_VIEW_COUNT = 'authenticated_page_view_count',
  APP_ANNOUNCEMENT_INTERACTION_COUNT = 'app_announcement_interaction_count',
  SETTINGS_PREFERENCE_CHANGE_COUNT = 'settings_preference_change_count',
  SETTINGS_PREFERENCE_STATE_COUNT = 'settings_preference_state_count',

  // chat & droid mode counters
  MESSAGE_SENT_COUNT = 'message_sent_count',
  MESSAGE_EDITED_COUNT = 'message_edited_count',
  BUSY_SESSION_MESSAGE_ACTION_COUNT = 'busy_session_message_action_count',
  /** Tagged with `provider` and `surface`; failures also with `reason`. */
  PROVIDER_RECONNECT_SHOWN_COUNT = 'provider_reconnect_shown_count',
  PROVIDER_RECONNECT_CLICKED_COUNT = 'provider_reconnect_clicked_count',
  PROVIDER_RECONNECT_SUCCEEDED_COUNT = 'provider_reconnect_succeeded_count',
  PROVIDER_RECONNECT_FAILED_COUNT = 'provider_reconnect_failed_count',
  CHAT_SUCCESS_COUNT = 'chat_success_count',
  /**
   * Indicates an error occurred in the llm chat pipeline that causes us to return an error to the user.
   */
  CHAT_FAILURE_COUNT = 'chat_failure_count',

  /**
   * Droid CLI specific chat metrics (Client-side)
   */
  DROID_CHAT_CLIENT_SUCCESS_COUNT = 'droid_chat_client_success_count',
  DROID_CHAT_CLIENT_FAILURE_COUNT = 'droid_chat_client_failure_count',

  COMMAND_RISK_CLASSIFICATION_OBSERVATION_COUNT = 'command_risk_classification_observation_count',
  COMMAND_RISK_CLASSIFICATION_DURATION_MS = 'command_risk_classification_duration_ms',

  DROID_MODE_APPLY_PATCH_SUCCESS_COUNT = 'droid_mode_apply_patch_success_count',
  DROID_MODE_APPLY_PATCH_ERROR_COUNT = 'droid_mode_apply_patch_error_count',

  MAIN_ROUTE_START_COUNT = 'main_route_start_count',
  MAIN_ROUTE_LATENCY = 'main_route_latency',

  PREM_DUAL_WRITE_OUTBOX_CREATED_COUNT = 'prem_dual_write_outbox_created_count',
  AUDIT_PREM_CAPTURE_SKIPPED_COUNT = 'audit_prem_capture_skipped_count',
  APP_PERMISSIONS_PREM_CAPTURE_SKIPPED_COUNT = 'app_permissions_prem_capture_skipped_count',
  PREM_DUAL_WRITE_DELIVERY_COUNT = 'prem_dual_write_delivery_count',
  PREM_DUAL_WRITE_RETRY_COUNT = 'prem_dual_write_retry_count',
  PREM_DUAL_WRITE_DEAD_LETTER_COUNT = 'prem_dual_write_dead_letter_count',
  PREM_DUAL_WRITE_MISMATCH_COUNT = 'prem_dual_write_mismatch_count',
  PREM_DUAL_WRITE_SWEEP_EVENT_COUNT = 'prem_dual_write_sweep_event_count',
  PREM_DUAL_WRITE_SWEEP_REMAINING_COUNT = 'prem_dual_write_sweep_remaining_count',
  PREM_DUAL_WRITE_SWEEP_RUN_COUNT = 'prem_dual_write_sweep_run_count',
  PREM_DUAL_WRITE_SWEEP_PHASE_DURATION_MS = 'prem_dual_write_sweep_phase_duration_ms',

  // Orb usage sweeper (`sweep-orb-usage-events` cron). The counters are added
  // per batch; the gauges are set at the start of every run, so a gap in the
  // gauges means the sweeper stopped running or could not read the ledger.
  ORB_SWEEPER_EVENTS_SENT_COUNT = 'orb_sweeper_events_sent_count',
  ORB_SWEEPER_EVENTS_REJECTED_COUNT = 'orb_sweeper_events_rejected_count',
  ORB_SWEEPER_BATCH_FAILURE_COUNT = 'orb_sweeper_batch_failure_count',
  ORB_SWEEPER_PENDING_EVENTS = 'orb_sweeper_pending_events',
  ORB_SWEEPER_OLDEST_PENDING_AGE_MS = 'orb_sweeper_oldest_pending_age_ms',

  /** Histograms */
  CHAT_TOKEN_USAGE_COUNT = 'chat_token_usage_count',
  CHAT_RESPONSE_TOKEN_COUNT = 'chat_response_token_count',
  CHAT_TOKEN_USAGE_REPORTED_COUNT = 'chat_token_usage_reported_count',
  /**
   * Prompt-cache tokens of one managed turn, split by `tokenKind`
   * (`cache_read` / `cache_write`). The cache breakdown labels on
   * CHAT_TOKEN_USAGE_COUNT are numeric measurements the OTel ingest allowlist
   * strips, so this is the only cache token total that reaches BigQuery.
   */
  CHAT_PROMPT_CACHE_TOKEN_COUNT = 'chat_prompt_cache_token_count',
  CHAT_CLIENT_TIME_TO_FIRST_TOKEN = 'chat_client_time_to_first_token',
  CHAT_CLIENT_REQUEST_DURATION = 'chat_client_request_duration',

  DROID_MODE_TOOL_EXECUTION_LATENCY = 'droid_mode_tool_execution_latency',
  MCP_TOOL_SEARCH_CONTEXT_TOKENS = 'mcp_tool_search_context_tokens',
  MCP_TOOL_SEARCH_ESTIMATED_TOKEN_SAVINGS = 'mcp_tool_search_estimated_token_savings',
  MCP_TOOL_SEARCH_CACHE_HIT_RATE = 'mcp_tool_search_cache_hit_rate',

  /* Agent specific metrics */
  AGENT_PROGRESS_COUNT = 'agent_progress_count',
  AGENT_ERROR_COUNT = 'agent_error_count',

  /* Webhook counters */
  WEBHOOK_REQUEST_COUNT = 'webhook_request_count',
  JIRA_API_CREDENTIAL_SELECTION_COUNT = 'jira_api_credential_selection_count',
  JIRA_FORGE_INSTALLATION_REFRESH_COUNT = 'jira_forge_installation_refresh_count',
  JIRA_FORGE_SITE_LINK_COUNT = 'jira_forge_site_link_count',
  /**
   * Reads of a Jira task's referenced reply from the worker's session file
   * (orgs with cloud session sync off), labelled with the `outcome`: `hit`
   * (text served), `miss` (message not in the worker's recent replies),
   * `offline` (worker unreachable), or `error`. Anything but `hit` shows
   * the user the unavailable copy.
   */
  JIRA_REPLY_READ_COUNT = 'jira_reply_read_count',

  /* Connector counters */
  CONNECTOR_DEGRADED_FALLBACK_COUNT = 'connector_degraded_fallback_count',
  /**
   * Agent Handler edge rate limits (HTTP 429), labelled with the `endpoint` that
   * was throttled and whether the retry budget absorbed it (`outcome: retried`)
   * or the request still failed (`outcome: exhausted`). The exhausted count is
   * what users experience as an unavailable connector.
   */
  CONNECTOR_UPSTREAM_RATE_LIMIT_COUNT = 'connector_upstream_rate_limit_count',
  CONNECTOR_TOOL_OUTCOME_COUNT = 'connector_tool_outcome_count',
  /**
   * Per-connector tool-call latency in milliseconds (histogram), emitted with
   * the same connector/outcome/failureReason labels as
   * CONNECTOR_TOOL_OUTCOME_COUNT so latency alerts can attribute a regression
   * to a single upstream connector instead of firing on the aggregate route.
   */
  CONNECTOR_TOOL_LATENCY_MS = 'connector_tool_latency_ms',
  /** End-to-end per-turn resolution, including revision and local cache work. */
  CONNECTOR_CATALOG_RESOLUTION_LATENCY_MS = 'connector_catalog_resolution_latency_ms',
  /** Daemon HTTP time for physical connector tools-list requests only. */
  CONNECTOR_CATALOG_BACKEND_REQUEST_LATENCY_MS = 'connector_catalog_backend_request_latency_ms',
  /**
   * Client-observed elapsed time of a physical connector tools-revision
   * request, from dispatch through payload parse. Includes network, backend,
   * and local parsing time; it is not a pure backend or network measurement.
   */
  CONNECTOR_CATALOG_REVISION_REQUEST_LATENCY_MS = 'connector_catalog_revision_request_latency_ms',

  /**
   * One `channel_created` adoption attempt, dimensioned by `outcome`
   * (`adopted` / `join_unavailable` / `join_failed` / `limit_reached` /
   * `record_failed`). Pairs the success and failure halves so "gate on,
   * joins attempted, zero adoptions" is chartable rather than an archaeology
   * exercise.
   */
  SLACK_WILDCARD_ADOPTION_COUNT = 'slack_wildcard_adoption_count',

  /* Generic delegation counters - use 'delegationSurface' metadata to discriminate between 'linear' and 'slack' */
  DELEGATION_CREATE_SESSION_COUNT = 'delegation_create_session_count',
  DELEGATION_CREATE_SESSION_SUCCESS_COUNT = 'delegation_create_session_success_count',
  DELEGATION_CREATE_SESSION_ERROR_COUNT = 'delegation_create_session_error_count',
  DELEGATION_WEBHOOK_EVENT_COUNT = 'delegation_webhook_event_count',
  DELEGATION_WEBHOOK_EVENT_ERROR_COUNT = 'delegation_webhook_event_error_count',
  DELEGATION_FACTORY_MENTION_COUNT = 'delegation_factory_mention_count',
  DELEGATION_POST_ACTIVITY_COUNT = 'delegation_post_activity_count',
  DELEGATION_POST_ACTIVITY_SUCCESS_COUNT = 'delegation_post_activity_success_count',
  DELEGATION_POST_ACTIVITY_ERROR_COUNT = 'delegation_post_activity_error_count',
  DELEGATION_GENERATE_FIRESTORE_SESSION_COUNT = 'delegation_generate_firestore_session_count',
  DELEGATION_PROMPT_FOR_USERNAME_COUNT = 'delegation_prompt_for_username_count',
  DELEGATION_STOP_COUNT = 'delegation_stop_count',
  DELEGATION_STOP_SUCCESS_COUNT = 'delegation_stop_success_count',
  DELEGATION_STOP_ERROR_COUNT = 'delegation_stop_error_count',
  DELEGATION_FOLLOW_UP_MESSAGE_COUNT = 'delegation_follow_up_message_count',
  DELEGATION_FOLLOW_UP_ERROR_COUNT = 'delegation_follow_up_error_count',
  /** One GitHub App webhook delivery seen by PR auto-fix, labelled with its outcome or drop reason. */
  PR_AUTOFIX_WEBHOOK_EVENT_COUNT = 'pr_autofix_webhook_event_count',
  /** One PR auto-fix forward attempt to a session, labelled with its outcome. */
  PR_AUTOFIX_DELIVERY_COUNT = 'pr_autofix_delivery_count',
  /** One user- or automation-originated delegation request at the surface boundary. */
  DELEGATION_REQUEST_COUNT = 'delegation_request_count',
  /** One terminal session-start outcome with the canonical delegation dimensions. */
  DELEGATION_SESSION_OUTCOME_COUNT = 'delegation_session_outcome_count',
  /** Actual daemon connect attempts for one delegated session start. */
  DELEGATION_CONNECT_ATTEMPT_COUNT = 'delegation_connect_attempt_count',
  /**
   * Delegation latency in milliseconds (histogram). One metric for every
   * surface and phase: split by the `delegationSurface` and `phase` labels
   * (backend `DelegationLatencyPhase`) plus `outcome`.
   */
  DELEGATION_LATENCY_MS = 'delegation_latency_ms',

  /* LLM Proxy */
  LLM_PROXY_COUNT = 'llm_proxy_count',
  LLM_PROXY_TIME_TO_FIRST_TOKEN = 'llm_proxy_time_to_first_token',
  LLM_PROXY_API_PROVIDER_TIME_TO_FIRST_TOKEN = 'llm_proxy_api_provider_time_to_first_token',
  LLM_PROXY_FIRST_HEADER_REQUEST_COUNT = 'llm_proxy_first_header_request_count',
  LLM_PROXY_FIRST_HEADER_FAILURE_COUNT = 'llm_proxy_first_header_failure_count',
  LLM_PROXY_FIRST_HEADER_TIMEOUT_COUNT = 'llm_proxy_first_header_timeout_count',
  LLM_PROXY_SUCCESS_COUNT = 'llm_proxy_success_count',
  LLM_PROXY_FAILURE_COUNT = 'llm_proxy_failure_count',
  LLM_PROXY_RATE_LIMIT_WARNING_COUNT = 'llm_proxy_rate_limit_warning_count',
  LLM_PROXY_TOKEN_EXTRACTION_FAILURE_COUNT = 'llm_proxy_token_extraction_failure_count',

  /* Adaptive provider routing */
  ADAPTIVE_ROUTING_DECISION_COUNT = 'adaptive_routing_decision_count',
  ADAPTIVE_ROUTING_WEIGHT_DELTA_PERCENTAGE_POINTS = 'adaptive_routing_weight_delta_percentage_points',
  ADAPTIVE_ROUTING_WEIGHT_PERCENT = 'adaptive_routing_weight_percent',
  ADAPTIVE_ROUTING_SAMPLE_COUNT = 'adaptive_routing_sample_count',
  ADAPTIVE_ROUTING_RATE = 'adaptive_routing_rate',
  ADAPTIVE_ROUTING_QUALITY_PENALTY = 'adaptive_routing_quality_penalty',

  /* Model Routing */
  ROUTING_DECISION_COUNT = 'routing_decision_count',
  ROUTING_CLASSIFIER_LATENCY = 'routing_classifier_latency',
  ROUTING_FALLBACK_COUNT = 'routing_fallback_count',
  /**
   * One step of the agent loop's refusal handling, labelled by `outcome`
   * (`resampled`, `retried` on another model, `continued` past the ladder,
   * or `ended` the turn), `modelId` and the provider's `refusalCategory`.
   */
  AGENT_REFUSAL_OUTCOME_COUNT = 'agent_refusal_outcome_count',
  /**
   * Mid-session model switches (SessionController.switchModel), labelled by
   * the target `modelId`. Joined with routing_decision_count in dashboards to
   * measure how often auto-routed sessions get manually or tool-upgraded.
   */
  SESSION_MODEL_SWITCH_COUNT = 'session_model_switch_count',

  /* BYOK usage */
  BYOK_MESSAGE_COUNT = 'byok_message_count',
  BYOK_INPUT_TOKEN_USAGE_COUNT = 'byok_input_token_usage_count',
  BYOK_OUTPUT_TOKEN_USAGE_COUNT = 'byok_output_token_usage_count',
  /**
   * Custom-model `${VAR}` expansion decisions for repository-origin settings,
   * once per process, labelled by `source` (settings origin) and `status`
   * (`warned` for an endpoint outside the allowlist, `withheld` when
   * enforcement kept the references literal).
   */
  CUSTOM_MODEL_ENV_EXPANSION_COUNT = 'custom_model_env_expansion_count',
  /**
   * A custom-model endpoint answered with a redirect to another origin, once
   * per process, provider and status: `providerType` is the client (`anthropic`,
   * `openai`, `bedrock`), `status` is `warned` (followed as before) or
   * `blocked` (not followed because enforcement is on).
   */
  CUSTOM_MODEL_CROSS_ORIGIN_REDIRECT_COUNT = 'custom_model_cross_origin_redirect_count',

  /* Decision model usage (TypeSafe Jev and other non-chat classifiers) */
  DECISION_MODEL_REQUEST_COUNT = 'decision_model_request_count',
  DECISION_MODEL_INPUT_TOKEN_COUNT = 'decision_model_input_token_count',

  /* Token rate usage */
  TOKEN_RATE_USAGE_CONTENTION_COUNT = 'token_rate_usage_contention_count',
  EXTRA_USAGE_OVERDRAFT_COUNT = 'extra_usage_overdraft_count',
  EXTRA_USAGE_OVERDRAFT_USD = 'extra_usage_overdraft_usd',

  /**
   * Plan change rejected because an org crossed the per-principal usage scope
   * boundary without exactly one active member and no pending invitations.
   * Sizes how often the one-member rule blocks the requested plan.
   */
  USAGE_SCOPE_CROSSING_BLOCKED_COUNT = 'usage_scope_crossing_blocked_count',

  /**
   * A plan change carried an org over the per-principal usage-limit scope
   * fork, tagged with the direction it crossed.
   */
  USAGE_SCOPE_MIGRATION_COUNT = 'usage_scope_migration_count',

  /**
   * A scope crossing completed in a state it should not have reached:
   * `member_count_mismatch` (membership changed during activation or Orb moved
   * an org out of band) or `migration_failed` (usage adoption threw and the
   * tier was recorded anyway). Both leave usage state that needs a human look.
   */
  USAGE_SCOPE_MIGRATION_ANOMALY_COUNT = 'usage_scope_migration_anomaly_count',

  /**
   * A seat was added to or removed from an org, tagged with `direction`. On
   * per-principal tiers every added member mints their own usage allowance,
   * so sustained churn against a flat seat count is what identity rotation
   * looks like from the outside.
   */
  ORGANIZATION_SEAT_CHANGE_COUNT = 'organization_seat_change_count',

  /**
   * A member accrued usage for the first time and had a per-principal usage
   * document created for them. Counted against seats billed, this is the
   * number of allowances an org actually drew in a period, which is the
   * quantity identity rotation inflates.
   */
  PRINCIPAL_USAGE_DOCUMENT_CREATED_COUNT = 'principal_usage_document_created_count',

  /** Software Factory V2 lifecycle and worker-pool metrics. */
  SOFTWARE_FACTORY_STORE_BATCH_COUNT = 'software_factory_store_batch_count',
  SOFTWARE_FACTORY_STORE_BATCH_DURATION_MS = 'software_factory_store_batch_duration_ms',
  SOFTWARE_FACTORY_STORE_OPERATION_COUNT = 'software_factory_store_operation_count',
  SOFTWARE_FACTORY_LIFECYCLE_TRANSITION_COUNT = 'software_factory_lifecycle_transition_count',
  SOFTWARE_FACTORY_ENTITY_STATE_COUNT = 'software_factory_entity_state_count',
  SOFTWARE_FACTORY_BACKLOG_AGE_MS = 'software_factory_backlog_age_ms',
  SOFTWARE_FACTORY_QUEUE_WAIT_MS = 'software_factory_queue_wait_ms',
  SOFTWARE_FACTORY_SIGNAL_TRIAGE_LATENCY_MS = 'software_factory_signal_triage_latency_ms',
  SOFTWARE_FACTORY_EXECUTION_DURATION_MS = 'software_factory_execution_duration_ms',
  SOFTWARE_FACTORY_END_TO_END_DURATION_MS = 'software_factory_end_to_end_duration_ms',
  SOFTWARE_FACTORY_REVIEW_WAIT_MS = 'software_factory_review_wait_ms',
  SOFTWARE_FACTORY_WORKER_SLOT_COUNT = 'software_factory_worker_slot_count',
  SOFTWARE_FACTORY_WORKER_POOL_EVENT_COUNT = 'software_factory_worker_pool_event_count',
  SOFTWARE_FACTORY_WORKER_DISPATCH_LATENCY_MS = 'software_factory_worker_dispatch_latency_ms',
  SOFTWARE_FACTORY_ACTIVITY_COORDINATOR_LEASE_RENEWAL_AGE_MS = 'software_factory_activity_coordinator_lease_renewal_age_ms',
  SOFTWARE_FACTORY_CREATION_FUNNEL_COUNT = 'software_factory_creation_funnel_count',

  /**
   * PR risk assessment metrics emitted by the `ra` CLI in CI. One
   * assessment is one (PR revision, judge) run: evidence construction plus
   * every Droid attempt. Labels: variant (the `risk_assessment_judge` experiment
   * group), model, outcome, attempts. Token spend is not re-emitted: judge
   * sessions carry `droidExecRunType` equal to `variant`, so backend usage
   * metrics join on sessionId.
   */
  PR_RISK_ASSESSMENT_COUNT = 'pr_risk_assessment_count',
  PR_RISK_ASSESSMENT_DURATION_MS = 'pr_risk_assessment_duration_ms',
  /**
   * One backend publication of a PR risk assessment to GitHub
   * (`POST /api/internal/pr-risk/publish`). Labels: status (`published`,
   * `stale_head`), action (the comment: `created`, `updated`, `none`),
   * outcome (the approval review action, or `untouched` for a dry run),
   * type (`live`, `dry_run`).
   */
  PR_RISK_PUBLISH_COUNT = 'pr_risk_publish_count',

  /** Workspace operation metrics */
  WORKSPACE_RUN_COMMAND_LATENCY = 'workspace_run_command_latency',
  WORKSPACE_RUN_COMMAND_FAILURE_COUNT = 'workspace_run_command_failure_count',
  SANDBOX_GET_FOR_SESSION_LATENCY = 'sandbox_get_for_session_latency',
  SANDBOX_GET_FOR_SESSION_FAILURE_COUNT = 'sandbox_get_for_session_failure_count',

  /** Sandbox operation metrics */
  SANDBOX_CREATE_SUCCESS_COUNT = 'sandbox_create_success_count',
  SANDBOX_CREATE_FAILURE_COUNT = 'sandbox_create_failure_count',
  SANDBOX_CREATE_LATENCY = 'sandbox_create_latency',
  SANDBOX_RESTART_SUCCESS_COUNT = 'sandbox_restart_success_count',
  SANDBOX_RESTART_FAILURE_COUNT = 'sandbox_restart_failure_count',
  SANDBOX_RESTART_LATENCY = 'sandbox_restart_latency',
  SANDBOX_CONNECT_SUCCESS_COUNT = 'sandbox_connect_success_count',
  SANDBOX_CONNECT_FAILURE_COUNT = 'sandbox_connect_failure_count',
  SANDBOX_CONNECT_LATENCY = 'sandbox_connect_latency',
  SANDBOX_PAUSE_SUCCESS_COUNT = 'sandbox_pause_success_count',
  SANDBOX_PAUSE_FAILURE_COUNT = 'sandbox_pause_failure_count',
  SANDBOX_PAUSE_LATENCY = 'sandbox_pause_latency',

  DROID_STOP_REQUEST_COUNT = 'droid_stop_request_count',
  DROID_STOP_SUCCESS_COUNT = 'droid_stop_success_count',
  DROID_STOP_NO_PID_COUNT = 'droid_stop_no_pid_count',
  DROID_STOP_FAILURE_COUNT = 'droid_stop_failure_count',
  DROID_STOP_LATENCY = 'droid_stop_latency',
  DROID_STOP_REQUEST_ID_MISSING_COUNT = 'droid_stop_request_id_missing_count',

  /** MCP Server metrics */
  MCP_SERVERS_TO_START_COUNT = 'mcp_servers_to_start_count',
  MCP_SERVERS_UNCHANGED_COUNT = 'mcp_servers_unchanged_count',
  MCP_SERVERS_TO_STOP_COUNT = 'mcp_servers_to_stop_count',
  MCP_SERVERS_START_ERRORED_COUNT = 'mcp_servers_start_errored_count',
  MCP_SERVERS_STOP_ERRORED_COUNT = 'mcp_servers_stop_errored_count',
  MCP_RELOAD_COUNT = 'mcp_reload_count',
  MCP_RELOAD_WITH_ERRORS_COUNT = 'mcp_reload_with_errors_count',
  MCP_CALLBACK_SERVER_START_LATENCY_MS = 'mcp_callback_server_start_latency_ms',
  MCP_CALLBACK_SERVER_PORT_RETRY_COUNT = 'mcp_callback_server_port_retry_count',
  MCP_RELOAD_LATENCY_MS = 'mcp_reload_latency_ms',
  MCP_SERVER_START_LATENCY_MS = 'mcp_server_start_latency_ms',
  MCP_TOOLS_REFRESH_LATENCY_MS = 'mcp_tools_refresh_latency_ms',
  /**
   * One record per agent turn that ran the `blockOnMcpLoad` pre-turn gate,
   * recorded when the gate releases: milliseconds from gate entry to the
   * turn's release, labelled by `outcome` (`released`, `timed_out`,
   * `start_failed`, or `status_unavailable` when the status read threw and
   * the turn proceeded blind) and by the bounded `holdReason` that last held
   * the turn (absent when the gate never held). `sessionId` and `turnId` ride the
   * per-event leg so a launch's pre-turn wait can be attributed by cause.
   */
  MCP_READINESS_GATE_HOLD_MS = 'mcp_readiness_gate_hold_ms',

  /**
   * One record per agent turn per pre-turn step, recorded when the step
   * settles: milliseconds the turn spent in that step between the session's
   * initialize response and the turn start. `phase` carries the bounded
   * step (`org_policy_join`, `prompt_submit_hooks`, `attachments`,
   * `feature_flags`; the startup label is reused rather than adding a `step`
   * field to the shared schema) and `outcome` (`released`, `cached`,
   * `timed_out`, `degraded`) is present only on steps that can settle on
   * last-known data.
   * `sessionId` and `turnId` ride the per-event leg so a launch's pre-turn
   * window can be attributed step by step.
   */
  PRE_TURN_STEP_DURATION_MS = 'pre_turn_step_duration_ms',

  /** MCP tool execution metrics */
  MCP_TOOL_EXECUTION_COUNT = 'mcp_tool_execution_count',

  /**
   * Native tool calls the preflight denied because their input failed the
   * tool's schema, labelled by toolName, source (model or hook) and reason
   * (Zod issue codes, with type names for a type mismatch).
   */
  TOOL_INPUT_SCHEMA_DENIAL_COUNT = 'tool_input_schema_denial_count',

  /**
   * Agent turn completion metrics, emitted alongside every AgentTurnCompleted
   * event. `agent_turn_latency_ms` records the turn's active wall clock with
   * time blocked on user elicitation (permission prompts, AskUser) subtracted;
   * `agent_turn_tool_call_count` records how many tool calls the turn actually
   * executed, counting Script-dispatched inner tools instead of the Script
   * orchestration tools themselves. Both carry modelId/reasoningEffort labels.
   */
  AGENT_TURN_LATENCY_MS = 'agent_turn_latency_ms',
  AGENT_TURN_TOOL_CALL_COUNT = 'agent_turn_tool_call_count',

  /** CLI startup metrics */
  CLI_STARTUP_BOOTSTRAP_LATENCY = 'cli_startup_bootstrap_latency',
  CLI_STARTUP_PENDING_UPDATE_APPLY_LATENCY = 'cli_startup_pending_update_apply_latency',
  CLI_STARTUP_CERTIFICATES_LATENCY = 'cli_startup_certificates_latency',
  CLI_STARTUP_AUTH_TOKEN_LATENCY = 'cli_startup_auth_token_latency',
  CLI_STARTUP_FEATURE_FLAGS_WARM_LATENCY = 'cli_startup_feature_flags_warm_latency',
  CLI_STARTUP_UPDATE_LATENCY = 'cli_startup_update_latency',
  CLI_STARTUP_UPDATE_CHECK_LATENCY = 'cli_startup_update_check_latency',
  CLI_STARTUP_UPDATE_INSTALL_LATENCY = 'cli_startup_update_install_latency',
  /** One updater install step (download, verify, stage, preserve, swap, warm), labelled by `phase`. */
  CLI_STARTUP_UPDATE_PHASE_LATENCY = 'cli_startup_update_phase_latency',
  CLI_STARTUP_SETTINGS_INIT_LATENCY = 'cli_startup_settings_init_latency',
  CLI_STARTUP_SETTINGS_ORG_LATENCY = 'cli_startup_settings_org_latency',
  CLI_STARTUP_SETTINGS_DYNAMIC_CONFIG_LATENCY = 'cli_startup_settings_dynamic_config_latency',
  // Wire name retained while dashboards migrate; startup spans use the
  // semantically accurate `tools_ready` phase.
  CLI_STARTUP_TOOLS_READY_LATENCY = 'cli_startup_task_tools_init_latency',
  CLI_STARTUP_TOTAL_LATENCY = 'cli_startup_total_latency',
  CLI_STARTUP_CERTIFICATE_CACHE_COUNT = 'cli_startup_certificate_cache_count',
  CLI_STARTUP_CERTIFICATE_EXTRACTION_LATENCY = 'cli_startup_certificate_extraction_latency',
  CLI_STARTUP_CERTIFICATE_FACTORY_ROOT_LATENCY = 'cli_startup_certificate_factory_root_latency',
  CLI_STARTUP_CERTIFICATE_LOADED_COUNT = 'cli_startup_certificate_loaded_count',

  /** CLI TUI/input performance metrics */
  CLI_TUI_FIRST_VISIBLE_LATENCY = 'cli_tui_first_visible_latency',
  CLI_TUI_RENDER_CALL_LATENCY = 'cli_tui_render_call_latency',
  CLI_STARTUP_IDLE_RSS_MB = 'cli_startup_idle_rss_mb',
  CLI_STARTUP_IDLE_TREE_RSS_MB = 'cli_startup_idle_tree_rss_mb',
  // Steady-state process RSS sampled on the ResourceMonitor cadence (not just
  // at startup), so memory percentiles are queryable without log parsing.
  CLI_MEMORY_RSS_MB = 'cli_memory_rss_mb',
  CLI_STARTUP_PHASE_MS = 'cli_startup_phase_ms',
  CLI_TUI_KEYPRESS_QUEUE_LATENCY = 'cli_tui_keypress_queue_latency',
  CLI_TUI_INPUT_HANDLER_LATENCY = 'cli_tui_input_handler_latency',
  CLI_TUI_INPUT_COMMIT_LATENCY = 'cli_tui_input_commit_latency',
  CLI_TUI_INPUT_FRAME_LATENCY = 'cli_tui_input_frame_latency',
  CLI_TUI_INPUT_LAYOUT_ROWS = 'cli_tui_input_layout_rows',
  CLI_TUI_INPUT_HIDDEN_ROWS = 'cli_tui_input_hidden_rows',
  CLI_TUI_REACT_RENDER_WARNING = 'cli_tui_react_render_warning',
  CLI_TUI_SLASH_MATCH_LATENCY = 'cli_tui_slash_match_latency',
  CLI_TUI_FILE_SUGGESTION_LATENCY = 'cli_tui_file_suggestion_latency',
  CLI_TUI_FILE_INDEX_LATENCY = 'cli_tui_file_index_latency',
  CLI_TUI_FILE_SEARCH_LATENCY = 'cli_tui_file_search_latency',

  /** Script worker spawn through validated ready, in milliseconds. */
  CLI_SCRIPT_WORKER_STARTUP_LATENCY = 'cli_script_worker_startup_latency',
  /** One durable Script run reaching a terminal status, by status and failure category. */
  CLI_SCRIPT_RUN_TERMINAL = 'cli_script_run_terminal',

  /** CLI JSON-RPC exec startup metrics */
  CLI_JSONRPC_CHILD_SPAWN_LATENCY = 'cli_jsonrpc_child_spawn_latency',
  CLI_JSONRPC_CHILD_READY_LATENCY = 'cli_jsonrpc_child_ready_latency',
  CLI_JSONRPC_INITIALIZE_SESSION_LATENCY = 'cli_jsonrpc_initialize_session_latency',
  CLI_JSONRPC_LOAD_SESSION_LATENCY = 'cli_jsonrpc_load_session_latency',
  CLI_JSONRPC_INIT_AVAILABLE_MODELS_LATENCY = 'cli_jsonrpc_init_available_models_latency',
  CLI_JSONRPC_INIT_CREATE_SESSION_LATENCY = 'cli_jsonrpc_init_create_session_latency',
  CLI_JSONRPC_INIT_CWD_SETTINGS_REFRESH_LATENCY = 'cli_jsonrpc_init_cwd_settings_refresh_latency',
  CLI_JSONRPC_INIT_SESSION_PERSIST_LATENCY = 'cli_jsonrpc_init_session_persist_latency',
  CLI_JSONRPC_INIT_TOOL_SELECTION_LATENCY = 'cli_jsonrpc_init_tool_selection_latency',
  CLI_JSONRPC_INIT_SNAPSHOT_LATENCY = 'cli_jsonrpc_init_snapshot_latency',
  CLI_JSONRPC_INIT_RESPONSE_EMIT_LATENCY = 'cli_jsonrpc_init_response_emit_latency',

  CLI_USER_MESSAGE_COUNT = 'cli_user_message_count',
  /** Versioned per-event evidence; IDs are stripped from aggregate labels. */
  ONBOARDING_TURN_OBSERVATION_V1 = 'onboarding_turn_observation_v1',
  ONBOARDING_OBSERVATION_DELIVERY_V1 = 'onboarding_observation_delivery_v1',
  ONBOARDING_COHORT_ELIGIBLE_V1 = 'onboarding_cohort_eligible_v1',
  /**
   * Empty-session starter ideas: role picked, shown, clicked, submitted.
   * Reused labels: `classification` is the idea's starter signal
   * (`explain_repo`, `run_tests`, ..., `generic`), `contentSource` is where its
   * facts came from (`factory`, `local`, `none`), and `resultCountBucket` is
   * the raw 0-3 count of shown ideas that name the user's code.
   */
  ONBOARDING_STARTER_SUGGESTION_V1 = 'onboarding_starter_suggestion_v1',

  /** Droids view metrics */
  /**
   * One per visit, once its first relist answered or it closed first:
   * `outcome` (loaded | error | abandoned), `cohort` (cold before any relist
   * answered in this process), `totalDurationMs`.
   */
  DROIDS_VIEW_OPENED_COUNT = 'droids_view_opened_count',
  /** `outcome`, `executionLocation`, `worktree`, `totalDurationMs`. */
  DROIDS_VIEW_DROID_START_COUNT = 'droids_view_droid_start_count',
  /**
   * Opening a listed droid: `outcome` (opened | superseded | unreachable |
   * error), `executionLocation`, `totalDurationMs`.
   */
  DROIDS_VIEW_DROID_OPEN_COUNT = 'droids_view_droid_open_count',

  /** Mission metrics */
  MISSION_ENTERED_COUNT = 'mission_entered_count',
  MISSION_PROPOSED_COUNT = 'mission_proposed_count',
  MISSION_ACCEPTED_COUNT = 'mission_accepted_count',
  MISSION_RUN_STARTED_COUNT = 'mission_run_started_count',
  MISSION_RUN_FAILED_COUNT = 'mission_run_failed_count',
  MISSION_COMPLETED_COUNT = 'mission_completed_count',
  MISSION_PAUSED_COUNT = 'mission_paused_count',
  MISSION_RESUMED_COUNT = 'mission_resumed_count',
  MISSION_SCOPE_GROWTH_REVIEW_COUNT = 'mission_scope_growth_review_count',
  MISSION_WORKER_STARTED_COUNT = 'mission_worker_started_count',
  MISSION_WORKER_COMPLETED_COUNT = 'mission_worker_completed_count',
  MISSION_WORKER_FAILED_COUNT = 'mission_worker_failed_count',
  MISSION_WORKER_HANDOFF_RESULT = 'mission_worker_handoff_result',
  MISSION_DURATION_MS = 'mission_duration_ms',
  MISSION_TIME_TO_FIRST_WORKER_MS = 'mission_time_to_first_worker_ms',
  MISSION_WORKER_DURATION_MS = 'mission_worker_duration_ms',
  MISSION_FEATURES_COMPLETED = 'mission_features_completed',

  /**
   * Missions 2.0. Every event also carries the ambient `tags.missionV2Id`
   * (the orchestrator's session id) and `tags.missionV2Role`.
   *
   * An orchestrator session was created. Labels: `surface` (session
   * platform), `type` (storage mode), `executionLocation` (agent machine
   * kinds), `count` (configured agent machines), `triggerSource`
   * (`new_session` | `upgrade`).
   */
  MISSION_V2_STARTED_COUNT = 'mission_v2_started_count',
  /**
   * One SpawnAgent by `outcome`, failure `errorType`, last `phase` reached
   * and target `executionLocation`; `missionWorkerSessionId` is the agent.
   */
  MISSION_V2_AGENT_SPAWN_COUNT = 'mission_v2_agent_spawn_count',
  /** SpawnAgent time per `phase` and `total`, in the orchestrator process; labels as the count. */
  MISSION_V2_AGENT_SPAWN_DURATION_MS = 'mission_v2_agent_spawn_duration_ms',
  /** A SpawnAgent still unsettled after a minute, by the `phase` it is in. */
  MISSION_V2_AGENT_SPAWN_STALLED_COUNT = 'mission_v2_agent_spawn_stalled_count',
  /**
   * One SendMessage or InterruptAgent (`toolName`) by `outcome`, failure
   * `errorType` and recipient `executionLocation` (`local` | `remote`);
   * `missionWorkerSessionId` is the recipient.
   */
  MISSION_V2_MESSAGE_DELIVERY_COUNT = 'mission_v2_message_delivery_count',
  /** SendMessage or InterruptAgent time in the sender's process; labels as the count. */
  MISSION_V2_MESSAGE_DELIVERY_DURATION_MS = 'mission_v2_message_delivery_duration_ms',

  /** Factory App JSON-RPC authentication metrics used for SLO/alerting. */
  FACTORY_APP_JSONRPC_AUTHENTICATION_TOTAL_COUNT = 'factory_app_jsonrpc_authentication_total_count',
  FACTORY_APP_JSONRPC_AUTHENTICATION_SUCCESS_COUNT = 'factory_app_jsonrpc_authentication_success_count',
  /** Client-side response schema failures, segmented by protocol version and RPC method. */
  FACTORY_APP_JSONRPC_RESPONSE_VALIDATION_FAILURE_COUNT = 'factory_app_jsonrpc_response_validation_failure_count',
  FACTORY_APP_COMPUTER_CONNECT_SLI_ATTEMPT_COUNT = 'factory_app_computer_connect_sli_attempt_count',
  FACTORY_APP_COMPUTER_CONNECT_SLI_DURATION_MS = 'factory_app_computer_connect_sli_duration_ms',
  /**
   * Time from the start of a computer-connect episode until the daemon first
   * becomes connected + authenticated (the "ready" instant). Emitted once per
   * episode that reaches readiness, labelled by surface/provider/trigger/
   * startType, so the readiness/polling tail can be measured independently of
   * the episode's total connection lifetime.
   */
  FACTORY_APP_COMPUTER_CONNECT_SLI_TIME_TO_READY_MS = 'factory_app_computer_connect_sli_time_to_ready_ms',

  /** Session fork metrics */
  SESSION_FORK_COUNT = 'session_fork_count',
  SESSION_FORK_SUCCESS_COUNT = 'session_fork_success_count',
  SESSION_FORK_FAILURE_COUNT = 'session_fork_failure_count',
  SESSION_FORK_LATENCY = 'session_fork_latency',

  /** Legacy models automatically moved to their model-line replacement. */
  LEGACY_MODEL_AUTO_UPGRADE_COUNT = 'legacy_model_auto_upgrade_count',

  /** Session-lineage observability metrics */
  SESSION_LINEAGE_SPAN_COUNT = 'session_lineage_span_count',
  SESSION_LINEAGE_EXPORT_COUNT = 'session_lineage_export_count',

  /** Skill creation command flow metrics */
  SKILL_CREATE_COMMAND_INVOKED_COUNT = 'skill_create_command_invoked_count',
  SKILL_CREATE_COMMAND_CONFIRMED_COUNT = 'skill_create_command_confirmed_count',
  SKILL_CREATE_COMMAND_CANCELLED_COUNT = 'skill_create_command_cancelled_count',

  /** Skill creation session outcome metrics */
  SKILL_CREATE_SESSION_SUCCESS_COUNT = 'skill_create_session_success_count',

  /** Skill usage metrics */
  SKILL_INVOKED_COUNT = 'skill_invoked_count',
  SKILL_INVOCATION_SUCCESS_COUNT = 'skill_invocation_success_count',
  SKILL_INVOCATION_ERROR_COUNT = 'skill_invocation_error_count',

  /** Chat visualization metrics */
  VISUALIZATION_RENDER_FAILURE_COUNT = 'visualization_render_failure_count',

  /** Skill registration metrics */
  SKILL_LOADED_COUNT = 'skill_loaded_count',

  /** Custom droid metrics */
  CUSTOM_DROID_LOADED_COUNT = 'custom_droid_loaded_count',
  CUSTOM_DROID_INVOKED_COUNT = 'custom_droid_invoked_count',

  /**
   * Hook command executions, labelled by `type` (the hook event name).
   * Factory-telemetry counterpart of the customer-facing HOOK_INVOCATIONS
   * OTLP metric, which never reaches our own pipeline.
   */
  HOOK_EXECUTION_COUNT = 'hook_execution_count',

  /**
   * Nested Task delegation metrics. Content-free: labels carry only the
   * admission outcome and a fixed rejection reason code, never Task content.
   * The descendant histogram observes active per-root fanout at admission;
   * latency histograms bound child initialization and cancellation.
   */
  TASK_INVOCATION_ADMISSION_COUNT = 'task_invocation_admission_count',
  TASK_INVOCATION_ACTIVE_DESCENDANT_COUNT = 'task_invocation_active_descendant_count',
  TASK_INVOCATION_INIT_LATENCY_MS = 'task_invocation_init_latency_ms',
  TASK_INVOCATION_CANCELLATION_LATENCY_MS = 'task_invocation_cancellation_latency_ms',
  TASK_SUBAGENT_ACTIVE_PROCESS_COUNT = 'task_subagent_active_process_count',

  /** Daemon metrics - WebSocket lifecycle events (not request-scoped, kept as counters) */
  DAEMON_WS_CONNECTION_COUNT = 'daemon_ws_connection_count',
  DAEMON_WS_DISCONNECTION_COUNT = 'daemon_ws_disconnection_count',

  /** Daemon metrics - Terminal lifecycle events (not request-scoped, kept as counter) */
  DAEMON_TERMINAL_ABNORMAL_EXIT_COUNT = 'daemon_terminal_abnormal_exit_count',

  /**
   * Daemon metrics - native sd_notify sends. Readiness now flows entirely
   * through the native FFI sender, so a silent failure degrades to a
   * `TimeoutStartSec` activation timeout; counting both outcomes keeps a broken
   * send observable fleet-wide. Labelled by `outcome` (success/failure) and
   * `type` (the sd_notify state, e.g. READY=1 / STOPPING=1).
   */
  DAEMON_SD_NOTIFY_COUNT = 'daemon_sd_notify_count',

  /**
   * Daemon metrics - agent hosting cost, labelled by `agentHostMode` so the
   * `shared_process_agents` flag cohorts compare directly. Session start runs
   * from host connect to the agent's initialize/load session response. The
   * memory observations run every ten minutes in the primary daemon host:
   * tree RSS and tree footprint cover the daemon process and every
   * descendant, event loop delay is the p99 over each window with live
   * sessions, and the gauges count all live sessions, including Task
   * descendants, hosted in process and in subprocesses. Footprint (macOS
   * phys_footprint, Linux PSS + SwapPss, Windows private bytes) is the host
   * memory cost; RSS counts shared pages per process and drops when pages
   * are compressed or swapped. The
   * histograms carry the same counts as per-event fields.
   */
  DAEMON_AGENT_SESSION_START_DURATION_MS = 'daemon_agent_session_start_duration_ms',
  DAEMON_AGENT_HOST_TREE_RSS_MB = 'daemon_agent_host_tree_rss_mb',
  DAEMON_AGENT_HOST_TREE_FOOTPRINT_MB = 'daemon_agent_host_tree_footprint_mb',
  DAEMON_AGENT_HOST_TREE_FOOTPRINT_COVERAGE = 'daemon_agent_host_tree_footprint_coverage',
  DAEMON_AGENT_HOST_TREE_PROBE_DURATION_MS = 'daemon_agent_host_tree_probe_duration_ms',
  /** Components use MiB. Runtime values describe this OS process, not each agent. */
  DAEMON_AGENT_HOST_MEMORY_MB = 'daemon_agent_host_memory_mb',
  DAEMON_AGENT_HOST_MEMORY_OBSERVATION_COUNT = 'daemon_agent_host_memory_observation_count',
  DAEMON_AGENT_HOST_MEMORY_PROCESS_COUNT = 'daemon_agent_host_memory_process_count',
  /**
   * Descendants of the daemon by owner category (`processSource`) and program kind
   * (`binaryKind`). Each descendant counts in exactly one group; `type`
   * separates in-tree, measured, identity-uncertain, and outside-tree counts.
   */
  DAEMON_AGENT_HOST_DESCENDANT_PROCESS_COUNT = 'daemon_agent_host_descendant_process_count',
  /** MiB per (`processSource`, `binaryKind`) group; omitted when coverage is incomplete. */
  DAEMON_AGENT_HOST_DESCENDANT_MEMORY_MB = 'daemon_agent_host_descendant_memory_mb',
  /** Absolute change; `direction` carries the sign for nonnegative OTel histograms. */
  DAEMON_AGENT_HOST_POST_CLOSE_MEMORY_DELTA_MB = 'daemon_agent_host_post_close_memory_delta_mb',
  DAEMON_AGENT_HOST_CLOSE_COUNT = 'daemon_agent_host_close_count',
  /** Paired same-process change, not total memory divided by session count. */
  DAEMON_AGENT_HOST_SESSION_MEMORY_DELTA_MB = 'daemon_agent_host_session_memory_delta_mb',
  DAEMON_AGENT_HOST_SESSION_MEMORY_OBSERVATION_COUNT = 'daemon_agent_host_session_memory_observation_count',
  /**
   * Idle zero-host observation after the last close minus the idle zero-host
   * observation pinned when those hosts began opening. Spans host lifetimes
   * plus cleanup; `direction` carries the sign.
   */
  DAEMON_AGENT_HOST_IDLE_BASELINE_MEMORY_DELTA_MB = 'daemon_agent_host_idle_baseline_memory_delta_mb',
  DAEMON_AGENT_HOST_IDLE_BASELINE_OBSERVATION_COUNT = 'daemon_agent_host_idle_baseline_observation_count',
  /** Histograms for initialize, first output, and first turn, by live-host count. */
  DAEMON_AGENT_HOST_SESSION_LATENCY_MS = 'daemon_agent_host_session_latency_ms',
  CLI_PROCESS_FAMILY_CLEANUP_COUNT = 'cli_process_family_cleanup_count',
  CLI_PROCESS_FAMILY_CLEANUP_SURVIVOR_COUNT = 'cli_process_family_cleanup_survivor_count',
  DAEMON_EVENT_LOOP_DELAY_P99_MS = 'daemon_event_loop_delay_p99_ms',
  DAEMON_AGENT_IN_PROCESS_SESSION_COUNT = 'daemon_agent_in_process_session_count',
  DAEMON_AGENT_SUBPROCESS_SESSION_COUNT = 'daemon_agent_subprocess_session_count',

  /** Plugin & Marketplace metrics */
  MARKETPLACE_OPERATION_COUNT = 'marketplace_operation_count',
  MARKETPLACE_ADD_LATENCY_MS = 'marketplace_add_latency_ms',
  PLUGIN_OPERATION_COUNT = 'plugin_operation_count',
  PLUGIN_DISCOVERY_BATCH_LATENCY_MS = 'plugin_discovery_batch_latency_ms',
  PLUGIN_CONFIGURED_SYNC_LATENCY_MS = 'plugin_configured_sync_latency_ms',
  PLUGIN_ENSURE_INSTALLED_FOR_CWD_LATENCY_MS = 'plugin_ensure_installed_for_cwd_latency_ms',
  /**
   * One per plugin install pass that actually runs; a pass a fresh sync stamp
   * skips emits none. Every pass, run or skipped, ends with one
   * `PLUGIN_ENSURE_INSTALLED_FOR_CWD_LATENCY_MS` record, so starts minus
   * non-skipped completions are the passes still in flight. The worker perf
   * harness reads this to wait for a daemon's own pass rather than kill its
   * git children as survivors.
   */
  PLUGIN_INSTALL_PASS_STARTED_COUNT = 'plugin_install_pass_started_count',
  PLUGIN_INSTALL_LATENCY_MS = 'plugin_install_latency_ms',

  FILE_DIFF_GENERATION_DURATION_MS = 'file_diff_generation_duration_ms',

  /** Diff Viewer - Git Diff fetch */
  DIFF_VIEWER_GET_GIT_DIFF_COUNT = 'diff_viewer_get_git_diff_count',
  DIFF_VIEWER_GET_GIT_DIFF_SUCCESS_COUNT = 'diff_viewer_get_git_diff_success_count',
  DIFF_VIEWER_GET_GIT_DIFF_FAILURE_COUNT = 'diff_viewer_get_git_diff_failure_count',
  DIFF_VIEWER_GET_GIT_DIFF_UNAVAILABLE_COUNT = 'diff_viewer_get_git_diff_unavailable_count',
  DIFF_VIEWER_GET_GIT_DIFF_LATENCY = 'diff_viewer_get_git_diff_latency',

  /** Diff Viewer - Semantic Diff */
  DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_COUNT = 'diff_viewer_semantic_diff_generate_count',
  DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_SUCCESS_COUNT = 'diff_viewer_semantic_diff_generate_success_count',
  DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_FAILURE_COUNT = 'diff_viewer_semantic_diff_generate_failure_count',
  DIFF_VIEWER_SEMANTIC_DIFF_GENERATE_LATENCY = 'diff_viewer_semantic_diff_generate_latency',
  DIFF_VIEWER_SEMANTIC_DIFF_CACHE_HIT_COUNT = 'diff_viewer_semantic_diff_cache_hit_count',
  DIFF_VIEWER_SEMANTIC_DIFF_CACHE_MISS_COUNT = 'diff_viewer_semantic_diff_cache_miss_count',
  DIFF_VIEWER_SEMANTIC_DIFF_TRUNCATED_COUNT = 'diff_viewer_semantic_diff_truncated_count',

  /** Diff Viewer - PR Operations */
  DIFF_VIEWER_CREATE_PR_COUNT = 'diff_viewer_create_pr_count',
  DIFF_VIEWER_CREATE_PR_SUCCESS_COUNT = 'diff_viewer_create_pr_success_count',
  DIFF_VIEWER_CREATE_PR_FAILURE_COUNT = 'diff_viewer_create_pr_failure_count',
  DIFF_VIEWER_CREATE_PR_LATENCY = 'diff_viewer_create_pr_latency',

  /** Diff Viewer - PR Status (backend) */
  DIFF_VIEWER_PR_STATUS_FETCH_COUNT = 'diff_viewer_pr_status_fetch_count',
  DIFF_VIEWER_PR_STATUS_FETCH_FAILURE_COUNT = 'diff_viewer_pr_status_fetch_failure_count',
  DIFF_VIEWER_PR_STATUS_PR_FOUND_COUNT = 'diff_viewer_pr_status_pr_found_count',
  DIFF_VIEWER_PR_STATUS_NO_PR_COUNT = 'diff_viewer_pr_status_no_pr_count',

  /** Diff Viewer - Feature Usage (frontend) */
  DIFF_VIEWER_REVIEW_COMMENT_ADDED_COUNT = 'diff_viewer_review_comment_added_count',
  DIFF_VIEWER_REVIEW_SENT_TO_DROID_COUNT = 'diff_viewer_review_sent_to_droid_count',

  /** Computer idle pause metrics */
  COMPUTER_ACTIVITY_PHASE_COUNT = 'computer_activity_phase_count',
  COMPUTER_BILLED_USAGE_EMITTED_MS = 'computer_billed_usage_emitted_ms',
  COMPUTER_AUTO_PAUSE_SUCCESS_COUNT = 'computer_auto_pause_success_count',
  COMPUTER_AUTO_PAUSE_SKIPPED_COUNT = 'computer_auto_pause_skipped_count',
  COMPUTER_AUTO_PAUSE_FAILURE_COUNT = 'computer_auto_pause_failure_count',
  COMPUTER_AUTO_PAUSE_TIMEOUT_COUNT = 'computer_auto_pause_timeout_count',
  COMPUTER_AUTO_PAUSE_LATENCY = 'computer_auto_pause_latency',
  COMPUTER_PRE_SNAPSHOT_MEMORY_RECLAIM_COUNT = 'computer_pre_snapshot_memory_reclaim_count',
  COMPUTER_PRE_SNAPSHOT_MEMORY_RECLAIM_LATENCY = 'computer_pre_snapshot_memory_reclaim_latency',

  /** Computer lifecycle metrics */
  COMPUTER_LIFECYCLE_EVENT_COUNT = 'computer_lifecycle_event_count',
  COMPUTER_UPTIME_MS = 'computer_uptime_ms',
  COMPUTER_UPTIME_RECONCILIATION_COUNT = 'computer_uptime_reconciliation_count',
  COMPUTER_UPTIME_RECONCILIATION_DISCREPANCY_COUNT = 'computer_uptime_reconciliation_discrepancy_count',
  COMPUTER_OVERAGE_ENFORCEMENT_LEAK_COUNT = 'computer_overage_enforcement_leak_count',
  /** Free cloud hours drawn from a person's monthly ledger. */
  FREE_COMPUTE_CONSUMED_MS = 'free_compute_consumed_ms',
  /** A dynamic config read fell back to its schema defaults. */
  DYNAMIC_CONFIG_FALLBACK_COUNT = 'dynamic_config_fallback_count',

  /** E2B unauthorized usage metrics */
  E2B_SANDBOX_ORPHANED_USAGE_COUNT = 'e2b_sandbox_orphaned_usage_count',
  E2B_SANDBOX_INACTIVE_ORG_USAGE_COUNT = 'e2b_sandbox_inactive_org_usage_count',
  E2B_COMPUTER_DELETED_USAGE_COUNT = 'e2b_computer_deleted_usage_count',
  E2B_COMPUTER_NOT_FOUND_USAGE_COUNT = 'e2b_computer_not_found_usage_count',
  E2B_WEBHOOK_INVALID_PAYLOAD_COUNT = 'e2b_webhook_invalid_payload_count',

  /** Execution template build lifecycle and refresh-cron state metrics. */
  TEMPLATE_BUILD_EVENT_COUNT = 'template_build_event_count',
  TEMPLATE_BUILD_DURATION_MS = 'template_build_duration_ms',
  TEMPLATE_REFRESH_RUN_COUNT = 'template_refresh_run_count',
  TEMPLATE_REFRESH_TASK_OUTCOME_COUNT = 'template_refresh_task_outcome_count',
  TEMPLATE_STATE_COUNT = 'template_state_count',
  TEMPLATE_AGE_MS = 'template_age_ms',

  /** CLI local sandbox (Seatbelt/whole-process) metrics */
  SANDBOX_CLI_INIT_COUNT = 'sandbox_cli_init_count',
  SANDBOX_CLI_VIOLATION_COUNT = 'sandbox_cli_violation_count',
  SANDBOX_CLI_PERMISSION_PROMPT_COUNT = 'sandbox_cli_permission_prompt_count',
  SANDBOX_CLI_ALLOW_ALWAYS_COUNT = 'sandbox_cli_allow_always_count',

  /** Local Signals session metrics */
  LOCAL_SIGNALS_WRITE_COUNT = 'local_signals_write_count',
  LOCAL_SIGNALS_WRITE_SUCCESS_COUNT = 'local_signals_write_success_count',
  LOCAL_SIGNALS_WRITE_FAILURE_COUNT = 'local_signals_write_failure_count',
  LOCAL_SIGNALS_CLASSIFY_COUNT = 'local_signals_classify_count',
  LOCAL_SIGNALS_CLASSIFY_SUCCESS_COUNT = 'local_signals_classify_success_count',
  LOCAL_SIGNALS_CLASSIFY_FAILURE_COUNT = 'local_signals_classify_failure_count',
  LOCAL_SIGNALS_CLASSIFY_SKIPPED_COUNT = 'local_signals_classify_skipped_count',
  LOCAL_SIGNALS_CLASSIFY_FALLBACK_COUNT = 'local_signals_classify_fallback_count',
  LOCAL_SIGNALS_CLASSIFY_LATENCY_MS = 'local_signals_classify_latency_ms',
  LOCAL_SIGNALS_CALL_TYPE_DOWNGRADE_COUNT = 'local_signals_call_type_downgrade_count',
  LOCAL_SIGNALS_SESSION_END_WAIT_COUNT = 'local_signals_session_end_wait_count',
  LOCAL_SIGNALS_SESSION_END_WAIT_MS = 'local_signals_session_end_wait_ms',
  SIGNALS_SPEND_CAP_HIT_COUNT = 'signals_spend_cap_hit_count',
  SIGNALS_SPEND_CHECK_FAILURE_COUNT = 'signals_spend_check_failure_count',

  /** Frontend system health metrics */
  WEB_API_REQUEST_COUNT = 'web_api_request_count',
  WEB_API_REQUEST_ERROR_COUNT = 'web_api_request_error_count',
  WEB_AUTH_CALLBACK_START_COUNT = 'web_auth_callback_start_count',
  WEB_AUTH_CALLBACK_SUCCESS_COUNT = 'web_auth_callback_success_count',
  WEB_ERROR_BOUNDARY_TRIGGERED_COUNT = 'web_error_boundary_triggered_count',
  WEB_AUTH_TIMEOUT_COUNT = 'web_auth_timeout_count',
  WEB_SESSION_ARCHIVE_COUNT = 'web_session_archive_count',
  WEB_SESSION_UNARCHIVE_COUNT = 'web_session_unarchive_count',
  WEB_BUG_REPORT_SUBMITTED_COUNT = 'web_bug_report_submitted_count',
  WEB_BUG_REPORT_FAILURE_COUNT = 'web_bug_report_failure_count',
  WEB_AUTOMATION_CREATE_COUNT = 'web_automation_create_count',
  WEB_AUTOMATION_CREATE_FAILURE_COUNT = 'web_automation_create_failure_count',
  WEB_AUTOMATION_RUN_COUNT = 'web_automation_run_count',
  WEB_AUTOMATION_RUN_FAILURE_COUNT = 'web_automation_run_failure_count',
  AUTOMATION_CREATE_ATTEMPTED = 'automation_create_attempted',
  // Execution signal only. Emitted when a create session completes,
  // independent of whether it produced a visual or whether that visual is
  // on-brand. Artifact presence is AUTOMATION_CREATE_VISUAL_ARTIFACT;
  // compliance is AUTOMATION_VISUAL_COMPLIANT / AUTOMATION_VISUAL_NON_COMPLIANT.
  AUTOMATION_CREATE_SUCCEEDED = 'automation_create_succeeded',
  // Artifact signal: did a create produce/refresh a visual? Label
  // `artifact: visual_present | visual_missing | visual_unchanged`.
  AUTOMATION_CREATE_VISUAL_ARTIFACT = 'automation_create_visual_artifact',
  AUTOMATION_FORK_ATTEMPTED = 'automation_fork_attempted',
  AUTOMATION_FORK_SUCCEEDED = 'automation_fork_succeeded',
  AUTOMATION_FORK_FAILED = 'automation_fork_failed',
  AUTOMATION_SHARE_ATTEMPTED = 'automation_share_attempted',
  AUTOMATION_SHARE_SUCCEEDED = 'automation_share_succeeded',
  AUTOMATION_SHARE_FAILED = 'automation_share_failed',
  AUTOMATION_RUN_ATTEMPTED = 'automation_run_attempted',
  // One count per (source run, target) the chain dispatcher decided about
  // when a source automation's run ended (`nextAutomationIds`). Labels
  // `status: started | skipped | failed`, `reason`, and `type: managed |
  // template | byom | unknown` (`byom` is a file-backed target relayed to
  // its self-hosted machine's daemon; `unknown` when the outcome was
  // decided before the target loaded). `reason` is `handed_off` for a
  // start, or `handed_off_unconfirmed` for a relayed dispatch the daemon
  // never answered (the run may or may not exist on the host); the
  // `AutomationSkippedReason` for a skip; and for a failure either the
  // target's own pre-session failure reason (the run path refused the
  // dispatch) or the dispatcher step that broke (`claim`, `load_source`,
  // `load_target`, `hook`), plus `deadline` when the whole fan-out was cut
  // off at the route budget. `started` is a handoff, after which the
  // target's own run metrics take over; a step failure is a
  // `chaining_failed` run record on the target. Separable from every
  // per-run metric so chain plumbing health reads on its own.
  AUTOMATION_CHAIN_DISPATCH = 'automation_chain_dispatch_count',
  // One per chain target handed off: what its run was told about the source
  // run. Labels `status: included | truncated | unavailable | off` (`off` is
  // the target's own `passUpstreamContext` switch), `reason` on
  // `unavailable` (why the dispatcher had no output: the source's computer
  // unknown, gone, unreachable, the read timed out or failed, the run ended
  // without a message, or the relay to a self-hosted target cannot carry
  // it yet), `type` as on the dispatch metric, `orgId`, `audience`. Never
  // the output itself. Read next to `AUTOMATION_CHAIN_DISPATCH`'s
  // `started` series: the `unavailable` share is the context-delivery gap.
  AUTOMATION_CHAIN_CONTEXT = 'automation_chain_context_count',
  // Execution signal only. Emitted when a run's session reaches completion,
  // independent of whether it produced a visual or whether that visual is
  // on-brand. Artifact presence is AUTOMATION_RUN_VISUAL_ARTIFACT; compliance
  // is AUTOMATION_VISUAL_COMPLIANT / AUTOMATION_VISUAL_NON_COMPLIANT.
  AUTOMATION_RUN_SUCCEEDED = 'automation_run_succeeded',
  AUTOMATION_RUN_FAILED = 'automation_run_failed',
  // The backend refused (or the network dropped) a daemon run-failure report,
  // so the failure never reached the org's run records and the run keeps
  // rendering as a settled success. Labels `reason` (the report's own
  // failureReason) and `statusCode` identify the refusal class. Expected to
  // be zero; alertable (AUT-1987).
  AUTOMATION_RUN_FAILURE_REPORT_REJECTED = 'automation_run_failure_report_rejected',
  // The backend refused (or the network dropped) a daemon run-verdict report
  // after its retries, so the run's success never reached the org's run
  // record: for a prem-routed org the record is never created, and the runs
  // chained after a local source never start. Labels as on the failure
  // counter, with `reason` the refusal's own class since a success report
  // has no failure reason of its own. Expected to be zero; alertable.
  AUTOMATION_RUN_VERDICT_REPORT_REJECTED = 'automation_run_verdict_report_rejected',
  // A daemon run-outcome report (failure, verdict, or catch-up timing) was
  // 404'd because the org has no automation record for the id, typically an
  // org without the Automations product whose daemon ran a local HEARTBEAT.md
  // anyway; such a run can never be attributed, alerted, or auto-paused.
  // Labels `route: failure | verdict | catchup`, `orgId`, `audience`. Expected to trend
  // to zero once daemons stop dispatching for gate-off orgs (AUT-2412).
  AUTOMATION_RUN_REPORT_REJECTED_NO_RECORD = 'automation_run_report_rejected_no_record',
  // The run-alerts orphan check reported every candidate session as present
  // without proving it, so a real orphaned failure (session gone, run record
  // left) renders no alert this request. Label `reason: routing_failed |
  // missing_service_secret | customer_operated_host | listing_unsupported |
  // listing_failed | coverage_incomplete | session_probe_failed`. Expected to
  // be zero on Factory-managed deployments; alertable. `customer_operated_host`
  // is the by-design degrade for customer-operated Prem (the org-scope secret
  // never travels there) and is excluded from that expectation.
  AUTOMATION_RUN_ALERTS_ORPHAN_SUPPRESSED = 'automation_run_alerts_orphan_suppressed',
  // Platform auto-paused an automation. Label `reason: computer_deleted |
  // computer_over_capacity | consecutive_failures |
  // managed_computers_disabled | owner_inactive | org_deactivated |
  // computer_disk_full | missed_runs | workstream_inactive` mirrors
  // AutomationPausedReason.
  AUTOMATION_AUTO_PAUSED = 'automation_auto_paused',
  // A Software Factory workstream became active but some linked automations
  // it should resume stayed paused. Value is the number of automations, or of
  // workstreams when a whole sweep failed or timed out before it could count
  // them. Label `reason: resume_failed | deadline_exceeded | sweep_failed`.
  AUTOMATION_WORKSTREAM_RESUME_MISSED = 'automation_workstream_resume_missed',
  // One automation record write of an organization whose authority is Prem,
  // labeled `operation` (`<record>.<verb>`, one of `PremWriteOperation` in
  // `apps/backend/src/services/automation/enums.ts`), `outcome` (one of
  // `PremOperationOutcome` beside it: `ok | conflict | not_found |
  // unavailable | rejected | refused | skipped`; each member's doc says
  // what it means) and `orgId`. Every routed writer funnels through this one
  // point, so the cutover of an organization is chartable here rather than
  // across each caller's log line.
  AUTOMATION_PREM_WRITE_COUNT = 'automation_prem_write_count',
  // The read-side twin: one automation record read (definition, run, alert,
  // memory, skill, skill file or delivery) of such an organization, labeled
  // `operation` (one of `PremReadOperation`, same file) and the same
  // `outcome` set. A routed organization whose reads start failing shows
  // here per operation, before the 503s each caller turns them into are
  // traced back one log line at a time.
  AUTOMATION_PREM_READ_COUNT = 'automation_prem_read_count',
  // One automation claim taken by a Global dispatcher, scheduler loop,
  // watchdog or the sync route, labeled `claim` (one of `AutomationClaimKind`
  // in `apps/backend/src/services/automation/enums.ts`: the scheduled slot,
  // chain fan-out, run-target reservation and release, folder claim, release
  // and re-point), `store` (`firestore | prem`, the organization's automation
  // authority at the time of the claim), `outcome` (`won | lost | failed`;
  // a release is `won` when it completed) and `orgId`. The claims follow the
  // organization's authority with no copy between the stores, so an
  // organization's cutover shows here as its claims moving from one `store`
  // to the other, and a store that starts refusing them shows as `failed`.
  AUTOMATION_CLAIM_COUNT = 'automation_claim_count',
  // After a scheduled dispatch resumed a managed computer, whether its daemon
  // registered with the relay on its own (`outcome: not_needed`), only after
  // a supervised restart (`repaired`), or not at all (`failed`, the run then
  // fails as `daemon_unresponsive`). Label `providerType` (AUT-2252).
  AUTOMATION_DAEMON_REPAIR = 'automation_daemon_repair',
  // Missed-run watchdog (silent local outage detection). Counters for outage
  // doc lifecycle; labels `detectedBy: recovery | watchdog` and, on close,
  // `closedReason` mirroring AUTOMATION_MISSED_RUN_CLOSED_REASONS.
  AUTOMATION_MISSED_RUNS_OUTAGE_OPENED = 'automation_missed_runs_outage_opened',
  AUTOMATION_MISSED_RUNS_OUTAGE_CLOSED = 'automation_missed_runs_outage_closed',
  // Gauge: open outages observed by the last watchdog sweep (fleet-health
  // at-a-glance; a sudden spike suggests a platform-side regression).
  AUTOMATION_MISSED_RUNS_OPEN_OUTAGES = 'automation_missed_runs_open_outages',
  // Every missed-run alert attempt. Label `outcome: queued | suppressed |
  // failed` (queued = merged into the owner's digest; suppressed = no
  // reachable owner, or an outage the owner closed themselves by
  // pausing/deleting/rescheduling), so alert noise stays observable even
  // though emails are digested.
  AUTOMATION_MISSED_RUNS_ALERT = 'automation_missed_runs_alert',
  // One owner alert digest email handed to Loops (labels `orgId`, `userId`).
  // At most one per owner per org per day by construction; a per-user rate
  // above that means the digest debounce broke.
  AUTOMATION_ALERT_DIGEST_SENT = 'automation_alert_digest_sent',
  // One automation listed in a sent digest email (labels `orgId`, `userId`,
  // `reason` = AutomationAlertKind, `failureReason` for run failures). The
  // ratio to AUTOMATION_ALERT_DIGEST_SENT is how many broken automations the
  // average alerted owner has; the reason mix is what they are broken by.
  AUTOMATION_ALERT_DIGEST_ITEM = 'automation_alert_digest_item',
  // One inbox notification email handed to Loops (labels `orgId`, `userId`).
  // Unbounded per user by design: the per-user daily rate is the signal
  // that grouping or a digest option is wanted.
  INBOX_EMAIL_SENT = 'inbox_email_sent',
  // One pending inbox item settled by a dispatch (labels `orgId`, `userId`,
  // `itemType`, `outcome` = InboxEmailItemOutcome). The share of
  // `resolved` and `read` is how often the chosen delay was too short;
  // `abandoned` is an item dropped after three failed sends. `sent` also
  // counts an item the per-send cap left out of the email it settled with.
  INBOX_EMAIL_ITEM = 'inbox_email_item',
  // A dispatch's read-back or send threw (labels `orgId`, `userId`); the
  // outbox holds the claim through a backoff and the cron retries it.
  INBOX_EMAIL_SEND_FAILED = 'inbox_email_send_failed',
  // The post-commit sink could not plan email for a committed inbox change
  // (labels `orgId`, `userId`). Emission is at-most-once, so this is the
  // loss rate; a visible rate is the case for a reconciliation sweep.
  INBOX_EMAIL_PLAN_FAILED = 'inbox_email_plan_failed',
  // Pending inbox items added to a recipient's email outbox by one plan
  // (labels `orgId`, `userId`). The ratio to
  // INBOX_EMAIL_ITEM outcomes is how much of what is planned is still
  // wanted by the time it is due.
  INBOX_EMAIL_PLANNED = 'inbox_email_planned',
  // A best-effort nextExpectedRunAt/watchdogDueAt write was dropped (label
  // `operation`). The sweep trusts the stamp, so sustained non-zero values
  // here are what would make it convict a healthy automation.
  AUTOMATION_MISSED_RUNS_BOOKKEEPING_FAILED = 'automation_missed_runs_bookkeeping_failed',
  // One count per release-reconciler invocation, labeled `outcome:
  // completed | truncated | failed`. Truncated means the pass left work
  // undone (soft deadline, scan cap, or deferred legacy-run adoption); failed
  // means it threw before finishing (otherwise indistinguishable from a cron
  // that never fired). Sustained truncation or failure without completion is
  // alertable.
  AUTOMATION_SCHEDULER_RECONCILE_PASS = 'automation_scheduler_reconcile_pass',
  // One count per Vercel run-status read the reconciler makes for an overdue
  // Active-marked scheduler doc, labeled
  // `outcome: dead | alive | not_found | unknown`. A sustained `unknown` share
  // means the status API is failing and dead loops are staying dead; a
  // sustained `not_found` share means this deployment is checking runs that
  // live in another Vercel Workflow world (a region-gate leak); the `alive`
  // count is the overdue-but-alive population, of which the wedged share is
  // re-armed (see AUTOMATION_SCHEDULER_DEAD_LOOP_REARMED) and the rest are
  // loops still inside the late-wake allowance, or re-armed after the missed
  // slot and not yet at their own.
  AUTOMATION_SCHEDULER_LIVENESS_CHECK = 'automation_scheduler_liveness_check',
  // An automation doc claiming an Active scheduler at the current version
  // whose Vercel workflow run the reconciler force re-armed, labeled
  // `reason: dead | wedged`: `dead` is a run verified terminal, `wedged` a
  // run that still reported alive but had slept through a slot it owed (a
  // sleep the queue dropped, a lost step completion). A sustained `wedged`
  // rate after a release means the scheduler runtime is losing loops again.
  AUTOMATION_SCHEDULER_DEAD_LOOP_REARMED = 'automation_scheduler_dead_loop_rearmed',
  // Watchdog sweep bookkeeping: candidates scanned per sweep.
  AUTOMATION_WATCHDOG_SCANNED = 'automation_watchdog_scanned',
  // Overdue automations a sweep could not examine within its time budget.
  // Expected to be zero: non-zero means detection latency is no longer
  // bounded by the grace window and the query needs sharding.
  AUTOMATION_WATCHDOG_DEADLINE_EXCEEDED = 'automation_watchdog_deadline_exceeded',
  // Hung-run watchdog: run records flipped from a stale `running` to
  // failed/run_never_completed by the sweep. Steady state ~2 per hourly
  // sweep; a spike means daemons are dying mid-run (or the threshold broke).
  AUTOMATION_HUNG_RUN_FLIPPED = 'automation_hung_run_flipped',
  // The sweep hit HUNG_RUN_MAX_FLIPS_PER_SWEEP and stopped convicting.
  // Expected to be zero outside a deliberate backfill; alertable otherwise.
  AUTOMATION_HUNG_RUN_FLIP_CAP_HIT = 'automation_hung_run_flip_cap_hit',
  // Transient deferral, not an execution failure: a due run could not be
  // dispatched (e.g. no authenticated client connection) and is retried on the
  // next poll. Emitted instead of AUTOMATION_RUN_FAILED so "couldn't dispatch"
  // is not conflated with "agent ran and failed", and never persisted as a run
  // record (it would otherwise re-fire every poll and skew success rates).
  AUTOMATION_RUN_SKIPPED = 'automation_run_skipped',
  // A run-record write failed and was swallowed by `safeRecordRun` (run
  // bookkeeping must never break a dispatch path). Every increment is an
  // Axiom automation event with no matching warehouse run record, i.e. the
  // shape of the BigQuery/Axiom reconciliation gap; expected ~zero.
  AUTOMATION_RUN_RECORD_WRITE_FAILED = 'automation_run_record_write_failed',
  // Artifact signal: did a run produce/refresh a visual? Label
  // `artifact: visual_present | visual_missing | visual_unchanged`.
  AUTOMATION_RUN_VISUAL_ARTIFACT = 'automation_run_visual_artifact',
  // Compliance signals (single canonical emitter: backend publish gate).
  // NON_COMPLIANT is per visual; BRAND_ISSUE carries per-issue labels.
  AUTOMATION_VISUAL_NON_COMPLIANT = 'automation_visual_non_compliant',
  AUTOMATION_VISUAL_COMPLIANT = 'automation_visual_compliant',
  AUTOMATION_VISUAL_BRAND_ISSUE = 'automation_visual_brand_issue',
  WEB_SETTINGS_MUTATION_COUNT = 'web_settings_mutation_count',
  WEB_TERMINAL_TOGGLE_COUNT = 'web_terminal_toggle_count',
  WEB_VSCODE_OPEN_COUNT = 'web_vscode_open_count',
  WEB_SETTINGS_NAV_CLICK_COUNT = 'web_settings_nav_click_count',
  WEB_PROFILE_DROPDOWN_CLICK_COUNT = 'web_profile_dropdown_click_count',
  WEB_ACCOUNT_PORTAL_ACTION_COUNT = 'web_account_portal_action_count',
  WEB_ACCOUNT_PORTAL_VIEW_COUNT = 'web_account_portal_view_count',
  /**
   * Agent Effectiveness page engagement. Labels reuse existing dimensions:
   * `surface` is the tab, `outcome` the load result, `identifier`/`action`
   * the filter and its bucketed value, `itemType` the drill-down target, and
   * `type` the callout shown.
   */
  WEB_EFFECTIVENESS_PAGE_VIEW_COUNT = 'web_effectiveness_page_view_count',
  WEB_EFFECTIVENESS_TAB_DWELL_MS = 'web_effectiveness_tab_dwell_ms',
  WEB_EFFECTIVENESS_LOAD_MS = 'web_effectiveness_load_ms',
  WEB_EFFECTIVENESS_FILTER_CHANGE_COUNT = 'web_effectiveness_filter_change_count',
  WEB_EFFECTIVENESS_DRILLDOWN_COUNT = 'web_effectiveness_drilldown_count',
  WEB_EFFECTIVENESS_CALLOUT_IMPRESSION_COUNT = 'web_effectiveness_callout_impression_count',
  FRONTEND_PRIMARY_NAVIGATION_CLICK_COUNT = 'frontend_primary_navigation_click_count',
  WEB_MODEL_CHANGE_COUNT = 'web_model_change_count',
  WEB_AUTONOMY_LEVEL_CHANGE_COUNT = 'web_autonomy_level_change_count',
  WEB_SPEC_MODE_TOGGLE_COUNT = 'web_spec_mode_toggle_count',
  FRONTEND_SESSION_DESIGN_MODE_ACTION_COUNT = 'frontend_session_design_mode_action_count',
  FRONTEND_NEW_SESSION_TARGET_ACTION_COUNT = 'frontend_new_session_target_action_count',
  FRONTEND_SESSION_PANEL_ACTION_COUNT = 'frontend_session_panel_action_count',
  FRONTEND_SESSION_SIDEBAR_ACTION_COUNT = 'frontend_session_sidebar_action_count',
  FRONTEND_SESSION_CREATE_OUTCOME_COUNT = 'frontend_session_create_outcome_count',
  FRONTEND_SESSION_OPEN_OUTCOME_COUNT = 'frontend_session_open_outcome_count',
  /** Saved Software Factory Draft launches by `outcome`: started, failed, or stalled. */
  FRONTEND_SOFTWARE_FACTORY_CREATION_LAUNCH_COUNT = 'frontend_software_factory_creation_launch_count',
  FRONTEND_SESSION_READY_DURATION_MS = 'frontend_session_ready_duration_ms',
  /** New Mission dialog funnel by `action`: opened, submitted, started, failed, closed. */
  FRONTEND_MISSION_V2_START_COUNT = 'frontend_mission_v2_start_count',
  /** New Mission Start to orchestrator ready, or to failure, by `outcome`. */
  FRONTEND_MISSION_V2_START_DURATION_MS = 'frontend_mission_v2_start_duration_ms',
  /** Messages the user typed into a Missions 2.0 chat, by `missionRole`. */
  FRONTEND_MISSION_V2_MESSAGE_SENT_COUNT = 'frontend_mission_v2_message_sent_count',
  /** Shared-folder additions from the mission Files tab, by `outcome`. */
  FRONTEND_MISSION_V2_FILES_UPLOAD_COUNT = 'frontend_mission_v2_files_upload_count',
  /** Files left out of a shared-folder addition, by `skippedReason`. */
  FRONTEND_MISSION_V2_FILES_UPLOAD_SKIP_COUNT = 'frontend_mission_v2_files_upload_skip_count',
  /** Working-state arrival in the renderer to the attention sound starting, by slot `type` and `outcome`. */
  FRONTEND_ATTENTION_SOUND_LATENCY_MS = 'frontend_attention_sound_latency_ms',
  /** Desktop app lifecycle metrics */
  DESKTOP_ERROR_TOAST_COUNT = 'desktop_error_toast_count',
  DESKTOP_APP_READY_COUNT = 'desktop_app_ready_count',
  DESKTOP_APP_QUIT_COUNT = 'desktop_app_quit_count',
  DESKTOP_DAEMON_START_COUNT = 'desktop_daemon_start_count',
  DESKTOP_DAEMON_AVAILABLE_BROADCAST_COUNT = 'desktop_daemon_available_broadcast_count',
  DESKTOP_DAEMON_CRASH_COUNT = 'desktop_daemon_crash_count',
  DESKTOP_DAEMON_RESTART_COUNT = 'desktop_daemon_restart_count',
  DESKTOP_DAEMON_RESTART_EXHAUSTED_COUNT = 'desktop_daemon_restart_exhausted_count',
  DESKTOP_DAEMON_HEALTH_TIMEOUT_COUNT = 'desktop_daemon_health_timeout_count',
  DESKTOP_RENDERER_CRASH_COUNT = 'desktop_renderer_crash_count',
  DESKTOP_RENDERER_UNRESPONSIVE_COUNT = 'desktop_renderer_unresponsive_count',
  DESKTOP_RENDERER_UNRESPONSIVE_DURATION_MS = 'desktop_renderer_unresponsive_duration_ms',
  /**
   * Desktop process memory in MiB by `type` (process role and measure) and
   * `phase` (`periodic` or the exiting role); see docs/cli-observability.md.
   */
  DESKTOP_MEMORY_MB = 'desktop_memory_mb',
  /** GPU, utility, and other child process exits other than `clean-exit`, by `type`. */
  DESKTOP_CHILD_PROCESS_GONE_COUNT = 'desktop_child_process_gone_count',
  DESKTOP_UPDATE_DOWNLOADED_COUNT = 'desktop_update_downloaded_count',
  DESKTOP_UPDATE_ERROR_COUNT = 'desktop_update_error_count',
  DESKTOP_UPDATE_CHECK_COUNT = 'desktop_update_check_count',
  DESKTOP_UPDATE_AVAILABLE_COUNT = 'desktop_update_available_count',
  DESKTOP_UPDATE_INSTALL_TRIGGERED_COUNT = 'desktop_update_install_triggered_count',
  DESKTOP_UPDATE_SUCCESS_COUNT = 'desktop_update_success_count',
  DESKTOP_UPDATE_FAILURE_COUNT = 'desktop_update_failure_count',
  DESKTOP_UPDATE_DOWNLOAD_DURATION_MS = 'desktop_update_download_duration_ms',
  DESKTOP_VERSION_UNSUPPORTED_COUNT = 'desktop_version_unsupported_count',

  /**
   * Layered shutdown timing: daemon-internal -> desktop daemon child ->
   * Electron before-quit. `forced` means the SIGKILL/timeout fallback fired.
   */
  DAEMON_INTERNAL_STOP_DURATION_MS = 'daemon_internal_stop_duration_ms',
  DESKTOP_DAEMON_STOP_DURATION_MS = 'desktop_daemon_stop_duration_ms',
  DESKTOP_DAEMON_STOP_FORCED_COUNT = 'desktop_daemon_stop_forced_count',
  DESKTOP_SHUTDOWN_DURATION_MS = 'desktop_shutdown_duration_ms',
  DESKTOP_SHUTDOWN_FORCED_COUNT = 'desktop_shutdown_forced_count',

  /**
   * Layered startup timing, symmetric to the shutdown chain above.
   * `desktop_daemon_first_health_ok` is the user-visible "daemon ready" SLI.
   */
  DAEMON_INTERNAL_START_DURATION_MS = 'daemon_internal_start_duration_ms',
  DESKTOP_DAEMON_SPAWN_DURATION_MS = 'desktop_daemon_spawn_duration_ms',
  DESKTOP_DAEMON_FIRST_HEALTH_OK_DURATION_MS = 'desktop_daemon_first_health_ok_duration_ms',
  DESKTOP_STARTUP_TOTAL_DURATION_MS = 'desktop_startup_total_duration_ms',
  DESKTOP_STARTUP_PHASE_DURATION_MS = 'desktop_startup_phase_duration_ms',
  DESKTOP_STARTUP_MILESTONE_MS = 'desktop_startup_milestone_ms',
  DESKTOP_UPDATE_CHECK_DURATION_MS = 'desktop_update_check_duration_ms',
  /** One desktop update step the download and check histograms do not cover, labelled by `phase`, `outcome`, and `installType`. */
  DESKTOP_UPDATE_PHASE_DURATION_MS = 'desktop_update_phase_duration_ms',

  /** Relay service connection metrics. All emissions centralized in apps/relay/src/metrics/RelayMetrics.ts. */
  RELAY_ACTIVE_COMPUTERS_COUNT = 'relay_active_computers_count',
  RELAY_ACTIVE_CLIENTS_COUNT = 'relay_active_clients_count',
  RELAY_COMPUTER_CONNECT_COUNT = 'relay_computer_connect_count',
  RELAY_CLIENT_CONNECT_COUNT = 'relay_client_connect_count',
  RELAY_CLIENT_REJECTED_COUNT = 'relay_client_rejected_count',
  RELAY_HEARTBEAT_COUNT = 'relay_heartbeat_count',
  RELAY_COMPUTER_PONG_TIMEOUT_COUNT = 'relay_computer_pong_timeout_count',
  RELAY_COMPUTER_SEND_STALLED_COUNT = 'relay_computer_send_stalled_count',
  RELAY_SUBPROTOCOL_UNMATCHED_COUNT = 'relay_subprotocol_unmatched_count',
  RELAY_MAX_COMPUTER_PONG_AGE_MS = 'relay_max_computer_pong_age_ms',
  RELAY_COMPUTER_DUPLICATE_REPLACED_COUNT = 'relay_computer_duplicate_replaced_count',
  RELAY_COMPUTER_DUPLICATE_SELF_FLAP_COUNT = 'relay_computer_duplicate_self_flap_count',
  RELAY_COMPUTER_GRACE_RECONNECT_COUNT = 'relay_computer_grace_reconnect_count',
  RELAY_GRACE_FRAMES_FLUSHED_COUNT = 'relay_grace_frames_flushed_count',
  RELAY_GRACE_FRAMES_DROPPED_COUNT = 'relay_grace_frames_dropped_count',
  RELAY_COMPUTER_DUPLICATE_CONFLICT_COUNT = 'relay_computer_duplicate_conflict_count',
  RELAY_COMPUTER_RATE_LIMITED_COUNT = 'relay_computer_rate_limited_count',
  RELAY_REGISTRY_ACTIVE_LEASES_COUNT = 'relay_registry_active_leases_count',
  RELAY_REGISTRY_LEASE_CLAIM_COUNT = 'relay_registry_lease_claim_count',
  RELAY_REGISTRY_LEASE_LOST_COUNT = 'relay_registry_lease_lost_count',
  RELAY_REGISTRY_ROUTE_COUNT = 'relay_registry_route_count',

  /** Compute-gateway service metrics. All emissions centralized in apps/compute-gateway/src/metrics/GatewayMetrics.ts. */
  COMPUTE_GATEWAY_HEARTBEAT_COUNT = 'compute_gateway_heartbeat_count',
  COMPUTE_GATEWAY_RPC_UNAUTHORIZED_COUNT = 'compute_gateway_rpc_unauthorized_count',
  COMPUTE_GATEWAY_RPC_NOT_CONNECTED_COUNT = 'compute_gateway_rpc_not_connected_count',
  COMPUTE_GATEWAY_RPC_RESULT_COUNT = 'compute_gateway_rpc_result_count',
  COMPUTE_GATEWAY_REGISTRATION_ACCEPTED_COUNT = 'compute_gateway_registration_accepted_count',
  COMPUTE_GATEWAY_REGISTRATION_REJECTED_COUNT = 'compute_gateway_registration_rejected_count',
  COMPUTE_GATEWAY_ACTIVE_REGISTRATIONS_GAUGE = 'compute_gateway_active_registrations_gauge',

  /**
   * Inference requests the agent loop added because a tool catalog settled
   * after a turn's snapshot with tools that turn was not offered: the
   * in-loop continuation when it settles before the model's final message,
   * or the wake turn that continues an idle session afterwards. At most one
   * per user turn, counted once, when its response lands. Labelled by
   * `source`: `connector`, `mcp`, or `multi` when several sources earned the
   * same request; and by `outcome`: `tool_used` (the response called, or
   * loaded through ToolSearch, a tool the request added), `other_tool`
   * (called only tools it already had), `text` (answered in text alone), or
   * `silent` (no call and no text, the reply asked for when none of the
   * added tools apply).
   */
  LATE_TOOL_CATALOG_FOLLOW_UP_COUNT = 'late_tool_catalog_follow_up_count',
}
