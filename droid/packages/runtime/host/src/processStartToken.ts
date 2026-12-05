import { readFileSync } from 'node:fs';

import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { KINFO_PROC_SIZE, UNKNOWN_START_TOKEN } from './constants';

import type { DarwinProcessQuery, ProcessTableEntry } from './types';

type Pointer = number;

/**
 * The part of `bun:ffi` this module calls. The package is typed for Node, so
 * the builtin is described here instead of through `@types/bun`.
 */
interface BunFfi {
  dlopen<Symbols>(
    name: string,
    symbols: Record<keyof Symbols, { args: unknown[]; returns: unknown }>
  ): { symbols: Symbols };
  FFIType: Record<'i32' | 'u32' | 'u64' | 'ptr', unknown>;
  ptr(view: ArrayBufferView): Pointer;
}

function isBunFfi<Ffi>(module: unknown): module is Ffi {
  return (
    typeof module === 'object' &&
    module !== null &&
    'dlopen' in module &&
    typeof module.dlopen === 'function' &&
    'ptr' in module &&
    typeof module.ptr === 'function' &&
    'FFIType' in module &&
    typeof module.FFIType === 'object'
  );
}

let bunFfi: unknown;

/**
 * `bun:ffi`, checked for the members the native readers use; `Ffi` is the
 * caller's typing of them. Read from the process rather than imported, so a
 * start token can be read in the same tick as a spawn, and so no module
 * system has to resolve the Bun builtin: this file also loads under Node,
 * as an ES module (Vitest) and as CommonJS (Playwright), where the native
 * readers never run.
 */
export function loadBunFfi<Ffi = BunFfi>(): Ffi {
  bunFfi ??= process.getBuiltinModule('bun:ffi');
  if (!isBunFfi<Ffi>(bunFfi)) {
    throw new MetaError('bun:ffi lacks the native API', {
      reason: 'bun_ffi_unavailable',
    });
  }
  return bunFfi;
}

// `BigInt()` rather than literals: the package compiles for targets without them.
const MICROS_PER_SECOND = BigInt(1_000_000);

/**
 * The start token of a process that started `epochMicros` after the epoch:
 * a fixed-width UTC timestamp with seven fractional digits, the last always
 * 0, so tokens order as text. It is the form CIM prints `CreationDate` in.
 */
export function formatStartToken(epochMicros: bigint): string {
  const second = new Date(Number(epochMicros / MICROS_PER_SECOND) * 1000)
    .toISOString()
    .slice(0, 19);
  return `${second}.${String(epochMicros % MICROS_PER_SECOND).padStart(6, '0')}0Z`;
}

// ---------------------------------------------------------------------------
// Windows: OpenProcess + GetProcessTimes
// ---------------------------------------------------------------------------

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const FILETIME_UNIX_EPOCH = BigInt('116444736000000000');
const FILETIME_TICKS_PER_MICROSECOND = BigInt(10);

/** A zero `FILETIME` is a withheld creation time; none predates 1970. */
export function windowsStartToken(createTime: bigint): string {
  return createTime < FILETIME_UNIX_EPOCH
    ? UNKNOWN_START_TOKEN
    : formatStartToken(
        (createTime - FILETIME_UNIX_EPOCH) / FILETIME_TICKS_PER_MICROSECOND
      );
}

interface WindowsProcessQuery {
  OpenProcess(
    desiredAccess: number,
    inheritHandle: number,
    pid: number
  ): Pointer | bigint | null;
  GetProcessTimes(
    handle: Pointer | bigint,
    creationTime: Pointer,
    exitTime: Pointer,
    kernelTime: Pointer,
    userTime: Pointer
  ): number;
  CloseHandle(handle: Pointer | bigint): number;
}

let windowsProcessQuery: unknown;

function isWindowsProcessQuery<Symbols>(symbols: unknown): symbols is Symbols {
  return (
    typeof symbols === 'object' &&
    symbols !== null &&
    'OpenProcess' in symbols &&
    'GetProcessTimes' in symbols &&
    'CloseHandle' in symbols
  );
}

/**
 * kernel32's `OpenProcess`, `GetProcessTimes` and `CloseHandle`; `Symbols` is
 * the caller's typing of the three.
 */
export function loadWindowsProcessQuery<
  Symbols = WindowsProcessQuery,
>(): Symbols {
  if (windowsProcessQuery === undefined) {
    const { dlopen, FFIType } = loadBunFfi();
    windowsProcessQuery = dlopen<WindowsProcessQuery>('kernel32.dll', {
      OpenProcess: {
        args: [FFIType.u32, FFIType.i32, FFIType.u32],
        returns: FFIType.ptr,
      },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
  }
  if (!isWindowsProcessQuery<Symbols>(windowsProcessQuery)) {
    throw new MetaError('kernel32 lacks the process query API', {
      reason: 'kernel32_unavailable',
    });
  }
  return windowsProcessQuery;
}

/** The start token of the process `handle` refers to; undefined when unread. */
export function processHandleStartToken<Handle, Address>(
  symbols: {
    GetProcessTimes(
      process: Handle,
      creationTime: Address,
      exitTime: Address,
      kernelTime: Address,
      userTime: Address
    ): number;
  },
  ptr: (view: BigUint64Array) => Address,
  handle: Handle
): string | undefined {
  // Each FILETIME is two little-endian u32 words, which read back as one u64.
  const creationTime = new BigUint64Array(1);
  const exitTime = new BigUint64Array(1);
  const kernelTime = new BigUint64Array(1);
  const userTime = new BigUint64Array(1);
  return symbols.GetProcessTimes(
    handle,
    ptr(creationTime),
    ptr(exitTime),
    ptr(kernelTime),
    ptr(userTime)
  ) === 0
    ? undefined
    : windowsStartToken(creationTime[0]!);
}

/**
 * The start token of the Windows process holding `pid`; undefined when it
 * cannot be opened or its creation time is withheld.
 */
export function readWindowsStartToken(pid: number): string | undefined {
  const { ptr } = loadBunFfi();
  const symbols = loadWindowsProcessQuery();
  const handle = symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === null) return undefined;
  try {
    const startToken = processHandleStartToken(symbols, ptr, handle);
    return startToken === UNKNOWN_START_TOKEN ? undefined : startToken;
  } finally {
    symbols.CloseHandle(handle);
  }
}

// ---------------------------------------------------------------------------
// macOS: sysctl(KERN_PROC)
// ---------------------------------------------------------------------------

const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_PID = 1;
/** `p_starttime`: a `timeval`, 64-bit seconds then 32-bit microseconds. */
const KINFO_PROC_START_TIME_SECONDS = 0;
const KINFO_PROC_START_TIME_MICROS = 8;
/** `e_ppid`. */
const KINFO_PROC_PARENT_PID = 560;

/** The start token of the `kinfo_proc` entry at `offset` of `view`. */
export function kinfoProcStartToken(view: DataView, offset: number): string {
  return formatStartToken(
    view.getBigInt64(offset + KINFO_PROC_START_TIME_SECONDS, true) *
      MICROS_PER_SECOND +
      BigInt(view.getInt32(offset + KINFO_PROC_START_TIME_MICROS, true))
  );
}

/** The pid of the parent of the `kinfo_proc` entry at `offset` of `view`. */
export function kinfoProcParentPid(view: DataView, offset: number): number {
  return view.getInt32(offset + KINFO_PROC_PARENT_PID, true);
}

interface LibSystemSysctl {
  sysctl(
    name: Pointer,
    nameLength: number,
    oldValue: Pointer | null,
    oldLength: Pointer,
    newValue: Pointer | null,
    newLength: number
  ): number;
}

let libSystemSysctl: LibSystemSysctl | undefined;

/** `sysctl(CTL_KERN, KERN_PROC, ...name)` as a `DarwinProcessQuery`. */
export function darwinProcessQuery(...name: number[]): DarwinProcessQuery {
  const { dlopen, FFIType, ptr } = loadBunFfi();
  libSystemSysctl ??= dlopen<LibSystemSysctl>('/usr/lib/libSystem.B.dylib', {
    sysctl: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u64,
      ],
      returns: FFIType.i32,
    },
  }).symbols;
  const symbols = libSystemSysctl;
  const mib = new Int32Array([CTL_KERN, KERN_PROC, ...name]);
  return (buffer, length) =>
    symbols.sysctl(
      ptr(mib),
      mib.length,
      buffer === null ? null : ptr(buffer),
      ptr(length),
      null,
      0
    );
}

/**
 * The `kinfo_proc` of the macOS process holding `pid`: one
 * `sysctl(KERN_PROC_PID)` into a buffer sized for one, which the kernel
 * leaves empty when no process holds `pid`.
 */
export function readDarwinKinfoProc(pid: number): DataView | undefined {
  const buffer = new Uint8Array(KINFO_PROC_SIZE);
  const length = new BigUint64Array([BigInt(KINFO_PROC_SIZE)]);
  return darwinProcessQuery(KERN_PROC_PID, pid)(buffer, length) === 0 &&
    Number(length[0]!) === KINFO_PROC_SIZE
    ? new DataView(buffer.buffer)
    : undefined;
}

// ---------------------------------------------------------------------------
// Linux: /proc
// ---------------------------------------------------------------------------

/**
 * Parses comm, ppid, pgrp, start ticks, and whether the process is a zombie
 * from `/proc/<pid>/stat` content.
 *
 * The comm field may contain spaces and parentheses, so fields are located
 * relative to the last `)` rather than by splitting the whole line.
 */
export function parseProcStat(content: string): ProcessTableEntry | undefined {
  const commandStart = content.indexOf('(');
  const commandEnd = content.lastIndexOf(')');
  if (commandStart === -1 || commandEnd < commandStart) return undefined;
  const fieldsAfterCommand = content
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(fieldsAfterCommand[1]);
  const pgrp = Number(fieldsAfterCommand[2]);
  const startTicks = Number(fieldsAfterCommand[19]);
  if (!Number.isSafeInteger(ppid) || ppid < 0) return undefined;
  if (!Number.isSafeInteger(pgrp) || pgrp < 0) return undefined;
  if (!Number.isSafeInteger(startTicks) || startTicks < 0) return undefined;
  return {
    ppid,
    pgrp,
    comm: content.slice(commandStart + 1, commandEnd),
    startTicks,
    ...(fieldsAfterCommand[0] === 'Z' &&
      Number(fieldsAfterCommand[17]) === 1 && { zombie: true as const }),
  };
}

let linuxBootId: string | undefined;

/**
 * What names this boot of a Linux machine. The identity of every process it
 * runs starts with it, so a process of another boot is known to be gone
 * without looking its pid up.
 */
export function readLinuxBootId(): string {
  linuxBootId ??= readFileSync(
    '/proc/sys/kernel/random/boot_id',
    'utf8'
  ).trim();
  return linuxBootId;
}

/**
 * What tells the Linux process that started `startTicks` clock ticks after
 * this boot from every other process the machine has run. Both parts are
 * fixed by the kernel, so every reader prints it alike; see
 * `readProcessIdentity`.
 */
export function linuxProcessIdentity(startTicks: number): string {
  return `${readLinuxBootId()}-${startTicks}`;
}

/** Why a `/proc/<pid>/stat` read fails when no process this reader can see holds the pid. */
const NO_SUCH_PROCESS_CODES: ReadonlySet<string | undefined> = new Set([
  'ENOENT',
  'ESRCH',
  'EPERM',
  'EACCES',
]);

/**
 * What `read` gives of one process, or undefined when it fails: for want of
 * the process, or for a reason worth a warning, given once per `unreadable`,
 * which names the read. Off Linux the readers are native, so there it is
 * undefined under Node, which has no `bun:ffi`.
 */
function readOfProcess<Read>(
  unreadable:
    | 'process_identity_unreadable'
    | 'process_parent_unreadable'
    | 'process_state_unreadable',
  read: () => Read | undefined
): Read | undefined {
  if (process.platform !== 'linux' && !('bun' in process.versions)) {
    return undefined;
  }
  try {
    return read();
  } catch (error) {
    if (!NO_SUCH_PROCESS_CODES.has(getErrorCode(error))) {
      logWarnOnce(unreadable, 'Could not read a process', {
        cause: error,
        key: unreadable,
      });
    }
    return undefined;
  }
}

/**
 * What tells the process holding `pid` from every other holder of that pid,
 * printed alike by every process on the machine, so one process can record
 * it for another to check. Windows and macOS store a process's start time,
 * so there it is the start token. A Linux start time is only known as ticks
 * after boot, and a token made from it needs the boot time, which
 * `/proc/stat` derives from the wall clock and so moves whenever the clock is
 * stepped: two readers can print different tokens for one live process.
 * Linux therefore names the boot and the start tick, both fixed by the
 * kernel. Undefined when no process holds `pid`, its creation time is
 * withheld, or the read fails, as the native readers do under Node, which
 * has no `bun:ffi`.
 */
export function readProcessIdentity(pid: number): string | undefined {
  return readOfProcess('process_identity_unreadable', () => {
    switch (process.platform) {
      case 'win32':
        return readWindowsStartToken(pid);
      case 'darwin': {
        const entry = readDarwinKinfoProc(pid);
        return entry && kinfoProcStartToken(entry, 0);
      }
      case 'linux': {
        const startTicks = parseProcStat(
          readFileSync(`/proc/${pid}/stat`, 'utf8')
        )?.startTicks;
        return startTicks === undefined
          ? undefined
          : linuxProcessIdentity(startTicks);
      }
      default:
        return undefined;
    }
  });
}

/**
 * Whether the Linux process holding `pid` has exited and only waits to be
 * reaped. False off Linux, and when its state cannot be read.
 */
export function isUnreapedProcess(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  return (
    readOfProcess(
      'process_state_unreadable',
      () => parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.zombie
    ) ?? false
  );
}

/**
 * The pid of the parent of the process holding `pid`, as the kernel has it
 * now: a process whose parent has exited has another. Undefined when no
 * process holds `pid` or the read fails, as for `readProcessIdentity`, and
 * on Windows, where the pid a process records for its parent is never
 * taken back and can come to name another process.
 */
export function readParentPid(pid: number): number | undefined {
  return readOfProcess('process_parent_unreadable', () => {
    switch (process.platform) {
      case 'darwin': {
        const entry = readDarwinKinfoProc(pid);
        return entry && kinfoProcParentPid(entry, 0);
      }
      case 'linux':
        return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.ppid;
      default:
        return undefined;
    }
  });
}

// ---------------------------------------------------------------------------
// POSIX job control: tcgetpgrp + getpgrp
// ---------------------------------------------------------------------------

interface LibcProcessGroups {
  tcgetpgrp(fd: number): number;
  getpgrp(): number;
}

let libcProcessGroups: LibcProcessGroups | undefined;

/**
 * Whether this process's group is the foreground group of the terminal open
 * on `fd`. A job the shell runs in the background is not, nor is one
 * continued while another job holds the terminal, nor any process when no
 * terminal is open on `fd`. A Windows console has no job control, so there
 * every process is.
 */
export function ownsTerminalForeground(fd: number): boolean {
  if (process.platform === 'win32') return true;
  const { dlopen, FFIType } = loadBunFfi();
  // The Linux build links glibc, whose soname this is.
  libcProcessGroups ??= dlopen<LibcProcessGroups>(
    process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6',
    {
      tcgetpgrp: { args: [FFIType.i32], returns: FFIType.i32 },
      getpgrp: { args: [], returns: FFIType.i32 },
    }
  ).symbols;
  return libcProcessGroups.tcgetpgrp(fd) === libcProcessGroups.getpgrp();
}
