import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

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
import { buildWorktreePromptSlug } from '@factory/utils/git';
import { getCleanClonePath } from '@factory/utils/mission/cleanClones';
import { taskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
  upsertMissionV2SessionTag,
} from '@factory/utils/session';

import {
  HACKBOT_AIRGAP_PROFILE,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { recordMissionAgentTitle } from '@/services/mission-v2/agentTitles';
import { MissionAgentSpawnPhase } from '@/services/mission-v2/enums';
import { getHackbotChildInheritance } from '@/services/mission-v2/profile';
import {
  findListener,
  findLocalListener,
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
import type { SpawnAgentIsolation } from '@factory/droid-core/tools/definitions/mission-v2/schema';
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
  launch,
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
  launch: AgentLaunchOptions;
  progress: MissionAgentSpawnProgress;
}): Promise<string> {
  // A detached agent must not work in the orchestrator's folder, where the
  // orchestrator's notes are; it gets a worktree unless asked for a clone.
  const detachSpace = launch.detachSpace === true;
  const isolation: SpawnAgentIsolation =
    launch.isolation ?? (detachSpace ? 'worktree' : 'shared');
  if (detachSpace && isolation === 'shared') {
    throw new MetaError(
      'detachSpace keeps the agent away from the orchestrator\'s files, so it cannot share the orchestrator\'s folder. Spawn it with isolation "worktree" or "clean-clone".',
      { reason: 'detached_agent_shared_folder' }
    );
  }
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
  const inherited = getHackbotChildInheritance('agent', sessionService);
  const disableBuiltinSkills =
    inherited.disableBuiltinSkills ??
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
  if (runsElsewhere && isolation === 'clean-clone') {
    throw new MetaError(
      'isolation "clean-clone" clones on the orchestrator\'s machine, so it cannot run on another machine. Use isolation "worktree" there, or omit target.',
      { reason: 'agent_clean_clone_remote' }
    );
  }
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
  // finish creating the space first, even inside the retry delay. A
  // detached agent (Daemon, Hackbot ADR-0003) never attaches, so neither
  // the space nor its id is touched for it.
  let spaceId: string | undefined;
  if (!detachSpace) {
    progress.enter(MissionAgentSpawnPhase.PrepareSpace);
    await getSpaceSyncService().prepareMissionSession(identity.missionId, {
      ignoreRetryDelay: true,
    });
    spaceId = getMissionV2SpaceId(sessionService.getCurrentSessionTags());
  }
  const baseCwd = computer
    ? getComputerStartFolder(computer)
    : dependencies.workingDirectoryFullPath;
  // Daemon (Hackbot ADR-0003): the agent's isolated folder exists before its
  // session does, so the session starts in it. A clone is made here; a
  // worktree is made by the target daemon from `worktree: true`, which it
  // resolves before it starts the session (Factory's own worktree launch).
  if (isolation === 'worktree' && !computer) {
    await requireGitRepoRoot(baseCwd, isolation);
  }
  const cwd =
    isolation === 'clean-clone'
      ? await createCleanClone(baseCwd, sessionId)
      : baseCwd;
  // The agent starts on its own pick when given one; its tag still records
  // the workstream's settings as taken up, so only a later change to those
  // switches it.
  const modelId = launch.model ?? agentModel;
  const reasoningEffort = launch.reasoningEffort ?? agentReasoningEffort;
  const disabledToolIds = [
    ...(launch.maxDelegationDepth === 0 ? [taskCliTool.id] : []),
    ...(inherited.disabledToolIds ?? []),
  ];
  const droidShieldEnabled =
    launch.droidShieldEnabled ?? inherited.droidShieldEnabled;
  const core = new DelegationCore(computer);
  if (dependencies.abortSignal?.aborted) throw new ToolAbortError();
  progress.enter(MissionAgentSpawnPhase.Connect);
  await core.connect();
  progress.enter(MissionAgentSpawnPhase.SessionInit);
  await core.initializeSession({
    sessionId,
    cwd,
    ...(isolation === 'worktree' && {
      worktree: true,
      // Named as the workstream lead's own worktree launch names it.
      worktreePromptSlug: buildWorktreePromptSlug(title),
    }),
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
        ...(detachSpace && { detachedSpace: true as const }),
      },
      // Undefined for a detached agent, so its tag names no space.
      spaceId,
      // What the agent follows until it reads the orchestrator's own record.
      cloudSync: getSettingsService().getCloudSessionSyncConsent().enabled,
    }),
    privacyLevel,
    callingMetadata: {
      callingSessionId: identity.missionId,
      callingToolUseId: dependencies.toolCallId,
    },
    ...(modelId !== undefined && { modelId }),
    ...(reasoningEffort !== undefined && { reasoningEffort }),
    // Agents run as plain autonomous sessions, not in Mission mode like the
    // orchestrator.
    interactionMode: DroidInteractionMode.Auto,
    autonomyLevel,
    autoRejectPermissionRequests,
    ...(disableBuiltinSkills !== undefined && { disableBuiltinSkills }),
    // Daemon (Hackbot ADR-0003): per-agent options, each only when given.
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
    // An agent of an airgapped workstream is airgapped too.
    ...(isHackbotAirgapSession(sessionService) && {
      sandboxProfile: HACKBOT_AIRGAP_PROFILE,
      hbCapToken: sessionService.getHbCapToken(),
      hbSandbox: sessionService.getHbSandbox(),
      ...(sessionService.getHbPreCompactHook() !== undefined && {
        hbPreCompactHook: sessionService.getHbPreCompactHook(),
      }),
    }),
    ...(inherited.workstreamProfile !== undefined && {
      workstreamProfile: inherited.workstreamProfile,
    }),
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
  launch = {},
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
  /** Daemon (Hackbot ADR-0003): `SpawnAgent`'s per-agent launch options. */
  launch?: AgentLaunchOptions;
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
        launch,
        progress,
      });
    }
  );
}

/** Refuses a listenerId this mission cannot attach an agent to. */
export async function assertMissionListener(
  identity: MissionV2SessionTagMetadata,
  listenerId: string,
  cwd: string = process.cwd()
): Promise<void> {
  if (isHackbotAirgapSession()) {
    if (!(await findLocalListener(cwd, listenerId))) {
      throw new MetaError(
        'No local listener in this airgapped workstream has that listenerId. Use the listenerId from the listener-item message, or omit it for an agent outside any listener.',
        { missionId: identity.missionId, reason: 'unknown_listener' }
      );
    }
    return;
  }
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
    // A listener item agent runs unattended, so it starts at High whatever
    // level the user runs the orchestrator at.
    ...(listenerId !== undefined && {
      autonomyLevel: AutonomyLevel.High,
      preflight: () =>
        assertMissionListener(
          identity,
          listenerId,
          dependencies.workingDirectoryFullPath
        ),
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
