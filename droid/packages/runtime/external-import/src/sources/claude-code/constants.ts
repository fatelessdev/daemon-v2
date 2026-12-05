/** Claude Code's own override of its config folder. */
export const CLAUDE_CONFIG_DIR_ENV_VAR = 'CLAUDE_CONFIG_DIR';

/** The head and the tail the list-time read takes from a large file. */
export const LEVEL1_PART_BYTES = 64 * 1024;

/** A file up to this size is read whole at list time. */
export const LEVEL1_WHOLE_FILE_BYTES = 2 * LEVEL1_PART_BYTES;

/** A file modified this recently counts as still being written. */
export const RECENT_WRITE_MS = 10 * 60 * 1000;

export const MAX_TITLE_CHARS = 1000;

export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** Registry and manifest files are small; anything larger is not read. */
export const MAX_SIDE_FILE_BYTES = 256 * 1024;

/** How long one read of the process registry is reused. */
export const REGISTRY_CACHE_MS = 5_000;

export const PLACEHOLDER_TITLE_PREFIX = 'Claude Code session, ';

export const CHAIN_ROW_TYPES: ReadonlySet<string> = new Set([
  'user',
  'assistant',
  'system',
  'attachment',
  'progress',
]);

/** Request logs: removed as soon as they are parsed. */
export const REQUEST_LOG_ROW_TYPES: ReadonlySet<string> = new Set([
  'api-request',
  'api-request-shape',
  'api-request-blob',
]);

/** Metadata rows the adapter knows; any other type is counted. */
export const KNOWN_METADATA_ROW_TYPES: ReadonlySet<string> = new Set([
  'summary',
  'custom-title',
  'ai-title',
  'last-prompt',
  'relocated',
  'worktree-state',
  'continued-in',
  'teleported-from',
  'ended-by-model',
  'atis-latch',
  'queue-operation',
  'cost-state',
  'file-history-snapshot',
  'file-history-delta',
  'content-replacement',
  'attribution-snapshot',
  'mode',
  'permission-mode',
  'agent-name',
  'agent-color',
  'agent-setting',
  'tag',
  'pr-link',
  'started',
  'result',
]);

/** First-row values that put a session in the automated group. */
export const AUTOMATED_ENTRYPOINTS: ReadonlySet<string> = new Set([
  'sdk-cli',
  'sdk-ts',
  'sdk-py',
]);
export const AUTOMATED_SESSION_KINDS: ReadonlySet<string> = new Set([
  'daemon',
  'daemon-worker',
]);
export const AUTOMATED_PROMPT_SOURCES: ReadonlySet<string> = new Set(['sdk']);

/** Kept as user messages, never used as a title. */
export const INTERRUPT_TEXTS: ReadonlySet<string> = new Set([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
]);

/** Name parts of housekeeping files, tested as substrings of the whole name. */
export const HOUSEKEEPING_NAME_PARTS: readonly string[] = [
  '.orphaned-',
  '.superseded-',
  '.tmp.',
  '.compact.tmp.',
];

export const INLINE_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);
