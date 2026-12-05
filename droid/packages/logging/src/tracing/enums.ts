export enum SpanName {
  // WebSocket spans
  WEBSOCKET_CONNECT = 'websocket.connect',

  // ----------------------------------------------------------------
  // Web client spans (frontend-initiated). All `web.*` spans live in
  // this block so they're easy to find. Mirror-namespaced against the
  // daemon-side spans they correspond to (e.g. web.daemon.authenticate
  // ↔ daemon.authenticate).
  // ----------------------------------------------------------------

  /** Generic client-side wait for a JSON-RPC round-trip to the daemon. */
  WEB_RPC_REQUEST = 'web.rpc_request',

  /**
   * Wraps a single fetchApi call to the backend HTTP API. One span per
   * HTTP request, regardless of caller. Always emits a traceparent so
   * the backend can root its handler span as a child. Stamped with
   * factory.api.endpoint, http.method, http.status_code.
   */
  WEB_API_REQUEST = 'web.api.request',
  /**
   * Wraps a React Query queryFn invocation. Parent of the inner
   * WEB_API_REQUEST. Lets dashboards split user-action vs background
   * refetch latency once a cause attribute is added.
   */
  WEB_API_QUERY = 'web.api.query',

  /**
   * Client-side wait for the daemon.authenticate JSON-RPC round-trip
   * (send + relay forward + daemon handler + relay forward back +
   * parse). Diff with the daemon-side DAEMON_AUTHENTICATE span =
   * relay-network round-trip + client-side queueing.
   */
  WEB_DAEMON_AUTHENTICATE = 'web.daemon.authenticate',
  /**
   * Single attempt of the connect+authenticate cycle inside
   * connectWithRetry. Multiple of these per COMPUTER_CONNECT when the
   * daemon isn't ready yet. Use sum/count to separate retry-loop sleep
   * time from in-flight work.
   */
  WEB_DAEMON_CONNECT_ATTEMPT = 'web.daemon.connect_attempt',

  /** Full client-side relay authentication flow (token + handshake). */
  WEB_RELAY_AUTH = 'web.relay_auth',
  /** Fetching the access token used for relay.authenticate. */
  WEB_RELAY_AUTH_TOKEN_FETCH = 'web.relay_auth.token_fetch',
  /** JSON-RPC relay.authenticate challenge/response over the open socket. */
  WEB_RELAY_AUTH_HANDSHAKE = 'web.relay_auth.handshake',
  /** Client-side authenticated channel negotiation and identity verification. */
  WEB_SECURE_CHANNEL_HANDSHAKE = 'web.secure_channel.handshake',

  // Web client spans (frontend receiving from daemon)
  WEB_RECEIVE_NOTIFICATION = 'web.receive_notification',
  WEB_RECEIVE_PERMISSION_REQUEST = 'web.receive_permission_request',
  WEB_RECEIVE_ASK_USER_REQUEST = 'web.receive_ask_user_request',
  WEB_RECEIVE_PICK_OPTIONS_REQUEST = 'web.receive_pick_options_request',

  /**
   * User-initiated send-message turn in an active session. Wraps the
   * whole client-side flow: queue gate, optimistic render, add-user-message
   * RPC, daemon round-trip. Root span for an interactive message turn.
   */
  WEB_USER_SEND_MESSAGE = 'web.user.send_message',
  /**
   * User-initiated session-interrupt action. Wraps the interrupt RPC and
   * the optimistic-cancel bookkeeping.
   */
  WEB_USER_INTERRUPT_SESSION = 'web.user.interrupt_session',

  // Frontend session orchestration spans
  WEB_NEW_SESSION_LOCAL = 'web.new_session.local',
  WEB_NEW_SESSION_CLOUD = 'web.new_session.cloud',
  WEB_NEW_SESSION_COMPUTER = 'web.new_session.computer',
  WEB_NEW_SESSION_CREATE_SANDBOX = 'web.new_session.create_sandbox',
  WEB_NEW_SESSION_ESTABLISH_CONNECTION = 'web.new_session.establish_connection',
  WEB_INITIALIZE_SESSION_AND_ADD_MESSAGE = 'web.initialize_session_and_add_message',
  WEB_SESSION_OPEN = 'web.session_open',
  WEB_SESSION_LOAD = 'web.session_load',
  /** The app opened a session from a link in a delegation's messages. */
  WEB_DELEGATION_LINK_OPEN = 'web.delegation_link_open',

  // ----------------------------------------------------------------
  // Daemon-side spans (server in the daemon process)
  // ----------------------------------------------------------------
  DAEMON_AUTHENTICATE = 'daemon.authenticate',
  DAEMON_RECEIVE_NOTIFICATION = 'daemon.receive_notification',
  DAEMON_RECEIVE_PERMISSION_REQUEST = 'daemon.receive_permission_request',
  DAEMON_RECEIVE_ASK_USER_REQUEST = 'daemon.receive_ask_user_request',
  DAEMON_RECEIVE_PICK_OPTIONS_REQUEST = 'daemon.receive_pick_options_request',
  DAEMON_DROID_SPAWN = 'daemon.droid_spawn',
  DAEMON_IDLE_UPDATE = 'daemon.idle_update',
  DAEMON_TERMINAL_CREATE = 'daemon.terminal_create',
  /**
   * One daemon-side relay connect attempt: credential resolve + socket
   * open (TCP+TLS+WS upgrade) + auth-requirement probe + relay.authenticate
   * handshake. Stamped with per-substep `factory.relay.connect.*_ms`
   * durations so the structural `daemon.start()` floor can be attributed to
   * a specific phase. Mirrors the client-side `web.relay_auth` family.
   */
  DAEMON_RELAY_CONNECT = 'daemon.relay_connect',

  // Envelope span covering the full server-side handling of one
  // JSON-RPC request: parse + validate + route + dispatch + serialize.
  DAEMON_RPC_REQUEST = 'daemon.rpc_request',
  // Inner span covering just the handler dispatch, nested inside
  // DAEMON_RPC_REQUEST. Diff with the envelope = pre/post-dispatch
  // overhead (parse + serialize).
  DAEMON_RPC_DISPATCH = 'daemon.rpc_dispatch',
  /**
   * One wait that can hold a daemon JSON-RPC request, discriminated by
   * factory.daemon.rpc.phase (closed DaemonRpcPhase set), the same pattern
   * as CLI_STARTUP_PHASE. A child of the span that was active when the wait
   * began, and never a parent itself.
   */
  DAEMON_RPC_PHASE = 'daemon.rpc.phase',

  // ----------------------------------------------------------------
  // CLI spans
  // ----------------------------------------------------------------
  /**
   * Factory-only envelope for one top-level `droid exec` process. Backdated
   * to process start and ended immediately before the shutdown trace flush;
   * CLI_STARTUP and the Factory copy of the agent turn are its children.
   */
  CLI_EXEC = 'cli.exec',
  /** Coordinated shutdown, ending before the final Factory export. */
  CLI_SHUTDOWN = 'cli.shutdown',
  CLI_SHUTDOWN_PHASE = 'cli.shutdown.phase',
  CLI_SHUTDOWN_HOOK = 'cli.shutdown.hook',
  /**
   * Span for one CLI process startup. One per process, backdated to process
   * start, ended at input_ready (TUI) or ready (exec/daemon). It is a root in
   * every mode except top-level exec, where CLI_EXEC adopts it.
   * Boundary milestones (first_paint, input_ready, ...) are events on it.
   */
  CLI_STARTUP = 'cli.startup',
  /**
   * One measured startup region nested under CLI_STARTUP, discriminated by
   * factory.cli.startup.phase (closed set) rather than per-phase span
   * names — same pattern as COMPUTER_PROVISION_STEP.
   */
  CLI_STARTUP_PHASE = 'cli.startup.phase',
  /**
   * One wait on a session's pre-turn path, discriminated by
   * factory.cli.pre_turn.step (closed set). Recorded by the CLI on the startup
   * recorder's clock; precedes the turn, so never a turn child.
   */
  CLI_PRE_TURN_WAIT = 'cli.pre_turn_wait',
  CLI_RPC_REQUEST = 'cli.rpc_request',
  /**
   * One step that can hold a session load in the CLI, discriminated by
   * factory.cli.session_load.phase (closed SessionLoadPhase set), the same
   * pattern as CLI_STARTUP_PHASE. A child of the span that was active when
   * the step began, CLI_RPC_REQUEST for a worker's load_session, and never a
   * parent itself. A load with no active span records none.
   */
  CLI_SESSION_LOAD_PHASE = 'cli.session_load.phase',
  CLI_SEND_NOTIFICATION = 'cli.send_notification',
  CLI_REQUEST_PERMISSION = 'cli.request_permission',
  CLI_REQUEST_ASK_USER = 'cli.request_ask_user',
  CLI_REQUEST_PICK_OPTIONS = 'cli.request_pick_options',

  // CLI (TUI / in-process mode) — mirrors web.receive_* spans so TUI session
  // events are observable in the same trace tree as WebSocket-path events.
  CLI_RECEIVE_NOTIFICATION = 'cli.receive_notification',
  CLI_RECEIVE_PERMISSION_REQUEST = 'cli.receive_permission_request',
  CLI_RECEIVE_ASK_USER_REQUEST = 'cli.receive_ask_user_request',

  // Wraps SessionController.createSession. Stamped with
  // factory.session.origin derived from the CLI runtime mode.
  CLI_CREATE_SESSION = 'cli.create_session',
  CLI_SKILL_ACTIVATION = 'cli.skill_activation',

  // ----------------------------------------------------------------
  // Computer lifecycle spans
  // ----------------------------------------------------------------
  COMPUTER_CREATE = 'computer.create',
  COMPUTER_PROVISION = 'computer.provision',
  /**
   * One provisioning step (install binary, setup user, start services, ...)
   * nested under COMPUTER_PROVISION. Stamped with factory.provision.step so
   * dashboards can break provision latency down by step and spot a step
   * creeping toward the sandbox idle TTL.
   */
  COMPUTER_PROVISION_STEP = 'computer.provision.step',
  /**
   * A named operation within a provisioning trace. Stamped with
   * factory.provision.operation so dashboards can attribute latency to a
   * specific backend or sandbox phase.
   */
  COMPUTER_PROVISION_OPERATION = 'computer.provision.operation',
  COMPUTER_CONNECT = 'computer.connect',
  COMPUTER_CONNECT_DISCOVERY = 'computer.connect.discovery',
  COMPUTER_ENSURE_RUNNING = 'computer.ensure_running',
  COMPUTER_RESTART = 'computer.restart',
  COMPUTER_DELETE = 'computer.delete',
  /**
   * Client-side root of one computer list request. Its COMPUTER_LIST_PHASE
   * children split the wait; the request phase parents the backend's spans.
   */
  COMPUTER_LIST = 'computer.list',
  /**
   * One bounded phase of listing computers, on the client or the backend.
   * Stamped with factory.computer.list.phase and the counts it observes.
   */
  COMPUTER_LIST_PHASE = 'computer.list.phase',
  /**
   * One bounded phase of reading one computer for a caller, by id or by
   * name. Stamped with factory.computer.read.phase.
   */
  COMPUTER_READ_PHASE = 'computer.read.phase',

  // E2B SDK call sub-spans — let dashboards split slow lifecycle spans
  // between control-plane state lookup, sandbox creation, and connects.
  E2B_SANDBOX_LIST = 'e2b.sandbox.list',
  E2B_SANDBOX_CREATE = 'e2b.sandbox.create',
  E2B_SANDBOX_GET_INFO = 'e2b.sandbox.get_info',
  E2B_SANDBOX_CONNECT = 'e2b.sandbox.connect',

  // Relay frame-forward span. Stamped with factory.relay.direction.
  RELAY_FORWARD = 'relay.forward',
  // Compute Gateway's Factory-owned portion of an OpenCompute RPC round-trip.
  // Trace context stops at the gateway and is never added to OpenCompute frames.
  COMPUTE_GATEWAY_RPC_FORWARD = 'compute_gateway.rpc.forward',

  // Wraps createSessionInternal on the backend. Stamped with
  // factory.session.origin derived from sessionSource.platform.
  BACKEND_CREATE_SESSION = 'backend.create_session',
  /** Wraps submission of one user message to an authenticated daemon session. */
  BACKEND_ADD_MESSAGE = 'backend.add_message',
  /**
   * One source-control provider request sent through the SCM egress proxy,
   * ending when response headers arrive.
   */
  SCM_REQUEST = 'scm.request',
  /** Decides whether a user may read one pull request by URL. */
  PULL_REQUEST_ACCESS_CHECK = 'pull_request.access_check',
  /** Filters one page of a Code Review list to repositories the member can access. */
  PULL_REQUEST_LIST_ACCESS_FILTER = 'pull_request.list_access_filter',
  /** Resolves the identity behind one request's bearer credential. */
  ROUTE_IDENTITY_RESOLVE = 'route_identity.resolve',
  /**
   * One bounded phase of resolving a request's route context after its
   * identity. Stamped with factory.route_context.phase.
   */
  ROUTE_CONTEXT_PHASE = 'route_context.phase',

  // Managed LLM proxy request breakdown shared by hosted backend and Prem.
  LLM_PROXY_REQUEST = 'llm_proxy.request',
  LLM_PROXY_PHASE = 'llm_proxy.phase',
  /**
   * One Factory-hosted Prem HTTP request outside the LLM proxy, named by its
   * matched route pattern rather than the raw path.
   */
  PREM_REQUEST = 'prem.request',

  // ----------------------------------------------------------------
  // Task-oriented Droid execution spans
  // ----------------------------------------------------------------
  /** Root span for one POST /api/v0/droid/execute operation. */
  DROID_EXECUTION_EXECUTE = 'droid_execution.execute',
  /** Full control-plane creation of one unlisted execution Computer. */
  DROID_EXECUTION_COMPUTER_INSTANTIATE = 'droid_execution.computer.instantiate',
  DROID_EXECUTION_COMPUTER_CREATE_RECORD = 'droid_execution.computer.create_record',
  DROID_EXECUTION_COMPUTER_CREATE_API_KEY = 'droid_execution.computer.create_api_key',
  DROID_EXECUTION_COMPUTER_ACTIVATE = 'droid_execution.computer.activate',
  /** Waits for the newly provisioned Computer daemon to report relay readiness. */
  DROID_EXECUTION_COMPUTER_RELAY_READY = 'droid_execution.computer.relay_ready',
  /** Connects to factoryd, creates the session, and submits its first message. */
  DROID_EXECUTION_SESSION_START = 'droid_execution.session.start',

  // ----------------------------------------------------------------
  // Sandbox environment spans. Keep them unsampled: dashboards count
  // runs and builds from these spans.
  // ----------------------------------------------------------------
  /** One invocation of the sandbox environment refresh cron. */
  SANDBOX_ENVIRONMENT_REFRESH_RUN = 'sandbox_environment.refresh.run',
  /**
   * One terminal build, reconstructed from the build document after its
   * final store write. Roots its own trace and links to the workflow run.
   */
  SANDBOX_ENVIRONMENT_BUILD = 'sandbox_environment.build',
  /** Backdated child of SANDBOX_ENVIRONMENT_BUILD for one lifecycle phase. */
  SANDBOX_ENVIRONMENT_BUILD_PHASE = 'sandbox_environment.build.phase',
  /**
   * One attempt to provision a Computer from a sandbox environment, from API
   * key creation through activation. Parent of the per-step provisioning
   * spans; carries the attempt's terminal outcome.
   */
  SANDBOX_ENVIRONMENT_COMPUTER_PROVISION = 'sandbox_environment.computer.provision',
  /**
   * One request to provision a Computer from a sandbox environment, from the
   * entry point's checks through the attempt. Carries the environment, the
   * surface and, for a refusal, `outcome=rejected` with its class.
   */
  SANDBOX_ENVIRONMENT_PROVISION_REQUEST = 'sandbox_environment.provision.request',
  /**
   * One launch recorded as environment activity on its refresh task. Carries
   * whether `lastActiveAt` was written and whether a dormant refresh was woken.
   */
  SANDBOX_ENVIRONMENT_ACTIVITY_RECORD = 'sandbox_environment.activity.record',

  // ----------------------------------------------------------------
  // CLI local sandbox (Seatbelt/whole-process) spans
  // ----------------------------------------------------------------
  /** Wraps SandboxService.initialize(). Stamped with factory.sandbox.* attributes. */
  SANDBOX_INIT = 'sandbox.init',
  /** Wraps requestSandboxPermission(). Stamped with violation and decision attributes. */
  SANDBOX_ENFORCE = 'sandbox.enforce',
}

/** Low-cardinality phases used by COMPUTER_PROVISION_OPERATION spans. */
export enum ProvisioningOperation {
  SandboxList = 'sandbox.list',
  SandboxCreate = 'sandbox.create',
  SandboxReuseConnect = 'sandbox.reuse_connect',
  SandboxConnect = 'sandbox.connect',
  SandboxPause = 'sandbox.pause',
  SandboxReboot = 'sandbox.reboot',
  SandboxKill = 'sandbox.kill',
  SandboxCommand = 'sandbox.command',
  SandboxFileWrite = 'sandbox.file_write',
  DroidBinaryInstall = 'droid.binary_install',
  SetupUser = 'user.setup',
  RebindIdentity = 'identity.rebind',
  IdentityScrub = 'identity.scrub',
  ConfigureEnvironment = 'environment.configure',
  ResolveGitCredentials = 'credentials.resolve_git',
  ResolveComputerSecrets = 'credentials.resolve_secrets',
  ResolveGitIdentity = 'credentials.resolve_identity',
  ResolveGitProxy = 'credentials.resolve_proxy',
  ConfigureCredentials = 'credentials.configure',
  InstallCredentials = 'credentials.install',
  StartServices = 'services.start',
  StartSsh = 'ssh.start',
  StartFactoryd = 'factoryd.start',
  ConfigureSwap = 'swap.configure',
  CloneRepositories = 'repositories.clone',
  RelayReady = 'relay.ready',
  BootstrapScriptUpload = 'bootstrap.script_upload',
  BootstrapScriptExecute = 'bootstrap.script_execute',
}

/** Phases of resolving a route context that can wait on I/O, after its identity. */
export enum RouteContextPhase {
  /** Reads the request's organization and, for a sub-organization, its root. */
  Organization = 'organization',
  /** Reads the role of the member who created a service account's key. */
  KeyCreatorRole = 'key_creator_role',
  /** Selects and refreshes the managed settings the policy checks enforce. */
  ManagedSettings = 'managed_settings',
  /** Runs an organization guard that reads beyond the loaded documents. */
  Guard = 'guard',
  /** Enforces the IP allowlist and IP ownership. */
  NetworkPolicy = 'network_policy',
  /** Applies the route's rate limit. */
  RateLimit = 'rate_limit',
}

/** Phases of listing computers; the client and the backend each emit theirs. */
export enum ComputerListPhase {
  /**
   * Client: resolves the base URL and the credential headers, which can
   * refresh the token or fetch the signed-in user to learn its region, then
   * sends the request and waits for the response headers.
   */
  Request = 'request',
  /** Client: reads the response body. */
  Body = 'body',
  /** Client: parses and validates the response body. */
  Validate = 'validate',
  /** Backend: resolves the owner whose computers are listed. */
  ResolveOwner = 'resolve_owner',
  /** Backend: queries which of the owner's computers match. */
  Query = 'query',
  /** Backend: reads the full documents of the matched computers. */
  Hydrate = 'hydrate',
  /** Backend: settles each computer's provisioning and maps it to its response. */
  Settle = 'settle',
  /** Backend: serializes the response body. */
  Respond = 'respond',
}

/** Phases of reading one computer for a caller, by id or by name. */
export enum ComputerReadPhase {
  /**
   * Reads the computer the caller names: by id, with the access rule that
   * admits the caller, or by its owner and name.
   */
  Lookup = 'lookup',
  /** Reads the caller's organization. */
  Organization = 'organization',
  /** Checks the organization's computer policy for the caller. */
  Policy = 'policy',
  /** Decides whether the restart route would admit the caller too. */
  RestartCheck = 'restart_check',
  /** Settles the computer's provisioning and maps it to its response. */
  Settle = 'settle',
}

/** Bounded latency phases emitted beneath a managed LLM proxy request. */
export enum LlmProxyPhase {
  /** WebSocket frame receipt through queueing and parsing, before authentication. */
  WebSocketReceive = 'websocket_receive',
  /** Resolves and verifies the caller identity. */
  Authentication = 'authentication',
  /** Executes the provider-specific route handler. */
  Handler = 'handler',
  /** Parses the request and applies admission policy. */
  Validation = 'validation',
  /** Resolves the complete provider credential, including fallback. */
  CredentialResolution = 'credential_resolution',
  /** Waits from provider dispatch until response headers arrive. */
  ProviderFirstHeader = 'provider_first_header',
  /** Waits from response headers until the first raw response bytes arrive. */
  ProviderFirstChunk = 'provider_first_chunk',
  /** Streams the provider response body from response headers to completion. */
  ProviderStream = 'provider_stream',
}

/**
 * Steps the daemon records as phases while it handles an `add_user_message`
 * or a `load_session`, one value per kind of step.
 */
export enum DaemonRpcPhase {
  /**
   * Waits for the session's admission decision on the request, which can wait
   * on the earlier request's admission and on its own access check. Recorded
   * only for load_session and add_user_message.
   */
  Admission = 'admission',
  /**
   * Takes the outcome of a pending or retained submission with the same
   * session and request id instead of submitting again.
   */
  SubmissionWait = 'submission_wait',
  /** Waits for a pending initialize_session of the same session to settle. */
  InitializeWait = 'initialize_wait',
  /** Waits for an in-flight load of the same session to settle. */
  LoadWait = 'load_wait',
  /**
   * Tries to take the session's host lock, without waiting for one another
   * host holds.
   */
  HostLock = 'host_lock',
  /** Unregisters the session's worker and waits for its close. */
  DroidUnregister = 'droid_unregister',
  /** Waits for any close of the session's worker that is already in progress. */
  DroidClose = 'droid_close',
  /** Builds the new worker's launch, which waits for the login-shell environment. */
  LaunchEnvironment = 'launch_environment',
  /**
   * Waits for the decision to admit the new worker's start, which can involve
   * its checkouts and the session pool.
   */
  StartAdmission = 'start_admission',
  /**
   * Calls the worker's load of the session and waits for the call to settle,
   * which includes whatever is left of a new worker's startup.
   */
  DroidLoad = 'droid_load',
  /** Waits for the outcome of the branch pull the message asked for. */
  OriginPull = 'origin_pull',
  /** Tries to write one launch operation to the transcript, or to send its agent notice. */
  LaunchOperations = 'launch_operations',
  /** Forwards the message to the worker, once for each attempt. */
  DroidForward = 'droid_forward',
}

/**
 * Steps that can hold a session load in the CLI, one value per kind of step.
 * `SessionController.loadSession` records `transcript`, `settings`,
 * `session_start_hooks` and `mission_state` under whatever span is active;
 * the worker's `load_session` handler records the rest.
 */
export enum SessionLoadPhase {
  /** Waits for an initialize_session of the same session to settle. */
  InitializeWait = 'initialize_wait',
  /**
   * Loads the session through the session service: the transcript and any
   * saved session settings, after any wait for feature flags to settle.
   */
  Transcript = 'transcript',
  /** Handles the load's cwd, then prepares the session's settings: one span each. */
  Settings = 'settings',
  /**
   * Tries to start the session's SessionStart hooks. When a run starts, waits
   * for it for at most the hook wait budget: a hook over budget keeps running
   * after the phase ends.
   */
  SessionStartHooks = 'session_start_hooks',
  /**
   * Reads an orchestrator's mission state, and again after reconciling a
   * stale one. A read can include a token-usage lookup for each of the
   * mission's worker sessions.
   */
  MissionState = 'mission_state',
  /** Waits for the tool catalog. */
  ToolsReady = 'tools_ready',
  /**
   * Calls the MCP service's start, then hands it the configs of the MCP
   * servers the client supplied: one span each.
   */
  ClientMcpServers = 'client_mcp_servers',
  /**
   * Waits for what is left of resolving the models the response lists, which
   * started before tools_ready.
   */
  AvailableModels = 'available_models',
  /** Checks for queued AskUser sets to restore. */
  AskUserRestore = 'ask_user_restore',
  /** Looks up the outcome of the turn the client asked about. */
  TurnOutcome = 'turn_outcome',
  /** Reads the message reactions of the worker's current session. */
  MessageReactions = 'message_reactions',
  /** Assembles the reply, which clones every message it returns. */
  Reply = 'reply',
}

/** Product area that owns one CLI-process startup phase. */
export enum StartupPhaseDomain {
  SharedBootstrap = 'shared_bootstrap',
  Cli = 'cli',
  Daemon = 'daemon',
}

/** Closed-set phases inside the CLI process startup lifecycle. */
export enum StartupPhase {
  /**
   * Native runtime boot: process start (monotonic zero) to the first
   * executed JS statement. Backfilled by the entrypoint once the recorder
   * exists; shrinking it is runtime work (CLI-1960), not instrumentation.
   */
  RuntimeBoot = 'runtime_boot',
  /**
   * First executed JS statement to the entrypoint's first recorded phase:
   * the entry module graph (clock shim, trace kernel) and recorder
   * construction. Backfilled alongside `runtime_boot`.
   */
  EntryInit = 'entry_init',
  EntrypointImport = 'entrypoint_import',
  Dispatch = 'dispatch',
  SandboxEnsure = 'sandbox_ensure',
  ManagedProvisioning = 'managed_provisioning',
  /**
   * The command action's import of the shared startup bootstrap owner, taken
   * before the entrypoint's `run` module so the bootstrap request is in
   * flight while that module evaluates.
   */
  BootstrapImport = 'bootstrap_import',
  RunModuleImport = 'run_module_import',
  HandlerImport = 'handler_import',
  TelemetryInit = 'telemetry_init',
  TracingInit = 'tracing_init',
  I18nDefault = 'i18n_default',
  I18nFinal = 'i18n_final',
  Certificates = 'certificates',
  AuthToken = 'auth_token',
  FeatureFlagsWarm = 'feature_flags_warm',
  RuntimeSettingsPath = 'runtime_settings_path',
  AppendSystemPrompt = 'append_system_prompt',
  SessionSearchWarm = 'session_search_warm',
  ScriptWorkerWarm = 'script_worker_warm',
  ApiKeyValidation = 'api_key_validation',
  DaemonSettingsFinalize = 'daemon_settings_finalize',
  DaemonUpdate = 'daemon_update',
  SandboxInit = 'sandbox_init',
  ShellEnvironment = 'shell_environment',
  HostIdentityRead = 'host_identity_read',
  HostRegistration = 'host_registration',
  RelayConfig = 'relay_config',
  DaemonCoreCreate = 'daemon_core_create',
  DaemonHandlerImport = 'daemon_handler_import',
  DaemonConfigPull = 'daemon_config_pull',
  DaemonStart = 'daemon_start',
  /**
   * The daemon connecting once to each admitted remote MCP server at start
   * to persist its tool catalog for the sessions that follow. Detached: it
   * never gates daemon readiness.
   */
  DaemonMcpCatalogPrewarm = 'daemon_mcp_catalog_prewarm',
  /**
   * The daemon building the spare in-process Droid host the next session
   * claims: started by the first authenticated connection and again, after
   * a short delay, each time a root launch claims or bypasses the spare.
   * Detached: it gates neither daemon readiness nor session requests.
   */
  DaemonSpareHostWarm = 'daemon_spare_host_warm',
  DaemonRequestCore = 'daemon_request_core',
  DaemonTransport = 'daemon_transport',
  DaemonInterruptedRunRecovery = 'daemon_interrupted_run_recovery',
  DaemonRelay = 'daemon_relay',
  DaemonServices = 'daemon_services',
  Update = 'update',
  UpdateCheck = 'update_check',
  UpdateInstall = 'update_install',
  /** Updater install steps, nested under whichever operation runs the install. */
  UpdateDownload = 'update_download',
  UpdateVerify = 'update_verify',
  UpdateStage = 'update_stage',
  UpdatePreserve = 'update_preserve',
  UpdateSwap = 'update_swap',
  /** Desktop only: fetching and rebuilding a release ahead of its install. */
  UpdatePrepare = 'update_prepare',
  TerminalCapabilityProbe = 'terminal_capability_probe',
  EnvBootstrap = 'env_bootstrap',
  HeaderSnapshot = 'header_snapshot',
  CatalogPrime = 'catalog_prime',
  CatalogReady = 'catalog_ready',
  EarlyShellEligibility = 'early_shell_eligibility',
  EarlyShellImport = 'early_shell_import',
  EarlyShellMount = 'early_shell_mount',
  TruecolorProbe = 'truecolor_probe',
  RenderCall = 'render_call',
  /**
   * The React mount window: `render()` returning to the `input_ready`
   * boundary (first focusable input). Ended by the boundary itself, so the
   * tail of startup is attributed instead of reading as a coverage gap.
   */
  ReactMount = 'react_mount',
  TerminalAppearance = 'terminal_appearance',
  TerminalSetupProbe = 'terminal_setup_probe',
  LogoAnimation = 'logo_animation',
  FeatureFlags = 'feature_flags',
  CommandsSkillsPrime = 'commands_skills_prime',
  McpInit = 'mcp_init',
  /**
   * Reading each configured MCP server's persisted tool catalog and
   * registering it ahead of the live connection, inside `mcp_init`.
   */
  McpCatalogSeed = 'mcp_catalog_seed',
  SessionCreate = 'session_create',
  ToolsModuleImport = 'tools_module_import',
  ToolsReady = 'tools_ready',
  PluginSync = 'plugin_sync',
  SettingsOrg = 'settings_org',
  SettingsDynamicConfig = 'settings_dynamic_config',
  CloudSessionDefaults = 'cloud_session_defaults',
  SettingsLocal = 'settings_local',
  SettingsReady = 'settings_ready',
  HostIdentityLocal = 'host_identity_local',
  HostIdentityRegistration = 'host_identity_registration',
  CommandsSkillsFull = 'commands_skills_full',
  ScriptRunReap = 'script_run_reap',
  FolderTrust = 'folder_trust',
  ThemeApply = 'theme_apply',
  SessionResolution = 'session_resolution',
  /**
   * Opening a session resumed on another machine before the TUI mounts,
   * waking its computer when it is paused.
   */
  RemoteSessionOpen = 'remote_session_open',
  DaemonConnect = 'daemon_connect',
  UpdateDecision = 'update_decision',
  /**
   * Exec's bounded wait for the user's connected model providers (a ChatGPT
   * plan) and the settings refresh that makes their models resolvable.
   */
  ExecConnectedProviders = 'exec_connected_providers',
}

export enum SpanEvent {
  // Connection lifecycle
  CONNECTING = 'connecting',
  CONNECTED = 'connected',
  DISCONNECTED = 'disconnected',
  CLOSED = 'closed',
  TIMEOUT = 'timeout',
  ERROR = 'error',

  // Message lifecycle
  SENDING = 'sending',
  SENT = 'sent',
  RECEIVED = 'received',
}

export enum SpanAttribute {
  // RPC attributes (rpc.* is an OTEL semantic-convention namespace)
  RPC_METHOD = 'rpc.method',
  RPC_REQUEST_ID = 'rpc.request_id',
  RPC_FACTORY_PROTOCOL_VERSION = 'rpc.factory_protocol_version',
  RPC_RESPONSE_STATUS_CODE = 'rpc.response.status_code',

  // WebSocket attributes
  WEBSOCKET_URL = 'websocket.url',
  WEBSOCKET_CONNECTION_ID = 'websocket.connection_id',
  WEBSOCKET_CLOSE_CODE = 'websocket.close_code',
  WEBSOCKET_CLOSE_REASON = 'websocket.close_reason',

  // Session attributes (session.id is an OTEL semantic-convention key)
  SESSION_ID = 'session.id',
  SESSION_CONTENT_SOURCE = 'factory.session.content_source',
  SESSION_OPEN_OUTCOME = 'factory.session.open_outcome',
  SESSION_OPEN_TRIGGER_SOURCE = 'factory.session.open_trigger_source',
  /** Delegation surface whose link opened the session, such as `slack`. */
  DELEGATION_LINK_SURFACE = 'factory.delegation.link_surface',
  /** Which of the surface's links opened it: `session`, `web` or `desktop`. */
  DELEGATION_LINK_TYPE = 'factory.delegation.link_type',
  /** Wall time of a local transcript read behind an optimistic open. */
  SESSION_LOCAL_READ_MS = 'factory.session.local_read_ms',
  /**
   * Time a session open waited to verify the machine it rendered with before
   * connecting; included in the open's duration.
   */
  SESSION_MACHINE_VERIFY_WAIT_MS = 'factory.session.machine_verify_wait_ms',
  /** Messages delivered by a session read (count only, never content). */
  SESSION_MESSAGE_COUNT = 'factory.session.message_count',
  /** Whether a session read left earlier messages for paging. */
  SESSION_HAS_OLDER_MESSAGES = 'factory.session.has_older_messages',
  /** Whether a local read was staged; false when the session had loaded, already showed messages, or was loading and the read found none. */
  SESSION_LOCAL_READ_APPLIED = 'factory.session.local_read_applied',
  /** Missions 2.0 role of the opened session: orchestrator | agent; absent outside a mission. */
  SESSION_MISSION_KIND = 'factory.session.mission_kind',

  // Notification attributes
  NOTIFICATION_TYPE = 'notification.type',

  // Error attributes
  ERROR_TYPE = 'error.type',

  // Factory-specific attributes. Convention: `factory.<component>.<field>`,
  // values carry cardinality. See docs/metrics-vs-traces.md for usage.

  /** Which Factory app is emitting the span. Resource attribute, set at tracer init. */
  FACTORY_APP = 'factory.app',
  /** Present (true) when the process runs in CI. Resource attribute, mirrors the metric/log `ci` tag. */
  FACTORY_CI = 'factory.ci',
  /** Current interaction surface for this span (TUI, web, desktop, API, etc.). */
  FACTORY_CLIENT_SURFACE = 'factory.client.surface',
  /** How the session was originally started. Immutable across lifetime. */
  FACTORY_SESSION_ORIGIN = 'factory.session.origin',
  /** Parent session ID when this session was spawned from another session. */
  FACTORY_SESSION_PARENT_ID = 'factory.session.parent_id',
  /** Parent tool_use ID when this session was spawned by a tool call. */
  FACTORY_SESSION_CALLING_TOOL_USE_ID = 'factory.session.calling_tool_use_id',
  /** Machine kind relative to the current client interaction: local | ephemeral | computer. */
  FACTORY_MACHINE_TYPE = 'factory.machine.type',
  /**
   * @deprecated Use FACTORY_COMPUTER_PROVIDER. Still dual-written because
   * CLI and desktop builds released before the canonical key (SBX-2063) send
   * only this key; queries must coalesce both. Remove once the first CLI and
   * desktop release that writes FACTORY_COMPUTER_PROVIDER is the minimum
   * supported version.
   */
  FACTORY_MACHINE_PROVIDER = 'factory.machine.provider',
  /** Client→daemon transport: ws_localhost | ws_direct | ws_relay. */
  FACTORY_DAEMON_TRANSPORT = 'factory.daemon.transport',
  /** True when client→daemon application traffic requires the pinned secure channel. */
  FACTORY_DAEMON_TRANSPORT_SECURE = 'factory.daemon.transport_secure',
  /** How `daemon.load_session` obtained a worker: `reused` | `started`. */
  FACTORY_DAEMON_LOAD_SESSION_WORKER = 'factory.daemon.load_session.worker',
  /** Closed DaemonRpcPhase value on a DAEMON_RPC_PHASE span. */
  FACTORY_DAEMON_RPC_PHASE = 'factory.daemon.rpc.phase',
  /** Session classification: user | subagent | mission_worker | delegation | automation. */
  FACTORY_SESSION_KIND = 'factory.session.kind',
  /** Missions 2.0: the orchestrator's session id, shared by every session of the mission. */
  FACTORY_MISSION_V2_ID = 'factory.mission_v2.id',
  /** Missions 2.0: the session's role in its mission: orchestrator | agent. */
  FACTORY_MISSION_V2_ROLE = 'factory.mission_v2.role',
  /** @deprecated Use FACTORY_CLIENT_SURFACE for current interaction surface. */
  FACTORY_CLIENT_APP = 'factory.client.app',
  /** True when the client-side RPC timeout fired. Excludes from transit percentiles. */
  FACTORY_RPC_TIMED_OUT = 'factory.rpc.timed_out',
  /**
   * UTF-8 size of the response frame text the client transport decoded (after
   * secure-channel decryption). Absent for in-process transports.
   */
  FACTORY_RPC_RESPONSE_BYTES = 'factory.rpc.response_bytes',
  /** Bounded outcome of secure-channel negotiation. */
  FACTORY_SECURE_CHANNEL_OUTCOME = 'factory.secure_channel.outcome',
  /** Bounded failure classification for secure-channel negotiation. */
  FACTORY_SECURE_CHANNEL_FAILURE = 'factory.secure_channel.failure',
  /** Specific bounded validation diagnostic; does not establish tampering or reordering. */
  FACTORY_SECURE_CHANNEL_FAILURE_CODE = 'factory.secure_channel.failure_code',
  /** Relay frame direction: client_to_daemon | daemon_to_client. */
  FACTORY_RELAY_DIRECTION = 'factory.relay.direction',
  /** Relay client identifier for forwarded traffic. */
  FACTORY_RELAY_CLIENT_ID = 'factory.relay.client_id',
  /** Relay computer identifier for forwarded traffic. */
  FACTORY_RELAY_COMPUTER_ID = 'factory.relay.computer_id',
  /**
   * Hold (ms) a client asked the relay to keep its authentication waiting for
   * the daemon, on a dial made while the Computer wakes. Absent otherwise.
   */
  FACTORY_RELAY_AUTH_AWAIT_COMPUTER_MS = 'factory.relay.auth.await_computer_ms',
  /**
   * Acting principal's ID: a human user ID or a service account ID, paired
   * with `factory.principal.kind`. The authenticated caller for a request, or
   * the run-as principal for background work. Auto-stamped on backend spans
   * from the request store.
   */
  FACTORY_USER_ID = 'factory.user.id',
  /** Firestore org ID for the request. Auto-stamped on backend spans from the request store. */
  FACTORY_ORG_ID = 'factory.org.id',
  /**
   * The org's plan label (`getFactoryTierLabel`): a FactoryTier value, `trial`
   * or `free`. Auto-stamped on backend spans from the request store.
   */
  FACTORY_ORG_TIER = 'factory.org.tier',
  /** Root org ID when the request's org is a sub-org. Auto-stamped on backend spans from the request store. */
  FACTORY_ROOT_ORG_ID = 'factory.org.root_id',
  /** Kind of the acting principal in `factory.user.id` (human or service account). Auto-stamped on backend spans from the request store. */
  FACTORY_PRINCIPAL_KIND = 'factory.principal.kind',
  /** Calling client (`ClientType`, from X-Factory-Client). Auto-stamped on backend spans from the request store. */
  FACTORY_CLIENT_TYPE = 'factory.client.type',
  /** Calling client version (X-Factory-Client-Version). Auto-stamped on backend spans from the request store. */
  FACTORY_CLIENT_VERSION = 'factory.client.version',
  /** Platform request ID (X-Vercel-Id), matching log `tags.requestId`. Auto-stamped on backend spans from the request store. */
  FACTORY_REQUEST_ID = 'factory.request.id',
  /** Firestore computer ID for the request, when known. Auto-stamped on backend spans from the request store. */
  FACTORY_COMPUTER_ID = 'factory.computer.id',
  /** Execution template ID for template build/instantiate/turn traces. */
  FACTORY_TEMPLATE_ID = 'factory.template.id',
  /** The stable request target discriminator: template, computer, or session. */
  FACTORY_DROID_EXECUTION_TARGET_KIND = 'factory.droid_execution.target_kind',
  /** True when the relay frame belongs to the SSH tunnel path. */
  FACTORY_RELAY_TUNNEL = 'factory.relay.tunnel',
  /** OpenCompute deployment targeted by a Compute Gateway RPC. */
  FACTORY_COMPUTE_DEPLOYMENT_ID = 'factory.compute.deployment_id',
  /** Bounded Compute Gateway forwarding result (ok, timeout, capacity, etc.). */
  FACTORY_COMPUTE_RPC_OUTCOME = 'factory.compute.rpc.outcome',
  /** True when ensureComputerRunning had to resume a paused sandbox (cold path); false when it was already running (warm path). */
  FACTORY_COMPUTER_WAS_RESTARTED = 'factory.computer.was_restarted',
  /** Wall-clock ms since the computer's last persisted Paused webhook, when known. */
  FACTORY_COMPUTER_PAUSED_DURATION_MS = 'factory.computer.paused_duration_ms',
  /** Snapshot kind the resume is restoring (full_memory | filesystem_only), when known. Absent when the pause kind was never persisted. */
  FACTORY_COMPUTER_SNAPSHOT_KIND = 'factory.computer.snapshot_kind',
  /**
   * Canonical computer provider: e2b | byom | opencompute | opencompute-beta.
   *
   * Computer identity convention, set once at each root scope and inherited
   * by child spans: FACTORY_COMPUTER_ID, FACTORY_ORG_ID (a verified
   * request-store org wins), FACTORY_COMPUTER_PROVIDER, and
   * FACTORY_COMPUTE_DEPLOYMENT_ID for OpenCompute only (absent for E2B and
   * BYOM, never a synthetic value). Metric and log labels: computerId,
   * orgId, providerType, deploymentId.
   */
  FACTORY_COMPUTER_PROVIDER = 'factory.computer.provider',
  /**
   * Computer owner: a human user ID or service account ID. Distinct from
   * `factory.user.id`, which is always the request principal.
   */
  FACTORY_COMPUTER_OWNER_ID = 'factory.computer.owner_id',
  /** Provider-side identifier for the computer (e.g. E2B sandbox ID). */
  FACTORY_COMPUTER_EXTERNAL_ID = 'factory.computer.external_id',
  /** High-cardinality ID shared by all spans/logs in one root computer-connect episode. */
  FACTORY_COMPUTER_CONNECT_ATTEMPT_ID = 'factory.computer.connect.attempt_id',
  /** Low-cardinality trigger for the root computer-connect episode. */
  FACTORY_COMPUTER_CONNECT_ATTEMPT_TRIGGER = 'factory.computer.connect.attempt_trigger',
  /** Normalized success/failure outcome for the root computer-connect episode. */
  FACTORY_COMPUTER_CONNECT_OUTCOME = 'factory.computer.connect.outcome',
  /** Normalized failure reason for failed root computer-connect episodes. */
  FACTORY_COMPUTER_CONNECT_FAILURE_REASON = 'factory.computer.connect.failure_reason',
  /** Cold vs warm start for a computer-connect episode (cold = resume/restart required). */
  FACTORY_COMPUTER_CONNECT_START_TYPE = 'factory.computer.connect.start_type',
  /** High-cardinality ID shared by every dial in one user-visible connect intent. */
  FACTORY_COMPUTER_CONNECT_INTENT_ID = 'factory.computer.connect.intent_id',
  /** Dials before this one in the same connect intent. */
  FACTORY_COMPUTER_CONNECT_RETRY_COUNT = 'factory.computer.connect.retry_count',
  /** ProvisioningStepId for a COMPUTER_PROVISION_STEP span. */
  FACTORY_PROVISION_STEP = 'factory.provision.step',
  /** Low-cardinality phase for a COMPUTER_PROVISION_OPERATION span. */
  FACTORY_PROVISION_OPERATION = 'factory.provision.operation',
  /** Fixed phase emitted by a batched computer bootstrap script. */
  FACTORY_PROVISION_BOOTSTRAP_PHASE = 'factory.provision.bootstrap.phase',
  /** Stable, non-sensitive operation emitted within a bootstrap phase. */
  FACTORY_PROVISION_BOOTSTRAP_OPERATION = 'factory.provision.bootstrap.operation',
  /** running | completed | failed marker emitted by a bootstrap phase. */
  FACTORY_PROVISION_BOOTSTRAP_STATUS = 'factory.provision.bootstrap.status',
  /** Sandbox-measured duration of a batched computer bootstrap phase. */
  FACTORY_PROVISION_BOOTSTRAP_DURATION_MS = 'factory.provision.bootstrap.duration_ms',
  /** Whether an E2B lifecycle span reused an existing running sandbox. */
  E2B_SANDBOX_REUSED = 'e2b.sandbox.reused',
  /** Number of relay status checks made by an execution Computer launch. */
  FACTORY_PROVISION_RELAY_ATTEMPTS = 'factory.provision.relay_attempts',
  /** Outcome of execution Computer relay readiness: ready | timeout | rejected | error. */
  FACTORY_PROVISION_RELAY_OUTCOME = 'factory.provision.relay_outcome',
  /** E2B sandbox lifecycle state returned by Sandbox.getInfo (running | paused | ...). */
  E2B_SANDBOX_STATE = 'e2b.sandbox.state',
  /** Number of connect+authenticate attempts that actually fired inside connectWithRetry. */
  FACTORY_DAEMON_CONNECT_ATTEMPTS = 'factory.daemon.connect_attempts',
  /** 1-based index of a single connect+authenticate attempt inside connectWithRetry. */
  FACTORY_DAEMON_CONNECT_ATTEMPT_INDEX = 'factory.daemon.connect_attempt_index',
  /** True when this was the daemon's first relay connect (vs a reconnect). */
  FACTORY_RELAY_CONNECT_IS_INITIAL = 'factory.relay.connect.is_initial',
  /** ms spent resolving the relay credential (token refresh) for one connect. */
  FACTORY_RELAY_CONNECT_CREDENTIAL_MS = 'factory.relay.connect.credential_ms',
  /** ms from socket creation until the WebSocket open event (TCP+TLS+WS upgrade). */
  FACTORY_RELAY_CONNECT_SOCKET_MS = 'factory.relay.connect.socket_ms',
  /** ms spent on the relay auth-requirement /health probe (0 when unauthenticated). */
  FACTORY_RELAY_CONNECT_PROBE_MS = 'factory.relay.connect.probe_ms',
  /** ms from sending relay.authenticate until auth_ok (0 when auth not required). */
  FACTORY_RELAY_CONNECT_HANDSHAKE_MS = 'factory.relay.connect.handshake_ms',
  /** Total ms for one daemon-side relay connect attempt (credential + socket + probe + handshake). */
  FACTORY_RELAY_CONNECT_TOTAL_MS = 'factory.relay.connect.total_ms',

  // HTTP attributes (http.* is an OTEL semantic-convention namespace)
  HTTP_METHOD = 'http.method',
  HTTP_STATUS_CODE = 'http.status_code',
  /** Backend HTTP endpoint path with query string stripped. Low-cardinality enough to group by. */
  FACTORY_API_ENDPOINT = 'factory.api.endpoint',
  /** Raw query string of the request (without the leading '?'). High cardinality, drill-down only. */
  FACTORY_API_QUERY = 'factory.api.query',
  /** Host of an outbound request (OTEL semantic-convention key). */
  SERVER_ADDRESS = 'server.address',
  /** SCM API path with owners, names, numbers, and file paths replaced by `:param`. */
  FACTORY_SCM_ENDPOINT = 'factory.scm.endpoint',
  /** Source-control provider (github | gitlab) behind a pull-request operation. */
  FACTORY_SCM_PROVIDER = 'factory.scm.provider',
  /** Provider rate-limit bucket named by the response, e.g. GitHub `core` or `graphql`. */
  FACTORY_SCM_RATE_LIMIT_RESOURCE = 'factory.scm.rate_limit.resource',
  /** Request quota of the credential's current rate-limit window. */
  FACTORY_SCM_RATE_LIMIT_LIMIT = 'factory.scm.rate_limit.limit',
  /** Requests left in the credential's current rate-limit window. */
  FACTORY_SCM_RATE_LIMIT_REMAINING = 'factory.scm.rate_limit.remaining',
  /** Whether a pull-request access check allowed the read. */
  FACTORY_PULL_REQUEST_ACCESS_ALLOWED = 'factory.pull_request.access.allowed',
  /** Whether a pull-request access check reused a recent or in-flight decision. */
  FACTORY_PULL_REQUEST_ACCESS_CACHED = 'factory.pull_request.access.cached',
  /** What a pull-request access check required: `view` or `member`. */
  FACTORY_PULL_REQUEST_ACCESS_NEED = 'factory.pull_request.access.need',
  /** How far the principal's access reached: `none`, `public_read` or `member`. */
  FACTORY_PULL_REQUEST_ACCESS_LEVEL = 'factory.pull_request.access.level',
  /** What established the access, when it reached past `none`. */
  FACTORY_PULL_REQUEST_ACCESS_PROOF = 'factory.pull_request.access.proof',
  /** Why the principal had no access. */
  FACTORY_PULL_REQUEST_ACCESS_DENIAL_REASON = 'factory.pull_request.access.denial_reason',
  /** The access the principal's own read of the pull request proves without listing their repositories. */
  FACTORY_PULL_REQUEST_ACCESS_OWN_READ_LEVEL = 'factory.pull_request.access.own_read_level',
  /** Repository visibility the provider reported: `public`, `internal` or `private`. */
  FACTORY_SCM_REPOSITORY_VISIBILITY = 'factory.scm.repository.visibility',
  /** The reading credential's own permission on the repository, as the provider reported it. */
  FACTORY_SCM_REPOSITORY_PERMISSION = 'factory.scm.repository.permission',
  /** Repositories behind the rows a pull-request list access filter decided. */
  FACTORY_PULL_REQUEST_ACCESS_REPOSITORY_COUNT = 'factory.pull_request.access.repository_count',
  /** Of those repositories, how many the filter listed the member's repositories to decide. */
  FACTORY_PULL_REQUEST_ACCESS_LISTED_COUNT = 'factory.pull_request.access.listed_count',
  /**
   * What the identity cache held when the request asked: `hit` (a settled
   * identity) or `inflight` (a pending load). `miss` when the request ran a
   * load itself, whichever it found first.
   */
  FACTORY_ROUTE_IDENTITY_CACHE = 'factory.route_identity.cache',
  /** Credential a request presented (`AuthType`): `api_key` or `access_token`. */
  FACTORY_AUTH_TYPE = 'factory.auth.type',
  /**
   * How a Factory API key verification checked the secret: `cached` (reused a
   * recent comparison) or `computed` (derived the hash). Stamped on the span
   * active at the comparison: for a route identity resolution, the one whose
   * load verified the key. Absent when the resolution joined or reused
   * another request's load.
   */
  FACTORY_AUTH_PROOF = 'factory.auth.proof',
  /**
   * How a policy check's Prem managed-settings read was served: `hit`
   * (reused), `inflight` (joined a pending read) or `miss` (read). Stamped on
   * the span active while the read runs.
   */
  FACTORY_MANAGED_SETTINGS_CACHE = 'factory.managed_settings.cache',
  /** Phase of a ROUTE_CONTEXT_PHASE span. */
  FACTORY_ROUTE_CONTEXT_PHASE = 'factory.route_context.phase',
  /** Phase of a COMPUTER_LIST_PHASE span. */
  FACTORY_COMPUTER_LIST_PHASE = 'factory.computer.list.phase',
  /** Phase of a COMPUTER_READ_PHASE span. */
  FACTORY_COMPUTER_READ_PHASE = 'factory.computer.read.phase',
  /** Whether a computer list asked for unlisted computers too. */
  FACTORY_COMPUTER_LIST_INCLUDE_UNLISTED = 'factory.computer.list.include_unlisted',
  /** Computer documents a list query read, deleted ones included. */
  FACTORY_COMPUTER_LIST_SCANNED = 'factory.computer.list.scanned',
  /** Of those, how many matched the list. */
  FACTORY_COMPUTER_LIST_MATCHED = 'factory.computer.list.matched',
  /** Computers a list returned. */
  FACTORY_COMPUTER_LIST_RETURNED = 'factory.computer.list.returned',
  /** Of those, how many are unlisted. */
  FACTORY_COMPUTER_LIST_UNLISTED = 'factory.computer.list.unlisted',
  /** Bytes in a computer list response body. */
  FACTORY_COMPUTER_LIST_BYTES = 'factory.computer.list.bytes',
  /** Bounded phase within a managed LLM proxy request. */
  FACTORY_LLM_PROXY_PHASE = 'factory.llm_proxy.phase',
  /** Hosted provider selected for a managed LLM proxy attempt. */
  FACTORY_LLM_API_PROVIDER = 'factory.llm.api_provider',
  /** Built-in model selected for a backend LLM proxy attempt. */
  MODEL_ID = 'model.id',
  /** React Query queryKey serialized to JSON. High cardinality, use for drill-down only. */
  FACTORY_QUERY_KEY = 'factory.query.key',

  // Content-free coordinated shutdown attributes.
  FACTORY_CLI_SHUTDOWN_PHASE = 'factory.cli.shutdown.phase',
  FACTORY_CLI_SHUTDOWN_OUTCOME = 'factory.cli.shutdown.outcome',
  FACTORY_CLI_SHUTDOWN_REASON = 'factory.cli.shutdown.reason',
  FACTORY_CLI_SHUTDOWN_SIGNAL = 'factory.cli.shutdown.signal',
  FACTORY_CLI_SHUTDOWN_TRIGGER = 'factory.cli.shutdown.trigger',
  FACTORY_CLI_CLOUD_SYNC_PENDING_COUNT = 'factory.cli.cloud_sync.pending_count',
  FACTORY_CLI_CLOUD_SYNC_PENDING_OPERATIONS = 'factory.cli.cloud_sync.pending_operations',
  FACTORY_CLI_SHUTDOWN_HOOK_NAME = 'factory.cli.shutdown.hook_name',
  FACTORY_CLI_SHUTDOWN_HOOK_INDEX = 'factory.cli.shutdown.hook_index',
  FACTORY_CLI_SHUTDOWN_HOOK_PRIORITY = 'factory.cli.shutdown.hook_priority',
  /** Closed CLI `PreTurnStep` value on a CLI_PRE_TURN_WAIT span. */
  FACTORY_CLI_PRE_TURN_STEP = 'factory.cli.pre_turn.step',
  /** Closed SessionLoadPhase value on a CLI_SESSION_LOAD_PHASE span. */
  FACTORY_CLI_SESSION_LOAD_PHASE = 'factory.cli.session_load.phase',

  // CLI startup attributes (factory.cli.* namespace)
  /** Closed-set startup phase identifier on CLI_STARTUP_PHASE spans. */
  FACTORY_CLI_STARTUP_PHASE = 'factory.cli.startup.phase',
  /** Owning startup area: shared_bootstrap | cli | daemon. */
  FACTORY_CLI_STARTUP_DOMAIN = 'factory.cli.startup.domain',
  /** Top-level CLI invocation mode: tui | exec | acp | daemon | worker. */
  FACTORY_CLI_MODE = 'factory.cli.mode',
  /** How the CLI binary is running: source | bundle | compiled | unknown. */
  FACTORY_CLI_BINARY_KIND = 'factory.cli.binary_kind',
  /** Daemon connection state observed at the startup endpoint (`ready` |
   * `started` | `unavailable`); the biggest warm/cold confounder besides
   * OS cache. */
  FACTORY_CLI_DAEMON_STATE = 'factory.cli.daemon_state',
  /** Startup cohort from the same-version marker file: warm | cold. */
  FACTORY_CLI_STARTUP_COHORT = 'factory.cli.startup.cohort',
  /** Whether the TUI resumed an existing session: true | false. */
  FACTORY_CLI_STARTUP_RESUME = 'factory.cli.startup.resume',
  /** Cumulative hot-path time consumed by the startup recorder plus its
   * synchronous projection listeners (metric emission, log lines), kept
   * fleet-visible on every root span. The <1 ms budget applies to the
   * recorder proper (see scripts/startup-recorder-bench.ts); listener time
   * is measured here because it also runs on the measured path. */
  FACTORY_STARTUP_RECORDER_OVERHEAD_MS = 'factory.startup.recorder_overhead_ms',
  /** Root-window wall time not covered by any recorded operation, in ms.
   * Computed at root close from the union of all operation intervals; the
   * largest gaps are additionally emitted as `coverage_gap` root events.
   * This is the self-enforcing coverage invariant: un-instrumented startup
   * work shows up as a number instead of silently vanishing. */
  FACTORY_STARTUP_UNCOVERED_MS = 'factory.startup.uncovered_ms',
  /** SHA-256 hex fingerprint of the canonical-JSON state a startup fetch
   * phase produced. Opaque by construction — only the hash leaves the
   * process, never the content — so it clears the no-user-content telemetry
   * policy. Equal digests on the TUI and worker roots of one session prove
   * both processes fetched identical state; the divergence rate per phase is
   * the evidence gate for warm state handoff (CLI-1963 step 1). */
  FACTORY_STARTUP_STATE_DIGEST = 'factory.startup.state_digest',
  /** Outcome the `agent_ready` root event closed the startup root with:
   * success | error | timeout. Readiness reached on a failed interaction
   * prerequisite (tool catalog, session hydration) is `error`, and the root
   * span status agrees, so a fast-but-broken startup never reads as a fast
   * one. */
  FACTORY_STARTUP_OUTCOME = 'factory.startup.outcome',
  /** Configured MCP servers whose tools the `mcp_catalog_seed` phase registered from a persisted catalog. */
  FACTORY_MCP_CATALOG_SEED_HITS = 'factory.mcp.catalog_seed.hits',
  /** Configured MCP servers the `mcp_catalog_seed` phase found no persisted catalog for. */
  FACTORY_MCP_CATALOG_SEED_MISSES = 'factory.mcp.catalog_seed.misses',
  /** Remote MCP servers the `daemon_mcp_catalog_prewarm` phase was admitted to contact. */
  FACTORY_MCP_CATALOG_PREWARM_ADMITTED = 'factory.mcp.catalog_prewarm.admitted',
  /** Admitted servers whose tool catalog the `daemon_mcp_catalog_prewarm` phase persisted. */
  FACTORY_MCP_CATALOG_PREWARM_WARMED = 'factory.mcp.catalog_prewarm.warmed',
  /** Admitted servers the `daemon_mcp_catalog_prewarm` phase could not connect to or list. */
  FACTORY_MCP_CATALOG_PREWARM_FAILED = 'factory.mcp.catalog_prewarm.failed',
  /** Terminal appearance the OSC 11 startup probe selected: light | dark | unknown. */
  FACTORY_STARTUP_TERMINAL_APPEARANCE = 'factory.startup.terminal_appearance',
  /** Whether the DECRQSS startup probe forced 24-bit color: forced | not-forced. */
  FACTORY_STARTUP_TRUECOLOR = 'factory.startup.truecolor',
  FACTORY_RUNTIME_SETTINGS_ORIGIN = 'factory.settings.runtime_origin',
  /** Bytes the `update_download` phase transferred in this attempt (excludes resumed bytes). */
  FACTORY_UPDATE_BYTES = 'factory.update.bytes',
  /** Time from the `update_download` request to its response headers, in ms. */
  FACTORY_UPDATE_TTFB_MS = 'factory.update.ttfb_ms',
  /** What `update_preserve` did with the running binary: preserved | skipped | failed. */
  FACTORY_UPDATE_PRESERVE_RESULT = 'factory.update.preserve_result',
  /** Artifact the `update_download` phase fetched: delta | full | raw. */
  FACTORY_UPDATE_ARTIFACT_KIND = 'factory.update.artifact_kind',
  /** Bytes of an existing `.part` file the `update_download` phase resumed from instead of refetching. */
  FACTORY_UPDATE_RESUMED_BYTES = 'factory.update.resumed_bytes',
  /** Peak resident set size of the updating process while `update_install` ran, in bytes. */
  FACTORY_UPDATE_MAX_RSS_BYTES = 'factory.update.max_rss_bytes',
  /** Resident set size of the updating process when `update_install` starts, in bytes. */
  FACTORY_UPDATE_START_RSS_BYTES = 'factory.update.start_rss_bytes',
  /** Longest event-loop stall observed while `update_install` ran, in milliseconds. */
  FACTORY_UPDATE_EVENT_LOOP_MAX_STALL_MS = 'factory.update.event_loop_max_stall_ms',
  /** Whether the parent logically awaited the operation: joined | detached. */
  FACTORY_EXECUTION_JOIN = 'factory.execution.join',
  /** Where the operation executed: main_thread | child_process | network. */
  FACTORY_EXECUTION_DOMAIN = 'factory.execution.domain',
  /** Non-reusable per-process identity, shared with startupRunId in logs/artifacts. */
  FACTORY_PROCESS_INSTANCE_ID = 'factory.process.instance_id',
  /** OS process ID; pair with instance identity because PIDs can be reused. */
  PROCESS_PID = 'process.pid',
  /** Wall-vs-monotonic clock drift accumulated across startup, in ms. */
  FACTORY_CLOCK_DRIFT_MS = 'factory.clock.drift_ms',

  // CLI local sandbox attributes (factory.sandbox.* namespace)
  /** Sandbox mode: whole-process | per-command. */
  SANDBOX_MODE = 'factory.sandbox.mode',
  /** Init outcome: enabled | inherited | unavailable | failed. */
  SANDBOX_INIT_OUTCOME = 'factory.sandbox.init_outcome',
  /** Violation type: filesystem-read | filesystem-write | network | tool. */
  SANDBOX_VIOLATION_TYPE = 'factory.sandbox.violation_type',
  /** Violation reason: deny-list | not-allowed (absent for fail-closed). */
  SANDBOX_VIOLATION_REASON = 'factory.sandbox.violation_reason',
  /** Enforcement decision: allow/deny/auto-deny outcome vocabulary. */
  SANDBOX_DECISION = 'factory.sandbox.decision',
  /** Operation that triggered the violation: read | write | network | tool. */
  SANDBOX_OPERATION = 'factory.sandbox.operation',
  /** Whether the violation was user-promptable: true | false. */
  SANDBOX_PROMPTABLE = 'factory.sandbox.promptable',

  // Sandbox environment refresh cron (factory.sandbox_environment.refresh.*).
  // Task outcomes always sum to SCANNED.
  /** False when the run only listed due tasks without claiming them. */
  SANDBOX_ENVIRONMENT_REFRESH_LIVE_RUN = 'factory.sandbox_environment.refresh.live_run',
  /** True when a launch wrote the refresh task's `lastActiveAt`; false when throttled or the task is missing. */
  SANDBOX_ENVIRONMENT_ACTIVITY_RECORDED = 'factory.sandbox_environment.activity.recorded',
  /** True when a launch pulled an inactive environment's next refresh forward to now. */
  SANDBOX_ENVIRONMENT_ACTIVITY_WOKE = 'factory.sandbox_environment.activity.woke',
  /** Maximum number of due tasks the run listed. */
  SANDBOX_ENVIRONMENT_REFRESH_LIMIT = 'factory.sandbox_environment.refresh.limit',
  /** Maximum number of due tasks the run processed at once. */
  SANDBOX_ENVIRONMENT_REFRESH_CONCURRENCY = 'factory.sandbox_environment.refresh.concurrency',
  /** Due tasks listed by the run. */
  SANDBOX_ENVIRONMENT_REFRESH_SCANNED = 'factory.sandbox_environment.refresh.scanned',
  /** Tasks whose next refresh was scheduled or whose environment was gone. */
  SANDBOX_ENVIRONMENT_REFRESH_SCHEDULED = 'factory.sandbox_environment.refresh.scheduled',
  /** Tasks another worker claimed first. */
  SANDBOX_ENVIRONMENT_REFRESH_SKIPPED = 'factory.sandbox_environment.refresh.skipped',
  /** Tasks whose lease was lost after a build was claimed. */
  SANDBOX_ENVIRONMENT_REFRESH_LEASE_LOST = 'factory.sandbox_environment.refresh.lease_lost',
  /** Tasks pushed to a later attempt. */
  SANDBOX_ENVIRONMENT_REFRESH_DEFERRED = 'factory.sandbox_environment.refresh.deferred',
  /** Tasks that started a build workflow. */
  SANDBOX_ENVIRONMENT_REFRESH_DISPATCHED = 'factory.sandbox_environment.refresh.dispatched',
  /** Tasks that verified active inputs unchanged and skipped building. */
  SANDBOX_ENVIRONMENT_REFRESH_UNCHANGED = 'factory.sandbox_environment.refresh.unchanged',
  /** Tasks that threw. */
  SANDBOX_ENVIRONMENT_REFRESH_FAILED = 'factory.sandbox_environment.refresh.failed',
  /** Tasks not processed because of a dry run or the run deadline. */
  SANDBOX_ENVIRONMENT_REFRESH_NOT_STARTED = 'factory.sandbox_environment.refresh.not_started',
  /** Tasks still running when the run stopped waiting at its deadline. */
  SANDBOX_ENVIRONMENT_REFRESH_IN_FLIGHT = 'factory.sandbox_environment.refresh.in_flight',
  /** True when the run listed as many tasks as its limit allows. */
  SANDBOX_ENVIRONMENT_REFRESH_LIMIT_HIT = 'factory.sandbox_environment.refresh.limit_hit',
  /** True when the run deadline stopped task processing early. */
  SANDBOX_ENVIRONMENT_REFRESH_DEADLINE_HIT = 'factory.sandbox_environment.refresh.deadline_hit',
  /** Wall-clock duration of the run, in ms. */
  SANDBOX_ENVIRONMENT_REFRESH_DURATION_MS = 'factory.sandbox_environment.refresh.duration_ms',
  // Post-pass gauge snapshot. Counts are the progress seen when the run
  // stopped waiting, so they are partial unless the outcome is success.
  /** Snapshot result: success | failed | timeout | not-attempted. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_OUTCOME = 'factory.sandbox_environment.refresh.snapshot.outcome',
  /** Bounded cause of a failed snapshot: task-read-limit | other. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_FAILURE_REASON = 'factory.sandbox_environment.refresh.snapshot.failure_reason',
  /** Wall-clock duration of the snapshot attempt, in ms. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_DURATION_MS = 'factory.sandbox_environment.refresh.snapshot.duration_ms',
  /** Refresh task documents the snapshot listed, including malformed ones. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_TASKS_LISTED = 'factory.sandbox_environment.refresh.snapshot.tasks_listed',
  /** Environments the snapshot read and counted in its gauges. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_TEMPLATES = 'factory.sandbox_environment.refresh.snapshot.templates',
  /** Environments whose reads failed and were left out of the gauges. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_SKIPPED = 'factory.sandbox_environment.refresh.snapshot.skipped',
  /** Organizations with at least one environment in the gauges. */
  SANDBOX_ENVIRONMENT_REFRESH_SNAPSHOT_ORGANIZATIONS = 'factory.sandbox_environment.refresh.snapshot.organizations',

  // Sandbox environment builds (factory.sandbox_environment.*). Ids and
  // bounded enums only; never provider messages or build logs.
  SANDBOX_ENVIRONMENT_ID = 'factory.sandbox_environment.id',
  SANDBOX_ENVIRONMENT_BUILD_ID = 'factory.sandbox_environment.build_id',
  SANDBOX_ENVIRONMENT_REVISION_ID = 'factory.sandbox_environment.revision_id',
  /** create | edit | manual | scheduled | base-update. */
  SANDBOX_ENVIRONMENT_TRIGGER = 'factory.sandbox_environment.trigger',
  /** Principal kind of the initiator, `system`, or `unknown`. */
  SANDBOX_ENVIRONMENT_ACTOR_KIND = 'factory.sandbox_environment.actor_kind',
  /** System action when the actor is `system` (e.g. default bootstrap). */
  SANDBOX_ENVIRONMENT_SYSTEM_ACTION = 'factory.sandbox_environment.system_action',
  /** Materialization provider, e.g. e2b. */
  SANDBOX_ENVIRONMENT_PROVIDER = 'factory.sandbox_environment.provider',
  /** promoted | failed | cancelled | superseded. */
  SANDBOX_ENVIRONMENT_BUILD_OUTCOME = 'factory.sandbox_environment.build.outcome',
  SANDBOX_ENVIRONMENT_BUILD_FAILURE_CATEGORY = 'factory.sandbox_environment.build.failure_category',
  /** Bounded Factory classification of what ended a failed build. */
  SANDBOX_ENVIRONMENT_BUILD_ERROR_CLASS = 'factory.sandbox_environment.build.error_class',
  /** Provider-reported failing build step identifier (E2B `reason.step`). */
  SANDBOX_ENVIRONMENT_BUILD_PROVIDER_REASON_STEP = 'factory.sandbox_environment.build.provider_reason_step',
  /** Attempt number of the step that recorded the terminal state. */
  SANDBOX_ENVIRONMENT_BUILD_STEP_ATTEMPT = 'factory.sandbox_environment.build.step_attempt',
  /** Provider status polls the workflow made. */
  SANDBOX_ENVIRONMENT_BUILD_POLL_COUNT = 'factory.sandbox_environment.build.poll_count',
  /** Total time the provider reported itself unavailable while polling, in ms. */
  SANDBOX_ENVIRONMENT_BUILD_PROVIDER_UNAVAILABLE_MS = 'factory.sandbox_environment.build.provider_unavailable_ms',
  /** True when a promoted build is the environment's first ready build. */
  SANDBOX_ENVIRONMENT_BUILD_IS_FIRST_READY = 'factory.sandbox_environment.build.is_first_ready',
  /** createdAt to finishedAt, in ms. */
  SANDBOX_ENVIRONMENT_BUILD_DURATION_MS = 'factory.sandbox_environment.build.duration_ms',
  /** queue | submission | provider-build | validation | promotion. */
  SANDBOX_ENVIRONMENT_BUILD_PHASE = 'factory.sandbox_environment.build.phase',
  /** Workflow DevKit run id; matches the attribute on WORKFLOW/STEP spans. */
  WORKFLOW_RUN_ID = 'workflow.run.id',

  // Computers provisioned from a sandbox environment
  // (factory.sandbox_environment.provision.*). Bounded enums only; never
  // error messages or command output.
  /** succeeded | failed | cancelled on the attempt span; rejected on the request span. */
  SANDBOX_ENVIRONMENT_PROVISION_OUTCOME = 'factory.sandbox_environment.provision.outcome',
  /** Product surface or integration that requested the Computer. */
  SANDBOX_ENVIRONMENT_PROVISION_SURFACE = 'factory.sandbox_environment.provision.surface',
  /** Bounded Factory classification of a failed or rejected attempt. */
  SANDBOX_ENVIRONMENT_PROVISION_ERROR_CLASS = 'factory.sandbox_environment.provision.error_class',
  /** Provisioning step that was running when the attempt failed or was cancelled. */
  SANDBOX_ENVIRONMENT_PROVISION_FAILED_STEP = 'factory.sandbox_environment.provision.failed_step',
  /** User-visible progress step (ProvisioningStepId) running at failure. */
  SANDBOX_ENVIRONMENT_PROVISION_FAILED_PROGRESS_STEP = 'factory.sandbox_environment.provision.failed_progress_step',
}

/**
 * Value space for the `factory.client.surface` resource attribute.
 * Identifies the process surface emitting the span. Human-facing surfaces
 * (web, desktop, ios, cli_*) indicate direct user interaction; backend, daemon,
 * and relay are non-user processes that participate in the same trace.
 */
export enum ClientUiSurface {
  Web = 'web',
  Desktop = 'desktop',
  CliTui = 'cli_tui',
  CliExec = 'cli_exec',
  CliAcp = 'cli_acp',
  Sdk = 'sdk',
  Daemon = 'daemon',
  Relay = 'relay',
  ComputeGateway = 'compute_gateway',
  Backend = 'backend',
  Ios = 'ios',
}

/**
 * Classification of a session's purpose: user-facing, internal fan-out,
 * delegation, or automation. Stamped as `factory.session.kind` on
 * `create_session` spans. Derivable from origin + parent_id but
 * materialized to avoid query-time logic.
 */
export enum SessionKind {
  /** Direct human interaction (web, desktop, TUI, exec, ACP). */
  User = 'user',
  /** Subagent spawned by the Task tool. */
  Subagent = 'subagent',
  /** Mission worker spawned by MissionRunner. */
  MissionWorker = 'mission_worker',
  /** External integration trigger (Slack, Linear, Sessions API). */
  Delegation = 'delegation',
  /** Internal platform automation (readiness, wiki, scheduled). */
  Automation = 'automation',
}

/** Terminal state of one recorded startup operation. */
export enum StartupOperationOutcome {
  Success = 'success',
  /** Processing completed, but expected refusals left some work unapplied. */
  Blocked = 'blocked',
  Skipped = 'skipped',
  Error = 'error',
  Timeout = 'timeout',
  /** Abandoned at its owner's request; not a failure. */
  Cancelled = 'cancelled',
}

/** Whether the parent logically awaited a startup operation before proceeding. */
export enum StartupOperationJoin {
  Joined = 'joined',
  Detached = 'detached',
}

/** Where a startup operation's work executed. */
export enum StartupExecutionDomain {
  MainThread = 'main_thread',
  ChildProcess = 'child_process',
  Network = 'network',
}

/** How a `daemon.load_session` request obtained its agent worker. */
export enum DaemonLoadSessionWorker {
  /** Reused an already-connected worker registered for the session. */
  Reused = 'reused',
  /** Created and started a new worker host (subprocess or in-process). */
  Started = 'started',
}
