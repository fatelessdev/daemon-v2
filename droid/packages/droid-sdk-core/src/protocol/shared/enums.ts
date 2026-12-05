/**
 * The interaction mode determines how Droid operates.
 * - Auto: Droid can execute actions based on autonomy level
 * - Spec: Droid is in planning/research mode only (read-only operations)
 * - Mission: Droid orchestrates missions with read-only tools and orchestrator controls
 */
export enum DroidInteractionMode {
  Auto = 'auto',
  Spec = 'spec',
  /** @deprecated Use Mission instead. Kept for protocol compatibility. */
  AGI = 'agi',
  Mission = 'mission',
}

/**
 * Autonomy level determines what actions Droid can perform without user confirmation.
 * - Off: User controls all actions (confirmation required for everything)
 * - Low: Allow file edits and read-only commands
 * - Medium: Allow reversible commands
 * - High: Allow all commands without prompts
 */
export enum AutonomyLevel {
  Off = 'off',
  Low = 'low',
  Medium = 'medium',
  High = 'high',
}

/**
 * Combined autonomy mode for backward compatibility.
 * This is derived from DroidInteractionMode + AutonomyLevel:
 * - Normal = Auto + Off
 * - Spec = Spec mode (autonomy level ignored)
 * - AutoLow = Auto + Low
 * - AutoMedium = Auto + Medium
 * - AutoHigh = Auto + High
 * @deprecated Use DroidInteractionMode + AutonomyLevel instead
 */
export enum AutonomyMode {
  Normal = 'normal',
  Spec = 'spec',
  AutoLow = 'auto-low',
  AutoMedium = 'auto-medium',
  AutoHigh = 'auto-high',
}

/** Controls whether tools are exposed directly or only through Script. */
export enum ToolExecutionMode {
  DirectOnly = 'direct_only',
  ScriptOnly = 'script_only',
}

/**
 * How long Anthropic conversation cache entries live for sessions that wait
 * on the user. The system prompt is always cached for one hour.
 * - FiveMinutes: every turn writes five-minute breakpoints
 * - OneHour: every turn writes one-hour breakpoints
 * - FiveMinutesWithOneHourKeepalive: turns write five-minute breakpoints, and
 *   a session left idle sends one keepalive that writes the conversation with
 *   one-hour breakpoints before the five-minute entry expires
 */
export enum AnthropicConversationCacheMode {
  FiveMinutes = '5m',
  OneHour = '1h',
  FiveMinutesWithOneHourKeepalive = '5m-1h-keepalive',
}

export enum JsonRpcMessageType {
  Request = 'request',
  Response = 'response',
  Notification = 'notification',
}

/**
 * Standard JSON-RPC 2.0 error codes
 * @see https://www.jsonrpc.org/specification#error_object
 */
export enum JsonRpcErrorCode {
  PARSE_ERROR = -32700,
  INVALID_REQUEST = -32600,
  METHOD_NOT_FOUND = -32601,
  INVALID_PARAMS = -32602,
  INTERNAL_ERROR = -32603,
  AUTHENTICATION_ERROR = -32001,
  ENTITY_NOT_FOUND = -32004,
  /** Session's CLI process has disconnected or died */
  SESSION_DISCONNECTED = -32005,
  /**
   * The request conflicts with the current server state and was not applied,
   * e.g. a request whose id is already in flight (a duplicate) or a resource
   * that already exists. Analogous to HTTP 409. Prefer this over message
   * sniffing so callers can branch on a structured code; any "already exists /
   * duplicate / concurrent" collision can reuse it.
   */
  CONFLICT = -32006,
  /** The client cancelled the request before it finished (LSP's code). */
  REQUEST_CANCELLED = -32800,
}

/**
 * Why a `daemon.authenticate` request was rejected with
 * `AUTHENTICATION_ERROR`, when the daemon can say more than "bad credential".
 */
export enum DaemonAuthenticateFailureReason {
  /** Valid credential, but for a user other than the daemon's owner. */
  UserMismatch = 'user_mismatch',
  /**
   * The client's selected organization is not the daemon's. The user may
   * still have access; switching organizations is the likely fix.
   */
  OrganizationSelectionMismatch = 'organization_selection_mismatch',
  /** The client is confirmed not to have access to the daemon's organization. */
  OrganizationAccessDenied = 'organization_access_denied',
  /** The daemon could not reach the backend to authorize the client; retry. */
  VerificationUnavailable = 'verification_unavailable',
}

/**
 * Why a droid process refused to run on the credential it started with. Sent
 * as `error.data.reason` on the `AUTHENTICATION_ERROR` that answers its first
 * request; absent from every other authentication failure.
 */
export enum CredentialRefusalReason {
  /** Factory did not accept the API key. */
  ApiKeyRejected = 'api_key_rejected',
  /** Factory did not accept the stored login. */
  LoginRejected = 'login_rejected',
  /**
   * Factory answered forbidden. That says nothing about the credential: an
   * organization policy, such as an IP allowlist, denies a valid one the same
   * way.
   */
  AccessDenied = 'access_denied',
}

/**
 * Why an `INTERNAL_ERROR` response failed, when the responder can name a
 * cause its caller should handle differently from a defect. Sent as
 * `error.data.reason`; absent from every other failure except the one
 * `OrgPolicyUnconfirmed` names under `AUTHENTICATION_ERROR`.
 */
export enum JsonRpcInternalErrorReason {
  /**
   * The host ran out of something the request needed: disk space, a writable
   * filesystem, memory, or a process limit.
   */
  HostResourcesExhausted = 'host_resources_exhausted',
  /**
   * A session open that asked for `requireOrgPolicy` was refused because
   * the organization's settings could not be confirmed and applied in time.
   * No worker session work has started, though daemon worktree setup may
   * already have run; the same request may be sent again. Sent with
   * `AUTHENTICATION_ERROR` instead when the policy request rejected the
   * worker's credential, which has to be fixed before a retry.
   */
  OrgPolicyUnconfirmed = 'org_policy_unconfirmed',
}

/**
 * Why a working directory was rejected with `INVALID_PARAMS`, when the client
 * should explain it differently from other invalid paths. Sent as
 * `error.data.reason` next to `error.data.cwd`; absent for other invalid
 * paths, such as a file or a folder that cannot be read.
 */
export enum InvalidCwdReason {
  /** The folder does not exist. */
  NotFound = 'not_found',
}

/** Explicit droid exec input flag; omitted for one-shot prompt input. */
export enum ExecInputFormat {
  StreamJson = 'stream-json',
  StreamJsonrpc = 'stream-jsonrpc',
}

/** Selected droid exec output flag, independent of the initiating product. */
export enum ExecOutputFormat {
  Text = 'text',
  Json = 'json',
  StreamJson = 'stream-json',
  StreamJsonrpc = 'stream-jsonrpc',
  Acp = 'acp',
  AcpDaemon = 'acp-daemon',
  /** Deprecated CLI alias for stream-json; retain the selected spelling. */
  Debug = 'debug',
}

export enum ClientType {
  WebDesktop = 'web-desktop',
  WebApp = 'web-app',
  WebWorkspace = 'web-workspace',
  Daemon = 'daemon',
  CLI = 'cli',
  SDK = 'sdk',
  Backend = 'backend',
  /** Factory iOS app. */
  Ios = 'ios',
}

/**
 * Standard WebSocket close codes.
 * @see https://developer.mozilla.org/en-US/docs/Web/API/CloseEvent/code
 */
export enum WebSocketCloseCode {
  NORMAL_CLOSURE = 1000,
  GOING_AWAY = 1001,
  PROTOCOL_ERROR = 1002,
  UNSUPPORTED_DATA = 1003,
  NO_STATUS_RECEIVED = 1005,
  ABNORMAL_CLOSURE = 1006,
  INVALID_FRAME_PAYLOAD = 1007,
  POLICY_VIOLATION = 1008,
  MESSAGE_TOO_BIG = 1009,
  INTERNAL_ERROR = 1011,
  SERVICE_RESTART = 1012,
}

/**
 * Relay-specific WebSocket close codes.
 * RFC 6455 reserves 4000-4999 for application use.
 *
 * 4000-4011 and 4015-4016 originate in the relay, 4012-4014 in the daemon.
 * 4017 is client-local and never sent on the wire.
 */
export enum RelayCloseCode {
  ComputerOffline = 4000,
  ComputerDisconnected = 4001,
  MalformedEnvelope = 4002,
  DuplicateComputer = 4003,
  AuthTimeout = 4004,
  Unauthorized = 4005,
  RelayShuttingDown = 4006,
  ComputerPongTimeout = 4007,
  ComputerSendStalled = 4008,
  /**
   * An upstream dependency the relay needs was unavailable
   * (5xx / network / timeout), as opposed to the request being rejected.
   * Transient and retryable. Peers that predate this code fall back to
   * their generic (retryable) disconnect handling.
   */
  ServiceUnavailable = 4009,
  DuplicateComputerConflict = 4010,
  ComputerRateLimited = 4011,
  /** Daemon is stopping. */
  DaemonShuttingDown = 4012,
  /** Daemon is restarting to apply an update; expect it back shortly. */
  DaemonUpdating = 4013,
  /** Relay never re-announced the client after a reconnect. */
  ClientOrphaned = 4014,
  /**
   * The client overran the relay's reconnect-grace frame buffer while
   * its computer was briefly disconnected. Its queued frames were
   * discarded with it, so no frame is ever silently half-delivered.
   * Retryable: reconnect and re-send. Peers that predate this code
   * fall back to their generic (retryable) disconnect handling.
   */
  GraceBufferOverflow = 4015,
  /**
   * The computer's organization is served by a different Factory region than
   * this relay (upstream ownership check answered 451). Permanent for this
   * relay: no credential or wait changes it, so the client must not retry
   * here. Peers that predate this code fall back to their generic close
   * handling.
   */
  WrongRegion = 4016,
  /**
   * Relay E2EE framing, mode, or record authentication was violated.
   * Reported only to local close handlers: relays that predate this code
   * reject it as a malformed envelope, so the daemon sends `Unauthorized`.
   */
  TamperDetected = 4017,
  /**
   * A tunnel client finished its stream: the local socket it was forwarding
   * sent FIN, so every byte it meant to send has been handed to the relay.
   * Originates in the CLI and is forwarded by the relay on
   * `TunnelClientDisconnected`, which is the only way the daemon can tell this
   * apart from a client that vanished mid-stream — the envelope carries no
   * other evidence, and the wrong answer either truncates a complete upload or
   * makes a truncated one look complete. Peers that predate this code send
   * nothing, the same as a client that cannot tell, and either way the daemon
   * gets no stream verdict.
   *
   * The daemon sends it the other way when its target closed cleanly, and the
   * relay closes the tunnel client with it. Daemons that predate this send no
   * code, which the relay delivers as `NORMAL_CLOSURE`.
   */
  TunnelStreamEnded = 4018,
  /**
   * A tunnel client failed with its stream unfinished: its local socket died
   * without FIN, or the CLI's own forward failed. The daemon cuts the target's
   * stream, so the target sees a broken stream instead of a short one that
   * looks complete. Peers that predate this code send nothing, so the daemon
   * gets no stream verdict instead of a guess either way.
   *
   * The daemon sends it the other way when its target failed, could not be
   * dialed, or stopped reading, so the client does not take the cut reply for
   * a whole one.
   */
  TunnelStreamAborted = 4019,
}

export enum Platform {
  Darwin = 'darwin',
  Windows = 'win32',
  Linux = 'linux',
}
