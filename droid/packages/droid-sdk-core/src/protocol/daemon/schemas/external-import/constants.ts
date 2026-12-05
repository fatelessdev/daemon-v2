import { ExternalImportJobState, ExternalImportSource } from './enums';

export const EXTERNAL_IMPORT_FINAL_JOB_STATES: ReadonlySet<ExternalImportJobState> =
  new Set([
    ExternalImportJobState.Completed,
    ExternalImportJobState.Cancelled,
    ExternalImportJobState.Failed,
    ExternalImportJobState.Interrupted,
  ]);

/** Most sessions one `start` may name. */
export const EXTERNAL_IMPORT_RUN_LIMIT = 1000;

/** Largest page `list_items` and `get` return. */
export const EXTERNAL_IMPORT_MAX_PAGE_SIZE = 200;

/** Page size `list_items` uses when the request names none. */
export const EXTERNAL_IMPORT_DEFAULT_PAGE_SIZE = 100;

/** How each source tool is named in text shown to users and to the model. */
export const EXTERNAL_IMPORT_SOURCE_DISPLAY_NAMES: Readonly<
  Record<ExternalImportSource, string>
> = {
  [ExternalImportSource.ClaudeCode]: 'Claude Code',
  [ExternalImportSource.Codex]: 'Codex',
  [ExternalImportSource.Cursor]: 'Cursor',
};

/**
 * The prefix of every tool name an imported session stores, by source, so
 * clients can tell an imported tool call and show the source's own name.
 */
export const EXTERNAL_IMPORT_TOOL_NAME_PREFIXES: Readonly<
  Record<ExternalImportSource, string>
> = {
  [ExternalImportSource.ClaudeCode]: 'cc__',
  [ExternalImportSource.Codex]: 'codex__',
  [ExternalImportSource.Cursor]: 'cursor__',
};
