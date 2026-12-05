import path from 'node:path';

import { SessionHostKind, type SessionHolder } from '@factory/common/session';
import {
  getSessionAdmissionDir,
  SessionHostAdmission,
} from '@factory/daemon-core/session-host-admission';
import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';
import { MetaError } from '@factory/logging/errors';
import {
  inspectFileLockSync,
  isFileLockOwnerAlive,
} from '@factory/runtime/file-lock';
import { getFactoryDirName } from '@factory/utils/environment';

import { getDaemonMachineType, getEnv } from '@/environment';
import { getI18n } from '@/i18n';
import type { SessionHold } from '@/services/daemon/types';

let hostKind: SessionHostKind | undefined;

/** What this process's first ask decided, for the life of the process. */
let admission:
  | { readonly decided: SessionHostAdmission | undefined }
  | undefined;

/**
 * The session the process that started this one holds for it. A host gives
 * a worker one session, for the worker's life.
 */
let heldBySender: string | undefined;

/**
 * Names this process to the others on its machine, for what it is refused
 * and whom it refuses. Its entrypoint does, once, before anything in it
 * hosts a session.
 */
export function nameSessionHost(kind: SessionHostKind): void {
  if (hostKind !== undefined && hostKind !== kind) {
    throw new MetaError('Session host is already named', {
      owner: hostKind,
      type: kind,
    });
  }
  hostKind = kind;
}

/** What the Remote Control service records in its machine lock while it runs. */
const SERVICE_TENURES: ReadonlySet<string> = new Set([
  'service_starting',
  'service_open',
  'service_draining',
]);

let holdsSessions: boolean | undefined;

/** Whether the machine lock names a live Remote Control service as its owner. */
function serviceOwnsMachine(): boolean {
  try {
    const lock = inspectFileLockSync(
      path.join(getEnv().extras.homeDir, getFactoryDirName(), 'run', 'rc.lock')
    );
    return (
      lock.state === 'held' &&
      SERVICE_TENURES.has(lock.owner.label ?? '') &&
      isFileLockOwnerAlive(lock.owner)
    );
  } catch {
    // A lock that cannot be read names no service.
    return false;
  }
}

/**
 * Whether the processes of this machine hold the sessions they host: on a
 * Local machine where a live Remote Control service owns the machine lock.
 * A lock some other owner holds, or a dead one left, is a machine without
 * the service. Decided once, by the process's first ask.
 */
export function machineHoldsSessions(): boolean {
  holdsSessions ??=
    getDaemonMachineType() === MachineType.Local && serviceOwnsMachine();
  return holdsSessions;
}

function admitWhereServiceRuns(): SessionHostAdmission | undefined {
  if (!machineHoldsSessions()) {
    return undefined;
  }
  if (hostKind === undefined) {
    throw new MetaError('Session host was not named by its entrypoint');
  }
  const created = new SessionHostAdmission({
    directory: getSessionAdmissionDir(getEnv().extras.homeDir),
    kind: hostKind,
  });
  // Holds are files: one left behind would only be removed by the next
  // process to ask for its session.
  process.once('exit', () => created.close());
  return created;
}

/**
 * This process's admission to the sessions it hosts, on a Local machine the
 * Remote Control service runs on: one for the process, under the name its
 * entrypoint gave it, so every core and runner in it shares its holds.
 * Undefined elsewhere, where hosts share sessions: a Local machine without
 * the service, a Computer, and a workspace sandbox, which has one host.
 *
 * Decided by the process's first ask, from the service's record alone, so
 * no entry waits for the answer; a process that hosted sessions without
 * holds cannot begin holding them midway.
 */
export function getSessionHostAdmission(): SessionHostAdmission | undefined {
  admission ??= { decided: admitWhereServiceRuns() };
  return admission.decided;
}

/**
 * Notes what a request said with `heldBySender`: the process that started
 * this one holds `sessionId` for it. The statement is believed only where
 * the session's hold says so too, by naming that process. So a client that
 * drives a runner itself and holds nothing gains nothing by saying it: the
 * runner takes a hold of its own, as a process that was told nothing does,
 * and is refused a session another process hosts.
 */
export function noteSessionHeldBySender(sessionId: string): void {
  if (getSessionHostAdmission()?.starterHolds(sessionId)) {
    heldBySender = sessionId;
  }
}

function admissionFor(sessionId: string): SessionHostAdmission | undefined {
  return sessionId === heldBySender ? undefined : getSessionHostAdmission();
}

/**
 * This process's entry into `sessionId`: `run` under its admission, where
 * it has one. Rejects with `SessionInUseError` when another process hosts it.
 */
export function enterSession<Result>(
  sessionId: string,
  run: () => Promise<Result>
): Promise<Result> {
  const held = admissionFor(sessionId);
  return held ? held.entering(sessionId, run) : run();
}

/**
 * Takes `sessionId` for this process before it does anything to the session,
 * and keeps it until released: an entry that leaves a standing reference.
 * Undefined where the process holds nothing.
 */
export async function holdSessionHost(
  sessionId: string
): Promise<SessionHold | undefined> {
  let held = admissionFor(sessionId);
  if (!held) {
    return undefined;
  }
  await held.entering(sessionId, async () => held?.retain(sessionId));
  return {
    sessionId,
    release() {
      held?.release(sessionId);
      held = undefined;
    },
  };
}

const SESSION_IN_USE_MESSAGE_KEYS = {
  [SessionHostKind.Service]: 'errors:agent.sessionRunsInRemoteControl',
  [SessionHostKind.Desktop]: 'errors:agent.sessionInUseDesktop',
  [SessionHostKind.Terminal]: 'errors:agent.sessionInUseTerminal',
  [SessionHostKind.Exec]: 'errors:agent.sessionInUseExec',
  [SessionHostKind.Editor]: 'errors:agent.sessionInUseEditor',
  [SessionHostKind.Unknown]: 'errors:agent.sessionInUseUnknown',
} as const satisfies Record<SessionHostKind, string>;

/** What the user is told when another process hosts the session they asked for. */
export function sessionInUseMessage(holder: SessionHolder): string {
  return getI18n().t(SESSION_IN_USE_MESSAGE_KEYS[holder.kind], {
    pid: holder.pid,
  });
}
