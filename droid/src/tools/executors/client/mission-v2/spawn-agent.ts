import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import {
  SHARED_FOLDER_REFUSAL_MESSAGES,
  SharedFolderRefusalMessageKey,
} from '@factory/common/organization';
import {
  MissionV2SessionKind,
  WorkstreamTaskStatus,
} from '@factory/common/session';
import { SpawnAgentInputSchema } from '@factory/droid-core/tools/definitions';
import {
  buildStartedByTopLevelTag,
  MissionMachineTargetKind,
} from '@factory/droid-sdk-core/protocol/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { TOOL_LLM_ID_SPAWN_AGENT } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { resolveAuthedUser } from '@factory/runtime/auth';
import { resolveWorkstreamSharedFolder } from '@factory/runtime/cli/home';
import { isPressureBand } from '@factory/runtime/host';
import { CredentialAvailability } from '@factory/utils/api';
import {
  getComputerStartFolder,
  isByomProvider,
} from '@factory/utils/computers';
import { findErrorCause } from '@factory/utils/errors';
import { buildWorktreePromptSlug } from '@factory/utils/git';
import { isCustomModelID } from '@factory/utils/llm';
import { isMissionMachineElsewhere } from '@factory/utils/mission';
import { getCleanClonePath } from '@factory/utils/mission/cleanClones';
import { taskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import { isSharedFolderAllowed } from '@factory/utils/organization/compliance/utils';
import {
  buildAutomationRunContextTag,
  buildProfileInstructionsMessage,
  getAmbientModeSessionTags,
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
  isAmbientModeOffForSession,
  isMissionV2EvidenceOn,
  upsertMissionV2SessionTag,
} from '@factory/utils/session';

import { BackendClient } from '@/api/BackendClient';
import {
  getMissionApiErrorMessage,
  readWorkstreamInstructions,
} from '@/api/missions';
import { getRuntimeAuthConfig } from '@/environment';
import { getDiskAdmission } from '@/runtime/agent/DiskAdmission';
import { relayClientCapabilities } from '@/services/askUser/queuedAskUser';
import {
  recordMissionAgentSpawn,
  settleOwedProfileInstructions,
} from '@/services/mission-v2/agentTitles';
import {
  MissionAgentSpawnPhase,
  SpawnAgentTaskIdMode,
} from '@/services/mission-v2/enums';
import {
  MissionAgentComputerUndeletedError,
  MissionComputerNotConnectedError,
  MissionHostResourcesExhaustedError,
  MissionToolError,
  MissionToolInputError,
} from '@/services/mission-v2/errors';
import {
  canPlaceOnFreshComputer,
  deleteMissionComputerWithBoundedWait,
  describeUnconfirmedDeletion,
  getEnforceableMissionMachineRemovals,
  getMissionMachineComputer,
  getMissionOrchestratorReach,
  provisionMissionComputer,
  resolveSpawnAgentMachine,
} from '@/services/mission-v2/machines';
import { isLocalOnlyDeployment } from '@/services/mission-v2/mode';
import { getHackbotChildInheritance } from '@/services/mission-v2/profile';
import { getMissionMachineRemovalEnforcer } from '@/services/mission-v2/removal';
import {
  isMultiMachineMission,
  readMissionSessionPrivacyLevel,
} from '@/services/mission-v2/session';
import {
  readCallerModel,
  readCallerRunSettings,
  startDelegatedSession,
} from '@/services/mission-v2/startSession';
import {
  unwatchFailedWork,
  watchStartingWork,
} from '@/services/mission-v2/startWork';
import {
  getSpawnAgentTaskIdMode,
  linkTaskHandOff,
  prependTaskBlock,
  readTaskForHandOff,
} from '@/services/mission-v2/tasks';
import { trackMissionAgentSpawn } from '@/services/mission-v2/telemetry';
import type {
  MissionAgentSpawnProgress,
  TaskHandOff,
} from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import {
  readLiveMissionLeadIdentity,
  runMissionTool,
} from '@/tools/executors/client/mission-v2/run-mission-tool';
import { getToolAutomationRunContext } from '@/tools/executors/client/utils/protectedWritePath';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { generateUUID } from '@/utils/uuid';

import type {
  SpawnAgentInput,
  SpawnAgentResult,
} from '@factory/droid-core/tools/definitions';
import type { SpawnAgentIsolation } from '@factory/droid-core/tools/definitions/mission-v2/schema';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type {
  MissionMachine,
  MissionV2LeadTagMetadata,
} from '@factory/droid-sdk-core/protocol/session';

/**
 * Whether every agent of the workstream runs on this machine: nothing beyond
 * it can be reached, or its shared folder is a directory here, or will be. A
 * folder the orchestrator's first turn hasn't set up yet is set up first, so
 * the answer doesn't depend on whether that turn got there before this call.
 */
async function runsOnOneMachine(
  orchestratorSessionId: string
): Promise<boolean> {
  if (isLocalOnlyDeployment()) return true;
  /** Whether the folder is a directory here; undefined while it isn't set up. */
  const isHere = async (): Promise<boolean | undefined> => {
    // An attached Prem space can't move, whatever the organization allows
    // now. The tag read below may not name it, because saving the space to
    // the tag can fail after attaching it.
    if (
      await getSpaceSyncService().hasMissionAttachment(orchestratorSessionId)
    ) {
      return false;
    }
    const tags = getSessionService().getCurrentSessionTags();
    // Only this workstream's orchestrator tag names its space.
    const spaceId =
      getMissionV2SessionTagMetadata(tags)?.missionId === orchestratorSessionId
        ? getMissionV2SpaceId(tags)
        : undefined;
    const folder = await resolveWorkstreamSharedFolder({
      orchestratorSessionId,
      spaceId,
    });
    return folder.kind === 'none' ? undefined : folder.kind === 'local';
  };
  const before = await isHere();
  if (before !== undefined) return before;
  await getSpaceSyncService().prepareMissionSession(orchestratorSessionId, {
    ignoreRetryDelay: true,
  });
  return (
    (await isHere()) ??
    // Setup failed, as when the directory couldn't be created. Where the
    // folder will live is still the organization's call, so an org that
    // keeps folders off Prem doesn't let the agent run elsewhere meanwhile.
    !isSharedFolderAllowed(
      await getSettingsService().getOrgSharedFolderPolicy()
    )
  );
}

/**
 * The custom instructions of the agent profile the workstream runs as, which
 * its agents follow as its orchestrator does. Only a workstream has them, so
 * a top-level session asks for none. A workstream runs as a profile only
 * under a service account's credential, and agent profiles live on Prem
 * alone. So an orchestrator asks for none when it has no credential, or when
 * its identity is confirmed and it is a person's or its deployment has no
 * Prem host. One whose identity did not resolve asks, and the server answers
 * for the workstream. A failed read fails the spawn: an agent started
 * meanwhile would work without them.
 */
async function readProfileInstructions(
  lead: MissionV2LeadTagMetadata,
  signal: AbortSignal | undefined
): Promise<string | undefined> {
  if (lead.kind !== MissionV2SessionKind.Orchestrator) return undefined;
  const orchestratorSessionId = lead.missionId;
  if (isLocalOnlyDeployment()) return undefined;
  const identity = await resolveAuthedUser(getRuntimeAuthConfig());
  if (identity.availability === CredentialAvailability.Absent) return undefined;
  const confirmed = identity.availability === CredentialAvailability.Present;
  if (confirmed && identity.user.principalKind === 'human') return undefined;
  try {
    if (confirmed && !(await new BackendClient().resolvePremBaseHost())) {
      return undefined;
    }
    return await readWorkstreamInstructions(orchestratorSessionId, { signal });
  } catch (cause) {
    if (signal?.aborted) throw new ToolAbortError();
    throw new MetaError(
      `The instructions of the agent profile this workstream runs as could not be read, so no agent was started: ${getMissionApiErrorMessage(cause)}. Try again.`,
      {
        missionId: orchestratorSessionId,
        reason: 'profile_instructions_unreadable',
        cause,
      }
    );
  }
}

/**
 * Daemon (Hackbot ADR-0003): the per-agent launch options `SpawnAgent`
 * takes beyond Factory's. All omitted, the spawn is exactly Factory's.
 */
export type AgentLaunchOptions = Pick<
  SpawnAgentInput,
  | 'model'
  | 'reasoningEffort'
  | 'allowedSkills'
  | 'allowedTools'
  | 'toolExecutionMode'
  | 'droidShieldEnabled'
  | 'isolation'
  | 'detachSpace'
  | 'maxDelegationDepth'
>;

const execFileAsync = promisify(execFile);

/** The repository `cwd` is in, or a refusal naming the isolation asked for. */
async function requireGitRepoRoot(
  cwd: string,
  isolation: SpawnAgentIsolation
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd }
    );
    const root = stdout.trim();
    if (root) return root;
  } catch {
    // Not a repository; refused below.
  }
  throw new MetaError(
    `isolation "${isolation}" needs the workstream's folder to be in a git repository, and ${cwd} is not. Spawn the agent with isolation "shared" instead.`,
    { reason: 'agent_isolation_not_a_repository' }
  );
}

/**
 * A fresh local clone of the repository `cwd` is in, made before the agent's
 * session exists so the session starts there. Only committed history comes
 * along: nothing untracked or uncommitted in the orchestrator's checkout.
 */
async function createCleanClone(
  cwd: string,
  sessionId: string
): Promise<string> {
  const repoRoot = await requireGitRepoRoot(cwd, 'clean-clone');
  const clonePath = getCleanClonePath(sessionId);
  await fs.promises.mkdir(path.dirname(clonePath), { recursive: true });
  try {
    await execFileAsync('git', [
      'clone',
      '--quiet',
      '--no-hardlinks',
      '--',
      repoRoot,
      clonePath,
    ]);
  } catch (error) {
    throw new MetaError(
      `Could not clone ${repoRoot} for the agent: ${error instanceof Error ? error.message : String(error)}`,
      { reason: 'agent_clean_clone_failed', cause: error }
    );
  }
  return clonePath;
}

/**
 * The steps of one agent spawn, reporting each phase as it starts, and the
 * task `taskId` names, whose block opens the prompt.
 */
async function startMissionAgentSession({
  identity,
  dependencies,
  title,
  prompt,
  taskId,
  targetLabel,
  unattended,
  sessionId,
  launch,
  progress,
}: {
  identity: MissionV2LeadTagMetadata;
  dependencies: CliClientToolDependencies;
  title: string;
  prompt: string;
  taskId: string | undefined;
  targetLabel: string | undefined;
  unattended: boolean;
  sessionId: string;
  launch: AgentLaunchOptions;
  progress: MissionAgentSpawnProgress;
}): Promise<{ result: SpawnAgentResult; handOff: TaskHandOff | undefined }> {
  // Daemon (Hackbot ADR-0003): a detached agent must not work in the
  // orchestrator's folder, where the orchestrator's notes are; it gets a
  // worktree unless asked for a clone.
  const detachSpace = launch.detachSpace === true;
  const isolation: SpawnAgentIsolation =
    launch.isolation ?? (detachSpace ? 'worktree' : 'shared');
  if (detachSpace && isolation === 'shared') {
    throw new MetaError(
      'detachSpace keeps the agent away from the orchestrator\'s files, so it cannot share the orchestrator\'s folder. Spawn it with isolation "worktree" or "clean-clone".',
      { reason: 'detached_agent_shared_folder' }
    );
  }
  const sessionService = getSessionService();
  const {
    transcriptPath,
    autonomyLevel,
    autoRejectPermissionRequests,
    disableBuiltinSkills: callerDisableBuiltinSkills,
    sessionSource,
    sessionLocation,
    callerTags: orchestratorTags,
  } = readCallerRunSettings(dependencies, { unattended });
  // Daemon (Hackbot HQ): what an agent takes over from a Hackbot lead.
  const inherited = getHackbotChildInheritance('agent', sessionService);
  const disableBuiltinSkills =
    inherited.disableBuiltinSkills ?? callerDisableBuiltinSkills;
  const currentIdentity = getMissionV2SessionTagMetadata(
    sessionService.getCurrentSessionTags()
  );
  const isLiveOrchestrator =
    currentIdentity?.kind === MissionV2SessionKind.Orchestrator &&
    currentIdentity.missionId === identity.missionId;
  const swapRestore = isLiveOrchestrator
    ? sessionService.getStandardModelsToRestore()?.restore
    : undefined;
  const privacyLevel = await readMissionSessionPrivacyLevel(transcriptPath);
  // The mission's agent model settings come from the identity, so a change
  // reaches the next spawn; unset, the agent starts on the orchestrator's
  // current model and effort, as a Task subagent does, rather than on its
  // machine's default. The target daemon treats the pick like any pinned
  // model: an id it does not know or that policy blocks lands on an allowed
  // fallback (with a notice in the agent session), and a policy that leaves no
  // usable model fails the spawn.
  const isOrchestrator = identity.kind === MissionV2SessionKind.Orchestrator;
  const liveSettings = readLiveMissionLeadIdentity(identity);
  // While the Droid Core swap pins agents left on the default (recorded as
  // null), a new agent starts as it would without the pin, on the
  // orchestrator's Standard model and the agent effort the swap replaced, and
  // takes the pin up at its first turn as running agents do, so it remembers
  // the model and effort to return to.
  const isSwapPin =
    liveSettings?.agentModel !== undefined && swapRestore?.agentModel === null;
  const { agentModel, agentReasoningEffort } = isSwapPin
    ? { agentReasoningEffort: swapRestore?.agentReasoningEffort }
    : { ...liveSettings };
  let machine = resolveSpawnAgentMachine({
    machines: liveSettings?.machines,
    removedMachines: liveSettings?.removedMachines,
    defaultMachineLabel: liveSettings?.defaultMachineLabel,
    target: targetLabel,
  });
  function assertLivePlacement(): void {
    if (!machine) return;
    const latestIdentity = readLiveMissionLeadIdentity(identity);
    resolveSpawnAgentMachine({
      machines: latestIdentity.machines,
      removedMachines: latestIdentity.removedMachines,
      target: machine.label,
    });
  }
  const parentModel =
    isSwapPin && swapRestore?.model !== undefined
      ? {
          modelId: swapRestore.model,
          reasoningEffort: swapRestore.reasoningEffort,
        }
      : readCallerModel(dependencies);
  // After every setting above is read, so a session switch during the read
  // can't change them, and before any agent is created, so a bad id starts
  // nothing.
  const handOff =
    taskId === undefined
      ? undefined
      : await readTaskForHandOff(identity.missionId, taskId);
  const profileInstructions = await readProfileInstructions(
    identity,
    dependencies.abortSignal
  );
  const openingPrompt = handOff
    ? prependTaskBlock(handOff, { missionId: identity.missionId }, prompt)
    : prompt;
  const orchestratorReach = await getMissionOrchestratorReach();
  const localComputerId = orchestratorReach.computerId;
  const isElsewhere = (candidate: MissionMachine | undefined) =>
    candidate !== undefined &&
    isMissionMachineElsewhere(candidate.target, localComputerId);
  const hasOtherMachines = isMultiMachineMission(liveSettings);
  // Machines saved before the folder existed don't make the workstream
  // multi-machine: every agent runs here, so none needs a route back.
  const oneMachine =
    (hasOtherMachines || isElsewhere(machine)) &&
    (await runsOnOneMachine(identity.missionId));
  const isMultiMachine = hasOtherMachines && !oneMachine;
  if (oneMachine && isElsewhere(machine)) {
    if (targetLabel !== undefined) {
      throw new MetaError(
        SHARED_FOLDER_REFUSAL_MESSAGES[
          SharedFolderRefusalMessageKey.OneMachineTarget
        ],
        { missionId: identity.missionId, reason: 'one_machine_workstream' }
      );
    }
    // A default machine saved before the folder existed; refusing it would
    // tell the model to omit the target it already omitted.
    machine = undefined;
  }
  if (isMultiMachine && orchestratorReach.reason !== undefined) {
    throw new MetaError(
      isOrchestrator
        ? 'Multi-machine workstreams require Remote Control on the orchestrator computer'
        : 'Agents on other machines require Remote Control on your own computer',
      { missionId: identity.missionId, reason: orchestratorReach.reason }
    );
  }
  const target = machine?.target;
  const runsElsewhere = isElsewhere(machine);
  if (runsElsewhere && isolation === 'clean-clone') {
    throw new MetaError(
      'isolation "clean-clone" clones on the orchestrator\'s machine, so it cannot run on another machine. Use isolation "worktree" there, or omit target.',
      { reason: 'agent_clean_clone_remote' }
    );
  }
  progress.setTarget(
    runsElsewhere && target ? target.kind : MissionMachineTargetKind.Local
  );
  // A custom model is configured per machine, so another machine usually
  // lacks the orchestrator's; it then starts on its own defaults, effort
  // included unless a pinned model needs one, since that effort was picked
  // for the orchestrator's model.
  const inheritedModel =
    parentModel?.modelId !== undefined &&
    (!runsElsewhere || !isCustomModelID(parentModel.modelId))
      ? parentModel
      : undefined;
  // TODO: Inherit spec mode's model and effort once missions support spec mode.
  const modelId = agentModel ?? inheritedModel?.modelId;
  const reasoningEffort =
    agentReasoningEffort ??
    (agentModel !== undefined || inheritedModel !== undefined
      ? parentModel?.reasoningEffort
      : undefined);
  if (runsElsewhere) progress.enter(MissionAgentSpawnPhase.Provision);
  const computer =
    machine?.target.kind === MissionMachineTargetKind.Template
      ? await provisionMissionComputer({
          templateId: machine.target.templateId,
          sessionId,
          machineLabel: machine.label,
          size: machine.target.size,
          signal: dependencies.abortSignal,
        })
      : machine &&
          target?.kind === MissionMachineTargetKind.Computer &&
          target.computerId !== localComputerId
        ? await getMissionMachineComputer({
            computerId: target.computerId,
            machine,
            machines: liveSettings.machines ?? [],
          })
        : undefined;
  // Nothing runs on a computer provisioned for this agent until its session
  // is requested, and nothing lists it, so a spawn that fails before then
  // deletes it. From the request on, the session may exist even when the
  // request fails, so the computer is kept.
  let sessionRequested = false;
  async function discardUnusedComputer(error: unknown): Promise<never> {
    if (
      sessionRequested ||
      target?.kind !== MissionMachineTargetKind.Template ||
      !computer
    ) {
      throw error;
    }
    const deleted = await deleteMissionComputerWithBoundedWait(computer.id, {
      logContext: { missionId: identity.missionId, sessionId },
      stopWaiting: dependencies.abortSignal,
      keepIfInUse: { ownSessionId: sessionId },
    });
    if (
      deleted ||
      error instanceof ToolAbortError ||
      dependencies.abortSignal?.aborted
    ) {
      throw error;
    }
    const missionError = findErrorCause(
      error,
      (cause) => cause instanceof MissionToolError
    );
    throw new MissionAgentComputerUndeletedError({
      computerId: computer.id,
      failure:
        missionError instanceof MissionToolError
          ? missionError.toolMessage
          : getMissionApiErrorMessage(error),
      notice: describeUnconfirmedDeletion(computer.id),
      cause: error,
    });
  }
  const band = computer
    ? computer.disk?.band
    : await getDiskAdmission().getBand(dependencies.workingDirectoryFullPath);
  const targetId = computer?.id ?? localComputerId;
  const messageTool =
    identity.kind === MissionV2SessionKind.TopLevel
      ? 'MessageSession'
      : 'SendMessage';
  // Everything the model is told about this computer names it this way.
  const targetIdentity = {
    id: targetId,
    description: [
      computer
        ? 'computer'
        : isOrchestrator
          ? "the orchestrator's own computer"
          : 'your own computer',
      computer?.name && `"${computer.name}"`,
      targetId && `(computer id ${targetId})`,
    ]
      .filter(Boolean)
      .join(' '),
  };
  // The band only words the guidance. The target's own admission, which
  // bands a fresh reading, is what refuses: a computer's reported band stays
  // Full for a while after its disk recovers. It names only the computers
  // this workstream can place its next agents on.
  const placement = canPlaceOnFreshComputer({
    machines: identity.machines,
    oneMachine,
    localComputerId,
  })
    ? ' Prefer another computer or a fresh template computer for further agents.'
    : !oneMachine && identity.machines?.some(isElsewhere)
      ? ' Prefer another computer for further agents.'
      : '';
  const systemReminder = isPressureBand(band)
    ? `Disk space is low on ${targetIdentity.description}.${placement}`
    : undefined;
  // The agent attaches to the Mission's shared space from its own tag,
  // which works on any machine, and the tag is never updated after spawn;
  // finish creating the space first, even inside the retry delay.
  // Daemon (Hackbot ADR-0003): a detached agent never attaches to it.
  let spaceId: string | undefined;
  if (!detachSpace) {
    progress.enter(MissionAgentSpawnPhase.PrepareSpace);
    spaceId = await getSpaceSyncService()
      .prepareMissionSession(identity.missionId, { ignoreRetryDelay: true })
      .catch(discardUnusedComputer);
  }
  // Daemon (Hackbot ADR-0003): SpawnAgent's per-agent launch options.
  const baseCwd = computer
    ? getComputerStartFolder(computer)
    : dependencies.workingDirectoryFullPath;
  if (isolation === 'worktree' && !computer) {
    await requireGitRepoRoot(baseCwd, isolation).catch(discardUnusedComputer);
  }
  const cwd =
    isolation === 'clean-clone'
      ? await createCleanClone(baseCwd, sessionId)
      : baseCwd;
  const launchModelId = launch.model ?? modelId;
  const launchReasoningEffort = launch.reasoningEffort ?? reasoningEffort;
  const disabledToolIds = [
    ...(launch.maxDelegationDepth === 0 ? [taskCliTool.id] : []),
    ...(inherited.disabledToolIds ?? []),
  ];
  const droidShieldEnabled =
    launch.droidShieldEnabled ?? inherited.droidShieldEnabled;
  const runContext = getToolAutomationRunContext(dependencies);
  // Only a Remote Control computer is brought online by its owner; Factory
  // wakes a managed one, so the advice would not apply to it.
  const remoteControlMachineLabel =
    computer && isByomProvider(computer.providerType)
      ? machine?.label
      : undefined;
  await startDelegatedSession({
    computer,
    dependencies,
    // Provisioning and connecting may outlive a machine's removal. A removal
    // that lands after this check applies to the admitted agent as to any
    // other agent on that machine.
    beforeSessionInit: async () => {
      assertLivePlacement();
      // Connecting does not end with the spawn, so a spawn cancelled while it
      // connected must not go on to request its session.
      if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
    },
    session: {
      sessionId,
      cwd,
      ...(isolation === 'worktree' && {
        worktree: true,
        worktreePromptSlug: buildWorktreePromptSlug(title),
      }),
      title,
      tags: [
        ...upsertMissionV2SessionTag(undefined, {
          metadata: {
            kind: MissionV2SessionKind.Agent,
            missionId: identity.missionId,
            ...(isMultiMachine && localComputerId
              ? { orchestratorComputerId: localComputerId }
              : {}),
            ...(target?.kind === MissionMachineTargetKind.Template
              ? { templateId: target.templateId }
              : {}),
            ...(runsElsewhere && machine && { machineLabel: machine.label }),
            // Taken up at spawn, so the agent's turns switch only on a later change.
            ...(agentModel !== undefined && { agentModel }),
            ...(agentReasoningEffort !== undefined && { agentReasoningEffort }),
            ...(isMissionV2EvidenceOn(identity) && { evidence: true }),
            ...(detachSpace && { detachedSpace: true as const }),
          },
          spaceId,
          // What the agent follows until it reads the orchestrator's own record.
          cloudSync: getSettingsService().getCloudSessionSyncConsent().enabled,
        }),
        // An agent of an orchestrator that runs for an automation (or for a
        // session that does) edits that automation's memory as the run; the
        // marker, never the run tag, keeps it off the run history.
        ...(runContext ? [buildAutomationRunContextTag(runContext)] : []),
        // Agents follow the workstream creator's ambient mode default.
        ...getAmbientModeSessionTags(
          !isAmbientModeOffForSession(orchestratorTags)
        ),
        ...(identity.kind === MissionV2SessionKind.TopLevel
          ? [buildStartedByTopLevelTag(identity.missionId)]
          : []),
      ],
      clientCapabilities: relayClientCapabilities(identity.missionId),
      privacyLevel,
      callingMetadata: {
        callingSessionId: identity.missionId,
        callingToolUseId: dependencies.toolCallId,
      },
      ...(launchModelId !== undefined && { modelId: launchModelId }),
      ...(launchReasoningEffort !== undefined && {
        reasoningEffort: launchReasoningEffort,
      }),
      ...(launch.allowedSkills !== undefined && {
        allowedSkills: launch.allowedSkills,
      }),
      ...(droidShieldEnabled !== undefined && { droidShieldEnabled }),
      ...(launch.toolExecutionMode !== undefined && {
        toolExecutionMode: launch.toolExecutionMode,
      }),
      ...(launch.allowedTools !== undefined && {
        restrictToolIds: launch.allowedTools,
      }),
      ...(disabledToolIds.length > 0 && { disabledToolIds }),
      ...(inherited.workstreamProfile !== undefined && {
        workstreamProfile: inherited.workstreamProfile,
      }),
      // Agents run as plain autonomous sessions, not in Mission mode like the
      // orchestrator.
      interactionMode: DroidInteractionMode.Auto,
      autonomyLevel,
      autoRejectPermissionRequests,
      ...(disableBuiltinSkills !== undefined && { disableBuiltinSkills }),
      sessionSource,
      sessionLocation,
    },
    profileInstructions: buildProfileInstructionsMessage(
      sessionId,
      profileInstructions
    ),
    openingPrompt,
    sender: {
      kind: identity.kind,
      sessionId: identity.missionId,
    },
    onPhase: (phase) => {
      if (phase === MissionAgentSpawnPhase.SessionInit) sessionRequested = true;
      progress.enter(phase);
    },
    // Owed from the moment the agent exists: a spawn that stops before they
    // are stored sends the model to SendMessage, which stores them first.
    onCreated: () =>
      recordMissionAgentSpawn(
        identity.missionId,
        sessionId,
        title,
        profileInstructions
      ),
    errors: {
      ...(remoteControlMachineLabel !== undefined && {
        computerOffline: (cause: unknown) =>
          new MissionComputerNotConnectedError(targetIdentity, {
            cause,
            machineLabel: remoteControlMachineLabel,
          }),
      }),
      hostResourcesExhausted: (cause, createdSessionId) =>
        new MissionHostResourcesExhaustedError(targetIdentity, {
          cause,
          canTargetAnotherMachine: isMultiMachine,
          messageTool,
          ...(createdSessionId && { sessionId: createdSessionId }),
        }),
      // The session exists but idle; a repeated SpawnAgent would start a
      // second agent, so point the model at the path that delivers the
      // prompt here.
      openingPromptUndelivered: (error) =>
        new MetaError(
          `Agent "${title}" was created as session ${sessionId} but its opening prompt was not delivered: ${error instanceof Error ? error.message : String(error)}. Send it with ${messageTool}({ sessionId: "${sessionId}", message }) instead of spawning again.`,
          {
            missionId: identity.missionId,
            sessionId,
            reason: 'agent_opening_prompt_undelivered',
            cause: error,
          }
        ),
    },
  }).catch(discardUnusedComputer);
  settleOwedProfileInstructions(identity.missionId, sessionId);
  // A registration can follow the edit's empty roster, even after it settled.
  const latest = getMissionV2SessionTagMetadata(
    sessionService.getSessionTags(identity.missionId)
  );
  if (latest && getEnforceableMissionMachineRemovals(latest).length > 0) {
    void getMissionMachineRemovalEnforcer().reconcile();
  }
  return {
    result: { sessionId, ...(systemReminder && { systemReminder }) },
    handOff,
  };
}

/**
 * A warning, not a refusal, for an agent handed a task that is already done
 * or canceled: following up on finished work is legitimate, but new work
 * belongs in a new task.
 */
function describeClosedTaskHandOff({ task }: TaskHandOff): string | undefined {
  if (
    task.status !== WorkstreamTaskStatus.Done &&
    task.status !== WorkstreamTaskStatus.Canceled
  ) {
    return undefined;
  }
  return `Task ${task.id} is ${task.status}. If the agent is doing new work, create a new task for it with CreateTask; if it is reopening this one, set the task's status with UpdateTask.`;
}

/**
 * Starts one mission agent as a new session and delivers its opening prompt.
 * The tag it stamps is never updated afterwards, so everything the agent's
 * identity carries is decided here.
 */
async function spawnAgent({
  identity,
  dependencies,
  parameters,
}: {
  identity: MissionV2LeadTagMetadata;
  dependencies: CliClientToolDependencies;
  parameters: SpawnAgentInput;
}): Promise<SpawnAgentResult> {
  // Input validation passes the raw parameters on, so only this parse
  // applies the schema's trimming.
  const { taskId } = SpawnAgentInputSchema.parse(parameters);
  const unattended = parameters.unattended === true;
  const taskRequired =
    getSpawnAgentTaskIdMode(
      identity.missionId,
      getSessionService().getSessionTags(identity.missionId)
    ) === SpawnAgentTaskIdMode.Required;
  // Every spawn is a new agent; the title is a label, not an identity.
  const sessionId = generateUUID();
  // The task is checked and read inside the tracked spawn, so a missing task
  // counts as a failed spawn.
  const { result, handOff } = await trackMissionAgentSpawn(
    {
      agentSessionId: sessionId,
      signal: dependencies.abortSignal,
      hasTaskId: taskId !== undefined,
    },
    async (progress) => {
      // An unattended agent is exempt: a listener owns a source's automation,
      // and watching a source is not a task.
      if (taskRequired && taskId === undefined && !unattended) {
        throw MissionToolInputError.taskIdRequired(identity.missionId);
      }
      const topLevel =
        identity.kind === MissionV2SessionKind.TopLevel ? identity : undefined;
      // Watched before the opening prompt is sent, so the watch hears the
      // first turn end; the watch list is how a top-level session hears its
      // agents.
      const watched = topLevel
        ? await watchStartingWork(topLevel, sessionId, undefined)
        : undefined;
      try {
        const started = await startMissionAgentSession({
          identity,
          dependencies,
          title: parameters.title,
          prompt: parameters.prompt,
          taskId,
          targetLabel: parameters.target,
          unattended,
          sessionId,
          launch: {
            model: parameters.model,
            reasoningEffort: parameters.reasoningEffort,
            allowedSkills: parameters.allowedSkills,
            allowedTools: parameters.allowedTools,
            toolExecutionMode: parameters.toolExecutionMode,
            droidShieldEnabled: parameters.droidShieldEnabled,
            isolation: parameters.isolation,
            detachSpace: parameters.detachSpace,
            maxDelegationDepth: parameters.maxDelegationDepth,
          },
          progress,
        });
        return { ...started, result: { ...started.result, ...watched } };
      } catch (error) {
        if (topLevel && watched?.watching) {
          await unwatchFailedWork(topLevel, sessionId);
        }
        throw error;
      }
    }
  );

  if (!handOff) return result;

  const notes = [
    result.systemReminder,
    taskRequired ? describeClosedTaskHandOff(handOff) : undefined,
    await linkTaskHandOff(handOff, result.sessionId),
  ].filter((note): note is string => note !== undefined);
  if (notes.length === 0) return result;
  return { ...result, systemReminder: notes.join('\n\n') };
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
      toolName: TOOL_LLM_ID_SPAWN_AGENT,
      action: (identity) => spawnAgent({ identity, dependencies, parameters }),
    });
  }
}
