import type { ExecCommandOptions } from '@/commands/types';

/**
 * How long exec's shutdown waits for the files of the worktree it removed
 * to be deleted before it says where they are. Also what its removal hook
 * declares to the shutdown chain, whose own timeout would otherwise end the
 * wait first and fail a run that finished.
 */
export const EXEC_WORKTREE_DELETION_WAIT_MS = 30_000;

/**
 * Exec flags that have no effect under `--input-format stream-jsonrpc`, where
 * the JSON-RPC client configures each session through its own requests. They
 * are still validated, so a malformed value fails before the server starts.
 * Help lists these flags, and exec warns about any that are set when the
 * JSON-RPC server starts.
 */
export const STREAM_JSONRPC_IGNORED_FLAGS: readonly {
  flag: string;
  isSet: (options: ExecCommandOptions) => boolean;
  /** Warned about when set, but left out of help with the flag itself. */
  hiddenFromHelp?: boolean;
}[] = [
  { flag: '-m/--model', isSet: (options) => options.model !== undefined },
  { flag: '--auto', isSet: (options) => options.auto !== undefined },
  {
    flag: '-r/--reasoning-effort',
    isSet: (options) => options.reasoningEffort !== undefined,
  },
  {
    flag: '--disable-builtin-skills',
    isSet: (options) => options.disableBuiltinSkills === true,
  },
  { flag: '--use-spec', isSet: (options) => options.useSpec === true },
  { flag: '--spec-model', isSet: (options) => options.specModel !== undefined },
  {
    flag: '--spec-reasoning-effort',
    isSet: (options) => options.specReasoningEffort !== undefined,
  },
  {
    flag: '--only-tools/--add-tools/--remove-tools',
    // Exec normalizes these into the legacy tool lists before validation.
    isSet: (options) =>
      [
        options.onlyTools,
        options.addTools,
        options.removeTools,
        options.enabledTools,
        options.additionalTools,
        options.disabledTools,
        options.restrictTools,
      ].some((ids) => (ids?.length ?? 0) > 0),
  },
  {
    flag: '-s/--session-id',
    isSet: (options) => options.sessionId !== undefined,
  },
  { flag: '--tag', isSet: (options) => (options.tag?.length ?? 0) > 0 },
  {
    flag: '--session-title',
    isSet: (options) => options.sessionTitle !== undefined,
  },
  {
    flag: '--fusion',
    isSet: (options) => options.fusion === true,
    hiddenFromHelp: true,
  },
];
