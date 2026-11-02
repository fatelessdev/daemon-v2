import { SoftwareFactoryWorkstreamSchema } from '@factory/common/api/software-factory';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MissionV2SessionKind } from '@factory/common/session';
import {
  ConnectionClosedError,
  isRetryableCloseCode,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import { SessionNotFoundError } from '@factory/daemon-sdk/session';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { type MessageSender } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  isSoftwareFactoryWorkstreamCommand,
  parseSoftwareFactoryCommandOutput,
} from '@factory/utils/software-factory';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import {
  readDaemonMissionV2Session,
  resolveMissionAgentTarget,
} from '@/services/mission-v2/agents';
import { getLocalMissionRecipient } from '@/services/mission-v2/localRecipients';
import { getMissionDelegationTarget } from '@/services/mission-v2/machines';
import { getSessionService } from '@/services/SessionService';
import { isFailedTurnCompletionReason } from '@/utils/agentTurnCompletion';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';

/** An agent signs its messages with its own session title, as the user sees it. */
function getAgentSenderTitle(sessionId: string): string {
  return (
    getSessionService().getSessionTitle(sessionId)?.trim() ||
    `Agent ${sessionId.slice(0, 8)}`
  );
}

/** Who a mission session's messages are from, as the recipient's transcript shows it. */
export function getMissionMessageSender(
  identity: MissionV2SessionTagMetadata,
  sessionId: string
): MessageSender {
  return identity.kind === MissionV2SessionKind.Orchestrator
    ? { kind: MissionV2SessionKind.Orchestrator, sessionId }
    : {
        kind: MissionV2SessionKind.Agent,
        title: getAgentSenderTitle(sessionId),
        sessionId,
      };
}

/** Dials to a recipient's machine before the message itself is given up on. */
const MAX_DELIVERY_DIALS = 3;

/**
 * Pause before the second and third dial. The relay needs a moment to notice
 * a dropped machine, and a little jitter keeps agents that lost the same
 * machine from redialing in lockstep.
 */
const REDIAL_BACKOFF_MS: readonly number[] = [250, 1_000];
const REDIAL_JITTER_RATIO = 0.25;

function redialDelayMs(failedAttempt: number): number {
  const base =
    REDIAL_BACKOFF_MS[Math.min(failedAttempt, REDIAL_BACKOFF_MS.length) - 1];
  return Math.round(base * (1 + Math.random() * REDIAL_JITTER_RATIO));
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Unarchives a session the daemon refused to load because it is archived,
 * through that daemon's own unarchive, which mirrors it to the backend where
 * Cloud Sync is on.
 * False when the session isn't archived there; throws when it is but can't
 * be restored.
 */
async function restoreArchivedMissionSession(
  core: DelegationCore,
  sessionId: string
): Promise<boolean> {
  if (!(await readDaemonMissionV2Session(core, sessionId))?.archived) {
    return false;
  }
  try {
    await core.withController((controller) =>
      controller.unarchiveSession(sessionId)
    );
  } catch (error) {
    throw new MetaError(
      `Agent ${sessionId} is archived and couldn't be restored: ${error instanceof Error ? error.message : String(error)}`,
      { sessionId, reason: 'archived_agent_not_restored', cause: error }
    );
  }
  return true;
}

/**
 * Queues a message on another mission session through the daemon of the
 * machine that hosts it; it steers a running recipient or starts its next turn.
 *
 * The connection to a recipient's machine sits idle between messages, and
 * the relay or the machine can drop it without this process noticing until
 * the first write, which then fails with a closed connection; the machine
 * can also fall off the relay while a request is pending. Loading the
 * session is the first write and is idempotent, so a closed connection there
 * is redialed after a short backoff (a fresh core makes the connection
 * manager dial again instead of handing back the dead connection). The
 * message send itself is never retried: a connection that closes with the
 * message in flight may have delivered it, and the sender gets the error to
 * decide. A stopped turn ends the delivery before anything is sent, whether
 * the stop lands in a pause or while a dial and session load are under way:
 * a dial can take long and may wake a machine, and a message sent after the
 * user stopped would start or steer another agent's turn behind their back.
 */
export async function deliverMissionMessage({
  recipientSessionId,
  computerId,
  text,
  sender,
  signal,
  restoreArchived = false,
}: {
  recipientSessionId: string;
  computerId: string | null;
  text: string;
  sender: MessageSender;
  signal?: AbortSignal;
  /** Unarchive an archived recipient, which the daemon won't load, first. */
  restoreArchived?: boolean;
}): Promise<{ restored: boolean }> {
  // The recipient runs in this process (an exec-hosted lead): hand it the
  // message there, not to a copy the daemon core would load from disk.
  const local = getLocalMissionRecipient(recipientSessionId);
  if (local) {
    if (signal?.aborted) throw new ToolAbortError();
    await local({ text, sender });
    return { restored: false };
  }
  const target = await getMissionDelegationTarget(computerId);
  let restored = false;
  for (let attempt = 1; ; attempt++) {
    const core = new DelegationCore(target);
    try {
      await core.loadSession({ sessionId: recipientSessionId });
    } catch (error) {
      if (
        restoreArchived &&
        !restored &&
        (error instanceof SessionNotFoundError ||
          (error instanceof JsonRpcRequestError && error.isSessionNotFound)) &&
        (await restoreArchivedMissionSession(core, recipientSessionId))
      ) {
        restored = true;
        continue;
      }
      if (
        !(error instanceof ConnectionClosedError) ||
        !isRetryableCloseCode(error.closeCode) ||
        attempt >= MAX_DELIVERY_DIALS
      ) {
        throw error;
      }
      if (signal?.aborted) throw new ToolAbortError();
      const delayMs = redialDelayMs(attempt);
      logWarn(
        '[MissionV2] Connection to the recipient machine closed before the message was sent; redialing',
        {
          sessionId: recipientSessionId,
          computerId: computerId ?? undefined,
          attempt,
          delay: delayMs,
          code: error.closeCode,
          reason: error.closeReason,
        }
      );
      await pause(delayMs, signal);
      if (signal?.aborted) throw new ToolAbortError();
      continue;
    }
    if (signal?.aborted) throw new ToolAbortError();
    await core.addUserMessage({
      sessionId: recipientSessionId,
      text,
      sender,
    });
    return { restored };
  }
}

/**
 * `${sessionId}:${workstreamId}` for each creation this process announced. In
 * memory only: a daemon restart may announce a resumed creation once more.
 */
const announcedWorkstreams = new Set<string>();

/**
 * Tells the orchestrator that this agent created a workstream for the mission,
 * after a successful Execute of `droid sf db-create-workstream`. The notice
 * carries the workstream id, which the orchestrator chat matches to show the
 * workstream card. Delivery is best effort and never changes the tool result.
 * Listeners replace Software Factory workstreams in missions, so it
 * announces nothing while that flag is on.
 */
export async function announceCreatedMissionSfWorkstream({
  identity,
  sessionId,
  command,
  output,
}: {
  identity: MissionV2SessionTagMetadata;
  sessionId: string;
  command: string;
  output: string;
}): Promise<void> {
  if (getFlag(FactoryFeatureFlags.Listeners)) return;
  if (identity.kind !== MissionV2SessionKind.Agent) return;
  if (!isSoftwareFactoryWorkstreamCommand(command)) return;
  const parsed = SoftwareFactoryWorkstreamSchema.safeParse(
    parseSoftwareFactoryCommandOutput(output)?.workstream
  );
  if (!parsed.success) return;
  const workstream = parsed.data;
  if (
    workstream.missionId !== identity.missionId ||
    (workstream.creationSessionId !== undefined &&
      workstream.creationSessionId !== sessionId)
  ) {
    return;
  }
  const key = `${sessionId}:${workstream.id}`;
  if (announcedWorkstreams.has(key)) return;
  announcedWorkstreams.add(key);
  try {
    const target = await resolveMissionAgentTarget({
      identity,
      sessionId: identity.missionId,
    });
    await deliverMissionMessage({
      recipientSessionId: target.sessionId,
      computerId: target.computerId,
      text: `Created workstream "${workstream.title}" (${workstream.slug}, id ${workstream.id}), state ${workstream.state}.`,
      sender: getMissionMessageSender(identity, sessionId),
    });
    logInfo('[MissionV2] Announced a created workstream to the orchestrator', {
      missionId: identity.missionId,
      workstreamId: workstream.id,
    });
  } catch (error) {
    // A later create or resume in this session may try again.
    announcedWorkstreams.delete(key);
    logWarn(
      '[MissionV2] Failed to announce a created workstream to the orchestrator',
      {
        missionId: identity.missionId,
        workstreamId: workstream.id,
        cause: error,
      }
    );
  }
}

/** Why a failed turn ended, as the notice names it, and whether a retry can help. */
interface FailedTurnCause {
  cause: string;
  retryable: boolean;
}

const FAILED_TURN_CAUSES: Partial<
  Record<AgentTurnCompletionReason, FailedTurnCause>
> = {
  [AgentTurnCompletionReason.ModelProviderUnavailable]: {
    cause: 'the model provider was unavailable or timed out',
    retryable: true,
  },
  [AgentTurnCompletionReason.ModelProviderUnreachable]: {
    cause: 'the model provider could not be reached',
    retryable: true,
  },
  [AgentTurnCompletionReason.ModelRateLimited]: {
    cause: 'the model provider rate limited my requests',
    retryable: true,
  },
  [AgentTurnCompletionReason.ModelAuthenticationFailed]: {
    cause: 'the model provider refused my credentials or model access',
    retryable: false,
  },
  [AgentTurnCompletionReason.ModelUsageExhausted]: {
    cause: 'model usage limits were reached',
    retryable: false,
  },
  [AgentTurnCompletionReason.ModelRequestRejected]: {
    cause: 'the model provider rejected my request',
    retryable: false,
  },
  [AgentTurnCompletionReason.NoApproverAvailable]: {
    cause:
      'a tool call or question needed an answer and nobody was connected to give it',
    retryable: false,
  },
  [AgentTurnCompletionReason.PromptRejected]: {
    cause:
      'the message I was sent was refused before I started, for being too large for my model or blocked by a hook',
    retryable: false,
  },
};

const GENERIC_FAILED_TURN_CAUSE: FailedTurnCause = {
  cause: 'of an error',
  retryable: true,
};

/**
 * Failed turns in a row per agent session, cleared by any turn that didn't
 * fail. In memory only: a restarted agent process counts from one again.
 */
const failedTurnsInARow = new Map<string, number>();

function getFailedTurnNotice(
  reason: AgentTurnCompletionReason,
  failedTurns: number
): string {
  const { cause, retryable } =
    FAILED_TURN_CAUSES[reason] ?? GENERIC_FAILED_TURN_CAUSE;
  return [
    `Automatic notice: my last turn failed before I finished, because ${cause} (${reason}).`,
    ...(failedTurns > 1
      ? [`That's ${failedTurns} failed turns in a row.`]
      : []),
    "I'm idle until I get a message.",
    retryable
      ? 'This is often temporary: message me to retry.'
      : "Retrying won't help until this is fixed, so tell the user.",
  ].join(' ');
}

/**
 * Tells the orchestrator when this agent's turn failed. An agent reports only
 * by calling SendMessage, which a turn whose model calls failed never
 * reaches, so otherwise a failed agent looks just like one that finished.
 * Takes every turn outcome: only a failure sends, once per turn, and any
 * other outcome ends the run of failures. Delivery is best effort and never
 * fails the turn.
 */
export async function reportMissionAgentTurnOutcome({
  sessionId,
  reason,
}: {
  sessionId: string;
  reason: AgentTurnCompletionReason;
}): Promise<void> {
  const failed = isFailedTurnCompletionReason(reason);
  if (!failed && !failedTurnsInARow.has(sessionId)) return;
  const sessionService = getSessionService();
  if (sessionService.getCurrentSessionId() !== sessionId) return;
  const identity = sessionService.getMissionV2Identity();
  if (identity?.kind !== MissionV2SessionKind.Agent) return;
  if (!failed) {
    failedTurnsInARow.delete(sessionId);
    return;
  }
  const failedTurns = (failedTurnsInARow.get(sessionId) ?? 0) + 1;
  failedTurnsInARow.set(sessionId, failedTurns);
  try {
    const target = await resolveMissionAgentTarget({
      identity,
      sessionId: identity.missionId,
    });
    await deliverMissionMessage({
      recipientSessionId: target.sessionId,
      computerId: target.computerId,
      text: getFailedTurnNotice(reason, failedTurns),
      sender: getMissionMessageSender(identity, sessionId),
    });
    logInfo('[MissionV2] Told the orchestrator that an agent turn failed', {
      missionId: identity.missionId,
      sessionId,
      reason,
    });
  } catch (error) {
    logWarn(
      '[MissionV2] Failed to tell the orchestrator that an agent turn failed',
      { missionId: identity.missionId, sessionId, reason, cause: error }
    );
  }
}
