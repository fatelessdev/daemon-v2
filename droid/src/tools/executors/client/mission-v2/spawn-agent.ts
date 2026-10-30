import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  MissionMachineTargetKind,
  MissionV2SessionKind,
  LISTENER_ITEM_MAX_LENGTH,
} from '@factory/common/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { clampAutonomyLevelToMax } from '@factory/utils/autonomy';
import { getComputerStartFolder } from '@factory/utils/computers';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
  upsertMissionV2SessionTag,
} from '@factory/utils/session';

import { DelegationCore } from '@/services/delegation/DelegationCore';
import { recordMissionAgentTitle } from '@/services/mission-v2/agentTitles';
import { MissionAgentSpawnPhase } from '@/services/mission-v2/enums';
import {
  findListener,
  requireMissionSpaceId,
} from '@/services/mission-v2/listeners';
import {
  getMissionComputer,
  getMissionLocalComputerId,
  provisionMissionComputer,
  resolveSpawnAgentMachine,
} from '@/services/mission-v2/machines';
import {
  isMultiMachineMission,
  readMissionSessionPrivacyLevel,
} from '@/services/mission-v2/session';
import { trackMissionAgentSpawn } from '@/services/mission-v2/telemetry';
import type { MissionAgentSpawnProgress } from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { generateUUID } from '@/utils/uuid';

import type {
  MissionV2SessionTagMetadata,
  ListenerItem,
} from '@factory/common/session';
import type {
  SpawnAgentInput,
  SpawnAgentResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength
    ? `${value.slice(0, maxLength - 1).trimEnd()}…`
    : value;
}

/**
 * The item as stamped on the agent's tag. Every listing carries the tag, so
 * free text is cut to its limit instead of failing the spawn.
 */
function toTaggedListenerItem(item: ListenerItem): ListenerItem {
  const limits = LISTENER_ITEM_MAX_LENGTH;
  return {
    source: item.source,
    ...(item.label ? { label: truncate(item.label, limits.label) } : {}),
    id: item.id,
    title: truncate(item.title, limits.title),
    ...(item.url ? { url: item.url } : {}),
    ...(item.details
      ? { details: truncate(item.details, limits.details) }
      : {}),
  };
}

/** The steps of one agent spawn, reporting each phase as it starts. */
async function startMissionAgentSession({
  identity,
  dependencies,
  title,
  prompt,
  targetLabel,
  sessionId,
  listenerId,
  listenerItem,
  requestedAutonomyLevel,
  progress,
}: {
  identity: Extract<
    MissionV2SessionTagMetadata,
    { kind: MissionV2SessionKind.Orchestrator }
  >;
  dependencies: CliClientToolDependencies;
  title: string;
  prompt: string;
  targetLabel: string | undefined;
  sessionId: string;
  listenerId: string | undefined;
  /** The listener's item the agent handles; only with `listenerId`. */
  listenerItem: ListenerItem | undefined;
  requestedAutonomyLevel: AutonomyLevel | undefined;
  progress: MissionAgentSpawnProgress;
}): Promise<string> {
  const machine = resolveSpawnAgentMachine({
    machines: identity.machines,
    defaultMachineLabel: identity.defaultMachineLabel,
    target: targetLabel,
  });
  const sessionService = getSessionService();
  const context = dependencies.sessionExecutionContext;
  const transcriptPath =
    context?.transcriptPath ??
    sessionService.getSessionTranscriptPath(dependencies.sessionId);
  // Without a captured execution context the run settings come from the
  // orchestrator session; left to the target machine's defaults, a headless
  // agent would stall on its first approval.
  const autonomyLevel = clampAutonomyLevelToMax(
    requestedAutonomyLevel ??
      context?.autonomyLevel ??
      sessionService.getAutonomyLevel(),
    getSettingsService().getMaxAutonomyLevel()
  );
  const autoRejectPermissionRequests =
    context?.autoRejectPermissionRequests ??
    sessionService.autoRejectPermissionRequests();
  const disableBuiltinSkills =
    context?.disableBuiltinSkills ??
    (sessionService.areBuiltinSkillsDisabled() ? true : undefined);
  const sessionSource = context
    ? context.sessionSource
    : sessionService.getSessionSource();
  const sessionLocation = context
    ? context.sessionLocation
    : sessionService.getSessionLocation();
  const privacyLevel = await readMissionSessionPrivacyLevel(transcriptPath);
  // The mission's agent model settings come from the identity, so a change
  // reaches the next spawn; unset, the agent starts on its machine's default
  // model. The target daemon treats the pick like any pinned model: an id it
  // does not know or that policy blocks lands on an allowed fallback (with a
  // notice in the agent session), and a policy that leaves no usable model
  // fails the spawn.
  // A Script program runs on the tags captured when it started, but the
  // settings can change while it waits; the live tag wins when it is still
  // this mission's orchestrator, so another session's tags never leak in.
  const liveIdentity = context
    ? getMissionV2SessionTagMetadata(sessionService.getCurrentSessionTags())
    : identity;
  const { agentModel, agentReasoningEffort } =
    liveIdentity?.kind === MissionV2SessionKind.Orchestrator &&
    liveIdentity.missionId === identity.missionId
      ? liveIdentity
      : identity;
  const isMultiMachine = isMultiMachineMission(identity);
  const localComputerId = await getMissionLocalComputerId();
  if (isMultiMachine && !localComputerId) {
    throw new MetaError(
      'Multi-machine workstreams require Remote Control on the orchestrator computer',
      {
        missionId: identity.missionId,
        reason: 'orchestrator_remote_access_disabled',
      }
    );
  }
  const target = machine?.target;
  const runsElsewhere =
    target?.kind === MissionMachineTargetKind.Template ||
    (target?.kind === MissionMachineTargetKind.Computer &&
      target.computerId !== localComputerId);
  progress.setTarget(
    runsElsewhere && target ? target.kind : MissionMachineTargetKind.Local
  );
  if (runsElsewhere) progress.enter(MissionAgentSpawnPhase.Provision);
  const computer =
    target?.kind === MissionMachineTargetKind.Template
      ? await provisionMissionComputer({
          templateId: target.templateId,
          sessionId,
          signal: dependencies.abortSignal,
        })
      : target?.kind === MissionMachineTargetKind.Computer &&
          target.computerId !== localComputerId
        ? await getMissionComputer(target.computerId)
        : undefined;
  // The agent attaches to the Mission's shared space from its own tag,
  // which works on any machine, and the tag is never updated after spawn;
  // finish creating the space first, even inside the retry delay.
  progress.enter(MissionAgentSpawnPhase.PrepareSpace);
  await getSpaceSyncService().prepareMissionSession(identity.missionId, {
    ignoreRetryDelay: true,
  });
  const spaceId = getMissionV2SpaceId(sessionService.getCurrentSessionTags());
  const core = new DelegationCore(computer);
  if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
  progress.enter(MissionAgentSpawnPhase.Connect);
  await core.connect();
  progress.enter(MissionAgentSpawnPhase.SessionInit);
  await core.initializeSession({
    sessionId,
    cwd: computer
      ? getComputerStartFolder(computer)
      : dependencies.workingDirectoryFullPath,
    title,
    tags: upsertMissionV2SessionTag(undefined, {
      metadata: {
        kind: MissionV2SessionKind.Agent,
        missionId: identity.missionId,
        ...(isMultiMachine && localComputerId
          ? { orchestratorComputerId: localComputerId }
          : {}),
        ...(target?.kind === MissionMachineTargetKind.Template
          ? { templateId: target.templateId }
          : {}),
        ...(listenerId ? { listenerId } : {}),
        ...(listenerId && listenerItem
          ? { listenerItem: toTaggedListenerItem(listenerItem) }
          : {}),
        // Taken up at spawn, so the agent's turns switch only on a later change.
        ...(agentModel !== undefined && { agentModel }),
        ...(agentReasoningEffort !== undefined && { agentReasoningEffort }),
      },
      spaceId,
      // What the agent follows until it reads the orchestrator's own record.
      cloudSync: getSettingsService().getCloudSessionSyncConsent().enabled,
    }),
    privacyLevel,
    callingMetadata: {
      callingSessionId: identity.missionId,
      callingToolUseId: dependencies.toolCallId,
    },
    ...(agentModel !== undefined && { modelId: agentModel }),
    ...(agentReasoningEffort !== undefined && {
      reasoningEffort: agentReasoningEffort,
    }),
    // Agents run as plain autonomous sessions, not in Mission mode like the
    // orchestrator.
    interactionMode: DroidInteractionMode.Auto,
    autonomyLevel,
    autoRejectPermissionRequests,
    ...(disableBuiltinSkills !== undefined && { disableBuiltinSkills }),
    sessionSource,
    sessionLocation,
  });
  dependencies.onSideEffectCommitted?.();
  recordMissionAgentTitle(identity.missionId, sessionId, title);
  progress.enter(MissionAgentSpawnPhase.OpeningPrompt);
  try {
    await core.addUserMessage({
      sessionId,
      messageId: sessionId,
      text: prompt,
      sender: {
        kind: MissionV2SessionKind.Orchestrator,
        sessionId: identity.missionId,
      },
    });
  } catch (error) {
    // The session exists but idle; a repeated SpawnAgent would start a second
    // agent, so point the model at the path that delivers the prompt here.
    throw new MetaError(
      `Agent "${title}" was created as session ${sessionId} but its opening prompt was not delivered: ${error instanceof Error ? error.message : String(error)}. Send it with SendMessage({ sessionId: "${sessionId}", message }) instead of spawning again.`,
      {
        missionId: identity.missionId,
        sessionId,
        reason: 'agent_opening_prompt_undelivered',
        cause: error,
      }
    );
  }
  return sessionId;
}

/**
 * Starts one mission agent as a new session and delivers its opening prompt.
 * The one spawn path for every orchestrator tool that creates an agent; the
 * tag it stamps is never updated afterwards, so everything the agent's
 * identity carries (such as its listener) is decided here.
 */
export async function spawnMissionAgent({
  identity,
  dependencies,
  title,
  prompt,
  target: targetLabel,
  sessionId = generateUUID(),
  listenerId,
  listenerItem,
  autonomyLevel: requestedAutonomyLevel,
  preflight,
}: {
  identity: MissionV2SessionTagMetadata;
  dependencies: CliClientToolDependencies;
  title: string;
  prompt: string;
  target?: string;
  /** Preset when the caller needs the id before the session exists. */
  sessionId?: string;
  listenerId?: string;
  /** The listener's item the agent handles; only with `listenerId`. */
  listenerItem?: ListenerItem;
  /** Replaces the level inherited from the orchestrator. */
  autonomyLevel?: AutonomyLevel;
  /**
   * The caller's own checks, run inside the tracked spawn so a refusal
   * counts as a failed spawn.
   */
  preflight?: () => Promise<void>;
}): Promise<string> {
  if (identity.kind !== MissionV2SessionKind.Orchestrator) {
    throw new MetaError('Only the workstream orchestrator can spawn agents');
  }
  return trackMissionAgentSpawn(
    { agentSessionId: sessionId, signal: dependencies.abortSignal },
    async (progress) => {
      await preflight?.();
      return startMissionAgentSession({
        identity,
        dependencies,
        title,
        prompt,
        targetLabel,
        sessionId,
        listenerId,
        listenerItem,
        requestedAutonomyLevel,
        progress,
      });
    }
  );
}

/** Refuses a listenerId this mission cannot attach an agent to. */
async function assertMissionListener(
  identity: MissionV2SessionTagMetadata,
  listenerId: string
): Promise<void> {
  if (!getFlag(FactoryFeatureFlags.Listeners)) {
    throw new MetaError(
      'Listeners are not enabled, so SpawnAgent does not take a listenerId here. Spawn the agent without it.',
      { reason: 'listeners_disabled' }
    );
  }
  const spaceId = await requireMissionSpaceId(identity);
  if (!(await findListener(spaceId, listenerId))) {
    throw new MetaError(
      'No listener in this workstream has that listenerId. Use the listenerId from the listener-item message, or omit it for an agent outside any listener.',
      { missionId: identity.missionId, reason: 'unknown_listener' }
    );
  }
}

async function spawnAgent({
  identity,
  dependencies,
  parameters,
}: {
  identity: MissionV2SessionTagMetadata;
  dependencies: CliClientToolDependencies;
  parameters: SpawnAgentInput;
}): Promise<SpawnAgentResult> {
  const { listenerId, listenerItem } = parameters;
  if (listenerItem !== undefined && listenerId === undefined) {
    throw new MetaError(
      'listenerItem describes the item a listener sent, so it needs the listenerId from the same listener-item message.',
      { missionId: identity.missionId, reason: 'listener_item_without_id' }
    );
  }
  // Every spawn is a new agent; the title is a label, not an identity.
  const sessionId = await spawnMissionAgent({
    identity,
    dependencies,
    title: parameters.title,
    prompt: parameters.prompt,
    target: parameters.target,
    listenerId,
    listenerItem,
    // A listener item agent runs unattended, so it starts at High whatever
    // level the user runs the orchestrator at.
    ...(listenerId !== undefined && {
      autonomyLevel: AutonomyLevel.High,
      preflight: () => assertMissionListener(identity, listenerId),
    }),
  });
  return { sessionId };
}

export class SpawnAgentExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SpawnAgentResult,
  never,
  SpawnAgentInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: SpawnAgentInput
  ): AsyncGenerator<DraftToolFeedback<SpawnAgentResult>> {
    return runMissionTool(dependencies, {
      allowedKinds: [MissionV2SessionKind.Orchestrator],
      action: (identity) => spawnAgent({ identity, dependencies, parameters }),
    });
  }
}
