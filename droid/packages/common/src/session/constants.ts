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

export const SESSION_PLACEHOLDER_TITLE = 'New Session';

/**
 * `/sessions/<segment>` paths that are pages of their own rather than a
 * session detail route, so path parsers must not read them as session IDs.
 */
export const RESERVED_SESSION_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  'new',
  'all',
]);

export const GENERATING_TITLE_PLACEHOLDER = 'Generating title…';

export const READINESS_REMEDIATION_PLATFORM = 'readiness-remediation' as const;

export const TOOL_RESULT_PENDING_MARKER = '__TOOL_RESULT_PENDING__';

export const TOOL_RESULT_ERROR_PREFIX = 'Error:';

export const TOOL_RESULT_CANCELLED_PREFIX = 'Tool cancelled:';

export const TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT =
  'Tool execution cancelled by user';

export const TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT =
  'Tool execution was interrupted';

export const REQUEST_INTERRUPTED_BY_USER_RESULT_TEXT =
  'Request interrupted by user';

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

export const BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT = 10;

export const BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS = 1_000;

export const BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS = 4_000;
