import { MachineConnectionType } from './enums';

/** Hosted execution is historical web-use evidence, including retired workspaces. */
export const HOSTED_SESSION_CONNECTION_TYPES: readonly MachineConnectionType[] =
  [
    MachineConnectionType.Workspace,
    MachineConnectionType.Computer,
    MachineConnectionType.WorkspaceLegacy,
  ];

/** Only explicit local types prove non-hosted use; missing/future types do not. */
export const NON_HOSTED_SESSION_CONNECTION_TYPES: readonly MachineConnectionType[] =
  [MachineConnectionType.TUI, MachineConnectionType.Bridge];

export const ROOT_MESSAGE_ID = 'root';

/** Shared bound for persisted message IDs and references across sync and usage. */
export const MESSAGE_ID_MAX_LENGTH = 256;

/** Raise after all readers and replication workers deploy the 256-character bound. */
export const MESSAGE_ID_WRITE_MAX_LENGTH = 128;

/**
 * Prefix of the stable message/turn id under which a background Task
 * completion is delivered into the parent session. Shared so the backend can
 * recognize the turn a completion woke without the CLI having to signal it.
 */
export const TASK_COMPLETION_TURN_MESSAGE_ID_PREFIX = 'task-completion:';

/**
 * Shared base prefix of Script terminal delivery ids. A single run's id
 * continues with `:` and a batch's with `-batch:`; to match exactly those
 * two shapes, use `isScriptCompletionTurnMessageId` from `@factory/utils/session`.
 */
export const SCRIPT_DELIVERY_ID_PREFIX = 'script-completion';

/** Every background Execute completion turn id starts with this. */
export const BACKGROUND_EXECUTE_COMPLETION_TURN_ID_PREFIX =
  'execute-completion:';

/**
 * Starts the message id of the turn that wakes an orchestrator for agent
 * messages deferred past their deadline; the oldest one's id follows, so a
 * repeated check for the same messages admits the same turn.
 */
export const WORKSTREAM_WAKE_DEADLINE_MESSAGE_ID_PREFIX =
  'workstream-wake-deadline:';

/**
 * Prefix of the user-only notice persisted where a compaction happened. The id
 * carries the compacted token count so renderers label the boundary without
 * reading the notice text, which older clients show or drop as before.
 */
export const COMPACTION_NOTICE_MESSAGE_ID_PREFIX =
  '__internal__system-notice__compaction:';

/**
 * Prefix of every message row the external import writes. Statistics, rewind
 * and compaction recognise imported rows by it, also in forks and rewind
 * children, and also after the import gate is switched off.
 */
export const IMPORTED_MESSAGE_ID_PREFIX = 'imp-';

/**
 * Lower-case base32 characters after {@link IMPORTED_MESSAGE_ID_PREFIX} (and
 * after `rec-` for the import's record): the import writes exactly this many,
 * so an id a native client picked with the prefix is not taken for one.
 */
export const IMPORTED_MESSAGE_ID_HASH_CHARS = 26;

export const SESSION_PLACEHOLDER_TITLE = 'New Session';

/**
 * Folder in a workstream's shared space that holds its setup notes, one
 * document per note; the workstream's agents are told to read them before
 * they start.
 */
export const SETUP_NOTES_DIRECTORY = 'setup-notes';

/**
 * How many `callingSessionId` links a walk up a session's ancestors follows,
 * in Prem's SQL and the backend's Firestore reads alike. Workstreams nest an
 * agent and a few levels of subagents under the orchestrator; the bound keeps
 * a pathological chain from being walked to its root for every row a read
 * checks, and also ends a cyclic one.
 */
export const CALLING_SESSION_WALK_MAX_DEPTH = 16;

/**
 * `/sessions/<segment>` paths that are pages of their own rather than a
 * session detail route, so path parsers must not read them as session IDs.
 */
export const RESERVED_SESSION_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  'new',
  'all',
]);

/**
 * The search parameter of a session's page that names the thread open over
 * its chat. Not `thread`: beside `doc`, the page reads that one as a comment
 * thread of the document, and follows it to the document.
 */
export const SESSION_CHAT_THREAD_SEARCH_PARAM = 'chatThread';

export const GENERATING_TITLE_PLACEHOLDER = 'Generating title…';

export const READINESS_REMEDIATION_PLATFORM = 'readiness-remediation' as const;

export const TOOL_RESULT_PENDING_MARKER = '__TOOL_RESULT_PENDING__';

export const TOOL_RESULT_ERROR_PREFIX = 'Error:';

export const TOOL_RESULT_CANCELLED_PREFIX = 'Tool cancelled:';

export const TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT =
  'Tool execution cancelled by user';

export const TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT =
  'Tool execution was interrupted';

/** What a request answers a call with when its history holds no result. */
export const TOOL_EXECUTION_CANCELLED_RESULT_TEXT =
  'Tool execution was cancelled';

/** What a call waiting for permission is settled with when its batch is cancelled. */
export const TOOL_EXECUTION_BATCH_CANCELLED_RESULT_TEXT =
  'Tool execution cancelled: Batch cancelled';

/** The same settlement as non-interactive runs stored it before every run stored the constant above. */
export const TOOL_EXECUTION_BATCH_CANCELLED_NON_INTERACTIVE_RESULT_TEXT =
  'tool execution cancelled: Batch cancelled';

export const REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT =
  'Request interrupted by user';

export const REQUEST_INTERRUPTED_BY_SHUTDOWN_RESULT_TEXT =
  'Request interrupted because the process hosting this session shut down';

/** The shortest query the cloud index, which matches by trigram, accepts. */
export const MIN_SESSION_SEARCH_QUERY_LENGTH = 3;

/**
 * The bounds every session-search boundary applies: this device's index, the
 * cloud index and the clients that call them, so no side rejects or widens
 * what the other accepts.
 */
export const MAX_SESSION_SEARCH_QUERY_LENGTH = 500;
export const MAX_SESSION_SEARCH_SESSIONS = 100;
export const MAX_SESSION_SEARCH_HITS_PER_SESSION = 20;
export const MAX_SESSION_SEARCH_CONTEXT_CHARS = 1000;
/** Sessions a search returns when the caller names no limit. */
export const DEFAULT_SESSION_SEARCH_SESSIONS = 20;
/** Hits per session a search returns when the caller names none. */
export const DEFAULT_SESSION_SEARCH_HITS_PER_SESSION = 3;
/** Characters of context on each side of a snippet's match. */
export const DEFAULT_SESSION_SEARCH_CONTEXT_CHARS = 80;

/**
 * `btw-fork` tag metadata key carrying earlier side-chat exchanges as a JSON
 * array. Tag metadata values are strings, so the array is serialized.
 */
export const BTW_FORK_PRIOR_EXCHANGES_METADATA_KEY = 'priorExchanges';

/**
 * `btw-fork` tag metadata key naming the side chat a fork answered for, so a
 * client restoring the forks can group them back into their side chats.
 */
export const BTW_FORK_SIDE_CHAT_ID_METADATA_KEY = 'sideChatId';

/**
 * `btw-fork` tag metadata key naming the shared session a member's side chat
 * forked. Only the daemon writes it, from the member's verified grant.
 */
export const BTW_FORK_SHARED_SESSION_ID_METADATA_KEY = 'sharedSessionId';

/**
 * `btw-fork` tag metadata key naming the shared-session member who started
 * the side chat. Only the daemon writes it, from the member's verified grant.
 */
export const BTW_FORK_MEMBER_USER_ID_METADATA_KEY = 'memberUserId';

export const BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT = 10;

export const BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS = 1_000;

export const BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS = 4_000;

/**
 * `reason` in the `data` of the JSON-RPC error a daemon answers a session
 * start with when it is at its session limit.
 */
export const DAEMON_SESSION_LIMIT_REASON = 'daemon_session_limit';

/** How the message of that refusal starts. */
export const DAEMON_SESSION_LIMIT_MESSAGE = 'Session limit reached';

/**
 * Every way that message has started, current first: a daemon keeps sending
 * the wording it was released with. An automation dispatch answers with the
 * message alone, so the backend recognizes the refusal there by these.
 * Rewording the message adds its old text here instead of dropping it.
 */
export const DAEMON_SESSION_LIMIT_MESSAGES = [
  DAEMON_SESSION_LIMIT_MESSAGE,
  'Daemon session limit reached',
] as const;
/**
 * `reason` in the `data` of the JSON-RPC error that refuses a session
 * another process on this machine hosts.
 */
export const DAEMON_SESSION_IN_USE_REASON = 'session_in_use';
