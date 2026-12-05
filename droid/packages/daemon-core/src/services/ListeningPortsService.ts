/**
 * The TCP ports on this machine that a relay tunnel can reach. A tunnel dials
 * `localhost`, so a listener counts only when it is bound to loopback or to
 * every interface.
 *
 * Linux reads the kernel's socket table from /proc and never touches a
 * listener: connecting to find out what is there would take the one
 * connection a debugger or a single-client server is waiting for. macOS has
 * no socket table to read, so it asks `lsof`, and `ps` for the command
 * lines that name what is listening.
 *
 * Each answer also carries the machine's ephemeral port range, the ports it
 * hands to a program that asks for any free one, so clients can tell a test
 * run's throwaway listeners from a server someone started.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isValidLocalhostPort } from '@factory/utils/computers';
import { isErrnoException } from '@factory/utils/errors';

import { DESKTOP_TUNNEL_PORTS } from '../desktop/constants';
import {
  LISTENING_PORTS_CACHE_MS,
  LISTENING_PORTS_COMMAND_LINE_REUSE_MS,
  LISTENING_PORTS_LSOF_TIMEOUT_MS,
  LISTENING_PORTS_OWNER_WALK_INTERVAL_MS,
  LISTENING_PORTS_OWNER_WALK_READLINK_BATCH,
  LISTENING_PORTS_OWNER_WALKS_PER_INTERVAL,
  LISTENING_PORTS_PS_TIMEOUT_MS,
  LISTENING_PORTS_STALE_FALLBACK_MS,
  LISTENING_PORTS_SYSCTL_TIMEOUT_MS,
  LISTENING_PROCESS_NAME_MAX_LENGTH,
} from './constants';

import type {
  ListenerCommandLine,
  ListeningPortsServiceDeps,
  LsofListener,
  ProcTcpListener,
  SocketOwner,
} from './types';
import type {
  DaemonListeningPort,
  DaemonListListeningPortsResult,
} from '@factory/droid-sdk-core/protocol/daemon';

const execFileAsync = promisify(execFile);

type EphemeralPorts = NonNullable<
  DaemonListListeningPortsResult['ephemeralPorts']
>;

const LINUX_EPHEMERAL_PORTS_FILE = '/proc/sys/net/ipv4/ip_local_port_range';

const UNSUPPORTED: DaemonListListeningPortsResult = {
  supported: false,
  ports: [],
};

/**
 * A row of /proc/net/tcp whose fourth field, the socket's state, is LISTEN
 * (0A). A busy host's table is nearly all connections, so a row is tested
 * for this before it is split into its fields.
 */
const PROC_TCP_LISTEN_ROW = /^\s*\S+\s+\S+\s+\S+\s+0A(?:\s|$)/;

/**
 * /proc/net/tcp prints an address as host-order 32-bit words, and every
 * platform the daemon ships for is little-endian, hence 127.0.0.1 as
 * 0100007F. Other loopback addresses (127.0.0.53 for a stub resolver) are not
 * where `localhost` resolves, so a tunnel cannot reach them.
 */
const TUNNEL_REACHABLE_PROC_ADDRESSES: ReadonlySet<string> = new Set([
  '00000000', // 0.0.0.0
  '0100007F', // 127.0.0.1
  '00000000000000000000000000000000', // ::
  '00000000000000000000000001000000', // ::1
  '0000000000000000FFFF000000000000', // ::ffff:0.0.0.0
  '0000000000000000FFFF00000100007F', // ::ffff:127.0.0.1
]);

const TUNNEL_REACHABLE_LSOF_ADDRESSES: ReadonlySet<string> = new Set([
  '*',
  '0.0.0.0',
  '127.0.0.1',
  '[::]',
  '[::1]',
]);

/** Programs whose own name says nothing about what is listening. */
const GENERIC_RUNTIMES: ReadonlySet<string> = new Set([
  'bash',
  'bun',
  'deno',
  'dotnet',
  'java',
  'node',
  'nodejs',
  'npm',
  'npx',
  'php',
  'pnpm',
  'python',
  'ruby',
  'sh',
  'ts-node',
  'tsx',
  'uv',
  'yarn',
  'zsh',
]);

/** Script names as uninformative as the runtime that runs them. */
const GENERIC_ENTRY_NAMES: ReadonlySet<string> = new Set([
  'app',
  'bin',
  'cli',
  'dev',
  'index',
  'main',
  'run',
  'server',
  'start',
]);

const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]s|py|rb|php)$/;

/** How long a kernel's process name can be before it is cut. */
const KERNEL_PROCESS_NAME_MAX_LENGTH = 15;

type RuntimeFlagRole = 'code' | 'module' | 'value';

/** What an interpreter's flags do to the arguments after them. */
interface RuntimeFlags {
  /** Flags whose value is not the script: `node --require ./preflight.cjs`. */
  value?: readonly string[];
  /** Flags that run code given on the command line, so there is no script. */
  code?: readonly string[];
  /** Flags whose value is the module that runs: `python -m http.server`. */
  module?: readonly string[];
  /** Whether short flags combine into one argument, as in `python3 -uc`. */
  clusters?: boolean;
}

const NODE_FLAGS: RuntimeFlags = {
  value: [
    '--conditions',
    '--env-file',
    '--experimental-loader',
    '--import',
    '--loader',
    '--require',
    '-C',
    '-r',
  ],
  code: ['--eval', '--print', '-e', '-p'],
  clusters: true,
};

const SHELL_FLAGS: RuntimeFlags = { code: ['-c'], clusters: true };

const RUNTIME_FLAGS: Readonly<Record<string, RuntimeFlags>> = {
  bash: SHELL_FLAGS,
  bun: NODE_FLAGS,
  java: {
    value: ['--class-path', '--module-path', '-classpath', '-cp', '-p'],
    module: ['--module', '-m'],
  },
  node: NODE_FLAGS,
  nodejs: NODE_FLAGS,
  php: { value: ['-S', '-c', '-d', '-t', '-z'], code: ['-r'] },
  python: {
    value: ['-W', '-X'],
    code: ['-c'],
    module: ['-m'],
    clusters: true,
  },
  ruby: { value: ['-C', '-E', '-I', '-r'], code: ['-e'], clusters: true },
  sh: SHELL_FLAGS,
  'ts-node': NODE_FLAGS,
  tsx: NODE_FLAGS,
  zsh: SHELL_FLAGS,
};

function getFlagRole(
  flags: RuntimeFlags,
  flag: string
): RuntimeFlagRole | undefined {
  if (flags.code?.includes(flag)) return 'code';
  if (flags.module?.includes(flag)) return 'module';
  if (flags.value?.includes(flag)) return 'value';
  return undefined;
}

/**
 * What one flag argument does, and its value when the argument carries it
 * (`--require=./x.cjs`, `-Wignore`). Where short flags cluster, as in
 * `python3 -uc "..."`, the first letter with a role takes the rest of the
 * cluster as its value, or the next argument when it is the last letter.
 */
function readFlag(
  flags: RuntimeFlags,
  arg: string
): { role?: RuntimeFlagRole; value?: string } {
  if (arg.startsWith('--')) {
    const separator = arg.indexOf('=');
    if (separator === -1) return { role: getFlagRole(flags, arg) };
    return {
      role: getFlagRole(flags, arg.slice(0, separator)),
      value: arg.slice(separator + 1),
    };
  }
  const role = getFlagRole(flags, arg);
  if (role) return { role };
  if (!flags.clusters) return {};
  for (let index = 1; index < arg.length; index += 1) {
    const letterRole = getFlagRole(flags, `-${arg[index]}`);
    if (letterRole) {
      const value = arg.slice(index + 1);
      return { role: letterRole, ...(value !== '' && { value }) };
    }
  }
  return {};
}

/**
 * Whether an argument reads as a script path or a module name, rather than
 * the value of a flag this does not know: an address (`127.0.0.1:8000`), a
 * class path (`a.jar:b.jar`), an env file (`.env.local`), a port, code, or
 * a word of a rewritten title (`node (vitest 1)`).
 */
function looksLikeEntryName(arg: string): boolean {
  return (
    /^[^\s'"=:()[\]]+$/.test(arg) &&
    !/^\d+$/.test(arg) &&
    !path.basename(arg).startsWith('.')
  );
}

/** The script or module an interpreter was started with, if it names one. */
function getRuntimeEntry(
  runtime: string,
  args: readonly string[]
): string | undefined {
  const flags = RUNTIME_FLAGS[runtime] ?? {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!arg.startsWith('-')) {
      if (looksLikeEntryName(arg)) return arg;
      continue;
    }
    const { role, value } = readFlag(flags, arg);
    if (role === 'code') return undefined;
    if (role === 'module') {
      const entry = value ?? args[index + 1];
      return entry !== undefined && looksLikeEntryName(entry)
        ? entry
        : undefined;
    }
    if (role === 'value' && value === undefined) index += 1;
  }
  return undefined;
}

/**
 * Whether the kernel's name for a process is this program's. The kernel
 * cuts long names, so a cut name matches the program it starts.
 */
function isKernelProcessName(comm: string, program: string): boolean {
  return (
    comm !== '' &&
    (program === comm ||
      (comm.length >= KERNEL_PROCESS_NAME_MAX_LENGTH &&
        program.startsWith(comm)))
  );
}

/**
 * The program a command line starts. A process that rewrote its title has
 * it all in a lone argv[0], arguments and suffix included:
 * `next-server (v15.1.0)`, `postgres: writer process`. A lone path with a
 * space in it is not one, and the kernel's name for the process tells them
 * apart.
 */
function getProgram(argv: readonly string[], comm: string): string {
  const [first = '', ...rest] = argv;
  if (
    rest.length > 0 ||
    !first.includes(' ') ||
    isKernelProcessName(comm, path.basename(first))
  ) {
    return first;
  }
  return first.split(' ')[0] ?? '';
}

/** Listening sockets a tunnel can reach, from /proc/net/tcp or /proc/net/tcp6. */
export function parseProcNetTcpListeners(content: string): ProcTcpListener[] {
  const listeners: ProcTcpListener[] = [];
  for (const line of content.split('\n').slice(1)) {
    if (!PROC_TCP_LISTEN_ROW.test(line)) continue;
    const fields = line.trim().split(/\s+/);
    const local = fields[1];
    const uid = fields[7];
    const inode = fields[9];
    if (!local || !uid || !inode) continue;
    const separator = local.lastIndexOf(':');
    const address = local.slice(0, separator).toUpperCase();
    const port = Number.parseInt(local.slice(separator + 1), 16);
    if (
      !TUNNEL_REACHABLE_PROC_ADDRESSES.has(address) ||
      !isValidLocalhostPort(port)
    ) {
      continue;
    }
    listeners.push({ port, inode, uid: Number(uid) });
  }
  return listeners;
}

/** Listening sockets a tunnel can reach, from `lsof -Fpcn` field output. */
export function parseLsofListeners(stdout: string): LsofListener[] {
  const listeners: LsofListener[] = [];
  let pid: number | undefined;
  let command: string | undefined;
  for (const line of stdout.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) {
      pid = Number(value);
      command = undefined;
    } else if (line.startsWith('c')) {
      command = value;
    } else if (line.startsWith('n') && pid !== undefined) {
      const separator = value.lastIndexOf(':');
      const port = Number(value.slice(separator + 1));
      if (
        !TUNNEL_REACHABLE_LSOF_ADDRESSES.has(value.slice(0, separator)) ||
        !isValidLocalhostPort(port)
      ) {
        continue;
      }
      listeners.push({ port, pid, command });
    }
  }
  return listeners;
}

/**
 * The ephemeral port range in `ip_local_port_range` or `sysctl -n` output:
 * the first and last port, separated by whitespace. Undefined for anything
 * else, including a range outside the valid ports.
 *
 * macOS takes the two ends in either order, counting down when the first is
 * the higher, so its range is read lowest port first. Linux refuses to set a
 * descending range, so one there is not a range.
 */
export function parseEphemeralPortRange(
  output: string,
  platform: NodeJS.Platform
): EphemeralPorts | undefined {
  const fields = output.trim().split(/\s+/);
  if (fields.length !== 2 || !fields.every((field) => /^\d+$/.test(field))) {
    return undefined;
  }
  const [first, last] = fields.map(Number);
  if (
    first === undefined ||
    last === undefined ||
    !isValidLocalhostPort(first) ||
    !isValidLocalhostPort(last)
  ) {
    return undefined;
  }
  if (platform === 'darwin') {
    return { first: Math.min(first, last), last: Math.max(first, last) };
  }
  return first <= last ? { first, last } : undefined;
}

/**
 * A name a person would recognise for a listening process: the program, or
 * for an interpreter the script or module it runs (`vite` rather than
 * `node`). Only the name leaves the machine, never the arguments, which can
 * carry secrets.
 */
export function getListeningProcessName({
  comm,
  argv,
}: {
  comm: string;
  argv: readonly string[];
}): string | undefined {
  const program = getProgram(argv, comm);
  const executable = path.basename(program).replace(/:$/, '') || comm;
  const runtime = /^python[\d.]*$/i.test(executable) ? 'python' : executable;
  if (!GENERIC_RUNTIMES.has(runtime)) {
    return executable.slice(0, LISTENING_PROCESS_NAME_MAX_LENGTH) || undefined;
  }
  const entry = getRuntimeEntry(runtime, argv.slice(1)) ?? '';
  const name = path.basename(entry).replace(SCRIPT_EXTENSION, '');
  if (!name || GENERIC_ENTRY_NAMES.has(name)) return runtime;
  return name.slice(0, LISTENING_PROCESS_NAME_MAX_LENGTH);
}

/** What a command printed when it exited 1, or undefined for any other failure. */
function getExitOneOutput(
  error: unknown
): { stdout: string; stderr: string } | undefined {
  if (
    error instanceof Error &&
    'code' in error &&
    error.code === 1 &&
    'stdout' in error &&
    typeof error.stdout === 'string'
  ) {
    const stderr =
      'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
    return { stdout: error.stdout, stderr };
  }
  return undefined;
}

/** Each process's command line in `ps -o pid=,command=` output, by pid. */
export function parsePsCommandLines(stdout: string): Map<number, string> {
  const commandLines = new Map<number, string>();
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*\S)/.exec(line);
    if (match?.[1] && match[2]) commandLines.set(Number(match[1]), match[2]);
  }
  return commandLines;
}

/**
 * Arguments from a command line `ps` printed joined by spaces. The program
 * runs to the first space after which its name is the kernel's name for
 * the process, so a path with a space in it stays whole
 * (`/Applications/Visual Studio Code.app/...`). A command line no prefix of
 * which matches, such as a rewritten title, is split at every space.
 */
function splitCommandLine(commandLine: string, comm: string): string[] {
  const words = commandLine.split(' ');
  for (let end = 1; end <= words.length; end += 1) {
    const program = words.slice(0, end).join(' ');
    if (isKernelProcessName(comm, path.basename(program))) {
      return [program, ...words.slice(end).filter((word) => word !== '')];
    }
  }
  return words.filter((word) => word !== '');
}

const defaultDeps: ListeningPortsServiceDeps = {
  platform: process.platform,
  ownPid: process.pid,
  ownUid: process.getuid?.(),
  // Every use is a duration, so a wall-clock step must not freeze them.
  now: () => performance.now(),
  readFile: async (file) => await fs.promises.readFile(file, 'utf8'),
  readdir: async (dir) => await fs.promises.readdir(dir),
  readlink: async (link) => await fs.promises.readlink(link),
  runLsof: async () => {
    try {
      // +c0 lifts lsof's nine-character limit on the command name. -w
      // silences its warnings, so stderr carries only errors.
      const { stdout } = await execFileAsync(
        'lsof',
        ['-nP', '-w', '+c0', '-iTCP', '-sTCP:LISTEN', '-Fpcn'],
        { timeout: LISTENING_PORTS_LSOF_TIMEOUT_MS }
      );
      return stdout;
    } catch (error) {
      // lsof exits 1 both when nothing matches and when it fails. Silence is
      // no match, and what it printed before a diagnostic is still the
      // answer; a diagnostic alone is lsof failing, not an idle machine.
      const output = getExitOneOutput(error);
      if (output && (output.stdout !== '' || output.stderr.trim() === '')) {
        return output.stdout;
      }
      throw error;
    }
  },
  runPs: async (pids) => {
    try {
      // -ww: BSD ps otherwise cuts a command line to the terminal's width.
      const { stdout } = await execFileAsync(
        'ps',
        ['-ww', '-o', 'pid=,command=', '-p', pids.join(',')],
        { timeout: LISTENING_PORTS_PS_TIMEOUT_MS }
      );
      return stdout;
    } catch (error) {
      // ps exits 1 when none of the processes is still running.
      const output = getExitOneOutput(error);
      if (output) return output.stdout;
      throw error;
    }
  },
  runSysctl: async () => {
    const { stdout } = await execFileAsync(
      'sysctl',
      ['-n', 'net.inet.ip.portrange.first', 'net.inet.ip.portrange.last'],
      { timeout: LISTENING_PORTS_SYSCTL_TIMEOUT_MS }
    );
    return stdout;
  },
};

export class ListeningPortsService {
  private readonly deps: ListeningPortsServiceDeps;

  private cached:
    | { at: number; result: DaemonListListeningPortsResult }
    | undefined;

  private inFlight: Promise<DaemonListListeningPortsResult> | undefined;

  /**
   * Who owns each listening socket, by inode, kept for as long as the socket
   * listens. Finding an owner walks every process's descriptors, so it is
   * done once per socket; an owner the walk does not find is remembered as
   * unknown for the same reason. Another user's socket is never looked for:
   * see {@link canReadOwnerOf}.
   */
  private readonly socketOwners = new Map<string, SocketOwner>();

  /** When each owner walk in the current window started, oldest first. */
  private recentOwnerWalks: number[] = [];

  /**
   * What `ps` printed for the processes in the last macOS listing, by PID,
   * so that a read spawns `ps` only for listeners it has not read. A PID can
   * go to another process, so an entry answers only for a PID that the next
   * listing, taken soon enough after, shows under the same name; every other
   * entry is dropped.
   */
  private commandLines:
    | { listedAt: number; byPid: ReadonlyMap<number, ListenerCommandLine> }
    | undefined;

  /**
   * Kept once read: the range only changes when someone retunes the kernel.
   * A read that finds no range leaves it unknown rather than failing a
   * listing, and the next listing reads it again.
   */
  private ephemeralPorts: Promise<EphemeralPorts | undefined> | undefined;

  constructor(deps: Partial<ListeningPortsServiceDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
  }

  /**
   * Clients poll this, and several may at once: they share one read, and a
   * read answers for a moment afterwards.
   */
  async list(): Promise<DaemonListListeningPortsResult> {
    const { cached } = this;
    if (cached && this.deps.now() - cached.at < LISTENING_PORTS_CACHE_MS) {
      return cached.result;
    }
    this.inFlight ??= this.refresh();
    return await this.inFlight;
  }

  /**
   * `supported: false` tells clients this daemon can never list ports, so it
   * is kept for platforms without a way to. A failed read is passing: it is
   * answered with a recent read if there is one, and otherwise rejects so
   * clients ask again. A failure is never cached.
   */
  private async refresh(): Promise<DaemonListListeningPortsResult> {
    try {
      const result = await this.read();
      this.cached = { at: this.deps.now(), result };
      return result;
    } catch (error) {
      const { cached } = this;
      if (
        !cached ||
        this.deps.now() - cached.at >= LISTENING_PORTS_STALE_FALLBACK_MS
      ) {
        throw new MetaError('Could not list listening ports', {
          cause: error,
        });
      }
      logWarnOnce(
        'listening-ports-unreadable',
        '[Daemon] Could not list listening ports; answering with the last read',
        { cause: error }
      );
      return cached.result;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async read(): Promise<DaemonListListeningPortsResult> {
    const { platform } = this.deps;
    if (platform !== 'linux' && platform !== 'darwin') return UNSUPPORTED;
    this.ephemeralPorts ??= this.readEphemeralPorts().then((range) => {
      if (!range) this.ephemeralPorts = undefined;
      return range;
    });
    const [result, ephemeralPorts] = await Promise.all([
      platform === 'linux' ? this.readFromProc() : this.readFromLsof(),
      this.ephemeralPorts,
    ]);
    return ephemeralPorts ? { ...result, ephemeralPorts } : result;
  }

  private async readEphemeralPorts(): Promise<EphemeralPorts | undefined> {
    try {
      const output =
        this.deps.platform === 'linux'
          ? await this.deps.readFile(LINUX_EPHEMERAL_PORTS_FILE)
          : await this.deps.runSysctl();
      return parseEphemeralPortRange(output, this.deps.platform);
    } catch (error) {
      logWarnOnce(
        'listening-ports-ephemeral-range-unreadable',
        '[Daemon] Could not read the ephemeral port range',
        { cause: error }
      );
      return undefined;
    }
  }

  private async readFromProc(): Promise<DaemonListListeningPortsResult> {
    const [tcp, tcp6, ephemeralPorts] = await Promise.all([
      this.deps.readFile('/proc/net/tcp'),
      this.readIpv6Table(),
      this.ephemeralPorts,
    ]);
    const listeners = [
      ...parseProcNetTcpListeners(tcp),
      ...parseProcNetTcpListeners(tcp6),
    ];

    const listening = new Set(listeners.map(({ inode }) => inode));
    for (const inode of this.socketOwners.keys()) {
      if (!listening.has(inode)) this.socketOwners.delete(inode);
    }
    const unowned = listeners.filter(
      ({ inode, uid }) =>
        !this.socketOwners.has(inode) && this.canReadOwnerOf(uid)
    );
    if (unowned.length > 0 && this.mayWalkOwners(unowned, ephemeralPorts)) {
      this.recentOwnerWalks.push(this.deps.now());
      await this.findSocketOwners(new Set(unowned.map(({ inode }) => inode)));
    }

    return this.toResult(
      listeners.map(({ port, inode }) => ({
        port,
        ...this.socketOwners.get(inode),
      }))
    );
  }

  /**
   * `lsof` prints only the kernel's name for a process (`node`, `Python`),
   * so the command lines come from `ps` and are named as on Linux. A
   * process without one is named what `lsof` called it.
   */
  private async readFromLsof(): Promise<DaemonListListeningPortsResult> {
    // From before `lsof` runs, so the listing is never older than this says.
    const listedAt = this.deps.now();
    const listeners = parseLsofListeners(await this.deps.runLsof());
    const commandLines = await this.readCommandLines(listeners, listedAt);
    return this.toResult(
      listeners.map(({ port, pid, command = '' }) => {
        const commandLine = commandLines.get(pid)?.commandLine;
        const processName = commandLine
          ? getListeningProcessName({
              comm: command,
              argv: splitCommandLine(commandLine, command),
            })
          : command.slice(0, LISTENING_PROCESS_NAME_MAX_LENGTH);
        return { port, pid, processName: processName || undefined };
      })
    );
  }

  private async readCommandLines(
    listeners: readonly LsofListener[],
    listedAt: number
  ): Promise<ReadonlyMap<number, ListenerCommandLine>> {
    const last = this.commandLines;
    const known =
      last &&
      this.deps.now() - last.listedAt < LISTENING_PORTS_COMMAND_LINE_REUSE_MS
        ? last.byPid
        : undefined;
    const byPid = new Map<number, ListenerCommandLine>();
    const unread = new Map<number, string | undefined>();
    for (const { pid, command } of listeners) {
      if (pid === this.deps.ownPid) continue;
      const entry = known?.get(pid);
      if (entry && entry.command === command) byPid.set(pid, entry);
      else unread.set(pid, command);
    }
    if (unread.size > 0) {
      try {
        const printed = parsePsCommandLines(
          await this.deps.runPs([...unread.keys()])
        );
        for (const [pid, command] of unread) {
          const commandLine = printed.get(pid);
          if (commandLine) byPid.set(pid, { command, commandLine });
        }
      } catch (error) {
        logWarnOnce(
          'listening-ports-command-lines-unreadable',
          "[Daemon] Could not read listening processes' command lines",
          { cause: error }
        );
      }
    }
    this.commandLines = { listedAt, byPid };
    return byPid;
  }

  private toResult(
    listeners: readonly (SocketOwner & { port: number })[]
  ): DaemonListListeningPortsResult {
    // One port often has an IPv4 and an IPv6 socket; keep whichever names
    // its process.
    const byPort = new Map<number, DaemonListeningPort>();
    for (const { port, pid, processName } of listeners) {
      if (pid === this.deps.ownPid || DESKTOP_TUNNEL_PORTS.has(port)) continue;
      if (byPort.get(port)?.processName) continue;
      byPort.set(port, processName ? { port, processName } : { port });
    }
    return {
      supported: true,
      ports: [...byPort.values()].sort((a, b) => a.port - b.port),
    };
  }

  /**
   * Whether the daemon may read the descriptors of the process behind a
   * socket this user owns. Only root may read another user's, so a walk for
   * such a socket (sshd's, a container proxy's) would read every descriptor
   * of every process and find nothing.
   */
  private canReadOwnerOf(uid: number): boolean {
    const { ownUid } = this.deps;
    return ownUid === undefined || ownUid === 0 || uid === ownUid;
  }

  private mayWalkOwners(
    unowned: readonly ProcTcpListener[],
    ephemeralPorts: EphemeralPorts | undefined
  ): boolean {
    const now = this.deps.now();
    this.recentOwnerWalks = this.recentOwnerWalks.filter(
      (at) => now - at < LISTENING_PORTS_OWNER_WALK_INTERVAL_MS
    );
    if (this.recentOwnerWalks.length === 0) return true;
    if (
      this.recentOwnerWalks.length >= LISTENING_PORTS_OWNER_WALKS_PER_INTERVAL
    ) {
      return false;
    }
    return unowned.some(
      ({ port }) =>
        !ephemeralPorts ||
        port < ephemeralPorts.first ||
        port > ephemeralPorts.last
    );
  }

  private async findSocketOwners(inodes: ReadonlySet<string>): Promise<void> {
    const wanted = new Map(
      [...inodes].map((inode) => [`socket:[${inode}]`, inode])
    );
    const found = new Map<string, number>();
    // Newest first: a socket that just started listening most likely belongs
    // to a process that just started, and the walk stops once all are found.
    const pids = (await this.deps.readdir('/proc'))
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number)
      .sort((a, b) => b - a);
    for (const pid of pids) {
      if (found.size === wanted.size) break;
      const fdDir = `/proc/${pid}/fd`;
      // Another user's process, or one that exited since the listing.
      const fds = await this.readOptionalDir(fdDir);
      for (
        let start = 0;
        start < fds.length && found.size < wanted.size;
        start += LISTENING_PORTS_OWNER_WALK_READLINK_BATCH
      ) {
        const targets = await Promise.all(
          fds
            .slice(start, start + LISTENING_PORTS_OWNER_WALK_READLINK_BATCH)
            .map(async (fd) => await this.readOptionalLink(`${fdDir}/${fd}`))
        );
        for (const target of targets) {
          const inode = target === undefined ? undefined : wanted.get(target);
          // A forked server shares its socket; the first owner seen names it.
          if (inode !== undefined && !found.has(inode)) found.set(inode, pid);
        }
      }
    }
    for (const inode of inodes) {
      const pid = found.get(inode);
      this.socketOwners.set(
        inode,
        pid === undefined
          ? {}
          : { pid, processName: await this.readProcessName(pid) }
      );
    }
  }

  private async readProcessName(pid: number): Promise<string | undefined> {
    const [cmdline, comm] = await Promise.all([
      this.readOptionalFile(`/proc/${pid}/cmdline`),
      this.readOptionalFile(`/proc/${pid}/comm`),
    ]);
    return getListeningProcessName({
      comm: comm.trim(),
      argv: cmdline.split('\0').filter((arg) => arg !== ''),
    });
  }

  private async readIpv6Table(): Promise<string> {
    try {
      return await this.deps.readFile('/proc/net/tcp6');
    } catch (error) {
      // Absent when the kernel has IPv6 off; the IPv4 table is then complete.
      if (isErrnoException(error) && error.code === 'ENOENT') return '';
      throw error;
    }
  }

  private async readOptionalFile(file: string): Promise<string> {
    return await this.deps.readFile(file).catch(() => '');
  }

  private async readOptionalDir(dir: string): Promise<string[]> {
    return await this.deps.readdir(dir).catch(() => []);
  }

  private async readOptionalLink(link: string): Promise<string | undefined> {
    return await this.deps.readlink(link).catch(() => undefined);
  }
}
