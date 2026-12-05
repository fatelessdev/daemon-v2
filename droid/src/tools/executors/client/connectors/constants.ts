import { ConnectorRateLimitScope } from '@factory/utils/connectors';

export const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

/** On-disk connector catalog snapshot format version. */
export const CONNECTOR_CATALOG_SNAPSHOT_VERSION = 1;
/** Canonical directory for persisted connector catalog snapshots. */
export const CONNECTOR_CATALOG_CACHE_DIRECTORY =
  'cache/connector-tool-catalogs';
/** Maximum accepted connector catalog snapshot size on disk. */
export const CONNECTOR_CATALOG_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Deadline for one connector `tools/list` request. Production catalog
 * listings for a cold identity routinely take 10-16 s (the backend provisions
 * connector tool packs on first use); a tighter abort turns that latency into
 * a failure a cooldown then pins for a minute.
 */
export const CONNECTOR_TOOLS_REQUEST_TIMEOUT_MS = 30_000;
/** On-disk connector catalog request hold format version. */
export const CONNECTOR_CATALOG_REQUEST_HOLD_VERSION = 1;
/** Maximum accepted connector catalog request hold size on disk. */
export const CONNECTOR_CATALOG_REQUEST_HOLD_MAX_BYTES = 1024;

/**
 * Suffix of the local-path argument added beside each base64 file argument of
 * a connector tool (`content` gains `content_file_path`). The client reads
 * the file and sends its bytes, so the model never writes them out.
 */
export const CONNECTOR_FILE_PATH_ARGUMENT_SUFFIX = '_file_path';
/**
 * Most file bytes one connector call may send through its path arguments.
 * The call travels as JSON to the backend, whose request body limit is
 * 4.5 MB; base64 grows the bytes by a third, so 3 MiB encodes to 4 MiB and
 * leaves room for the rest of the request.
 */
export const CONNECTOR_FILE_ARGUMENT_MAX_BYTES = 3 * 1024 * 1024;
/** Path segment that steps into every element of an array argument. */
export const CONNECTOR_ARRAY_ITEMS: unique symbol = Symbol(
  'connector-array-items'
);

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
 * Logged once per session prewarm when the live catalog it started or joined
 * has settled, rediscovery of a moved revision included, carrying the settled
 * cache status as `outcome` and the session as `sessionId`. A turn served
 * `disk_ahead` ran ahead of that resolution and never sees its result, and
 * the owner's request metrics cannot tell a held revision from a moved one
 * still listing, so this record is the session-side settlement evidence the
 * worker first-inference harness waits on.
 */
export const CONNECTOR_CATALOG_PREWARM_SETTLED_MESSAGE =
  '[Agent] Connector catalog prewarm settled';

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

/**
 * First lines of the catalog reminders Script mode writes: the unified
 * baseline, its updates, and the listing used when the unified catalog is
 * off. Script mode lists a tool by the text a program calls it with, so its
 * reminders are a ledger of their own. None is a prefix of another or of a
 * Direct first line, so a block that opens with one is a Script block.
 */
export const SCRIPT_UNIFIED_TOOLS_REMINDER_SENTINEL =
  'Unified tool catalog (Script):';
export const SCRIPT_UNIFIED_TOOLS_DELTA_REMINDER_SENTINEL =
  'Unified tool catalog update (Script):';
export const SCRIPT_DEFERRED_TOOLS_REMINDER_SENTINEL =
  'Deferred tool catalog (Script):';

/**
 * The unified reminder's rule that an app missing from the listing is not an
 * unavailable app: the listing carries connected connectors only.
 */
export const CONNECT_APP_UNLISTED_APP_RULE =
  'This list carries only the connectors the user has already connected, and the organization may offer more that are simply not connected yet. An app missing from this list therefore never means no connector exists for it: do not tell the user the app is unavailable before you have checked what the organization offers.';

/**
 * Longest Retry-After ConnectApp's listing waits out before re-sending a
 * rate-limited listing, once. Merge's shared limiter often refuses a listing
 * for a few seconds while a connector sweep runs; a longer window is reported
 * to the model rather than held inside the call.
 */
export const CONNECT_APP_LISTING_RETRY_MAX_SECONDS = 10;

/** The line above ConnectApp's list of connectable app slugs. */
export const CONNECTABLE_APPS_HEADER =
  'Third-party connectors you can connect (call ConnectApp with app="<slug>" to get a connector link for the user):';

/**
 * ConnectApp's listing line when the authenticated listing could not be
 * fetched. The unfiltered listing advertises every catalog connector's tools,
 * so it says nothing about which are connected.
 */
export const CONNECT_APP_STATUS_UNKNOWN_NOTICE =
  'Connection status could not be checked right now, so it is unknown which connectors are already connected.';

/**
 * The model-only reminder beside that listing. It bars claiming a connection
 * only until a later ConnectApp result (a listing that could check, or a
 * per-app confirmation) confirms one, so that result can be reported. Tools
 * already in the model's list stay usable: a Slack-delegated session's
 * bot-backed post works without the user's own connection, while its per-app
 * check can be refused.
 */
export const CONNECT_APP_STATUS_UNKNOWN_REMINDER =
  'This listing could not check connection status, so do not tell the user that a connector is connected until a later ConnectApp result confirms it. A connector tool already in your tool list can still be called. For a connector with no tools there, or whose tool fails, call ConnectApp with app="<slug>": it returns a connector link if the connector is not connected yet, or confirms that it is already connected.';

/**
 * Opens ConnectApp's line naming the connectors its unfiltered listing
 * advertises but its authenticated listing omits. The listings look the same
 * for a connector the user never connected and one whose credential expired,
 * so the line names neither state.
 */
export const CONNECTORS_NOT_CONNECTED_PREFIX =
  'Connectors that are not connected:';

/** What that line tells the model to do about the connectors it names. */
export const CONNECTORS_NOT_CONNECTED_GUIDANCE =
  'Do NOT call these connectors\' tools — they fail until the user connects them. Call ConnectApp with app="<slug>" to get a connector link first.';

/** Whose limit a rate-limited connector request hit, as the model is told. */
export const CONNECTOR_RATE_LIMIT_REASONS: Record<
  ConnectorRateLimitScope,
  string
> = {
  [ConnectorRateLimitScope.User]:
    'you have reached your personal connector request limit',
  [ConnectorRateLimitScope.Organization]:
    'your organization has reached its shared connector request limit',
  [ConnectorRateLimitScope.Upstream]:
    'the upstream connector service is rate limiting requests',
  [ConnectorRateLimitScope.Unknown]:
    'connector requests are being rate limited',
};
/**
 * The unified reminder's rule that ConnectApp's check precedes any route Droid
 * picks on its own. A connect card that gated a route the user chose would
 * override their instruction.
 */
export const CONNECT_APP_FALLBACK_RULE =
  'Fall back to a browser, scraping, a shell command, or a generic skill only after ConnectApp shows the app is not offered. A connect card is an offer, not a gate: when the user names or sets up another method, use it.';
