/**
 * Job membership must precede the child's first instruction. Post-spawn
 * assignment races: libuv suspends only detached children, then resumes them
 * before returning. JOB_LIST (Windows 10+) makes creation and containment one
 * kernel action.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { PassThrough } from 'node:stream';

import { notFoundError } from 'cross-spawn/lib/enoent';
import parseCommand from 'cross-spawn/lib/parse';
import resolveCommand from 'cross-spawn/lib/util/resolveCommand';

import { MetaError } from '@factory/logging/errors';
import { isMissingPathError } from '@factory/utils/errors';

import { MCP_SERVER_EOF_GRACE_MS } from '@/mcp/constants';
import { McpStdioStartupFailureReason } from '@/mcp/enums';
import type { StdioFamily, StdioFamilySpec } from '@/mcp/types';
import { mcpCommandBasename } from '@/mcp/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { loadWindowsProcessApi } from '@/utils/processTable';

import type { ParsedCommand } from 'cross-spawn/lib/parse';
import type { Socket, Server } from 'node:net';
import type { Writable } from 'node:stream';

interface SpawnError extends Error {
  code: string;
  errno: string | number;
  syscall: string;
  path: string;
  spawnargs: string[];
}

type WindowsApi = ReturnType<typeof loadWindowsProcessApi>;
type Handle = NonNullable<
  ReturnType<WindowsApi['symbols']['CreateJobObjectW']>
>;

const ROOT_POLL_MS = 25;
const HANDLE_LIST = 0x20002n;
const JOB_LIST = 0x2000dn;
const WAIT_TIMEOUT = 258;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

function wide(value: string): Buffer {
  if (value.includes('\0')) {
    throw Object.assign(new MetaError('Windows spawn argument contains NUL'), {
      code: 'EINVAL',
    });
  }
  return Buffer.from(`${value}\0`, 'utf16le');
}

/** Both supported Windows ABIs (x64 and arm64) use these 64-bit layouts. */
export function windowsJobLimits(): Uint8Array {
  const limits = new Uint8Array(144);
  new DataView(limits.buffer).setUint32(16, 0x2000, true);
  return limits;
}

export function windowsStartupInfo(
  handles: readonly Handle[],
  attributes: bigint
): Uint8Array {
  const startup = new Uint8Array(112);
  const view = new DataView(startup.buffer);
  view.setUint32(0, 112, true);
  view.setUint32(60, 0x101, true); // USESTDHANDLES | USESHOWWINDOW; SW_HIDE is zero.
  handles.forEach((handle, i) =>
    view.setBigUint64(80 + i * 8, BigInt(handle), true)
  );
  view.setBigUint64(104, attributes, true);
  return startup;
}

export function windowsSecurityAttributes(): Uint8Array {
  const security = new Uint8Array(24);
  new DataView(security.buffer).setUint32(0, 24, true);
  return security;
}

export function windowsProcessInformation(information: Uint8Array) {
  const view = new DataView(
    information.buffer,
    information.byteOffset,
    information.byteLength
  );
  return {
    root: view.getBigUint64(0, true),
    thread: view.getBigUint64(8, true),
    pid: view.getUint32(16, true),
  };
}

function quoteArgument(argument: string): string {
  if (argument !== '' && !/[ \t"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function windowsCommandLine(
  parsed: Pick<ParsedCommand, 'command' | 'args' | 'options'>
): string {
  return [parsed.command, ...parsed.args]
    .map((argument) =>
      parsed.options.windowsVerbatimArguments
        ? argument
        : quoteArgument(argument)
    )
    .join(' ');
}

export function windowsEnvironment(env: Record<string, string>): Buffer {
  let previous: string | undefined;
  const entries = Object.keys(env)
    .sort((left, right) => {
      const foldedLeft = left.toUpperCase();
      const foldedRight = right.toUpperCase();
      if (foldedLeft !== foldedRight) return foldedLeft < foldedRight ? -1 : 1;
      return left < right ? -1 : left > right ? 1 : 0;
    })
    .filter((key) => {
      const folded = key.toUpperCase();
      if (previous === folded) return false;
      previous = folded;
      return true;
    })
    .map((key) => `${key}=${env[key]}`);
  if (entries.some((entry) => entry.includes('\0'))) {
    throw Object.assign(new MetaError('Windows environment contains NUL'), {
      code: 'EINVAL',
    });
  }
  return Buffer.from(`${entries.join('\0')}\0\0`, 'utf16le');
}

const WIN32_NOT_FOUND = new Set([2, 3, 15, 123, 126, 161, 203, 267, 4392]);

/** libuv's uv_translate_sys_error for the codes CreateProcessW returns. */
const WIN32_ERRNO = new Map<number, readonly [string, number]>([
  ...[5, 1314].map((win32) => [win32, ['EPERM', -4048]] as const),
  ...[740, 1920].map((win32) => [win32, ['EACCES', -4092]] as const),
  ...[8, 14].map((win32) => [win32, ['ENOMEM', -4057]] as const),
  ...[13, 87, 122].map((win32) => [win32, ['EINVAL', -4071]] as const),
  [193, ['EFTYPE', -4028]],
  ...[6, 1004].map((win32) => [win32, ['EBADF', -4083]] as const),
  [4, ['EMFILE', -4066]],
  ...[111, 206].map((win32) => [win32, ['ENAMETOOLONG', -4064]] as const),
  ...[32, 33, 231].map((win32) => [win32, ['EBUSY', -4082]] as const),
]);

export function windowsSpawnError(
  spec: Pick<StdioFamilySpec, 'command' | 'args'>,
  win32: number
): SpawnError {
  if (WIN32_NOT_FOUND.has(win32)) {
    return notFoundError(spec, 'spawn');
  }
  const [code, errno] = WIN32_ERRNO.get(win32) ?? ['UNKNOWN', -4094];
  return Object.assign(
    new MetaError('Windows process creation failed', {
      statusCode: String(win32),
    }),
    {
      code,
      errno,
      syscall: `spawn ${spec.command}`,
      path: spec.command,
      spawnargs: spec.args,
    }
  );
}

export function windowsAttributeList(
  api: WindowsApi,
  handles: readonly Handle[],
  job: Handle
) {
  const { symbols, ptr } = api;
  const size = new BigUint64Array(1);
  const fail = () =>
    windowsSpawnError(
      { command: 'InitializeProcThreadAttributeList', args: [] },
      symbols.GetLastError()
    );
  const sized = symbols.InitializeProcThreadAttributeList(
    null,
    2,
    0,
    ptr(size)
  );
  if (sized !== 0 || symbols.GetLastError() !== 122 || size[0] === 0n)
    throw fail();
  const storage = new Uint8Array(Number(size[0]));
  if (
    symbols.InitializeProcThreadAttributeList(ptr(storage), 2, 0, ptr(size)) ===
    0
  )
    throw fail();
  const inherited = new BigUint64Array(handles.map(BigInt));
  const jobs = new BigUint64Array([BigInt(job)]);
  try {
    for (const [attribute, value] of [
      [HANDLE_LIST, inherited],
      [JOB_LIST, jobs],
    ] as const) {
      if (
        symbols.UpdateProcThreadAttribute(
          ptr(storage),
          0,
          attribute,
          ptr(value),
          BigInt(value.byteLength),
          null,
          null
        ) === 0
      ) {
        throw fail();
      }
    }
  } catch (error) {
    symbols.DeleteProcThreadAttributeList(ptr(storage));
    throw error;
  }
  // Attribute values are borrowed until CreateProcessW returns.
  return {
    storage,
    inherited,
    jobs,
    dispose: () => symbols.DeleteProcThreadAttributeList(ptr(storage)),
  };
}

export function observeWindowsJob(
  api: WindowsApi,
  job: Handle,
  root: Handle,
  stdin: Writable,
  onExit: (result: { code: number } | { error: number }) => void
) {
  const { symbols, ptr } = api;
  let closed = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    if (closed) return;
    closed = true;
    if (grace !== undefined) clearTimeout(grace);
    symbols.TerminateJobObject(job, 1);
    symbols.CloseHandle(job);
  };
  const release = () => {
    if (closed || grace !== undefined) return;
    stdin.end();
    grace = setTimeout(terminate, MCP_SERVER_EOF_GRACE_MS);
    grace.unref();
  };
  // A zero-timeout wait needs no native callback trampoline or waiting thread.
  // The unref'd timer cannot keep an otherwise finished owner alive.
  const poll = setInterval(() => {
    const status = symbols.WaitForSingleObject(root, 0);
    if (status === WAIT_TIMEOUT) return;
    clearInterval(poll);
    const code = new Uint32Array(1);
    const read =
      status === 0 && symbols.GetExitCodeProcess(root, ptr(code)) !== 0;
    const result = read ? { code: code[0] } : { error: symbols.GetLastError() };
    terminate();
    symbols.CloseHandle(root);
    stdin.destroy();
    onExit(result);
  }, ROOT_POLL_MS);
  poll.unref();
  return { release };
}

async function openChildPipe(
  api: WindowsApi,
  security: Uint8Array,
  access: number,
  servers: Set<Server>,
  childHandles: Handle[],
  sockets: Set<Socket>
): Promise<Socket> {
  const server = createServer({ allowHalfOpen: true });
  servers.add(server);
  const path = `\\\\.\\pipe\\droid-mcp-${randomUUID()}`;
  server.listen(path);
  await once(server, 'listening');
  const connected = new Promise<Socket>((resolve, reject) => {
    server.once('connection', resolve);
    server.once('error', reject);
  });
  const handle = api.symbols.CreateFileW(
    api.ptr(wide(path)),
    access,
    0,
    api.ptr(security),
    3,
    0,
    null
  );
  if (
    handle === null ||
    BigInt(handle) === INVALID_HANDLE_VALUE ||
    BigInt(handle) === -1n
  ) {
    throw windowsSpawnError(
      { command: 'CreateFileW', args: [] },
      api.symbols.GetLastError()
    );
  }
  childHandles.push(handle);
  const socket = await connected;
  sockets.add(socket);
  return socket;
}

function isWindowsCommandConfirmedMissing(
  command: string,
  cwd: string | undefined,
  env: Record<string, string>
): boolean {
  if (!command) {
    return true;
  }
  const hasPathSeparator = command.includes('\\') || command.includes('/');
  const pathValue = Object.entries(env).findLast(
    ([key]) => key.toLowerCase() === 'path'
  )?.[1];
  const pathextValue =
    Object.entries(env).findLast(
      ([key]) => key.toLowerCase() === 'pathext'
    )?.[1] || '.EXE;.CMD;.BAT;.COM';
  const extensions = [
    '',
    ...pathextValue
      .split(';')
      .map((entry) => entry.trim())
      .filter(Boolean),
  ];
  const baseCwd = cwd ?? getAgentWorkingDirectory();
  let baseCandidates: string[];
  if (hasPathSeparator) {
    baseCandidates = [
      isAbsolute(command) ? command : resolvePath(baseCwd, command),
    ];
  } else {
    // cross-spawn (which.sync) falls back to process.env.PATH whenever opt.path
    // is omitted or empty; without an explicit PATH we cannot confirm absence.
    if (!pathValue) {
      return false;
    }
    baseCandidates = [
      baseCwd,
      ...pathValue
        .split(';')
        .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
        .filter(Boolean),
    ].map((dir) => join(dir, command));
  }

  for (const base of baseCandidates) {
    for (const ext of extensions) {
      try {
        statSync(`${base}${ext}`);
        return false;
      } catch (error) {
        if (error instanceof Error) {
          if (!isMissingPathError(error)) {
            return false;
          }
          continue;
        }
        throw error;
      }
    }
  }
  return true;
}

function createMissingWindowsCommandError(
  command: string,
  original: ParsedCommand['original'],
  cwd: string | undefined,
  env: Record<string, string>
): Error {
  const cause = notFoundError(original, 'spawn');
  if (isWindowsCommandConfirmedMissing(command, cwd, env)) {
    return Object.assign(
      new MetaError('spawn ENOENT', {
        command: mcpCommandBasename(command),
        reason: McpStdioStartupFailureReason.MissingExecutable,
        cause,
      }),
      {
        code: cause.code,
        errno: cause.errno,
        syscall: cause.syscall,
        path: cause.path,
        spawnargs: cause.spawnargs,
      }
    );
  }
  return cause;
}

export function spawnWindowsJobFamily(spec: StdioFamilySpec): StdioFamily {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let pid: number | undefined;
  let released = false;
  let ownership: ReturnType<typeof observeWindowsJob> | undefined;
  let exit!: (result: Awaited<StdioFamily['exited']>) => void;
  const exited = new Promise<Awaited<StdioFamily['exited']>>((resolve) => {
    exit = resolve;
  });
  let start!: () => void;
  let failStart!: (error: unknown) => void;
  const spawned = new Promise<void>((resolve, reject) => {
    start = resolve;
    failStart = reject;
  });
  const release = () => {
    released = true;
    stdin.end();
    ownership?.release();
  };
  stdin.on('error', release);
  stdout.on('error', release);
  const setup = async () => {
    if (
      spec.targetCommand !== undefined &&
      spec.targetCommand !== spec.command
    ) {
      const targetParsed = parseCommand(spec.targetCommand, [], {
        env: spec.env,
        cwd: spec.cwd,
        shell: true,
      });
      if (typeof resolveCommand(targetParsed) !== 'string') {
        throw createMissingWindowsCommandError(
          spec.targetCommand,
          targetParsed.original,
          spec.cwd,
          spec.env
        );
      }
    }
    const parsed = parseCommand(spec.command, spec.args, {
      env: spec.env,
      cwd: spec.cwd,
      shell: false,
    });
    // An unresolved command would run through cmd.exe and exit 1 with "not
    // recognized"; cross-spawn reports that as ENOENT after the fact. Resolve
    // before loading bun:ffi so missing commands fail fast in any runtime.
    const application = parsed.file && resolveCommand(parsed);
    if (typeof application !== 'string') {
      throw createMissingWindowsCommandError(
        spec.command,
        parsed.original,
        spec.cwd,
        spec.env
      );
    }
    const api = loadWindowsProcessApi();
    const { symbols, ptr } = api;
    const command = wide(windowsCommandLine(parsed));
    const environment = windowsEnvironment(spec.env);
    const cwd = spec.cwd === undefined ? null : wide(spec.cwd);
    const job = symbols.CreateJobObjectW(null, null);
    if (job === null) throw windowsSpawnError(spec, symbols.GetLastError());
    const servers = new Set<Server>();
    const childHandles: Handle[] = [];
    const sockets = new Set<Socket>();
    let admitted = false;
    try {
      const limits = windowsJobLimits();
      if (
        symbols.SetInformationJobObject(
          job,
          9,
          ptr(limits),
          limits.byteLength
        ) === 0
      )
        throw windowsSpawnError(spec, symbols.GetLastError());
      const security = windowsSecurityAttributes();
      const input = await openChildPipe(
        api,
        security,
        0x80000000,
        servers,
        childHandles,
        sockets
      );
      const output = await openChildPipe(
        api,
        security,
        0x40000000,
        servers,
        childHandles,
        sockets
      );
      if (released)
        throw Object.assign(new MetaError('Windows spawn was cancelled'), {
          code: 'ABORT_ERR',
        });
      const nul = symbols.CreateFileW(
        ptr(wide('NUL')),
        0x40000000,
        3,
        ptr(security),
        3,
        0,
        null
      );
      if (
        nul === null ||
        BigInt(nul) === INVALID_HANDLE_VALUE ||
        BigInt(nul) === -1n
      )
        throw windowsSpawnError(spec, symbols.GetLastError());
      childHandles.push(nul);
      // Do not expose inheritable pipe ends across the asynchronous setup.
      for (const handle of childHandles) {
        if (symbols.SetHandleInformation(handle, 1, 1) === 0) {
          throw windowsSpawnError(spec, symbols.GetLastError());
        }
      }
      const attributes = windowsAttributeList(api, childHandles, job);
      const information = new Uint8Array(24);
      try {
        const startup = windowsStartupInfo(
          childHandles,
          BigInt(ptr(attributes.storage))
        );
        if (
          symbols.CreateProcessW(
            ptr(wide(application)),
            ptr(command),
            null,
            null,
            1,
            0x08080400,
            ptr(environment),
            cwd === null ? null : ptr(cwd),
            ptr(startup),
            ptr(information)
          ) === 0
        ) {
          throw windowsSpawnError(spec, symbols.GetLastError());
        }
      } finally {
        attributes.dispose();
      }
      const {
        root,
        thread,
        pid: rootPid,
      } = windowsProcessInformation(information);
      symbols.CloseHandle(thread);
      pid = rootPid;
      ownership = observeWindowsJob(api, job, root, stdin, (result) =>
        exit({ code: 'code' in result ? result.code : null, signal: null })
      );
      admitted = true;
      input.on('error', (error) => stdin.destroy(error));
      output.on('error', (error) => stdout.destroy(error));
      // Windows named pipes have no half-close: EOF must close the socket.
      input.once('finish', () => input.destroy());
      input.once('end', () => input.destroy());
      output.once('end', () => output.destroy());
      stdin.once('close', () => input.destroy());
      stdout.once('close', () => output.destroy());
      stdin.pipe(input);
      output.pipe(stdout);
      start();
    } finally {
      childHandles.forEach((handle) => symbols.CloseHandle(handle));
      servers.forEach((server) => server.close());
      if (!admitted) {
        symbols.CloseHandle(job);
        sockets.forEach((socket) => socket.destroy());
      }
    }
  };
  void setup().catch((error: unknown) => {
    stdin.destroy();
    stdout.destroy();
    failStart(error);
    exit({ code: null, signal: null });
  });
  return {
    get pid() {
      return pid;
    },
    stdin,
    stdout,
    spawned,
    exited,
    release,
  };
}
