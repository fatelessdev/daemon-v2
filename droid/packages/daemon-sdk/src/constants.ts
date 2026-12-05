import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';

import type { WebSocketConnectionConfig } from './types';

export const IPC_DAEMON_URL = 'ipc://daemon' as const;

/** Initialization and resume can wait up to 60s for SessionStart hooks. */
export const SESSION_REQUEST_TIMEOUT = 120_000;

/**
 * A session check or send waits on a read of the repository, several git
 * commands the daemon gives two minutes each.
 */
export const SESSION_SEND_REQUEST_TIMEOUT = 240_000;

/**
 * The first daemon protocol version whose `update_session_defaults` accepts
 * `modelId: null`, which clears the default model. Older daemons reject it.
 */
export const CLEAR_DEFAULT_MODEL_PROTOCOL_VERSION = '1.371.0';

/** The first daemon protocol version that can cancel a session search. */
export const SEARCH_SESSIONS_CANCEL_PROTOCOL_VERSION = '1.259.0';

/**
 * The first daemon protocol version that forwards and honors
 * `oauth.skipOfflineAccessConsentPrompt` for MCP servers. Older daemons strip
 * it, so the forced consent prompt would still be sent.
 */
export const MCP_OAUTH_SKIP_CONSENT_PROMPT_PROTOCOL_VERSION = '1.370.0';

/**
 * The first daemon protocol version that honors `subagentsInheritSystemPrompt`
 * on `initialize_session`. Older daemons strip the unknown field and start
 * sessions whose Task children still omit a replacement system prompt.
 */
export const SUBAGENTS_INHERIT_SYSTEM_PROMPT_PROTOCOL_VERSION = '1.399.0';

/**
 * The first daemon protocol version that lists one skill by name
 * (`list_skills` `skillName`). Older daemons drop the name and list every
 * skill.
 */
export const LIST_SKILLS_BY_NAME_PROTOCOL_VERSION = '1.311.0';

/**
 * The first daemon protocol version that checks and sends a session to another
 * daemon (`check_session_copy`, `send_session`) and imports one
 * (`import_session`).
 */
export const SESSION_TRANSFER_PROTOCOL_VERSION = '1.309.0';

/**
 * The first daemon protocol version whose `send_session` can send a summary
 * instead of the transcript (`history: 'summary'`). An older daemon drops
 * the field and sends the whole transcript.
 */
export const SESSION_SUMMARY_TRANSFER_PROTOCOL_VERSION = '1.317.0';

/**
 * The first daemon protocol version that lets a shared orchestrator's owner
 * change its model and effort. An older daemon refuses every member's change
 * on an orchestrator, the owner's included.
 */
export const SHARED_ORCHESTRATOR_OWNER_MODEL_PROTOCOL_VERSION = '1.356.0';

/**
 * The first daemon protocol version that lets a shared session's owner
 * change its autonomy level. An older daemon refuses every member's change,
 * the owner's included. `dev` builds accept it from 1.364.0, but the 1.17.2
 * hotfix reports 1.365.0 without it, so the gate starts at 1.366.0.
 */
export const SHARED_SESSION_OWNER_AUTONOMY_PROTOCOL_VERSION = '1.366.0';

/**
 * The first daemon protocol version that lets a creator or collaborator of a
 * workstream run as an agent profile change its machines. An older daemon
 * refuses every member's machine edit.
 */
export const SHARED_SESSION_MEMBER_MACHINE_EDITS_PROTOCOL_VERSION = '1.379.0';

/**
 * The first daemon protocol version that holds a shared session's viewer to
 * reading it. The backend verifies a viewer's grant only for a daemon that
 * declares it does, so a viewer cannot connect to an older one at all.
 */
export const SHARED_SESSION_VIEWER_PROTOCOL_VERSION = '1.380.0';

/**
 * The first daemon protocol version that serves `daemon.get_transcript_media`,
 * the read a shared session's members use for media its transcript embeds.
 */
export const TRANSCRIPT_MEDIA_PROTOCOL_VERSION = '1.388.0';

/**
 * The first daemon protocol version whose Stop reports exactly what its drain
 * took (`drainedRequestIds`), before its interrupt response.
 */
export const STOP_DRAIN_PROTOCOL_VERSION = '1.292.0';

/**
 * Bound on how long a failed connection step waits for the close event of a
 * socket the peer is already closing. A browser fires that event only once
 * the server drops the connection, normally within one round trip.
 */
export const PEER_CLOSE_GRACE_MS = 2_000;

/** How long a client waits for the relay to answer its authentication. */
export const RELAY_AUTH_TIMEOUT_MS = 10_000;

/**
 * How long the relay may hold a client that dials while its computer wakes
 * (see `WebSocketDaemonTransport.preconnect`), until the daemon attaches. The
 * relay caps it at the same value; a wake that outlasts it ends the hold as
 * offline, and the connect dials afresh.
 */
export const COMPUTER_WAKE_RELAY_HOLD_MS = 15_000;

/**
 * Headroom around {@link COMPUTER_WAKE_RELAY_HOLD_MS}. Once less than this is
 * left of the hold, connect() drops a dial the relay has not admitted and
 * dials afresh. One it adopts may wait this long past the hold, and at least
 * {@link RELAY_AUTH_TIMEOUT_MS} from adoption, for the relay to admit it.
 */
export const RELAY_PREDIAL_HOLD_MARGIN_MS = 2_000;

/**
 * Default config for the initial WebSocket connect() call.
 * These control retries when the first connection attempt fails.
 *
 * Note: The frontend (DaemonSessionController) disables these retries
 * (maxConnectRetries: 0) and instead uses its own higher-level reconnection
 * strategy (reconnectInitialDelayMs, reconnectMaxDelayMs, etc.) to handle
 * dropped connections. The backend uses these defaults directly since it
 * creates short-lived clients without a reconnection layer.
 */
export const DEFAULT_WEBSOCKET_CONFIG: WebSocketConnectionConfig = {
  maxConnectRetries: 5,
  initialRetryDelayMs: 500,
  maxRetryDelayMs: 5000,
  connectionTimeoutMs: 5000,
};

/**
 * Per-machine-type WebSocket config overrides.
 * Merged on top of DEFAULT_WEBSOCKET_CONFIG.
 */
export const MACHINE_TYPE_WEBSOCKET_OVERRIDES: Record<
  MachineType,
  Partial<WebSocketConnectionConfig>
> = {
  [MachineType.Local]: {},
  [MachineType.Ephemeral]: {},
  [MachineType.Computer]: {
    connectionTimeoutMs: 45_000,
    maxConnectRetries: 10,
    initialRetryDelayMs: 2_000,
    maxRetryDelayMs: 10_000,
  },
};

/**
 * Retry budget for managed Droid Computer connect+authenticate when the
 * sandbox is being woken from hibernation. Sized so that the relay has
 * time to observe the daemon re-registering after E2B resumes the
 * paused sandbox: roughly 60s at the fixed 2s poll interval. The
 * default budget (~22s) is too tight for cold resumes, which is why
 * a freshly-resumed managed computer can surface as
 * `RelayConnectionError(ComputerOffline)` even though the sandbox is
 * coming back online.
 */
export const MANAGED_COMPUTER_MAX_RETRIES = 30;

/**
 * Retry budget for Slack auto-run flows.
 *
 * Slack auto-run creates a fresh E2B sandbox per session. From sandbox
 * creation to daemon readiness we've observed gaps of up to ~2 minutes in
 * production (E2B cold start + CLI bootstrap + daemon.start()), so the
 * `MANAGED_COMPUTER_MAX_RETRIES` budget (~60s) is not enough — callers get
 * `Auto-run failed: Could not connect to session daemon.` even though the
 * sandbox is still coming up.
 *
 * 90 retries * 2s poll interval ≈ 180s (3 min) connect+auth budget,
 * giving plenty of headroom for the observed startup latency plus jitter
 * while still bounding failure surfacing for Slack users.
 */
export const SLACK_DELEGATION_MAX_RETRIES = 90;

/**
 * Retry budget for scheduled automation dispatch connecting to a managed
 * Droid Computer.
 *
 * Managed computers auto-hibernate when idle, so most scheduled dispatches
 * connect into a cold resume, and the `MANAGED_COMPUTER_MAX_RETRIES` budget
 * measurably censors the slow tail of legitimate cold starts into
 * `session_creation_failed` (production measurements in AUT-2020). Matches
 * the Slack auto-run budget, which was sized for the same E2B cold start +
 * CLI bootstrap + daemon.start() sequence, but stays a separate constant so
 * the two callers can diverge. The dispatch connect runs in its own
 * workflow step (after the resume step), so this budget must keep a single
 * step's worst case inside the backend's fluid-function duration ceiling.
 */
export const AUTOMATION_DISPATCH_MAX_RETRIES = 90;

/**
 * Backstop for a computer connect intent that never reaches Ready and whose
 * dials never settle. The client has no wall-clock connect deadline (its poll
 * budget is counted per dial, and intents span dials). It is set well past the
 * server's 5-minute OpenCompute resume and daemon-ready budgets so a dial the
 * server fails at its budget closes the intent with the real reason first,
 * and slow but successful cold starts still count as successes.
 */
export const COMPUTER_CONNECT_INTENT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * SLI failureReason for a connect setup replaced by a newer setup on the same
 * machine (force-fresh or identity/configuration replacement). Shared between
 * the SLI producer and the intent tracker so superseded dials are never
 * classified as intent failures.
 */
export const SUPERSEDED_FAILURE_REASON = 'superseded';
