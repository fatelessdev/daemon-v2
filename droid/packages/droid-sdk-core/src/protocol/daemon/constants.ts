import type { AutomationEntry } from './types';

/**
 * Placeholder identifier for local machine ID
 */
export const LOCAL_MACHINE_ID = 'local' as const;

/** Maximum serialized approval-array size accepted by configuration batch publication. */
export const DAEMON_CONFIG_SYNC_MAX_BATCH_BYTES = 12 * 1024 * 1024;

/**
 * The first protocol version whose `DISPATCH_AUTOMATION_RUN` carries the
 * chain lineage (`triggerSource: 'automation'`, `sourceAutomationId`,
 * `sourceRunId`). A chain dispatcher must refuse a daemon below it: the
 * request schema is non-strict, so an older daemon would strip the lineage
 * and run the target as a manual run.
 *
 * Must equal the `FACTORY_PROTOCOL_VERSION` that first shipped those fields,
 * and must be renumbered with it if that bump moves on rebase. A daemon
 * whose version lies between the two would pass the gate while its schema
 * still drops the lineage.
 */
export const DISPATCH_AUTOMATION_RUN_CHAIN_PROTOCOL_VERSION = '1.252.0';

/**
 * The first protocol version whose `DISPATCH_AUTOMATION_RUN` carries the
 * source run's context (`triggerContext`, `sourceAutomationName`). A chain
 * dispatcher sends them only to a daemon at or above it: an older daemon
 * would strip them and run the target without the upstream output, so the
 * dispatcher must know to report the context as not delivered rather than
 * believe it was. Same pinning rule as
 * `DISPATCH_AUTOMATION_RUN_CHAIN_PROTOCOL_VERSION`.
 */
export const DISPATCH_AUTOMATION_RUN_CONTEXT_PROTOCOL_VERSION = '1.277.0';

/**

 * WebSocket server configuration
 */
export const WS_SERVER_CONFIG = {
  DEFAULT_HOST: '127.0.0.1' as const,
  DEFAULT_PROD_PORT: 37643 as const,
  DEFAULT_DEV_PORT: 41723 as const,
};

/**
 * Default WebSocket URL for local daemon connections.
 */
export const DEFAULT_LOCAL_DAEMON_WS_URL = `ws://localhost`;

/**
 * Heartbeat interval for E2B sandbox keep-alive (1 minute).
 * Allows for ~3 retries before 5 minute sandbox timeout.
 */
export const DAEMON_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * How the daemon retries `Bun.serve()` while its TCP port is still taken, as
 * it can be for a moment after a previous daemon was killed (common on
 * Windows): up to this many retries, each delay twice the one before.
 */
export const DAEMON_SERVE_BIND_MAX_RETRIES = 5;
export const DAEMON_SERVE_BIND_INITIAL_DELAY_MS = 500;
/** The longest those bind retries can wait in total. */
export const DAEMON_SERVE_BIND_TOTAL_BACKOFF_MS =
  DAEMON_SERVE_BIND_INITIAL_DELAY_MS * (2 ** DAEMON_SERVE_BIND_MAX_RETRIES - 1);

export const FILE_TRANSFER_URL_EXPIRY_SECONDS = 15 * 60;

/** Largest page a `daemon.get_session_messages` request may ask for. */
export const DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE = 100;

/** Most lookups one `daemon.resolve_pull_request_statuses` request may carry. */
export const DAEMON_PULL_REQUEST_LOOKUPS_MAX = 20;

export const COMPUTE_LIMIT_EXCEEDED_MESSAGE =
  'Your organization has reached its monthly compute usage limit. Please try again next month or contact support to increase your limit.';

/**
 * `AutomationEntry` fields the daemon resolves itself (from the files on disk
 * or its own state) rather than echoing from the backend document. The
 * builders for valid local entries and for backend-merged entries emit each
 * of them (an invalid local entry carries only `machineId`; it has no uuid,
 * so it never meets a backend copy to merge with). A client that merges a
 * daemon entry with the backend copy of the same automation takes them from
 * the daemon entry as-is, even when unset: backfilling one from the backend
 * would hide a daemon that stopped emitting it behind stale backend state.
 * A daemon from before the field rode the wire entry (`setupState` since
 * #18335) therefore renders without it instead of from the backend copy.
 */
export const DAEMON_AUTHORITATIVE_AUTOMATION_ENTRY_FIELDS = [
  'machineId',
  'setupState',
] as const satisfies readonly (keyof AutomationEntry)[];
