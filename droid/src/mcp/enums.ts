export enum MCPNotificationMethods {
  ResourceChange = 'resourceChange',
  ToolsChange = 'toolsChange',
}
export enum CallToolCaller {
  AGENT = 'AGENT',
  FILE_API = 'FILE_API',
}
/**
 * The transport an MCP server is started over, as the hub reports it on
 * `mcp_server_start_latency_ms` (`type`) and the startup campaign reads it.
 */
export enum McpServerStartType {
  /** An `http` or `sse` server reached over the network. */
  Remote = 'remote',
  /** A server spawned as a child process. */
  Stdio = 'stdio',
}

/**
 * Whether a stdio tool call whose transport closed may have reached the
 * server (`InFlight`) or was refused before sending (`NotSent`).
 */
export enum ClosedStdioTransportPhase {
  InFlight = 'in_flight',
  NotSent = 'not_sent',
}

/** A persisted catalog's freshness scope; the values match the SDK's `CacheScope`. */
export enum McpPersistedCacheScope {
  Public = 'public',
  Private = 'private',
}

/** Whether {@link McpCatalogStore.write} left the catalog on disk. */
export enum McpCatalogWriteResult {
  Persisted = 'persisted',
  /** The catalog was ineligible or too large, or the save failed. */
  NotPersisted = 'not_persisted',
}

/** The protocol era a persisted catalog records; a record without one predates the field. */
export enum McpPersistedProtocolEra {
  Legacy = 'legacy',
  Modern = 'modern',
}

/**
 * How an admission `tools/list` failed, as
 * `mcp_tool_admission_listing_failed_latency_ms` reports it (`outcome`).
 */
export enum McpAdmissionListingFailure {
  /** The invocation's budget expired before the listing settled. */
  Timeout = 'timeout',
  /** The server answered with a result the client rejected (see `reason`). */
  InvalidResult = 'invalid_result',
  /** Any other failure, such as a closed connection or a missing server. */
  Error = 'error',
}

/**
 * Why a server's tools/list response was rejected as invalid, derived only
 * from the SDK's error code and violation tag, never from its message.
 */
export enum McpToolListRejection {
  /** A 2026-07-28 result without the required `resultType`. */
  MissingResultType = 'missing-result-type',
  /** A `resultType` the client does not support for tools/list. */
  UnsupportedResultType = 'unsupported-result-type',
  /** Any other result that does not match the tools/list schema. */
  InvalidResult = 'invalid-result',
}

/** Why a daemon start contacted no MCP server at all. */
export enum McpCatalogPrewarmSkipReason {
  /** No verified principal to persist catalogs under. */
  Unauthenticated = 'unauthenticated',
  /** Sandbox network policy applies to this process; sessions decide their own reach. */
  Sandboxed = 'sandboxed',
  /** Org policy did not load as an authoritative server statement. */
  OrgPolicyNotAuthoritative = 'org_policy_not_authoritative',
}

/** Why one configured server was left to the first session that needs it. */
export enum McpCatalogPrewarmServerSkipReason {
  Stdio = 'stdio',
  /** Configured OAuth options or a stored OAuth credential: every OAuth path belongs to a session. */
  OAuth = 'oauth',
  /** A `${VAR}` header reference the daemon's environment cannot resolve. */
  SecretUnresolved = 'secret_unresolved',
  /** Project- or folder-level server while the daemon's workspace awaits a trust decision. */
  FolderUntrusted = 'folder_untrusted',
  /** The store already holds this principal's catalog for this server. */
  AlreadyPersisted = 'already_persisted',
  /** The fetched catalog was private, uncacheable, expired, or could not be saved. */
  NotPersisted = 'not_persisted',
  /** The step's deadline passed before this server's turn. */
  Deadline = 'deadline',
  /** A process-wide gate (sandbox, org policy, trust) flipped while earlier servers were read. */
  NoLongerAdmitted = 'no_longer_admitted',
}

/** How one connection attempt asks the SDK to settle the protocol era. */
export enum McpEraNegotiation {
  /**
   * Probe with `server/discover` and use the 2026-07-28 revision when the
   * server offers it; anything else falls back to the 2025 `initialize`
   * handshake.
   */
  Auto = 'auto',
  /** Run only the 2025 `initialize` handshake, exactly as a 2025 client. */
  Legacy = 'legacy',
  /**
   * Probe with `server/discover` pinned to the 2026-07-28 revision, with no
   * fallback to `initialize`.
   */
  Pinned = 'pinned',
}

/** Why the protocol era store ignored a record; logged, never the contents. */
export enum McpEraFileIgnoredReason {
  NotRegularOrTooLarge = 'not_regular_or_too_large',
  Unparseable = 'unparseable',
  UnrecognizedShape = 'unrecognized_shape',
}

/** Why an attempt negotiates the way it does; decides what its outcome proves. */
export enum McpEraPlanSource {
  /** No usable verdict for this server. */
  Probe = 'probe',
  /** A fresh cached legacy verdict skips the probe. */
  CachedLegacy = 'cached_legacy',
  /**
   * This connect cannot negotiate the 2026-07-28 revision: its transport
   * (SSE) predates it, or modern protocol negotiation is turned off. The
   * server gets the 2025 handshake and the protocol-era cache is neither
   * consulted nor updated.
   */
  LegacyOnly = 'legacy_only',
  /**
   * The server answered the probe with a reply a 2025 server could give
   * (HTTP 5xx, or a body that is not JSON-RPC) instead of a verdict, so it
   * gets the handshake a 2025 client would send. Proves nothing about the
   * server's era and is never recorded.
   */
  ProbeFallback = 'probe_fallback',
  /**
   * The server refused a 2025 `initialize` with -32022 naming the
   * 2026-07-28 revision among the versions it supports, so it gets one
   * connect pinned to that revision.
   */
  ModernRescue = 'modern_rescue',
}

/** The kind of transport an era probe runs over; decides its time budget. */
export enum McpProbeTransport {
  Stdio = 'stdio',
  Http = 'http',
}

/** What a failed connect attempt shows about the server's protocol era. */
export enum McpEraEvidence {
  /**
   * Nothing: a timeout, network failure, or auth wall fails the same way
   * under either era, and an unrecognized failure proves nothing.
   */
  None = 'none',
  /**
   * The probe failed the way it fails against a 2025 server, so the 2025
   * handshake may follow. Not proof of a 2025 server: a pinned stdio probe
   * also lands here when the child stayed silent or exited without a reply,
   * so whether the outcome may be cached is decided by what the attempt saw.
   */
  LegacyFallback = 'legacy_fallback',
  /** A refusal of the 2025 handshake that does not name 2026-07-28. */
  HandshakeRejected = 'handshake_rejected',
  /** A refusal of the 2025 handshake naming 2026-07-28 as supported. */
  ModernOnly = 'modern_only',
}

/**
 * The client capabilities behind the embedded requests a 2026-07-28 server
 * may put in an `input_required` result. Droid declares none of them and
 * registers no handlers for them.
 */
export enum McpInputKind {
  Elicitation = 'elicitation',
  Sampling = 'sampling',
  Roots = 'roots',
}

/**
 * The roles of a value in a tool input schema's walk: a schema, a map whose
 * keys name properties, or data.
 */
export enum McpSchemaRole {
  Schema = 'schema',
  Map = 'map',
  Data = 'data',
}

export enum McpCatalogPrewarmServerOutcome {
  Warmed = 'warmed',
  Skipped = 'skipped',
  Failed = 'failed',
}

/** Allowlisted startup failure reason for stdio MCP servers. */
export enum McpStdioStartupFailureReason {
  /** The configured command could not be resolved to an executable before spawn. */
  MissingExecutable = 'missing_executable',
}
