import {
  AgentTurnCompletionReason,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';

import { WorkstreamRunState } from '@/components/workstream-control/enums';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { AgentProcessHostKind } from '@/runtime/agent/enums';
import {
  OSC_PROGRAM_STATUS_PREFIX,
  SHUTDOWN_HOOK_PRIORITY,
} from '@/utils/constants';
import { ProgramStatusBlockedKind, ProgramStatusState } from '@/utils/enums';
import { isProgramStatusSupported } from '@/utils/terminalCapabilityProbe';
import type { ProgramStatus } from '@/utils/types';

/**
 * OSC 7501 Program Status Protocol writer. The terminal keeps one root record
 * per terminal; each report replaces that record completely, so `app` is sent
 * every time. https://www.superlogical.com/rex/docs/build/program-status
 */

const ST = '\u001b\\';
const APP_NAME = 'droid';

let lastReport: string | null = null;
let shutdownHookRegistered = false;
let lastState: ProgramStatusState | undefined;
let stopped = false;

export function formatProgramStatusReport(status: ProgramStatus): string {
  const pairs = [`state=${status.state}`];
  if (status.state === ProgramStatusState.Blocked && status.kind) {
    pairs.push(`kind=${status.kind}`);
  }
  if (status.state !== ProgramStatusState.Clear) {
    pairs.push(`app=${APP_NAME}`);
  }
  return `${OSC_PROGRAM_STATUS_PREFIX}${pairs.join(':')}${ST}`;
}

/**
 * Maps how a turn ended to the record left for the user. A cancelled turn and
 * a denied permission are stops the user chose, which the protocol reports as
 * `idle`.
 */
export function programStatusStateForTurnCompletion(
  reason: AgentTurnCompletionReason
): ProgramStatusState {
  switch (reason) {
    case AgentTurnCompletionReason.Completed:
    case AgentTurnCompletionReason.SpecHandoff:
      return ProgramStatusState.Done;
    case AgentTurnCompletionReason.Cancelled:
    case AgentTurnCompletionReason.PermissionRejected:
      return ProgramStatusState.Idle;
    case AgentTurnCompletionReason.Error:
    case AgentTurnCompletionReason.ProcessExit:
    case AgentTurnCompletionReason.StructuredOutputMissing:
    case AgentTurnCompletionReason.StructuredOutputInvalid:
    case AgentTurnCompletionReason.StructuredOutputSchemaInvalid:
    case AgentTurnCompletionReason.ModelUsageExhausted:
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
    case AgentTurnCompletionReason.ModelRequestRejected:
    case AgentTurnCompletionReason.ModelProviderUnreachable:
    case AgentTurnCompletionReason.ModelProviderUnavailable:
    case AgentTurnCompletionReason.ModelRateLimited:
    case AgentTurnCompletionReason.PromptRejected:
    case AgentTurnCompletionReason.CompletionPersistenceFailed:
    case AgentTurnCompletionReason.NoApproverAvailable:
    case AgentTurnCompletionReason.HostResourcesExhausted:
      return ProgramStatusState.Error;
    default: {
      const _exhaustive: never = reason;
      return ProgramStatusState.Error;
    }
  }
}

/**
 * Combines the session's working state, open prompts, and the outcome of its
 * last turn into one status. A prompt that waits on the user wins over
 * `working`, because the agent cannot continue until the user answers.
 */
export function deriveProgramStatus({
  workingState,
  questionPending,
  permissionPending,
  lastTurnState,
  workstream,
}: {
  workingState: DroidWorkingState;
  questionPending: boolean;
  permissionPending: boolean;
  lastTurnState: ProgramStatusState;
  workstream?: WorkstreamRunState;
}): ProgramStatus {
  // AskUser and permission requests share the daemon's confirmation state.
  if (questionPending) {
    return {
      state: ProgramStatusState.Blocked,
      kind: ProgramStatusBlockedKind.Question,
    };
  }
  if (permissionPending) {
    return {
      state: ProgramStatusState.Blocked,
      kind: ProgramStatusBlockedKind.Permission,
    };
  }
  // A failed lead turn remains visible over worker activity until its next turn.
  if (workstream !== undefined && lastTurnState === ProgramStatusState.Error) {
    return { state: ProgramStatusState.Error };
  }
  if (workstream === WorkstreamRunState.Waiting) {
    return { state: ProgramStatusState.Blocked };
  }
  if (
    workingState !== DroidWorkingState.Idle ||
    workstream === WorkstreamRunState.Running
  ) {
    return { state: ProgramStatusState.Working };
  }
  return { state: lastTurnState };
}

function writeReport(report: string): void {
  const { stdout } = getAgentProcessHost();
  if (!stdout.isTTY) return;
  stdout.write(report);
}

/**
 * Writes the status to the terminal, skipping repeats of the last report.
 * Reports remain disabled unless the startup query confirms support.
 */
export function reportProgramStatus(status: ProgramStatus): void {
  const host = getAgentProcessHost();
  if (
    stopped ||
    host.kind !== AgentProcessHostKind.OwnedProcess ||
    !host.stdout.isTTY ||
    !isProgramStatusSupported()
  )
    return;

  const report = formatProgramStatusReport(status);
  if (report === lastReport) return;
  lastReport = report;
  lastState = status.state;

  if (!shutdownHookRegistered) {
    shutdownHookRegistered = true;
    // Preserve done/error across exit. Root clear would erase other records too.
    host.registerShutdownHook(
      'program-status',
      async () => {
        stopped = true;
        if (
          lastState === ProgramStatusState.Working ||
          lastState === ProgramStatusState.Blocked
        ) {
          writeReport(
            formatProgramStatusReport({ state: ProgramStatusState.Idle })
          );
        }
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.ProgramStatus }
    );
  }

  writeReport(report);
}

export function resetProgramStatusForTesting(): void {
  lastReport = null;
  shutdownHookRegistered = false;
  lastState = undefined;
  stopped = false;
}
