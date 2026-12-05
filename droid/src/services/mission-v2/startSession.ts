import {
  ConnectionFailureReason,
  findConnectionFailureReason,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import {
  AutonomyLevel,
  InternalErrorDataSchema,
  JsonRpcInternalErrorReason,
} from '@factory/droid-sdk-core/protocol/shared';
import { ToolAbortError } from '@factory/logging/errors';
import { clampAutonomyLevelToMax } from '@factory/utils/autonomy';
import { findErrorCause } from '@factory/utils/errors';

import { airgapChildSettings } from '@/sandbox/hackbotAirgap';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { MissionAgentSpawnPhase } from '@/services/mission-v2/enums';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { CliClientToolDependencies } from '@/tools/types';

import type { Computer } from '@factory/common/api/v0/computers';
import type { MessageSender } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { ProfileInstructionsMessage } from '@factory/utils/session';

type InitializeSessionParams = Parameters<
  DelegationCore['initializeSession']
>[0];

/** Whether a daemon refused the request because its host ran out of resources. */
function isHostResourcesExhausted(error: unknown): boolean {
  const rpcError = findErrorCause(
    error,
    (cause) => cause instanceof JsonRpcRequestError
  );
  return (
    rpcError instanceof JsonRpcRequestError &&
    InternalErrorDataSchema.safeParse(rpcError.error.data).data?.reason ===
      JsonRpcInternalErrorReason.HostResourcesExhausted
  );
}

/**
 * The run settings a session started by a tool takes from the session that
 * calls the tool. Without a captured execution context they come from the
 * calling session; left to the target machine's defaults, a headless session
 * would stall on its first approval. The new session saves the level it
 * starts at, so it inherits the caller's requested level: a confirmation
 * bypass's High would outlive the run in its settings. An unattended session
 * has nobody to answer an approval, so it starts at High whatever level the
 * caller runs at. A Script's captured context holds the level from when the
 * Script started, so while the caller is still the selected session its
 * current level wins: a level changed mid-Script applies to the next spawn.
 */
export function readCallerRunSettings(
  dependencies: CliClientToolDependencies,
  { unattended = false }: { unattended?: boolean } = {}
) {
  const sessionService = getSessionService();
  const context = dependencies.sessionExecutionContext;
  return {
    transcriptPath:
      context?.transcriptPath ??
      sessionService.getSessionTranscriptPath(dependencies.sessionId),
    autonomyLevel: clampAutonomyLevelToMax(
      unattended
        ? AutonomyLevel.High
        : context &&
            sessionService.getCurrentSessionId() !== dependencies.sessionId
          ? context.requestedAutonomyLevel
          : sessionService.getRequestedAutonomyLevel(),
      getSettingsService().getMaxAutonomyLevel()
    ),
    autoRejectPermissionRequests:
      context?.autoRejectPermissionRequests ??
      sessionService.autoRejectPermissionRequests(),
    disableBuiltinSkills:
      context?.disableBuiltinSkills ??
      (sessionService.areBuiltinSkillsDisabled() ? true : undefined),
    sessionSource: context
      ? context.sessionSource
      : sessionService.getSessionSource(),
    sessionLocation: context
      ? context.sessionLocation
      : sessionService.getSessionLocation(),
    /**
     * The caller's tags, read before the first await: a session switch while
     * the new session is prepared would otherwise hand it another session's
     * choices.
     */
    callerTags: context
      ? context.sessionTags
      : sessionService.getCurrentSessionTags(),
  };
}

/**
 * The model and effort the calling session runs on, which an agent it spawns
 * takes unless told otherwise. A Script program's ambient session may not be
 * the caller, so it takes the model the program was started with.
 */
export function readCallerModel(dependencies: CliClientToolDependencies) {
  if (!dependencies.sessionExecutionContext) {
    return getSessionService().getInheritableActiveModelSelection();
  }
  return dependencies.topLevelModel?.id === undefined
    ? undefined
    : {
        modelId: dependencies.topLevelModel.id,
        reasoningEffort: dependencies.topLevelModel.reasoningEffort,
      };
}

/**
 * Creates a session on `computer` (this machine's daemon when omitted)
 * through the relay and delivers its opening prompt. The session exists once
 * `onCreated` runs, so a failure after it names the session rather than
 * inviting a second start.
 */
export async function startDelegatedSession({
  computer,
  dependencies,
  session,
  profileInstructions,
  openingPrompt,
  sender,
  onPhase,
  beforeSessionInit,
  onCreated,
  errors,
}: {
  computer: Computer | undefined;
  dependencies: CliClientToolDependencies;
  session: InitializeSessionParams & { sessionId: string };
  /**
   * The instructions of the agent profile the session's workstream runs as,
   * stored ahead of the opening prompt so the turn it starts reads them.
   */
  profileInstructions?: ProfileInstructionsMessage;
  openingPrompt: string;
  /** Who the opening prompt is from; the user when omitted. */
  sender?: MessageSender;
  onPhase?: (phase: MissionAgentSpawnPhase) => void;
  /** Runs once connected, before the session exists; a throw creates nothing. */
  beforeSessionInit?: () => Promise<void>;
  onCreated?: () => void;
  errors: {
    /** The connect failed classified as computer offline; the connect error when omitted. */
    computerOffline?: (cause: unknown) => Error;
    /** The target refused for lack of resources; `sessionId` once the session exists. */
    hostResourcesExhausted: (cause: unknown, sessionId?: string) => Error;
    /** The session exists but its opening prompt did not reach it. */
    openingPromptUndelivered: (cause: unknown) => Error;
  };
}): Promise<void> {
  const { sessionId } = session;
  const core = new DelegationCore(computer);
  if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
  onPhase?.(MissionAgentSpawnPhase.Connect);
  try {
    await core.connect();
  } catch (error) {
    if (
      errors.computerOffline &&
      findConnectionFailureReason(error) ===
        ConnectionFailureReason.ComputerOffline
    ) {
      throw errors.computerOffline(error);
    }
    throw error;
  }
  await beforeSessionInit?.();
  onPhase?.(MissionAgentSpawnPhase.SessionInit);
  try {
    // Daemon (Hackbot ADR-0003): every session a tool starts from an
    // airgapped run (SpawnAgent, StartSession, StartWorkstream) stays in the
    // airgap; the caller's settings win over anything the tool passed.
    await core.initializeSession({ ...session, ...airgapChildSettings() });
  } catch (error) {
    if (!isHostResourcesExhausted(error)) throw error;
    throw errors.hostResourcesExhausted(error);
  }
  dependencies.onSideEffectCommitted?.();
  onCreated?.();
  try {
    onPhase?.(MissionAgentSpawnPhase.OpeningPrompt);
    if (profileInstructions) {
      await core.addUserMessage({ sessionId, ...profileInstructions });
    }
    await core.addUserMessage({
      sessionId,
      messageId: sessionId,
      text: openingPrompt,
      ...(sender && { sender }),
    });
  } catch (error) {
    throw isHostResourcesExhausted(error)
      ? errors.hostResourcesExhausted(error, sessionId)
      : errors.openingPromptUndelivered(error);
  }
}
