import { HUMAN_INPUT_TOOL_IDS } from '@factory/droid-core/tools/definitions';
import { ensureExecSessionTag } from '@factory/utils/session';

import {
  createExecAllowedToolIdsProvider,
  resolveExecAutonomy,
} from '@/commands/resolveToolSelection';
import { ExecCommandOptions } from '@/commands/types';
import type {
  CreateSessionParams,
  SessionController,
} from '@/controllers/SessionController';
import {
  ExecSessionToolRestriction,
  OneShotJsonRpcExecParams,
} from '@/exec/types';
// The default-ceiling resolution below reads the TUI registry synchronously
// and needs the static built-in catalog, which registers at `@/tools/tui`
// module scope. Loading it here makes that precondition local to this
// boundary instead of inherited from the exec bootstrap's tools-ready join
// (dynamic tools still arrive through the full hydration).
import '@/tools/tui';

/**
 * The explicit tool restriction an exec run's flags put on its session, as
 * raw selectors. `--only-tools` normalizes to identical enabled and restrict
 * lists. Legacy combinations still enforce enabled ⊆ restrict, so the
 * narrower enabled list wins. Forwarded raw rather than resolved because
 * applyProtocolToolSelection needs a non-empty restrict list to keep the
 * restriction active even when every entry is currently unregistered, and
 * `MCP:` selectors must still match tools that connect later.
 */
export function getExecSessionToolRestriction(
  options: ExecCommandOptions
): ExecSessionToolRestriction {
  const enabledTools = options.enabledTools ?? [];
  return {
    restrictToolIds:
      enabledTools.length > 0 ? enabledTools : (options.restrictTools ?? []),
    disabledToolIds: options.disabledTools ?? [],
  };
}

/**
 * How an exec run saves its tool restriction on the session, where Task
 * subagents read their tool ceiling. A new session takes the non-empty lists
 * at creation. A loaded (resumed or forked) one gets both lists, so an empty
 * one clears a stale value, but only when the run has restriction flags: a
 * run without them leaves the saved values alone.
 */
export function getExecSessionToolRestrictionWrites({
  restrictToolIds,
  disabledToolIds,
}: ExecSessionToolRestriction): {
  createSessionParams: Pick<
    CreateSessionParams,
    'restrictToolIds' | 'disabledToolIds'
  >;
  applyToLoadedSession: (
    sessionController: Pick<SessionController, 'setToolSelectionOverrides'>
  ) => void;
} {
  return {
    createSessionParams: {
      ...(restrictToolIds.length > 0 && { restrictToolIds }),
      ...(disabledToolIds.length > 0 && { disabledToolIds }),
    },
    applyToLoadedSession: (sessionController) => {
      if (restrictToolIds.length > 0 || disabledToolIds.length > 0) {
        sessionController.setToolSelectionOverrides({
          restrictToolIds,
          disabledToolIds,
        });
      }
    },
  };
}

/**
 * Translate exec CLI flags into `initialize_session` params for one-shot
 * `--output-format stream-jsonrpc`, which has no client to supply them.
 *
 * The tool mapping is the subtle part: exec treats `--only-tools` as a
 * ceiling, while the session model represents that policy with an additive
 * `enabledToolIds` list and a `restrictToolIds` ceiling, so the flag travels
 * as both.
 *
 * Default runs are restrictive only in-process, through the live policy
 * provider in `execToolPolicyOptions`, which dies with the process. They
 * therefore also persist the resolved default ceiling as `restrictToolIds`,
 * so a later protocol load of the session restores the restriction instead
 * of widening to the all-tools autonomy base.
 *
 * The exec system prompt is deliberately absent: the session is always tagged
 * `exec`, and the runner derives the prompt from that tag, which keeps it in
 * lockstep with the binary instead of pinning a copy into session settings.
 */
export function buildOneShotJsonRpcOptions(
  options: ExecCommandOptions
): Omit<OneShotJsonRpcExecParams, 'prompt'> {
  const enabledTools = options.enabledTools ?? [];
  const additionalToolIds = [
    ...new Set([...enabledTools, ...(options.additionalTools ?? [])]),
  ];
  const {
    restrictToolIds: explicitRestrictToolIds,
    disabledToolIds: explicitDisabledToolIds,
  } = getExecSessionToolRestriction(options);
  // Nothing can answer an `askUser` prompt or a picker on this transport.
  // `disabledToolIds` is the lever because resolveToolSelection applies it
  // last and unconditionally, so it also beats an explicit
  // `--only-tools ask-user` and the spec-mode re-add.
  const disabledToolIds = [
    ...new Set([...explicitDisabledToolIds, ...HUMAN_INPUT_TOOL_IDS]),
  ];
  // The live provider governs only this process; persist the resolved default
  // ceiling so later loads of the session stay restricted. Runs with
  // --auto/--skip-permissions-unsafe already match the protocol default on
  // load (the persisted autonomy level reproduces the all-tools base), so
  // they persist nothing.
  const persistDefaultCeiling =
    explicitRestrictToolIds.length === 0 &&
    options.auto === undefined &&
    options.skipPermissionsUnsafe !== true;
  const restrictToolIds = persistDefaultCeiling
    ? Array.from(
        createExecAllowedToolIdsProvider({
          ...options,
          disabledTools: disabledToolIds,
        })()
      )
    : explicitRestrictToolIds;

  const tags = ensureExecSessionTag(options.tag);
  const autonomy = resolveExecAutonomy(options);

  return {
    ...(options.initSessionId !== undefined && {
      sessionId: options.initSessionId,
    }),
    cwd: options.cwd ?? process.cwd(),
    ...(options.sessionTitle !== undefined && { title: options.sessionTitle }),
    ...(options.model !== undefined && { modelId: options.model }),
    ...(options.reasoningEffort !== undefined && {
      reasoningEffort: options.reasoningEffort,
    }),
    // Always the decoupled pair, never the combined `autonomyMode`: the daemon
    // drops that field whenever either of these is present, which would leave
    // the run on the settings.json default instead of the requested level.
    ...autonomy,
    runAutonomy: autonomy,
    ...(options.specModel !== undefined && {
      specModeModelId: options.specModel,
    }),
    ...(options.specReasoningEffort !== undefined && {
      specModeReasoningEffort: options.specReasoningEffort,
    }),
    tags,
    ...(options.disableBuiltinSkills !== undefined && {
      disableBuiltinSkills: options.disableBuiltinSkills,
    }),
    ...(additionalToolIds.length > 0 && { additionalToolIds }),
    ...(restrictToolIds.length > 0 && { restrictToolIds }),
    disabledToolIds,
    ...(options.skipPermissionsUnsafe !== undefined && {
      skipPermissionsUnsafe: options.skipPermissionsUnsafe,
    }),
    ...(options.toolExecutionMode !== undefined && {
      toolExecutionMode: options.toolExecutionMode,
    }),
    ...(options.allowSubagentsInScripts !== undefined && {
      allowSubagentsInScripts: options.allowSubagentsInScripts,
    }),
    ...(options.fusion === true && { fusion: true }),
    execToolPolicyOptions: {
      ...options,
      disabledTools: disabledToolIds,
    },
  };
}
