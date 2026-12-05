/** Fingerprint kind: SHA-256 over the ordered message keys of the rebuilt history. */
export const CODEX_FINGERPRINT_KIND = 'message_keys_sha256';

/** `sourceStore` of every Codex session: the rollout files. */
export const CODEX_SOURCE_STORE = 'codex_rollout';

/** The folder Codex keeps by default, below the home folder. */
export const CODEX_DEFAULT_HOME_NAME = '.codex';

/** The variable that moves Codex's home. */
export const CODEX_HOME_ENV_VAR = 'CODEX_HOME';

export const CODEX_SESSION_INDEX_FILE = 'session_index.jsonl';

export const CODEX_IMPORT_LIST_FILE = 'external_agent_session_imports.json';

/** A thread with a journal here is being rewritten by Codex. */
export const CODEX_MIGRATION_FOLDER = 'rollout-migrations';

export const CODEX_MIGRATION_JOURNAL_SUFFIX = '.pending';

/** Turn ids of turns Codex's importer copied from another tool. */
export const CODEX_COPIED_TURN_PREFIX = 'external-import-turn-';

/** The agent message Codex's importer writes once, after the copied turns. */
export const CODEX_COPY_MARKER = '<EXTERNAL SESSION IMPORTED>';

/** The wrapper the IDE extension puts before the user's own words. */
export const CODEX_REQUEST_WRAPPER = '## My request for Codex:';

/** At most this many files in one `history_base` chain. */
export const CODEX_MAX_HISTORY_CHAIN = 64;

/** How far the list reads for the first user message, as Codex's own list does. */
export const CODEX_LIST_HEAD_RECORDS = 210;

/** A turn still open whose last line is younger than this is in progress. */
export const CODEX_IN_PROGRESS_WINDOW_MS = 10 * 60 * 1000;

/** Titles are cut to this many characters. */
export const CODEX_TITLE_MAX_CHARS = 1000;

/** Characters of the first user message kept for the list. */
export const CODEX_FIRST_PROMPT_CHARS = 500;

/** Title when nothing else gives one; the date follows. */
export const CODEX_FALLBACK_TITLE_PREFIX = 'Codex session, ';

/** Title of a first user message that holds only images, as in Codex. */
export const CODEX_IMAGE_ONLY_TITLE = '[Image]';

/** Title of a first user message that holds only audio, which is not imported. */
export const CODEX_AUDIO_ONLY_TITLE = '[Audio]';

/** The import ledger and the thread index are small; anything larger is not one Codex wrote. */
export const CODEX_SIDE_FILE_MAX_BYTES = 64 * 1024 * 1024;

/** Output chunk of the zstd decoder; the default 16 KiB is about twice as slow. */
export const CODEX_ZSTD_CHUNK_BYTES = 64 * 1024;

/**
 * Blocks of a zstd frame given to the decoder in one write. A block decodes to
 * at most 128 KiB, so this bounds the output a write holds before it is read.
 */
export const CODEX_ZSTD_BLOCKS_PER_WRITE = 8;

/** `originator` values of SDK runs through the app server (classification row 11). */
export const CODEX_SDK_ORIGINATORS: ReadonlySet<string> = new Set([
  'codex_python_sdk',
  'codex-app-server-sdk',
]);

/** `source.custom` values of interactive clients (classification row 12). */
export const CODEX_INTERACTIVE_CUSTOM_SOURCES: ReadonlySet<string> = new Set([
  'atlas',
  'chatgpt',
]);

/** `source.subagent` values of internal helper threads (classification row 4). */
export const CODEX_INTERNAL_SUBAGENTS: ReadonlySet<string> = new Set([
  'compact',
  'memory_consolidation',
]);

/**
 * Event types that only repeat what the model items hold, or carry nothing
 * to import. Any other event type is counted as unknown.
 */
export const CODEX_IGNORED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent_message',
  'agent_message_delta',
  'agent_reasoning',
  'agent_reasoning_delta',
  'agent_reasoning_raw_content',
  'agent_reasoning_raw_content_delta',
  'agent_reasoning_section_break',
  'token_count',
  'context_compacted',
  'entered_review_mode',
  'exited_review_mode',
  'thread_settings_applied',
  'item_started',
  'item_completed',
  'turn_diff',
  'exec_command_begin',
  'exec_command_output_delta',
  'exec_command_end',
  'exec_approval_request',
  'apply_patch_approval_request',
  'patch_apply_begin',
  'patch_apply_end',
  'mcp_tool_call_begin',
  'mcp_tool_call_end',
  'mcp_list_tools_response',
  'web_search_begin',
  'web_search_end',
  'view_image_tool_call',
  'image_generation_begin',
  'image_generation_end',
  'background_event',
  'stream_error',
  'error',
  'warning',
  'plan_update',
  'session_configured',
  'shutdown_complete',
  'undo_started',
  'undo_completed',
  'list_custom_prompts_response',
  'get_history_entry_response',
  'user_message_delta',
  'raw_response_item',
  'deprecation_notice',
  'collab_agent_spawn_begin',
  'collab_agent_spawn_end',
  'collab_agent_interaction_begin',
  'collab_agent_interaction_end',
  'collab_waiting_begin',
  'collab_waiting_end',
]);

/** Model item types that are not conversation: snapshots, tool lists, compaction state. */
export const CODEX_IGNORED_RESPONSE_ITEM_TYPES: ReadonlySet<string> = new Set([
  'ghost_snapshot',
  'additional_tools',
  'compaction',
  'compaction_summary',
  'context_compaction',
]);

/** Top-level line types that carry nothing to import. */
export const CODEX_IGNORED_LINE_TYPES: ReadonlySet<string> = new Set([
  'world_state',
  'token_usage_record',
]);

/**
 * Claude Code wrapper blocks removed, with their content, before the title,
 * the first-message hash and the `empty` test of a copy; the copy's own text
 * keeps them.
 */
export const CODEX_COPY_CLAUDE_CODE_TAGS: readonly string[] = [
  'system-reminder',
  'ide_opened_file',
  'ide_selection',
  'ide_diagnostics',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'user-prompt-submit-hook',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
];
