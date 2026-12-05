import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { EnvironmentError, EnvironmentVariable } from '@factory/environment';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { getFactoryHomeOperationalPath } from '../../cli/src/home';
import { getProcessEnvironmentVariable } from '../../environment/src';
import { UNKNOWN_START_TOKEN } from './constants';
import {
  isUnreapedProcess,
  readLinuxBootId,
  readProcessIdentity,
} from './processStartToken';

import type { HostProcess, SealedProcess } from './types';

const HOST_PROCESS_NAME = /^(\d+)-([0-9a-z]+)$/;

/** An identity as a `HostProcess` carries it: what a file name keeps of it. */
function spellIdentity(identity: string): string {
  return identity.replace(/[^0-9a-z]/gi, '').toLowerCase();
}

function readIdentity(pid: number): string | undefined {
  const identity = readProcessIdentity(pid);
  return identity === undefined ? undefined : spellIdentity(identity);
}

/**
 * A process as one string, `<pid>-<identity>`: what a sealed child is handed
 * of its seal holder, and what a checkout claim's file name starts with.
 */
export function formatHostProcess({ pid, identity }: HostProcess): string {
  return `${pid}-${identity ?? UNKNOWN_START_TOKEN}`;
}

/** The process `formatHostProcess` printed as `name`; undefined for any other text. */
export function parseHostProcess(name: string): HostProcess | undefined {
  const match = HOST_PROCESS_NAME.exec(name);
  if (!match) return undefined;
  const pid = Number(match[1]);
  const identity = match[2];
  return identity === undefined || identity === UNKNOWN_START_TOKEN
    ? { pid }
    : { pid, identity };
}

/**
 * The process that sealed this one where the host cannot see its pid, as
 * bubblewrap's PID namespace does: handed by that process, which this one
 * cannot outlive, and inherited by everything this one starts. Undefined in
 * every other process.
 */
export function readSealHolder(): HostProcess | undefined {
  return parseHostProcess(
    getProcessEnvironmentVariable(
      EnvironmentVariable.FACTORY_CHECKOUT_CLAIM_HOLDER
    ) ?? ''
  );
}

/**
 * This boot, as the identity of each of its processes starts with it;
 * undefined when it cannot be read.
 */
function readBoot(): string | undefined {
  try {
    return spellIdentity(readLinuxBootId());
  } catch (error) {
    logWarnOnce(
      'host-boot-unreadable',
      'Could not read the boot that processes are named by',
      { cause: error }
    );
    return undefined;
  }
}

/** O_CLOEXEC as Linux numbers it, the one platform beacons are made on. */
const LINUX_O_CLOEXEC = 0o2000000;

/** A Linux boot as `readBoot` spells it: its id's 32 hex digits. */
const BOOT_NAME = /^[0-9a-f]{32}$/;

function beaconDirectory(boot: string): string | undefined {
  try {
    return getFactoryHomeOperationalPath('state', 'processes', boot);
  } catch (error) {
    if (error instanceof EnvironmentError) {
      return undefined;
    }
    logWarnOnce(
      'host-process-beacon-path',
      'Could not resolve where process beacons are kept',
      { code: getErrorCode(error) }
    );
    return undefined;
  }
}
/**
 * Where the beacon of `named`, a process of `boot`, is kept. A beacon is a
 * FIFO that its process holds open for reading while it runs. The kernel
 * closes it when the process ends, however it ends, and a FIFO no process
 * reads refuses a writer that will not wait for one. So whether a process
 * runs can be asked of its beacon from inside a seal, where its pid cannot
 * be looked up. Undefined when the Factory home cannot be resolved here,
 * as in a process that never set up its environment: it names no Factory
 * home, so it keeps no beacon, without a word.
 */
function beaconPath(boot: string, named: HostProcess): string | undefined {
  const directory = beaconDirectory(boot);
  return directory === undefined
    ? undefined
    : path.join(directory, formatHostProcess(named));
}

/**
 * The directory the beacons of `boot` are kept in, made, with the
 * directories of earlier boots gone: every process they name has ended.
 * Only a directory named as a boot is one; whatever else is kept beside
 * them stays. Undefined when it cannot be made.
 */
function prepareBeacons(boot: string): string | undefined {
  const directory = beaconDirectory(boot);
  if (directory === undefined) {
    return undefined;
  }
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const boots = path.dirname(directory);
    for (const entry of fs.readdirSync(boots, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== boot &&
        BOOT_NAME.test(entry.name)
      ) {
        fs.rmSync(path.join(boots, entry.name), {
          recursive: true,
          force: true,
        });
      }
    }
    return directory;
  } catch (error) {
    logWarnOnce(
      'host-process-beacons',
      'Could not make the directory process beacons are kept in',
      { code: getErrorCode(error) }
    );
    return undefined;
  }
}

function removeBeacon(beacon: string): void {
  try {
    fs.rmSync(beacon, { force: true });
  } catch (error) {
    logWarnOnce('host-process-beacon-removal', 'Could not remove a beacon', {
      code: getErrorCode(error),
    });
  }
}

/**
 * What the beacon of `recorded` says of it: running while a process reads
 * the beacon, ended once none does, and nothing when no FIFO is there.
 */
function readBeacon(boot: string, recorded: HostProcess): boolean | undefined {
  const beacon = beaconPath(boot, recorded);
  if (beacon === undefined) {
    return undefined;
  }
  let fd: number;
  try {
    fd = fs.openSync(
      beacon,
      fs.constants.O_WRONLY + fs.constants.O_NONBLOCK + fs.constants.O_NOFOLLOW
    );
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENXIO') {
      return false;
    }
    if (code !== 'ENOENT') {
      logWarnOnce('host-process-beacon-read', 'Could not read a beacon', {
        code,
      });
    }
    return undefined;
  }
  try {
    return fs.fstatSync(fd).isFIFO() ? true : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The pid namespace this process runs in, the one its pid is looked up in;
 * undefined off Linux and where it cannot be read.
 */
function readPidNamespace(): string | undefined {
  if (process.platform !== 'linux') {
    return undefined;
  }
  try {
    return spellIdentity(fs.readlinkSync('/proc/self/ns/pid'));
  } catch (error) {
    logWarnOnce(
      'host-pid-namespace-unreadable',
      'Could not read the pid namespace processes are looked up in',
      { code: getErrorCode(error) }
    );
    return undefined;
  }
}

let self: HostProcess | undefined;
let sealedSelf: SealedProcess | undefined;

/** This process as the processes of its own seal know it; undefined where it cannot be named. */
function readSealedSelf(): SealedProcess | undefined {
  if (sealedSelf?.pid !== process.pid) {
    const namespace = readPidNamespace();
    if (namespace === undefined) {
      return undefined;
    }
    const identity = readIdentity(process.pid);
    sealedSelf = {
      namespace,
      pid: process.pid,
      ...(identity !== undefined && { identity }),
    };
  }
  return sealedSelf;
}

/**
 * The process holding `pid`, this one by default, as the others on its host
 * know it. Inside a seal that is the seal holder, the one process of the
 * seal they can see, whichever pid is asked for; this process adds its own
 * name in the seal, which the rest of the seal checks it by. This process's
 * own name never changes, so it is read once.
 */
export function readHostProcess(pid: number = process.pid): HostProcess {
  const holder = readSealHolder();
  if (holder) {
    const seal = pid === process.pid ? readSealedSelf() : undefined;
    return seal === undefined ? holder : { ...holder, seal };
  }
  if (pid === self?.pid) return self;
  const identity = readIdentity(pid);
  const named = { pid, ...(identity !== undefined && { identity }) };
  if (pid === process.pid) {
    self = named;
  }
  return named;
}

let beaconHeld = false;

/**
 * Makes this process's beacon, once, on Linux and outside a seal, where the
 * one reader that cannot look its pid up is a sealed one. A process holds it
 * before it starts a seal, whose processes read its records, and before it
 * takes a lock a sealed process must be able to take over once it ends. One
 * that does neither makes none. The FIFO is made under a name no reader
 * asks for, opened, and only then given its own, so a reader never finds it
 * unread. It stays once the process ends, unread: a sealed reader tells
 * that the process ended by nothing else. A process whose beacon cannot be
 * made is one a sealed reader cannot tell ended.
 */
export function holdBeacon(): void {
  if (beaconHeld || process.platform !== 'linux' || readSealHolder()) {
    return;
  }
  beaconHeld = true;
  const named = readHostProcess();
  const boot = readBoot();
  if (boot === undefined || !named.identity?.startsWith(boot)) {
    return;
  }
  const directory = prepareBeacons(boot);
  if (directory === undefined) {
    return;
  }
  const beacon = path.join(directory, formatHostProcess(named));
  const staged = `${beacon}.${randomUUID()}`;
  try {
    const made = spawnSync('mkfifo', ['-m', '600', staged], {
      stdio: 'ignore',
    });
    if (made.status !== 0) {
      throw new MetaError('Could not make a FIFO', { cause: made.error });
    }
    // Never closed: the process holds its beacon for as long as it runs.
    fs.openSync(
      staged,
      fs.constants.O_RDONLY + fs.constants.O_NONBLOCK + LINUX_O_CLOEXEC
    );
    fs.renameSync(staged, beacon);
  } catch (error) {
    removeBeacon(staged);
    logWarnOnce(
      'host-process-beacon',
      'Could not make the beacon a sealed process checks this one by',
      { code: getErrorCode(error) }
    );
  }
}

/**
 * Shell text for the start of a command a POSIX shell runs on Linux, which
 * hands everything the command starts its seal holder. Inside a seal that
 * is this process's own, the shell being as hidden from the host as this
 * process is. Outside one it is the shell itself: the one process of the
 * command the host can see, and one that ends when the command does. So
 * what a process the command started leaves behind is given up with the
 * command, and not kept for as long as this process runs.
 *
 * The shell prints its name as `formatHostProcess` prints `readHostProcess`
 * of it. Its start tick is field 22 of its `stat`, counted past the command
 * name, which can hold spaces and parentheses. A shell that cannot read it
 * is named by its pid alone, and so is every shell when this boot cannot
 * be read. The fields are read in a subshell, whose `$$` is still the
 * shell's own, so the command gets the shell's variables and arguments as
 * they were. This process holds its beacon first, since the command seals
 * what it starts.
 */
export function sealHolderShellPrelude(): string {
  holdBeacon();
  const name = EnvironmentVariable.FACTORY_CHECKOUT_CLAIM_HOLDER;
  const holder = readSealHolder();
  if (holder) {
    return `export ${name}=${formatHostProcess(holder)}; `;
  }
  const boot = readBoot();
  if (boot === undefined) {
    return `export ${name}="$$-${UNKNOWN_START_TOKEN}"; `;
  }
  return `export ${name}="$(read -r s 2>/dev/null </proc/$$/stat; s=\${s##*) }; set -- $s; printf '%s' "$$-\${20:+${boot}}\${20:-${UNKNOWN_START_TOKEN}}")"; `;
}

/**
 * Whether a process with this pid exists, whichever process that is. `kill`
 * with signal 0 only checks. For a record that carries nothing but a pid;
 * one that names a `HostProcess` is judged by `isHostProcessAlive`.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'ESRCH') {
      return false;
    }
    // EPERM and other failures are treated as alive; the staleness window
    // still bounds how long such a lock can block writers.
    logWarn('Could not verify whether a lock-holding process is alive', {
      cause: error,
    });
    return true;
  }
}

/**
 * Whether two names are one process's: the same pid under the same
 * identity, with the liveness rule's allowance for an identity either side
 * could not read. For telling whether a record names a process this one
 * read by `readHostProcess`.
 */
export function isSameHostProcess(a: HostProcess, b: HostProcess): boolean {
  return (
    a.pid === b.pid &&
    (a.identity === undefined ||
      b.identity === undefined ||
      a.identity === b.identity)
  );
}

/** Whether a process named in this process's own pid namespace runs. */
function runsHere({ pid, identity }: SealedProcess | HostProcess): boolean {
  if (!isProcessAlive(pid) || isUnreapedProcess(pid)) {
    return false;
  }
  if (identity === undefined) {
    return true;
  }
  const current = readIdentity(pid);
  return current === undefined || current === identity;
}

/**
 * Whether a process a record names runs, as a process sealed under `holder`
 * can tell: the holder itself does, since nothing it seals outlives it; one
 * of an earlier boot does not; any other runs until its beacon shows it
 * ended. The seal cannot look a host's pid up, so a record no beacon speaks
 * for, written by a process that never started a seal or could not make its
 * beacon, reads as running: only a process outside a seal takes what it
 * holds.
 */
function runsBeyondSeal(recorded: HostProcess, holder: HostProcess): boolean {
  if (isSameHostProcess(recorded, holder)) {
    return true;
  }
  const boot = readBoot();
  if (recorded.identity === undefined || boot === undefined) {
    return true;
  }
  if (!recorded.identity.startsWith(boot)) {
    return false;
  }
  return readBeacon(boot, recorded) ?? true;
}

/**
 * Whether the process a record names still runs: its pid is held, by the
 * process that was recorded, which has not exited. A Linux process that
 * exited keeps its pid and start tick until its parent reaps it, which a
 * container's init may never do. The one liveness rule for a recorded
 * `HostProcess`, so a pid that passed to another process neither keeps what
 * the record guards nor frees it. An identity either side cannot read
 * counts as a match, so a reader without one (Node off Linux) judges by pid
 * alone.
 *
 * A record names the host's pids, which cannot be looked up inside a seal:
 * there a process of the same seal is judged by its name in the seal, and
 * any other by {@link runsBeyondSeal}.
 */
export function isHostProcessAlive(recorded: HostProcess): boolean {
  const holder = readSealHolder();
  if (holder === undefined) {
    return runsHere(recorded);
  }
  const { seal } = recorded;
  if (seal !== undefined && seal.namespace === readSealedSelf()?.namespace) {
    return runsHere(seal);
  }
  return runsBeyondSeal(recorded, holder);
}
