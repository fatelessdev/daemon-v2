export const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

/** Separates the server and tool in an MCP tool name ("server___tool"). */
export const MCP_TOOL_NAME_SEPARATOR = '___';
/** Separates the app and capability in a connector tool name ("app__tool"). */
export const CONNECTOR_TOOL_NAME_SEPARATOR = '__';

/** On-disk connector catalog snapshot format version. */
export const CONNECTOR_CATALOG_SNAPSHOT_VERSION = 1;
/** Canonical directory for persisted connector catalog snapshots. */
export const CONNECTOR_CATALOG_CACHE_DIRECTORY =
  'cache/connector-tool-catalogs';
/** Maximum accepted connector catalog snapshot size on disk. */
export const CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Name prefix of a connector's connect-action tool (`authenticate_<slug>`).
 * These are owned by the ConnectApp flow and must never become deferred
 * catalog tools.
 */
export const AUTHENTICATE_TOOL_PREFIX = 'authenticate_';

/**
 * Fired on `connectorToolRegistryEvents` whenever the set of registered
 * connector tool ids changes (a tool was added or removed). The exec runner
 * subscribes and re-resolves the protocol tool selection so newly registered
 * connector ids land in the exec allowlist, mirroring how MCP's
 * `TOOLS_UPDATED` drives the same refresh.
 */
export const CONNECTOR_TOOLS_CHANGED = 'connector_tools_changed';

/**
 * Logged once per catalog array the process compiles that admits at least one
 * entry, carrying the admitted count and digest on the same `LogMetadata`
 * fields as the visibility record ({@link CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES}).
 * Compiled definitions are shared process-wide, so a later session on an
 * unchanged catalog logs no such record; the worker first-inference harness
 * reads it as the compile-side evidence.
 */
export const CONNECTOR_CATALOG_COMPILED_MESSAGE = 'Compiled connector catalog';

/**
 * Logged once each time a session's visible connector tool set is established
 * or changes. Compiled definitions are shared process-wide, so per-entry
 * registration logs cannot tell which sessions see the catalog; this record is
 * the per-session visibility evidence the worker first-inference harness reads.
 * Its attributes ride on existing `LogMetadata` fields, named in
 * {@link CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES}.
 */
export const CONNECTOR_CATALOG_VISIBLE_MESSAGE =
  'Connector catalog visible to session';

/**
 * `LogMetadata` field carrying each fact on the visibility record. The shared
 * schema admits no per-message fields, so the visible tool count rides on
 * `totalTools`, the sha256 of the sorted visible tool ids on `checksumActual`,
 * and the tool registry generation that holds that set on `version`.
 */
export const CONNECTOR_CATALOG_VISIBLE_ATTRIBUTES = {
  toolCount: 'totalTools',
  catalogDigest: 'checksumActual',
  registryGeneration: 'version',
} as const;

/**
 * Stable first line carried by every legacy connectivity reminder regardless
 * of the connected/disconnected wording. No longer emitted; kept so persisted
 * copies in older transcripts can still be recognized and dropped.
 */
export const CONNECTOR_CONNECTIVITY_SENTINEL = 'Connector connectivity status:';

/**
 * Stable first line carried by every unified-gateway deferred-tools reminder
 * regardless of catalog contents, so the agent loop can recognize persisted
 * catalog copies (presence check instead of per-request re-attach; pruned
 * in airgap mode, where the unified gateway is inactive).
 */
export const UNIFIED_TOOLS_REMINDER_SENTINEL = 'Unified tool catalog:';

/**
 * Stable first line of the append-only "catalog update" reminder announcing
 * catalog changes after the baseline was persisted. Deliberately not a prefix
 * collision with {@link UNIFIED_TOOLS_REMINDER_SENTINEL}, whose colon comes
 * immediately after "catalog".
 */
export const UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL =
  'Unified tool catalog update:';
