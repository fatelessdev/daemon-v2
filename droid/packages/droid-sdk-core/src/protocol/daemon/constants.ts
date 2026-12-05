import { DaemonDroidMethod } from './schemas/enums';

import type { AutomationEntry } from './types';

/**
 * Placeholder identifier for local machine ID
 */
export const LOCAL_MACHINE_ID = 'local' as const;

/**
 * Most models whose inference provider the user's settings remember. Past
 * it, the daemon forgets the least recently chosen.
 */
export const MODEL_PROVIDER_CHOICES_MAX_ENTRIES = 100;
/** Longest model key (a registry or custom model id) a provider choice may name. */
export const MODEL_PROVIDER_CHOICE_KEY_MAX_LENGTH = 256;
/** Longest catalog row id a provider choice may store. */
export const MODEL_PROVIDER_CHOICE_ROW_ID_MAX_LENGTH = 512;

/** Maximum serialized approval-array size accepted by configuration batch publication. */
export const DAEMON_CONFIG_SYNC_MAX_BATCH_BYTES = 12 * 1024 * 1024;

/** Maximum first-turn configuration readiness wait, independent of session initialization. */
export const DAEMON_CONFIG_PULL_STARTUP_WAIT_MS = 60_000;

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
 * The first protocol version whose `LIST_AVAILABLE_SESSIONS` reads
 * `strictPage`. A caller must not send `strictPage.afterSessionId` to a
 * daemon below it: an older daemon would strip it and resume below the
 * cursor's instant, skipping the sessions at that instant it has not listed
 * yet.
 *
 * The protocol manifest check holds it to the `FACTORY_PROTOCOL_VERSION`
 * that first shipped `strictPage` (`protocolManifestFloors` in
 * `apps/scripts/src/protocol-manifest/constants.ts`).
 */
export const STRICT_SESSION_PAGING_PROTOCOL_VERSION = '1.398.0';

/**
 * The first protocol version whose daemon serves everything the SDK calls
 * on it: `LIST_TOOLS`, `GET_CONTEXT_STATS`, `LIST_SUBAGENT_SESSION_IDS`,
 * `OBSERVE_SESSION` with its `observed` notification marker, the `cwd`
 * filter of `LIST_AVAILABLE_SESSIONS`, and the `subagentsInheritSystemPrompt`
 * and `preloadToolIds` options of `INITIALIZE_SESSION`. The SDK refuses to
 * connect to a daemon below it. The methods would fail with
 * METHOD_NOT_FOUND, and an older daemon's schemas strip `cwd`,
 * `subagentsInheritSystemPrompt` and `preloadToolIds` without an error, so
 * it would list every directory's sessions, start Task subagents without the
 * session's system prompt, and start sessions with the tools to preload
 * deferred. What the SDK needs from the worker that serves a session is
 * `SDK_WORKER_PROTOCOL_VERSION`.
 *
 * The protocol manifest check holds it to the `FACTORY_PROTOCOL_VERSION`
 * that first shipped them (`protocolManifestFloors` in
 * `apps/scripts/src/protocol-manifest/constants.ts`). The SDK's refusal
 * names the droid release that first reports it, `minimumDroidVersion` in
 * `packages/droid-sdk-ext/package.json`, which the SDK's release gate holds
 * to that release.
 */
export const SDK_DAEMON_PROTOCOL_VERSION = '1.406.0';

/**
 * The protocol a worker must report to serve an SDK request: the first
 * whose `droid` names the session an approved spec ran in, as the
 * `newSessionId` of the `agent_turn_completed` that ends in the handoff,
 * reports how many assistant messages the turn saved as that event's
 * `turnAssistantMessageCount`, which the SDK reads as `turnCount`, and
 * honors `subagentsInheritSystemPrompt` and `preloadToolIds` on
 * `initialize_session`, which an older `droid` drops, so its Task subagents
 * start without the session's system prompt and the tools to preload stay
 * deferred. Every SDK request names it as the `minimumProtocolVersion`
 * of its attribution, and the daemon refuses the request when the session's
 * worker reports less. It moves only when the SDK needs something new from a
 * worker, not with `SDK_DAEMON_PROTOCOL_VERSION`, which also moves for
 * surfaces the daemon serves alone: a worker that reports this version
 * behind a newer daemon still serves `create` and `resume`.
 *
 * The protocol manifest check holds it to the `FACTORY_PROTOCOL_VERSION`
 * that first shipped those fields, as it holds `SDK_DAEMON_PROTOCOL_VERSION`.
 */
export const SDK_WORKER_PROTOCOL_VERSION = '1.406.0';

/**
 * The `type` of the message a daemon sends over an inherited IPC channel
 * once its transport accepts clients, whichever transport that is. An
 * IPC-only daemon reads the channel from then on: what its parent sends
 * earlier is lost.
 */
export const DAEMON_READY_MESSAGE_TYPE = 'factory.daemon.ready';

/**
 * How long a parent that starts a daemon on an IPC channel waits for its
 * ready message before it ends that daemon.
 */
export const DAEMON_READY_TIMEOUT_MS = 30_000;

/**
 * How long a stopping daemon holds the process exit for its teardown,
 * whether a signal or the loss of its parent's IPC channel stopped it. Worker
 * transports close within 5 s (SIGTERM after 2 s, SIGKILL 3 s later) and the
 * self-heal drain within 3 s; systemd waits 90 s after SIGTERM, and the CLI's
 * e2e harness 15 s.
 */
export const DAEMON_TEARDOWN_BUDGET_MS = 10_000;

/**
 * How long a daemon's updater retries a Windows file operation through
 * antivirus locks. Moving the running image aside during a binary swap
 * retries this long while the executable is still in place; placing the new
 * binary and restoring the old one after a failed placement do not wait.
 */
export const DAEMON_UPDATE_FILE_LOCK_RETRY_MS = 60_000;

/**
 * How long a stopping daemon holds its exit for an update install in
 * progress. Exiting mid-swap can leave no executable, so the wait outlasts
 * the longest swap, with headroom for the rest of the install.
 */
export const DAEMON_UPDATE_INSTALL_DRAIN_MS =
  DAEMON_UPDATE_FILE_LOCK_RETRY_MS + 10_000;

/**
 * How long a daemon whose start failed waits for its in-flight update before
 * it exits. Its supervisor restarts it on the same binary within seconds, and
 * the exit drain would cancel the download, so without the wait a start that
 * always fails never lets the update that could fix it land. A stop request,
 * or a service manager's start timeout, still ends the wait at once: its
 * drain cancels the download.
 */
export const DAEMON_FAILED_START_UPDATE_WAIT_MS = 120_000;

/**
 * Exit code of a `droid daemon` started with `--minimum-protocol` that did
 * not serve because its update run reported a verified release published at
 * its executable path, including one another process placed there. Its
 * parent starts it once more: that start runs whatever the path then holds
 * and is checked against the same minimum.
 */
export const DAEMON_EXIT_UPDATED = 75;

/**
 * The longest a daemon takes to exit once its parent closes its channel. A
 * start that failed first waits for its update, then drains: up to
 * {@link DAEMON_FAILED_START_UPDATE_WAIT_MS} for the update in flight, then up
 * to {@link DAEMON_UPDATE_INSTALL_DRAIN_MS} for an install still running, and
 * its teardown on top, all three summed in the worst case. A daemon whose
 * parent is gone before its start fails stops without the wait. A parent
 * that started a daemon waits this long after closing the channel before it
 * ends the daemon itself.
 */
export const DAEMON_EXIT_BUDGET_MS =
  DAEMON_TEARDOWN_BUDGET_MS +
  DAEMON_FAILED_START_UPDATE_WAIT_MS +
  DAEMON_UPDATE_INSTALL_DRAIN_MS;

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

/** Negotiated daemon-to-client payload encoding. */
export const DEFLATE_RAW_ENCODING = 'deflate-raw';

/**
 * Methods a client may put in `daemon.authenticate`'s `pipeline`. The daemon
 * answers any other pipelined method with a per-request error, so a client
 * newer than its daemon only loses the round trip it hoped to save.
 */
export const DAEMON_AUTHENTICATE_PIPELINE_METHODS: ReadonlySet<string> =
  new Set<DaemonDroidMethod>([
    DaemonDroidMethod.LIST_OPENED_SESSIONS,
    DaemonDroidMethod.LIST_AVAILABLE_SESSIONS,
    DaemonDroidMethod.GET_SESSION_MESSAGES,
    DaemonDroidMethod.GET_MESSAGE_BLOCKS,
    DaemonDroidMethod.LOAD_SESSION,
    DaemonDroidMethod.LOAD_SESSION_PAGE,
  ]);

/** Compressed payload prefix; JSON payloads never start with 0x01. */
export const COMPRESSED_PAYLOAD_TAG = 0x01;

/**
 * Heartbeat interval for E2B sandbox keep-alive (1 minute).
 * Allows for ~3 retries before 5 minute sandbox timeout.
 */
export const DAEMON_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * How often the daemon samples its disk, so how far the band it reports can
 * lag the disk. `statfs` is one cheap syscall, and a build writing at a few
 * hundred MB/s crosses the 2 GiB `full` reserve in about this long; the
 * heartbeat only publishes the latest reading, and a client polling
 * `daemon.disk_pressure` learns nothing by asking more often.
 */
export const DAEMON_DISK_SAMPLE_INTERVAL_MS = 10_000;

/**
 * How long a `daemon.reclaim_disk` request, answered only once its reclaim
 * pass ends, waits for the answer.
 */
export const DAEMON_DISK_RECLAIM_TIMEOUT_MS = 5 * 60_000;

/**
 * How long a loop on a Droid Computer runs before it expires on its own,
 * counted from its creation or the user's last change to it. A Computer wakes
 * for every loop boundary, so a forgotten loop would otherwise keep it running
 * and billing until someone finds it. A standing automation is not bounded:
 * it runs until its automation is cancelled. The wake alarm a daemon reports
 * is a boundary set after that last change, so the loop behind an alarm is
 * certainly expired once the alarm is this long overdue.
 */
export const COMPUTER_LOOP_LIFETIME_DAYS = 7;
export const COMPUTER_LOOP_LIFETIME_MS =
  COMPUTER_LOOP_LIFETIME_DAYS * 24 * 60 * 60 * 1000;

/**
 * The most times a goal may continue its session. A goal's budget is what
 * ends it when the agent never cancels it, so every goal has one and none
 * may exceed this.
 */
export const SESSION_GOAL_MAX_CONTINUATIONS = 50;

/**
 * Starts the id of every session goal. Every timer id a daemon makes is
 * eight hex digits, so no goal's id is ever a timer's, and what cancels a
 * loop by id tells from the id alone which of the two requests to send.
 */
export const SESSION_GOAL_ID_PREFIX = 'goal-';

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

/**
 * The longest a daemon spends putting another session's code in a clone
 * before it starts the session copied with that code. A daemon sending such
 * a copy waits this long on top of a normal start for the last piece.
 */
export const SESSION_CODE_SETUP_TIMEOUT_MS = 6 * 60_000;

/** Largest workspace file `daemon.get_workspace_file_content` reads for a preview. */
export const DAEMON_WORKSPACE_FILE_READ_MAX_BYTES = 15 * 1024 * 1024;

/** Largest page a `daemon.get_session_messages` request may ask for. */
export const DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE = 100;

/** Most directories one `daemon.get_checkout_metadata` request may name. */
export const DAEMON_CHECKOUT_METADATA_DIRECTORIES_MAX = 100;
/** Longest directory path a `daemon.get_checkout_metadata` request may name. */
export const DAEMON_CHECKOUT_METADATA_PATH_MAX_LENGTH = 4096;

/** Most lookups one `daemon.resolve_pull_request_statuses` request may carry. */
export const DAEMON_PULL_REQUEST_LOOKUPS_MAX = 20;

/** Provider request bound for `daemon.test_custom_model` when the caller sets none. */
export const DAEMON_TEST_CUSTOM_MODEL_DEFAULT_TIMEOUT_MS = 30_000;
/** Largest provider request bound a `daemon.test_custom_model` caller may set. */
export const DAEMON_TEST_CUSTOM_MODEL_MAX_TIMEOUT_MS = 120_000;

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
