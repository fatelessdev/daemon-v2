import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { USER_MISSION_MACHINES_MAX } from '@factory/common/api/user';
import {
  ComputerSchema,
  ComputerSource,
  ComputerStatus,
} from '@factory/common/api/v0/computers';
import { MISSION_AGENT_COMPUTER_NAME_PREFIX } from '@factory/common/session';
import {
  isMissionV2Lead,
  MISSION_ORCHESTRATOR_MACHINE_LABEL,
  MissionMachineRemovalMode,
  MissionMachineTargetKind,
  normalizeMissionMachineLabel,
} from '@factory/droid-sdk-core/protocol/session';
import { TOOL_LLM_ID_SPAWN_AGENT } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchError,
  isFetchErrorWithStatus,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';
import {
  getHostIdentityAuthContext,
  getHostIdentityService,
} from '@factory/runtime/host';
import { isSandboxEnvironmentLaunchable } from '@factory/utils/computers';
import {
  isTimeoutError,
  joinInFlight,
  raceWithAbort,
  withTimeout,
} from '@factory/utils/function';
import {
  applyMissionMachineSizeEdits,
  applyMissionV2MachineEdit,
  findMissionMachine,
  getMissionMachineRemovalStandings,
  isEnforceableMissionMachineRemovalMode,
  isMissionMachineElsewhere,
  isMissionTemplateMachine,
  MissionMachineEditError,
  MissionMachineEditFailureReason,
  formatMissionMachineSize,
  MissionMachineRemovalStanding,
  missionMachineTargetKey,
  newMissionMachineAdditions,
} from '@factory/utils/mission';
import { mapConcurrently } from '@factory/utils/promise';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
  readMissionV2MachineListsStrict,
} from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import { BackendClient } from '@/api/BackendClient';
import {
  deleteComputer,
  getComputerById,
  listComputerSessionIds,
} from '@/api/computer';
import { getMissionApiErrorMessage } from '@/api/missions';
import { getSandboxEnvironment } from '@/api/sandboxEnvironment';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { MissionMachineUnavailableReason } from '@/services/mission-v2/enums';
import {
  MissionComputerUnavailableError,
  MissionMachineSizeRefused,
  MissionTargetError,
} from '@/services/mission-v2/errors';
import { isLocalOnlyDeployment } from '@/services/mission-v2/mode';
import type {
  MissionAgentTarget,
  MissionTemplateFacts,
} from '@/services/mission-v2/types';
import { findWorkstreamLocalFolder } from '@/services/space-sync/layout';
import { createChangeSignal } from '@/utils/changeSignal';

import type {
  Computer,
  CreateComputerRequestInput,
} from '@factory/common/api/v0/computers';
import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  MissionMachine,
  MissionMachineComputerSize,
  MissionMachinesEdit,
  MissionRemoteMachineTarget,
  MissionRemovedMachine,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type { MentionableMember } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { HostIdentityAuthContext } from '@factory/runtime/host';

// A template computer can take more than two minutes to become ready.
const PROVISIONING_TIMEOUT_MS = 5 * 60_000;
// A sized spawn may first wait for Backend to build that size's template copy,
// which can hold up to two sized-build leases (2 x 3 min) before bootstrap.
const SIZED_PROVISIONING_TIMEOUT_MS = 8 * 60_000;
const PROVISIONING_POLL_INTERVAL_MS = 1_000;
const MISSION_MACHINE_READ_CONCURRENCY = 8;
// Long enough for a normal delete, so a spawn retried at once is not refused
// by a running-computer cap that still counts the computer, and short enough
// that a stalled delete does not hold back the failure.
const MISSION_COMPUTER_DELETE_WAIT_MS = 10_000;

type EnforceableMissionMachineRemoval = MissionRemovedMachine & {
  mode: MissionMachineRemovalMode;
  target: MissionRemoteMachineTarget;
};

/**
 * Removals in force with a mode this version enforces. A target whose latest
 * removal has an unknown mode is left alone.
 */
export function getEnforceableMissionMachineRemovals(
  identity: MissionV2SessionTagMetadata
): EnforceableMissionMachineRemoval[] {
  if (!isMissionV2Lead(identity)) return [];
  return getMissionMachineRemovalStandings(identity).flatMap((status) =>
    status.standing === MissionMachineRemovalStanding.InForce &&
    isEnforceableMissionMachineRemovalMode(status.removal.mode) &&
    normalizeMissionMachineLabel(status.removal.label) !==
      MISSION_ORCHESTRATOR_MACHINE_LABEL
      ? [
          {
            ...status.removal,
            mode: status.removal.mode,
            target: status.target,
          },
        ]
      : []
  );
}

/**
 * Template provenance takes precedence over a computer id. An agent SpawnAgent
 * stamped with its machine's label is governed by the removal in force for
 * the machine that label was removed as, which may since have been listed
 * again and removed under another label; a listed label governs nothing.
 * An agent spawned before labels were stamped can't tell two sizes of its
 * environment apart, so it keeps the reconciliation by target: its target's
 * latest removal governs it until any machine lists that target again.
 * Unknown placement and the orchestrator itself never authorize an effect.
 */
export function getGoverningMissionMachineRemoval(
  identity: MissionV2SessionTagMetadata,
  agent: MissionAgentTarget
): EnforceableMissionMachineRemoval | undefined {
  if (agent.sessionId === identity.missionId || !isMissionV2Lead(identity)) {
    return undefined;
  }
  const { machineLabel } = agent;
  const placedOn = (target: MissionRemoteMachineTarget) =>
    target.kind === MissionMachineTargetKind.Template
      ? agent.templateId === target.templateId
      : !agent.templateId && agent.computerId === target.computerId;
  if (
    machineLabel !== undefined &&
    (identity.machines ?? []).some(
      ({ label, target }) =>
        target.kind !== MissionMachineTargetKind.Local &&
        placedOn(target) &&
        normalizeMissionMachineLabel(label) ===
          normalizeMissionMachineLabel(machineLabel)
    )
  ) {
    return undefined;
  }
  const byTarget = machineLabel === undefined;
  const standings = getMissionMachineRemovalStandings(identity, { byTarget });
  const removedAs = byTarget
    ? undefined
    : new Set(
        standings.flatMap((status) =>
          status.standing !== MissionMachineRemovalStanding.Unreadable &&
          normalizeMissionMachineLabel(status.removal.label) ===
            normalizeMissionMachineLabel(machineLabel)
            ? [status.key]
            : []
        )
      );
  const governing = standings.findLast(
    (status) =>
      status.standing === MissionMachineRemovalStanding.InForce &&
      isEnforceableMissionMachineRemovalMode(status.removal.mode) &&
      normalizeMissionMachineLabel(status.removal.label) !==
        MISSION_ORCHESTRATOR_MACHINE_LABEL &&
      placedOn(status.target) &&
      (removedAs === undefined || removedAs.has(status.key))
  );
  if (
    governing?.standing !== MissionMachineRemovalStanding.InForce ||
    !isEnforceableMissionMachineRemovalMode(governing.removal.mode)
  ) {
    return undefined;
  }
  return {
    ...governing.removal,
    mode: governing.removal.mode,
    target: governing.target,
  };
}
/**
 * Absolute deadlines are evaluated again after every restart and before
 * effects. A prompt baseline saves the mode as a plain string, and is read at
 * the time it was captured.
 */
export function isMissionMachineRemovalImmediate(
  removal: { mode: string; deadline?: number },
  now = Date.now()
): boolean {
  return (
    removal.mode === MissionMachineRemovalMode.StopNow ||
    (removal.deadline !== undefined &&
      Number.isFinite(removal.deadline) &&
      removal.deadline <= now)
  );
}

/**
 * Every label SpawnAgent accepts as `target`: the listed machines, then the
 * orchestrator's own unless a listed machine already goes by it, since
 * resolution finds the listed one first.
 */
function getMissionTargetLabels(
  machines: readonly Pick<MissionMachine, 'label'>[]
): string[] {
  const labels = machines.map((machine) => machine.label);
  return findMissionMachine(machines, MISSION_ORCHESTRATOR_MACHINE_LABEL)
    ? labels
    : [...labels, MISSION_ORCHESTRATOR_MACHINE_LABEL];
}

/**
 * The configured machine a SpawnAgent call runs on; undefined means the
 * orchestrator machine. An omitted target uses the mission's default machine
 * when that label still names a configured entry. The reserved orchestrator
 * label names the orchestrator machine unless an older mission configured a
 * machine with that label. An unknown target throws a model-readable error
 * listing the valid labels, so a mistyped target is corrected on the next call
 * instead of silently landing on the wrong machine.
 */
export function resolveSpawnAgentMachine({
  machines = [],
  removedMachines = [],
  defaultMachineLabel,
  target,
}: {
  machines?: readonly MissionMachine[];
  removedMachines?: readonly Pick<MissionRemovedMachine, 'label'>[];
  defaultMachineLabel?: string;
  target?: string;
}): MissionMachine | undefined {
  if (target === undefined) {
    return defaultMachineLabel === undefined
      ? undefined
      : findMissionMachine(machines, defaultMachineLabel);
  }
  const removed = findMissionMachine(removedMachines, target);
  if (removed) {
    throw MissionTargetError.removedMachine(
      removed.label,
      getMissionTargetLabels(machines)
    );
  }
  const machine = findMissionMachine(machines, target);
  if (machine) return machine;
  if (
    normalizeMissionMachineLabel(target) === MISSION_ORCHESTRATOR_MACHINE_LABEL
  ) {
    return undefined;
  }
  if (machines.length === 0) {
    throw new MetaError(
      'This workstream has no other machines configured; omit target to run the agent on the machine you run on.',
      { reason: 'no_mission_machines', count: 0 }
    );
  }
  throw MissionTargetError.unknown('machine', getMissionTargetLabels(machines));
}

function readComputerRegistration(auth: HostIdentityAuthContext) {
  return getHostIdentityService().getComputerRegistration(auth);
}

async function resolveMissionLocalComputerId(
  readRegistration: typeof readComputerRegistration
): Promise<string | undefined> {
  const remoteMachineId = getEnv().extras.remoteMachineId;
  if (remoteMachineId) return remoteMachineId;
  const auth = await getHostIdentityAuthContext(() =>
    getAuthedUser(getRuntimeAuthConfig())
  );
  if (!auth) return undefined;
  return (await readRegistration(auth))?.computerId;
}

/**
 * Auth-scoped registration lets remote agents route messages back to this
 * host. Where nothing beyond this machine is reachable, no agent routes back,
 * so the registration is never read.
 */
export async function getMissionLocalComputerId(): Promise<string | undefined> {
  if (isLocalOnlyDeployment()) return undefined;
  return await resolveMissionLocalComputerId(readComputerRegistration);
}

/**
 * Whether SpawnAgent can start an orchestrator's agent on a fresh computer:
 * one of its `machines` is a template, its workstream is not held to the
 * machine it runs on (`oneMachine`), and this computer is registered
 * (`localComputerId`) so the agent can route messages back.
 */
export function canPlaceOnFreshComputer({
  machines = [],
  oneMachine,
  localComputerId,
}: {
  machines?: readonly MissionMachine[];
  oneMachine: boolean;
  localComputerId: string | undefined;
}): boolean {
  return (
    !oneMachine &&
    localComputerId !== undefined &&
    machines.some(isMissionTemplateMachine)
  );
}

/**
 * The registration a model request reads: one read per principal in flight,
 * bounded by one 2 s deadline from when it started. A read of a stalled home
 * directory can stay pending indefinitely, and a model request must not wait
 * on it. Keyed by principal, since a registration is valid only for the
 * principal it was read for.
 */
const readComputerRegistrationInTime = joinInFlight(readComputerRegistration, {
  keyOf: ({ userId, firestoreOrgId }) => `${firestoreOrgId}:${userId}`,
  timeoutMs: 2_000,
});

/**
 * Whether the session is a workstream orchestrator that can start an agent
 * on a fresh computer: a template machine, a shared folder that is a Prem
 * space, so no agent is held to this machine, and SpawnAgent among the tools
 * `canCallTool` says the model can call. A folder the orchestrator's first
 * turn hasn't set up yet may still become a directory here, so it counts as
 * held. SpawnAgent also needs this computer's registration to route the
 * agent's messages back; a registration that can't be read in time counts as
 * none.
 */
export async function canStartAgentsOnFreshComputer(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined,
  canCallTool: (toolName: string) => Promise<boolean>
): Promise<boolean> {
  const identity = getMissionV2SessionTagMetadata(tags);
  if (
    !isMissionV2Lead(identity) ||
    !getMissionV2SpaceId(tags) ||
    !(identity.machines ?? []).some(isMissionTemplateMachine) ||
    !(await canCallTool(TOOL_LLM_ID_SPAWN_AGENT))
  ) {
    return false;
  }
  let localComputerId: string | undefined;
  try {
    localComputerId = await resolveMissionLocalComputerId(
      readComputerRegistrationInTime
    );
  } catch (error) {
    logWarn('[missions] Computer registration unavailable', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
  return canPlaceOnFreshComputer({
    machines: identity.machines,
    oneMachine: false,
    localComputerId,
  });
}

/**
 * Whether each mission computer still exists, read once per computer: an
 * archived lead's computer may have been deleted since, and nothing lists
 * unlisted mission computers to say so. Unknown until read; a failed read
 * stays unknown so the next ask retries.
 */
class MissionComputerPresence {
  private known: ReadonlyMap<string, boolean> = new Map();

  private readonly pending = new Set<string>();

  private readonly changes = createChangeSignal('MissionComputerPresence');

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): ReadonlyMap<string, boolean> => this.known;

  /**
   * Resolves whether the computer exists, from the cache when it has it.
   * `fresh` reads the backend again instead: a computer deleted since the
   * cache was filled must not be restored through.
   */
  async check(
    computerId: string,
    { fresh = false }: { fresh?: boolean } = {}
  ): Promise<boolean> {
    const known = this.known.get(computerId);
    if (known !== undefined && !fresh) return known;
    const exists = (await getComputerById(computerId)) !== null;
    this.known = new Map(this.known).set(computerId, exists);
    this.changes.notify();
    return exists;
  }

  /** Starts a read for a computer not yet known; subscribers hear the answer. */
  ensure(computerId: string): void {
    if (this.known.has(computerId) || this.pending.has(computerId)) return;
    this.pending.add(computerId);
    void this.check(computerId)
      .catch((error: unknown) => {
        logWarn('[missions] Could not tell whether a mission computer exists', {
          computerId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      })
      .finally(() => {
        this.pending.delete(computerId);
      });
  }
}

export const missionComputerPresence = new MissionComputerPresence();

/**
 * An existing remote machine must be addressable; never fall back to local
 * execution. A computer agents can't run on is refused with its reason.
 */
export async function getMissionComputer(
  computerId: string
): Promise<Computer> {
  const computer = await getComputerById(computerId);
  if (!computer) {
    throw new MissionComputerUnavailableError(
      MissionMachineUnavailableReason.Deleted,
      { computerId, message: 'The workstream computer was not found' }
    );
  }
  // Current servers send every computer a relay URL, whatever its connection.
  if (!computer.relayClientUrl) {
    throw new MissionComputerUnavailableError(
      MissionMachineUnavailableReason.MissingRelayUrl,
      {
        computerId,
        message:
          'The workstream computer is not reachable; enable Remote Control or finish provisioning',
      }
    );
  }
  if (computer.status === ComputerStatus.Error) {
    throw new MissionComputerUnavailableError(
      MissionMachineUnavailableReason.ProvisioningFailed,
      { computerId, message: 'The workstream computer failed provisioning' }
    );
  }
  return computer;
}

/**
 * The computer of a listed machine SpawnAgent starts an agent on. One agents
 * can't run on is refused by the machine's label, with the reason and what
 * the user can do, so the model can relay it.
 */
export async function getMissionMachineComputer({
  computerId,
  machine,
  machines,
}: {
  computerId: string;
  machine: Pick<MissionMachine, 'label'>;
  machines: readonly Pick<MissionMachine, 'label'>[];
}): Promise<Computer> {
  try {
    return await getMissionComputer(computerId);
  } catch (error) {
    if (!(error instanceof MissionComputerUnavailableError)) throw error;
    throw MissionTargetError.unavailableMachine({
      label: machine.label,
      reason: error.reason,
      otherTargets: getMissionTargetLabels(machines).filter(
        (label) => label !== machine.label
      ),
      cause: error,
    });
  }
}

async function readMissionMachineName(
  target: MissionRemoteMachineTarget
): Promise<string> {
  if (target.kind === MissionMachineTargetKind.Computer) {
    try {
      return (await getMissionComputer(target.computerId)).name;
    } catch (error) {
      if (error instanceof MissionComputerUnavailableError) {
        throw new MissionMachineEditError(
          MissionMachineEditFailureReason.MachineUnavailable,
          error.message,
          { cause: error }
        );
      }
      throw error;
    }
  }
  const environment = await getSandboxEnvironment(target.templateId);
  if (!environment) {
    throw new MissionMachineEditError(
      MissionMachineEditFailureReason.MachineUnavailable,
      'The workstream environment was not found'
    );
  }
  if (!isSandboxEnvironmentLaunchable(environment)) {
    throw new MissionMachineEditError(
      MissionMachineEditFailureReason.MachineUnavailable,
      'The workstream environment is not available to launch'
    );
  }
  return environment.name;
}

function missionMachineAccountRefusal(
  target: MissionRemoteMachineTarget,
  error: unknown
): MissionMachineEditError | undefined {
  if (!isFetchErrorWithStatus(error, [HttpStatusCode.Forbidden])) {
    return undefined;
  }
  const machine =
    target.kind === MissionMachineTargetKind.Computer
      ? 'computer'
      : 'environment';
  return new MissionMachineEditError(
    MissionMachineEditFailureReason.MachineUnavailable,
    `The workstream ${machine} is not available to the workstream's account`,
    { cause: error }
  );
}

/**
 * Each target's name by `missionMachineTargetKey`, read under the user's
 * credentials. A workstream run as an agent profile reads machines as the
 * profile's account, which the organization's policy can refuse a computer
 * or environment that a member asks to add.
 */
async function readMissionMachineNames(
  targets: readonly MissionRemoteMachineTarget[]
): Promise<Map<string, string>> {
  return new Map(
    await mapConcurrently(
      targets,
      MISSION_MACHINE_READ_CONCURRENCY,
      async (target) => {
        try {
          return [
            missionMachineTargetKey(target),
            await readMissionMachineName(target),
          ] as const;
        } catch (error) {
          throw missionMachineAccountRefusal(target, error) ?? error;
        }
      }
    )
  );
}

/**
 * Refuses a listed machine the workstream's account is denied. One that is
 * gone or unreachable is not refused, as a listed machine stays usable.
 */
async function assertMissionMachineAllowed(
  target: MissionRemoteMachineTarget
): Promise<void> {
  try {
    await readMissionMachineName(target);
  } catch (error) {
    const refusal = missionMachineAccountRefusal(target, error);
    if (refusal) throw refusal;
    if (!(error instanceof MissionMachineEditError)) throw error;
  }
}

/**
 * Whether agents on other machines can reach this orchestrator: its computer
 * is registered, so their reports route back to it. Spawning an agent on a
 * multi-machine workstream and adding a machine both require it.
 */
export async function getMissionOrchestratorReach(): Promise<
  | { computerId: string; reason?: undefined }
  | { computerId: undefined; reason: 'orchestrator_remote_access_disabled' }
> {
  const computerId = await getMissionLocalComputerId();
  return computerId
    ? { computerId }
    : { computerId: undefined, reason: 'orchestrator_remote_access_disabled' };
}

/**
 * Whether every agent of the workstream `sessionId` orchestrates runs on this
 * machine: nothing beyond it can be reached, or the workstream has a local
 * shared folder. False for any other session: the edit refuses those anyway.
 */
function isOneMachineWorkstream(
  sessionId: string | undefined,
  tags: SessionTag[] | undefined
): boolean {
  const identity = getMissionV2SessionTagMetadata(tags);
  return (
    isMissionV2Lead(identity) &&
    identity.missionId === sessionId &&
    (isLocalOnlyDeployment() ||
      findWorkstreamLocalFolder({
        orchestratorSessionId: identity.missionId,
        spaceId: getMissionV2SpaceId(tags),
      }) !== undefined)
  );
}

/**
 * Applies a live machine edit to this orchestrator's own tag. What the edit
 * needs is read first; it is then validated and applied against the latest
 * tags with no await before the write, so a tag change made during the reads
 * is kept.
 */
export async function editMissionMachines({
  sessionId,
  edit,
  editor,
  readTags,
  writeTags,
}: {
  sessionId: string | undefined;
  edit: MissionMachinesEdit;
  /** The member making the edit; absent when the workstream's account edits. */
  editor?: MentionableMember;
  readTags: () => SessionTag[] | undefined;
  writeTags: (tags: SessionTag[]) => void;
}): Promise<void> {
  const additions = edit.add ?? [];
  const listed = readMissionV2MachineListsStrict(readTags())?.machines ?? [];
  const removed = new Set(
    (edit.remove ?? []).map(({ label }) => findMissionMachine(listed, label))
  );
  const remaining = listed.filter((machine) => !removed.has(machine));
  // A new default is read as the workstream's account: an entry listed before
  // that account took the workstream over may be one it is denied.
  const identity = getMissionV2SessionTagMetadata(readTags());
  const currentDefault =
    isMissionV2Lead(identity) && identity.defaultMachineLabel !== undefined
      ? findMissionMachine(listed, identity.defaultMachineLabel)
      : undefined;
  const newDefault =
    edit.defaultMachineLabel == null
      ? undefined
      : findMissionMachine(remaining, edit.defaultMachineLabel);
  // The orchestrator's own machine may be listed under its computer, and is
  // never read.
  const orchestratorComputerId =
    additions.length > 0 ||
    (edit.remove?.length ?? 0) > 0 ||
    edit.defaultMachineLabel != null
      ? (await getMissionOrchestratorReach()).computerId
      : undefined;
  // A resent addition of a listed target is kept as is, so only new targets
  // are read: a listed one that has since become unavailable must not refuse
  // the rest of the edit. One this edit removes is new again, as the reducer
  // applies removals first.
  const lookups = (() => {
    try {
      const { machines } = applyMissionMachineSizeEdits({
        machines: remaining,
        sizes: edit.sizes,
      });
      return newMissionMachineAdditions({ machines, additions });
    } catch (error) {
      // The reducer refuses this edit, with the reason it checks first.
      if (error instanceof MissionMachineEditError) return [];
      throw error;
    }
  })();
  // An environment added at two sizes is one read.
  const targets = new Map(
    lookups.map(({ target }) => [missionMachineTargetKey(target), target])
  );
  const defaultCheck =
    newDefault &&
    newDefault !== currentDefault &&
    newDefault.target.kind !== MissionMachineTargetKind.Local &&
    isMissionMachineElsewhere(newDefault.target, orchestratorComputerId)
      ? newDefault.target
      : undefined;
  // An edit the reducer will refuse makes no requests.
  const reads =
    orchestratorComputerId !== undefined &&
    !isOneMachineWorkstream(sessionId, readTags()) &&
    remaining.length + lookups.length <= USER_MISSION_MACHINES_MAX;
  const [machineNames] = await Promise.all([
    reads && targets.size > 0
      ? readMissionMachineNames([...targets.values()])
      : undefined,
    reads && defaultCheck
      ? assertMissionMachineAllowed(defaultCheck)
      : undefined,
  ]);
  // The orchestrator's first turn may have created the folder during any of
  // the reads above.
  const tags = readTags();
  const edited = applyMissionV2MachineEdit({
    tags,
    sessionId,
    edit,
    machineNames,
    orchestratorComputerId,
    oneMachine: isOneMachineWorkstream(sessionId, tags),
    editor,
  });
  if (!isDeepStrictEqual(edited, tags)) writeTags(edited);
}

/** The refusal code for a sized launch the server ran at its default size. */
const COMPUTER_SIZE_NOT_APPLIED_CODE = 'computer_size_not_applied';

const ComputerSizeRefusalSchema = z.object({
  code: z.string().startsWith('computer_size_'),
  detail: z.string().optional(),
});

/** The server's public refusal of a launch's computer size, if that is what `error` is. */
function readComputerSizeRefusal(
  error: unknown
): z.infer<typeof ComputerSizeRefusalSchema> | undefined {
  if (!isFetchError(error) || error.response.status !== 400) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(error.metadata?.errorMessage ?? '');
  } catch (parseError) {
    if (parseError instanceof SyntaxError) return undefined;
    throw parseError;
  }
  return ComputerSizeRefusalSchema.safeParse(body).data;
}

/** A failed request's name and status; its message can carry response content. */
function describeRequestFailure(error: unknown): {
  errorName: string;
  statusCode?: number;
} {
  return {
    errorName: error instanceof Error ? error.name : 'UnknownError',
    ...(isFetchError(error) && { statusCode: error.response.status }),
  };
}

/**
 * Whether a computer lists no session but `ownSessionId`. Another session, or
 * a list that cannot be read, keeps the computer and is logged; a kept
 * computer that nothing uses is reclaimed once idle.
 */
async function hasNoOtherSession(
  computerId: string,
  {
    ownSessionId,
    logContext,
  }: {
    ownSessionId: string;
    logContext: { missionId?: string; sessionId?: string };
  }
): Promise<boolean> {
  let sessionIds: string[];
  try {
    // Whatever their order, any other session is among the first two listed.
    sessionIds = await listComputerSessionIds(computerId, { limit: 2 });
  } catch (error) {
    logWarn(
      '[missions] Kept an unused workstream computer whose sessions could not be read',
      { ...logContext, computerId, ...describeRequestFailure(error) }
    );
    return false;
  }
  if (sessionIds.every((id) => id === ownSessionId)) return true;
  logWarn(
    '[missions] Kept an unused workstream computer that another session runs on',
    { ...logContext, computerId }
  );
  return false;
}

/**
 * Deletes a computer provisioned for an agent that will not run on it, and
 * resolves whether the delete was confirmed; a computer already gone counts.
 * It waits for that until MISSION_COMPUTER_DELETE_WAIT_MS passes or
 * `stopWaiting` aborts; neither ends the delete itself. It never rejects: a
 * failed delete is logged. With `keepIfInUse`, a computer that lists a
 * session other than its own is kept, which reads as unconfirmed.
 */
export async function deleteMissionComputerWithBoundedWait(
  computerId: string,
  {
    logContext,
    stopWaiting,
    keepIfInUse,
  }: {
    logContext: { missionId?: string; sessionId?: string };
    stopWaiting?: AbortSignal;
    /**
     * Set once the computer is ready: from then on, anyone who looks it up by
     * ID can start a session on it, though it is unlisted.
     */
    keepIfInUse?: { ownSessionId: string };
  }
): Promise<boolean> {
  const deletion = (async (): Promise<boolean> => {
    if (
      keepIfInUse &&
      !(await hasNoOtherSession(computerId, {
        ownSessionId: keepIfInUse.ownSessionId,
        logContext,
      }))
    ) {
      return false;
    }
    try {
      await deleteComputer(computerId);
      return true;
    } catch (error) {
      if (isFetchError(error) && error.response.status === 404) return true;
      logWarn('[missions] Could not delete an unused workstream computer', {
        ...logContext,
        computerId,
        ...describeRequestFailure(error),
      });
      return false;
    }
  })();
  try {
    return await withTimeout(
      raceWithAbort(deletion, stopWaiting),
      MISSION_COMPUTER_DELETE_WAIT_MS
    );
  } catch (error) {
    // The wait ended, not the delete: it still runs, and logs if it fails.
    if (isTimeoutError(error)) {
      logWarn(
        '[missions] Deleting an unused workstream computer was not confirmed in time',
        {
          ...logContext,
          computerId,
          timeout: MISSION_COMPUTER_DELETE_WAIT_MS,
        }
      );
    }
    return false;
  }
}

/** Warns of a computer left behind by a failed spawn whose delete is unconfirmed. */
export function describeUnconfirmedDeletion(computerId: string): string {
  return `Deleting computer ${computerId} could not be confirmed, so it may still be running. Until it is deleted it may count toward the limit on running computers, so spawning the agent again may be refused.`;
}

/** Warns of a computer left behind by a failed spawn because it still provisions. */
function describeComputerLeftProvisioning(computerId: string): string {
  return `Computer ${computerId} is still provisioning, so it is left to be reclaimed once idle. Until then it may count toward the limit on running computers, so spawning the agent again may be refused.`;
}

function isStillProvisioning(computer: Computer): boolean {
  // A status this client does not know reads as undefined. It is neither
  // usable nor a failure, so it is waited on as provisioning is.
  return (
    computer.status === ComputerStatus.Provisioning ||
    computer.status === undefined
  );
}

/**
 * Resolves `created` once it is ready, and rejects once it cannot become so
 * in time. `latest` holds the last status read, or null once it is gone.
 */
async function waitForMissionComputer(
  created: Computer,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  latest: { computer: Computer | null }
): Promise<Computer> {
  let computer = created;
  const deadline = Date.now() + timeoutMs;
  const timedOut = () =>
    new MetaError(
      `Timed out provisioning the workstream computer after ${timeoutMs / 60_000} minutes`,
      {
        computerId: created.id,
        reason: 'computer_provisioning_timeout',
      }
    );
  while (isStillProvisioning(computer)) {
    if (Date.now() >= deadline) throw timedOut();
    // Ends at once when the spawn is cancelled.
    await sleep(PROVISIONING_POLL_INTERVAL_MS, signal);
    if (signal?.aborted) throw new ToolAbortError();
    let current: Computer | null;
    try {
      // A read that stalls neither outlasts the wait nor holds a cancelled
      // spawn back from deleting the computer.
      current = await withTimeout(
        raceWithAbort(
          getComputerById(computer.id, { tolerant: true, signal }),
          signal
        ),
        Math.max(deadline - Date.now(), 0)
      );
    } catch (error) {
      if (signal?.aborted) throw new ToolAbortError();
      if (isTimeoutError(error)) throw timedOut();
      throw error;
    }
    latest.computer = current;
    if (!current) {
      throw new MetaError(
        'The workstream computer disappeared during provisioning',
        {
          computerId: computer.id,
          reason: MissionMachineUnavailableReason.ProvisioningFailed,
        }
      );
    }
    computer = current;
  }
  if (computer.status !== ComputerStatus.Active || !computer.relayClientUrl) {
    throw new MetaError('The workstream computer failed provisioning', {
      computerId: computer.id,
      reason: MissionMachineUnavailableReason.ProvisioningFailed,
    });
  }
  return computer;
}

/**
 * Uses the normal template-backed computer API under the caller's identity.
 * The computer is unlisted: it exists for this agent, so it stays out of the
 * Droid Computers lists and pickers and is reclaimed once idle. One that does
 * not become usable is deleted, since no agent will run on it.
 */
export async function provisionMissionComputer({
  templateId,
  sessionId,
  machineLabel,
  size,
  signal,
}: {
  templateId: string;
  sessionId: string;
  /** Names the machine when the server refuses its size. */
  machineLabel: string;
  /** The machine's stored size; omitted, the environment's default applies. */
  size: MissionMachineComputerSize | undefined;
  signal?: AbortSignal;
}): Promise<Computer> {
  const body: CreateComputerRequestInput = {
    name: `${MISSION_AGENT_COMPUTER_NAME_PREFIX}${sessionId}`,
    source: { kind: ComputerSource.Template, templateId, isListed: false },
    ...(size && {
      computerResources: {
        cpuMillis: size.cpuMillis,
        memoryMiB: size.memoryMiB,
      },
    }),
  };
  let response: Response;
  try {
    response = await new BackendClient().request({
      route: BackendRoute.CreateComputer,
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      },
    });
  } catch (error) {
    const refusal = size && readComputerSizeRefusal(error);
    if (!size || !refusal) throw error;
    throw new MissionMachineSizeRefused({
      machineLabel,
      size: formatMissionMachineSize(size),
      code: refusal.code,
      detail: refusal.detail,
      cause: error,
    });
  }
  const parsed = ComputerSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new MetaError('Invalid workstream computer provisioning response', {
      reason: 'invalid_computer_response',
    });
  }
  const computer = parsed.data;
  // A server that predates computer sizes drops `computerResources` and
  // launches the default size; `effectiveResources` shipped with the field,
  // so its absence means the size was not applied.
  if (size && !computer.effectiveResources) {
    try {
      await deleteComputer(computer.id);
    } catch (deleteError) {
      logWarn('Could not delete a mission computer launched without its size', {
        computerId: computer.id,
        errorName:
          deleteError instanceof Error ? deleteError.name : 'UnknownError',
      });
    }
    throw new MissionMachineSizeRefused({
      machineLabel,
      size: formatMissionMachineSize(size),
      code: COMPUTER_SIZE_NOT_APPLIED_CODE,
      detail: 'This server launched the computer without applying the size.',
      cause: undefined,
    });
  }
  const latest: { computer: Computer | null } = { computer };
  try {
    return await waitForMissionComputer(
      computer,
      size ? SIZED_PROVISIONING_TIMEOUT_MS : PROVISIONING_TIMEOUT_MS,
      signal,
      latest
    );
  } catch (error) {
    // The server accepts a delete before the provider has allocated the
    // computer, but then loses the allocation if its own late delete fails,
    // leaving it running. A computer still provisioning is left to be
    // reclaimed once idle instead.
    const leftProvisioning =
      latest.computer !== null && isStillProvisioning(latest.computer);
    // Waited for, within its limit, unless the spawn is cancelled: a spawn
    // retried at once is then not refused by a running-computer cap that
    // still counts this computer.
    const deleted =
      !leftProvisioning &&
      (await deleteMissionComputerWithBoundedWait(computer.id, {
        logContext: { sessionId },
        stopWaiting: signal,
      }));
    if (signal?.aborted) throw new ToolAbortError();
    const cleanup = leftProvisioning
      ? describeComputerLeftProvisioning(computer.id)
      : deleted
        ? 'The computer is being deleted, so spawning the agent again starts a fresh one.'
        : describeUnconfirmedDeletion(computer.id);
    throw new MetaError(
      `${getMissionApiErrorMessage(error).replace(/[.\s]+$/, '')}. ${cleanup}`,
      {
        computerId: computer.id,
        reason:
          error instanceof MetaError &&
          typeof error.metadata?.reason === 'string'
            ? error.metadata.reason
            : MissionMachineUnavailableReason.ProvisioningFailed,
        cause: error,
      }
    );
  }
}

/**
 * The other computer a mission session runs on, or undefined for this host:
 * a computer ID for this host still uses the local daemon, not a relay round
 * trip. Where nothing beyond this machine is reachable, every session runs
 * here, whatever computer it names.
 */
export async function getMissionDelegationComputer(
  computerId: string | null
): Promise<Computer | undefined> {
  if (
    !computerId ||
    isLocalOnlyDeployment() ||
    computerId === (await getMissionLocalComputerId())
  )
    return undefined;
  return getMissionComputer(computerId);
}

export async function getMissionDelegationTarget(
  computerId: string | null
): Promise<string | undefined> {
  return (await getMissionDelegationComputer(computerId))?.id;
}

/** How long the orchestrator's view of a template is trusted. */
const TEMPLATE_REPOSITORIES_TTL_MS = 5 * 60_000;
/**
 * How soon a template that has never been read is tried again after a failed
 * read. Machine notices wait for its repositories, so a TTL would hold them.
 */
const TEMPLATE_REPOSITORIES_FIRST_READ_RETRY_MS = 30_000;
/** How long a caller waits for templates this process has never read. */
const TEMPLATE_REPOSITORIES_FIRST_READ_WAIT_MS = 3_000;

/**
 * `facts` is undefined until a template has been read once; a deleted
 * template has no repositories and offers no sizes. A failed refresh
 * keeps the last known facts.
 */
const templateFacts = new Map<
  string,
  {
    facts: MissionTemplateFacts | undefined;
    refreshAt: number;
    pending?: Promise<void>;
  }
>();

/** `https://github.com/org/a.git` and `git@github.com:org/a.git` both read as `org/a`. */
function formatRepositoryName(url: string): string {
  const segments = url
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split(/[/:]/)
    .filter(Boolean);
  const name = segments.at(-1);
  const owner = segments.at(-2);
  return owner && name && !owner.includes('@')
    ? `${owner}/${name}`
    : (name ?? url);
}

async function refreshTemplateFacts(templateId: string): Promise<void> {
  const known = templateFacts.get(templateId);
  try {
    const template = await getSandboxEnvironment(templateId);
    templateFacts.set(templateId, {
      facts: {
        repositories: (template?.activeRepositories ?? []).map((repository) =>
          formatRepositoryName(repository.url)
        ),
      },
      refreshAt: Date.now() + TEMPLATE_REPOSITORIES_TTL_MS,
    });
  } catch (error) {
    logWarn('Failed to read a mission template; keeping its last known facts', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    templateFacts.set(templateId, {
      facts: known?.facts,
      refreshAt:
        Date.now() +
        (known?.facts
          ? TEMPLATE_REPOSITORIES_TTL_MS
          : TEMPLATE_REPOSITORIES_FIRST_READ_RETRY_MS),
    });
  }
}

/**
 * What is known of each template already read: its launchable build's
 * repositories as `owner/name`, and the computer sizes it offers. The rest
 * are read in the background and appear on a later call. Reading never
 * delays the caller. A template missing from the result is unknown, not empty.
 */
export function getCachedMissionTemplates(
  templateIds: readonly string[]
): ReadonlyMap<string, MissionTemplateFacts> {
  const now = Date.now();
  const result = new Map<string, MissionTemplateFacts>();
  for (const templateId of new Set(templateIds)) {
    const entry = templateFacts.get(templateId);
    if (entry?.facts) {
      result.set(templateId, entry.facts);
    }
    if (!entry?.pending && (!entry || now >= entry.refreshAt)) {
      const pending = refreshTemplateFacts(templateId).finally(() => {
        const current = templateFacts.get(templateId);
        if (current?.pending === pending) {
          current.pending = undefined;
        }
      });
      templateFacts.set(templateId, {
        facts: entry?.facts,
        refreshAt: entry?.refreshAt ?? 0,
        pending,
      });
    }
  }
  return result;
}

/**
 * Like getCachedMissionTemplates, but first waits, briefly, for templates not
 * read yet, so a machines notice held for their repositories can go out on
 * this request instead of a later one. Known templates never wait.
 */
export async function loadMissionTemplates(
  templateIds: readonly string[]
): Promise<ReadonlyMap<string, MissionTemplateFacts>> {
  getCachedMissionTemplates(templateIds);
  const pendingFirstReads = () =>
    [...new Set(templateIds)].flatMap((templateId) => {
      const entry = templateFacts.get(templateId);
      return entry?.pending && entry.facts === undefined ? [entry.pending] : [];
    });
  const firstReads = pendingFirstReads();
  if (firstReads.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      Promise.allSettled(firstReads).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(true),
          TEMPLATE_REPOSITORIES_FIRST_READ_WAIT_MS
        );
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      logWarn(
        '[missions] Mission template repositories were not read in time; a machines notice waits for them',
        {
          pendingCount: pendingFirstReads().length,
          durationMs: TEMPLATE_REPOSITORIES_FIRST_READ_WAIT_MS,
        }
      );
    }
  }
  return getCachedMissionTemplates(templateIds);
}
