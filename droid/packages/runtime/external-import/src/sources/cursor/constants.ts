/** Moves `projects/` (and nothing else Cursor's importer reads). */
export const CURSOR_DATA_DIR_ENV = 'CURSOR_DATA_DIR';

export const CURSOR_CONFIG_DIR_ENV = 'CURSOR_CONFIG_DIR';

export const XDG_CONFIG_HOME_ENV = 'XDG_CONFIG_HOME';

/** `sourceStore` of every session read from a transcript in the first release. */
export const CURSOR_SOURCE_STORE = 'cursor_transcript';

/** Fingerprint kind: SHA-256 over the message lines as stored, joined by `\n`. */
export const CURSOR_FINGERPRINT_KIND = 'transcript_lines_sha256';

/** A file modified this recently is flagged in progress, and a file that no longer continues its import is busy. */
export const CURSOR_BUSY_WINDOW_MS = 2 * 60 * 1000;

/** Wait before the one re-read of a file that changed during its read. */
export const CURSOR_REREAD_DELAY_MS = 1000;

/** At most this many existence tests per project folder name (Codex's bound). */
export const CURSOR_PROBE_LIMIT = 128;

/** Separators tried between the parts of a project folder name, besides `/`. */
export const CURSOR_PROBE_SEPARATORS: readonly string[] = [
  '-',
  '_',
  '.',
  ' ',
  '--',
  '..',
  '__',
  '+',
  '@',
  '&',
];

/** Prompts shorter than this are not compared, so unrelated chats with the same short start do not match. */
export const CURSOR_MIN_DELEGATED_PROMPT_CHARS = 20;

/** Tool names that delegate to a subagent, whatever their input. */
export const CURSOR_DELEGATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Task',
  'Agent',
  'Subagent',
  'mcp_task',
]);

/** Project folder names that are not folders: a window with no folder. */
export const CURSOR_NO_FOLDER_PROJECT_NAMES: ReadonlySet<string> = new Set([
  'empty-window',
]);

/** Prefixes of downloaded cloud agent transcript stems. */
export const CURSOR_CLOUD_STEM_PREFIXES: readonly string[] = ['bc-', 'bc_'];

/** Prefix of subagents the editor's Task tool starts. */
export const CURSOR_TASK_STEM_PREFIX = 'task-';

/**
 * Blocks removed from user text. Cursor's writer already drops the first 24;
 * older or other writers may not, and `cursor_commands` is left by the writer.
 */
export const CURSOR_INJECTED_TAGS: readonly string[] = [
  'user_info',
  'project_layout',
  'rules',
  'always_applied_workspace_rules',
  'agent_requestable_workspace_rules',
  'user_rules',
  'agent_skills',
  'available_skills',
  'cloud_instructions',
  'cloud_task_instructions',
  'open_and_recently_viewed_files',
  'system_reminder',
  'system-reminder',
  'instructions_update',
  'mcp_instructions',
  'mcp_file_system',
  'mcp_file_system_servers',
  'git_status',
  'agent_transcripts',
  'cursor_rules_context',
  'attached_files',
  'system_notification',
  'task_notification',
  'agent_notification',
  'cursor_commands',
  'side_chat_boundary',
];

/** The injected block that starts a side chat when it comes before the user's text. */
export const CURSOR_SIDE_CHAT_BOUNDARY_TAG_NAME = 'side_chat_boundary';

/** Placed before a delegation result taken from the subagent's transcript. */
export const CURSOR_TASK_RESULT_PREFIX = "From the subagent's transcript:";

/** Title when neither `meta.json` nor a user message gives one; the date follows. */
export const CURSOR_FALLBACK_TITLE_PREFIX = 'Cursor session, ';

/** Characters of the first user message kept for the list. */
export const CURSOR_FIRST_PROMPT_CHARS = 500;

/** `meta.json` is small; anything larger is not one Cursor wrote. */
export const CURSOR_META_MAX_BYTES = 64 * 1024;

/** `.workspace-trusted` is small too. */
export const CURSOR_TRUST_FILE_MAX_BYTES = 16 * 1024;
