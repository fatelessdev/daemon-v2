import { readFileSync } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { MetaError } from '@factory/logging/errors';
import {
  darwinProcessQuery,
  formatStartToken,
  kinfoProcParentPid,
  kinfoProcStartToken,
  linuxProcessIdentity,
  loadBunFfi,
  loadWindowsProcessQuery,
  processHandleStartToken,
  readDarwinKinfoProc,
  readWindowsStartToken,
  windowsStartToken,
  type DarwinProcessQuery,
} from '@factory/runtime/host';
import {
  KINFO_PROC_SIZE,
  UNKNOWN_START_TOKEN,
} from '@factory/runtime/host/constants';
import { getErrorCode } from '@factory/utils/errors';

import {
  listProcessIds,
  parseVmRssKb,
  readProcessTable as readProcfsTable,
} from '@/perf-engine/procfs';
import type { OsProcessRow, ProcessIdentity, ProcessRow } from '@/utils/types';

import type { Pointer } from 'bun:ffi';
import type { ChildProcess } from 'node:child_process';

/** The part of `bun:ffi` the native readers use. */
type BunFfi = Pick<typeof import('bun:ffi'), 'dlopen' | 'FFIType' | 'ptr'>;

/** The start token of a process created at the epoch-millisecond `ms`. */
export function startTokenAtMs(ms: number): string {
  return formatStartToken(BigInt(Math.trunc(ms)) * 1000n);
}

// ---------------------------------------------------------------------------
// Windows: NtQuerySystemInformation(SystemProcessInformation)
// ---------------------------------------------------------------------------

const SYSTEM_PROCESS_INFORMATION = 5;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const WINDOWS_INITIAL_BUFFER_BYTES = 1024 * 1024;
const WINDOWS_BUFFER_SLACK_BYTES = 64 * 1024;
const WINDOWS_BUFFER_GROWTH_ATTEMPTS = 8;
/** 64-bit `SYSTEM_PROCESS_INFORMATION` field offsets. */
const WINDOWS_ENTRY = {
  nextEntryOffset: 0x00,
  createTime: 0x20,
  imageNameLength: 0x38,
  imageNameBuffer: 0x40,
  uniqueProcessId: 0x50,
  inheritedFromUniqueProcessId: 0x58,
  workingSetSize: 0x90,
  privatePageCount: 0xc8,
} as const;
/** Bytes an entry must have inside the filled region for every field above. */
const WINDOWS_ENTRY_READ_BYTES = WINDOWS_ENTRY.privatePageCount + 8;
const UTF16_LE = new TextDecoder('utf-16le');

function windowsTableViolation(reason: string): MetaError {
  return new MetaError('Windows process table buffer is malformed', {
    reason,
  });
}

/**
 * A parent is never created after its child, so a row whose named parent was
 * created after it names a later holder of that PID, and its parent becomes
 * 0, as after reparenting to a process outside the tree. Linux needs this
 * because a `/proc` scan is not a snapshot: it can read a child naming its
 * parent, then that PID's next holder. It orders by start ticks, which count
 * from boot and never step; its tokens do not order as text. Windows needs
 * it because `InheritedFromUniqueProcessId` keeps an exited creator's PID,
 * and orders by start token, taking the calendar-clock `CreateTime` risk
 * that a backward step cuts a real link; `creatorPid` keeps the kernel's
 * link either way.
 * macOS reparents, so it keeps every link rather than take that risk with
 * its calendar-clock `p_starttime`. A creation time missing from
 * `startByPid` on either side proves nothing, so that link stays.
 */
function cutReusedParentLinks<Start extends string | number>(
  rows: OsProcessRow[],
  startByPid: ReadonlyMap<number, Start>
): OsProcessRow[] {
  for (const row of rows) {
    const parentStart = startByPid.get(row.parentPid);
    const start = startByPid.get(row.pid);
    if (
      parentStart !== undefined &&
      start !== undefined &&
      parentStart > start
    ) {
      row.parentPid = 0;
    }
  }
  return rows;
}

/**
 * Decodes the `SYSTEM_PROCESS_INFORMATION` chain the kernel wrote into the
 * first `filledLength` bytes of `buffer`, which started at `baseAddress`.
 * Every entry offset and image-name span is checked against the filled
 * region; a violation throws rather than decoding memory past it.
 */
export function decodeWindowsProcessInformation(
  buffer: Readonly<Uint8Array>,
  filledLength: number,
  baseAddress: bigint
): OsProcessRow[] {
  if (filledLength > buffer.byteLength) {
    throw windowsTableViolation('filled_length_exceeds_buffer');
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, filledLength);
  const rows: OsProcessRow[] = [];
  let offset = 0;
  for (;;) {
    if (offset + WINDOWS_ENTRY_READ_BYTES > filledLength) {
      throw windowsTableViolation('entry_out_of_range');
    }
    const next = view.getUint32(offset + WINDOWS_ENTRY.nextEntryOffset, true);
    const nameLength = view.getUint16(
      offset + WINDOWS_ENTRY.imageNameLength,
      true
    );
    const namePointer = view.getBigUint64(
      offset + WINDOWS_ENTRY.imageNameBuffer,
      true
    );
    let programName = '';
    if (namePointer !== 0n && nameLength > 0) {
      const nameOffset = namePointer - baseAddress;
      if (
        nameOffset < 0n ||
        nameOffset + BigInt(nameLength) > BigInt(filledLength)
      ) {
        throw windowsTableViolation('image_name_out_of_range');
      }
      const start = Number(nameOffset);
      programName = UTF16_LE.decode(buffer.subarray(start, start + nameLength));
    }
    const creatorPid = Number(
      view.getBigUint64(
        offset + WINDOWS_ENTRY.inheritedFromUniqueProcessId,
        true
      )
    );
    rows.push({
      pid: Number(
        view.getBigUint64(offset + WINDOWS_ENTRY.uniqueProcessId, true)
      ),
      parentPid: creatorPid,
      creatorPid,
      startToken: windowsStartToken(
        view.getBigUint64(offset + WINDOWS_ENTRY.createTime, true)
      ),
      programName,
      rssBytes: Number(
        view.getBigUint64(offset + WINDOWS_ENTRY.workingSetSize, true)
      ),
      privateBytes: Number(
        view.getBigUint64(offset + WINDOWS_ENTRY.privatePageCount, true)
      ),
    });
    if (next === 0) {
      return cutReusedParentLinks(
        rows,
        new Map(
          rows.flatMap((row) =>
            row.startToken === UNKNOWN_START_TOKEN
              ? []
              : [[row.pid, row.startToken] as const]
          )
        )
      );
    }
    if (next < WINDOWS_ENTRY_READ_BYTES) {
      throw windowsTableViolation('entry_out_of_range');
    }
    offset += next;
  }
}

/**
 * `NtQuerySystemInformation(SystemProcessInformation)` into `buffer`: the
 * status as the binding's signed i32, with the length the table needs (or
 * filled) written to `returnLength[0]`.
 */
type WindowsProcessQuery = (
  buffer: Uint8Array,
  returnLength: Uint32Array
) => number;

/**
 * Runs `query` with a buffer that grows until the table fits, then decodes
 * it. `addressOf` is where the kernel saw the buffer, which the image-name
 * pointers in the table point into.
 */
export function queryWindowsProcessTable(
  query: WindowsProcessQuery,
  addressOf: (buffer: Uint8Array) => bigint
): OsProcessRow[] {
  let size = WINDOWS_INITIAL_BUFFER_BYTES;
  for (
    let attempt = 0;
    attempt < WINDOWS_BUFFER_GROWTH_ATTEMPTS;
    attempt += 1
  ) {
    const buffer = new Uint8Array(size);
    const returnLength = new Uint32Array(1);
    const signedStatus = query(buffer, returnLength);
    // NTSTATUS values are unsigned.
    const status = signedStatus < 0 ? signedStatus + 2 ** 32 : signedStatus;
    if (status === STATUS_INFO_LENGTH_MISMATCH) {
      size = Math.max(size * 2, returnLength[0]! + WINDOWS_BUFFER_SLACK_BYTES);
      continue;
    }
    if (status !== 0) {
      throw new MetaError('NtQuerySystemInformation failed', {
        reason: 'nt_status',
        statusCode: `0x${status.toString(16)}`,
      });
    }
    return decodeWindowsProcessInformation(
      buffer,
      returnLength[0]!,
      addressOf(buffer)
    );
  }
  throw new MetaError('Windows process table never fit its buffer', {
    reason: 'buffer_growth_exhausted',
  });
}

interface NtdllSymbols {
  NtQuerySystemInformation(
    informationClass: number,
    buffer: Pointer,
    length: number,
    returnLength: Pointer
  ): number;
}

let ntdll: NtdllSymbols | undefined;

/** One handle for the process lifetime: the table is read every few seconds. */
function loadNtdll(): NtdllSymbols {
  if (!ntdll) {
    const { dlopen, FFIType } = loadBunFfi<BunFfi>();
    ntdll = dlopen('ntdll.dll', {
      NtQuerySystemInformation: {
        args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
    }).symbols;
  }
  return ntdll;
}

function readWindowsProcessTable(): OsProcessRow[] {
  const { ptr } = loadBunFfi<BunFfi>();
  const symbols = loadNtdll();
  return queryWindowsProcessTable(
    (buffer, returnLength) =>
      symbols.NtQuerySystemInformation(
        SYSTEM_PROCESS_INFORMATION,
        ptr(buffer),
        buffer.byteLength,
        ptr(returnLength)
      ),
    (buffer) => BigInt(ptr(buffer))
  );
}

// ---------------------------------------------------------------------------
// Windows: OpenProcess + GetProcessTimes + TerminateProcess
// ---------------------------------------------------------------------------

/** `PROCESS_TERMINATE` (0x0001) with `PROCESS_QUERY_LIMITED_INFORMATION` (0x1000). */
const PROCESS_TERMINATE_WITH_QUERY_ACCESS = 0x1001;

/** A Win32 `HANDLE` as the FFI binding hands it back. */
type ProcessHandle = Pointer | bigint;

interface Kernel32Symbols {
  CreateJobObjectW(
    attributes: Pointer | null,
    name: Pointer | null
  ): ProcessHandle | null;
  SetInformationJobObject(
    job: ProcessHandle,
    informationClass: number,
    information: Pointer,
    length: number
  ): number;
  TerminateJobObject(job: ProcessHandle, exitCode: number): number;
  GetLastError(): number;
  SetHandleInformation(
    handle: ProcessHandle,
    mask: number,
    flags: number
  ): number;
  InitializeProcThreadAttributeList(
    list: Pointer | null,
    count: number,
    flags: number,
    size: Pointer
  ): number;
  UpdateProcThreadAttribute(
    list: Pointer,
    flags: number,
    attribute: bigint,
    value: Pointer,
    size: bigint,
    previous: Pointer | null,
    returnedSize: Pointer | null
  ): number;
  DeleteProcThreadAttributeList(list: Pointer): void;
  CreateFileW(
    name: Pointer,
    access: number,
    share: number,
    attributes: Pointer,
    disposition: number,
    flags: number,
    template: ProcessHandle | null
  ): ProcessHandle | null;
  CreateProcessW(
    application: Pointer,
    command: Pointer,
    processAttributes: Pointer | null,
    threadAttributes: Pointer | null,
    inheritHandles: number,
    flags: number,
    environment: Pointer,
    cwd: Pointer | null,
    startup: Pointer,
    information: Pointer
  ): number;
  WaitForSingleObject(handle: ProcessHandle, milliseconds: number): number;
  GetExitCodeProcess(handle: ProcessHandle, code: Pointer): number;
  OpenProcess(
    desiredAccess: number,
    inheritHandle: number,
    pid: number
  ): ProcessHandle | null;
  GetProcessTimes(
    handle: ProcessHandle,
    creationTime: Pointer,
    exitTime: Pointer,
    kernelTime: Pointer,
    userTime: Pointer
  ): number;
  TerminateProcess(handle: ProcessHandle, exitCode: number): number;
  CloseHandle(handle: ProcessHandle): number;
}

let kernel32: Kernel32Symbols | undefined;

function loadKernel32(): Kernel32Symbols {
  if (!kernel32) {
    const { dlopen, FFIType } = loadBunFfi<BunFfi>();
    const rest = dlopen('kernel32.dll', {
      TerminateProcess: {
        args: [FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      CreateJobObjectW: {
        args: [FFIType.ptr, FFIType.ptr],
        returns: FFIType.ptr,
      },
      SetInformationJobObject: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      TerminateJobObject: {
        args: [FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      GetLastError: { args: [], returns: FFIType.u32 },
      SetHandleInformation: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32],
        returns: FFIType.i32,
      },
      InitializeProcThreadAttributeList: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      UpdateProcThreadAttribute: {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.u64,
          FFIType.ptr,
          FFIType.u64,
          FFIType.ptr,
          FFIType.ptr,
        ],
        returns: FFIType.i32,
      },
      DeleteProcThreadAttributeList: {
        args: [FFIType.ptr],
        returns: FFIType.void,
      },
      CreateFileW: {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.u32,
          FFIType.ptr,
        ],
        returns: FFIType.ptr,
      },
      CreateProcessW: {
        args: [
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.i32,
          FFIType.u32,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
          FFIType.ptr,
        ],
        returns: FFIType.i32,
      },
      WaitForSingleObject: {
        args: [FFIType.ptr, FFIType.u32],
        returns: FFIType.u32,
      },
      GetExitCodeProcess: {
        args: [FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    }).symbols;
    kernel32 = {
      ...loadWindowsProcessQuery<
        Pick<Kernel32Symbols, 'OpenProcess' | 'GetProcessTimes' | 'CloseHandle'>
      >(),
      ...rest,
    };
  }
  return kernel32;
}

export function loadWindowsProcessApi() {
  return { symbols: loadKernel32(), ptr: loadBunFfi<BunFfi>().ptr };
}

/**
 * Terminates the process `row` describes, but only while the PID still
 * belongs to the process the snapshot saw: the handle's own creation time
 * must print `row.startToken`, so a PID reused since the snapshot is never
 * touched. Every failure (open denied, already exited, identity mismatch)
 * returns silently; the caller re-reads the table to learn the outcome.
 */
export function terminateIfSnapshotMatches(
  symbols: Pick<
    Kernel32Symbols,
    'OpenProcess' | 'GetProcessTimes' | 'TerminateProcess' | 'CloseHandle'
  >,
  ptr: BunFfi['ptr'],
  row: Readonly<ProcessIdentity>
): void {
  const handle = symbols.OpenProcess(
    PROCESS_TERMINATE_WITH_QUERY_ACCESS,
    0,
    row.pid
  );
  if (handle === null) return;
  try {
    if (processHandleStartToken(symbols, ptr, handle) !== row.startToken) {
      return;
    }
    symbols.TerminateProcess(handle, 1);
  } finally {
    symbols.CloseHandle(handle);
  }
}

export async function terminateWindowsProcess(
  row: Readonly<ProcessIdentity>
): Promise<void> {
  terminateIfSnapshotMatches(loadKernel32(), loadBunFfi<BunFfi>().ptr, row);
}

// ---------------------------------------------------------------------------
// macOS: sysctl(KERN_PROC_ALL) + proc_pid_rusage
// ---------------------------------------------------------------------------

const KERN_PROC_ALL = 0;
const DARWIN_BUFFER_GROWTH_ATTEMPTS = 8;
const KINFO_PROC_SLACK_ENTRIES = 64;
/** `struct kinfo_proc` field offsets on 64-bit Darwin. */
const KINFO_PROC = {
  /** `p_stat`: one byte. */
  state: 36,
  pid: 40,
  comm: 243,
  pgid: 564,
} as const;
/** `SZOMB`: the `p_stat` of a process awaiting collection by its parent. */
const DARWIN_ZOMBIE_STATE = 5;
/** `MAXCOMLEN + 1`: a NUL-terminated name of at most 16 characters. */
const KINFO_PROC_COMM_BYTES = 17;
const RUSAGE_INFO_V2 = 2;
const RUSAGE_INFO_V2_SIZE = 160;
const RUSAGE_INFO_V2_RESIDENT_SIZE_OFFSET = 64;
const RUSAGE_INFO_V2_PHYS_FOOTPRINT_OFFSET = 72;
const UTF8 = new TextDecoder();

/**
 * Decodes the `kinfo_proc` array in the first `filledLength` bytes of
 * `buffer`. A filled length that is not a whole number of entries means the
 * layout is not the one these offsets describe, so it throws.
 */
export function decodeDarwinKinfoProc(
  buffer: Readonly<Uint8Array>,
  filledLength: number
): OsProcessRow[] {
  if (
    filledLength > buffer.byteLength ||
    filledLength % KINFO_PROC_SIZE !== 0
  ) {
    throw new MetaError('macOS process table buffer is malformed', {
      reason: 'filled_length_not_whole_entries',
    });
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, filledLength);
  const rows: OsProcessRow[] = [];
  for (let offset = 0; offset < filledLength; offset += KINFO_PROC_SIZE) {
    const comm = buffer.subarray(
      offset + KINFO_PROC.comm,
      offset + KINFO_PROC.comm + KINFO_PROC_COMM_BYTES
    );
    const terminator = comm.indexOf(0);
    rows.push({
      pid: view.getInt32(offset + KINFO_PROC.pid, true),
      parentPid: kinfoProcParentPid(view, offset),
      processGroupId: view.getInt32(offset + KINFO_PROC.pgid, true),
      startToken: kinfoProcStartToken(view, offset),
      programName: UTF8.decode(
        terminator === -1 ? comm : comm.subarray(0, terminator)
      ),
      ...(view.getUint8(offset + KINFO_PROC.state) === DARWIN_ZOMBIE_STATE && {
        zombie: true as const,
      }),
    });
  }
  return rows;
}

/**
 * Sizes the table, then fills a buffer with slack for processes started in
 * between, retrying the pair when the table outgrew the slack.
 */
export function queryDarwinProcessTable(
  query: DarwinProcessQuery
): OsProcessRow[] {
  const length = new BigUint64Array(1);
  for (let attempt = 0; attempt < DARWIN_BUFFER_GROWTH_ATTEMPTS; attempt += 1) {
    if (query(null, length) !== 0) {
      throw new MetaError('sysctl(KERN_PROC_ALL) size query failed', {
        reason: 'sysctl_size_failed',
      });
    }
    const size =
      Number(length[0]!) + KINFO_PROC_SLACK_ENTRIES * KINFO_PROC_SIZE;
    const buffer = new Uint8Array(size);
    length[0] = BigInt(size);
    // ENOMEM here means the table outgrew the slack between the two calls.
    if (query(buffer, length) !== 0) continue;
    return decodeDarwinKinfoProc(buffer, Number(length[0]!));
  }
  throw new MetaError('macOS process table never fit its buffer', {
    reason: 'buffer_growth_exhausted',
  });
}

/** `proc_pid_rusage(pid, RUSAGE_INFO_V2, usage)`; 0 on success. */
type ProcPidRusage = (pid: number, usage: Uint8Array) => number;

/**
 * Attaches `ri_resident_size` to every row whose rusage call succeeds. A
 * failed call (another uid's process, or one that exited) leaves the row's
 * identity in place without `rssBytes`.
 */
export function attachDarwinResidentSizes(
  rows: OsProcessRow[],
  procPidRusage: ProcPidRusage
): OsProcessRow[] {
  const usage = new Uint8Array(RUSAGE_INFO_V2_SIZE);
  const view = new DataView(usage.buffer);
  for (const row of rows) {
    if (procPidRusage(row.pid, usage) !== 0) continue;
    row.rssBytes = Number(
      view.getBigUint64(RUSAGE_INFO_V2_RESIDENT_SIZE_OFFSET, true)
    );
  }
  return rows;
}

interface LibSystemSymbols {
  proc_pid_rusage(pid: number, flavor: number, buffer: Pointer): number;
}

let libSystem: LibSystemSymbols | undefined;

function loadLibSystem(): LibSystemSymbols {
  if (!libSystem) {
    const { dlopen, FFIType } = loadBunFfi<BunFfi>();
    libSystem = dlopen('/usr/lib/libSystem.B.dylib', {
      proc_pid_rusage: {
        args: [FFIType.i32, FFIType.i32, FFIType.ptr],
        returns: FFIType.i32,
      },
    }).symbols;
  }
  return libSystem;
}

function readDarwinProcessTable(memory: boolean): OsProcessRow[] {
  const rows = queryDarwinProcessTable(darwinProcessQuery(KERN_PROC_ALL));
  if (!memory) return rows;
  const { ptr } = loadBunFfi<BunFfi>();
  const symbols = loadLibSystem();
  return attachDarwinResidentSizes(rows, (pid, usage) =>
    symbols.proc_pid_rusage(pid, RUSAGE_INFO_V2, ptr(usage))
  );
}

/**
 * macOS `ri_phys_footprint` per pid: the figure the kernel's memory-pressure
 * killer ranks by. It includes compressed and swapped pages and excludes
 * clean shared pages such as the mapped binary. Pids whose rusage call fails
 * are left out.
 */
export async function readMacosPhysFootprintBytes(
  pids: readonly number[]
): Promise<Map<number, number>> {
  const { ptr } = loadBunFfi<BunFfi>();
  const symbols = loadLibSystem();
  const usage = new Uint8Array(RUSAGE_INFO_V2_SIZE);
  const view = new DataView(usage.buffer);
  const readings = new Map<number, number>();
  for (const pid of pids) {
    if (symbols.proc_pid_rusage(pid, RUSAGE_INFO_V2, ptr(usage)) !== 0) {
      continue;
    }
    readings.set(
      pid,
      Number(view.getBigUint64(RUSAGE_INFO_V2_PHYS_FOOTPRINT_OFFSET, true))
    );
  }
  return readings;
}

// ---------------------------------------------------------------------------
// Linux: /proc
// ---------------------------------------------------------------------------

/**
 * Why a `/proc/<pid>/stat` read fails for a process this reader is not
 * meant to see: it exited mid-scan (ENOENT, ESRCH), or `hidepid` or a
 * security module hides it from this user (EPERM, EACCES), as `ps` would.
 */
const LINUX_UNSEEN_ENTRY_CODES: ReadonlySet<string | undefined> = new Set([
  'ENOENT',
  'ESRCH',
  'EPERM',
  'EACCES',
]);

/** The rows of `pids`, and the start tick of each by PID. */
function readLinuxEntries(
  pids: readonly number[],
  memory: boolean
): { rows: OsProcessRow[]; startTicks: Map<number, number> } {
  const { table, skippedErrors } = readProcfsTable(pids);
  // Any other failure leaves a live process unread, so the table could not
  // tell its owner's exit from a failed read.
  const unreadable = skippedErrors.find(
    (error) => !LINUX_UNSEEN_ENTRY_CODES.has(getErrorCode(error))
  );
  if (unreadable !== undefined) throw unreadable;
  const rows: OsProcessRow[] = [];
  const startTicks = new Map<number, number>();
  for (const [pid, entry] of table) {
    startTicks.set(pid, entry.startTicks);
    const row: OsProcessRow = {
      pid,
      parentPid: entry.ppid,
      processGroupId: entry.pgrp,
      startToken: linuxProcessIdentity(entry.startTicks),
      programName: entry.comm,
      ...(entry.zombie && { zombie: true as const }),
    };
    if (memory) {
      try {
        // Linux writes VmRSS only for a task with an address space, so a
        // missing line is a zombie, exiting task, or kernel thread: 0, as `ps`
        // reports it.
        row.rssBytes =
          (parseVmRssKb(readFileSync(`/proc/${pid}/status`, 'utf8')) ?? 0) *
          1024;
      } catch (error) {
        const code = getErrorCode(error);
        // Reaped between the stat and status reads.
        if (code === 'ENOENT' || code === 'ESRCH') continue;
        // Unreadable: the row keeps its identity so callers can tell
        // "unknown memory" from "gone".
      }
    }
    rows.push(row);
  }
  return { rows, startTicks };
}

/**
 * Entries read per event-loop turn. Each costs one or two synchronous
 * `/proc` reads of about 10 µs, so a turn holds the loop for 1 to 3 ms
 * however many processes the host runs.
 */
const LINUX_ENTRIES_PER_TURN = 128;

async function readLinuxProcessTable(memory: boolean): Promise<OsProcessRow[]> {
  const pids = listProcessIds();
  const rows: OsProcessRow[] = [];
  const startTicks = new Map<number, number>();
  for (let start = 0; start < pids.length; start += LINUX_ENTRIES_PER_TURN) {
    if (start > 0) await yieldToEventLoop();
    const read = readLinuxEntries(
      pids.slice(start, start + LINUX_ENTRIES_PER_TURN),
      memory
    );
    rows.push(...read.rows);
    for (const [pid, ticks] of read.startTicks) startTicks.set(pid, ticks);
  }
  return cutReusedParentLinks(rows, startTicks);
}

/**
 * Reads the OS process table in-process. Throws when the table cannot be
 * read. `memory: false` skips the per-process memory reads (Linux `status`,
 * macOS rusage); it does not strip memory the table read itself returns, as
 * on Windows. With `memory: true`, an unreadable row keeps its identity
 * without `rssBytes`; on Linux, a row that exits between reads is omitted.
 */
export async function readProcessTable({
  memory,
}: {
  memory: boolean;
}): Promise<OsProcessRow[]> {
  switch (process.platform) {
    case 'win32':
      return readWindowsProcessTable();
    case 'darwin':
      return readDarwinProcessTable(memory);
    default:
      return await readLinuxProcessTable(memory);
  }
}

/**
 * `pid` as it is at this moment, read from that one process. Undefined when
 * no process holds `pid` or the read fails, since an identity read must
 * never fail the spawn or the stop it serves. It is synchronous, so a caller
 * that signals in the same run acts on what it has just read. Whether the row
 * is the process the caller means depends on when it is read; see
 * `readChildStartToken`.
 */
export function readProcessRow(pid: number): ProcessRow | undefined {
  try {
    switch (process.platform) {
      case 'win32': {
        const startToken = readWindowsStartToken(pid);
        return startToken === undefined ? undefined : { startToken };
      }
      case 'darwin': {
        const entry = readDarwinKinfoProc(pid);
        return (
          entry &&
          decodeDarwinKinfoProc(
            new Uint8Array(entry.buffer),
            KINFO_PROC_SIZE
          )[0]
        );
      }
      default:
        return readLinuxEntries([pid], false).rows[0];
    }
  } catch {
    return undefined;
  }
}

/**
 * The start token `readProcessTable` reports for `pid`; undefined as for
 * `readProcessRow`, and when the OS withholds the creation time.
 */
export function readProcessStartToken(pid: number): string | undefined {
  const startToken = readProcessRow(pid)?.startToken;
  return startToken === UNKNOWN_START_TOKEN ? undefined : startToken;
}

/**
 * Whether `row`, as `readProcessRow` has just returned it for
 * `identity.pid`, shows `identity` running: the PID still holds the process
 * that started at its token, and that process has not exited. A caller that
 * reads the row and signals in the same synchronous run reaches that process
 * and no later holder of the number.
 */
export function isRunningAs(
  identity: ProcessIdentity,
  row: ProcessRow | undefined
): boolean {
  return (
    row !== undefined &&
    row.startToken !== UNKNOWN_START_TOKEN &&
    row.startToken === identity.startToken &&
    !row.zombie
  );
}

type TableLink = Pick<OsProcessRow, 'pid' | 'parentPid'>;

/** `rows` by PID and by parent PID, for walks through one table read. */
export function indexProcessTable<Row extends TableLink>(
  rows: Iterable<Row>
): { byPid: Map<number, Row>; childrenByParent: Map<number, Row[]> } {
  const byPid = new Map<number, Row>();
  const childrenByParent = new Map<number, Row[]>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    const siblings = childrenByParent.get(row.parentPid);
    if (siblings) {
      siblings.push(row);
    } else {
      childrenByParent.set(row.parentPid, [row]);
    }
  }
  return { byPid, childrenByParent };
}

/**
 * Walks breadth-first below `root`, descending into each child `adopt`
 * accepts. A row's parent is always its live parent (`readProcessTable`
 * cuts links to a later holder of the PID), so every child listed under a
 * live parent is offered.
 */
export function walkLiveDescendants<Row extends TableLink>(
  root: Row,
  childrenByParent: ReadonlyMap<number, readonly Row[]>,
  adopt: (child: Row) => boolean
): void {
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index]!;
    for (const child of childrenByParent.get(parent.pid) ?? []) {
      if (adopt(child)) queue.push(child);
    }
  }
}

/**
 * The members `rows` show running in the process group numbered `group`.
 * A zombie is not one: it has exited and no signal reaches it, though until
 * it is reaped the group's number goes on answering a probe.
 *
 * The rows are not one moment: a reader can list the PIDs before it reads
 * them, so a process born meanwhile is missing, and one that lives less
 * than the read takes may never be shown. So a listing is no evidence for a
 * signal to the group and none that the group is empty.
 */
export function groupMembersLeft(
  rows: Iterable<
    Pick<OsProcessRow, 'pid' | 'processGroupId' | 'startToken' | 'zombie'>
  >,
  group: number
): ProcessIdentity[] {
  const running: ProcessIdentity[] = [];
  for (const row of rows) {
    if (row.processGroupId === group && !row.zombie) {
      running.push({ pid: row.pid, startToken: row.startToken });
    }
  }
  return running;
}

/** Whether Node or Bun has reported `child`'s exit to this process. */
export function isExitShown(
  child: Pick<ChildProcess, 'exitCode' | 'signalCode'>
): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * The start token of `child`, or undefined once Node or Bun has reported its
 * exit. Read it in the event-loop task that spawned the child: the loop has
 * not processed the child's exit yet, so its PID still names it. (Bun on a
 * Linux kernel without `pidfd_open` reaps on a thread of its own and can free
 * the PID sooner, but Linux hands PIDs out in sequence, so the read then finds
 * no process unless the counter wraps first.) On Windows a later read is safe
 * too: the PID stays reserved while libuv holds the child's handle, and the
 * handle stays open through exit reporting, because libuv closes it in
 * `uv__process_endgame` after the runtime has set the exit code. On POSIX it
 * is not: where Bun reaps on a thread (that Linux case, and a macOS child
 * that is slow to become a zombie), it reports the exit in a later task.
 */
export function readChildStartToken(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>
): string | undefined {
  return child.pid !== undefined && !isExitShown(child)
    ? readProcessStartToken(child.pid)
    : undefined;
}
