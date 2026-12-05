import { execFileSync } from 'child_process';
import os from 'os';

import {
  AvailableComputerProvider,
  ComputerProviderStatus,
  ComputerProviderType,
  ComputerSource,
  ComputerStatus,
  type Computer,
} from '@factory/common/api/v0/computers';
import { ConnectionFailureError } from '@factory/daemon-sdk/session';
import { HostIdSchema } from '@factory/droid-sdk-core/protocol/host';
import { logWarn } from '@factory/logging';
import { getAuthedUser } from '@factory/runtime/auth';
import {
  hasComputerRegistration,
  hasHostConflict,
} from '@factory/runtime/computer';
import {
  getHostIdentityAuthContext,
  getHostIdentityService,
} from '@factory/runtime/host';
import {
  buildComputerByHostId,
  isByomProvider,
  tryNormalizeComputerName,
} from '@factory/utils/computers';
import { assertNever, getErrorCode } from '@factory/utils/errors';
import { isOpenComputeProviderType } from '@factory/utils/opencompute';
import { isOwningServicePrincipal } from '@factory/utils/organization/computers/utils';

import { getComputerById } from '@/api/computer';
import { getHttpStatus } from '@/api/schemas';
import type { BackendSessionRow } from '@/api/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import {
  ComputerConnectIntent,
  ComputerConnectionPhase,
} from '@/services/daemon/enums';
import type { ComputerConnectionStatus } from '@/services/daemon/types';
import {
  LOCAL_MACHINE_FALLBACK_NAME,
  MACHINE_HOME_FOLDER,
  TRANSIENT_DIAL_FAILURE_REASONS,
} from '@/services/machines/constants';
import {
  MachineFolderKind,
  MachineKind,
  MachineState,
} from '@/services/machines/enums';
import type {
  ComputerReadPlan,
  ComputerReference,
  LocalMachineIdentity,
  MachineEntry,
  MachineError,
  MachineFolder,
  MachineInventoryState,
} from '@/services/machines/types';
import type { StatusLineComputer } from '@/services/types';

import type { PrincipalRef } from '@factory/common/api/service-accounts';

export function classifyComputer(
  computer: Computer
): MachineKind.Byom | MachineKind.DroidComputer {
  return isByomProvider(computer.providerType)
    ? MachineKind.Byom
    : MachineKind.DroidComputer;
}

/**
 * Whether the organization's policy lets the caller use a computer. Every
 * Factory-hosted provider shares one gate, which the provider list reports as
 * E2B; OpenCompute has its own. BYOM isn't listed and always passes, as does
 * everything when the policy couldn't be read. Creation eligibility does not
 * apply to an owning service principal's existing computers; the backend still
 * enforces organization policy when connecting or waking them.
 */
export function isComputerAllowed({
  computer,
  providers,
  callerPrincipal,
}: {
  computer: Computer;
  providers: readonly AvailableComputerProvider[] | null;
  callerPrincipal?: PrincipalRef;
}): boolean {
  if (providers === null || isByomProvider(computer.providerType)) return true;
  if (
    callerPrincipal &&
    isOwningServicePrincipal({
      callerPrincipal,
      computerOwner:
        computer.ownerPrincipalKind === 'service' &&
        computer.ownerId !== undefined
          ? { kind: 'service', id: computer.ownerId }
          : undefined,
    })
  ) {
    return true;
  }
  return providers.includes(
    isOpenComputeProviderType(computer.providerType)
      ? AvailableComputerProvider.OpenCompute
      : AvailableComputerProvider.E2B
  );
}

/** Whether a computer is the host this TUI runs on. */
export function isThisMachine(
  computer: Computer,
  identity: LocalMachineIdentity
): boolean {
  return (
    (identity.hostId !== undefined && computer.hostId === identity.hostId) ||
    (identity.computerId !== undefined && computer.id === identity.computerId)
  );
}

function getLocalHostAuthContext() {
  return getHostIdentityAuthContext(() =>
    getAuthedUser(getRuntimeAuthConfig())
  );
}

export async function getLocalMachineIdentity(): Promise<LocalMachineIdentity> {
  const hostIdentity = getHostIdentityService();
  const auth = await getLocalHostAuthContext();
  const identity = await hostIdentity.getHostIdentity(auth);
  return {
    hostId: identity.hostId,
    // A TUI running on a Droid computer is told its computer id.
    computerId:
      getEnv().extras.remoteMachineId ??
      identity.computerRegistration?.computerId,
  };
}

/**
 * This machine's computer record: the one an existing registration of this
 * principal names, unless the backend binds that computer to another host.
 * Such a registration is the reconciler's to clear; this lookup writes no
 * registration and lists nothing.
 *
 * After a cancel or the deadline the lookup starts no credential check and
 * no request; a request whose setup shared transport has already begun
 * finishes that setup and is not sent. The identity read is the auth read,
 * which can refresh a login, and starts when the lookup is called, before
 * the status line's signal can fire; only the read of host.json is
 * read-only.
 */
export async function getLocalComputerRecord(
  signal: AbortSignal
): Promise<StatusLineComputer | undefined> {
  const auth = await getLocalHostAuthContext();
  if (!auth) return undefined;
  const identity =
    await getHostIdentityService().readExistingHostIdentity(auth);
  if (!hasComputerRegistration(identity)) return undefined;
  signal.throwIfAborted();
  const record = await getComputerById(
    identity.computerRegistration.computerId,
    { signal }
  );
  return record && !hasHostConflict(record, identity.hostId)
    ? { id: record.id, name: record.name }
    : undefined;
}

/**
 * Whether a backend row places its session on a machine other than this
 * one. A row that names neither a host nor a computer is placed nowhere.
 */
export function isRowOnAnotherMachine(
  row: Pick<BackendSessionRow, 'hostId' | 'computerId'>,
  identity: LocalMachineIdentity
): boolean {
  if (row.hostId && row.hostId === identity.hostId) return false;
  if (row.computerId && row.computerId === identity.computerId) return false;
  return Boolean(row.hostId || row.computerId);
}

/**
 * The references a computer list can't place a session on: those on another
 * machine whose host has no computer among `live`, or, named by no host,
 * whose computer `live` lacks. A host outranks the computer recorded with it
 * (see `createRemoteMachineResolver`), which may be gone or registered on
 * another host now, with another registered on its host since: so one named
 * with such a host is unplaced even when `live` holds its computer, and
 * then names the host alone.
 */
export function selectUnplacedReferences({
  references,
  localIdentity,
  live,
}: {
  references: readonly ComputerReference[];
  localIdentity: LocalMachineIdentity;
  live: readonly Computer[];
}): ComputerReference[] {
  const liveIds = new Set(live.map(({ id }) => id));
  const liveHostIds = new Set(live.map(({ hostId }) => hostId));
  return references.flatMap((reference) => {
    if (!isRowOnAnotherMachine(reference, localIdentity)) return [];
    const { hostId, computerId } = reference;
    const held = Boolean(computerId && liveIds.has(computerId));
    if (!hostId) return held ? [] : [reference];
    if (liveHostIds.has(hostId)) return [];
    return [held ? { hostId } : reference];
  });
}

/**
 * What reads the computers these references name: a list of every computer
 * on each host, and a read by id of each computer named without one. A host
 * id the list route would refuse names no host: the route refuses every host
 * sent with it.
 */
export function planComputerReads(
  references: readonly ComputerReference[]
): ComputerReadPlan {
  const hostIds = new Set<string>();
  const computerIds = new Set<string>();
  for (const { hostId, computerId } of references) {
    if (hostId && HostIdSchema.safeParse(hostId).success) hostIds.add(hostId);
    else if (computerId) computerIds.add(computerId);
  }
  return { hostIds: [...hostIds], computerIds: [...computerIds] };
}

/**
 * What of a failure is logged: not the error itself, as a refused backend
 * request's message carries the response's text.
 */
export function describeFailure(error: unknown): {
  statusCode: number | undefined;
  errorName: string;
  errnoCode: string | undefined;
} {
  return {
    statusCode: getHttpStatus(error),
    errorName: error instanceof Error ? error.name : typeof error,
    errnoCode: getErrorCode(error),
  };
}

/**
 * The remote machine a backend row runs on: its host's preferred computer
 * (see `buildComputerByHostId`), else its computer id. Rows from this host
 * or from a machine the inventory doesn't list have none.
 */
export function createRemoteMachineResolver(machines: readonly MachineEntry[]) {
  const localHostId = machines.find(
    (machine) => machine.kind === MachineKind.ThisMachine
  )?.computer?.hostId;
  const remote = machines.filter(
    (machine) => machine.kind !== MachineKind.ThisMachine
  );
  // A deleted computer's record still names its host, so a live computer
  // registered for the same host, or the row's own computer, must win.
  const byHostId = (deleted: boolean) =>
    buildComputerByHostId(
      remote.flatMap((machine) =>
        machine.computer && (machine.state === MachineState.Deleted) === deleted
          ? [machine.computer]
          : []
      )
    );
  const liveByHostId = byHostId(false);
  const deletedByHostId = byHostId(true);
  const remoteIds = new Set(remote.map((machine) => machine.id));
  return (
    row: Pick<BackendSessionRow, 'hostId' | 'computerId'>
  ): string | undefined => {
    if (row.hostId && row.hostId === localHostId) return undefined;
    const byHost = row.hostId ? liveByHostId.get(row.hostId) : undefined;
    if (byHost) return byHost.id;
    if (row.computerId && remoteIds.has(row.computerId)) return row.computerId;
    return row.hostId ? deletedByHostId.get(row.hostId)?.id : undefined;
  };
}

/**
 * The machine a backend row's session runs on, when that is not this one:
 * its host's live computer, else its recorded computer the inventory lists,
 * else its host's deleted computer, else its recorded computer unlisted.
 * Undefined for a row on this machine or placed nowhere, and for a row known
 * only by a host the inventory has no computer for.
 */
export function createSessionMachineResolver(
  machines: readonly MachineEntry[],
  identity: LocalMachineIdentity
): (
  row: Pick<BackendSessionRow, 'hostId' | 'computerId'>
) => string | undefined {
  const resolveListed = createRemoteMachineResolver(machines);
  return (row) =>
    isRowOnAnotherMachine(row, identity)
      ? (resolveListed(row) ?? row.computerId ?? undefined)
      : undefined;
}

/**
 * This machine's name when it is not a registered computer. The OS name is
 * read only when the hostname is unusable, e.g. an IP assigned by DHCP.
 */
export function resolveLocalMachineName(
  hostname: string,
  readOsName: () => string | null
): string {
  return (
    tryNormalizeComputerName(hostname) ??
    tryNormalizeComputerName(readOsName() ?? '') ??
    LOCAL_MACHINE_FALLBACK_NAME
  );
}

/** The name set in macOS Sharing settings, e.g. `Armans-MacBook-Pro`. */
function readMacLocalHostName(): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    return execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
    }).trim();
  } catch (error) {
    logWarn('[machines] Cannot read the macOS host name', {
      cause: error,
    });
    return null;
  }
}

let localMachineName: string | null = null;

/** This machine's name when it is not a registered computer, read once. */
export function getLocalMachineName(): string {
  localMachineName ??= resolveLocalMachineName(
    os.hostname(),
    readMacLocalHostName
  );
  return localMachineName;
}

/**
 * A computer a template launch created for a single droid: unlisted and made
 * from a template. Listed computers and execution template computers never
 * are, even unlisted ones.
 */
export function isTaskTemplateComputer(
  computer: Computer | null | undefined
): computer is Computer {
  return (
    computer?.isListed === false &&
    computer.computerSource?.kind === ComputerSource.Template
  );
}

/**
 * A remote machine whose computer was launched for one droid alone, which
 * archiving that droid deletes. Never this machine.
 */
export function isTaskTemplateMachine(
  machine: MachineEntry | undefined
): machine is MachineEntry & { computer: Computer } {
  return (
    machine !== undefined &&
    machine.kind !== MachineKind.ThisMachine &&
    machine.state !== MachineState.Deleted &&
    isTaskTemplateComputer(machine.computer)
  );
}

/** Whether the view may dial the computer without waking it. */
export function isDiscoverable(computer: Computer): boolean {
  return (
    computer.status !== ComputerStatus.Provisioning &&
    computer.status !== ComputerStatus.Error
  );
}

/**
 * Folders for the folder step, each once, in the order given: recent
 * folders, then worktrees, then cloned repos.
 */
export function mergeMachineFolders(sources: {
  recent: readonly string[];
  worktrees: readonly string[];
  clonedRepos: readonly string[];
}): MachineFolder[] {
  const folders: MachineFolder[] = [];
  const seen = new Set<string>();
  const add = (paths: readonly string[], kind: MachineFolderKind) => {
    for (const path of paths) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      folders.push({ path, kind });
    }
  };
  add(sources.recent, MachineFolderKind.Recent);
  add(sources.worktrees, MachineFolderKind.Worktree);
  add(sources.clonedRepos, MachineFolderKind.ClonedRepo);
  return folders;
}

/** What the folder step knows about a machine it can't ask: its home and cloned repos. */
export function listDisconnectedMachineFolders(
  computer: Computer | undefined
): MachineFolder[] {
  return [
    { path: MACHINE_HOME_FOLDER, kind: MachineFolderKind.Default },
    ...mergeMachineFolders({
      recent: [],
      worktrees: [],
      clonedRepos: computer?.clonedRepoDirectories ?? [],
    }),
  ];
}

/** The dial failed in a way that says nothing about whether the computer is paused. */
export function isTransientDialFailure(error: Error): boolean {
  return (
    error instanceof ConnectionFailureError &&
    TRANSIENT_DIAL_FAILURE_REASONS.has(error.reason)
  );
}

/**
 * A failed dial that doesn't wake means the computer is paused, unless the
 * failure is final or transient.
 */
export function isPausedDialFailure(error: unknown): boolean {
  if (!(error instanceof ConnectionFailureError)) return true;
  return error.retryable && !isTransientDialFailure(error);
}

/**
 * What the provider's last report says about a computer this view hasn't
 * dialed. A computer starting up, a BYOM machine, which reports no state,
 * and one from a server that predates the field are dialed to find out, and
 * so is one whose provider failed: only a dial's failure offers a force
 * reboot.
 */
function undialedMachineState(computer: Computer): MachineState {
  switch (computer.providerStatus) {
    case ComputerProviderStatus.Running:
      return MachineState.Running;
    case ComputerProviderStatus.Paused:
    case ComputerProviderStatus.Snapshotting:
      return MachineState.Paused;
    case ComputerProviderStatus.Terminating:
    case ComputerProviderStatus.Terminated:
      return MachineState.Unavailable;
    default:
      return MachineState.Checking;
  }
}

/**
 * The provider last reported the computer not running, so a dial that
 * doesn't wake it can't reach its daemon.
 */
export function isKnownStopped(computer: Computer): boolean {
  const state = undialedMachineState(computer);
  return state === MachineState.Paused || state === MachineState.Unavailable;
}

export function computerMachineState(
  computer: Computer,
  status: ComputerConnectionStatus
): { state: MachineState; error?: MachineError } {
  if (computer.status === ComputerStatus.Provisioning) {
    return { state: MachineState.Provisioning };
  }
  if (computer.status === ComputerStatus.Error) {
    return { state: MachineState.Unavailable };
  }
  switch (status.phase) {
    case ComputerConnectionPhase.Connected:
      return { state: MachineState.Connected };
    case ComputerConnectionPhase.Connecting:
      return { state: MachineState.Connecting };
    case ComputerConnectionPhase.Reconnecting:
      return { state: MachineState.Reconnecting };
    case ComputerConnectionPhase.Waking:
      return { state: MachineState.Waking };
    case ComputerConnectionPhase.None:
      return { state: undialedMachineState(computer) };
    case ComputerConnectionPhase.Failed: {
      const retryable =
        !(status.error instanceof ConnectionFailureError) ||
        status.error.retryable;
      const error = { message: status.error.message, retryable };
      if (!retryable) return { state: MachineState.Unavailable, error };
      if (isByomProvider(computer.providerType)) {
        return { state: MachineState.Offline };
      }
      // A discovery dial doesn't wake, so failing it means the computer is
      // paused, unless it failed transiently. The relay's offline answer
      // can't be singled out: the SDK reports it as an unreachable daemon.
      // A failed wake is a real problem.
      return status.intent === ComputerConnectIntent.Discover &&
        isPausedDialFailure(status.error)
        ? { state: MachineState.Paused }
        : { state: MachineState.Unavailable, error };
    }
    default:
      return assertNever(status);
  }
}

/** The last connect to the machine failed, and retrying can help. */
export function isMachineFailed(machine: MachineEntry): boolean {
  return (
    machine.state === MachineState.Unavailable &&
    machine.error?.retryable === true
  );
}

/**
 * Whether a BYOM machine's droids wait on a dial to learn whether its daemon
 * is up: until it settles they are neither idle nor Unavailable.
 */
export function isByomDialPending(machine: MachineEntry | undefined): boolean {
  return (
    machine?.kind === MachineKind.Byom &&
    (machine.state === MachineState.Checking ||
      machine.state === MachineState.Connecting)
  );
}

/**
 * Whether Force reboot is offered, as Desktop gates it: the backend reboots
 * only E2B computers whose status is Active, template computers included.
 * Checked against the provider, since the kind label groups every hosted
 * provider as a Droid computer.
 */
export function canForceReboot(machine: MachineEntry): boolean {
  return (
    machine.kind !== MachineKind.ThisMachine &&
    machine.computer?.providerType === ComputerProviderType.E2B &&
    machine.computer.status === ComputerStatus.Active &&
    (machine.state === MachineState.Connected || isMachineFailed(machine))
  );
}

/**
 * The machines a session's calls can route to: the listed ones, plus the
 * computer this host is registered as, which views show as this machine.
 */
export function getRoutableMachines(
  state: MachineInventoryState
): readonly MachineEntry[] {
  return state.hostComputer
    ? [...state.machines, state.hostComputer]
    : state.machines;
}

/** Whether two machine lists render the same. */
export function isSameMachineList(
  a: readonly MachineEntry[],
  b: readonly MachineEntry[]
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.id === other.id &&
        entry.name === other.name &&
        entry.kind === other.kind &&
        entry.state === other.state &&
        entry.computer === other.computer &&
        entry.daemonVersion === other.daemonVersion &&
        entry.error?.message === other.error?.message &&
        entry.error?.retryable === other.error?.retryable
      );
    })
  );
}
