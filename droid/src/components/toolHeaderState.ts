import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import {
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import { isAskUserToolInputReady } from '@factory/utils/askUser';
import { toolResultDisplayText } from '@factory/utils/messages';
import { ToolCallReader, ToolCallState } from '@factory/utils/toolCallGrouping';

import { NeverRunRowKind, ToolHeaderState } from '@/components/enums';
import type { NeverRunRow } from '@/components/types';
import { ToolCallStatus } from '@/hooks/enums';
import {
  getInnerPolicyRejectionReason,
  isCancelLikeToolResult,
} from '@/utils/error-messages';
import { isGroupedToolName } from '@/utils/toolGrouping';
import { getCallState } from '@/utils/transcriptLiveness';

interface ResolveToolHeaderStateParams {
  status: ToolCallStatus;
  executionPhase?: ToolExecutionLifecyclePhase;
  result?: string;
  isError?: boolean;
  isAwaitingPermission?: boolean;
  renderRegion?: 'static' | 'dynamic';
}

function isTerminalStatus(status: ToolCallStatus): boolean {
  return status === ToolCallStatus.Completed || status === ToolCallStatus.Error;
}

function resolveUnknownPhase(
  status: ToolCallStatus,
  state: ToolCallState
): ToolHeaderState {
  if (!isTerminalStatus(status)) {
    return ToolHeaderState.Active;
  }

  return state === ToolCallState.Interrupted
    ? ToolHeaderState.NotExecuted
    : ToolHeaderState.Executed;
}

/**
 * Single state projection used by ordinary and collapsed tool headers.
 * Permission is an overlay; lifecycle phase remains the source of truth for
 * whether a tool is streaming input, queued, executing, or settled.
 */
export function resolveToolHeaderState({
  status,
  executionPhase,
  result,
  isError = status === ToolCallStatus.Error,
  isAwaitingPermission = false,
  renderRegion,
}: ResolveToolHeaderStateParams): ToolHeaderState {
  // A Script's policy refuses an inner call before it runs, as a direct
  // call's hook denial; the row the Script writes for it records no phase.
  if (
    isTerminalStatus(status) &&
    isError &&
    result !== undefined &&
    getInnerPolicyRejectionReason(toolResultDisplayText(result)) !== undefined
  ) {
    return ToolHeaderState.NotExecuted;
  }
  if (isAwaitingPermission) {
    // A static proposal copy cannot repaint after approval, so preserve its
    // settled color instead of freezing a permission-muted header forever.
    return renderRegion === 'static'
      ? ToolHeaderState.Executed
      : ToolHeaderState.NotExecuted;
  }

  const state = getCallState({
    result,
    isError,
    status,
    executionPhase,
  });
  switch (executionPhase) {
    case ToolExecutionLifecyclePhase.Queued:
      return ToolHeaderState.NotExecuted;
    case ToolExecutionLifecyclePhase.Executing:
      return isTerminalStatus(status)
        ? ToolHeaderState.Executed
        : ToolHeaderState.Active;
    case ToolExecutionLifecyclePhase.SettledAfterExecution:
      return ToolHeaderState.Executed;
    case ToolExecutionLifecyclePhase.SettledWithoutExecution:
      // The flag is the row's: a search row passes none for a no-match exit.
      return isError || state === ToolCallState.Interrupted
        ? ToolHeaderState.NotExecuted
        : ToolHeaderState.Executed;
    case ToolExecutionLifecyclePhase.StreamingInput:
    case ToolExecutionLifecyclePhase.SettledUnknown:
    default:
      return resolveUnknownPhase(status, state);
  }
}

/**
 * What a call that settled without ever running gives in place of an
 * outcome, in every view: undefined for a call that ran or still may, else
 * the reason it holds, or '' when it holds none, as an interrupted or
 * unanswered call. Its name is the one drawn muted for good, and no view
 * calls it failed.
 */
export function getNeverRunReason(
  call: Pick<
    ResolveToolHeaderStateParams,
    'status' | 'executionPhase' | 'result' | 'isError'
  >
): string | undefined {
  if (
    !isTerminalStatus(call.status) ||
    resolveToolHeaderState(call) !== ToolHeaderState.NotExecuted
  ) {
    return undefined;
  }
  if (getCallState(call) === ToolCallState.Interrupted) return '';
  const answer = toolResultDisplayText(call.result);
  return getInnerPolicyRejectionReason(answer) ?? answer;
}

/** The Missions agent tools, whose own rows draw a call that never ran as interrupted. */
const MISSION_AGENT_ROW_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_LLM_ID_SPAWN_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_MESSAGE_USER,
]);

/**
 * Whether an errored call's answer is one the host wrote for a call it
 * stopped or whose answer it lost, not the tool's own error.
 */
export function isHostStoppedResult(
  result: Parameters<typeof toolResultDisplayText>[0],
  isError: boolean | undefined
): boolean {
  return (
    isError === true && isCancelLikeToolResult(toolResultDisplayText(result))
  );
}

/**
 * How every one-line row (a collapsed group's entry, the fullscreen and
 * Workstream Control compact rows) reads a call, as the row scrollback draws
 * for it. A Missions agent call that never ran reads as interrupted whatever
 * answer settled it, as does one that ran until a stop cut it off or its
 * answer was lost. A call scrollback folds into a group reads as
 * interrupted when it never ran and holds no reason, or when the host wrote
 * its answer, as for a hook's stop or a lost answer, whatever phase it
 * reached: a reopened session no longer knows the phase. Any other call
 * reads as the answer its own row draws.
 */
export function getCompactRowState(
  call: Parameters<typeof getCallState>[0]
): ToolCallState {
  const { toolName } = call;
  if (toolName !== undefined) {
    const neverRunReason = getNeverRunReason(call);
    const hostStopped = isHostStoppedResult(
      call.result,
      call.isError === true || call.status === ToolCallStatus.Error
    );
    if (
      (MISSION_AGENT_ROW_TOOL_NAMES.has(toolName) &&
        (neverRunReason !== undefined || hostStopped)) ||
      (isGroupedToolName(toolName) && (neverRunReason === '' || hostStopped))
    ) {
      return ToolCallState.Interrupted;
    }
  }
  return getCallState(call, ToolCallReader.CompactRow);
}

/** Whether an active call is still working toward its answer, by its input. */
function isWorkingTowardAnswer(
  toolName: string,
  toolInput: Record<string, unknown> = {}
): boolean {
  if (toolName === 'ExitSpecMode') {
    return typeof toolInput.plan !== 'string';
  }

  if (toolName === 'AskUser') {
    return !isAskUserToolInputReady(toolInput);
  }

  return true;
}

const OWN_CANCELLATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'StartMissionRun',
  'Task',
  'AskUser',
  ...MISSION_AGENT_ROW_TOOL_NAMES,
]);

/**
 * Whether the tool's own row says how a cancellation, or a call that never
 * ran, ended it, so no shared interruption notice stands in for that row.
 */
function drawsOwnCancellation(toolName: string): boolean {
  return OWN_CANCELLATION_TOOL_NAMES.has(toolName);
}

/**
 * The tools whose own rows draw how a call that never ran ended, under what
 * they show of its input, even when the call holds no result.
 */
const NEVER_RUN_ROW_TOOL_NAMES: ReadonlySet<string> = new Set([
  'AskUser',
  ...MISSION_AGENT_ROW_TOOL_NAMES,
]);

/**
 * The tools whose own rows give the reason a call was rejected before it
 * ran, in place of their error copy.
 */
const NEVER_RUN_REASON_TOOL_NAMES: ReadonlySet<string> = new Set(['Skill']);

/** The approval proposals, whose plan is their body. */
export function isProposalToolName(toolName: string): boolean {
  return toolName === 'ExitSpecMode' || toolName === 'ProposeMission';
}

/**
 * What a call's scrollback row draws in place of the answer its tool draws,
 * for a call that never ran or that the host stopped, so it reads as its
 * one-line row does. A call the host stopped, or whose answer it lost, never
 * failed, under any tool. A tool that draws its own row for a call that
 * never ran gives the reason the call holds, and says it was interrupted
 * only where its one-line row does too; elsewhere, as for a call whose
 * answer was lost, it draws the answer the call holds. A tool that gives
 * the reason a call was rejected before it ran gets that reason. Any other
 * tool that does not draw its own cancellation shows the shared interruption notice
 * where its one-line row reads interrupted, and otherwise the host's answer
 * in place of its own error copy, except a proposal. Undefined when the tool
 * draws its answer as it is.
 */
export function getNeverRunRow(
  call: Pick<
    ResolveToolHeaderStateParams,
    'status' | 'executionPhase' | 'result' | 'isError'
  > & { toolName: string }
): NeverRunRow | undefined {
  const { toolName } = call;
  const neverRunReason = getNeverRunReason(call);
  const hostStopped = isHostStoppedResult(
    call.result,
    call.isError === true || call.status === ToolCallStatus.Error
  );
  const interrupted = getCompactRowState(call) === ToolCallState.Interrupted;
  if (NEVER_RUN_ROW_TOOL_NAMES.has(toolName)) {
    const reason = neverRunReason ?? (hostStopped ? '' : undefined);
    return reason === undefined || (reason === '' && !interrupted)
      ? undefined
      : { kind: NeverRunRowKind.OwnRow, reason };
  }
  if (drawsOwnCancellation(toolName)) return undefined;
  if (NEVER_RUN_REASON_TOOL_NAMES.has(toolName) && neverRunReason) {
    return { kind: NeverRunRowKind.OwnRow, reason: neverRunReason };
  }
  if (interrupted && (hostStopped || neverRunReason === '')) {
    return { kind: NeverRunRowKind.Interrupted };
  }
  return hostStopped && !isProposalToolName(toolName)
    ? { kind: NeverRunRowKind.HostAnswer }
    : undefined;
}

/**
 * A call's header state, whether its name shimmers (only while the header is
 * active and the call is still working toward its answer), and what its
 * scrollback row draws for it if it never ran or the host stopped it.
 */
export function describeToolHeaderActivity(
  call: ResolveToolHeaderStateParams & {
    toolName: string;
    toolInput?: Record<string, unknown>;
  }
): {
  headerState: ToolHeaderState;
  animate: boolean;
  neverRunRow: NeverRunRow | undefined;
} {
  const headerState = resolveToolHeaderState(call);
  return {
    headerState,
    animate:
      headerState === ToolHeaderState.Active &&
      isWorkingTowardAnswer(call.toolName, call.toolInput),
    neverRunRow: getNeverRunRow(call),
  };
}
