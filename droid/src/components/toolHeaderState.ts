import { TOOL_RESULT_CANCELLED_PREFIX } from '@factory/common/sessionV2';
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
import { SupportedLocale } from '@factory/i18n';
import { isAskUserToolInputReady } from '@factory/utils/askUser';
import { toolResultDisplayText } from '@factory/utils/messages';
import {
  stripErrorEnvelope,
  ToolCallReader,
  ToolCallState,
} from '@factory/utils/toolCallGrouping';

import {
  CallStopKind,
  NeverRunRowKind,
  ToolHeaderState,
} from '@/components/enums';
import type { CallStop, NeverRunRow } from '@/components/types';
import { ToolCallStatus } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import {
  getInnerPolicyRejectionReason,
  isCancelLikeToolResult,
} from '@/utils/error-messages';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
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
 * The reason a hook gave for stopping the turn, when `result` is the answer
 * the executor leaves on a call that stop cut off. The executor words that
 * answer in the session's language, and it is read in the languages loaded:
 * English and the active one.
 */
function getHookStopReason(result: string | undefined): string | undefined {
  if (result === undefined) return undefined;
  const body = stripErrorEnvelope(toolResultDisplayText(result).trim());
  const prefix = `${TOOL_RESULT_CANCELLED_PREFIX} `;
  if (!body.startsWith(prefix)) return undefined;
  const text = body.slice(prefix.length);
  const i18n = getI18n();
  for (const locale of new Set([i18n.language, SupportedLocale.English])) {
    const template: unknown = i18n.getResource(
      locale,
      'common',
      'toolExecution.cancelledByHookStop'
    );
    if (typeof template !== 'string') continue;
    const [before = '', after, ...rest] = template.split('{{reason}}');
    if (after === undefined || rest.length > 0) continue;
    if (
      text.length >= before.length + after.length &&
      text.startsWith(before) &&
      text.endsWith(after)
    ) {
      return text.slice(before.length, text.length - after.length);
    }
  }
  return undefined;
}

const HOOK_STOP_KEYS = {
  tail: 'common:toolSummary.stoppedByHookTail',
  suffix: 'common:toolDisplay.stoppedByHookSuffix',
  notice: 'common:toolDisplay.stoppedByHookNotice',
} as const;

/**
 * What a call a hook's stop cut off says in place of an outcome, with the
 * first line of the hook's reason: a row's tail, a group entry's suffix or
 * the notice under a scrollback header.
 */
export function getHookStopText(
  reason: string,
  form: keyof typeof HOOK_STOP_KEYS
): string {
  const line = reason.split('\n').find((candidate) => candidate.trim() !== '');
  return getI18n().t(HOOK_STOP_KEYS[form], {
    reason: sanitizeTerminalDisplayText(line ?? '', { stripSgr: true })
      .replace(/\s+/g, ' ')
      .trim(),
  });
}

/**
 * How a one-line row shares `room` columns between a call's label and the
 * tail after it, as widths for each: the tail fits whole when it can, and a
 * tail too long for the row (a hook's reason) yields to the call it
 * explains, whose label keeps at least half the row, or all of itself when
 * shorter, while the tail is cut to what is left.
 */
export function splitLabelAndTail(
  room: number,
  labelWidth: number,
  tailWidth: number
): { label: number; tail: number } {
  const label = Math.max(
    room - tailWidth,
    Math.min(labelWidth, Math.floor(room / 2))
  );
  return { label, tail: room - Math.min(labelWidth, label) };
}

const NO_REASON_STOP: CallStop = { kind: CallStopKind.Interrupted };

/**
 * How a call that settled with no outcome of its own ended, in every view:
 * undefined for a call that has one or still may. A hook's stop gives the
 * hook's reason, and reads the same whether it cut the call off before it
 * ran or while it ran: a reopened session no longer knows which. Any other
 * such call never ran, and was rejected with the reason it holds or,
 * holding none, interrupted, as an unanswered call. Its name is the one
 * drawn muted for good, and no view calls it failed.
 */
export function getCallStop(
  call: Pick<
    ResolveToolHeaderStateParams,
    'status' | 'executionPhase' | 'result' | 'isError'
  >
): CallStop | undefined {
  if (!isTerminalStatus(call.status)) return undefined;
  const hookReason =
    (call.isError ?? call.status === ToolCallStatus.Error)
      ? getHookStopReason(call.result)
      : undefined;
  if (hookReason !== undefined) {
    return { kind: CallStopKind.HookStop, reason: hookReason };
  }
  if (resolveToolHeaderState(call) !== ToolHeaderState.NotExecuted) {
    return undefined;
  }
  if (getCallState(call) === ToolCallState.Interrupted) return NO_REASON_STOP;
  const answer = toolResultDisplayText(call.result);
  const reason = getInnerPolicyRejectionReason(answer) ?? answer;
  return reason === ''
    ? NO_REASON_STOP
    : { kind: CallStopKind.Rejected, reason };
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
 * for it. A call a hook's stop cut off reads as interrupted. A Missions
 * agent call that never ran reads as interrupted whatever answer settled it,
 * as does one that ran until a stop cut it off or its answer was lost. A
 * call scrollback folds into a group reads as interrupted when it never ran
 * and holds no reason, or when the host wrote its answer, as for a lost
 * answer, whatever phase it reached: a reopened session no longer knows the
 * phase. Any other call reads as the answer its own row draws.
 */
export function getCompactRowState(
  call: Parameters<typeof getCallState>[0]
): ToolCallState {
  const { toolName } = call;
  if (toolName !== undefined) {
    const stop = getCallStop(call);
    const hostStopped = isHostStoppedResult(
      call.result,
      call.isError === true || call.status === ToolCallStatus.Error
    );
    if (
      stop?.kind === CallStopKind.HookStop ||
      (MISSION_AGENT_ROW_TOOL_NAMES.has(toolName) &&
        (stop !== undefined || hostStopped)) ||
      (isGroupedToolName(toolName) &&
        (stop?.kind === CallStopKind.Interrupted || hostStopped))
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
 * answer was lost, it draws the answer the call holds. Any other tool says
 * a hook's stop cut the call off, even one that draws its own cancellation,
 * since its own row cannot tell that stop from any other. A tool that gives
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
  const stop = getCallStop(call);
  const hostStopped = isHostStoppedResult(
    call.result,
    call.isError === true || call.status === ToolCallStatus.Error
  );
  const interrupted = getCompactRowState(call) === ToolCallState.Interrupted;
  if (NEVER_RUN_ROW_TOOL_NAMES.has(toolName)) {
    const ownStop = stop ?? (hostStopped ? NO_REASON_STOP : undefined);
    return ownStop === undefined ||
      (ownStop.kind === CallStopKind.Interrupted && !interrupted)
      ? undefined
      : { kind: NeverRunRowKind.OwnRow, stop: ownStop };
  }
  if (stop?.kind === CallStopKind.HookStop) {
    return { kind: NeverRunRowKind.HookStop, reason: stop.reason };
  }
  if (drawsOwnCancellation(toolName)) return undefined;
  if (
    NEVER_RUN_REASON_TOOL_NAMES.has(toolName) &&
    stop?.kind === CallStopKind.Rejected
  ) {
    return { kind: NeverRunRowKind.OwnRow, stop };
  }
  if (interrupted && (hostStopped || stop?.kind === CallStopKind.Interrupted)) {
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
